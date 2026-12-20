import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, posix, win32 } from "node:path";
import { spawnSync } from "node:child_process";

import { config } from "../../config.js";
import {
  DEFAULT_WEBUI_HEALTH_TIMEOUT_MS,
  WINDOWS_WEBUI_HEALTH_TIMEOUT_MS,
  waitForWebuiHealth,
} from "../../install/health.js";
import { replacePath } from "../../install/atomic.js";
import { assertProductProfileAvailable } from "../../product-profile.js";
import { resolveSystemPowerShell, WINDOWS_READER } from "../../update/config.js";
import { readServiceIdentity, removeServiceIdentity, writeServiceIdentity } from "../../install/service-identity.js";

const WINDOWS_LEGACY_TASK_NAME = "ZyMail-WebUI";
const MAX_WINDOWS_SIGNED_SCRIPT_BYTES = 64 * 1024;
const SERVICE_NAME_PATTERN = /^[a-z0-9][a-z0-9.-]{1,127}$/i;
const MAX_SERVICE_DEFINITIONS = 256;
const MAX_SERVICE_DEFINITION_BYTES = 64 * 1024;
const POSIX_SERVICE_PATHS = {
  darwin: ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"],
  linux: ["/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"],
};

function configuredServiceName({ paths, recovery = false } = {}) {
  if (recovery) {
    const identity = readServiceIdentity(paths);
    if (identity) return identity.service_name;
  }
  return assertProductProfileAvailable().serviceName;
}

function windowsTaskScript(body) {
  return [
    "$currentIdentity = [System.Security.Principal.WindowsIdentity]::GetCurrent()",
    "$currentUser = $currentIdentity.Name",
    "$sid = $currentIdentity.User.Value",
    '$taskName = "ZyMail-WebUI-$sid"',
    body,
  ].join("; ");
}

function windowsTaskStateScript(condition) {
  return windowsTaskScript(`$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue; if (${condition}) { exit 0 } else { exit 1 }`);
}

function windowsStopTaskFunction(paths) {
  if (!paths?.appRoot) throw new TypeError("Windows service app root is required");
  const runnerPath = win32.join(paths.appRoot, "webui-runner.ps1");
  const entryPath = win32.join(paths.currentLink || win32.join(paths.appRoot, "current"),
    "node_modules", "zymail", "bin", "zy-mail.js");
  for (const value of [runnerPath, entryPath]) assertSafePath(value);
  return `function Get-ZyMailProcessOwnerSid($process) {
  $owner = Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid -ErrorAction Stop
  if ($owner.ReturnValue -ne 0) { throw 'Could not verify the WebUI process owner' }
  return [string]$owner.Sid
}
function Stop-ZyMailTask([string]$name) {
  $ErrorActionPreference = 'Stop'
  $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
  if (-not $task) { return }
  $runnerPath = ${powershellQuote(runnerPath)}
  $entryPath = ${powershellQuote(entryPath)}
  # The installed CLI also runs this entry point while waiting for the installer.
  $entryArgument = [regex]::Escape($entryPath)
  $webuiCommand = '^(?:"[^"]+"|[^\\s"]+)(?:\\s+(?:"--[^"]+"|--[^\\s"]+))*\\s+(?:"' +
    $entryArgument + '"|' + $entryArgument + ')\\s+(?:"webui"|webui)(?=\\s|$)'
  $action = @($task.Actions)[0]
  $actionArguments = if ($action) { [string]$action.Arguments } else { '' }
  $isCurrentTask = $name -eq $taskName
  if ($isCurrentTask -and $actionArguments.IndexOf($runnerPath, [System.StringComparison]::OrdinalIgnoreCase) -lt 0) {
    throw 'The registered Zy-Mail task does not match this installation'
  }
  $children = @()
  if ($isCurrentTask -and $task.State -in @('Running', 'Queued')) {
    $runners = @(Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" | Where-Object {
      $_.CommandLine -and $_.CommandLine.IndexOf($runnerPath, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
    })
    foreach ($runner in $runners) {
      if ((Get-ZyMailProcessOwnerSid $runner) -ne $sid) { continue }
      $candidates = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $($runner.ProcessId)" | Where-Object {
        $_.Name -ieq 'node.exe' -and $_.CommandLine -match $webuiCommand
      })
      foreach ($candidate in $candidates) {
        if ((Get-ZyMailProcessOwnerSid $candidate) -eq $sid) { $children += $candidate }
      }
    }
  }
  if ($task.State -in @('Running', 'Queued')) {
    Stop-ScheduledTask -TaskName $name -ErrorAction Stop
  }
  $stopped = $false
  for ($attempt = 0; $attempt -lt 200; $attempt++) {
    $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    if (-not $task -or $task.State -notin @('Running', 'Queued')) { $stopped = $true; break }
    Start-Sleep -Milliseconds 100
  }
  if (-not $stopped) { throw "$name did not stop before replacement" }
  $exited = @{}
  foreach ($child in $children) {
    $native = $null
    try {
      try { $native = [System.Diagnostics.Process]::GetProcessById($child.ProcessId) }
      catch [System.ArgumentException] {
        $exited[$child.ProcessId] = $child.CreationDate
        continue
      }
      # The open handle prevents PID reuse while rechecking the child's identity.
      try {
        $handle = $native.SafeHandle
        if ($null -eq $handle -or $handle.IsInvalid) { throw 'Could not open the WebUI child process' }
      } catch {
        if (-not $native.HasExited) { throw }
        $exited[$child.ProcessId] = $child.CreationDate
        continue
      }
      $current = Get-CimInstance Win32_Process -Filter "ProcessId = $($child.ProcessId)" -ErrorAction Stop
      if (-not $current -or $current.CreationDate -ne $child.CreationDate -or
          $current.ParentProcessId -ne $child.ParentProcessId -or $current.CommandLine -ne $child.CommandLine) { continue }
      if (-not $native.HasExited) {
        try {
          if ((Get-ZyMailProcessOwnerSid $current) -ne $sid) { throw 'The WebUI child process owner changed' }
          $native.Kill()
        } catch {
          if (-not $native.HasExited) { throw }
        }
      }
      if (-not $native.WaitForExit(10000)) { throw 'The WebUI child process did not stop' }
      $exited[$child.ProcessId] = $child.CreationDate
    } finally {
      if ($null -ne $native) { $native.Dispose() }
    }
  }
  if ($isCurrentTask) {
    $remaining = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object {
      $_.CommandLine -match $webuiCommand
    })
    foreach ($process in $remaining) {
      # CIM may still show the exact process whose exit was already confirmed.
      if ($exited.ContainsKey($process.ProcessId) -and $exited[$process.ProcessId] -eq $process.CreationDate) { continue }
      if ((Get-ZyMailProcessOwnerSid $process) -eq $sid) { throw 'A matching WebUI process remains; verify its ownership' }
    }
  }
}`;
}

