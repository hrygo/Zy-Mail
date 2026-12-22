# Coremail 版本升级说明（V2.0.10 → V2.0.11）

发布日期：2026-12-22

> **原生安装包状态**：本仓库未配置 Apple 签名与公证凭据，本次 macOS DMG 为未签名构建；Windows NSIS 安装包按既有约定未签名。在 Gatekeeper 或 SmartScreen 受管设备上首次运行可能需要显式放行。

Zy-Mail 2.0.11 修复了点击登录后原生登录窗口立即关闭、无法输入密码的问题。

## 本次优化与改进

- **登录窗口不再被过期 Cookie 误判**：启动时会把已保存会话的 Cookie 注入系统 WebView 存储，其中服务端已过期、但客户端仍未过期的 `Coremail.sid` 会被登录监视器当成「已登录成功」，导致窗口刚打开就被关闭、导入又以 `VERIFICATION_FAILED` 失败。现在打开交互式登录窗口前会先清除共享 WebView 存储里旧的 `Coremail.sid` / `sid` Cookie，只有真正的新登录才会被识别。
- **升级窗口**：2.0.11 支持从 2.0.0 至 2.0.10 同线升级。

## 安装和升级

- **已安装用户**：在「软件更新」面板或终端 `zy-mail update check` 查看可用更新，按结果前往 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases/tag/v2.0.11) 下载对应平台安装包，覆盖安装后重新打开 App；CLI wrapper、Skills 与 DSH 绑定会随 App 启动自动同步，完整重启 DSH / Agent 后加载新版本。
- **首次安装**：从 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases/tag/v2.0.11) 下载对应平台的原生安装包——macOS 选 `Zy-Mail-aarch64.dmg`（Apple Silicon）或 `Zy-Mail-x64.dmg`（Intel）；Windows 选 `Zy-Mail-x64-setup.exe`（纯无外网用 `Zy-Mail-x64-offline-setup.exe`）。下载后按同页 `SHA256SUMS` 或 `latest.json` 核对摘要。Linux 使用 `zymail-2.0.11.tgz`。

已有安装不需卸载，也不要删除 `~/.zymail`。该版本是 v2.x 同线升级，可以一步完成；详见 [升级指南](UPGRADE.md)。
