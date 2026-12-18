import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import { isolatedEnvironment } from "../scripts/lib/task-runner.js";
import { NODE_ORIGIN, NODE_PUBLIC_MIRRORS, NODE_VERSION } from "../scripts/online-launcher-inputs.js";
import { readReleaseUpdateProfile } from "../scripts/release-update-profile.js";
import { WINDOWS_READER } from "../src/update/config.js";

const builder = fileURLToPath(new URL("../scripts/build-online-bootstrap.js", import.meta.url));
const digest = (content) => createHash("sha256").update(content).digest("hex");

// Windows PowerShell 5.1 warms its module and console host state per isolated
// profile. On a cold CI runner that start-up alone outlives a 20s spawn limit,
// which then reads as a product hang although the script never got to run.
// The spawn stays bounded; it only outlasts that cold start.
const POWERSHELL_START_TIMEOUT_MS = 180_000;

test("managed launchers bind protected policy before Node search and permit an explicit local pair", (t) => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "zymail-managed-launcher-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "account");
  mkdirSync(home);
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, ZYMAIL_HOME: join(home, ".zymail"),
    XDG_DATA_HOME: join(home, "xdg"), PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  };
  const makeKey = () => generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" });
  const key = makeKey();
  const source = join(root, "fixture.env");
  const registry = "http://127.0.0.1:1/repositories/zymail/";
  writeFileSync(source, [
    'REGISTRY_URL=' + registry, 'INDEX_TAG=stable', 'REGISTRY_TRANSPORT=managed-http-readonly',
    'PROFILE_ID=fixture', 'KEY_ID=fixture-index', "PUBLIC_KEY='" + key + "'", "",
  ].join("\n"));
  const bootstrap = join(root, "bootstrap.mjs");
  const built = spawnSync(process.execPath, [builder, "--output", bootstrap, "--launchers", root, "--env-file", source], {
    env, encoding: "utf8", timeout: 20_000,
  });
  assert.equal(built.status, 0, built.error?.message || built.stderr);
  const receipt = JSON.parse(built.stdout);
  assert.equal(receipt.channel, "production");
  assert.equal(receipt.index_tag, "stable");
  const powershell = readFileSync(join(root, "Zy-Mail-install.ps1"), "utf8");
  const reader = /\$managedPolicyReader = '([A-Za-z0-9+/=]+)'/u.exec(powershell)?.[1];
  assert.equal(Buffer.from(reader, "base64").toString("utf16le"), WINDOWS_READER);
  assert.ok(powershell.indexOf("$managedPolicy = Read-OnlineManagedPolicy") < powershell.indexOf("$node = Find-OnlineLocalRuntime"));
  if (process.platform === "win32") return;

  const testScript = join(root, "fixture.sh");
  const policyDirectory = join(root, "policy");
  mkdirSync(policyDirectory);
  const policyPath = join(policyDirectory, "updates.json");
  const probe = "console.log(JSON.stringify({ policy: process.env.ZYMAIL_ONLINE_POLICY_SHA256, localOnly: process.env.ZYMAIL_ONLINE_LOCAL_ONLY, node: process.execPath }));\n";
  const text = readFileSync(join(root, "Zy-Mail-install.sh"), "utf8");
  const quoted = (value) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
  writeFileSync(testScript, text
    .replace("managed_owner=0", "managed_owner=" + process.getuid())
    .replace(/managed_file='[^']+'/gu, "managed_file=" + quoted(policyPath))
    .replace("managed_entry / && [ -d / ] && [ -x / ]", "managed_entry " + quoted(root))
    .replace('    current=\n    components=${managed_file#/}', "    current=" + quoted(root) + "\n    components='policy/updates.json'")
    .replace(receipt.sha256, digest(probe))
    .replace(/(<<'ZYMAIL_BOOTSTRAP_PAYLOAD'\n)[\s\S]*?(\nZYMAIL_BOOTSTRAP_PAYLOAD$)/mu,
      (_, start, end) => start + gzipSync(probe).toString("base64") + end)
    .replace("if find_local_node; then", "if false; then")
    .replace("  if [ ! -e \"$runtime\" ]", "  exit 99\n  if [ ! -e \"$runtime\" ]"));
  const run = () => spawnSync("/bin/sh", [testScript, "--json"], { env, cwd: root, encoding: "utf8", timeout: 8_000 });
  function assertEarly(code, exitCode) {
    const result = run();
    assert.equal(result.status, exitCode, result.error?.message || result.stderr || result.stdout);
    assert.equal(JSON.parse(result.stdout).code, code);
    assert.equal(JSON.parse(result.stdout).exit_code, exitCode);
    assert.equal(existsSync(join(home, ".local")), false);
  }
  assertEarly("UPDATE_DEVICE_POLICY_REQUIRED", 10);
  writeFileSync(policyPath, '{"enabled":false}');
  assertEarly("UPDATE_NOT_CONFIGURED", 10);
  writeFileSync(policyPath, '{"enabled":true,');
  assertEarly("UPDATE_CONFIG_INVALID", 1);
  writeFileSync(policyPath, '{"enabled":true,"enab\\u006ced":false}');
  assertEarly("UPDATE_CONFIG_INVALID", 1);
  chmodSync(policyPath, 0o666);
  assertEarly("UPDATE_CONFIG_UNTRUSTED", 1);
  rmSync(policyPath);
  const linkTarget = join(root, "unsafe.json");
  writeFileSync(linkTarget, '{"enabled":false}');
  symlinkSync(linkTarget, policyPath);
  assertEarly("UPDATE_CONFIG_UNTRUSTED", 1);
  rmSync(policyPath);

  const npm = join(root, "npm tool");
  writeFileSync(npm, "#!/bin/sh\nprintf '11.0.0\\n'\n", { mode: 0o700 });
  const record = {
    enabled: true, channel: "production", index_tag: "stable", registry_transport: "managed-http-readonly",
    registry_url: registry, profile_id: "fixture", trusted_keys: { "fixture-index": key },
    channel_trusted_keys: { "fixture-channel": makeKey() }, trust_epoch: 1, min_sequence: 1,
    min_app_version: "1.0.0", trust_not_after: "2026-12-01T00:00:00Z", node_path: realpathSync(process.execPath),
  };
  writeFileSync(policyPath, JSON.stringify(record));
  assertEarly("UPDATE_CONFIG_INVALID", 1);
  const policyBytes = JSON.stringify({ ...record, npm_path: npm }).replace("npm tool", "npm\\u0020tool");
  writeFileSync(policyPath, policyBytes);
  const result = run();
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { policy: digest(policyBytes), localOnly: "0", node: record.node_path });

  const retained = join(env.ZYMAIL_HOME, "data", "online-update");
  mkdirSync(retained, { recursive: true });
  writeFileSync(join(retained, "transaction.json"), "{}");
  writeFileSync(policyPath, '{"enabled":false}');
  let local = run();
  assert.equal(local.status, 10, local.stderr || local.stdout);
  assert.equal(JSON.parse(local.stdout).code, "UPDATE_NOT_CONFIGURED");
  writeFileSync(testScript, readFileSync(testScript, "utf8").replace("if false; then",
    `if [ "$local_recovery" -eq 1 ]; then native_node=${quoted(record.node_path)}; local_version=${process.version};`));
  local = run();
  assert.equal(local.status, 0, local.error?.message || local.stderr);
  assert.deepEqual(JSON.parse(local.stdout), { policy: "missing", localOnly: "1", node: record.node_path });

  const failingTool = join(root, "failing-tool");
  writeFileSync(failingTool, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  for (const overrides of [{ node_path: failingTool, npm_path: npm }, { npm_path: failingTool }]) {
    writeFileSync(policyPath, JSON.stringify({ ...record, ...overrides }));
    local = run();
    assert.equal(local.status, 0, local.stderr || local.stdout);
    assert.deepEqual(JSON.parse(local.stdout), { policy: "missing", localOnly: "1", node: record.node_path });
  }
  rmSync(join(retained, "transaction.json"));
  const withoutRetained = run();
  assert.equal(withoutRetained.status, 1, withoutRetained.stderr || withoutRetained.stdout);
  assert.equal(JSON.parse(withoutRetained.stdout).code, "UPDATE_TOOLCHAIN_INVALID");
});

