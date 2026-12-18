# Parallels Windows 执行指引

仅在用户授权的本机虚拟机中操作。先通过 `prlctl list -a -o name,status` 找到目标 VM；检查 Parallels Tools 和当前用户会话，不自行切换网络模式、启动/关闭虚拟机或连接外部共享。网络故障时记录网卡状态、DNS 与必要依赖源的连接结果，避免反复重试；需要更改网络配置时遵循当前授权。

`prlctl exec` 默认可能以 SYSTEM 运行。以下命令用当前登录用户执行，检查用户上下文，并通过 UTF-16LE 编码避免 PowerShell 参数转义问题；将 VM 名称替换成实际名称：

```sh
ZYMAIL_VM='Windows 11'
guest_command='$id=[Security.Principal.WindowsIdentity]::GetCurrent(); if ($id.IsSystem) { throw "interactive user required" }; "CURRENT_USER_CONTEXT=OK"; "POWERSHELL_MAJOR=$($PSVersionTable.PSVersion.Major)"'
guest_encoded=$(printf '%s' "$guest_command" | iconv -f UTF-8 -t UTF-16LE | base64 | tr -d '\r\n')
prlctl exec "$ZYMAIL_VM" --current-user powershell.exe -NoProfile -NonInteractive -EncodedCommand "$guest_encoded"
```

`-NonInteractive` 用于探针与准备命令。`zy-mail update apply` 由当前登录用户在原生交互终端确认。 [公网受管升级验收](../SKILL.md#公网受管升级验收)

受管读者凭据通过受控标准输入写入当前测试用户的专用条目。下发回执缺失时，先在来宾检查条目是否存在，只返回存在性。条目已写入时由运行时完成实际认证探针，确认缺失时才重新下发。

测试材料放在 Windows 本机磁盘上的新建隔离目录，避免用 `\\Mac\...` 等 UNC 路径直接运行安装器。优先使用已授权的受控文件传输；没有共享目录时可通过 `prlctl exec --current-user` 的标准输入流转文件。仅复制所需制品、源码和精确历史 Git 对象；可能包含私有策略的用户包不得上传到公开服务。两端分别用 `shasum -a 256` / `Get-FileHash -Algorithm SHA256` 核对字节，源码包和目标包均须匹配本次 manifest。

例如将单个文件写入 Windows 新建临时目录；先将 `ZYMAIL_FILE` 指向实际待传文件，文件名可按实际类型调整。输出的路径仅供本次测试使用：

```sh
ZYMAIL_FILE='path/to/verified-artifact.zip'
guest_command='$ErrorActionPreference="Stop"; $run=Join-Path $env:TEMP ("ZyMail-Input-"+[guid]::NewGuid().ToString("N")); New-Item -ItemType Directory -Path $run -ErrorAction Stop | Out-Null; $target=Join-Path $run "artifact.zip"; [IO.File]::WriteAllBytes($target,[Convert]::FromBase64String([Console]::In.ReadToEnd())); "GUEST_FILE=$target"; "SHA256=$((Get-FileHash $target -Algorithm SHA256).Hash.ToLower())"'
guest_encoded=$(printf '%s' "$guest_command" | iconv -f UTF-8 -t UTF-16LE | base64 | tr -d '\r\n')
shasum -a 256 "$ZYMAIL_FILE"
base64 < "$ZYMAIL_FILE" | tr -d '\r\n' | prlctl exec "$ZYMAIL_VM" --current-user powershell.exe -NoProfile -NonInteractive -EncodedCommand "$guest_encoded"
```

发行源码包不一定包含项目级技能。要在隔离源码副本运行快速入口时，单独复制本技能的 `scripts/run-focused.mjs` 到源码副本相同相对路径，并校验哈希；不要覆盖已有文件。

升级矩阵需要历史对象，而源码压缩包通常没有 `.git`。可在仓库外创建临时 Git 仓库或 bundle，仅引入 `source-catalog.json` 和当前窗口所需的固定 revision，再复制到 Windows 的隔离源码副本；用 `git cat-file -e '<revision>^{commit}'` 逐项检查目标与来源对象。对象缺失时停止并记录，不能用当前代码生成历史数据库或伪造来源。

运行真实发行冒烟前，在 Windows 当前用户的独立 PowerShell 进程内检查（脚本端口和任务命名以当前源码为准）：

```powershell
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if ($identity.IsSystem) { throw '当前会话是 SYSTEM，请改用登录用户' }
$taskName = 'ZyMail-WebUI-' + $identity.User.Value
if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) { throw '已有 Zy-Mail 计划任务，不能覆盖' }
if (Get-NetTCPConnection -LocalPort 12345 -State Listen -ErrorAction SilentlyContinue) { throw '测试端口已被占用' }
```

先为本次测试新建临时目录，将 `RUNNER_TEMP` 指向该目录，在独立 PowerShell 进程中调用原版 `scripts/verify-windows-release.ps1`；其余输入使用绝对路径。避免直接在长期交互 shell 中调用会改变当前进程环境的脚本。结束后核对原始任务、端口、PATH 和测试进程；如发现残留，先验证完整启动命令确指本次隔离目录，再按授权范围停止并删除当次在 `%TEMP%` 或本机磁盘下新建的隔离测试目录，保留脱敏证据。确认来宾内当次残留已清理且无其他并行任务使用该 VM 后，在宿主机执行 `prlctl stop "$ZYMAIL_VM"` 关闭 Parallels 虚拟机，不留后台常驻运行实例。
