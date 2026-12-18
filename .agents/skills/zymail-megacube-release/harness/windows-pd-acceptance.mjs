#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { randomUUID, X509Certificate } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";

import { NODE_PINS, NODE_VERSION, SQLITE_PROBE } from "../../../../scripts/online-launcher-inputs.js";
import {
  COLLECTOR_REL, PREPARE_USER_REL, SEED_SOURCE_REL, createRepoSourceArchive, generateEphemeralTlsCert,
  preflightAcceptancePlan, readMegacubeDevTrust, removeWindowsClone, selectSnapshotId, startHostFixtureServer,
} from "./shared.mjs";

const { values } = parseArgs({
  options: {
    vm: { type: "string", default: "Windows 11" },
    snapshot: { type: "string", default: "Windows11-zymail-release-poweroff-baseline" },
    "staged-release": { type: "string" },
    launcher: { type: "string" }, "launcher-build": { type: "string" },
    "new-dir": { type: "string" },
    "old-dir": { type: "string" },
    "old-version": { type: "string" },
    "old-launcher": { type: "string" }, "old-launcher-sha256": { type: "string" }, "old-launcher-tag": { type: "string" },
    "output-dir": { type: "string" },
    "browser-dir": { type: "string" },
    "host-ip": { type: "string" },
    "host-port": { type: "string", default: "0" },
    "trust-env-file": { type: "string" },
    "node-dir": { type: "string" },
    scenario: { type: "string" },
    preflight: { type: "boolean", default: false },
  },
});

if (!values.preflight) {
  for (const key of ["staged-release", "launcher", "new-dir", "output-dir"]) {
    if (!values[key]) throw new Error(`Missing required flag --${key}`);
  }
}
const port = Number(values["host-port"]);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error("Expected a valid fixture port");
}
if (!values.preflight && !isIPv4(values["host-ip"] ?? "")) {
  throw new Error("Expected a Parallels host IPv4 address from --host-ip");
}
const plan = values.preflight ? null : await preflightAcceptancePlan(values).catch((error) => {
  console.error(error.message);
  process.exit(1);
});
const baseline = findVm(values.vm);
if (baseline?.status !== "stopped") {
  console.error(`Windows baseline "${values.vm}" is ${baseline?.status ?? "missing"}. Select a stopped test VM with --vm.`);
  process.exit(1);
}
const snapshots = JSON.parse(prlctl(["snapshot-list", baseline.uuid, "--json"]));
const snapshot = selectSnapshotId(snapshots, values.snapshot);
if (snapshots[snapshot].state !== "poweroff") {
  console.error(`Windows snapshot "${values.snapshot}" was not taken with the VM stopped.`);
  process.exit(1);
}
if (values.preflight) {
  console.log(JSON.stringify({ status: "ready", platform: "windows", baseline: baseline.name, snapshot: values.snapshot }));
  process.exit(0);
}

const { newVersion, runFresh, runUpgrade, launcherBuild, indexTag, sourceLauncher, upgradeSkipReason } = plan;
const latestUpgrade = runUpgrade && indexTag === "latest";
const legacyDevTag = runUpgrade && sourceLauncher.indexTag !== indexTag;
if (upgradeSkipReason && values.scenario !== "fresh") console.log(`Latest direct upgrade skipped (${upgradeSkipReason})`);
const outputDir = resolve(values["output-dir"]);
let clone = "";
const psQuote = (value) => "'" + value.replaceAll("'", "''") + "'";
const guestPath = (path) => psQuote(path.replaceAll("/", "\\"));
const nodeDir = values["node-dir"] ?? `C:\\ZyMailTestCache\\node-${NODE_VERSION}-win-${process.arch}`;
const allowedNodeHashes = Object.entries(NODE_PINS).filter(([platform]) => platform.startsWith("win-"))
  .map(([, checksums]) => psQuote(checksums.executable)).join(", ");
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function prlctl(args, { timeout = 180_000, input = undefined } = {}) {
  return execFileSync("prlctl", args, {
    encoding: "utf8",
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    ...(input === undefined ? {} : { input }),
    timeout,
    maxBuffer: 2 * 1024 * 1024,
  });
}

