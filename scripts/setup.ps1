<# Zy-Mail Windows user installer. Mechanical state is shared with install.sh. #>
[CmdletBinding()]
param(
    [switch]$Agent,
    [switch]$Json,
    [switch]$NoOpen,
    [string]$Package,
    [string]$ManagedContext,
    [string]$PolicyPackage,
    [string]$Chromium,
    [string]$ChromiumPackage,
    [switch]$ReplacePolicy,
    [switch]$InstallWebui,
    [switch]$UninstallWebui
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

function Stop-Install {
    param([string]$Phase, [string]$Code, [string]$Message, [int]$ExitCode, [string]$HumanMessage = '')
    if ($Agent -or $Json) {
        # The English Message is the machine contract; keep it unchanged.
        [pscustomobject]@{
            schema_version = 1
            status = 'failed'
            phase = $Phase
            error = [pscustomobject]@{ code = $Code; message = $Message }
            next_actions = @()
            retryable = $true
            exit_code = $ExitCode
        } | ConvertTo-Json -Compress | Write-Output
    } else {
        # A person gets the state and one thing to do next, not a bare English
        # sentence followed by a URL they have to interpret.
        $shown = $Message
        if ($HumanMessage) { $shown = $HumanMessage }
        [Console]::Error.WriteLine($shown)
    }
    exit $ExitCode
}

function Refresh-ProcessPath {
    $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $env:Path = @($env:Path, $userPath, $machinePath) -join ';'
    $extraDirs = @(
        # The verified online launcher creates a minimal child environment.
        if ($env:ProgramFiles) { Join-Path $env:ProgramFiles 'nodejs' }
        if (${env:ProgramFiles(x86)}) { Join-Path ${env:ProgramFiles(x86)} 'nodejs' }
        if ($env:LOCALAPPDATA) {
            Join-Path $env:LOCALAPPDATA 'Programs\nodejs'
            Join-Path $env:LOCALAPPDATA 'Volta\bin'
        }
        if ($env:APPDATA) { Join-Path $env:APPDATA 'nvm' }
    ) | Where-Object { Test-Path -LiteralPath $_ }
    if ($extraDirs.Count -gt 0) {
        $env:Path = @($env:Path, ($extraDirs -join ';')) -join ';'
    }
}

function Test-UncPath {
    param([string]$Path)
    if ([string]::IsNullOrWhiteSpace($Path)) { return $false }
    $separator = [string][char]92
    $value = [Environment]::ExpandEnvironmentVariables($Path).Replace([char]47, [char]92)
    $uncPrefix = $separator + $separator
    if ($value.StartsWith($uncPrefix)) {
        $extendedPrefix = $uncPrefix + [char]63 + $separator
        if (-not $value.StartsWith($extendedPrefix)) { return $true }
        $extendedUncPrefix = $extendedPrefix + 'UNC' + $separator
        if ($value.StartsWith($extendedUncPrefix)) { return $true }
    }
    try {
        $resolved = Resolve-Path -LiteralPath $Path -ErrorAction Stop
        if ($resolved.Drive) {
            $drive = Get-PSDrive -Name $resolved.Drive.Name -ErrorAction SilentlyContinue
            if ($drive -and $drive.DisplayRoot -and ([string]$drive.DisplayRoot).StartsWith($uncPrefix)) { return $true }
        }
    } catch {
        # An unresolved path is checked again by the shared Node installer.
    }
    return $false
}

$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$managedMode = $PSBoundParameters.ContainsKey('ManagedContext')
if ($managedMode -and (-not $ManagedContext -or -not $Package -or $InstallWebui -or $UninstallWebui)) {
    Stop-Install -Phase 'preflight' -Code 'UPDATE_CONTEXT_INVALID' -Message 'Managed installation requires an absolute context and package path.' -ExitCode 20
}
foreach ($candidatePath in @($projectRoot, $Package, $PolicyPackage, $ChromiumPackage, $ManagedContext)) {
    if (Test-UncPath $candidatePath) {
        Stop-Install -Phase 'preflight' -Code 'WINDOWS_UNC_PATH_UNSUPPORTED' -Message '检测到 UNC、网络驱动器或 Parallels 共享路径。请将整个 Zy-Mail 发行包复制到本机磁盘（例如 C:\Zy-Mail），再重新运行 .\setup.ps1。' -ExitCode 20
    }
}

if ($managedMode) {
    $node = Get-Command 'node.exe' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $npm = $null
} else {
    Refresh-ProcessPath
    $node = Get-Command 'node' -ErrorAction SilentlyContinue
    $npm = Get-Command 'npm' -ErrorAction SilentlyContinue
}
$packageMetadata = $null
$hasOfflinePayload = $false
$packageManifestPath = Join-Path $projectRoot 'package.json'
if (Test-Path -LiteralPath $packageManifestPath) {
    $packageMetadata = Get-Content -LiteralPath $packageManifestPath -Raw | ConvertFrom-Json
    $offlineFileName = "$($packageMetadata.name)-$($packageMetadata.version)-offline.tgz"
    $offlineHit = @(
        (Join-Path $projectRoot "packages\$offlineFileName"),
        (Join-Path $projectRoot "dist\$offlineFileName"),
        (Join-Path $projectRoot "dist\offline\$offlineFileName")
    ) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    $hasOfflinePayload = [bool]$offlineHit
}
if (-not $node -or (-not $npm -and -not $Package -and -not $hasOfflinePayload)) {
    Stop-Install -Phase 'preflight' -Code 'NODE_OR_NPM_MISSING' -Message '未找到 Node.js 或 npm（已刷新当前用户和系统 PATH）。如果刚通过 winget 安装 Node.js，请关闭当前 PowerShell，重新打开后再次运行 .\setup.ps1；Node.js >=22.16.0，推荐最新 Node.js 24 LTS：https://nodejs.org' -HumanMessage '没找到 Node.js 或 npm，暂时装不了 Zy-Mail。

下一步：打开 https://nodejs.org 下载并安装 Node.js 24 LTS，然后重新打开 PowerShell 并运行 .\setup.ps1。' -ExitCode 20
}

if ($InstallWebui -or $UninstallWebui) {
    $serviceScript = Join-Path $PSScriptRoot 'install-service.js'
    $serviceArgs = @($serviceScript)
    if ($UninstallWebui) { $serviceArgs += '--remove' }
    if ($Json -or $Agent) { $serviceArgs += '--json' }
    if ($NoOpen -or $Agent) { $serviceArgs += '--no-open' }
    & $node.Source @serviceArgs
    exit $LASTEXITCODE
}

$checkOutput = & $node.Source (Join-Path $PSScriptRoot 'check-node.js') '--check' 2>&1 | Out-String
$checkCode = $LASTEXITCODE
# A JSON consumer reads stderr as the failure signal, so a passing verdict does
# not belong there; the explanation still has to survive a failed one.
if ($checkCode -ne 0) { [Console]::Error.Write($checkOutput) }
elseif (-not ($Json -or $Agent)) { Write-Host $checkOutput -NoNewline }
if ($checkCode -ne 0) {
    Stop-Install -Phase 'preflight' -Code 'NODE_VERSION_UNSUPPORTED' -Message 'Node.js must be upgraded before installing Zy-Mail.' -HumanMessage '当前 Node.js 版本太旧，暂时装不了 Zy-Mail。

下一步：升级到 Node.js 24 LTS 后重新打开 PowerShell 并运行 .\setup.ps1。已完成的配置可复用。' -ExitCode 20
}

if (-not $Package) {
    if (-not $packageMetadata) {
        $packageMetadata = Get-Content -LiteralPath (Join-Path $projectRoot 'package.json') -Raw | ConvertFrom-Json
    }
    # Online npm tarball is preferred first; when npm or network is unavailable,
    # scripts/install.js automatically falls back to the sibling offline payload.
    $expectedPackageNames = @(
        "$($packageMetadata.name)-$($packageMetadata.version).tgz",
        "$($packageMetadata.name)-$($packageMetadata.version)-offline.tgz"
    )
    $candidate = $null
    foreach ($expectedPackageName in $expectedPackageNames) {
        $candidate = Get-ChildItem -Path @(
            (Join-Path $projectRoot "packages\$($packageMetadata.name)-*.tgz"),
            (Join-Path $projectRoot "dist\$($packageMetadata.name)-*.tgz"),
            (Join-Path $projectRoot "dist\offline\$($packageMetadata.name)-*.tgz")
        ) -File -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -eq $expectedPackageName } |
            Sort-Object LastWriteTime -Descending |
            Select-Object -First 1
        if ($candidate) { break }
    }
    if (-not $candidate) {
        Stop-Install -Phase 'install' -Code 'PACKAGE_INTEGRITY_FAILED' -Message "Bundled Zy-Mail package $($expectedPackageNames[0]) is missing; download a matching Windows user release bundle." -HumanMessage '安装包里缺少 Zy-Mail 程序文件，很可能是解压不完整或只复制了单个文件。

下一步：重新下载完整安装包，解压到本机文件夹后运行 .\setup.ps1。' -ExitCode 21
    }
    $Package = $candidate.FullName
}

