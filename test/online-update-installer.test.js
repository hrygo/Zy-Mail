import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, win32 } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";

import { resolvePlatformPaths } from "../src/platform/paths.js";
import { runVerifiedInstaller } from "../src/update/installer.js";

const ready = { schema_version: 1, status: "ready", phase: "verification", exit_code: 0,
  completion: { overall: "ready" }, installation: { status: "installed", version: "1.19.0" },
  skill: { targets: ["/synthetic/skill"] } };

const stagedHandoff = {
  ...ready,
  phase: "migration_handoff",
  installation: { status: "staged", version: "1.19.0" },
  migration: {
    job_id: "job_fixture",
    migration_handoff: {
      status: "pending",
      source_version: "1.18.0",
      target_version: "1.19.0",
      backup_path: "/synthetic/backup/mail.db",
      handoff_path: "/synthetic/handoff.json",
      prompt: "Migrate the verified snapshot",
    },
  },
};

function mockChild({ output = JSON.stringify(ready), errorOutput = "", exitCode = 0, signal = null, spawnError } = {}) {
  const calls = [];
  let didKill = false;
  function spawn(command, args, options) {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => { didKill = true; };
    setImmediate(() => {
      if (spawnError) child.emit("error", spawnError);
      child.stdout.end(output);
      for (const chunk of [].concat(errorOutput)) child.stderr.write(chunk);
      child.stderr.end();
      child.emit("close", exitCode, signal);
    });
    return child;
  }
  return { spawn, calls, get didKill() { return didKill; } };
}

