# 小原 Mail 版本更新说明（V2.3.0 → V2.3.1）

发布日期：2026-12-31

> **原生安装包状态**：本仓库未配置 Apple 签名与公证凭据，本次 macOS DMG 为未签名构建；Windows NSIS 安装包按既有约定未签名。在 Gatekeeper 或 SmartScreen 受管设备上首次运行可能需要显式放行。

小原 Mail 2.3.1 统一应用内设置入口并消除旧版分散重复的设置导航，同时修复优先级代码展示泄露并同步 `desktop-ipc` 与导航文档。

## 本次优化与改进

- **统一设置入口与消除重复**：整合侧边栏、顶栏、引导弹窗及 `⌘K` 命令面板中的设置入口，清理旧版重复入口与冗余样式，统一跳转到全页设置工作区。
- **设置面板体验收口**：优化桌面偏好、服务状态、优先级规则与受保护收件人等子面板的布局、层次与状态衔接。
- **优先级标签与文档同步**：消除界面中原始优先级代码泄露，统一语义展示，并同步 `desktop-ipc` 与导航相关文档。
- **升级窗口**：2.3.1 支持从 2.2.0 至 2.3.0 同线升级。

## 安装和升级

- **已安装用户**：在「软件更新」面板或终端 `zy-mail update check` 查看可用更新，按结果前往 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases) 下载 `v2.3.1` 对应平台安装包，覆盖安装后重新打开 App；CLI wrapper、Skills 与 DSH 绑定会随 App 启动自动同步，完整重启 DSH / Agent 后加载新版本。
- **首次安装**：从 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases) 下载 `v2.3.1` 对应平台的原生安装包——macOS 选 `Zy-Mail-aarch64.dmg`（Apple Silicon）或 `Zy-Mail-x64.dmg`（Intel）；Windows 选 `Zy-Mail-x64-setup.exe`（纯无外网用 `Zy-Mail-x64-offline-setup.exe`）。下载后按同页 `SHA256SUMS` 或 `latest.json` 核对摘要。Linux 使用 `zymail-2.3.1.tgz`。

已有安装不需卸载，也不要删除 `~/.zymail`。该版本是 v2.x 同线升级，可以一步完成；详见 [升级指南](UPGRADE.md)。