function windowsTaskQuiesce(paths) {
  assertSafePath(paths.wrapperPath);
  return `$legacyTaskName = '${WINDOWS_LEGACY_TASK_NAME}'
${windowsStopTaskFunction(paths)}
$existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existing) { Stop-ZyMailTask $taskName }
$legacy = Get-ScheduledTask -TaskName $legacyTaskName -ErrorAction SilentlyContinue
if ($legacy) {
  $legacyAction = @($legacy.Actions)[0]
  $legacyArguments = if ($legacyAction) { [string]$legacyAction.Arguments } else { '' }
  if ($legacyArguments.IndexOf(${powershellQuote(paths.wrapperPath)}, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
    Stop-ZyMailTask $legacyTaskName
    Unregister-ScheduledTask -TaskName $legacyTaskName -Confirm:$false -ErrorAction Stop
  }
}`;
}

function xml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function systemdQuote(value) {
  return `"${String(value).replaceAll("%", "%%").replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

/**
 * `WorkingDirectory=` takes the path literally: systemd strips quotes in
 * `ExecStart=` and `Environment=` but not here, so a quoted value stays
 * `"/home/user"` and is rejected as "path is not absolute", making the whole
 * unit unloadable ("bad unit file setting"). Only `%` needs escaping.
 */
function systemdPath(value) {
  return String(value).replaceAll("%", "%%");
}

function powershellQuote(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function assertSafePath(value) {
  if (typeof value !== "string" || !value || /[\0\r\n]/.test(value)) {
    throw new TypeError("service paths must be non-empty and contain no control characters");
  }
}

function posixServicePath({ platform, paths, nodePath }) {
  const directories = [posix.dirname(nodePath), posix.dirname(paths.wrapperPath), ...(POSIX_SERVICE_PATHS[platform] || [])];
  return [...new Set(directories)].join(posix.delimiter);
}

export function buildWindowsServiceRunner({
  home = homedir(),
  paths,
  nodePath = process.execPath,
  playwrightBrowsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH || "",
} = {}) {
  if (!paths?.appRoot || !paths?.wrapperPath || !paths?.zymailHome) {
    throw new TypeError("Windows service paths are required");
  }
  const localAppData = win32.dirname(win32.dirname(paths.appRoot));
  const appData = win32.dirname(win32.dirname(paths.wrapperPath));
  const currentLink = paths.currentLink || win32.join(paths.appRoot, "current");
  const entryPath = win32.join(currentLink, "node_modules", "zymail", "bin", "zy-mail.js");
  const logPath = win32.join(paths.zymailHome, "data", "webui.log");
  for (const value of [home, localAppData, appData, paths.wrapperPath, paths.zymailHome, nodePath, entryPath, logPath]) {
    assertSafePath(value);
  }
  if (playwrightBrowsersPath) assertSafePath(playwrightBrowsersPath);

  const lines = [
    "$ErrorActionPreference = 'Stop'",
    `$env:HOME = ${powershellQuote(home)}`,
    `$env:USERPROFILE = ${powershellQuote(home)}`,
    `$env:LOCALAPPDATA = ${powershellQuote(localAppData)}`,
    `$env:APPDATA = ${powershellQuote(appData)}`,
    `$env:ZYMAIL_HOME = ${powershellQuote(paths.zymailHome)}`,
    "$env:TZ = 'Asia/Shanghai'",
    `$logPath = ${powershellQuote(logPath)}`,
  ];
  if (playwrightBrowsersPath) {
    lines.push(`$env:PLAYWRIGHT_BROWSERS_PATH = ${powershellQuote(playwrightBrowsersPath)}`);
  }
  lines.push(
    "try {",
    `  if (-not (Test-Path -LiteralPath ${powershellQuote(nodePath)} -PathType Leaf)) { throw 'Node executable is missing' }`,
    `  if (-not (Test-Path -LiteralPath ${powershellQuote(entryPath)} -PathType Leaf)) { throw 'Zy-Mail service entry is missing' }`,
    "  $previousErrorActionPreference = $ErrorActionPreference",
    "  try {",
    "    $ErrorActionPreference = 'Continue'",
    `    & ${powershellQuote(nodePath)} ${powershellQuote(entryPath)} webui --no-open *> $logPath`,
    "    $exitCode = if ($null -eq $LASTEXITCODE) { 1 } else { $LASTEXITCODE }",
    "  } finally {",
    "    $ErrorActionPreference = $previousErrorActionPreference",
    "  }",
    "  if ($exitCode -ne 0) { Add-Content -LiteralPath $logPath -Value (\"Zy-Mail WebUI exited with code {0}.\" -f $exitCode) }",
    "  exit $exitCode",
    "} catch {",
    "  Add-Content -LiteralPath $logPath -Value ($_ | Out-String)",
    "  exit 1",
    "}",
    "",
  );
  return lines.join("\n");
}

export function buildServiceDefinition({ platform = process.platform, home = homedir(), paths, nodePath = process.execPath, serviceName = configuredServiceName() } = {}) {
  if (!paths?.wrapperPath || !paths?.zymailHome) throw new TypeError("service paths are required");
  if (platform === "win32" && !paths.appRoot) throw new TypeError("Windows service app root is required");
  for (const value of [home, paths.wrapperPath, paths.zymailHome, nodePath, ...(paths.appRoot ? [paths.appRoot] : [])]) assertSafePath(value);
  const logPath = (platform === "win32" ? win32 : posix).join(paths.zymailHome, "data", "webui.log");

  if (platform === "darwin") {
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${xml(serviceName)}</string>
<key>ProgramArguments</key><array><string>${xml(paths.wrapperPath)}</string><string>webui</string><string>--no-open</string></array>
<key>WorkingDirectory</key><string>${xml(home)}</string>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(posixServicePath({ platform, paths, nodePath }))}</string><key>HOME</key><string>${xml(home)}</string><key>ZYMAIL_HOME</key><string>${xml(paths.zymailHome)}</string><key>TZ</key><string>Asia/Shanghai</string></dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>AbandonProcessGroup</key><true/>
<key>StandardOutPath</key><string>${xml(logPath)}</string><key>StandardErrorPath</key><string>${xml(logPath)}</string>
</dict></plist>
`;
  }

  if (platform === "linux") {
    return `[Unit]
Description=Zy-Mail WebUI Service
After=network.target

[Service]
Type=simple
KillMode=process
ExecStart=${systemdQuote(paths.wrapperPath)} webui --no-open
WorkingDirectory=${systemdPath(home)}
Restart=always
RestartSec=5
Environment=HOME=${systemdQuote(home)}
Environment=ZYMAIL_HOME=${systemdQuote(paths.zymailHome)}
Environment=TZ=Asia/Shanghai
Environment=PATH=${systemdQuote(posixServicePath({ platform, paths, nodePath }))}
StandardOutput=append:${logPath}
StandardError=append:${logPath}

[Install]
WantedBy=default.target
`;
  }

  if (platform === "win32") {
    const runnerPath = win32.join(paths.appRoot, "webui-runner.ps1");
    return `$ErrorActionPreference = 'Stop'
$currentIdentity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$currentUser = $currentIdentity.Name
$sid = $currentIdentity.User.Value
$taskName = "ZyMail-WebUI-$sid"
${windowsTaskQuiesce(paths)}
$runnerPath = ${powershellQuote(runnerPath)}
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File \`"$runnerPath\`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
$principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 0) -MultipleInstances IgnoreNew -RestartCount 10 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'Zy-Mail WebUI background service' -Force | Out-Null
Start-ScheduledTask -TaskName $taskName
`;
  }

  throw new Error(`SERVICE_UNSUPPORTED: unsupported platform ${platform}`);
}

