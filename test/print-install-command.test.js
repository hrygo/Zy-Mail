process.env.ZYMAIL_MEGACUBE_REGISTRY_ORIGIN = "https://registry.example.test:18443";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { latestLauncherDownloadBase, launcherRevision } from "../scripts/lib/release-launcher-location.js";
import { buildInstallCommands, LAUNCHER_FILES } from "../scripts/print-install-command.js";
import { environmentSnapshot, sha256 } from "../scripts/lib/private-release-receipts.js";
import { isolatedEnvironment } from "../scripts/lib/task-runner.js";
import { readReleaseEnvironment } from "../scripts/release-update-profile.js";

const CA = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";

// Windows PowerShell 5.1 warms its module and console host state per isolated
// profile. On a cold CI runner that start-up alone outlives a 20s spawn limit,
// which then reads as a product hang although the command never got to run.
// The spawn stays bounded; it only outlasts that cold start.
const POWERSHELL_START_TIMEOUT_MS = 180_000;

test("channel CA travels inside both commands", () => {
  const commands = buildInstallCommands({
    registryUrl: "https://registry.example.test:18443/zymail-registry/", ca: CA, channel: "development", version: "1.20.4",
  });
  const encoded = Buffer.from(CA, "utf8").toString("base64");
  assert.equal(commands.base, "https://registry.example.test:18443/zymail-install/development/latest");
  assert.ok(commands.shell.includes(encoded));
  assert.ok(commands.windows.includes(encoded));
  assert.ok(commands.shell.includes('--cacert "$T/ca.pem"'));
  assert.ok(commands.windows.includes('--cacert "$t\\ca.pem"'));
  assert.ok(commands.windows.includes("--ssl-no-revoke"));
  assert.ok(commands.shell.endsWith(`sh "$T/zi.sh"; rm -rf "$T"`));
});

test("a public certificate omits the CA material", () => {
  const commands = buildInstallCommands({
    registryUrl: "https://registry.example.com", ca: null, channel: "production", version: "1.20.4",
  });
  assert.ok(!commands.shell.includes("--cacert"));
  assert.ok(!commands.windows.includes("--cacert"));
  assert.ok(!commands.shell.includes("base64 -d"));
  assert.equal(commands.base, "https://registry.example.com/zymail-install/production/1.20.4");
  assert.ok(commands.shell.includes(`${commands.base}/${LAUNCHER_FILES.shell}`));
  assert.ok(commands.windows.includes(`${commands.base}/${LAUNCHER_FILES.windows}`));
});

test("the launcher sits on the origin, not under the npm registry path", () => {
  const commands = buildInstallCommands({
    registryUrl: "https://host.example.com:18443/zymail-registry/", ca: null, channel: "development", version: "1.20.4",
  });
  assert.equal(commands.base, "https://host.example.com:18443/zymail-install/development/1.20.4");
  assert.ok(commands.shell.includes(`/${LAUNCHER_FILES.shell}`));
  assert.ok(commands.windows.includes(`/${LAUNCHER_FILES.windows}`));
});

test("MegaCube development releases use the same latest URLs as the versionless install command", () => {
  const options = { registryUrl: "https://registry.example.test:18443/zymail-registry/", channel: "development" };
  const stable = buildInstallCommands(options);
  assert.equal(stable.base, "https://registry.example.test:18443/zymail-install/development/latest");
  for (const version of ["1.21.2", "1.21.3"]) {
    const commands = buildInstallCommands({ ...options, version });
    assert.equal(commands.base, stable.base);
    assert.equal(commands.shell, stable.shell);
    assert.equal(commands.windows, stable.windows);
  }
  assert.throws(() => buildInstallCommands({ ...options, version: "1.21" }), /VERSION_INVALID/u);
});

test("channels without a fixed launcher entrance require an application version", () => {
  const registryUrl = "https://registry.example.test:18443/zymail-registry/";
  assert.throws(() => buildInstallCommands({ registryUrl, channel: "production" }), /VERSION_INVALID/u);
  assert.throws(() => buildInstallCommands({
    registryUrl: "https://host.example.com:18443/zymail-registry/", channel: "development",
  }), /VERSION_INVALID/u);
  const commands = buildInstallCommands({ registryUrl, channel: "production", version: "1.20.4" });
  assert.equal(commands.base, "https://registry.example.test:18443/zymail-install/production/1.20.4");
});

test("the latest launcher URL helper accepts a publisher's fixture origin", () => {
  const base = latestLauncherDownloadBase({
    registryUrl: "https://host.example.com:18443/zymail-registry/", channel: "development",
  });
  assert.equal(base, "https://host.example.com:18443/zymail-install/development/latest");
});