function prlctlExecRetry(args, options = {}, maxAttempts = 3) {
  for (let attempt = 1; ; attempt++) {
    try {
      return prlctl(args, options);
    } catch (error) {
      const detail = String(error?.stderr ?? error?.message ?? "");
      if (attempt < maxAttempts && error?.status === 255 && detail.includes("PrlJob_GetRetCode")) {
        sleepSync(2000);
        continue;
      }
      throw error;
    }
  }
}

function findVm(selector) {
  return JSON.parse(prlctl(["list", "--all", "--json"], { timeout: 5000 })).find((vm) => vm.name === selector || vm.uuid === selector);
}

const LONG_SCRIPT_LOADER = Buffer.from(
  "$ErrorActionPreference='Stop'; " +
  "$p=Join-Path $env:TEMP ('zy-pd-'+[guid]::NewGuid().ToString('N')+'.ps1'); " +
  "try { [IO.File]::WriteAllBytes($p,[Convert]::FromBase64String(([Console]::In.ReadToEnd()).Trim())); & $p } " +
  "finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }",
  "utf16le",
).toString("base64");

function runGuest(script, { system = false, timeout = 35 * 60_000, retryTransient = system } = {}) {
  const body = "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'\n" +
    "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)\n" + script;
  const target = ["exec", clone, ...(system ? [] : ["--current-user"]),
    "powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass"];
  const execFn = retryTransient ? prlctlExecRetry : prlctl;
  const encoded = Buffer.from(body, "utf16le").toString("base64");
  if (encoded.length <= 2000) {
    return execFn([...target, "-EncodedCommand", encoded], { timeout });
  }
  const utf8Bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body, "utf8")]).toString("base64");
  if (system) {
    return prlctlExecRetry([...target, "-EncodedCommand", LONG_SCRIPT_LOADER], { timeout, input: `${utf8Bom}\n` });
  }
  // Parallels `prlctl exec --current-user` drops stdin with PrlJob_GetRetCode.
  // Stage the script under ProgramData\Zy-Mail (SYSTEM-writable, Users-readable)
  // via SYSTEM stdin, then execute it under --current-user with a short -File arg.
  const scriptPath = `C:\\ProgramData\\Zy-Mail\\zy-pd-${randomUUID().replaceAll("-", "")}.ps1`;
  const writer = Buffer.from(
    `$ErrorActionPreference='Stop'; [IO.File]::WriteAllBytes(${psQuote(scriptPath)},[Convert]::FromBase64String(([Console]::In.ReadToEnd()).Trim()))`,
    "utf16le",
  ).toString("base64");
  prlctlExecRetry(["exec", clone, "powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", writer],
    { timeout: 30_000, input: `${utf8Bom}\n` });
  try {
    return prlctl([...target, "-File", scriptPath], { timeout });
  } finally {
    const cleaner = Buffer.from(`Remove-Item -LiteralPath ${psQuote(scriptPath)} -Force -ErrorAction SilentlyContinue`, "utf16le").toString("base64");
    try {
      prlctl(["exec", clone, "powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", cleaner], { timeout: 15_000 });
    } catch {}
  }
}

const getGuestRoot = () => `$root = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Temp\\${clone}'`;
const psNode = `$node = Join-Path ${psQuote(nodeDir)} 'node.exe'`;

async function waitForUser() {
  const deadline = Date.now() + 90_000;
  let userReady = false;
  let systemReady = false;
  while (Date.now() < deadline) {
    if (!userReady) {
      try {
        const result = runGuest("if ([Security.Principal.WindowsIdentity]::GetCurrent().IsSystem) { exit 1 }; 'USER_READY'", { timeout: 5000 });
        if (result.includes("USER_READY")) userReady = true;
      } catch {}
    }
    if (userReady && !systemReady) {
      try {
        const result = runGuest("'SYS_READY'", { system: true, timeout: 5000 });
        if (result.includes("SYS_READY")) systemReady = true;
      } catch {}
    }
    if (userReady && systemReady) return;
    await delay(1500);
  }
  throw new Error(userReady
    ? "The PD clone did not start a Parallels SYSTEM exec session"
    : "The PD clone did not start an interactive Windows user session");
}