function defaultRunCommand(command, args, { allowFailure = false, timeout } = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", timeout });
  const stdout = typeof result.stdout === "string" ? result.stdout.trim() : "";
  if (result.status === 0) return { ok: true, status: result.status, stdout };
  const error = (result.stderr || result.stdout || result.error?.message || "").trim().slice(0, 500);
  if (allowFailure && !error) return { ok: false, status: result.status, stdout };
  return {
    ok: false,
    status: result.status,
    stdout,
    error: error || "command failed",
  };
}

function defaultWindowsSignedService(runCommand, { paths, nodePath }) {
  const powerShell = resolveSystemPowerShell();
  // Reuse the protected path checks from updates.json. This script only reads
  // IT-provisioned sources and returns the exact Authenticode-verified bytes.
  const readAcl = WINDOWS_READER.replaceAll("[Console]::WriteLine(", "Write-Output (");
  const nodePathBase64 = Buffer.from(nodePath, "utf8").toString("base64");
  const applicationRootBase64 = Buffer.from(paths.appRoot, "utf8").toString("base64");
  const probe = `
$ErrorActionPreference = 'Stop'
$policy = Get-ExecutionPolicy -List
$effective = 'Undefined'
foreach ($scope in @('MachinePolicy','UserPolicy','CurrentUser','LocalMachine','Process')) {
  $value = ($policy | Where-Object { $_.Scope -eq $scope }).ExecutionPolicy
  if ($value -and $value -ne 'Undefined') { $effective = $value; break }
}
if ($effective -ne 'AllSigned') { [Console]::WriteLine('DEFAULT'); exit 0 }
function Read-ApprovedServiceScript([string]$name) {
  $root = [Environment]::GetFolderPath([Environment+SpecialFolder]::CommonApplicationData)
  if (-not $root) { throw 'Managed service directory unavailable' }
  $path = [IO.Path]::Combine($root, 'Zy-Mail', 'service', $name)
  $allowed = & {
    $encodedPath = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($path))
    $certificate = $true
    ${readAcl}
  }
  if ($allowed -cne 'TRUSTED') { throw 'Untrusted service script location' }
  $file = [IO.File]::Open($path, 'Open', 'Read', 'Read')
  try {
    if ($file.Length -lt 1 -or $file.Length -gt ${MAX_WINDOWS_SIGNED_SCRIPT_BYTES}) { throw 'Invalid service script size' }
    if ((Get-AuthenticodeSignature -LiteralPath $path).Status -ne 'Valid') { throw 'Untrusted service script signature' }
    $reader = [IO.BinaryReader]::new($file)
    return [Convert]::ToBase64String($reader.ReadBytes([int]$file.Length))
  } finally { $file.Dispose() }
}
try {
  $localData = [Environment]::GetFolderPath('LocalApplicationData')
  $appRoot = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${applicationRootBase64}'))
  if (-not $localData -or $appRoot -ine [IO.Path]::Combine($localData, 'ZyMail', 'app')) { throw 'Invalid application directory' }
  $node = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${nodePathBase64}'))
  if ([IO.Path]::GetFileName($node) -ine 'node.exe' -or -not [IO.File]::Exists($node) -or
      ([IO.File]::GetAttributes($node) -band [IO.FileAttributes]::ReparsePoint) -or
      (Get-AuthenticodeSignature -LiteralPath $node).Status -ne 'Valid') { throw 'A signed Node executable is required' }
  $scripts = @{
    registration = Read-ApprovedServiceScript 'webui-service.ps1'
    runner = Read-ApprovedServiceScript 'webui-runner.ps1'
  }
  [Console]::WriteLine(($scripts | ConvertTo-Json -Compress))
} catch { [Console]::WriteLine('UNAVAILABLE'); exit 1 }
`;
  const command = Buffer.from(probe, "utf16le").toString("base64");
  const result = runCommand(powerShell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", command], { timeout: 20_000 });
  if (!result.ok) throw new Error("Approved signed Windows service scripts are required by device policy");
  if (result.stdout === "DEFAULT") return null;
  const scripts = JSON.parse(result.stdout);
  const asBytes = (value) => {
    if (typeof value !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)
      || value.length > Math.ceil(MAX_WINDOWS_SIGNED_SCRIPT_BYTES / 3) * 4) throw new Error("Invalid signed Windows service script");
    const bytes = Buffer.from(value, "base64");
    if (!bytes.length || bytes.length > MAX_WINDOWS_SIGNED_SCRIPT_BYTES || bytes.toString("base64") !== value) {
      throw new Error("Invalid signed Windows service script");
    }
    return bytes;
  };
  return { powerShell, registration: asBytes(scripts.registration), runner: asBytes(scripts.runner) };
}

