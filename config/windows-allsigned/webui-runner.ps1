# Administrator-signed Zy-Mail service runner template.
$ErrorActionPreference = 'Stop'

function Assert-LocalPath([string]$Path) {
    if ($Path -notmatch '^[A-Za-z]:\\[^"<>|?*:\x00-\x1f\x7f]+$' -or [IO.Path]::GetFullPath($Path) -cne $Path -or
        ([IO.DriveInfo]::new([IO.Path]::GetPathRoot($Path))).DriveType -ne [IO.DriveType]::Fixed -or
        ($Path.Split('\') | Where-Object { $_ -match '[ .]$' })) { throw 'Invalid Zy-Mail service path' }
}

$localData = [Environment]::GetFolderPath('LocalApplicationData')
$expectedRoot = [IO.Path]::Combine($localData, 'ZyMail', 'app')
if (-not $localData -or $PSScriptRoot -ine $expectedRoot) { throw 'Invalid Zy-Mail application directory' }
$statePath = [IO.Path]::Combine($expectedRoot, 'webui-service.json')
$attributes = [IO.File]::GetAttributes($statePath)
if ($attributes -band ([IO.FileAttributes]::Directory -bor [IO.FileAttributes]::ReparsePoint)) {
    throw 'Invalid Zy-Mail service configuration location'
}
$stream = [IO.File]::Open($statePath, 'Open', 'Read', 'Read')
try {
    if ($stream.Length -lt 1 -or $stream.Length -gt 16384) { throw 'Invalid Zy-Mail service configuration length' }
    $utf8 = [Text.UTF8Encoding]::new($false, $true)
    $reader = [IO.StreamReader]::new($stream, $utf8, $false)
    $state = ConvertFrom-Json ($reader.ReadToEnd())
} finally { $stream.Dispose() }

if ($state -isnot [PSCustomObject] -or $state.schema_version -ne 1 -or $state.local_app_data -ine $localData) {
    throw 'Invalid Zy-Mail service configuration'
}
$fields = @($state.PSObject.Properties.Name)
$allowed = @('schema_version', 'home', 'local_app_data', 'app_data', 'zymail_home', 'node_path', 'playwright_browsers_path')
if ($fields.Count -ne $allowed.Count -or ($fields | Where-Object { $allowed -cnotcontains $_ })) {
    throw 'Unexpected Zy-Mail service configuration fields'
}
foreach ($field in @('home', 'local_app_data', 'app_data', 'zymail_home', 'node_path', 'playwright_browsers_path')) {
    $value = $state.$field
    if ($field -ceq 'playwright_browsers_path' -and $null -eq $value) { continue }
    if ($value -isnot [string]) { throw 'Invalid Zy-Mail service configuration value' }
    Assert-LocalPath $value
}
$node = $state.node_path
if ([IO.Path]::GetFileName($node) -ine 'node.exe' -or -not [IO.File]::Exists($node) -or
    ([IO.File]::GetAttributes($node) -band [IO.FileAttributes]::ReparsePoint) -or
    (Get-AuthenticodeSignature -LiteralPath $node).Status -ne 'Valid') { throw 'An approved signed Node.js executable is required' }
$entry = [IO.Path]::Combine($expectedRoot, 'current\node_modules\zymail\bin\zy-mail.js')
if (-not [IO.File]::Exists($entry)) { throw 'Zy-Mail service entry is missing' }
$log = [IO.Path]::Combine($state.zymail_home, 'data', 'webui.log')
$env:HOME = $state.home
$env:USERPROFILE = $state.home
$env:LOCALAPPDATA = $state.local_app_data
$env:APPDATA = $state.app_data
$env:ZYMAIL_HOME = $state.zymail_home
$env:TZ = 'Asia/Shanghai'
$env:PLAYWRIGHT_BROWSERS_PATH = $state.playwright_browsers_path
Remove-Item Env:NODE_OPTIONS, Env:NODE_PATH -ErrorAction SilentlyContinue

try {
    $ErrorActionPreference = 'Continue'
    & $node $entry webui --no-open *> $log
    $exitCode = if ($null -eq $LASTEXITCODE) { 1 } else { $LASTEXITCODE }
    if ($exitCode -ne 0) { Add-Content -LiteralPath $log -Value ("Zy-Mail WebUI exited with code {0}." -f $exitCode) }
    exit $exitCode
} catch {
    Add-Content -LiteralPath $log -Value ($_ | Out-String)
    exit 1
}