function prepareDevice(origin, certPath, deviceIndexTag) {
  const { keyId, publicKey } = readMegacubeDevTrust(undefined, values["trust-env-file"]);
  const cert = readFileSync(certPath);
  const der = new X509Certificate(cert).raw.toString("base64");
  const updates = Buffer.from(JSON.stringify({
    enabled: true, channel: "development", index_tag: deviceIndexTag, registry_url: `${origin}/npm/`,
    trusted_keys: { [keyId]: publicKey }, node_path: `${nodeDir}\\node.exe`, npm_path: `${nodeDir}\\npm.cmd`,
    chromium_mirror_url: `${origin}/browser/`,
  })).toString("base64");
  runGuest(`
${psNode}
if (!(Test-Path -LiteralPath $node -PathType Leaf) -or !(Test-Path -LiteralPath (Join-Path ${psQuote(nodeDir)} 'npm.cmd') -PathType Leaf)) {
  throw 'Pinned Node/npm is missing from the PD baseline'
}
if (@(${allowedNodeHashes}) -notcontains (Get-FileHash -LiteralPath $node -Algorithm SHA256).Hash.ToLowerInvariant()) {
  throw 'PD baseline Node SHA-256 does not match the pinned executable'
}
& $node --no-warnings -e ${psQuote(SQLITE_PROBE)} ${psQuote(NODE_VERSION)}
if ($LASTEXITCODE -ne 0) { throw 'PD baseline Node/version/SQLite probe failed' }

$directory = Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'Zy-Mail'
if (Test-Path -LiteralPath $directory) { throw 'PD baseline already has a Zy-Mail device policy directory' }
$system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
$admins = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
$users = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-545')
$flags = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetOwner($system)
$acl.SetAccessRuleProtection($true, $false)
foreach ($id in @($system, $admins)) { $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($id, 'FullControl', $flags, 'None', 'Allow')) }
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($users, 'ReadAndExecute', $flags, 'None', 'Allow'))
$null = New-Item -ItemType Directory -Path $directory
Set-Acl -LiteralPath $directory -AclObject $acl
$ca = Join-Path $directory 'acceptance-ca.pem'
[IO.File]::WriteAllBytes($ca, [Convert]::FromBase64String('${cert.toString("base64")}'))
$rootCert = [Security.Cryptography.X509Certificates.X509Certificate2]::new([Convert]::FromBase64String('${der}'))
$rootStore = [Security.Cryptography.X509Certificates.X509Store]::new('Root', 'LocalMachine')
$rootStore.Open([Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
try { $rootStore.Add($rootCert) } finally { $rootStore.Close() }
$config = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${updates}')) | ConvertFrom-Json
$config | Add-Member -NotePropertyName ca_file -NotePropertyValue $ca
[IO.File]::WriteAllText((Join-Path $directory 'updates.json'), ($config | ConvertTo-Json -Depth 5 -Compress))
`, { system: true });
}

function setDeviceIndexTag(tag) {
  runGuest(`
$file = Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'Zy-Mail\\updates.json'
$config = [IO.File]::ReadAllText($file) | ConvertFrom-Json
$config.index_tag = ${psQuote(tag)}
[IO.File]::WriteAllText($file, ($config | ConvertTo-Json -Depth 5 -Compress))
`, { system: true });
}

function prepareInputs(origin, upgrade) {
  runGuest(`
${getGuestRoot()}
foreach ($directory in @('drop', 'evidence')) { $null = New-Item -ItemType Directory -Path (Join-Path $root $directory) -Force }
foreach ($path in @('staged.json','source.tgz','Zy-Mail-install.ps1'${upgrade ? ",'Zy-Mail-install-source.ps1'" : ""}${launcherBuild ? ",'launcher-build.json'" : ""})) {
  $target = if ($path -like 'Zy-Mail-install*.ps1') { Join-Path $root ('drop\\' + $path) } else { Join-Path $root $path }
  Invoke-WebRequest -UseBasicParsing -Uri ('${origin}/inputs/' + $path) -OutFile $target -TimeoutSec 30
}
tar.exe -xzf (Join-Path $root 'source.tgz') -C $root
if ($LASTEXITCODE -ne 0) { throw 'Cannot extract acceptance tools' }
`, { retryTransient: true });
}

