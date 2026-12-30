# 小原 Mail 版本更新说明（V2.3.1 → V2.4.0）

发布日期：2026-12-31

> **原生安装包状态**：本仓库未配置 Apple 签名与公证凭据，本次 macOS DMG 为未签名构建；Windows NSIS 安装包按既有约定未签名。在 Gatekeeper 或 SmartScreen 受管设备上首次运行可能需要显式放行。

小原 Mail 2.4.0 完成 Stitch 设计对齐全批次收口：补齐批量推迟、`⌘K` 快速回复/引导入口与写邮件斜杠命令，完善原生桌面壳与 P2/P3 视觉精修，并修复 `quick_look_file` 数据根目录与折叠侧边栏图标对齐问题。

## 本次优化与改进

- **核心工作流与批量推迟**：对齐 Stitch 补齐核心工作流缺口，新增批量推迟等分诊能力。
- **原生桌面壳与视觉精修**：完成原生桌面壳与 P2/P3 细节全批次设计对齐。
- **命令面板与写邮件增强**：`⌘K` 命令面板补齐快速回复与引导入口，写邮件编辑器新增斜杠命令。
- **修复与稳定性**：修复 `quick_look_file` 数据根目录定位问题及折叠侧边栏「垃圾邮件」图标偏左未居中问题。
- **升级窗口**：2.4.0 支持从 2.3.0 至 2.3.1 同线升级。

## 安装和升级

- **已安装用户**：在「软件更新」面板或终端 `zy-mail update check` 查看可用更新，按结果前往 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases) 下载 `v2.4.0` 对应平台安装包，覆盖安装后重新打开 App；CLI wrapper、Skills 与 DSH 绑定会随 App 启动自动同步，完整重启 DSH / Agent 后加载新版本。
- **首次安装**：从 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases) 下载 `v2.4.0` 对应平台的原生安装包——macOS 选 `Zy-Mail-aarch64.dmg`（Apple Silicon）或 `Zy-Mail-x64.dmg`（Intel）；Windows 选 `Zy-Mail-x64-setup.exe`（纯无外网用 `Zy-Mail-x64-offline-setup.exe`）。下载后按同页 `SHA256SUMS` 或 `latest.json` 核对摘要。Linux 使用 `zymail-2.4.0.tgz`。

已有安装不需卸载，也不要删除 `~/.zymail`。该版本是 v2.x 同线升级，可以一步完成；详见 [升级指南](UPGRADE.md)。
