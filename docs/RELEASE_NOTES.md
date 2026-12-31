# 小原 Mail 版本更新说明（V2.4.1 → V2.4.2）

发布日期：2026-12-31

> **原生安装包状态**：本仓库未配置 Apple 签名与公证凭据，本次 macOS DMG 为未签名构建；Windows NSIS 安装包按既有约定未签名。在 Gatekeeper 或 SmartScreen 受管设备上首次运行可能需要显式放行。

小原 Mail 2.4.2 修复「账户与同步」页面将晨间日报误报为「数据陈旧 / 部分待更新」的问题，并多层次加固 Coremail 会话保活与无感续期能力，尽量减少重新登录。

## 本次优化与修复

- **账户与同步状态口径修复**：合并 `daily_reports`、`pipeline_runs` 与历史部署状态作为晨间日报真实完成记录，将外部 Agent 调度的晨间日报移出核心故障口径，并补齐服务状态面板组件映射，消除误报「部分待更新 / 数据陈旧」。
- **Coremail 会话持久保活与无感续期加固**：保留 WKWebView 持久化设备信任 Cookie（仅补种缺失/过期 SID）、交互登录自动勾选设备信任并等待 API 核验成功后再关窗、静默续期结合系统钥匙串自动登录与内存熔断保护、常规 API/保活响应自动吸收滚动 `Set-Cookie`、禁用 macOS App Nap（`NSAppSleepDisabled`）并增加系统休眠唤醒与窗口回焦后的宽限重试。
- **升级窗口**：2.4.2 支持从 2.3.0 至 2.4.1 同线升级（清理超出窗口的 2.1.x–2.2.x 目录条目）。

## 安装和升级

- **已安装用户**：在「软件更新」面板或终端 `zy-mail update check` 查看可用更新，按结果前往 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases) 下载 `v2.4.2` 对应平台安装包，覆盖安装后重新打开 App；CLI wrapper、Skills 与 DSH 绑定会随 App 启动自动同步，完整重启 DSH / Agent 后加载新版本。
- **首次安装**：从 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases) 下载 `v2.4.2` 对应平台的原生安装包——macOS 选 `Zy-Mail-aarch64.dmg`（Apple Silicon）或 `Zy-Mail-x64.dmg`（Intel）；Windows 选 `Zy-Mail-x64-setup.exe`（纯无外网用 `Zy-Mail-x64-offline-setup.exe`）。下载后按同页 `SHA256SUMS` 或 `latest.json` 核对摘要。Linux 使用 `zymail-2.4.2.tgz`。

已有安装不需卸载，也不要删除 `~/.zymail`。该版本是 v2.x 同线升级，可以一步完成；详见 [升级指南](UPGRADE.md)。