function runLane({ scenario, origin, prepareOnly = false }) {
  const fresh = scenario === "fresh";
  const webuiPort = fresh ? 28643 : 28644;
  const expectedVersion = prepareOnly ? values["old-version"] : newVersion;
  runGuest(`
${getGuestRoot()}
${psNode}
$lane = Join-Path $root '${fresh ? "f" : "u"}'
$launcher = Join-Path $root 'drop\\Zy-Mail-install.ps1'
$sourceLauncher = Join-Path $root 'drop\\Zy-Mail-install-source.ps1'
$collector = Join-Path $root ('source\\' + ${guestPath(COLLECTOR_REL)})
$prepareUser = Join-Path $root ('source\\' + ${guestPath(PREPARE_USER_REL)})
$evidence = Join-Path $root 'evidence'
$browser = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'ms-playwright'
if (!(Test-Path -LiteralPath $lane)) {
  foreach ($directory in @('l','r','h','t','z','h\\.agents')) { $null = New-Item -ItemType Directory -Path (Join-Path $lane $directory) -Force }
  if (Test-Path -LiteralPath $browser) { $null = New-Item -ItemType Junction -Path (Join-Path $lane 'l\\ms-playwright') -Target $browser }
}
$env:LOCALAPPDATA = Join-Path $lane 'l'
$env:APPDATA = Join-Path $lane 'r'
$env:USERPROFILE = Join-Path $lane 'h'
$env:HOME = $env:USERPROFILE
$env:ZYMAIL_HOME = Join-Path $lane 'z'
$env:TEMP = Join-Path $lane 't'
$env:TMP = $env:TEMP
$env:NODE_USE_SYSTEM_CA = '1'

function Collect-Proof($case) {
  $stem = Join-Path $evidence ('windows-' + $case)
  $arguments = @('--no-warnings', ('"' + $collector + '"'), '--staged-release', ('"' + (Join-Path $root 'staged.json') + '"'),
    '--launcher', ('"' + $launcher + '"'), '--scenario', $case)
  ${launcherBuild ? `$arguments += @('--launcher-build', ('"' + (Join-Path $root 'launcher-build.json') + '"'))` : ""}
  ${!fresh && latestUpgrade ? `$arguments += @('--old-launcher', ('"' + $sourceLauncher + '"'),
    '--old-launcher-sha256', '${sourceLauncher.sha256}', '--source-ready', ('"' + (Join-Path $evidence 'windows-source-ready.json') + '"'))` : ""}
  $child = Start-Process -FilePath $node -ArgumentList $arguments -NoNewWindow -Wait -PassThru -RedirectStandardOutput ($stem + '.pending') -RedirectStandardError ($stem + '.stderr')
  if ($child.ExitCode -ne 0) { throw "Candidate collector failed: $(Get-Content -LiteralPath ($stem + '.stderr') -Raw)" }
  return (Get-Content -LiteralPath ($stem + '.pending') -Raw | ConvertFrom-Json)
}

${fresh ? `
$initial = Collect-Proof first-run
if ($initial.receipt.status -eq 'needs_user_action') {
  Move-Item -LiteralPath (Join-Path $evidence 'windows-first-run.pending') -Destination (Join-Path $evidence 'windows-first-run.json')
  $healthPort = if ($initial.receipt.data.setup_url) { ([Uri]$initial.receipt.data.setup_url).Port } else { ${webuiPort} }
  $deployedHandoff = [bool]$initial.receipt.data.setup_url
  if (-not $deployedHandoff -and (Test-Path -LiteralPath (Join-Path $env:ZYMAIL_HOME 'config.toml') -PathType Leaf)) {
    $installedPort = & $node --no-warnings $prepareUser --read-deployed-port
    if ($LASTEXITCODE -ne 0) { throw 'Cannot verify deployed pre-login WebUI configuration' }
    $healthPort = [int]$installedPort
    $deployedHandoff = $true
  }
  if ($deployedHandoff) {
    $initialHealth = Invoke-RestMethod -Uri ("http://127.0.0.1:" + $healthPort + "/api/health") -TimeoutSec 5
    if ($initialHealth.status -ne 'ok' -or $initialHealth.version -ne '${newVersion}') { throw 'Unexpected pre-login WebUI health' }
  }
  $prepareArguments = @('--origin', '${origin}', '--port', $healthPort)
  if ($deployedHandoff) { $prepareArguments += '--deployed' }
  & $node --no-warnings $prepareUser @prepareArguments
  if ($LASTEXITCODE -ne 0) { throw 'Cannot prepare synthetic user' }
  $null = Collect-Proof fresh
  $case = 'fresh'
} else {
  $case = 'first-run'
  $healthPort = 12345
}
` : prepareOnly ? `
& $node --no-warnings $prepareUser --origin '${origin}' --port ${webuiPort} --seed-policy
if ($LASTEXITCODE -ne 0) { throw 'Cannot prepare synthetic upgrade source' }
$seeder = Join-Path $root ('source\\' + ${guestPath(SEED_SOURCE_REL)})
$case = 'source-ready'
$stem = Join-Path $evidence ('windows-' + $case)
$arguments = @('--no-warnings', ('"' + $seeder + '"'), '--launcher', ('"' + $sourceLauncher + '"'),
  '--sha256', '${sourceLauncher.sha256}', '--version', '${expectedVersion}', '--port', ${webuiPort}${latestUpgrade ? ", '--seed-migration'" : ""})
$child = Start-Process -FilePath $node -ArgumentList $arguments -NoNewWindow -Wait -PassThru -RedirectStandardOutput ($stem + '.pending') -RedirectStandardError ($stem + '.stderr')
if ($child.ExitCode -ne 0) { throw "Source seeder failed: $(Get-Content -LiteralPath ($stem + '.stderr') -Raw)" }
` : `
$null = Collect-Proof upgrade
$case = 'upgrade'
$healthPort = ${webuiPort}
`}
${prepareOnly ? "" : `
$health = Invoke-RestMethod -Uri ("http://127.0.0.1:" + $healthPort + "/api/health") -TimeoutSec 5
if ($health.status -ne 'ok' -or $health.version -ne '${expectedVersion}') { throw 'Unexpected WebUI health' }
`}
Move-Item -LiteralPath (Join-Path $evidence ('windows-' + $case + '.pending')) -Destination (Join-Path $evidence ('windows-' + $case + '.json'))
`);
}