function local(t) {
  const home = mkdtempSync(join(tmpdir(), "zymail-installer-launch-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const windows = process.platform === "win32";
  const platform = windows ? "win32" : "linux";
  const stage = join(home, "stage space $");
  const releaseRoot = join(stage, "platform-release");
  const packagePath = join(releaseRoot, "packages", "zymail-1.19.0.tgz");
  const contextPath = join(stage, "context.json");
  mkdirSync(stage, { mode: 0o700 });
  mkdirSync(dirname(packagePath), { recursive: true });
  writeFileSync(join(releaseRoot, windows ? "setup.ps1" : "install.sh"), "verified fixture", { mode: 0o700 });
  writeFileSync(packagePath, "application");
  writeFileSync(contextPath, "{}", { mode: 0o600 });
  const config = { nodePath: windows ? join(home, "approved", "node.exe") : "/approved/bin/node" };
  const realpath = (value) => {
    if (windows && value.startsWith("\\\\?\\GLOBALROOT\\SystemRoot\\")) return "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    if (value === config.nodePath) return realpathSync.native(process.execPath);
    return realpathSync.native(value);
  };
  return { prepared: { releaseRoot, packagePath }, contextPath, config,
    platform, realpath, paths: { home, ...resolvePlatformPaths({ platform, home, xdgDataHome: join(home, "custom-data") }) },
    env: { PATH: "/untrusted/shims", HTTP_PROXY: "secret-proxy", npm_config_userconfig: "secret-npmrc", NODE_OPTIONS: "untrusted-loader",
      LD_PRELOAD: "untrusted-library", ZYMAIL_HOME: "/untrusted/mail", XDG_DATA_HOME: "/untrusted/app", LANG: "zh_CN.UTF-8",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/synthetic/user/bus", XDG_RUNTIME_DIR: "/synthetic/user" },
  };
}

test("POSIX launches the verified script with literal argv and resolved installation roots", { skip: process.platform === "win32" }, async (t) => {
  const fixture = local(t);
  const child = mockChild({ errorOutput: "diagnostic secret should never leave the pipe" });
  const result = await runVerifiedInstaller({ ...fixture, spawn: child.spawn });
  assert.deepEqual(result, { receipt: ready, exitCode: 0 });
  const [{ command, args, options }] = child.calls;
  assert.equal(command, "/bin/sh");
  assert.deepEqual(args, [join(fixture.prepared.releaseRoot, "install.sh"), "--agent", "--json", "--no-open",
    "--package", fixture.prepared.packagePath, "--managed-context", fixture.contextPath]);
  assert.equal(options.cwd, fixture.prepared.releaseRoot);
  assert.equal(options.shell, false);
  assert.equal(options.detached, true);
  assert.deepEqual(options.stdio, ["ignore", "pipe", "pipe"]);
  assert.equal(options.env.PATH.split(posix.delimiter)[0], "/approved/bin");
  assert.equal(options.env.HOME, fixture.paths.home);
  assert.equal(options.env.ZYMAIL_HOME, fixture.paths.zymailHome);
  assert.equal(options.env.XDG_DATA_HOME, dirname(fixture.paths.appRoot));
  assert.equal(options.env.DBUS_SESSION_BUS_ADDRESS, fixture.env.DBUS_SESSION_BUS_ADDRESS);
  assert.doesNotMatch(JSON.stringify(options), /untrusted|secret-proxy|secret-npmrc/);
  assert.equal(Object.hasOwn(options, "signal"), false);
});

test("validates current and legacy staged receipts with pending migration handoffs", async (t) => {
  const fixture = local(t);
  const child = mockChild({ output: JSON.stringify(stagedHandoff) });
  assert.deepEqual(await runVerifiedInstaller({ ...fixture, spawn: child.spawn }), {
    receipt: stagedHandoff,
    exitCode: 0,
  });

  const pendingReceipt = {
    ...stagedHandoff, status: "needs_user_action", exit_code: 10, completion: { overall: "needs_action" },
  };
  const pendingChild = mockChild({ output: JSON.stringify(pendingReceipt), exitCode: 10 });
  assert.deepEqual(await runVerifiedInstaller({ ...fixture, spawn: pendingChild.spawn }), {
    receipt: pendingReceipt,
    exitCode: 10,
  });
  const pendingWrongCompletion = { ...pendingReceipt, completion: { overall: "ready" } };
  const invalidPending = mockChild({ output: JSON.stringify(pendingWrongCompletion), exitCode: 10 });
  await assert.rejects(runVerifiedInstaller({ ...fixture, spawn: invalidPending.spawn }), {
    code: "UPDATE_INSTALLER_OUTPUT_INVALID",
  });

  const missingHandoff = structuredClone(stagedHandoff);
  delete missingHandoff.migration;
  const invalid = mockChild({ output: JSON.stringify(missingHandoff) });
  await assert.rejects(runVerifiedInstaller({ ...fixture, spawn: invalid.spawn }), {
    code: "UPDATE_INSTALLER_OUTPUT_INVALID",
  });

  for (const mutate of [
    (receipt) => { receipt.migration.migration_handoff.backup_path = "relative/mail.db"; },
    (receipt) => { receipt.migration.migration_handoff.prompt = "\u0000private"; },
    (receipt) => { receipt.migration.job_id = "../private"; },
  ]) {
    const malformed = structuredClone(stagedHandoff);
    mutate(malformed);
    const child = mockChild({ output: JSON.stringify(malformed) });
    await assert.rejects(runVerifiedInstaller({ ...fixture, spawn: child.spawn }), {
      code: "UPDATE_INSTALLER_OUTPUT_INVALID",
    });
  }
});

test("a standalone first install launches the signed package with isolated anonymous npm settings", {
  skip: process.platform === "win32",
}, async (t) => {
  const fixture = local(t);
  const child = mockChild();
  const config = { ...fixture.config, dependencyRegistryUrl: "https://npm.example.invalid/",
    chromiumMirrorUrl: "https://chromium.example.invalid/", caFile: join(fixture.paths.home, "public-ca.pem") };
  const selectRegistry = async () => ({ registry: config.dependencyRegistryUrl, source: "channel_registry", latency_ms: null });
  assert.deepEqual(await runVerifiedInstaller({ ...fixture, config, standalone: true, spawn: child.spawn, selectRegistry }),
    { receipt: ready, exitCode: 0 });
  const [{ args, options }] = child.calls;
  assert.deepEqual(args, [join(fixture.prepared.releaseRoot, "install.sh"), "--agent", "--json", "--no-open",
    "--package", fixture.prepared.packagePath]);
  assert.equal(options.env.npm_config_registry, config.dependencyRegistryUrl);
  assert.equal(options.env.npm_config_cafile, config.caFile);
  assert.equal(options.env.npm_config_prefer_offline, "true");
  assert.equal(options.env.ZYMAIL_ONLINE_INSTALL, "1");
  assert.equal(dirname(dirname(options.env.npm_config_cache)), fixture.paths.appRoot);
  assert.equal(options.env.PLAYWRIGHT_DOWNLOAD_HOST, "https://chromium.example.invalid");
  assert.notEqual(options.env.npm_config_userconfig, fixture.env.npm_config_userconfig);
  assert.doesNotMatch(JSON.stringify(options), /untrusted|secret-proxy|secret-npmrc/);
});

test("a standalone install forwards validated proxy variables and drops malformed values", {
  skip: process.platform === "win32",
}, async (t) => {
  const fixture = local(t);
  const child = mockChild();
  const selectRegistry = async () => ({ registry: "https://registry.npmmirror.com/", source: "public_mirror", latency_ms: 20 });
  await runVerifiedInstaller({
    ...fixture,
    standalone: true,
    spawn: child.spawn,
    selectRegistry,
    env: {
      ...fixture.env,
      HTTPS_PROXY: "https://proxy.corp.invalid:8443",
      HTTP_PROXY: "secret-proxy",
      ALL_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "localhost, 127.0.0.1",
      no_proxy: "bad\nvalue",
    },
  });
  const [{ options }] = child.calls;
  assert.equal(options.env.HTTPS_PROXY, "https://proxy.corp.invalid:8443");
  assert.equal(options.env.HTTP_PROXY, undefined);
  assert.equal(options.env.ALL_PROXY, "http://127.0.0.1:7890");
  assert.equal(options.env.NO_PROXY, "localhost, 127.0.0.1");
  assert.equal(options.env.no_proxy, undefined);
  assert.equal(options.env.NODE_USE_ENV_PROXY, "1");
  assert.doesNotMatch(JSON.stringify(options), /secret-proxy|bad\\nvalue/);
});

test("standalone recovery passes the guarded context without probing dependency mirrors", {
  skip: process.platform === "win32",
}, async (t) => {
  const fixture = local(t);
  const child = mockChild();
  let mirrorProbes = 0;
  await runVerifiedInstaller({
    ...fixture, standalone: true, standaloneAuthorization: true, localRecovery: true,
    spawn: child.spawn, selectRegistry: () => { mirrorProbes++; },
  });
  const [{ args, options }] = child.calls;
  assert.deepEqual(args.slice(-2), ["--managed-context", fixture.contextPath]);
  assert.equal(options.env.ZYMAIL_ONLINE_AUTHORIZATION_CONTEXT, fixture.contextPath);
  assert.equal(options.env.npm_config_registry, undefined);
  assert.equal(mirrorProbes, 0);
});

test("the signed installer exposes only bounded progress events and still returns one receipt", async (t) => {
  const fixture = local(t);
  const child = mockChild({ errorOutput: [
    "private connection log\nZYMAIL_INSTALL_",
    'PROGRESS {"stage":"npm"}\nZYMAIL_INSTALL_PROGRESS {"stage":"https://private.invalid"}\n',
    `${"x".repeat(500)}`,
    'ZYMAIL_INSTALL_PROGRESS {"stage":"offline_runtime"}\n',
    'ZYMAIL_INSTALL_PROGRESS {"stage":"chromium_download","percent":20,"totalMiB":110,"message":"private"}\r\n',
  ] });
  const progress = [];
  const result = await runVerifiedInstaller({ ...fixture, spawn: child.spawn, onProgress: (event) => progress.push(event) });
  assert.deepEqual(progress, [{ stage: "npm" }, { stage: "chromium_download", percent: 20, totalMiB: 110 }]);
  assert.deepEqual(result, { receipt: ready, exitCode: 0 });
  assert.equal(child.calls[0].options.env.ZYMAIL_INSTALL_PROGRESS, "1");
});

test("a standalone install without a mirror allows the regular Chromium download and offline npm fallback", {
  skip: process.platform === "win32",
}, async (t) => {
  const fixture = local(t);
  const child = mockChild();
  const selectRegistry = async () => ({ registry: null, source: "offline", latency_ms: null });
  await runVerifiedInstaller({ ...fixture, standalone: true, spawn: child.spawn, selectRegistry });
  const [{ args, options }] = child.calls;
  assert.equal(args.some((arg) => arg.startsWith("--chromium")), false);
  assert.equal(options.env.PLAYWRIGHT_DOWNLOAD_HOST, undefined);
  assert.equal(options.env.npm_config_offline, "true");
});

test("a standalone install prefers a reachable public mirror without the channel CA", {
  skip: process.platform === "win32",
}, async (t) => {
  const fixture = local(t);
  const child = mockChild();
  const config = { ...fixture.config, dependencyRegistryUrl: "https://npm.example.invalid/",
    caFile: join(fixture.paths.home, "public-ca.pem") };
  const selectRegistry = async () => ({ registry: "https://registry.npmmirror.com/", source: "public_mirror", latency_ms: 42 });
  await runVerifiedInstaller({ ...fixture, config, standalone: true, spawn: child.spawn, selectRegistry });
  const [{ options }] = child.calls;
  assert.equal(options.env.npm_config_registry, "https://registry.npmmirror.com/");
  assert.equal(options.env.npm_config_cafile, undefined);
  assert.equal(options.env.npm_config_offline, undefined);
  assert.equal(options.env.npm_config_strict_ssl, "true");
});

test("a failing mirror selector still installs through the channel registry", {
  skip: process.platform === "win32",
}, async (t) => {
  const fixture = local(t);
  const child = mockChild();
  const config = { ...fixture.config, dependencyRegistryUrl: "https://npm.example.invalid/",
    caFile: join(fixture.paths.home, "public-ca.pem") };
  const selectRegistry = async () => { throw new Error("probe exploded"); };
  await runVerifiedInstaller({ ...fixture, config, standalone: true, spawn: child.spawn, selectRegistry });
  const [{ options }] = child.calls;
  assert.equal(options.env.npm_config_registry, "https://npm.example.invalid/");
  assert.equal(options.env.npm_config_cafile, config.caFile);
});

test("a real POSIX child receives contextual file paths literally and emits one receipt", { skip: process.platform === "win32" }, async (t) => {
  const fixture = local(t);
  // The fixture never calls the product installer. It checks that its own
  // positional paths survive process launch exactly, including whitespace.
  const script = `#!/bin/sh
set -eu
[ "$1" = "--agent" ] && [ "$2" = "--json" ] && [ "$3" = "--no-open" ] || exit 1
[ "$4" = "--package" ] && [ -f "$5" ] && [ "$(cat "$5")" = "application" ] || exit 1
[ "$6" = "--managed-context" ] && [ -f "$7" ] && [ "$(cat "$7")" = "{}" ] || exit 1
printf '%s\\n' '${JSON.stringify(ready)}'
`;
  writeFileSync(join(fixture.prepared.releaseRoot, "install.sh"), script);
  assert.deepEqual(await runVerifiedInstaller(fixture), { receipt: ready, exitCode: 0 });
});

test("a real Windows child receives literal installer arguments and emits its receipt", {
  skip: process.platform !== "win32",
}, async (t) => {
  const fixture = local(t);
  const { home } = fixture.paths;
  const paths = { home, ...resolvePlatformPaths({
    platform: "win32", home, localAppData: join(home, "local"), appData: join(home, "roaming"),
  }) };
  const handoff = { schema_version: 1, status: "needs_user_action", phase: "browser", exit_code: 10, next_actions: [] };
  writeFileSync(join(fixture.prepared.releaseRoot, "setup.ps1"), `
param([switch]$Agent, [switch]$Json, [switch]$NoOpen, [string]$Package, [string]$ManagedContext)
if (-not ($Agent -and $Json -and $NoOpen)) { exit 91 }
if ([IO.File]::ReadAllText($Package) -ne 'application' -or [IO.File]::ReadAllText($ManagedContext) -ne '{}') { exit 92 }
if ($env:NODE_USE_SYSTEM_CA -ne '1' -or $env:NODE_EXTRA_CA_CERTS -or $env:ZYMAIL_ONLINE_INSTALL -ne '1') { exit 93 }
[Console]::WriteLine('${JSON.stringify(handoff)}')
exit 10
`);
  const result = await runVerifiedInstaller({
    ...fixture, paths, config: { nodePath: process.execPath }, realpath: realpathSync.native,
    env: { ...fixture.env, NODE_USE_SYSTEM_CA: "0", NODE_EXTRA_CA_CERTS: "C:\\ambient\\untrusted.pem" },
  });
  assert.deepEqual(result, { receipt: handoff, exitCode: 10 });
});

test("Windows resolves PowerShell by OS alias and uses fixed-drive stage and install paths", async () => {
  const home = "C:\\Users\\Current Account";
  const stage = "D:\\Work area\\staging";
  const releaseRoot = win32.join(stage, "platform", "release");
  const packagePath = win32.join(releaseRoot, "packages", "zymail-1.19.0.tgz");
  const contextPath = win32.join(stage, "context.json");
  const nodePath = "C:\\Approved Tools\\node.exe";
  const powershell = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
  const paths = { home, ...resolvePlatformPaths({ platform: "win32", home, localAppData: "C:\\User Data\\Local", appData: "C:\\User Data\\Roaming" }) };
  const child = mockChild();
  const realpaths = [];
  const directories = [stage, win32.join(stage, "platform"), releaseRoot, win32.dirname(packagePath)];
  const lstat = (value) => ({ isSymbolicLink: () => false, isDirectory: () => directories.includes(value),
    isFile: () => [win32.join(releaseRoot, "setup.ps1"), packagePath, contextPath, nodePath].includes(value), nlink: 1 });
  const fixture = { platform: "win32", prepared: { releaseRoot, packagePath }, contextPath, config: { nodePath }, paths,
    realpath(value) { realpaths.push(value); return value.startsWith("\\\\?\\GLOBALROOT\\SystemRoot\\") ? powershell : value; },
    lstat, access: () => {}, spawn: child.spawn,
    env: { Path: "C:\\Untrusted", SystemRoot: "C:\\Untrusted", Windir: "C:\\Untrusted", TEMP: "C:\\Untrusted",
      APPDATA: "C:\\Untrusted", LOCALAPPDATA: "C:\\Untrusted", USERNAME: "Synthetic", HTTPS_PROXY: "secret-proxy" } };
  await runVerifiedInstaller(fixture);
  const [{ command, args, options }] = child.calls;
  assert.equal(command, powershell);
  assert.ok(realpaths.some((path) => path.startsWith("\\\\?\\GLOBALROOT\\SystemRoot\\")));
  assert.deepEqual(args, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", win32.join(releaseRoot, "setup.ps1"),
    "-Agent", "-Json", "-NoOpen", "-Package", packagePath, "-ManagedContext", contextPath]);
  assert.equal(options.detached, false);
  assert.equal(options.env.Path.split(win32.delimiter)[0], win32.dirname(nodePath));
  assert.equal(options.env.SystemRoot, "C:\\Windows");
  assert.equal(options.env.LOCALAPPDATA, "C:\\User Data\\Local");
  assert.equal(options.env.APPDATA, "C:\\User Data\\Roaming");
  assert.equal(options.env.USERPROFILE, home);
  assert.equal(options.env.USERNAME, "Synthetic");
  assert.equal(options.env.NODE_USE_SYSTEM_CA, "1");
  assert.doesNotMatch(JSON.stringify(options), /Untrusted|secret-proxy/);

  await assert.rejects(runVerifiedInstaller({ ...fixture, contextPath: "\\\\server\\share\\context.json" }),
    { code: "UPDATE_INSTALLER_INPUT_INVALID" });
  await assert.rejects(runVerifiedInstaller({ ...fixture, realpath(path) {
    return path === stage ? "\\\\server\\share\\staging" : fixture.realpath(path);
  } }), { code: "UPDATE_INSTALLER_INPUT_INVALID" });
  assert.equal(child.calls.length, 1);
});

test("the staging boundary rejects external paths, symlinks and multiply linked files before launch", async (t) => {
  const fixture = local(t);
  const child = mockChild();
  const invoke = (overrides = {}) => runVerifiedInstaller({ ...fixture, spawn: child.spawn, ...overrides });
  await assert.rejects(invoke({ contextPath: join(fixture.paths.home, "foreign", "context.json") }), { code: "UPDATE_INSTALLER_INPUT_INVALID" });
  await assert.rejects(invoke({ prepared: { ...fixture.prepared, packagePath: join(dirname(fixture.contextPath), "other.tgz") } }),
    { code: "UPDATE_INSTALLER_INPUT_INVALID" });

  linkSync(fixture.prepared.packagePath, join(dirname(fixture.contextPath), "unapproved-copy.tgz"));
  await assert.rejects(invoke(), { code: "UPDATE_INSTALLER_INPUT_INVALID" });
  rmSync(join(dirname(fixture.contextPath), "unapproved-copy.tgz"));
  if (process.platform !== "win32") {
    const entry = join(fixture.prepared.releaseRoot, "install.sh");
    rmSync(entry);
    symlinkSync(fixture.contextPath, entry);
    await assert.rejects(invoke(), { code: "UPDATE_INSTALLER_INPUT_INVALID" });
  }
  assert.equal(child.calls.length, 0);
});

test("receipt validation fails closed without emitting raw stdout or terminating the child", async (t) => {
  const fixture = local(t);
  const cases = [
    [{ output: `${JSON.stringify(ready)}\n{}` }, "UPDATE_INSTALLER_OUTPUT_INVALID"],
    [{ output: "raw https://private.invalid user credentials" }, "UPDATE_INSTALLER_OUTPUT_INVALID"],
    [{ output: Buffer.from([0xff, 0xfe]) }, "UPDATE_INSTALLER_OUTPUT_INVALID"],
    [{ output: "s".repeat(2 * 1024 * 1024) }, "UPDATE_INSTALLER_OUTPUT_INVALID"],
    [{ exitCode: 21 }, "UPDATE_INSTALLER_OUTPUT_INVALID"],
    [{ output: JSON.stringify({ ...ready, completion: { overall: "unknown" } }) }, "UPDATE_INSTALLER_OUTPUT_INVALID"],
    [{ spawnError: new Error("private diagnostic") }, "UPDATE_INSTALLER_START_FAILED"],
    [{ exitCode: null, signal: "SIGTERM" }, "UPDATE_INSTALLER_INTERRUPTED"],
  ];
  for (const [behavior, code] of cases) {
    const child = mockChild(behavior);
    await assert.rejects(runVerifiedInstaller({ ...fixture, spawn: child.spawn }), (error) => {
      assert.equal(error.code, code);
      assert.doesNotMatch(error.message, /private|credentials/);
      return true;
    });
    assert.equal(child.didKill, false);
  }
});

test("failed and handoff receipts preserve recovery metadata and drop private diagnostics", async (t) => {
  const fixture = local(t);
  const failure = {
    schema_version: 1, status: "failed", phase: "recovery_required", exit_code: 23,
    migration: { job_id: "job_fixture", secret: "private" }, installation: { payload: { source: "registry", url: "private" } },
    completion: { overall: "unknown", metadata: "private" }, error: { code: "UPGRADE_RECOVERY_REQUIRED", message: "private" },
    next_actions: [{ code: "RECOVER_UPGRADE", interactive: true, command: "private" }],
  };
  const child = mockChild({ output: JSON.stringify(failure), exitCode: 23 });
  const { receipt, exitCode } = await runVerifiedInstaller({ ...fixture, spawn: child.spawn });
  assert.equal(exitCode, 23);
  assert.equal(receipt.status, "failed");
  assert.equal(receipt.phase, "recovery_required");
  assert.equal(receipt.error.code, "UPGRADE_RECOVERY_REQUIRED");
  assert.deepEqual(receipt.migration, { job_id: "job_fixture" });
  assert.deepEqual(receipt.installation, { payload: { source: "registry" } });
  assert.deepEqual(receipt.completion, { overall: "unknown" });
  assert.deepEqual(receipt.next_actions, [{ code: "RECOVER_UPGRADE", interactive: true }]);
  assert.doesNotMatch(JSON.stringify(receipt), /private/);

  const handoff = { schema_version: 1, status: "needs_user_action", phase: "automation", exit_code: 0,
    installation: { payload: { source: "existing_runtime" } },
    completion: { overall: "needs_action" }, next_actions: [{ code: "HANDOFF_AUTOMATION_TO_AGENT", interactive: true }] };
  const handoffChild = mockChild({ output: JSON.stringify(handoff) });
  const result = await runVerifiedInstaller({ ...fixture, spawn: handoffChild.spawn });
  assert.deepEqual(result.receipt, handoff);
  assert.equal(result.exitCode, 0);
});

test("a staged policy handoff exposes the known import command only after a CLI was installed", async (t) => {
  const fixture = local(t);
  const handoff = {
    schema_version: 1, status: "needs_user_action", phase: "policy", exit_code: 10,
    policy: { status: "unavailable", private_path: "private" },
    installation: { status: "installed", payload: { source: "registry" }, version_dir: "private" },
    next_actions: [{ code: "INSTALL_PRIVATE_POLICY_PACKAGE", interactive: false, command: "untrusted" }],
  };
  for (const [status, command] of [["installed", "zy-mail policy install <zip>"], ["staged", undefined]]) {
    handoff.installation.status = status;
    const child = mockChild({ output: JSON.stringify(handoff), exitCode: 10 });
    const { receipt } = await runVerifiedInstaller({ ...fixture, spawn: child.spawn });
    assert.equal(receipt.next_actions[0].command, command);
    assert.doesNotMatch(JSON.stringify(receipt), /private|untrusted/);
  }
});
