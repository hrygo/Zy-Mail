# Zy-Mail 分发文案

将 `{{VERSION}}` 填为本次版本，`{{LAST_VERSION}}` 填为发布状态文件中的上次正式分发版本，`{{主要变化}}` 从 `docs/RELEASE_NOTES.md` 选取 2–4 条用户可感知的重点更新。

## 四件套交付

发送 `delivery/{{VERSION}}/` 目录里的四个文件与校验清单。

> Zy-Mail {{VERSION}} 已发布（{{LAST_VERSION}} → {{VERSION}}）。
>
> **本次主要更新**
> {{主要变化}}
>
> **已安装用户（推荐直接在线升级）**
> 无需下载附件：打开 Zy-Mail 工作台点击左上角版本号即可更新，或在终端运行 `zy-mail update check`。
>
> **首次安装用户（约 2–5 分钟）**
> 1. 下载附件中的 `Zy-Mail 安装步骤.md` 与 `Zy-Mail 根证书.pem` 到同一个文件夹（不要改名）；
> 2. 按《Zy-Mail 安装步骤》第二步在终端执行对应平台命令一次即可完成安装；
> 3. 安装完成后按第三步登录工作邮箱即可使用。
>
> 附件同时提供《Zy-Mail 用户手册.pdf》《Zy-Mail 快速上手.png》与 `SHA256SUMS` 校验清单。首次安装完成后，今后的升级由 Zy-Mail 自身的在线更新完成，不需要再运行安装命令。

## 单文件在线安装

发送用户所在平台的一个脚本，并附对应命令。

> Zy-Mail {{VERSION}} 已发布。本次更新覆盖 {{LAST_VERSION}} → {{VERSION}}。
>
> 连接 {{安装源所在网络}}，在下载文件所在的本机目录运行安装命令。
>
> - macOS/Linux 下载 `Zy-Mail-install.sh`，运行 `sh ./Zy-Mail-install.sh`。
> - Windows 下载 `Zy-Mail-install.ps1`，运行 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Zy-Mail-install.ps1`。
>
> 脚本会自动安装，无需 npm 账号、密码或配置。首次使用按提示登录工作邮箱。中断后重跑同一条命令。

## 压缩包交付

> 下载对应平台的一个压缩包并完整解压到本机。
>
> - macOS/Linux 在解压目录运行 `./install.sh`。
> - Windows 在解压目录运行 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\setup.ps1`。
>
> 随包的 `docs/QUICK_START.md` 提供操作步骤，`docs/RELEASE_NOTES.md` 记录本次变化。