function signedWindowsServiceState({ home, paths, nodePath }) {
  const { appRoot, currentLink, wrapperPath, zymailHome } = paths;
  if (currentLink && currentLink !== win32.join(appRoot, "current")) throw new Error("The signed runner requires the standard runtime link");
  const values = {
    home,
    local_app_data: win32.dirname(win32.dirname(appRoot)),
    app_data: win32.dirname(win32.dirname(wrapperPath)),
    zymail_home: zymailHome,
    node_path: nodePath,
    playwright_browsers_path: process.env.PLAYWRIGHT_BROWSERS_PATH || null,
  };
  for (const value of Object.values(values)) {
    if (value !== null) assertSafePath(value);
  }
  const bytes = JSON.stringify({ schema_version: 1, ...values }) + "\n";
  if (Buffer.byteLength(bytes) > 16 * 1024) throw new Error("The signed runner configuration is too large");
  return bytes;
}

export function windowsComInspectScript({ waitForRunningAttempts = 0 } = {}) {
  const waitLoop = waitForRunningAttempts > 0
    ? `
      for ($i = 0; $i -lt ${Math.max(1, Math.trunc(waitForRunningAttempts))}; $i++) {
        if ($t.State -eq 4) { break }
        Start-Sleep -Milliseconds 100
        $t = $s.GetFolder('\\').GetTask($taskName)
      }`
    : "";
  return [
    "$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
    '$taskName = "ZyMail-WebUI-$sid"',
    "$s = New-Object -ComObject Schedule.Service",
    "$s.Connect()",
    "try {",
    "  $t = $s.GetFolder('\\').GetTask($taskName)",
    ...(waitLoop ? [waitLoop] : []),
    "  $out = @{ registered = $true; enabled = [bool]$t.Enabled; active = ($t.State -eq 4) }",
    "} catch {",
    // GetTask raises 0x80070002 (HRESULT -2147024894) when the task simply
    // does not exist. Access denied and COM failures must escape so the
    // caller falls back to the task-state cmdlets instead of reporting a
    // healthy, unregistered service.
    "  $missing = $false",
    "  try { $missing = ([int]$_.Exception.HResult -eq -2147024894) } catch { $missing = $false }",
    "  if (-not $missing) {",
    "    try { $missing = ([int]$_.Exception.InnerException.HResult -eq -2147024894) } catch { $missing = $false }",
    "  }",
    "  if (-not $missing) { $missing = [string]$_.Exception.Message -match '0x80070002' }",
    "  if (-not $missing) { throw }",
    "  $out = @{ registered = $false; enabled = $false; active = $false }",
    "}",
    "Write-Output ($out | ConvertTo-Json -Compress)",
  ].join("\n");
}

function parseWindowsTaskJson(stdout) {
  if (typeof stdout !== "string" || !stdout) return null;
  try {
    const start = stdout.indexOf("{");
    const end = stdout.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    const parsed = JSON.parse(stdout.slice(start, end + 1));
    if (typeof parsed?.registered !== "boolean") return null;
    return {
      registered: parsed.registered,
      enabled: Boolean(parsed.enabled),
      active: Boolean(parsed.active),
    };
  } catch {
    return null;
  }
}

function defaultWindowsComInspectCommand(runCommand, { waitForRunningAttempts = 0 } = {}) {
  // Injected commands are unit-test doubles; the COM probe only exists for
  // the real spawn path.
  if (runCommand !== defaultRunCommand) return null;
  return runCommand("powershell.exe", ["-NoProfile", "-Command", windowsComInspectScript({ waitForRunningAttempts })]);
}

function readWindowsTaskState(runCommand, { includeActive = true } = {}) {
  const registered = runCommand("powershell.exe", ["-NoProfile", "-Command", windowsTaskStateScript("$task")]).ok;
  const enabled = runCommand("powershell.exe", ["-NoProfile", "-Command", windowsTaskStateScript("$task -and $task.Settings.Enabled")]).ok;
  const active = includeActive
    ? runCommand("powershell.exe", ["-NoProfile", "-Command", windowsTaskStateScript("$task -and $task.State -eq 'Running'")]).ok
    : false;
  return { registered, enabled, active };
}

function defaultCommandExists(command) {
  if (process.platform === "win32") return spawnSync("where.exe", [command]).status === 0;
  return String(process.env.PATH || "").split(delimiter).filter(Boolean).some((directory) => {
    try { accessSync(join(directory, command), fsConstants.X_OK); return true; } catch { return false; }
  });
}