test("Windows PowerShell 5.1 validates managed policy JSON before preparing a runtime", {
  skip: process.platform !== "win32",
}, (t) => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "zymail managed Windows policy "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = isolatedEnvironment(root, process.env);
  const makeKey = () => generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" });
  const key = makeKey();
  const registry = "http://127.0.0.1:1/repositories/zymail/";
  const profile = join(root, "profile.env");
  writeFileSync(profile, `REGISTRY_URL=${registry}\nINDEX_TAG=stable\nREGISTRY_TRANSPORT=managed-http-readonly\n`
    + `PROFILE_ID=fixture\nKEY_ID=fixture-index\nPUBLIC_KEY='${key}'\n`);
  const built = spawnSync(process.execPath, [builder, "--output", join(root, "bootstrap.mjs"), "--launchers", root,
    "--env-file", profile], { env, encoding: "utf8", timeout: 20_000, windowsHide: true });
  assert.ifError(built.error);
  assert.equal(built.status, 0, built.stderr);

  const launcher = join(root, "Zy-Mail-install.ps1");
  const reader = /\$managedPolicyReader = '[A-Za-z0-9+/=]+'/u;
  const checkpoint = "        $localRecovery = $false";
  const source = readFileSync(launcher, "utf8");
  assert.match(source, reader);
  assert.ok(source.includes(checkpoint));
  // Replace only the protected-file reader and return at the first point after
  // successful policy validation. Negative cases exercise the real JSON exits.
  const readFixture = Buffer.from("[Console]::WriteLine($env:ZYMAIL_TEST_POLICY_RESULT)", "utf16le").toString("base64");
  writeFileSync(launcher, source.replace(reader, () => `$managedPolicyReader = '${readFixture}'`)
    .replace(checkpoint, () => "        if (-not $managedPolicy.ErrorCode) { [Console]::WriteLine($managedPolicy.Digest); exit 0 }\n" + checkpoint));
  const run = (policy) => {
    const startedAt = Date.now();
    const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned",
      "-File", launcher, "-Json"], {
      cwd: root, env: { ...env, ZYMAIL_TEST_POLICY_RESULT: "OK:" + Buffer.from(policy).toString("base64") },
      encoding: "utf8", timeout: POWERSHELL_START_TIMEOUT_MS, windowsHide: true,
      // An empty stdin keeps a script that probes the console from waiting on
      // the parent's pipe instead of exiting.
      input: "",
    });
    // stderr is unbuffered, so a slow start stays visible even when the runner
    // kills the file before its buffered TAP output is written.
    const elapsedMs = Date.now() - startedAt;
    if (elapsedMs >= 5_000) process.stderr.write(`[online-bootstrap-launchers] powershell.exe start ${elapsedMs}ms\n`);
    assert.ifError(result.error);
    assert.equal(result.stderr, "");
    assert.equal(existsSync(join(env.LOCALAPPDATA, "ZyMail")), false, "policy validation must precede runtime setup");
    return result;
  };

  const record = {
    enabled: true, channel: "production", index_tag: "stable", registry_transport: "managed-http-readonly",
    registry_url: registry, profile_id: "fixture", trusted_keys: { "fixture-index": key },
    channel_trusted_keys: { "fixture-channel": makeKey() }, trust_epoch: 1, min_sequence: 1,
    min_app_version: "1.0.0", trust_not_after: "2030-01-01T00:00:00Z",
  };
  const valid = JSON.stringify(record).replace('"enabled"', String.raw`"enab\u006ced"`)
    .replace('"fixture-index"', String.raw`"fixture-\u0069ndex"`);
  const good = run(valid);
  assert.equal(good.status, 0, good.stdout);
  assert.equal(good.stdout.trim(), digest(valid));

  for (const invalid of [
    '{"enabled":true,',
    String.raw`{"enabled":true,"enab\u006ced":false}`,
    valid.replace('"trusted_keys":{', '"trusted_keys":{"fixture-index":null,'),
    JSON.stringify({ ...record, unsupported: true }),
    JSON.stringify({ ...record, channel_trusted_keys: Object.values(record.channel_trusted_keys) }),
    JSON.stringify({ ...record, min_sequence: 0 }),
  ]) {
    const result = run(invalid);
    assert.equal(result.status, 1, result.stdout);
    assert.equal(JSON.parse(result.stdout.trim()).code, "UPDATE_CONFIG_INVALID");
  }
  const disabled = run('{"enabled":false}');
  assert.equal(disabled.status, 10, disabled.stdout);
  assert.equal(JSON.parse(disabled.stdout.trim()).code, "UPDATE_NOT_CONFIGURED");
});

