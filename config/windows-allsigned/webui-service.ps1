# Administrator-signed Zy-Mail service registration template.
$ErrorActionPreference = 'Stop'
$localData = [Environment]::GetFolderPath('LocalApplicationData')
$expectedRoot = [IO.Path]::Combine($localData, 'ZyMail', 'app')
if (-not $localData -or $PSScriptRoot -ine $expectedRoot) { throw 'Invalid Zy-Mail application directory' }

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$taskName = 'ZyMail-WebUI-' + $identity.User.Value
$runner = [IO.Path]::Combine($expectedRoot, 'webui-runner.ps1')
if (-not [IO.File]::Exists($runner) -or (Get-AuthenticodeSignature -LiteralPath $runner).Status -ne 'Valid') {
    throw 'The approved Zy-Mail service runner is unavailable'
}
$existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existing) {
    $registered = @($existing.Actions)
    if ($registered.Count -ne 1 -or $registered[0].Arguments.IndexOf($runner, [StringComparison]::OrdinalIgnoreCase) -lt 0 -or
        $existing.State -in @('Running', 'Queued')) { throw 'The existing Zy-Mail task has not been safely stopped' }
}
$systemDirectory = [Environment]::GetFolderPath('System')
$powerShell = [IO.Path]::Combine($systemDirectory, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
$arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy AllSigned -File "' + $runner + '"'
$action = New-ScheduledTaskAction -Execute $powerShell -Argument $arguments
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
$principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 0) -MultipleInstances IgnoreNew -RestartCount 10 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'Zy-Mail WebUI background service' -Force | Out-Null
Start-ScheduledTask -TaskName $taskName
