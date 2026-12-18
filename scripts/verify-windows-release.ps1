<#
  Exercise the final Windows user bundle on a disposable Windows runner.
  Interactive Coremail login is skipped; Windows Credential Manager is tested
  with a random disposable credential that is removed before exit.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$BundlePath,
    [string]$ChecksumPath,
    [string]$ReceiptPath
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
$tempBase = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [System.IO.Path]::GetTempPath() }
$smokeRoot = Join-Path $tempBase "Zy Mail Windows 验证 & smoke-$PID"
$extractRoot = Join-Path $smokeRoot 'bundle'
$stateRoot = Join-Path $smokeRoot 'state'
$stderrRoot = Join-Path $smokeRoot 'stderr'
$originalUserPath = [Environment]::GetEnvironmentVariable('Path', 'User')

function Assert-Condition {
    param(
        [bool]$Condition,
        [string]$Message
    )
    if (-not $Condition) { throw $Message }
}

function Get-ZyMailTaskName {
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    return "ZyMail-WebUI-$sid"
}

function Resolve-AccountSid {
    param([string]$Account)
    try {
        return ([System.Security.Principal.NTAccount]$Account).Translate([System.Security.Principal.SecurityIdentifier]).Value
    } catch {
        return ([System.Security.Principal.SecurityIdentifier]$Account).Value
    }
}

function Invoke-JsonCommand {
    param(
        [string]$FilePath,
        [string[]]$Arguments,
        [string]$StderrPath,
        [int[]]$AllowedExitCodes
    )

    $stdoutPath = "$StderrPath.stdout"
    Remove-Item -LiteralPath $stdoutPath -Force -ErrorAction SilentlyContinue
    $previousEAP = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue'
        & $FilePath @Arguments > $stdoutPath 2> $StderrPath
    } finally {
        $ErrorActionPreference = $previousEAP
    }
    $exitCode = $LASTEXITCODE
    $text = ''
    if (Test-Path -LiteralPath $stdoutPath) {
        $stdoutText = Get-Content -LiteralPath $stdoutPath -Raw -ErrorAction SilentlyContinue
        if ($null -ne $stdoutText) { $text = $stdoutText.Trim() }
    }
    $stderr = ''
    if (Test-Path -LiteralPath $StderrPath) {
        $stderrText = Get-Content -LiteralPath $StderrPath -Raw -ErrorAction SilentlyContinue
        if ($null -ne $stderrText) { $stderr = $stderrText.Trim() }
    }
    Assert-Condition ($text.Length -gt 0) "Command returned no JSON: $FilePath`n$stderr"
    try {
        $json = $text | ConvertFrom-Json -ErrorAction Stop
    } catch {
        throw "Command returned invalid JSON: $FilePath ($($_.Exception.Message))"
    }
    Assert-Condition ($AllowedExitCodes -contains $exitCode) "Command failed ($exitCode): $FilePath $($Arguments -join ' ')`nstdout: $text`nstderr: $stderr"
    return [pscustomobject]@{
        ExitCode = $exitCode
        Json = $json
        Text = $text
    }
}

