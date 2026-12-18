<#
.SYNOPSIS
    Project-root convenience wrapper — delegates to scripts/setup.ps1.
.EXAMPLE
    .\setup.ps1                  # same as .\scripts\setup.ps1
    .\setup.ps1 -Agent -Json -NoOpen
.EXAMPLE
    .\setup.ps1 -Agent -Json -NoOpen -Package C:\Zy-Mail\packages\app.tgz -ManagedContext C:\Zy-Mail\context.json
#>

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

# BEGIN ONLINE LAUNCHER
function Invoke-ZyMailOnline {
    $message = '请使用管理员下发的独立 Zy-Mail 在线安装脚本。'
    if ($args -contains '-Json') {
        [Console]::WriteLine('{"schema_version":1,"status":"failed","code":"UPDATE_LAUNCHER_NOT_BUILT","message":"' + $message + '","data":{},"exit_code":1}')
    } else {
        [Console]::Error.WriteLine($message)
    }
    exit 1
}
# END ONLINE LAUNCHER

if ($args -contains '-Online') {
    Invoke-ZyMailOnline @args
}

# NU1605 workaround: suppress noisy SDK version notices on some Windows installs
$env:NUGET_CLI_FRAMEWORK = $null

& "$PSScriptRoot\scripts\setup.ps1" @args
exit $LASTEXITCODE
