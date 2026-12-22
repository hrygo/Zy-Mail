# Coremail 版本升级说明（V2.0.7 → V2.0.8）

发布日期：2026-12-21

> **原生安装包状态**：本仓库未配置 Apple 签名与公证凭据，本次 macOS DMG 为未签名构建；Windows NSIS 安装包按既有约定未签名。在 Gatekeeper 或 SmartScreen 受管设备上首次运行可能需要显式放行。

Zy-Mail 2.0.8 完成 App 唯一真源下的诊断收口：运行中的 App 使用系统 WebView，`doctor` 不再要求 Playwright Chromium，并继续通过 App 控制通道验收内嵌 WebUI。

## 本次优化与改进

- **App 使用系统 WebView**：从 App 自带 CLI 执行 `doctor` 时，`browser.chromium` 以系统 WebView 口径通过，不再因为 App bundle 刻意禁用 Playwright 而误报；无头 CLI 环境仍保留 Chromium 启动验证。
- **内嵌服务验收保留**：运行中的 App 仍通过实例锁与控制通道验收 `webui.service` 与 `webui.health`，令牌只用于请求头。
- **升级窗口**：2.0.8 支持从 2.0.0、2.0.1、2.0.2、2.0.3、2.0.4、2.0.5、2.0.6、2.0.7 同线升级。

## 安装和升级

- **已安装用户**：在「软件更新」面板或终端 `zy-mail update check` 查看可用更新，按结果前往 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases/tag/v2.0.8) 下载对应平台安装包，覆盖安装后重新打开 App；CLI wrapper、Skills 与 DSH 绑定会随 App 启动自动同步，完整重启 DSH / Agent 后加载新版本。
- **首次安装**：从 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases/tag/v2.0.8) 下载对应平台的原生安装包——macOS 选 `Zy-Mail-aarch64.dmg`（Apple Silicon）或 `Zy-Mail-x64.dmg`（Intel）；Windows 选 `Zy-Mail-x64-setup.exe`（纯无外网用 `Zy-Mail-x64-offline-setup.exe`）。下载后按同页 `SHA256SUMS` 或 `latest.json` 核对摘要。Linux 使用 `zymail-2.0.8.tgz`。

已有安装不需卸载，也不要删除 `~/.zymail`。该版本是 v2.x 同线升级，可以一步完成；详见 [升级指南](UPGRADE.md)。