function saveGuestEvidence() {
  const result = runGuest(`
${getGuestRoot()}
$evidence = Join-Path $root 'evidence'
Get-ChildItem -LiteralPath $evidence -File | Where-Object { $_.Name -match '^windows-(first-run|fresh|upgrade|source-ready)\\.(json|stderr)$' } | ForEach-Object {
  if ($_.Length -le 65536) { 'EVIDENCE ' + $_.Name + ' ' + [Convert]::ToBase64String([IO.File]::ReadAllBytes($_.FullName)) }
}
`, { timeout: 20_000, retryTransient: true });
  const received = new Set();
  for (const line of result.split(/\r?\n/u)) {
    const match = /^EVIDENCE (windows-(?:first-run|fresh|upgrade|source-ready)\.(?:json|stderr)) ([a-z0-9+/=]*)$/iu.exec(line);
    if (!match) continue;
    const [, name, payload] = match;
    const pending = join(outputDir, `.${name}.${clone}.pending`);
    writeFileSync(pending, Buffer.from(payload, "base64"), { flag: "wx", mode: 0o600 });
    try { renameSync(pending, join(outputDir, name)); }
    finally { rmSync(pending, { force: true }); }
    received.add(name);
  }
  return received;
}

mkdirSync(outputDir, { recursive: true });
const work = mkdtempSync(join(tmpdir(), "zymail-pd-harness-"));
let fixtureServer;
let keepWork = false;
try {
  const versions = [[newVersion, resolve(values["new-dir"])]];
  if (runUpgrade) versions.push([values["old-version"], resolve(values["old-dir"])]);
  const devFile = join(work, "dev");
  writeFileSync(devFile, `${newVersion}\n`);
  const { certPath, keyPath } = generateEphemeralTlsCert({ commonName: values["host-ip"], sanIp: values["host-ip"], outDir: work });
  const archive = join(work, "source.tgz");
  createRepoSourceArchive(archive);
  fixtureServer = await startHostFixtureServer({
    host: values["host-ip"], port, certPath, keyPath, devFile, indexTag, legacyDevTag, versionDirs: versions,
    browserDir: values["browser-dir"] ? resolve(values["browser-dir"]) : undefined,
    inputFiles: [["source.tgz", archive], ["staged.json", resolve(values["staged-release"])], ["Zy-Mail-install.ps1", resolve(values.launcher)],
      ...(sourceLauncher ? [["Zy-Mail-install-source.ps1", sourceLauncher.path]] : []),
      ...(launcherBuild ? [["launcher-build.json", launcherBuild]] : [])],
    logPath: join(outputDir, "windows-fixture.log"),
  });
  const { origin } = fixtureServer;
  const withCleanClone = async (laneTag, fn) => {
    const laneClone = `zymail-qa-${laneTag}-${Date.now().toString(36)}-${process.pid}`;
    const laneDst = join(work, `vm-${laneTag}`);
    mkdirSync(laneDst, { recursive: true });
    clone = laneClone;
    let startedClone = false;
    let hasEvidence = false;
    let laneCompleted = false;
    const errors = [];
    try {
      startedClone = true;
      prlctl(["clone", baseline.uuid, "--name", laneClone, "--linked", "--id", snapshot, "--dst", laneDst]);
      prlctl([
        "set", laneClone, "--shf-host", "off", "--shf-host-defined", "off", "--shf-host-automount", "off",
        "--shf-guest", "off", "--shared-profile", "off",
      ]);
      prlctl(["start", laneClone]);
      await waitForUser();
      prepareDevice(origin, certPath, laneTag === "upgrade" ? sourceLauncher.indexTag : indexTag);
      prepareInputs(origin, laneTag === "upgrade");
      hasEvidence = true;
      await fn();
      laneCompleted = true;
    } catch (error) {
      errors.push(error);
    }
    if (hasEvidence) {
      try {
        const evidence = saveGuestEvidence();
        const expected = laneTag === "upgrade" ? ["windows-source-ready.json", "windows-upgrade.json"] : ["windows-first-run.json"];
        if (laneCompleted && expected.some((name) => !evidence.has(name))) {
          throw new Error(`Missing ${laneTag} Windows evidence`);
        }
      } catch (error) {
        errors.push(error);
      }
    }
    if (startedClone) {
      try {
        await removeWindowsClone({
          name: laneClone, find: findVm,
          stop: (name) => prlctl(["stop", name], { timeout: 15_000 }),
          remove: (name) => prlctl(["delete", name], { timeout: 8000 }),
        });
        console.log(`Verified removal of PD clone '${laneClone}'`);
      } catch (error) {
        keepWork = true;
        errors.push(new Error(`PD clone '${laneClone}' may still be registered. Preserved its files in ${laneDst}`, { cause: error }));
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, `Windows ${laneTag} acceptance failed`);
  };
  if (runFresh) {
    await withCleanClone("fresh", () => {
      writeFileSync(devFile, `${newVersion}\n`);
      runLane({ scenario: "fresh", origin });
    });
  }
  if (runUpgrade) {
    await withCleanClone("upgrade", () => {
      writeFileSync(devFile, `${values["old-version"]}\n`);
      runLane({ scenario: "upgrade", origin, prepareOnly: true });
      if (legacyDevTag) setDeviceIndexTag(indexTag);
      writeFileSync(devFile, `${newVersion}\n`);
      runLane({ scenario: "upgrade", origin });
    });
  }
  console.log(`Windows acceptance completed. Saving evidence to ${outputDir}`);
} finally {
  try { await fixtureServer?.stop(); }
  finally { if (!keepWork) rmSync(work, { recursive: true, force: true }); }
}