if (Test-UncPath $Package) {
    Stop-Install -Phase 'preflight' -Code 'WINDOWS_UNC_PATH_UNSUPPORTED' -Message '发行包位于 UNC、网络驱动器或 Parallels 共享路径。请将整个发行包复制到本机磁盘（例如 C:\Zy-Mail），再重新运行 .\setup.ps1。' -ExitCode 20
}

$installScript = Join-Path $PSScriptRoot 'install.js'
$installArgs = @($installScript, '--package', $Package)
if ($managedMode) { $installArgs += @('--managed-context', $ManagedContext) }
if ($PolicyPackage) { $installArgs += @('--policy-package', $PolicyPackage) }
if ($Chromium) { $installArgs += @('--chromium', $Chromium) }
if ($ChromiumPackage) { $installArgs += @('--chromium-package', $ChromiumPackage) }
if ($ReplacePolicy) { $installArgs += '--replace-policy' }
if ($Agent) { $installArgs += '--agent' }
if ($Json -or $Agent) { $installArgs += '--json' }
if ($NoOpen -or $Agent) { $installArgs += '--no-open' }
if ($managedMode) {
    # Older launchers omit this setting. Use the device trust store when
    # checking an existing mailbox through the signed managed installer.
    $env:NODE_USE_SYSTEM_CA = '1'
}
& $node.Source @installArgs
exit $LASTEXITCODE