test("an unsafe registry or version is refused", () => {
  assert.throws(() => buildInstallCommands({
    registryUrl: "http://host.example.com/", ca: null, channel: "development", version: "1.20.4",
  }), /REGISTRY_URL_INVALID/u);
  assert.throws(() => buildInstallCommands({
    registryUrl: "https://user:pass@host.example.com/", ca: null, channel: "development", version: "1.20.4",
  }), /REGISTRY_URL_INVALID/u);
  assert.throws(() => buildInstallCommands({
    registryUrl: "https://host.example.com/", ca: null, channel: "development", version: "1.20",
  }), /VERSION_INVALID/u);
  assert.throws(() => buildInstallCommands({
    registryUrl: "https://host.example.com/", ca: null, channel: "../escape", version: "1.20.4",
  }), /CHANNEL_INVALID/u);
  for (const unsafeCaFile of ["", 'ca"$(id).pem', "ca`id`.pem", "dir/ca.pem", "ca\n.pem"]) {
    assert.throws(() => buildInstallCommands({
      registryUrl: "https://host.example.com/", caFile: unsafeCaFile, channel: "development", version: "1.20.4",
    }), /CA_FILE_INVALID/u);
  }
});

test("every download stays on HTTPS and Windows never runs a stale launcher", () => {
  for (const options of [
    { registryUrl: "https://host.example.com/", ca: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n", channel: "development", version: "1.20.4" },
    { registryUrl: "https://host.example.com/", ca: null, channel: "production", version: "1.20.4" },
    { registryUrl: "https://host.example.com/", caFile: "Zy-Mail 根证书.pem", channel: "development", version: "1.20.4" },
  ]) {
    const commands = buildInstallCommands(options);
    for (const text of [commands.shell, commands.windows]) {
      assert.ok(text.includes("--proto '=https' --proto-redir '=https'"), text);
    }
    // PowerShell 5.1 has no `&&`; the execution must be gated on curl's exit code
    // and abort via `throw` so an interactive terminal stays open to show the error.
    assert.ok(commands.windows.includes("if ($LASTEXITCODE -eq 0) { powershell"), commands.windows);
    assert.ok(commands.windows.includes('else { throw "安装脚本下载失败，请检查网络后重试" }'), commands.windows);
    assert.ok(!commands.windows.includes("exit 1"), commands.windows);
    assert.ok(!/;\s*powershell/.test(commands.windows), commands.windows);
  }
});

test("a saved certificate is referenced by name on Unix and discovered on Windows", () => {
  const commands = buildInstallCommands({
    registryUrl: "https://registry.example.test:18443/zymail-registry/", caFile: "Zy-Mail 根证书.pem",
    channel: "development", version: "1.20.4",
  });
  assert.ok(commands.shell.includes('--cacert "Zy-Mail 根证书.pem"'));
  assert.ok(commands.shell.includes("-o Zy-Mail-install.sh"));
  // Windows consoles can mangle non-ASCII literals, so the command must not spell the name.
  assert.ok(commands.windows.includes("Get-ChildItem *.pem"));
  assert.ok(!commands.windows.includes("根证书"));
  assert.ok(commands.windows.includes("--ssl-no-revoke"));
});

test("receipt-pinned commands authenticate the launcher and preserve its exit status", (t) => {
  const launcher = "#!/bin/sh\nprintf 'ran\\n'\nexit 7\n";
  const facts = Object.values(LAUNCHER_FILES).map((name) => ({
    name, bytes: Buffer.byteLength(launcher), sha256: createHash("sha256").update(launcher).digest("hex"),
    url: `https://portal.example.test/revisions/42/${name}`,
  }));
  const launcherReceipt = { launcher_revision: launcherRevision(facts), launchers: facts };
  const opts = { channel: "development", indexTag: "latest", version: "1.21.2", launcherReceipt };
  const commands = buildInstallCommands(opts);
  assert.equal(commands.base, "https://portal.example.test/revisions/42");
  assert.match(commands.windows, /Get-FileHash -InputStream.*UPDATE_LAUNCHER_INTEGRITY.*"-ExecutionPolicy","RemoteSigned".*-File/u);
  assert.match(commands.windows, /finally.*Remove-Item/);
  assert.doesNotMatch(commands.windows, /ExecutionPolicy Bypass/);
  assert.throws(() => buildInstallCommands({
    ...opts, launcherReceipt: { ...launcherReceipt, launcher_revision: "0".repeat(64) },
  }), /LAUNCHER_REVISION_MISMATCH/);

  if (process.platform === "win32") return;
  const home = mkdtempSync(join(tmpdir(), "zymail-command-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const payload = join(home, "payload");
  const curl = join(home, "curl");
  writeFileSync(curl, '#!/bin/sh\nwhile [ "$1" != -o ]; do shift; done\ncp "$PAYLOAD" "$2"\n', { mode: 0o700 });
  const env = { HOME: home, TMPDIR: home, PATH: home + ":/usr/bin:/bin", PAYLOAD: payload };
  execFileSync("/bin/sh", ["-n", "-c", commands.shell], { env });
  writeFileSync(payload, launcher);
  const good = spawnSync("/bin/sh", ["-c", commands.shell], { env, encoding: "utf8" });
  assert.equal(good.status, 7, good.stderr);
  assert.equal(good.stdout, "ran\n");
  writeFileSync(payload, launcher.replace("ran", "bad"));
  const bad = spawnSync("/bin/sh", ["-c", commands.shell], { env, encoding: "utf8" });
  assert.notEqual(bad.status, 0);
  assert.equal(bad.stdout, "");
  assert.match(bad.stderr, /UPDATE_LAUNCHER_INTEGRITY/);
  assert.deepEqual(readdirSync(home).sort(), ["curl", "payload"]);
});

test("the Windows delivery command runs only the verified launcher under the applicable policy", {
  skip: process.platform !== "win32",
}, (t) => {
  const root = mkdtempSync(join(tmpdir(), "zymail Windows command "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = isolatedEnvironment(root, process.env);
  const payload = join(root, "launcher.ps1");
  const launcher = "$ProgressPreference = 'SilentlyContinue'; "
    + "[Console]::WriteLine((@{exit_code=10; policy=(Get-ExecutionPolicy).ToString()} | ConvertTo-Json -Compress)); exit 10\r\n";
  const launchers = Object.values(LAUNCHER_FILES).map((name) => ({
    name, bytes: Buffer.byteLength(launcher), sha256: sha256(launcher), url: `https://portal.example.test/revisions/42/${name}`,
  }));
  const { windows } = buildInstallCommands({
    channel: "development", indexTag: "latest", version: "1.21.2",
    launcherReceipt: { launcher_revision: launcherRevision(launchers), launchers },
  });
  // Render the real one-liner. Model the unconfigured client and locked-down
  // scopes even on Windows Server CI. Use the native policy for the child and
  // the parent's effective policy, and serve fixture bytes without a network.
  const driver = String.raw`
    $ProgressPreference = 'SilentlyContinue'
    $ErrorActionPreference = 'Stop'
    $before = Microsoft.PowerShell.Security\Get-ExecutionPolicy
    function Get-ExecutionPolicy {
      param([switch]$List)
      if (-not $List) { Microsoft.PowerShell.Security\Get-ExecutionPolicy; return }
      if ($env:ZYMAIL_TEST_POLICY_SCOPE) {
        [pscustomobject]@{Scope=$env:ZYMAIL_TEST_POLICY_SCOPE; ExecutionPolicy='Restricted'}
      }
    }
    function curl.exe {
      if ($env:ZYMAIL_TEST_FAILED_DOWNLOAD -eq '1') { $global:LASTEXITCODE=22; return }
      $output = $args[([Array]::IndexOf($args, '-o') + 1)]
      [IO.File]::Copy($env:ZYMAIL_TEST_LAUNCHER, $output)
      $global:LASTEXITCODE=0
    }
    try { ${windows} } catch { [Console]::Error.WriteLine($_.Exception.Message) }
    if ((Microsoft.PowerShell.Security\Get-ExecutionPolicy) -ne $before) { throw 'Parent policy changed' }
    exit $LASTEXITCODE
  `;
  const command = Buffer.from(driver, "utf16le").toString("base64");
  function run(policy, { scope = "", failed = false } = {}) {
    const startedAt = Date.now();
    const result = spawnSync("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", policy, "-EncodedCommand", command,
    ], {
      cwd: root, env: {
        ...env, ZYMAIL_TEST_LAUNCHER: payload, ZYMAIL_TEST_POLICY_SCOPE: scope, ZYMAIL_TEST_FAILED_DOWNLOAD: failed ? "1" : "0",
      }, encoding: "utf8", timeout: POWERSHELL_START_TIMEOUT_MS, windowsHide: true,
      // An empty stdin keeps a script that probes the console from waiting on
      // the parent's pipe instead of exiting.
      input: "",
    });
    // stderr is unbuffered, so a slow start stays visible even when the runner
    // kills the file before its buffered TAP output is written.
    const elapsedMs = Date.now() - startedAt;
    if (elapsedMs >= 5_000) process.stderr.write(`[print-install-command] powershell.exe start ${elapsedMs}ms\n`);
    assert.ifError(result.error);
    assert.doesNotMatch(result.stderr, /Parent policy changed/u);
    assert.deepEqual(readdirSync(env.TEMP).filter((name) => name.startsWith("zymail-install-")), [],
      "delivery must remove its staging directory");
    return result;
  }

  writeFileSync(payload, launcher);
  const good = run("Restricted");
  assert.equal(good.status, 10, good.stderr);
  assert.equal(good.stderr, "");
  assert.deepEqual(JSON.parse(good.stdout.trim()), { exit_code: 10, policy: "RemoteSigned" });
  for (const scope of ["MachinePolicy", "UserPolicy", "CurrentUser", "LocalMachine"]) {
    const blocked = run("Restricted", { scope });
    assert.equal(blocked.status, 1, blocked.stderr);
    assert.equal(blocked.stdout, "");
  }
  const allSigned = run("AllSigned");
  assert.equal(allSigned.status, 1, allSigned.stderr);
  assert.equal(allSigned.stdout, "");

  const failedDownload = run("Restricted", { failed: true });
  assert.equal(failedDownload.status, 1);
  assert.equal(failedDownload.stdout, "");
  assert.match(failedDownload.stderr, /UPDATE_LAUNCHER_DOWNLOAD_FAILED/u);
  writeFileSync(payload, launcher.replace("exit 10", "exit 11"));
  const tampered = run("Restricted");
  assert.equal(tampered.status, 1);
  assert.equal(tampered.stdout, "");
  assert.match(tampered.stderr, /UPDATE_LAUNCHER_INTEGRITY/u);
});

test("the unified release receipt emits only its env-bound launchers and checks the original revision", (t) => {
  const home = mkdtempSync(join(tmpdir(), "zymail-job-command-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const envFile = join(home, "release.env");
  const { publicKey } = generateKeyPairSync("ed25519");
  const registry = "https://registry.example.test/npm/";
  writeFileSync(envFile, "INDEX_TAG=latest\nKEY_ID=fixture\nREGISTRY_URL=" + registry
    + '\nPUBLIC_KEY="' + publicKey.export({ type: "spki", format: "pem" }) + '"\n');
  const originals = Object.values(LAUNCHER_FILES).map((name) => ({
    name, bytes: Buffer.byteLength(name), sha256: sha256(name),
  }));
  const revision = launcherRevision(originals);
  const launcherBase = "https://portal.example.test/launchers/" + revision;
  const receipt = {
    schema_version: 1, channel: "development", index_tag: "latest", version: "1.21.2",
    launcher_revision: revision, launcher_base: launcherBase,
    environment_fingerprint: sha256(JSON.stringify(environmentSnapshot(readReleaseEnvironment({ envFile }), revision))),
    launchers: originals,
    target_readback: originals.map((file) => ({ ...file, url: launcherBase + "/" + file.name })),
  };
  const path = join(home, "release-job.json");
  const cli = fileURLToPath(new URL("../scripts/print-install-command.js", import.meta.url));
  const print = () => spawnSync(process.execPath, [cli, "--env-file", envFile, "--launcher-receipt", path, "--json"], { encoding: "utf8" });
  writeFileSync(path, JSON.stringify(receipt));
  const good = print();
  assert.equal(good.status, 0, good.stderr);
  const commands = JSON.parse(good.stdout);
  assert.equal(commands.base, launcherBase);
  assert.ok(commands.shell.includes(originals[0].sha256));
  assert.ok(commands.windows.includes(originals[1].sha256));
  const changed = structuredClone(receipt);
  changed.target_readback[0].bytes++;
  writeFileSync(path, JSON.stringify(changed));
  assert.match(print().stderr, /LAUNCHER_REVISION_MISMATCH/u);
  writeFileSync(path, JSON.stringify(receipt));
  writeFileSync(envFile, "INDEX_TAG=latest\nKEY_ID=fixture\nREGISTRY_URL=https://other.example.test/npm/\n"
    + 'PUBLIC_KEY="' + publicKey.export({ type: "spki", format: "pem" }) + '"\n');
  assert.match(print().stderr, /LAUNCHER_RECEIPT_MISMATCH/u);
});
