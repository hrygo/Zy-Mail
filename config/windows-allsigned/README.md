# Windows AllSigned 安装与服务脚本

发布作业的 `stage` 和生成启动器的 `verify` 接受 `--windows-script-signer <适配器绝对路径>`。`scripts/build-release.js`、`scripts/build-online-release.js` 和 `scripts/build-online-bootstrap.js` 支持同一选项。适配器每次接收一个暂存的 `.ps1` 路径，用获准的 Authenticode 发布者签名，原位写回并确认签名有效，再返回退出码 0。

平台包在生成清单前签署 `setup.ps1` 和 `scripts/setup.ps1`。独立启动器发布前签署 `Zy-Mail-install.ps1`，以签名后的原始字节生成脚本修订和交付摘要。设备信任链须覆盖所有交付脚本和部署的服务脚本。

管理员对同一版本的两个 PowerShell 模板签名，并部署到 Windows 固定本机卷上的 %ProgramData%\Zy-Mail\service 目录。目录、脚本和上级路径须符合 Zy-Mail 管理员策略的 ACL 与重解析点检查。目标普通用户须已信任脚本的发布者，并获得读取权限。任务使用本机 Windows PowerShell 和可通过 Authenticode 校验的 node.exe。

AllSigned 设备由安装器校验并复制签名原件到当前账户的 %LOCALAPPDATA%\ZyMail\app，不改变脚本字节。安装器在同目录写入 webui-service.json，提供当前账户的数据路径和 Node 路径。计划任务按当前用户 SID 注册，使用 Interactive 登录类型和 Limited 运行级别。runner 从固定的 current 运行时链接启动 WebUI。

验收使用有效的 MachinePolicy 或 UserPolicy、当前登录的普通用户及企业信任链。核对三层安装脚本能够执行，计划任务正常注册、重新登录后自启动，工作台通过健康检查。停止、升级和回滚时核对原任务的转换。
