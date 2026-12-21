# Coremail 版本升级说明（V2.0.4 → V2.0.5）

发布日期：2026-12-21

> **原生安装包状态**：本仓库未配置 Apple 签名与公证凭据，本次 macOS DMG 为未签名构建；Windows NSIS 安装包按既有约定未签名。在 Gatekeeper 或 SmartScreen 受管设备上首次运行可能需要显式放行。

Zy-Mail 2.0.5 聚焦原生桌面壳的日常可用性与 Apple 原生界面体验：恢复附件下载、外链/邮件链接、`window.open` 与附件拖拽，精修顶栏和首次登录流程，并修复 dsh-mail 深链唤起及符号链接安装下的 CLI 入口识别。

## 本次优化与改进

- **桌面 WebView 常用能力恢复**：主窗口恢复附件「下载」「打包下载全部」等入口；HTTP(S)、`mailto:`、`tel:` 链接交由系统默认程序打开，`target="_blank"` 与 `window.open` 不再丢链接，危险 scheme 继续阻断。原生拖放拦截关闭后，撰写邮件的 HTML5 附件 dropzone 可在桌面端使用，并兼容 Windows WebView2。
- **Apple 原生工具栏与首次登录体验**：顶栏品牌区、搜索槽、统计指标、同步操作组和版本更新入口统一为更紧凑的原生布局；冷启动、首次登录、旧版接管、启动进度、异常提示和欢迎指南升级为原生卡片、表单、分段步进器与桌面端开关，同时保留企业邮箱默认值、校验、错误恢复与可访问性契约。
- **dsh-mail 深链唤起修复**：`openDeepLink` 启动子进程时补齐必需的 `cwd`，修复面板误报「无法唤起 Zy-Mail 原生 App」；非零退出和非法 URL 仍明确失败。
- **符号链接安装的 CLI 入口修复**：通过 canonical realpath 识别 `current/...` 安装入口，保证脚本 main-module guard 在版本目录切换后正常执行；无输出的 exit-0 Agent 子进程改为 fail closed，不再误报成功。
- **升级窗口**：2.0.5 支持从 2.0.0、2.0.1、2.0.2、2.0.3、2.0.4 同线升级。

## 安装和升级

- **已安装用户**：在「软件更新」面板或终端 `zy-mail update check` 查看可用更新，按结果前往 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases/tag/v2.0.5) 下载对应平台安装包，覆盖安装即可升级。
- **首次安装**：从 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases/tag/v2.0.5) 下载对应平台的原生安装包——macOS 选 `Zy-Mail-aarch64.dmg`（Apple Silicon）或 `Zy-Mail-x64.dmg`（Intel）；Windows 选 `Zy-Mail-x64-setup.exe`（纯无外网用 `Zy-Mail-x64-offline-setup.exe`）。下载后按同页 `SHA256SUMS` 或 `latest.json` 核对摘要。Linux 使用 `zymail-2.0.5.tgz`。

已有安装不需卸载，也不要删除 `~/.zymail`。该版本是 v2.x 同线升级，可以一步完成；详见 [升级指南](UPGRADE.md)。