try {
    $resolvedBundle = (Resolve-Path -LiteralPath $BundlePath -ErrorAction Stop).Path
    Assert-Condition ((Get-Item -LiteralPath $resolvedBundle).Extension -ieq '.zip') 'Windows smoke requires a .zip release bundle'
    if ($ChecksumPath) {
        $resolvedChecksum = (Resolve-Path -LiteralPath $ChecksumPath -ErrorAction Stop).Path
        $bundleName = Split-Path -Leaf $resolvedBundle
        $checksumLine = Get-Content -LiteralPath $resolvedChecksum |
            Where-Object {
                $parts = $_ -split '\s+'
                $parts[-1] -eq $bundleName
            } |
            Select-Object -First 1
        Assert-Condition ($null -ne $checksumLine) "No checksum is recorded for $bundleName"
        $expectedHash = ($checksumLine -split '\s+')[0].ToLowerInvariant()
        $actualHash = (Get-FileHash -LiteralPath $resolvedBundle -Algorithm SHA256).Hash.ToLowerInvariant()
        Assert-Condition ($expectedHash -match '^[a-f0-9]{64}$' -and $actualHash -eq $expectedHash) 'Windows release checksum verification failed'
    }

    New-Item -ItemType Directory -Path $extractRoot, $stateRoot, $stderrRoot -Force | Out-Null
    Expand-Archive -LiteralPath $resolvedBundle -DestinationPath $extractRoot -Force
    foreach ($winFile in @('setup.ps1', 'scripts\setup.ps1', 'scripts\windows-runtime-smoke.js')) {
        Assert-Condition (Test-Path -LiteralPath (Join-Path $extractRoot $winFile) -PathType Leaf) "Windows release bundle missing $winFile"
    }
    foreach ($unixFile in @('install.sh', '一键安装或更新.command', 'config\com.zymail.webui.plist')) {
        Assert-Condition (-not (Test-Path -LiteralPath (Join-Path $extractRoot $unixFile))) "Windows release bundle must not include Unix file $unixFile"
    }
    $expectedVersion = (Get-Content -LiteralPath (Join-Path $extractRoot 'package.json') -Raw | ConvertFrom-Json).version

    # Keep every installer side effect inside the disposable runner directory.
    $env:USERPROFILE = Join-Path $stateRoot 'UserProfile'
    $env:HOME = $env:USERPROFILE
    $env:LOCALAPPDATA = Join-Path $stateRoot 'LocalAppData'
    $env:APPDATA = Join-Path $stateRoot 'AppData'
    $env:ZYMAIL_HOME = Join-Path $stateRoot '.zymail'
    $env:PLAYWRIGHT_BROWSERS_PATH = Join-Path $stateRoot 'playwright'
    New-Item -ItemType Directory -Path $env:USERPROFILE, $env:LOCALAPPDATA, $env:APPDATA, $env:ZYMAIL_HOME, $env:PLAYWRIGHT_BROWSERS_PATH -Force | Out-Null

    # The internal profile and recipient policy are embedded in the extracted
    # user bundle. No separately distributed sidecar is required.
    $node = Get-Command 'node' -ErrorAction Stop
    Assert-Condition (Test-Path -LiteralPath (Join-Path $extractRoot 'policies\product-profile.json') -PathType Leaf) 'Embedded product profile is missing'
    $embeddedPolicy = Join-Path $extractRoot 'policies\recipient-policy.json'
    Assert-Condition (Test-Path -LiteralPath $embeddedPolicy -PathType Leaf) 'Embedded recipient policy is missing'
    $expectedPolicyVersion = (Get-Content -LiteralPath $embeddedPolicy -Raw | ConvertFrom-Json).policy_version
    Assert-Condition (-not [string]::IsNullOrWhiteSpace($expectedPolicyVersion)) 'Embedded recipient policy has no version'

    # Reproduce upgrades from the legacy shared-Skill layout. Junctions do not
    # require Windows Developer Mode and must become independent copies.
    $sharedSkill = Join-Path $stateRoot 'legacy-shared-skill'
    New-Item -ItemType Directory -Path $sharedSkill -Force | Out-Null
    Set-Content -LiteralPath (Join-Path $sharedSkill 'SKILL.md') -Value 'legacy-shared-skill' -Encoding UTF8
    $skillHosts = @('.agents', '.codex', '.claude', '.hermes', '.openclaw', '.workbuddy')
    foreach ($hostDir in $skillHosts) {
        $skillsDir = Join-Path (Join-Path $env:USERPROFILE $hostDir) 'skills'
        $skillTarget = Join-Path $skillsDir 'zy-mail'
        New-Item -ItemType Directory -Path $skillsDir -Force | Out-Null
        New-Item -ItemType Junction -Path $skillTarget -Target $sharedSkill -Force | Out-Null
    }

    # Set up initialized DeepSeek Harness profile to verify automated dsh-mail mounting
    $dshHome = Join-Path $env:USERPROFILE '.dsh'
    $dshProfileDir = Join-Path (Join-Path $dshHome 'profiles') 'desktop'
    $dshModulesDir = Join-Path $dshProfileDir 'node_modules'
    New-Item -ItemType Directory -Path $dshModulesDir -Force | Out-Null
    $dshPackageJson = @'
{
  "name": "dsh-profile-desktop",
  "private": true,
  "dependencies": {
    "@deepseek-ai/dsh-bundle-core": "0.3.23"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-bundle-core"
      ]
    }
  }
}
'@
    Set-Content -LiteralPath (Join-Path $dshProfileDir 'package.json') -Value $dshPackageJson -Encoding UTF8
    $dshCustomSkill = Join-Path (Join-Path $dshHome 'skills') 'zy-mail'
    New-Item -ItemType Directory -Path $dshCustomSkill -Force | Out-Null
    $dshCustomEntry = Join-Path $dshCustomSkill 'SKILL.md'
    Set-Content -LiteralPath $dshCustomEntry -Value "name: zy-mail`n" -Encoding UTF8
    $dshCustomHash = (Get-FileHash -LiteralPath $dshCustomEntry -Algorithm SHA256).Hash

    # Disable background mail sync while still exercising a real WebUI service.
    $configText = "[webui]`nport = 12345`nbackground_sync = false`nopen_browser = false`n"
    Set-Content -LiteralPath (Join-Path $env:ZYMAIL_HOME 'config.toml') -Value $configText -Encoding ASCII

    $setupPath = Join-Path $extractRoot 'setup.ps1'
    $setupStderr = Join-Path $stderrRoot 'setup-first.log'
    $offlinePackage = Join-Path $extractRoot "packages\zymail-$expectedVersion-offline.tgz"
    $hasOfflinePackage = Test-Path -LiteralPath $offlinePackage -PathType Leaf
    $originalNpmOffline = $env:npm_config_offline
    $originalNpmCache = $env:npm_config_cache
    try {
        if ($hasOfflinePackage) {
            # Exercise the standard setup path with an empty offline npm cache.
            # Chromium still uses the installer browser acquisition path.
            $env:npm_config_offline = 'true'
            $env:npm_config_cache = Join-Path $stateRoot 'empty-npm-cache'
        }
        $firstSetup = Invoke-JsonCommand -FilePath 'powershell.exe' -Arguments @(
            '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $setupPath,
            '-Agent', '-Json', '-NoOpen'
        ) -StderrPath $setupStderr -AllowedExitCodes @(0, 10)
    } finally {
        $env:npm_config_offline = $originalNpmOffline
        $env:npm_config_cache = $originalNpmCache
    }
    Assert-Condition ($firstSetup.Json.schema_version -eq 1) 'First setup returned an unexpected JSON schema'
    Assert-Condition ($firstSetup.Json.status -in @('ready', 'needs_user_action')) 'First setup returned an unexpected status'
    Assert-Condition ($firstSetup.Json.browser.code -eq 'BROWSER_READY' -and $firstSetup.Json.browser.status -in @('ready', 'installed')) 'Installed Chromium did not pass the real launch probe'
    Assert-Condition ($firstSetup.Json.policy.policy_ready -eq $true) 'Embedded recipient policy was not installed'
    Assert-Condition ($firstSetup.Json.policy.profile_ready -eq $true) 'Embedded product profile was not installed'
    Assert-Condition ($firstSetup.Json.policy.policy_version -eq $expectedPolicyVersion) 'Unexpected installed policy version'

    $payload = $firstSetup.Json.installation.payload
    if ($hasOfflinePackage) {
        Assert-Condition ($payload.source -eq 'local_bundle' -and $payload.fallback -eq $true) 'First install did not prove fallback to the bundled payload'
        Assert-Condition ($payload.sha256 -eq (Get-FileHash -LiteralPath $offlinePackage -Algorithm SHA256).Hash.ToLowerInvariant()) 'Installed fallback payload did not match the bundle'
    }
    foreach ($hostDir in $skillHosts) {
        $skillTarget = Join-Path (Join-Path (Join-Path $env:USERPROFILE $hostDir) 'skills') 'zy-mail'
        $skillItem = Get-Item -LiteralPath $skillTarget -Force -ErrorAction Stop
        Assert-Condition (($skillItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -eq 0) "$hostDir Skill remained a junction"
        Assert-Condition (Test-Path -LiteralPath (Join-Path $skillTarget 'SKILL.md') -PathType Leaf) "$hostDir Skill copy is missing"
        Assert-Condition (Test-Path -LiteralPath (Join-Path $skillTarget 'references\automation-handoff.md') -PathType Leaf) "$hostDir Skill is missing the automation handoff reference"
    }
    Assert-Condition ((Get-Content -LiteralPath (Join-Path $sharedSkill 'SKILL.md') -Raw).Trim() -eq 'legacy-shared-skill') 'Legacy Skill target was modified'

    Assert-Condition ($firstSetup.Json.skill.dsh_plugin.status -eq 'installed') 'DSH plugin was not installed'
    Assert-Condition ($firstSetup.Json.skill.dsh_plugin.profiles -contains 'desktop') 'DSH desktop profile was not detected'
    $dshPluginLink = Join-Path $dshModulesDir 'dsh-mail'
    Assert-Condition (Test-Path -LiteralPath $dshPluginLink) 'dsh-mail module junction was not created in DSH profile'
    $installedDshPkg = Get-Content -LiteralPath (Join-Path $dshProfileDir 'package.json') -Raw | ConvertFrom-Json
    Assert-Condition ($null -ne $installedDshPkg.dependencies.'dsh-mail') 'dsh-mail was not added to DSH package.json dependencies'
    Assert-Condition ($installedDshPkg.dependencies.'dsh-mail' -like 'link:*') 'dsh-mail dependency does not use link: protocol'
    Assert-Condition ($installedDshPkg.dsh.profile.bundles -contains 'dsh-mail') 'dsh-mail was not added to DSH profile bundles'
    $dshPatch = Get-Content -LiteralPath (Join-Path $dshProfileDir 'cordis.patch.yml') -Raw
    Assert-Condition ($dshPatch -match 'id:\s*dsh-mail') 'dsh-mail is not registered in cordis.patch.yml'
    Assert-Condition ($dshPatch -match 'disabled:\s*false') 'dsh-mail is not enabled in cordis.patch.yml'
    Assert-Condition (Test-Path -LiteralPath $dshCustomEntry -PathType Leaf) 'Installer removed a user-owned DSH Skill'
    Assert-Condition ((Get-FileHash -LiteralPath $dshCustomEntry -Algorithm SHA256).Hash -eq $dshCustomHash) 'Installer changed a user-owned DSH Skill'

    $wrapperPath = Join-Path $env:APPDATA 'npm\zy-mail.cmd'
    Assert-Condition (Test-Path -LiteralPath $wrapperPath -PathType Leaf) 'Windows CLI shim was not installed'
    $persistedUserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $wrapperDirectory = Split-Path -Parent $wrapperPath
    Assert-Condition (($persistedUserPath -split ';') -contains $wrapperDirectory) 'Windows installer did not persist the CLI directory in the user PATH'
    $versionOutput = (& $wrapperPath '--version' | Out-String).Trim()
    Assert-Condition ($LASTEXITCODE -eq 0) 'Windows CLI shim failed to execute'
    Assert-Condition ($versionOutput -match [regex]::Escape($expectedVersion)) "CLI version mismatch: $versionOutput"
    $policyStatus = Invoke-JsonCommand -FilePath $wrapperPath -Arguments @('policy', 'status', '--agent-json') -StderrPath (Join-Path $stderrRoot 'policy-status.log') -AllowedExitCodes @(0)
    Assert-Condition ($policyStatus.Json.data.policy_version -eq $expectedPolicyVersion) 'Policy status did not report the installed version'
    Assert-Condition ($policyStatus.Json.data.profile.status -eq 'ready') 'Policy status did not report the installed product profile'

    # A second run exercises existing-file replacement, lock release, and reuse.
    $secondSetup = Invoke-JsonCommand -FilePath 'powershell.exe' -Arguments @(
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $setupPath,
        '-Agent', '-Json', '-NoOpen'
    ) -StderrPath (Join-Path $stderrRoot 'setup-second.log') -AllowedExitCodes @(0, 10)
    Assert-Condition ($secondSetup.Json.schema_version -eq 1) 'Second setup returned an unexpected JSON schema'
    $versionOutput = (& $wrapperPath '--version' | Out-String).Trim()
    Assert-Condition ($LASTEXITCODE -eq 0) 'Windows CLI shim failed after repeated setup'
    Assert-Condition ($versionOutput -match [regex]::Escape($expectedVersion)) 'CLI shim was lost after repeated setup'
    Assert-Condition ($secondSetup.Json.skill.dsh_plugin.status -eq 'installed') 'DSH plugin was not preserved after repeated setup'
    Assert-Condition (Test-Path -LiteralPath $dshPluginLink) 'dsh-mail module junction was lost after repeated setup'
    Assert-Condition ((Get-FileHash -LiteralPath $dshCustomEntry -Algorithm SHA256).Hash -eq $dshCustomHash) 'Repeated setup changed a user-owned DSH Skill'

    $nodePath = $node.Source
    $runtimeSmokeScript = Join-Path $extractRoot 'scripts\windows-runtime-smoke.js'
    $runtimeSmoke = Invoke-JsonCommand -FilePath $nodePath -Arguments @($runtimeSmokeScript) -StderrPath (Join-Path $stderrRoot 'windows-runtime-smoke.log') -AllowedExitCodes @(0)
    Assert-Condition ($runtimeSmoke.Json.ok -eq $true) 'Windows runtime smoke failed'
    Assert-Condition ($runtimeSmoke.Json.credential_manager -eq 'roundtrip-removed') 'Credential Manager roundtrip was not verified'

    $serviceScript = Join-Path $extractRoot 'scripts\install-service.js'
    $serviceResult = Invoke-JsonCommand -FilePath $nodePath -Arguments @($serviceScript, '--json') -StderrPath (Join-Path $stderrRoot 'service-install.log') -AllowedExitCodes @(0)
    Assert-Condition ($serviceResult.Json.ok -eq $true) 'Task Scheduler service did not become healthy'
    Assert-Condition ($serviceResult.Json.registered -eq $true) 'Task Scheduler service was not registered'
    Assert-Condition ($serviceResult.Json.enabled -eq $true) 'Task Scheduler service was not enabled'
    Assert-Condition ($serviceResult.Json.active -eq $true) 'Task Scheduler service was not active'
    Assert-Condition ($serviceResult.Json.healthy -eq $true) 'WebUI health check did not pass'

    $taskName = Get-ZyMailTaskName
    $scheduledTask = Get-ScheduledTask -TaskName $taskName -ErrorAction Stop
    $scheduledAction = @($scheduledTask.Actions)[0]
    $expectedRunnerPath = Join-Path $env:LOCALAPPDATA 'ZyMail\app\webui-runner.ps1'
    Assert-Condition (Test-Path -LiteralPath $expectedRunnerPath -PathType Leaf) 'Windows service runner file is missing'
    Assert-Condition ($null -ne $scheduledAction) 'Task Scheduler action is missing'
    Assert-Condition ($scheduledAction.Arguments -match '(?i)(?:^|\s)-File(?:\s|$)') 'Scheduled task action does not use -File'
    Assert-Condition ($scheduledAction.Arguments.IndexOf($expectedRunnerPath, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) 'Scheduled task action does not target the installed runner file'
    $currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    Assert-Condition ((Resolve-AccountSid $scheduledTask.Principal.UserId) -eq $currentSid) 'Task Scheduler principal is not scoped to the current user'
    Assert-Condition ($scheduledTask.Principal.RunLevel -eq 'Limited') 'Task Scheduler service unexpectedly requests elevated privileges'
    $logonTrigger = @($scheduledTask.Triggers) | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' } | Select-Object -First 1
    Assert-Condition ($null -ne $logonTrigger) 'Task Scheduler logon trigger is missing'
    Assert-Condition ((Resolve-AccountSid $logonTrigger.UserId) -eq $currentSid) 'Task Scheduler logon trigger is not scoped to the current user'

    $removeResult = Invoke-JsonCommand -FilePath $nodePath -Arguments @($serviceScript, '--remove', '--json') -StderrPath (Join-Path $stderrRoot 'service-remove.log') -AllowedExitCodes @(0)
    Assert-Condition ($removeResult.Json.ok -eq $true) 'Task Scheduler service removal failed'
    $remainingTask = Get-ScheduledTask -TaskName (Get-ZyMailTaskName) -ErrorAction SilentlyContinue
    Assert-Condition (-not $remainingTask) 'Task Scheduler task remained after verified removal'
    $remainingListener = $null
    for ($attempt = 0; $attempt -lt 50; $attempt++) {
        $remainingListener = Get-NetTCPConnection -LocalPort 12345 -State Listen -ErrorAction SilentlyContinue
        if (-not $remainingListener) { break }
        Start-Sleep -Milliseconds 100
    }
    Assert-Condition (-not $remainingListener) 'WebUI remained listening after service removal'

    if ($ReceiptPath) {
        # setup.ps1 already runs the installed bundle's node:sqlite preflight.
        $receipt = [ordered]@{
            ok = $true
            version = $expectedVersion
            sqlite_runtime = 'ready'
            chromium_launch = 'ready'
            skill = 'ready'
            payload_source = $payload.source
            payload_fallback = ($payload.fallback -eq $true)
            task_scheduler = 'healthy-removed'
            credential_manager = $runtimeSmoke.Json.credential_manager
        }
        [System.IO.File]::WriteAllText($ReceiptPath, ($receipt | ConvertTo-Json -Compress))
    }
    Write-Host "Windows release smoke passed: Chromium, paths, Skill junction migration, DSH plugin integration, literal .cmd args, Doctor, Credential Manager, Task Scheduler, health, and removal."
} catch {
    Write-Host "--- Windows release smoke diagnostics ---"
    Write-Host "FATAL ERROR: $($_.Exception.Message)"
    Write-Host "STACK TRACE: $($_.ScriptStackTrace)"
    try {
        $diagnosticTaskName = Get-ZyMailTaskName
        $diagnosticTask = Get-ScheduledTask -TaskName $diagnosticTaskName -ErrorAction SilentlyContinue
        if ($diagnosticTask) {
            $diagnosticInfo = Get-ScheduledTaskInfo -TaskName $diagnosticTaskName -ErrorAction SilentlyContinue
            Write-Host "Task state: $($diagnosticTask.State); last result: $($diagnosticInfo.LastTaskResult); last run: $($diagnosticInfo.LastRunTime)"
            $diagnosticAction = @($diagnosticTask.Actions)[0]
            if ($diagnosticAction) {
                Write-Host "Task execute: $($diagnosticAction.Execute)"
                Write-Host "Task arguments: $($diagnosticAction.Arguments)"
            }
        } else {
            Write-Host 'Scheduled task was not present.'
        }
    } catch {
        Write-Host "Scheduled task diagnostics failed: $($_.Exception.Message)"
    }
    $runnerDiagnosticPath = if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'ZyMail\app\webui-runner.ps1' } else { $null }
    if ($runnerDiagnosticPath -and (Test-Path -LiteralPath $runnerDiagnosticPath -PathType Leaf)) {
        Write-Host "--- Service runner: $runnerDiagnosticPath ---"
        Get-Content -LiteralPath $runnerDiagnosticPath -ErrorAction Continue | ForEach-Object { Write-Host $_ }
    } else {
        Write-Host 'Service runner was not created.'
    }
    $webuiLog = if ($env:ZYMAIL_HOME) { Join-Path $env:ZYMAIL_HOME 'data\webui.log' } else { $null }
    if ($webuiLog -and (Test-Path -LiteralPath $webuiLog -PathType Leaf)) {
        Write-Host "--- WebUI log tail: $webuiLog ---"
        Get-Content -LiteralPath $webuiLog -Tail 200 -ErrorAction Continue | ForEach-Object { Write-Host $_ }
    } else {
        Write-Host 'WebUI log was not created.'
    }
    throw
} finally {
    $ErrorActionPreference = 'Continue'
    [Environment]::SetEnvironmentVariable('Path', $originalUserPath, 'User')
    try {
        $cleanupTaskName = Get-ZyMailTaskName
        Stop-ScheduledTask -TaskName $cleanupTaskName -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $cleanupTaskName -Confirm:$false -ErrorAction SilentlyContinue
    } catch {}
    if (Test-Path -LiteralPath $smokeRoot) {
        Remove-Item -LiteralPath $smokeRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}
