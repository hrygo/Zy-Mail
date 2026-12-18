# Included in Zy-Mail-install.ps1 by build-online-bootstrap.js.
function Invoke-ZyMailOnline {
    $ErrorActionPreference = 'Stop'
    $json = $args -contains '-Json'
    if ($json) { $ProgressPreference = 'SilentlyContinue' }
    $ttyErr = $false
    $useColor = $false
    if (-not $json) {
        try {
            $ttyErr = -not [Console]::IsErrorRedirected
            if ($ttyErr -and -not $env:NO_COLOR -and $env:TERM -ne 'dumb') { $useColor = $true }
        } catch { }
    }

    function Stop-OnlineInstall([string]$Code, [string]$Message, [int]$ExitCode = 1) {
        if ($json) {
            # ConvertTo-Json owns quoting and control-character escaping, so a
            # message can never produce a second line or invalid JSON.
            $payload = [ordered]@{
                schema_version = 1
                status = if ($ExitCode -eq 10) { 'needs_user_action' } else { 'failed' }
                code = ($Code -replace '["\\\r\n\t]', '')
                message = ($Message -replace '[\r\n\t]+', ' ')
                data = @{}
                exit_code = $ExitCode
            }
            [Console]::WriteLine(($payload | ConvertTo-Json -Compress))
        } elseif ($useColor) {
            [Console]::Error.WriteLine([char]27 + '[31m  ✖ ' + $Message + [char]27 + '[39m')
        } else {
            [Console]::Error.WriteLine('  ✖ ' + $Message)
        }
        exit $ExitCode
    }

    function Write-OnlineStatus([string]$Message) {
        if (-not $json) { [Console]::Error.WriteLine($Message) }
    }

    function Write-OnlineBanner {
        if ($json) { return }
        if ($useColor) {
            $esc = [char]27
            [Console]::Error.WriteLine("")
            [Console]::Error.WriteLine("$esc[36m✦$esc[39m $esc[1mZy-Mail 在线安装与更新$esc[22m")
            [Console]::Error.WriteLine("  $esc[2m自动准备运行环境 · 下载并校验安装包 · 启动本地邮件工作台（中途中断可重跑续装）$esc[22m")
            [Console]::Error.WriteLine("")
        } else {
            Write-OnlineStatus '✦ Zy-Mail 在线安装与更新 — 自动准备运行环境 · 下载并校验安装包 · 启动本地邮件工作台（中途中断可重跑续装）'
        }
    }

    function Format-OnlineStep([string]$Kind, [string]$Text) {
        $esc = [char]27
        if ($Kind -eq 'done') {
            if ($useColor) { return "  $esc[32m✔$esc[39m $Text" }
            return "  ✔ $Text"
        }
        if ($useColor) { return "  $esc[36m·$esc[39m $Text" }
        return "  · $Text"
    }

    $online = 0
    $jsonCount = 0
    $help = 0
    foreach ($argument in $args) {
        switch -Exact ($argument) {
            '-Online' { $online++ }
            '-Json' { $jsonCount++ }
            '-Help' { $help++ }
            '--help' { $help++ }
            '-h' { $help++ }
            default { Stop-OnlineInstall 'INPUT_INVALID' '不支持该参数。直接运行 .\Zy-Mail-install.ps1 即可安装，或使用 -Help 查看说明、-Json 输出 JSON。' }
        }
    }
    if ($online -ne 1 -or ($jsonCount + $help) -gt 1) {
        Stop-OnlineInstall 'INPUT_INVALID' '安装参数重复或不能同时使用（-Json 与 -Help 请择一使用）。'
    }
    if ($help -eq 1) {
        [Console]::WriteLine('Usage: powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Zy-Mail-install.ps1 [-Json | -Help]')
        [Console]::WriteLine('')
        [Console]::WriteLine('Zy-Mail 一键在线安装与更新脚本 (Windows PowerShell)')
        [Console]::WriteLine('自动检查或准备本机运行环境，下载并校验签名安装包，引导完成邮箱配置并启动本地工作台。')
        [Console]::WriteLine('')
        [Console]::WriteLine('常用方式：')
        [Console]::WriteLine('  powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Zy-Mail-install.ps1         交互式安装或升级（推荐，中途中断可重跑续装）')
        [Console]::WriteLine('  powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Zy-Mail-install.ps1 -Json   以单行 JSON 输出安装结果（供自动化或排障使用）')
        [Console]::WriteLine('  powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Zy-Mail-install.ps1 -Help   显示本帮助说明')
        exit 0
    }

    $arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
    # @NODE_PINS@

    function Get-OnlineFileDigest([string]$Path) {
        $stream = [IO.File]::OpenRead($Path)
        $sha256 = [Security.Cryptography.SHA256]::Create()
        try { return [BitConverter]::ToString($sha256.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
        finally { $sha256.Dispose(); $stream.Dispose() }
    }

    function Test-OnlinePathItem([string]$Item, [bool]$Directory) {
        $attributes = [IO.File]::GetAttributes($Item)
        if ($attributes -band [IO.FileAttributes]::ReparsePoint) { return $false }
        return [bool]($attributes -band [IO.FileAttributes]::Directory) -eq $Directory
    }

    function Assert-OnlineLocalDirectory([string]$Directory) {
        if ($Directory -notmatch '^[a-zA-Z]:\\[^"<>|?*:\x00-\x1f]+$' -or
            [IO.Path]::GetFullPath($Directory) -ne $Directory -or
            ([IO.DriveInfo]::new([IO.Path]::GetPathRoot($Directory))).DriveType -ne [IO.DriveType]::Fixed) {
            throw 'Invalid local data directory'
        }
        $ancestor = [IO.Path]::GetPathRoot($Directory)
        if (-not (Test-OnlinePathItem $ancestor $true)) { throw 'Invalid directory attributes' }
        foreach ($part in $Directory.Substring($ancestor.Length).Split('\')) {
            if ($part -match '[ .]$') { throw 'Invalid local data directory' }
            $ancestor = [IO.Path]::Combine($ancestor, $part)
            if (-not (Test-OnlinePathItem $ancestor $true)) { throw 'Invalid directory attributes' }
        }
    }

    function Assert-OnlinePolicyTool([string]$Path) {
        if ($Path -notmatch '^[a-zA-Z]:\\[^"<>|?*:\x00-\x1f\x7f]+$' -or
            [IO.Path]::GetFullPath($Path) -cne $Path -or [IO.Path]::GetFileName($Path) -match '[ .]$') {
            throw 'Invalid policy tool path'
        }
        Assert-OnlineLocalDirectory ([IO.Path]::GetDirectoryName($Path))
        if (-not (Test-OnlinePathItem $Path $false)) { throw 'Invalid policy tool attributes' }
    }

    function Read-OnlinePolicyJson([byte[]]$Bytes) {
        $raw = [Text.UTF8Encoding]::new($false, $true).GetString($Bytes)
        if (-not $raw.TrimStart().StartsWith('{')) { throw 'Invalid JSON policy root' }
        $tokens = [regex]::Matches($raw, '"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"|[{}\[\],:]|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|true|false|null|[ \t\r\n]+')
        $scopes = [Collections.Generic.Stack[object]]::new()
        $end = 0
        $previous = ''
        foreach ($token in $tokens) {
            if ($token.Index -ne $end) { throw 'Invalid JSON token' }
            $end += $token.Length
            $value = $token.Value
            if ($value -match '^[ \t\r\n]+$') { continue }
            if ($value -ceq '{') { $scopes.Push([Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)) }
            elseif ($value -ceq '[') { $scopes.Push($null) }
            elseif ($value -ceq '}' -or $value -ceq ']') {
                if ($previous -ceq ',' -or -not $scopes.Count) { throw 'Invalid JSON terminator' }
                [void]$scopes.Pop()
            } elseif ($value -ceq ':' -and $scopes.Count -gt 0 -and $null -ne $scopes.Peek()) {
                # Windows PowerShell 5.1 preserves single-element JSON arrays.
                $property = (ConvertFrom-Json ('{"name":' + $previous + '}')).name
                if ($property -isnot [string] -or -not $scopes.Peek().Add($property)) { throw 'Invalid JSON property' }
            }
            $previous = $value
        }
        if ($end -ne $raw.Length -or $scopes.Count -ne 0) { throw 'Invalid JSON input' }
        return (ConvertFrom-Json $raw)
    }

    function Assert-OnlinePolicyKeys($Keys) {
        if ($Keys -isnot [PSCustomObject]) { throw 'Invalid public keys' }
        $entries = @($Keys.PSObject.Properties)
        if ($entries.Count -lt 1 -or $entries.Count -gt 16) { throw 'Invalid public key count' }
        foreach ($entry in $entries) {
            if ($entry.Name -cnotmatch '^[A-Za-z0-9._-]{1,64}$' -or $entry.Value -isnot [string] -or
                $entry.Value -cnotmatch '^-----BEGIN PUBLIC KEY-----\r?\nMCowBQYDK2VwAyEA[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----(?:\r?\n)?$') {
                throw 'Invalid public key'
            }
        }
    }

    function Read-OnlineManagedPolicy {
        # Run the same .NET Framework-native ACL reader used by the Node
        # entry, including when the outer script is hosted by PowerShell 7.
        $reader = [IO.Path]::Combine($powerShellDir, 'powershell.exe')
        try {
            if (-not (Test-OnlinePathItem $reader $false)) { throw 'Invalid system PowerShell' }
            $result = & $reader -NoLogo -NoProfile -NonInteractive -EncodedCommand $managedPolicyReader 2>$null
            if ($LASTEXITCODE -ne 0) { throw 'Policy read failed' }
        } catch {
            return @{ ErrorCode = 'UPDATE_CONFIG_UNTRUSTED' }
        }
        if ($result -ceq 'MISSING') {
            if ($managedPolicyRequired) {
                return @{ ErrorCode = 'UPDATE_DEVICE_POLICY_REQUIRED' }
            }
            return @{ Digest = 'missing'; Node = $null }
        }
        if ($result -cne 'INVALID' -and $result -cnotmatch '^OK:[A-Za-z0-9+/]+={0,2}$') {
            return @{ ErrorCode = 'UPDATE_CONFIG_UNTRUSTED' }
        }
        try {
            $bytes = [Convert]::FromBase64String($result.Substring(3))
            $policy = Read-OnlinePolicyJson $bytes
            if ($policy -isnot [PSCustomObject] -or $policy.enabled -isnot [bool]) { throw 'Invalid policy' }
            $fields = @($policy.PSObject.Properties.Name)
            foreach ($field in $fields) {
                if ($managedPolicyFields -cnotcontains $field) { throw 'Unsupported policy property' }
            }
            if ($policy.enabled -or $fields.Count -ne 1) {
                $hasNode = $fields -ccontains 'node_path'
                if ($hasNode -ne ($fields -ccontains 'npm_path') -or
                    ($hasNode -and ($policy.node_path -isnot [string] -or $policy.npm_path -isnot [string]))) {
                    throw 'Invalid policy fields'
                }
                Assert-OnlinePolicyKeys $policy.trusted_keys
                if (-not (($policy.channel -ceq 'development' -and @('dev','latest') -ccontains $policy.index_tag) -or
                          ($policy.channel -ceq 'production' -and @('pilot','stable') -ccontains $policy.index_tag))) {
                    throw 'Invalid release channel'
                }
                $transport = $policy.registry_transport
                if ($fields -cnotcontains 'registry_transport') { $transport = 'https-only' }
                if (@('https-only','managed-http-readonly') -cnotcontains $transport) { throw 'Invalid registry transport' }
                $scheme = if ($transport -ceq 'managed-http-readonly') { 'http' } else { 'https' }
                if ($policy.registry_url -isnot [string] -or $policy.registry_url -cnotmatch ('^' + $scheme + '://[^/@\s\\?#%]+(?:/[A-Za-z0-9@._~/-]*)?$')) {
                    throw 'Invalid registry URL'
                }
                $url = $null
                if (-not [Uri]::TryCreate($policy.registry_url, [System.UriKind]::Absolute, [ref]$url) -or
                    $policy.registry_url -match '://[^/]+/.*(?:/\.{1,2}(?:/|$)|//)' -or
                    $policy.registry_url -match '://[^/]+/\.{1,2}(?:/|$)') { throw 'Invalid registry path' }
                if ($scheme -ceq 'http') {
                    if ($policy.channel -cne 'production' -or $policy.profile_id -isnot [string] -or
                        $policy.profile_id -cnotmatch '^[A-Za-z0-9._-]{1,64}$' -or
                        $policy.min_app_version -isnot [string] -or $policy.min_app_version -cnotmatch '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$' -or
                        ($policy.trust_not_after -isnot [datetime] -and $policy.trust_not_after -isnot [datetimeoffset] -and
                            ($policy.trust_not_after -isnot [string] -or $policy.trust_not_after -cnotmatch '^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$')) -or
                        $null -ne $policy.credential -or $null -ne $policy.proxy -or $null -ne $policy.ca_file) {
                        throw 'Invalid managed HTTP policy'
                    }
                    foreach ($quantity in @($policy.trust_epoch, $policy.min_sequence)) {
                        if ($quantity -isnot [ValueType] -or $quantity -is [bool] -or
                            $quantity -lt 1 -or $quantity -gt 9007199254740991 -or [Math]::Truncate($quantity) -ne $quantity) {
                            throw 'Invalid managed HTTP trust bounds'
                        }
                    }
                    Assert-OnlinePolicyKeys $policy.channel_trusted_keys
                }
            }
        } catch {
            return @{ ErrorCode = 'UPDATE_CONFIG_INVALID' }
        }
        if (-not $policy.enabled) {
            return @{ ErrorCode = 'UPDATE_NOT_CONFIGURED' }
        }
        if ($hasNode) {
            try {
                Assert-OnlinePolicyTool $policy.node_path
                Assert-OnlinePolicyTool $policy.npm_path
            } catch {
                return @{ ErrorCode = 'UPDATE_TOOLCHAIN_INVALID' }
            }
        }
        $digest = [Security.Cryptography.SHA256]::Create()
        try {
            return @{ Digest = [BitConverter]::ToString($digest.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant()
                      Node = $policy.node_path }
        } finally { $digest.Dispose() }
    }

    function Stop-OnlinePolicy([string]$Code) {
        switch -Exact ($Code) {
            'UPDATE_DEVICE_POLICY_REQUIRED' {
                Stop-OnlineInstall $Code '请由管理员下发受管更新策略，或从企业软件中心领取安装包。' 10
            }
            'UPDATE_NOT_CONFIGURED' {
                Stop-OnlineInstall $Code '在线安装与更新已由管理员停用。请使用本机 Zy-Mail，或通过企业软件中心领取更新。' 10
            }
            'UPDATE_CONFIG_INVALID' {
                Stop-OnlineInstall $Code '管理员下发的 Zy-Mail 更新策略格式无效，请联系管理员核对 updates.json。'
            }
            'UPDATE_TOOLCHAIN_INVALID' {
                Stop-OnlineInstall $Code '管理员指定的 Node.js 或 npm 无法运行，请联系管理员核对运行环境。'
            }
            default {
                Stop-OnlineInstall 'UPDATE_CONFIG_UNTRUSTED' '无法验证本机管理员下发的 Zy-Mail 更新策略，请联系管理员核对 updates.json。'
            }
        }
    }

    function Test-OnlineRetainedUpdate {
        try {
            $dataHome = $env:ZYMAIL_HOME
            if (-not $dataHome) { $dataHome = [IO.Path]::Combine($profileHome, '.zymail') }
            $directory = [IO.Path]::Combine($dataHome, 'data', 'online-update')
            Assert-OnlineLocalDirectory $directory
            $path = [IO.Path]::Combine($directory, 'transaction.json')
            if (-not (Test-OnlinePathItem $path $false)) { return $false }
            $size = [IO.FileInfo]::new($path).Length
            return $size -ge 1 -and $size -le 32768
        } catch { return $false }
    }

    function Invoke-OnlineChild([string]$Executable, [string[]]$Arguments, [int]$TimeoutMs = 0) {
        $start = [Diagnostics.ProcessStartInfo]::new()
        $start.FileName = $Executable
        # Only canonical local paths, fixed JS, and allowlisted flags enter this line.
        $start.Arguments = '"' + ($Arguments -join '" "') + '"'
        $start.WorkingDirectory = $work
        $start.UseShellExecute = $false
        $start.EnvironmentVariables.Clear()
        # Proxy variables travel with every child: the probe inherits the session
        # environment, so a download that stripped them would rank mirrors as
        # reachable and then fail every fetch on a corporate network.
        foreach ($key in @('LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM', 'NO_COLOR', 'USERNAME', 'USERDOMAIN', 'USERDOMAIN_ROAMINGPROFILE', 'LOGONSERVER', 'SESSIONNAME', 'ZYMAIL_HOME', 'ZYMAIL_DEPENDENCY_REGISTRY', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy')) {
            $value = [Environment]::GetEnvironmentVariable($key)
            if ($value) { $start.EnvironmentVariables[$key] = $value }
        }
        $start.EnvironmentVariables['Path'] = @([IO.Path]::GetDirectoryName($Executable), $systemDir, $systemRoot, $powerShellDir) -join ';'
        $start.EnvironmentVariables['PATHEXT'] = '.EXE;.COM;.CMD;.BAT'
        $start.EnvironmentVariables['SystemRoot'] = $systemRoot
        $start.EnvironmentVariables['WINDIR'] = $systemRoot
        $start.EnvironmentVariables['SystemDrive'] = [IO.Path]::GetPathRoot($systemRoot).TrimEnd('\')
        $start.EnvironmentVariables['ComSpec'] = [IO.Path]::Combine($systemDir, 'cmd.exe')
        $start.EnvironmentVariables['PSModulePath'] = [IO.Path]::Combine($powerShellDir, 'Modules')
        $start.EnvironmentVariables['TEMP'] = $work
        $start.EnvironmentVariables['TMP'] = $work
        $start.EnvironmentVariables['LOCALAPPDATA'] = $localData
        $start.EnvironmentVariables['APPDATA'] = $roamingData
        $start.EnvironmentVariables['USERPROFILE'] = $profileHome
        $start.EnvironmentVariables['NODE_USE_SYSTEM_CA'] = '1'
        $start.EnvironmentVariables['NODE_USE_ENV_PROXY'] = '1'
        $start.EnvironmentVariables['ZYMAIL_NO_CONFIG_WARNING'] = '1'
        $start.EnvironmentVariables['ZYMAIL_ONLINE_POLICY_SHA256'] = $managedPolicy.Digest
        $start.EnvironmentVariables['ZYMAIL_ONLINE_LOCAL_ONLY'] = if ($localRecovery) { '1' } else { '0' }
        if ($TimeoutMs -gt 0) {
            $start.CreateNoWindow = $true
            $start.RedirectStandardInput = $true
            $start.RedirectStandardOutput = $true
            $start.RedirectStandardError = $true
        }
        $child = [Diagnostics.Process]::Start($start)
        try {
            if ($TimeoutMs -gt 0) {
                $child.StandardInput.Close()
                [void]$child.StandardOutput.BaseStream.CopyToAsync([IO.Stream]::Null)
                [void]$child.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
                if (-not $child.WaitForExit($TimeoutMs)) {
                    try { $child.Kill() } catch { }
                    return 1
                }
            } else {
                $child.WaitForExit()
            }
            return $child.ExitCode
        } finally {
            $child.Dispose()
        }
    }

    function Test-OnlineRuntime([string]$Directory) {
        $node = [IO.Path]::Combine($Directory, 'node.exe')
        $npm = [IO.Path]::Combine($Directory, 'npm.cmd')
        $npmModule = [IO.Path]::Combine($Directory, 'node_modules', 'npm', 'bin')
        $npmCli = [IO.Path]::Combine($npmModule, 'npm-cli.js')
        Assert-OnlineLocalDirectory $npmModule
        if (-not (Test-OnlinePathItem $node $false) -or -not (Test-OnlinePathItem $npm $false) -or
            -not (Test-OnlinePathItem $npmCli $false) -or
            (Get-OnlineFileDigest $node) -ne $nodeExecutableSha -or
            (Get-OnlineFileDigest $npm) -ne $npmShimSha -or (Get-OnlineFileDigest $npmCli) -ne $npmCliSha) { return $false }
        # A cold Windows start can spend several seconds on the first scan of a freshly
        # extracted node.exe; a 5 s gate turns that into a failed install.
        return (Invoke-OnlineChild $node @('--no-warnings', '--input-type=commonjs', '-e', $sqliteProgram, $nodeVersion) 20000) -eq 0
    }

    function Test-OnlineLocalRuntime([string]$Directory) {
        if ($Directory.Contains(';')) { return $false }
        Assert-OnlineLocalDirectory $Directory
        $node = [IO.Path]::Combine($Directory, 'node.exe')
        $npm = [IO.Path]::Combine($Directory, 'npm.cmd')
        if (-not (Test-OnlinePathItem $node $false) -or -not (Test-OnlinePathItem $npm $false)) { return $false }
        $npmModule = [IO.Path]::Combine($Directory, 'node_modules', 'npm', 'bin')
        $npmCli = [IO.Path]::Combine($npmModule, 'npm-cli.js')
        Assert-OnlineLocalDirectory $npmModule
        if (-not (Test-OnlinePathItem $npmCli $false) -or [IO.FileInfo]::new($npm).Length -gt 65536) { return $false }

        # Match the Node-distribution npm shim that src/install/process.js resolves.
        # The installer probes and invokes the adjacent JavaScript entry, without cmd.exe.
        $shim = [Text.Encoding]::UTF8.GetString([IO.File]::ReadAllBytes($npm)).TrimStart([char]0xfeff)
        $lines = @(($shim -split '\r\n?|\n') | ForEach-Object { $_.Trim() } | Where-Object { $_ })
        if ($lines.Count -lt 3 -or
            $lines[0] -ne ":: Created by npm, please don't edit manually." -or $lines[1] -ne '@ECHO OFF' -or
            $lines -notcontains 'SETLOCAL' -or $lines -notcontains 'SET "NODE_EXE=%~dp0\node.exe"' -or
            $lines -notcontains 'SET "NPM_CLI_JS=%~dp0\node_modules\npm\bin\npm-cli.js"' -or
            $lines[-1] -ne '"%NODE_EXE%" "%NPM_CLI_JS%" %*') { return $false }

        # The bootstrap resolves npm next to process.execPath, so require a real Node
        # executable at this exact path before accepting the sibling npm.
        $probe = "const [candidate] = process.argv.splice(1); if (!['x64', 'arm64'].includes(process.arch) || process.execPath.toLowerCase() !== candidate.toLowerCase()) process.exit(1); " + $sqliteProgram
        return ((Invoke-OnlineChild $node @('--no-warnings', '--input-type=commonjs', '-e', $probe, $node) 5000) -eq 0 -and
            (Invoke-OnlineChild $node @('--no-warnings', $npmCli, '--version') 5000) -eq 0)
    }

    function Find-OnlineLocalRuntime {
        $path = @(
            $env:Path
            [Environment]::GetEnvironmentVariable('Path', 'User')
            [Environment]::GetEnvironmentVariable('Path', 'Machine')
        ) -join ';'
        $directories = @($path.Split(';'))
        foreach ($programFiles in @([Environment]::GetFolderPath('ProgramFiles'), [Environment]::GetFolderPath('ProgramFilesX86'))) {
            if ($programFiles) { $directories += [IO.Path]::Combine($programFiles, 'nodejs') }
        }
        $directories += [IO.Path]::Combine($localData, 'Programs', 'nodejs')
        $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
        foreach ($entry in $directories) {
            $directory = $entry.Trim().Trim('"').TrimEnd('\')
            # A managed runtime on PATH must still pass the pinned checks.
            if (-not $directory -or $directory -eq $root -or
                $directory.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase) -or
                -not $seen.Add($directory)) { continue }
            try {
                if (Test-OnlineLocalRuntime $directory) { return [IO.Path]::Combine($directory, 'node.exe') }
            } catch {
                # Inaccessible paths, stale PATH entries and failed probes are ineligible.
            }
        }
    }

    $work = $null
    $onlineStage = '目录权限准备'
    try {
        $systemDir = [Environment]::GetFolderPath('System')
        $systemRoot = [IO.Path]::GetDirectoryName($systemDir)
        $powerShellDir = [IO.Path]::Combine($systemDir, 'WindowsPowerShell', 'v1.0')
        $profileHome = $env:USERPROFILE
        if (-not $profileHome) { $profileHome = [Environment]::GetFolderPath('UserProfile') }
        $managedPolicy = Read-OnlineManagedPolicy
        $localRecovery = $false
        if ($managedPolicy.ErrorCode) {
            if (-not (Test-OnlineRetainedUpdate)) { Stop-OnlinePolicy $managedPolicy.ErrorCode }
            $localRecovery = $true
            $managedPolicy.Digest = 'missing'
        }
        $localData = $env:LOCALAPPDATA
        if (-not $localData) { $localData = [Environment]::GetFolderPath('LocalApplicationData') }
        $roamingData = $env:APPDATA
        if (-not $roamingData) { $roamingData = [Environment]::GetFolderPath('ApplicationData') }
        Assert-OnlineLocalDirectory $localData
        $app = [IO.Path]::Combine($localData, 'ZyMail')
        $root = [IO.Path]::Combine($app, 'toolchain')
        foreach ($directory in @($app, $root)) {
            [void][IO.Directory]::CreateDirectory($directory)
            if (-not (Test-OnlinePathItem $directory $true)) { throw 'Invalid toolchain directory' }
        }
        $work = [IO.Path]::Combine($root, '.online-' + [Guid]::NewGuid().ToString('N'))
        [void][IO.Directory]::CreateDirectory($work)
        $bootstrap = [IO.Path]::Combine($work, 'bootstrap-online.mjs')

        $onlineStage = '内置引导校验'
        $encoded = @'
# @BOOTSTRAP_GZIP@
'@
        try {
            $compressed = [IO.MemoryStream]::new([Convert]::FromBase64String($encoded))
            try {
                $gzip = [IO.Compression.GZipStream]::new($compressed, [IO.Compression.CompressionMode]::Decompress)
                try {
                    $file = [IO.File]::Open($bootstrap, [IO.FileMode]::CreateNew)
                    try { $gzip.CopyTo($file) } finally { $file.Dispose() }
                } finally { $gzip.Dispose() }
            } finally { $compressed.Dispose() }
        } catch { Stop-OnlineInstall 'UPDATE_BOOTSTRAP_INTEGRITY' '安装脚本内置引导模块校验未通过（文件可能下载不完整或被修改），请重新获取最新 Zy-Mail-install.ps1。' }
        if ((Get-OnlineFileDigest $bootstrap) -ne $bootstrapSha) {
            Stop-OnlineInstall 'UPDATE_BOOTSTRAP_INTEGRITY' '安装脚本内置引导模块校验未通过（文件可能下载不完整或被修改），请重新获取最新 Zy-Mail-install.ps1。'
        }

        $onlineStage = '运行环境检测'
        Write-OnlineBanner
        Write-OnlineStatus (Format-OnlineStep 'info' '正在检查本机运行环境（Node.js、npm 与 SQLite）…')
        $node = $managedPolicy.Node
        if ($node) {
            $nodeReady = $false
            try { $nodeReady = (Invoke-OnlineChild $node @('--no-warnings', '--input-type=commonjs', '-e', $sqliteProgram) 20000) -eq 0 }
            catch { }
            if ($nodeReady) {
                Write-OnlineStatus (Format-OnlineStep 'done' '已就绪：使用管理员指定的 Node.js 和 npm。')
            } else {
                if (-not (Test-OnlineRetainedUpdate)) { Stop-OnlinePolicy 'UPDATE_TOOLCHAIN_INVALID' }
                $localRecovery = $true
                $managedPolicy.ErrorCode = 'UPDATE_TOOLCHAIN_INVALID'
                $managedPolicy.Digest = 'missing'
                $node = $null
            }
        }
        if (-not $node) {
            $node = Find-OnlineLocalRuntime
            if ($node) { Write-OnlineStatus (Format-OnlineStep 'done' '已就绪：复用本机 Node.js 和 npm。') }
        }
        if (-not $node) {
            $runtime = [IO.Path]::Combine($root, 'node-' + $nodeVersion)
            $cached = [IO.Directory]::Exists($runtime)
            if (-not $cached -and $localRecovery) { Stop-OnlinePolicy $managedPolicy.ErrorCode }
            if (-not $cached) {
                $onlineStage = '下载受管 Node.js'
                Write-OnlineStatus (Format-OnlineStep 'info' '本机未检测到可用 Node.js，正在检查可用的下载镜像…')
                $archive = [IO.Path]::Combine($work, 'runtime.zip')
                $archiveName = "node-$nodeVersion-win-$arch"
                $downloadPath = "$nodeVersion/$archiveName.zip"
                $curl = [IO.Path]::Combine($systemDir, 'curl.exe')
                $fallbackOrigin = $nodeOrigin.TrimEnd('/')
                $caFile = $null
                if ($nodeCa) {
                    $caFile = [IO.Path]::Combine($work, 'node-ca.pem')
                    [IO.File]::WriteAllBytes($caFile, [Convert]::FromBase64String($nodeCa))
                }
                # Rank the public mirrors by time to first byte; an unreachable
                # one drops out. The archive hash below still decides the bytes.
                $probeFile = [IO.Path]::Combine($work, 'probe.txt')
                $ranked = @()
                if ([IO.File]::Exists($curl)) {
                    foreach ($mirror in $nodePublicMirrors) {
                        $mirrored = & $curl -q -sS -o $probeFile -L --proto '=https' --proto-redir '=https' --connect-timeout 2 --max-time 4 -w '%{time_starttransfer} %{http_code}' ($mirror + '/' + $nodeVersion + '/SHASUMS256.txt') 2>$null
                        if ($LASTEXITCODE -eq 0 -and $mirrored -match '^([0-9.]+) (?:200|206)$') {
                            $ranked += [pscustomobject]@{ Latency = [double]$Matches[1]; Mirror = $mirror }
                        }
                    }
                }
                $sources = @($ranked | Sort-Object Latency | ForEach-Object { $_.Mirror })
                if ($sources.Count -eq 0) { $sources = @('https://nodejs.org/dist') }
                if ($fallbackOrigin -and ($sources -notcontains $fallbackOrigin)) { $sources += $fallbackOrigin }
                Write-OnlineStatus (Format-OnlineStep 'info' ('正在下载 Node.js ' + $nodeVersion + '（独立运行，不影响系统其他软件）…'))
                $downloaded = $false
                $integrityFailed = $false
                foreach ($source in $sources) {
                    if ([IO.File]::Exists($archive)) { [IO.File]::Delete($archive) }
                    $curlArgs = @('-q', '--fail', '--proto', '=https', '--proto-redir', '=https', '--connect-timeout', '15',
                        '--max-time', '600', '--max-filesize', '100663296')
                    if ($json) { $curlArgs += '--silent' } else { $curlArgs += @('--show-error', '--progress-bar') }
                    # curl.exe on Windows uses schannel, which aborts a private CA with
                    # "revocation status is unknown"; the pinned certificate still decides.
                    if ($caFile -and $source -eq $fallbackOrigin) { $curlArgs += @('--cacert', $caFile, '--ssl-no-revoke') }
                    if ((Invoke-OnlineChild $curl ($curlArgs + @('--output', $archive, ($source + '/' + $downloadPath)))) -ne 0) { continue }
                    if ((Get-OnlineFileDigest $archive) -eq $nodeArchiveSha) { $downloaded = $true; break }
                    $integrityFailed = $true
                }
                if (-not $downloaded) {
                    if ($integrityFailed) {
                        Stop-OnlineInstall 'UPDATE_TOOLCHAIN_INTEGRITY' '下载的 Node.js 安装包未通过完整性校验，请重新运行脚本重试。'
                    }
                    Stop-OnlineInstall 'UPDATE_TOOLCHAIN_DOWNLOAD_FAILED' '无法下载受管 Node.js 安装包，请检查网络连接（公司网络请先设置 HTTPS_PROXY）后重新运行此脚本。'
                }
                $onlineStage = '解压与预检 Node.js'
                Write-OnlineStatus (Format-OnlineStep 'info' '正在解压并自检 Node.js 运行环境…')
                Microsoft.PowerShell.Utility\Add-Type -AssemblyName System.IO.Compression.FileSystem
                [IO.Compression.ZipFile]::ExtractToDirectory($archive, $work)
                $staged = [IO.Path]::Combine($work, $archiveName)
                if (-not (Test-OnlineRuntime $staged)) { throw 'Staged Node.js failed preflight' }
                try { [IO.Directory]::Move($staged, $runtime) }
                catch [IO.IOException] { if (-not [IO.Directory]::Exists($runtime)) { throw } }
            }
            $onlineStage = '受管 Node.js 预检'
            if (-not (Test-OnlineRuntime $runtime)) { throw 'Local Node.js failed preflight' }
            if ($cached) { Write-OnlineStatus (Format-OnlineStep 'done' ('已就绪：复用本地缓存的独立 Node.js ' + $nodeVersion + ' 运行环境。')) }
            else { Write-OnlineStatus (Format-OnlineStep 'done' ('已就绪：独立 Node.js ' + $nodeVersion + ' 运行环境准备完成。')) }
            $node = [IO.Path]::Combine($runtime, 'node.exe')
        }
        $onlineStage = '执行在线引导程序'
        $mode = if ($json) { '--json' } else { '--interactive' }
        $exitCode = Invoke-OnlineChild $node @('--no-warnings', $bootstrap, $mode)
    } catch {
        $reason = [string]$_.Exception.Message
        if ($reason) {
            # Exception messages quote paths, and Windows profiles may contain
            # spaces. Redact the whole quoted path before the unquoted fallback;
            # stopping at whitespace leaked the rest of "C:\Users\Zhang San\...".
            $reason = ($reason -replace '"[A-Za-z]:\\[^"`\r\n]+"', '"[path]"' `
                -replace '''[A-Za-z]:\\[^''`\r\n]+''', '''[path]''' `
                -replace '[A-Za-z]:\\[^\s"''`]+', '[path]' `
                -replace '[\r\n\t]+', ' ').Trim()
            if ($reason.Length -gt 160) { $reason = $reason.Substring(0, 160) + '...' }
        }
        if ($onlineStage -eq '目录权限准备') {
            Stop-OnlineInstall 'UPDATE_TOOLCHAIN_INVALID' '本地目录准备或权限校验未通过，请确认当前账户对 %LOCALAPPDATA%\ZyMail 有读写权限且路径非符号链接后重试。'
        }
        $detail = if ($reason) { "（$reason）" } else { '' }
        Stop-OnlineInstall 'UPDATE_TOOLCHAIN_INVALID' ("在「$onlineStage」阶段发生异常${detail}，请根据提示排查后重新运行此脚本。")
    } finally {
        if ($work -and [IO.Directory]::Exists($work)) {
            try { [IO.Directory]::Delete($work, $true) } catch { }
        }
    }
    exit $exitCode
}
