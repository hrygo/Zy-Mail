import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

const root = resolve(import.meta.dirname, "..");
const read = (path) => readFileSync(resolve(root, path), "utf8");

test("install.sh delegates to the shared installer without source-build tools", () => {
  const text = read("install.sh");
  assert.match(text, /scripts\/install\.js/);
  assert.match(text, /scripts\/check-node\.js/);
  assert.match(text, /EXPECTED_PACKAGE/);
  assert.doesNotMatch(text, /zymail-\*\.tgz/);
  assert.doesNotMatch(text, /make setup|npm ci|npm install -g|sudo/);
});

// Debian-derived installs routinely ship nodejs and npm as separate packages, and a
// tarball unpacked by hand has no npm at all. `--package` never shells out to npm, so
// demanding it there blocked an install that could not have used it.
test("offline --package install does not require npm", { skip: process.platform === "win32" }, () => {
  const text = read("install.sh");
  assert.match(text, /npm_required\(\)\s*\{/);
  assert.match(text, /\[ -z "\$NPM_BIN" \] && npm_required/);

  const toolDir = mkdtempSync(join(tmpdir(), "zymail-bootstrap-nonpm-"));
  const dirnamePath = spawnSync("sh", ["-c", "command -v dirname"], { encoding: "utf8" }).stdout.trim();
  symlinkSync(dirnamePath, join(toolDir, "dirname"));
  // A node that answers the version probe; no npm alongside it.
  writeFileSync(join(toolDir, "node"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const result = spawnSync("/bin/sh", [resolve(root, "install.sh"), "--package", "/nonexistent/zymail.tgz", "--agent", "--json"], {
    env: { PATH: toolDir, HOME: toolDir },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, `expected the payload path to proceed without npm, got ${result.status}: ${result.stdout}${result.stderr}`);
  assert.doesNotMatch(result.stdout + result.stderr, /NPM_MISSING/);
});

test("install.sh reports the Node version it found when the floor is missed", () => {
  const text = read("install.sh");
  assert.match(text, /found \$\{NODE_FOUND/);
  assert.match(text, /NODE_VERSION_UNSUPPORTED/);
});

test("install.sh points Linux users at a tarball instead of a distro package", () => {
  const text = read("install.sh");
  assert.match(text, /linux_tarball_hint/);
  assert.match(text, /linux-arm64/);
  assert.match(text, /linux-x64/);
  assert.match(text, /distro package is usually older than the floor/);
});

test("PowerShell delegates to the same shared installer", () => {
  const text = read("scripts/setup.ps1");
  assert.match(text, /install\.js/);
  assert.match(text, /schema_version/);
  assert.match(text, /expectedPackageName/);
  assert.doesNotMatch(text, /npm ci|npm install -g|StorePassword/);
});

test("Windows installer PATH preparation accepts the minimal online launcher environment", {
  skip: process.platform !== "win32",
}, () => {
  const refresh = read("scripts/setup.ps1").match(/^function Refresh-ProcessPath \{[\s\S]*?^\}/mu)?.[0];
  assert.ok(refresh);
  const setup = [
    "$ErrorActionPreference = 'Stop'",
    "$PSModuleAutoloadingPreference = 'None'",
    "Import-Module Microsoft.PowerShell.Management, Microsoft.PowerShell.Utility",
    "$env:ProgramFiles = $null",
    "${env:ProgramFiles(x86)} = $null",
    refresh,
    "Refresh-ProcessPath",
    "Write-Output 'path-ready'",
  ].join("\r\n");
  const scriptDir = mkdtempSync(join(tmpdir(), "zymail-ps-path-"));
  const scriptPath = join(scriptDir, "refresh-path.ps1");
  try {
    writeFileSync(scriptPath, `\uFEFF${setup}\r\n`, "utf8");
    const systemRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
    const result = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-InputFormat", "None", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        timeout: 60_000,
        env: {
          ...process.env,
          PSModulePath: `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\Modules`,
        },
      },
    );
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    assert.equal(result.stdout.trim(), "path-ready");
  } finally {
    rmSync(scriptDir, { recursive: true, force: true });
  }
});

test("Windows online launcher validates local Node and npm before the pinned download", () => {
  const launcher = read("scripts/online-launcher.ps1");
  assert.match(launcher, /function Assert-OnlineLocalDirectory\(\[string\]\$Directory\)[\s\S]+DriveType\]::Fixed/);
  assert.match(launcher, /function Test-OnlineLocalRuntime\b[\s\S]+Assert-OnlineLocalDirectory \$Directory/);
  assert.match(launcher, /process\.execPath\.toLowerCase\(\)[\s\S]+\+ \$sqliteProgram/);
  assert.match(launcher, /'npm-cli\.js'[\s\S]+\$npmCli, '--version'/);
  assert.match(launcher, /\$child\.WaitForExit\(\$TimeoutMs\)[\s\S]+\$child\.Kill\(\)/);
  assert.match(launcher, /\$directory\.StartsWith\(\$root \+ '\\', \[StringComparison\]::OrdinalIgnoreCase\)/);
  assert.match(launcher, /Find-OnlineLocalRuntime[\s\S]+if \(-not \$node\)[\s\S]+\$archive = /);
  // A reachable mirror supplies the archive, but the pinned digest still gates
  // the toolchain, and the channel origin stays the last fallback.
  assert.match(launcher, /\(Get-OnlineFileDigest \$archive\) -eq \$nodeArchiveSha\) \{ \$downloaded = \$true/);
  assert.match(launcher, /Sort-Object Latency[\s\S]+\$sources \+= \$fallbackOrigin/u);
  // The rendered list comes from online-launcher-inputs.js; the template only
  // has to consume it.
  assert.match(launcher, /foreach \(\$mirror in \$nodePublicMirrors\)/);
  assert.match(launcher, /\$sqliteProgram, \$nodeVersion/);
});

test("Windows online launcher forwards proxies to downloads, pins redirects and the private-CA flags", () => {
  const launcher = read("scripts/online-launcher.ps1");
  // The probe inherits the session environment; a download child that stripped
  // the proxy would rank mirrors reachable and then fail every fetch.
  assert.match(launcher, /foreach \(\$key in @\('LANG'[\s\S]*?'ZYMAIL_DEPENDENCY_REGISTRY', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy'\)\)/u);
  // Redirects must not leave HTTPS on either the probe or the archive fetch.
  assert.match(launcher, /& \$curl -q -sS -o \$probeFile -L --proto '=https' --proto-redir '=https'/u);
  assert.match(launcher, /'--proto', '=https', '--proto-redir', '=https'/u);
  // schannel cannot satisfy revocation for a private CA; the pinned cert decides.
  assert.match(launcher, /'--cacert', \$caFile, '--ssl-no-revoke'/u);
  // A cold first scan of a freshly extracted node.exe needs more than 5 s.
  assert.match(launcher, /\$sqliteProgram, \$nodeVersion\) 20000\)/u);
});

test("Windows online launcher sends Node download progress to stderr in human mode", () => {
  const launcher = read("scripts/online-launcher.ps1");
  assert.match(launcher, /if \(\$json\) \{ \$curlArgs \+= '--silent' \} else \{ \$curlArgs \+= @\('--show-error', '--progress-bar'\) \}/);
  assert.match(launcher, /if \(-not \$json\) \{ \[Console\]::Error\.WriteLine\(\$Message\) \}/);
  for (const label of ["复用", "校验", "解压"]) assert.match(launcher, new RegExp(`Write-OnlineStatus[^\n]+${label}`, "u"));
});

test("Windows online launcher source is BOM-free and escapes failures through JSON", () => {
  const bytes = readFileSync(resolve(root, "scripts/online-launcher.ps1"));
  assert.notDeepEqual([...bytes.subarray(0, 3)], [0xEF, 0xBB, 0xBF]);
  const text = bytes.toString("utf8");
  // A handwritten JSON string cannot escape control characters; ConvertTo-Json
  // produces one valid line for any message.
  assert.match(text, /\[Console\]::WriteLine\(\(\$payload \| ConvertTo-Json -Compress\)\)/);
  // Quoted paths may contain spaces; redacting only to the first space leaked
  // the rest of the Windows profile path.
  assert.equal(text.includes('"[A-Za-z]:\\\\[^"'), true, "double-quoted path redaction missing");
  assert.equal(text.includes("'[A-Za-z]:\\\\[^'"), true, "single-quoted path redaction missing");
  assert.match(text, /\[path\]/u);
});

test("all bootstrap contracts use the node:sqlite 22.16.0 floor", () => {
  const packageJson = JSON.parse(read("package.json"));
  const shell = read("install.sh");
  const powershell = read("scripts/setup.ps1");
  const makefile = read("Makefile");
  const ci = read(".github/workflows/ci.yml");

  assert.equal(packageJson.engines.node, ">=22.16.0");
  assert.match(shell, /Node\.js >=22\.16\.0/);
  assert.match(powershell, /Node\.js >=22\.16\.0/);
  assert.match(makefile, /node:sqlite floor \(≥22\.16\.0\)/);
  assert.match(ci, /22\.16\.0/);
  for (const text of [shell, powershell, makefile, ci]) assert.doesNotMatch(text, /22\.13/);
});

test("make setup refreshes the versioned runtime through the shared installer", () => {
  const makefile = read("Makefile");
  assert.match(makefile, /^dev-setup:/m);
  const setupTarget = makefile.match(/^setup:[\s\S]*?(?=^[a-zA-Z_-]+:|\z)/m)?.[0] || "";
  assert.match(setupTarget, /^setup:\s+dist/m);
  assert.doesNotMatch(setupTarget, /\$\(MAKE\) dist/);
  assert.match(setupTarget, /\.\/install\.sh\s+--package\s+"\$\(TARBALL\)"\s+--force\s+--no-open/);
  assert.doesNotMatch(setupTarget, /\$\(MAKE\) install-cli|\$\(MAKE\) install-skill|\$\(MAKE\) webui-install/);
  assert.doesNotMatch(setupTarget, /make setup is deprecated/);
});

test("developer Playwright setup verifies a real Chromium launch", () => {
  const makefile = read("Makefile");
  const start = makefile.indexOf("install-playwright:");
  const target = makefile.slice(start, makefile.indexOf("\nsetup:", start));
  assert.match(target, /chromium\.launch/);
  assert.doesNotMatch(target, /executablePath/);
});

test("Agent bootstrap preserves single-JSON stdout", () => {
  const text = read("install.sh");
  assert.match(text, /--agent|--json/);
  assert.match(text, />&2/);
});

test("human reminder limits leave the Agent installation receipt intact", (t) => {
  const home = mkdtempSync(join(tmpdir(), "zymail-install-automation-"));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const mailbox = join(home, "mailbox");
  const data = join(mailbox, "data");
  const reminder = join(data, "automation-reminder.json");
  const packagePath = join(home, "fixture.tgz");
  const browserOpened = join(home, "browser-opened");
  mkdirSync(data, { recursive: true });
  writeFileSync(reminder, JSON.stringify({ count: 10 }));
  writeFileSync(packagePath, "fixture");

  const action = { code: "HANDOFF_AUTOMATION_TO_AGENT", interactive: true };
  const receipt = {
    schema_version: 1, status: "needs_user_action", phase: "enhancements", exit_code: 0,
    service: { ok: true, registered: true, enabled: true, active: true, healthy: true, health_url: "http://127.0.0.1:24680/api/health" },
    completion: {
      core_ready: true, overall: "needs_action",
      enhancements: [{ id: "automation", status: "needs_action" }],
      next_actions: [action],
    },
    next_actions: [action],
  };
  const moduleUrl = (source) => `data:text/javascript,${encodeURIComponent(source)}`;
  const packageModules = {
    "../src/install/engine.js": moduleUrl(`const pending = ${JSON.stringify(receipt)};
      export const runInstall = async () => process.env.ZYMAIL_FIXTURE_INSTALL_READY === "1"
        ? { ...pending, status: "ready", phase: "verification", next_actions: [],
          completion: { core_ready: true, overall: "ready", enhancements: [{ id: "automation", status: "external_ready" }] } }
        : pending;`),
    "../src/platform/open-url.js": moduleUrl(`import { writeFileSync } from "node:fs";
      export const openUrl = (url) => writeFileSync(${JSON.stringify(browserOpened)}, url);`),
  };
  const onlinePending = {
    status: "needs_user_action", code: "UPDATE_INSTALL_HANDOFF", message: "邮箱和工作台已就绪，日报待设置。", exitCode: 10,
    data: { phase: "enhancements", completion: "needs_action", webui_url: "http://127.0.0.1:24680", next_actions: [action] },
  };
  const onlineModules = {
    "../src/update/bootstrap.js": moduleUrl(`export const bootstrapOnline = async () => (${JSON.stringify(onlinePending)});`),
    "../src/update/config.js": moduleUrl(`
      export const readManagedUpdateConfig = () => ({ enabled: false });
      export const getUpdateConfigProvenance = () => null;
      export const getManagedUpdatePolicySha256 = () => undefined;
      export const parseBundledUpdateProfile = () => null;`),
    "../src/platform/open-url.js": packageModules["../src/platform/open-url.js"],
  };
  const register = moduleUrl(`
    import { registerHooks } from "node:module";
    const packageModules = ${JSON.stringify(packageModules)};
    const onlineModules = ${JSON.stringify(onlineModules)};
    registerHooks({ resolve(specifier, context, next) {
      const url = context.parentURL?.endsWith("/scripts/install.js") ? packageModules[specifier]
        : context.parentURL?.endsWith("/scripts/bootstrap-online.js") ? onlineModules[specifier] : null;
      return url ? { url, shortCircuit: true } : next(specifier, context);
    } });
  `);
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_DATA_HOME: home, LOCALAPPDATA: home,
    APPDATA: home, ZYMAIL_HOME: mailbox, ZYMAIL_INSTALLER_DRIVEN: "1", ZYMAIL_NO_CONFIG_WARNING: "1", NO_COLOR: "1" };
  const run = (installEnv, ...args) => spawnSync(process.execPath,
    ["--import", register, resolve(root, "scripts/install.js"), "--package", packagePath, "--no-open", ...args],
    { env: { ...env, ...installEnv }, encoding: "utf8", timeout: 10_000 });
  const runOnline = (arg) => spawnSync(process.execPath,
    ["--import", register, resolve(root, "scripts/bootstrap-online.js"), arg], { env, encoding: "utf8", timeout: 10_000 });

  const machine = run({}, "--agent", "--json");
  assert.equal(machine.status, 0, [machine.error?.message, machine.stderr, machine.stdout].filter(Boolean).join("\n"));
  assert.deepEqual(JSON.parse(machine.stdout), receipt);
  assert.equal(JSON.parse(readFileSync(reminder, "utf8")).count, 10);

  const human = run({});
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /http:\/\/127\.0\.0\.1:24680/);
  assert.match(human.stdout, /上手指南.*早晨开工/);
  assert.doesNotMatch(human.stdout, /继续设置晨间日报/);
  assert.equal(JSON.parse(readFileSync(reminder, "utf8")).count, 11);

  const onlineMachine = runOnline("--json");
  assert.equal(onlineMachine.status, 10, onlineMachine.stderr);
  assert.deepEqual(JSON.parse(onlineMachine.stdout).data.next_actions, [action]);
  assert.equal(JSON.parse(readFileSync(reminder, "utf8")).count, 11);

  assert.equal(existsSync(browserOpened), false);
  const onlineHuman = runOnline("--interactive");
  assert.equal(onlineHuman.status, 10, onlineHuman.stderr);
  assert.match(onlineHuman.stderr, /打开工作台\s+http:\/\/127\.0\.0\.1:24680/);
  assert.match(onlineHuman.stderr, /上手指南.*早晨开工/);
  assert.doesNotMatch(onlineHuman.stderr, /继续设置晨间日报/);
  assert.equal(JSON.parse(readFileSync(reminder, "utf8")).count, 12);
  assert.equal(readFileSync(browserOpened, "utf8"), "http://127.0.0.1:24680");
  rmSync(browserOpened);

  const ready = run({ ZYMAIL_FIXTURE_INSTALL_READY: "1" });
  assert.equal(ready.status, 0, ready.stderr);
  assert.match(ready.stdout, /打开工作台\s+http:\/\/127\.0\.0\.1:24680/);
  assert.match(ready.stdout, /上手指南.*早晨开工/);
  assert.equal(existsSync(reminder), false);
  assert.equal(existsSync(browserOpened), false);
});

test("shared installer performs completion verification and targeted human resume", () => {
  const text = read("scripts/install.js");
  const humanFlow = read("src/install/human-flow.js");
  const runtime = read("src/install/runtime.js");
  assert.match(text, /const force = args\.includes\("--force"\)/);
  assert.match(text, /mode,\s*force,\s*packagePath/);
  assert.match(text, /runCompletionChecks/);
  assert.match(humanFlow, /onboard.*--enhancements|--enhancements.*onboard/s);
  assert.match(humanFlow, /\["login"\]/);
  assert.match(text, /completionStatusImpl/);
  assert.match(humanFlow, /HANDOFF_AUTOMATION_TO_AGENT/);
  assert.ok(
    humanFlow.indexOf('item.code === "CONFIGURE_ENHANCEMENTS"') < humanFlow.indexOf('item.code === "HANDOFF_AUTOMATION_TO_AGENT"'),
    "human resume must finish local enhancement configuration before handing automation to an Agent",
  );
  // The failed branch stays a real branch: it renders next_actions for a
  // person, in Chinese, instead of printing an English engine message.
  assert.match(humanFlow, /这次没能装完[\s\S]*next_actions|next_actions[\s\S]*这次没能装完/);
  assert.match(text, /resumeAfterInteractiveAction/);
  assert.match(text, /spawnImpl:[\s\S]*safeSpawnSync/);
  assert.match(text, /reloadConfigImpl: reloadConfig/);
  assert.match(text, /runInstallImpl: \(\) => invokeInstall\(true\)/);
  assert.match(text, /if \(!managedMode\) return await runInstall\(options\)/);
  assert.match(runtime, /safeSpawnSync\(\s*npmCommand/);
});

test("Windows bootstrap refreshes PATH, rejects UNC paths, and forwards service open controls", () => {
  const text = read("scripts/setup.ps1");
  assert.equal(text.charCodeAt(0), 0xFEFF, "Windows PowerShell entrypoint must use a UTF-8 BOM");
  assert.match(text, /GetEnvironmentVariable\(['"]Path['"], ['"]Machine['"]\)/);
  assert.match(text, /GetEnvironmentVariable\(['"]Path['"], ['"]User['"]\)/);
  assert.match(text, /@\(\$env:Path, \$userPath, \$machinePath\)/, "Windows bootstrap must preserve the active process PATH before refreshed user/machine entries");
  assert.match(text, /UNC|Parallels/i);
  assert.match(text, /WINDOWS_UNC_PATH_UNSUPPORTED/);
  assert.match(text, /if \(\$NoOpen -or \$Agent\) \{ \$installArgs \+= '--no-open' \}/);
  assert.match(text, /WEBUI_SERVICE_RETIRED/);
  assert.match(text, /if \(\$managedMode\) \{[\s\S]*?\$env:NODE_USE_SYSTEM_CA = '1'[\s\S]*?\}\s*& \$node\.Source @installArgs/);
  assert.match(text, /winget|重新打开|reopen/i);
});

test("PowerShell root wrapper propagates the delegated exit code", () => {
  assert.match(read("setup.ps1"), /exit \$LASTEXITCODE/);
});

test("Windows release smoke test is isolated, non-interactive, and checks the final artifact", () => {
  const smoke = read("scripts/verify-windows-release.ps1");
  const runtimeSmoke = read("scripts/windows-runtime-smoke.js");
  const ci = read(".github/workflows/release-validation.yml");
  assert.match(smoke, /Expand-Archive/);
  assert.match(smoke, /Get-FileHash/);
  assert.match(smoke, /\$null\s+-ne\s+\$checksumLine/);
  assert.match(smoke, /stdout:\s+\$text/);
  assert.match(smoke, /stderr:\s+\$stderr/);
  assert.match(smoke, /if \(\$null -ne \$stderrText\) \{ \$stderr = \$stderrText\.Trim\(\) \}/);
  assert.match(smoke, /\$stdoutPath\s*=\s*"\$StderrPath\.stdout"/);
  assert.match(smoke, /Get-Content -LiteralPath \$stdoutPath -Raw/);
  assert.match(smoke, /USERPROFILE/);
  assert.match(smoke, /LOCALAPPDATA/);
  assert.match(smoke, /ZYMAIL_HOME/);
  assert.match(smoke, /policies\\product-profile\.json/);
  assert.match(smoke, /policies\\recipient-policy\.json/);
  assert.match(smoke, /policy['"],\s*['"]status/);
  assert.doesNotMatch(smoke, /ZYMAIL_PROFILE_TEST/);
  assert.match(smoke, /GetEnvironmentVariable\(['"]Path['"], ['"]User['"]\)/);
  assert.doesNotMatch(smoke, /\$env:Path\s*=\s*"\$\(Join-Path \$env:APPDATA ['"]npm['"]\);/);
  assert.match(smoke, /setup\.ps1/);
  assert.match(smoke, /Retired install-service\.js must not be present/);
  assert.match(smoke, /windows-runtime-smoke\.js/);
  assert.match(`${smoke}\n${runtimeSmoke}`, /Credential Manager/i);
  assert.match(runtimeSmoke, /lark-cli\.cmd/);
  assert.match(smoke, /\.agents/);
  assert.match(smoke, /\.codex/);
  assert.match(smoke, /\.claude/);
  assert.match(smoke, /MSFT_TaskLogonTrigger/);
  assert.match(smoke, /webui-runner\.ps1/);
  assert.match(smoke, /Get-ScheduledTaskInfo/);
  assert.match(smoke, /scheduled task action does not use -File/i);
  assert.match(smoke, /runnerDiagnosticPath/);
  assert.match(smoke, /Get-Content[^\n]+runnerDiagnosticPath/s);
  assert.match(smoke, /Get-Content[^\n]+webuiLog/s);
  assert.match(smoke, /Unregister-ScheduledTask/);
  assert.doesNotMatch(smoke, /secrets\./i);
  assert.match(ci, /permissions:\s*\n\s+contents:\s+read/);
  assert.match(ci, /id: windows-smoke/);
  assert.match(ci, /foreach \(\$path in @\('scripts\/setup\.ps1', 'scripts\/verify-windows-release\.ps1'\)\)/);
  assert.match(ci, /needs: build/);
  assert.match(ci, /cancel-in-progress: false/);
  assert.match(ci, /node node_modules\/playwright-core\/cli\.js install chromium/);
  assert.match(ci, /node node_modules\/playwright-core\/cli\.js install --with-deps chromium/);
  assert.match(ci, /node scripts\/github-enterprise-policy\.mjs build/);
  assert.match(ci, /sha256sum\s+-c\s+SHA256SUMS/);
  assert.match(ci, /actions\/upload-artifact/);
  assert.match(ci, /actions\/download-artifact/);
  assert.equal((ci.match(/node scripts\/github-enterprise-policy\.mjs build/g) || []).length, 1);
  assert.doesNotMatch(ci.split("\n  smoke:\n")[1], /secrets\./i);
});

test("CI pins current Node 24-compatible official actions", () => {
  const source = read(".github/workflows/ci.yml");
  const candidate = read(".github/workflows/release-validation.yml");
  for (const workflow of [source, candidate]) {
    assert.match(workflow, /uses:\s+actions\/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\s+# v7\.0\.1/);
    assert.match(workflow, /uses:\s+actions\/setup-node@820762786026740c76f36085b0efc47a31fe5020\s+# v7\.0\.0/);
  }
  assert.match(candidate, /uses:\s+actions\/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a\s+# v7\.0\.1/);
  assert.match(candidate, /uses:\s+actions\/download-artifact@3e5f45b2cfb9172054b4087a40e8e0b5a5461e7c\s+# v8\.0\.1/);
});

test("GitHub Actions does not publish incomplete internal release artifacts", () => {
  assert.equal(existsSync(resolve(root, ".github/workflows/release.yml")), false);
});

test("release wiring uses the neutral root artifact contract", () => {
  const makefile = read("Makefile");
  const workflow = read(".github/workflows/release-validation.yml");
  const guide = read("docs/DEVELOPMENT.md");
  assert.match(makefile, /RELEASE_DIST_DIR\s*:=\s*\$\(DIST_DIR\)/);
  assert.doesNotMatch(makefile, /PUBLIC_DIST_DIR|dist[\\/]public/);
  assert.match(workflow, /name:\s+release-candidate-\$\{\{ inputs\.policy_mode \}\}-\$\{\{ github\.run_attempt \}\}/);
  assert.doesNotMatch(workflow, /name:\s+public-release/);
  assert.doesNotMatch(guide, /dist[\\/]public|PUBLIC_DIST_DIR|public-release/);
});

test("installers use only the root release directory", () => {
  const unixInstaller = read("scripts/install.js");
  const windowsInstaller = read("scripts/setup.ps1");
  assert.doesNotMatch(unixInstaller, /resolve\(ROOT,\s+"dist",\s+"public"\)/);
  assert.doesNotMatch(windowsInstaller, /dist\\public/);
});

test("the installer only replaces an installed recipient policy when explicitly asked", () => {
  const unixInstaller = read("scripts/install.js");
  const windowsInstaller = read("scripts/setup.ps1");
  // An upgrade must keep a non-empty ~/.zymail/policies/recipient-policy.json; the
  // An explicit replacement uses a separately supplied ZIP.
  assert.match(unixInstaller, /--replace-policy/);
  assert.match(unixInstaller, /replaceExistingPolicy: replacePolicy/);
  assert.match(unixInstaller, /preparePolicyForInstall\(\{/);
  assert.doesNotMatch(unixInstaller, /replaceExistingPolicy:\s*true/);
  // Both entrypoints expose the same opt-in.
  assert.match(windowsInstaller, /\[switch\]\$ReplacePolicy/);
  assert.match(windowsInstaller, /if \(\$ReplacePolicy\) \{ \$installArgs \+= '--replace-policy' \}/);
});

test("installers prefer the online package and fall back to the offline bundle", () => {
  const sh = read("install.sh");
  const onlineShIdx = sh.indexOf('"$INSTALL_ROOT/packages/$EXPECTED_PACKAGE"');
  const offlineShIdx = sh.indexOf('"$INSTALL_ROOT/packages/$EXPECTED_OFFLINE"');
  assert.ok(onlineShIdx > 0 && offlineShIdx > onlineShIdx, "install.sh must check EXPECTED_PACKAGE before EXPECTED_OFFLINE");

  const ps1 = read("scripts/setup.ps1");
  const psBlock = ps1.slice(ps1.indexOf("$expectedPackageNames"));
  const onlinePsIdx = psBlock.indexOf('"$($packageMetadata.name)-$($packageMetadata.version).tgz"');
  const offlinePsIdx = psBlock.indexOf('"$($packageMetadata.name)-$($packageMetadata.version)-offline.tgz"');
  assert.ok(onlinePsIdx > 0 && offlinePsIdx > onlinePsIdx, "setup.ps1 must check standard .tgz before -offline.tgz");
});

test("Agent preflight failure is still a single JSON result", { skip: process.platform === "win32" }, () => {
  const toolDir = mkdtempSync(join(tmpdir(), "zymail-bootstrap-tools-"));
  const dirnamePath = spawnSync("sh", ["-c", "command -v dirname"], { encoding: "utf8" }).stdout.trim();
  mkdirSync(toolDir, { recursive: true });
  symlinkSync(dirnamePath, join(toolDir, "dirname"));
  const result = spawnSync("/bin/sh", [resolve(root, "install.sh"), "--agent", "--json", "--no-open"], {
    env: { PATH: toolDir },
    encoding: "utf8",
  });
  assert.equal(result.status, 20);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.status, "failed");
  assert.equal(parsed.phase, "preflight");
  assert.equal(parsed.exit_code, 20);
});