test("the launcher receipt binds the final signed PowerShell bytes", { skip: process.platform === "win32" }, (t) => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "zymail-signed-launcher-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const signer = join(root, "fixture-signer.sh");
  writeFileSync(signer, '#!/bin/sh\nprintf "\\n# SIG # Begin signature block\\n# Zml4dHVyZQ==\\n# SIG # End signature block\\n" >>"$1"\n', { mode: 0o700 });
  const built = spawnSync(process.execPath, [builder, "--output", join(root, "bootstrap.mjs"), "--launchers", root,
    "--windows-script-signer", signer], { encoding: "utf8", timeout: 20_000,
    env: { ...process.env, HOME: root, ZYMAIL_HOME: join(root, ".zymail"), XDG_DATA_HOME: join(root, "xdg") } });
  assert.equal(built.status, 0, built.error?.message || built.stderr);
  const fact = JSON.parse(built.stdout).launchers["Zy-Mail-install.ps1"];
  const signed = readFileSync(join(root, "Zy-Mail-install.ps1"));
  assert.match(signed.toString("utf8"), /# SIG # End signature block\n$/u);
  assert.deepEqual(fact, { bytes: signed.length, sha256: digest(signed) });
  assert.doesNotMatch(readFileSync(join(root, "Zy-Mail-install.sh"), "utf8"), /# SIG # Begin signature block/u);
});

test("bootstrap build produces attested standalone native launchers without overwriting outputs", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-launcher-test-"));
  try {
    const bootstrap = join(root, "bootstrap-online.mjs");
    const args = [builder, "--output", bootstrap, "--launchers", root];
    const built = spawnSync(process.execPath, args, { encoding: "utf8" });
    assert.equal(built.status, 0, built.stderr);
    const receipt = JSON.parse(built.stdout);
    assert.deepEqual(readdirSync(root).sort(), ["Zy-Mail-install.ps1", "Zy-Mail-install.sh", "bootstrap-online.mjs"]);
    assert.equal(receipt.sha256, digest(readFileSync(bootstrap)));
    const { profile, ca, nodeMirrorUrl } = readReleaseUpdateProfile();
    assert.equal(profile.credential, null);
    assert.equal(receipt.channel, profile.channel);
    assert.equal(receipt.index_tag, profile.index_tag);
    assert.ok(readFileSync(bootstrap, "utf8").includes(profile.registry_url));
    for (const name of ["Zy-Mail-install.sh", "Zy-Mail-install.ps1"]) {
      const bytes = readFileSync(join(root, name));
      assert.deepEqual(receipt.launchers[name], { bytes: bytes.length, sha256: digest(bytes) });
      assert.ok(bytes.includes(receipt.sha256));
      assert.ok(bytes.includes(`${nodeMirrorUrl ?? NODE_ORIGIN}/`));
      for (const mirror of NODE_PUBLIC_MIRRORS) assert.ok(bytes.includes(mirror), mirror);
      if (nodeMirrorUrl && ca) assert.ok(bytes.includes(Buffer.from(ca).toString("base64")));
    }

    if (process.platform !== "win32") {
      const entry = join(root, "Zy-Mail-install.sh");
      const psEntry = join(root, "Zy-Mail-install.ps1");
      const shText = readFileSync(entry, "utf8");
      const psText = readFileSync(psEntry, "utf8");
      assert.match(shText, /^#!\/bin\/sh\n# ={10,}\n# Zy-Mail 一键在线安装与更新脚本/u);
      assert.doesNotMatch(shText, /HAS_PACKAGE|MANAGED_MODE|emit_failure/);
      assert.equal(psText.charCodeAt(0), 0xFEFF);
      assert.match(psText, /Zy-Mail 一键在线安装与更新脚本 \(Windows PowerShell\)/u);
      assert.doesNotMatch(psText, /Project-root convenience wrapper/);

      const env = { HOME: root, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", NODE_OPTIONS: "--not-a-real-option" };
      const help = spawnSync("/bin/sh", [entry, "--help"], { cwd: root, env, encoding: "utf8" });
      assert.equal(help.status, 0, help.stderr);
      assert.match(help.stdout, /Zy-Mail-install\.sh \[--json \| --help\]/u);
      assert.match(help.stdout, /常用方式：/u);
      const invalid = spawnSync("/bin/sh", [entry, "--online", "--json", "--package", "bad"], {
        cwd: root, env, encoding: "utf8",
      });
      assert.notEqual(invalid.status, 0);
      assert.equal(JSON.parse(invalid.stdout).code, "INPUT_INVALID");
      assert.deepEqual(readdirSync(root).sort(), ["Zy-Mail-install.ps1", "Zy-Mail-install.sh", "bootstrap-online.mjs"]);

      const corrupt = join(root, "corrupt.sh");
      const text = readFileSync(entry, "utf8");
      const altered = text.replace(/^H4sI/m, "A4sI");
      assert.notEqual(altered, text);
      writeFileSync(corrupt, altered);
      const rejected = spawnSync("/bin/sh", [corrupt, "--json"], { cwd: root, env, encoding: "utf8" });
      assert.equal(rejected.status, 1, rejected.stderr);
      assert.equal(JSON.parse(rejected.stdout).code, "UPDATE_BOOTSTRAP_INTEGRITY");
      assert.deepEqual(readdirSync(join(root, ".local", "share", "zy-mail", "toolchain")), []);

      const toolchainTest = join(root, "toolchain-test.sh");
      const probe = "console.log(JSON.stringify({ mode: process.argv[2], node: process.execPath }));\n";
      // Keep the native wrapper and pin validation, and stop before registry access.
      const launcherWithoutRegistry = text.replace(receipt.sha256, digest(probe)).replace(
        /(<<'ZYMAIL_BOOTSTRAP_PAYLOAD'\n)[\s\S]*?(\nZYMAIL_BOOTSTRAP_PAYLOAD$)/mu,
        (_, start, end) => `${start}${gzipSync(probe).toString("base64")}${end}`,
      );
      writeFileSync(toolchainTest, launcherWithoutRegistry, { mode: 0o700 });
      const localEnv = { ...env, PATH: dirname(process.execPath), LC_CTYPE: "C.UTF-8" };
      const runLauncher = (launcher, options = []) => spawnSync(launcher, options, {
        cwd: root, env: localEnv, encoding: "utf8", timeout: 8_000,
      });
      const machine = runLauncher(toolchainTest, ["--json"]);
      assert.equal(machine.status, 0, machine.error?.message || machine.stderr);
      assert.equal(machine.stderr, "");
      assert.deepEqual(JSON.parse(machine.stdout), { mode: "--json", node: process.execPath });
      const human = runLauncher(toolchainTest);
      assert.equal(human.status, 0, human.error?.message || human.stderr);
      assert.ok(human.stderr.includes(`复用本机 Node.js ${process.version}。`), human.stderr);
      assert.deepEqual(JSON.parse(human.stdout), { mode: "--interactive", node: process.execPath });
      assert.deepEqual(readdirSync(join(root, ".local", "share", "zy-mail", "toolchain")), []);

      const coldLauncher = join(root, "cold-toolchain-test.sh");
      // Neutralize both the mirror probes and the archive fetch: the cold path
      // must fail as "no source reachable", not as a real network attempt.
      assert.match(launcherWithoutRegistry, /proxy_curl -q -sS/u);
      assert.match(launcherWithoutRegistry, /proxy_curl "\$@" --output/u);
      writeFileSync(coldLauncher, launcherWithoutRegistry.replace("if find_local_node; then", "if false; then")
        .replaceAll("proxy_curl -q -sS", () => "false -q -sS")
        .replaceAll('proxy_curl "$@" --output', () => 'false "$@" --output'), { mode: 0o700 });
      const cold = runLauncher(coldLauncher);
      assert.equal(cold.status, 1, cold.error?.message || cold.stderr);
      assert.ok(cold.stderr.includes(`正在下载 Node.js ${NODE_VERSION}…`), cold.stderr);
      assert.match(cold.stderr, /无法下载受管 Node\.js 安装包/u);

      const linkedHome = mkdtempSync(join(root, "linked-home-"));
      const outside = mkdtempSync(join(root, "unrelated-"));
      symlinkSync(outside, join(linkedHome, ".local"));
      const redirected = spawnSync("/bin/sh", [entry, "--online", "--json"], {
        cwd: root, env: { ...env, HOME: linkedHome }, encoding: "utf8",
      });
      assert.equal(redirected.status, 1);
      assert.equal(JSON.parse(redirected.stdout).code, "UPDATE_TOOLCHAIN_INVALID");
      assert.deepEqual(readdirSync(outside), []);
    }

    const second = spawnSync(process.execPath, args, { encoding: "utf8" });
    assert.notEqual(second.status, 0);
    for (const name of ["Zy-Mail-install.sh", "Zy-Mail-install.ps1"]) {
      assert.equal(digest(readFileSync(join(root, name))), receipt.launchers[name].sha256);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the archive hash gate falls through bad mirrors, blocks all-bad, and rides the channel CA only on the channel source", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-integrity-test-"));
  try {
    const bootstrap = join(root, "bootstrap-online.mjs");
    const built = spawnSync(process.execPath, [builder, "--output", bootstrap, "--launchers", root], { encoding: "utf8" });
    assert.equal(built.status, 0, built.stderr);
    const receipt = JSON.parse(built.stdout);
    if (process.platform === "win32") return; // the download loop is POSIX-sh behavior
    const text = readFileSync(join(root, "Zy-Mail-install.sh"), "utf8");
    const probe = "console.log(JSON.stringify({ mode: process.argv[2], node: process.execPath }));\n";
    const { nodeMirrorUrl } = readReleaseUpdateProfile();
    const channelOrigin = (nodeMirrorUrl ?? NODE_ORIGIN).replace(/\/$/u, "");
    const GOOD = "synthetic-node-archive-bytes";
    // Pin the archive hash to synthetic bytes a stub curl can serve, keep the
    // native wrapper, and stop before any registry access.
    const pinned = text.replace(receipt.sha256, digest(probe))
      .replace(/(<<'ZYMAIL_BOOTSTRAP_PAYLOAD'\n)[\s\S]*?(\nZYMAIL_BOOTSTRAP_PAYLOAD$)/mu,
        (_, start, end) => `${start}${gzipSync(probe).toString("base64")}${end}`)
      .replaceAll(/node_archive_sha=[a-f0-9]{64}/gu, `node_archive_sha=${digest(GOOD)}`)
      .replace("if find_local_node; then", "if false; then");

    const tmp = join(root, "tmp");
    mkdirSync(tmp);
    const logPath = join(root, "curl.log");
    const publicHosts = NODE_PUBLIC_MIRRORS.map((mirror) => new URL(mirror).host);
    const officialHost = new URL(NODE_ORIGIN).host;
    const channelHost = new URL(channelOrigin).host;
    // The launcher resets PATH to a fixed system list, so a stub on PATH is not
    // reachable. Inject shell functions instead and swap the two call sites:
    // the probe answers with a uniform latency, the fetch serves bytes per host
    // and logs its arguments. Values are literals because the functions run
    // inside the launcher's own shell.
    const withStubs = (badHosts) => {
      const badCases = badHosts.map((host) => `      *${host}*) printf 'tampered' > "$out" ;;`).join("\n");
      const stubs = `stub_probe() { printf '0.01 200'; }
stub_fetch() {
  printf '%s\\n' "$*" >> "${logPath}"
  out=; url=
  while [ $# -gt 0 ]; do
    case "$1" in
      --output) out=$2; shift 2 ;;
      --proto|--proto-redir|--connect-timeout|--max-time|--max-filesize|--cacert) shift 2 ;;
      -*) shift ;;
      *) url=$1; shift ;;
    esac
  done
  case "$url" in
${badCases}
      *) printf '%s' '${GOOD}' > "$out" ;;
  esac
}
`;
      const altered = pinned.replace("#!/bin/sh\n", `#!/bin/sh\n${stubs}`)
        .replaceAll("proxy_curl -q -sS", () => "stub_probe -q -sS")
        .replaceAll('proxy_curl "$@" --output', () => 'stub_fetch "$@" --output');
      assert.ok(altered.includes("stub_fetch"), "the fetch call site must be stubbed");
      return altered;
    };
    const env = { HOME: root, TMPDIR: tmp, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, LC_CTYPE: "C.UTF-8" };
    const run = (name, badHosts) => {
      writeFileSync(join(root, name), withStubs(badHosts), { mode: 0o700 });
      return spawnSync("/bin/sh", [join(root, name), "--json"], { cwd: root, env, encoding: "utf8", timeout: 15_000 });
    };
    const fetchLines = () => readFileSync(logPath, "utf8").split("\n").filter((line) => line.includes("--output"));

    // Every public mirror serves tampered bytes; only the channel source has the
    // pinned archive. The gate must fall through to the channel, carry the CA
    // only on that request, and then proceed past download (extraction of the
    // synthetic bytes fails later, which is a different, later stage).
    const recovered = run("integrity-recover.sh",
      [...new Set([...publicHosts, officialHost])].filter((host) => host !== channelHost));
    assert.equal(recovered.status, 1, recovered.stderr);
    const recoveredEnvelope = JSON.parse(recovered.stdout);
    assert.equal(recoveredEnvelope.code, "UPDATE_TOOLCHAIN_INVALID");
    assert.match(recoveredEnvelope.message, /解压后/u);
    const recoverFetches = fetchLines();
    assert.ok(recoverFetches.length >= 2, "the loop must try the next source after a hash mismatch");
    assert.ok(recoverFetches.at(-1).includes(channelHost), "the channel source must be tried last");
    for (const line of recoverFetches) {
      assert.equal(line.includes("--cacert"), line.includes(channelHost),
        `the channel CA must ride only the channel request: ${line}`);
    }

    // All sources serve tampered bytes: one JSON receipt, INTEGRITY, exit 1.
    writeFileSync(logPath, "");
    const blocked = run("integrity-blocked.sh", [...new Set([...publicHosts, officialHost, channelHost])]);
    assert.equal(blocked.status, 1, blocked.stderr);
    const blockedEnvelope = JSON.parse(blocked.stdout);
    assert.equal(blockedEnvelope.code, "UPDATE_TOOLCHAIN_INTEGRITY");
    assert.ok(fetchLines().length >= 2, "every ranked source must be attempted before blocking");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("proxy values with spaces survive the env -i expansion as single words", () => {
  if (process.platform === "win32") return;
  const root = mkdtempSync(join(tmpdir(), "zymail-proxy-test-"));
  try {
    const bootstrap = join(root, "bootstrap-online.mjs");
    const built = spawnSync(process.execPath, [builder, "--output", bootstrap, "--launchers", root], { encoding: "utf8" });
    assert.equal(built.status, 0, built.stderr);
    const text = readFileSync(join(root, "Zy-Mail-install.sh"), "utf8");
    const fn = text.match(/ {4}proxy_curl\(\) \{[\s\S]*?\n {4}\}/u);
    assert.ok(fn, "the launcher must define proxy_curl");
    const stubDir = join(root, "bin");
    mkdirSync(stubDir);
    writeFileSync(join(stubDir, "curl"), "#!/bin/sh\nprintf 'NO_PROXY=%s\\n' \"$NO_PROXY\"\n", { mode: 0o700 });
    // A bare `$proxy_env` expansion word-split this value and made env treat
    // "127.0.0.1" as the command (exit 127). The quoted-safe expansion must
    // hand curl the whole value as one environment word.
    const script = `#!/bin/sh
PATH="${stubDir}:$PATH"
export PATH
NO_PROXY="localhost, 127.0.0.1"
HTTPS_PROXY="http://proxy.example:8080"
export NO_PROXY HTTPS_PROXY
${fn[0]}
proxy_curl --check
`;
    const scriptPath = join(root, "proxy-check.sh");
    writeFileSync(scriptPath, script, { mode: 0o700 });
    const run = spawnSync("/bin/sh", [scriptPath], { encoding: "utf8", timeout: 8_000 });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, "NO_PROXY=localhost, 127.0.0.1\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