function writeAtomic(path, content, platform = process.platform) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}-${Date.now()}`;
  const serialized = typeof content === "string" && String(path).toLowerCase().endsWith(".ps1") && !content.startsWith("\uFEFF")
    ? `\uFEFF${content}`
    : content;
  writeFileSync(temporary, serialized, { encoding: "utf8", mode: 0o600 });
  replacePath(temporary, path, { platform });
}

function plistStringAfterKey(content, key) {
  const match = String(content).match(new RegExp(`<key>\\s*${key}\\s*</key>\\s*<string>([\\s\\S]*?)</string>`));
  return match ? match[1].trim() : null;
}

function plistProgramArguments(content) {
  const block = String(content).match(/<key>\s*ProgramArguments\s*<\/key>\s*<array>([\s\S]*?)<\/array>/);
  if (!block) return [];
  return [...block[1].matchAll(/<string>([\s\S]*?)<\/string>/g)].map((match) => match[1].trim());
}

function discoverLegacyServiceName({ platform, home, paths, currentServiceName }) {
  if (!new Set(["darwin", "linux"]).has(platform)) return { status: "none", serviceName: null };
  const directory = platform === "darwin"
    ? join(home, "Library", "LaunchAgents")
    : join(home, ".config", "systemd", "user");
  const suffix = platform === "darwin" ? ".plist" : ".service";
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return { status: "none", serviceName: null };
    return { status: "failed", code: "SERVICE_MIGRATION_INSPECTION_FAILED", error: "legacy service definitions could not be inspected" };
  }
  if (entries.length > MAX_SERVICE_DEFINITIONS) {
    return { status: "failed", code: "SERVICE_MIGRATION_INSPECTION_FAILED", error: "too many service definitions to inspect safely" };
  }

  const matches = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(suffix)) continue;
    const serviceName = entry.name.slice(0, -suffix.length);
    if (serviceName === currentServiceName || !SERVICE_NAME_PATTERN.test(serviceName)) continue;
    const definitionPath = join(directory, entry.name);
    let content;
    try {
      if (statSync(definitionPath).size > MAX_SERVICE_DEFINITION_BYTES) continue;
      content = readFileSync(definitionPath, "utf8");
    } catch {
      continue;
    }
    const expectedLogPath = xml(join(paths.zymailHome, "data", "webui.log"));
    const matchesCurrentInstallation = platform === "darwin"
      ? plistStringAfterKey(content, "Label") === xml(serviceName)
        && JSON.stringify(plistProgramArguments(content)) === JSON.stringify([xml(paths.wrapperPath), "webui", "--no-open"])
        && plistStringAfterKey(content, "StandardOutPath") === expectedLogPath
        && plistStringAfterKey(content, "StandardErrorPath") === expectedLogPath
      : content.includes(`ExecStart=${systemdQuote(paths.wrapperPath)} webui --no-open`)
        && content.includes(`Environment=ZYMAIL_HOME=${systemdQuote(paths.zymailHome)}`);
    if (matchesCurrentInstallation) matches.push(serviceName);
  }

  if (matches.length > 1) {
    return { status: "ambiguous", code: "SERVICE_MIGRATION_AMBIGUOUS", error: "multiple legacy Zy-Mail service definitions match this installation" };
  }
  return { status: matches.length === 1 ? "found" : "none", serviceName: matches[0] || null };
}

export function inspectWebuiService({
  platform = process.platform,
  home = homedir(),
  paths,
  runCommand = defaultRunCommand,
  commandExists = defaultCommandExists,
  windowsComInspectCommand = defaultWindowsComInspectCommand,
} = {}) {
  if (platform === "darwin") {
    const serviceName = configuredServiceName({ paths, recovery: true });
    const definitionPath = join(home, "Library", "LaunchAgents", `${serviceName}.plist`);
    const serviceTarget = `gui/${process.getuid?.() ?? ""}/${serviceName}`;
    const active = runCommand("launchctl", ["print", serviceTarget], { allowFailure: true }).ok;
    const registered = existsSync(definitionPath);
    const enabled = existsSync(definitionPath);
    return { ok: registered && enabled && active, manager: "launchd", registered, enabled, active, definition_path: definitionPath };
  }
  if (platform === "linux") {
    const serviceName = configuredServiceName({ paths, recovery: true });
    const definitionPath = join(home, ".config", "systemd", "user", `${serviceName}.service`);
    const managerReady = commandExists("systemctl")
      && runCommand("systemctl", ["--user", "show-environment"], { allowFailure: true }).ok;
    if (!managerReady) {
      return { ok: false, code: "SERVICE_MANAGER_REQUIRED", manager: "systemd", registered: false, enabled: false, active: false, definition_path: definitionPath };
    }
    const registered = existsSync(definitionPath)
      && runCommand("systemctl", ["--user", "cat", serviceName], { allowFailure: true }).ok;
    const enabled = runCommand("systemctl", ["--user", "is-enabled", serviceName], { allowFailure: true }).ok;
    const active = runCommand("systemctl", ["--user", "is-active", serviceName], { allowFailure: true }).ok;
    return { ok: registered && enabled && active, manager: "systemd", registered, enabled, active, definition_path: definitionPath };
  }
  if (platform === "win32") {
    const inspected = windowsComInspectCommand(runCommand);
    const parsed = inspected?.ok ? parseWindowsTaskJson(inspected.stdout) : null;
    // A corrupt, timed-out, or access-denied COM probe must not be mistaken
    // for a missing task: read the state through the cmdlets instead.
    const { registered, enabled, active } = parsed ?? readWindowsTaskState(runCommand);
    const definitionPath = paths?.appRoot ? join(paths.appRoot, "webui-service.ps1") : undefined;
    const runnerPath = paths?.appRoot ? join(paths.appRoot, "webui-runner.ps1") : undefined;
    const logPath = paths?.zymailHome ? join(paths.zymailHome, "data", "webui.log") : undefined;
    return {
      ok: registered && enabled && active,
      manager: "task-scheduler",
      registered,
      enabled,
      active,
      definition_path: definitionPath,
      runner_path: runnerPath,
      log_path: logPath,
    };
  }
  return { ok: false, code: "SERVICE_UNSUPPORTED", manager: "none", registered: false, enabled: false, active: false };
}

export async function installWebuiService({
  platform = process.platform,
  home = homedir(),
  nodePath = process.execPath,
  paths,
  port = config.webui.port,
  runCommand = defaultRunCommand,
  readWindowsSignedService = runCommand === defaultRunCommand ? defaultWindowsSignedService : () => null,
  commandExists = defaultCommandExists,
  windowsComInspectCommand = defaultWindowsComInspectCommand,
  healthTimeoutMs,
  healthCheck = waitForWebuiHealth,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  unloadAttempts = 20,
  stateAttempts = 600,
} = {}) {
  const serviceName = configuredServiceName({ paths });
  const previousIdentity = readServiceIdentity(paths);
  const discoveredIdentity = previousIdentity ? null : discoverLegacyServiceName({ platform, home, paths, currentServiceName: serviceName });
  if (discoveredIdentity?.status === "ambiguous" || discoveredIdentity?.status === "failed") {
    return {
      ok: false,
      code: discoveredIdentity.code,
      manager: platform === "darwin" ? "launchd" : platform === "linux" ? "systemd" : "none",
      registered: false,
      enabled: false,
      active: false,
      healthy: false,
      error: discoveredIdentity.error,
      next_actions: [{
        code: "REVIEW_LEGACY_WEBUI_SERVICES",
        interactive: true,
        secret: false,
        description: "Review matching local Zy-Mail WebUI service definitions, keep one legacy definition, then rerun the installer",
      }],
    };
  }
  const previousServiceName = previousIdentity?.service_name || discoveredIdentity?.serviceName || null;
  const logPath = join(paths.zymailHome, "data", "webui.log");
  mkdirSync(dirname(logPath), { recursive: true });
  let manager;
  let definitionPath;
  let runnerPath;
  let registration;
  let registered = false;
  let enabled = false;
  let active = false;

  if (platform === "darwin") {
    manager = "launchd";
    if (previousServiceName && previousServiceName !== serviceName) {
      const previousTarget = `gui/${process.getuid?.() ?? ""}/${previousServiceName}`;
      runCommand("launchctl", ["bootout", previousTarget], { allowFailure: true });
      rmSync(join(home, "Library", "LaunchAgents", `${previousServiceName}.plist`), { force: true });
    }
    definitionPath = join(home, "Library", "LaunchAgents", `${serviceName}.plist`);
    writeAtomic(definitionPath, buildServiceDefinition({ platform, home, paths, nodePath, serviceName }), platform);
    const serviceTarget = `gui/${process.getuid?.() ?? ""}/${serviceName}`;
    runCommand("launchctl", ["bootout", serviceTarget], { allowFailure: true });
    let unloaded = false;
    for (let attempt = 0; attempt < unloadAttempts; attempt += 1) {
      if (!runCommand("launchctl", ["print", serviceTarget], { allowFailure: true }).ok) {
        unloaded = true;
        break;
      }
      await sleep(100);
    }
    if (!unloaded) {
      return { ok: false, code: "SERVICE_REGISTRATION_FAILED", manager, registered, enabled, active, healthy: false, definition_path: definitionPath, log_path: logPath, error: "launchd service did not finish unloading" };
    }
    registration = runCommand("launchctl", ["bootstrap", `gui/${process.getuid?.() ?? ""}`, definitionPath]);
    if (registration?.ok) {
      const state = runCommand("launchctl", ["print", serviceTarget], { allowFailure: true });
      registered = state.ok;
      enabled = existsSync(definitionPath);
      active = state.ok;
    }
  } else if (platform === "linux" && commandExists("systemctl") && runCommand("systemctl", ["--user", "show-environment"], { allowFailure: true }).ok) {
    manager = "systemd";
    if (previousServiceName && previousServiceName !== serviceName) {
      runCommand("systemctl", ["--user", "stop", previousServiceName], { allowFailure: true });
      runCommand("systemctl", ["--user", "disable", previousServiceName], { allowFailure: true });
      rmSync(join(home, ".config", "systemd", "user", `${previousServiceName}.service`), { force: true });
      runCommand("systemctl", ["--user", "daemon-reload"], { allowFailure: true });
    }
    definitionPath = join(home, ".config", "systemd", "user", `${serviceName}.service`);
    writeAtomic(definitionPath, buildServiceDefinition({ platform, home, paths, nodePath, serviceName }), platform);
    const commands = [
      ["systemctl", ["--user", "daemon-reload"]],
      ["systemctl", ["--user", "enable", serviceName]],
      ["systemctl", ["--user", "restart", serviceName]],
    ];
    registration = { ok: true };
    for (const [command, args] of commands) {
      registration = runCommand(command, args);
      if (!registration.ok) break;
    }
    if (registration?.ok) {
      registered = existsSync(definitionPath);
      enabled = runCommand("systemctl", ["--user", "is-enabled", serviceName], { allowFailure: true }).ok;
      active = runCommand("systemctl", ["--user", "is-active", serviceName], { allowFailure: true }).ok;
    }
  } else if (platform === "linux") {
    return {
      ok: false,
      code: "SERVICE_MANAGER_REQUIRED",
      manager: "systemd",
      registered: false,
      enabled: false,
      active: false,
      healthy: false,
      log_path: logPath,
      error: "A working systemd user manager is required for the persistent WebUI service",
      next_actions: [{
        code: "ENABLE_SYSTEMD_USER_MANAGER",
        command: "systemctl --user show-environment",
        interactive: true,
        secret: false,
        description: "Enable a systemd user session, sign in again and verify this command; if the service is still unavailable, reinstall Zy-Mail from GitHub Releases",
      }],
    };
  } else if (platform === "win32") {
    manager = "task-scheduler";
    definitionPath = join(paths.appRoot, "webui-service.ps1");
    runnerPath = join(paths.appRoot, "webui-runner.ps1");
    try {
      const signed = readWindowsSignedService(runCommand, { paths, nodePath });
      if (signed) {
        const state = signedWindowsServiceState({ home, paths, nodePath });
        const quiesce = "$ErrorActionPreference = 'Stop'; " + windowsTaskScript(windowsTaskQuiesce(paths));
        registration = runCommand(signed.powerShell, ["-NoProfile", "-NonInteractive", "-Command", quiesce]);
        if (registration.ok) {
          writeAtomic(join(paths.appRoot, "webui-service.json"), state, platform);
          writeAtomic(runnerPath, signed.runner, platform);
          writeAtomic(definitionPath, signed.registration, platform);
          registration = runCommand(signed.powerShell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "AllSigned", "-File", definitionPath]);
        }
      } else {
        writeAtomic(runnerPath, buildWindowsServiceRunner({ home, paths, nodePath }), platform);
        writeAtomic(definitionPath, buildServiceDefinition({ platform, home, paths, serviceName }), platform);
        registration = runCommand("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", definitionPath]);
      }
    } catch {
      registration = { ok: false, error: "Verify the administrator-approved Windows service scripts and toolchain for this device" };
    }
    if (registration?.ok) {
      const inspected = windowsComInspectCommand(runCommand, { waitForRunningAttempts: stateAttempts });
      const parsed = inspected?.ok ? parseWindowsTaskJson(inspected.stdout) : null;
      if (parsed) {
        ({ registered, enabled, active } = parsed);
      } else {
        // COM can fail on locked-down hosts. Read the task state through the
        // ScheduledTasks cmdlets before declaring the registration missing.
        ({ registered, enabled } = readWindowsTaskState(runCommand, { includeActive: false }));
        for (let attempt = 0; attempt < stateAttempts; attempt += 1) {
          active = runCommand("powershell.exe", ["-NoProfile", "-Command", windowsTaskStateScript("$task -and $task.State -eq 'Running'")]).ok;
          if (active) break;
          await sleep(100);
        }
      }
    }
  } else {
    return { ok: false, code: "SERVICE_UNSUPPORTED", manager: "none", log_path: logPath };
  }

  if (!registration?.ok) {
    return { ok: false, code: "SERVICE_REGISTRATION_FAILED", manager, registered, enabled, active, healthy: false, definition_path: definitionPath, runner_path: runnerPath, log_path: logPath, error: registration?.error };
  }
  if (!registered || !enabled || !active) {
    return {
      ok: false,
      code: "SERVICE_REGISTRATION_FAILED",
      manager,
      registered,
      enabled,
      active,
      healthy: false,
      definition_path: definitionPath,
      runner_path: runnerPath,
      log_path: logPath,
      error: "WebUI service is not registered, persistent, and active",
    };
  }

  const resolvedHealthTimeoutMs = healthTimeoutMs
    ?? (platform === "win32" ? WINDOWS_WEBUI_HEALTH_TIMEOUT_MS : DEFAULT_WEBUI_HEALTH_TIMEOUT_MS);
  const health = await healthCheck({
    port,
    expectedService: "zy-mail-webui",
    timeoutMs: resolvedHealthTimeoutMs,
  });
  if (!health.ok) {
    return { ok: false, code: health.code || "SERVICE_HEALTH_FAILED", manager, registered, enabled, active, healthy: false, definition_path: definitionPath, runner_path: runnerPath, log_path: logPath, error: health.error };
  }
  writeServiceIdentity(paths, serviceName, { platform });
  return { ok: true, code: "OK", manager, registered, enabled, active, healthy: true, definition_path: definitionPath, runner_path: runnerPath, log_path: logPath, health_url: health.url };
}

export async function stopWebuiService({
  platform = process.platform,
  home = homedir(),
  paths,
  runCommand = defaultRunCommand,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  stateAttempts = 200,
} = {}) {
  if (platform === "darwin") {
    const serviceName = configuredServiceName({ paths, recovery: true });
    const definitionPath = join(home, "Library", "LaunchAgents", `${serviceName}.plist`);
    const serviceTarget = `gui/${process.getuid?.() ?? ""}/${serviceName}`;
    const present = runCommand("launchctl", ["print", serviceTarget], { allowFailure: true });
    if (!present.ok && !existsSync(definitionPath)) {
      return { ok: true, code: "SERVICE_NOT_INSTALLED", manager: "launchd", registered: false, enabled: false, active: false, healthy: false, definition_path: definitionPath };
    }
    const stopped = runCommand("launchctl", ["bootout", serviceTarget], { allowFailure: true });
    if (!stopped.ok && present.ok) {
      return { ok: false, code: "SERVICE_STOP_FAILED", manager: "launchd", registered: true, enabled: existsSync(definitionPath), active: true, healthy: false, definition_path: definitionPath, error: stopped.error || "launchd service could not be stopped" };
    }
    for (let attempt = 0; attempt < stateAttempts; attempt += 1) {
      if (!runCommand("launchctl", ["print", serviceTarget], { allowFailure: true }).ok) {
        return { ok: true, code: "OK", manager: "launchd", registered: existsSync(definitionPath), enabled: existsSync(definitionPath), active: false, healthy: false, definition_path: definitionPath };
      }
      await sleep(100);
    }
    return { ok: false, code: "SERVICE_STOP_FAILED", manager: "launchd", registered: true, enabled: existsSync(definitionPath), active: true, healthy: false, definition_path: definitionPath, error: "launchd service did not stop before the timeout" };
  }

  if (platform === "linux") {
    const serviceName = configuredServiceName({ paths, recovery: true });
    const definitionPath = join(home, ".config", "systemd", "user", `${serviceName}.service`);
    if (!existsSync(definitionPath)) {
      return { ok: true, code: "SERVICE_NOT_INSTALLED", manager: "systemd", registered: false, enabled: false, active: false, healthy: false, definition_path: definitionPath };
    }
    const managerReady = runCommand("systemctl", ["--user", "show-environment"], { allowFailure: true });
    if (!managerReady.ok) {
      return { ok: false, code: "SERVICE_MANAGER_REQUIRED", manager: "systemd", registered: true, enabled: false, active: false, healthy: false, definition_path: definitionPath, error: "A working systemd user manager is required to stop the WebUI service" };
    }
    const stopped = runCommand("systemctl", ["--user", "stop", serviceName], { allowFailure: true });
    if (!stopped.ok) {
      return { ok: false, code: "SERVICE_STOP_FAILED", manager: "systemd", registered: true, enabled: true, active: true, healthy: false, definition_path: definitionPath, error: stopped.error || "systemd service could not be stopped" };
    }
    for (let attempt = 0; attempt < stateAttempts; attempt += 1) {
      const active = runCommand("systemctl", ["--user", "is-active", serviceName], { allowFailure: true }).ok;
      if (!active) {
        const enabled = runCommand("systemctl", ["--user", "is-enabled", serviceName], { allowFailure: true }).ok;
        return { ok: true, code: "OK", manager: "systemd", registered: true, enabled, active: false, healthy: false, definition_path: definitionPath };
      }
      await sleep(100);
    }
    return { ok: false, code: "SERVICE_STOP_FAILED", manager: "systemd", registered: true, enabled: true, active: true, healthy: false, definition_path: definitionPath, error: "systemd service did not stop before the timeout" };
  }

  if (platform === "win32") {
    const definitionPath = paths?.appRoot ? join(paths.appRoot, "webui-service.ps1") : undefined;
    const runnerPath = paths?.appRoot ? join(paths.appRoot, "webui-runner.ps1") : undefined;
    const logPath = paths?.zymailHome ? join(paths.zymailHome, "data", "webui.log") : undefined;
    if (runCommand === defaultRunCommand) {
      const script = windowsTaskScript([
        "$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue",
        "if (-not $task) { Write-Output '{\"registered\":false,\"enabled\":false,\"active\":false}'; exit 0 }",
        `${windowsStopTaskFunction(paths)}`,
        "Stop-ZyMailTask $taskName",
        "$stillRunning = $false",
        `for ($i = 0; $i -lt ${Math.max(1, Math.trunc(stateAttempts))}; $i++) {`,
        "  $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue",
        "  if (-not $task -or $task.State -notin @('Running', 'Queued')) { $stillRunning = $false; break }",
        "  $stillRunning = $true",
        "  Start-Sleep -Milliseconds 100",
        "}",
        "if ($stillRunning) { throw 'Windows scheduled task did not stop before the timeout' }",
        "$en = if ($task) { [bool]$task.Settings.Enabled } else { $true }",
        "Write-Output (@{ registered = [bool]$task; enabled = $en; active = $false } | ConvertTo-Json -Compress)",
      ].join("; "));
      const result = runCommand("powershell.exe", ["-NoProfile", "-Command", script], { allowFailure: true });
      const parsed = result.ok ? parseWindowsTaskJson(result.stdout) : null;
      if (!result.ok || !parsed) {
        return { ok: false, code: "SERVICE_STOP_FAILED", manager: "task-scheduler", registered: true, enabled: true, active: true, healthy: false, definition_path: definitionPath, runner_path: runnerPath, log_path: logPath, error: result.error || "Windows scheduled task could not be stopped" };
      }
      if (!parsed.registered) {
        return { ok: true, code: "SERVICE_NOT_INSTALLED", manager: "task-scheduler", registered: false, enabled: false, active: false, healthy: false, definition_path: definitionPath, runner_path: runnerPath, log_path: logPath };
      }
      return { ok: true, code: "OK", manager: "task-scheduler", registered: true, enabled: parsed.enabled, active: false, healthy: false, definition_path: definitionPath, runner_path: runnerPath, log_path: logPath };
    }
    const present = runCommand("powershell.exe", ["-NoProfile", "-Command", windowsTaskStateScript("$task")], { allowFailure: true });
    if (!present.ok) {
      if (present.error) {
        return { ok: false, code: "SERVICE_STOP_FAILED", manager: "task-scheduler", registered: false, enabled: false, active: false, healthy: false, definition_path: definitionPath, runner_path: runnerPath, log_path: logPath, error: present.error };
      }
      return { ok: true, code: "SERVICE_NOT_INSTALLED", manager: "task-scheduler", registered: false, enabled: false, active: false, healthy: false, definition_path: definitionPath, runner_path: runnerPath, log_path: logPath };
    }
    const stopped = runCommand("powershell.exe", ["-NoProfile", "-Command", windowsTaskScript(`${windowsStopTaskFunction(paths)}; Stop-ZyMailTask $taskName`)], { allowFailure: true });
    if (!stopped.ok) {
      return { ok: false, code: "SERVICE_STOP_FAILED", manager: "task-scheduler", registered: true, enabled: true, active: true, healthy: false, definition_path: definitionPath, runner_path: runnerPath, log_path: logPath, error: stopped.error || "Windows scheduled task could not be stopped" };
    }
    for (let attempt = 0; attempt < stateAttempts; attempt += 1) {
      const active = runCommand("powershell.exe", ["-NoProfile", "-Command", windowsTaskStateScript("$task -and $task.State -in @('Running', 'Queued')")], { allowFailure: true }).ok;
      if (!active) {
        return { ok: true, code: "OK", manager: "task-scheduler", registered: true, enabled: true, active: false, healthy: false, definition_path: definitionPath, runner_path: runnerPath, log_path: logPath };
      }
      await sleep(100);
    }
    return { ok: false, code: "SERVICE_STOP_FAILED", manager: "task-scheduler", registered: true, enabled: true, active: true, healthy: false, definition_path: definitionPath, runner_path: runnerPath, log_path: logPath, error: "Windows scheduled task did not stop before the timeout" };
  }

  return { ok: false, code: "SERVICE_UNSUPPORTED", manager: "none", registered: false, enabled: false, active: false, healthy: false };
}

export async function removeWebuiService({
  platform = process.platform,
  home = homedir(),
  paths,
  runCommand = defaultRunCommand,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  stateAttempts = 600,
} = {}) {
  if (platform === "darwin") {
    const serviceName = configuredServiceName({ paths, recovery: true });
    const definitionPath = join(home, "Library", "LaunchAgents", `${serviceName}.plist`);
    runCommand("launchctl", ["bootout", `gui/${process.getuid?.() ?? ""}/${serviceName}`], { allowFailure: true });
    rmSync(definitionPath, { force: true });
    removeServiceIdentity(paths);
    return { ok: true, code: "OK", manager: "launchd" };
  }
  if (platform === "linux") {
    const serviceName = configuredServiceName({ paths, recovery: true });
    const definitionPath = join(home, ".config", "systemd", "user", `${serviceName}.service`);
    if (existsSync(definitionPath)) {
      runCommand("systemctl", ["--user", "stop", serviceName], { allowFailure: true });
      runCommand("systemctl", ["--user", "disable", serviceName], { allowFailure: true });
      rmSync(definitionPath, { force: true });
      runCommand("systemctl", ["--user", "daemon-reload"], { allowFailure: true });
    }
    removeServiceIdentity(paths);
    return { ok: true, code: "OK", manager: "systemd" };
  }
  if (platform === "win32") {
    if (runCommand === defaultRunCommand) {
      const script = windowsTaskScript([
        `${windowsStopTaskFunction(paths)}`,
        "Stop-ZyMailTask $taskName",
        "$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue",
        "if ($task) { Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction Stop }",
        "$absent = $false",
        `for ($i = 0; $i -lt ${Math.max(1, Math.trunc(stateAttempts))}; $i++) {`,
        "  $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue",
        "  if (-not $task) { $absent = $true; break }",
        "  Start-Sleep -Milliseconds 100",
        "}",
        "if (-not $absent) { throw 'the user-scoped Zy-Mail scheduled task did not disappear after removal' }",
      ].join("; "));
      const removed = runCommand("powershell.exe", ["-NoProfile", "-Command", script], { allowFailure: true });
      if (!removed.ok) {
        return { ok: false, code: "SERVICE_UNINSTALL_FAILED", manager: "task-scheduler", error: removed.error || "failed to remove the Windows service" };
      }
    } else {
      const stopped = runCommand("powershell.exe", ["-NoProfile", "-Command", windowsTaskScript(`${windowsStopTaskFunction(paths)}; Stop-ZyMailTask $taskName`)], { allowFailure: true });
      if (!stopped.ok) {
        return { ok: false, code: "SERVICE_UNINSTALL_FAILED", manager: "task-scheduler", error: stopped.error || "failed to stop the Windows service" };
      }
      const unregister = runCommand("powershell.exe", ["-NoProfile", "-Command", windowsTaskScript("$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue; if ($task) { Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction Stop }")], { allowFailure: true });
      if (!unregister.ok) {
        return { ok: false, code: "SERVICE_UNINSTALL_FAILED", manager: "task-scheduler", error: unregister.error || "failed to unregister the Windows service" };
      }

      let absent = false;
      for (let attempt = 0; attempt < stateAttempts; attempt += 1) {
        const state = runCommand("powershell.exe", ["-NoProfile", "-Command", windowsTaskStateScript("-not $task")], { allowFailure: true });
        if (state.ok) {
          absent = true;
          break;
        }
        await sleep(100);
      }
      if (!absent) {
        return { ok: false, code: "SERVICE_UNINSTALL_FAILED", manager: "task-scheduler", error: "the user-scoped Zy-Mail scheduled task did not disappear after removal" };
      }
    }

    try {
      if (paths?.appRoot) rmSync(join(paths.appRoot, "webui-service.ps1"), { force: true });
      if (paths?.appRoot) rmSync(join(paths.appRoot, "webui-runner.ps1"), { force: true });
      if (paths?.appRoot) rmSync(join(paths.appRoot, "webui-service.json"), { force: true });
      if (paths?.zymailHome) rmSync(join(paths.zymailHome, "webui.vbs"), { force: true });
      removeServiceIdentity(paths);
    } catch (error) {
      return { ok: false, code: "SERVICE_UNINSTALL_FAILED", manager: "task-scheduler", error: error.message || "failed to remove service definition" };
    }
    return { ok: true, code: "OK", manager: "task-scheduler" };
  }
  return { ok: false, code: "SERVICE_UNSUPPORTED", manager: "none" };
}
