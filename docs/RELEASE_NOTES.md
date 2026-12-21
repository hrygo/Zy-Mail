# Coremail 版本升级说明（V2.0.6 → V2.0.7）

发布日期：2026-12-21

> **原生安装包状态**：本仓库未配置 Apple 签名与公证凭据，本次 macOS DMG 为未签名构建；Windows NSIS 安装包按既有约定未签名。在 Gatekeeper 或 SmartScreen 受管设备上首次运行可能需要显式放行。

Zy-Mail 2.0.7 修复 App 成为唯一真源后的诊断口径：运行中的 App 内嵌 WebUI 会被 `doctor` 正确识别，替换 App 后不再因为旧后台服务检查而误报 `needs_action`。

## 本次优化与改进

- **App 内嵌服务纳入验收**：`doctor` 通过 `~/.zymail/run/instance-lock.json` 与 App 控制通道发现当前 App 的 loopback WebUI，并检查其真实健康状态；旧 `launchd` / `systemd` 服务不再是 App 安装的阻塞项。
- **令牌只用于请求头**：App 管理的 WebUI 需要本机 API 令牌时，健康检查仅在请求头中携带令牌，不把令牌写入 URL、日志或诊断报告。
- **保持原有兼容路径**：没有运行中的 App 时，继续使用原有平台服务检查；Linux 或无头环境的既有安装路径不变。
- **升级窗口**：2.0.7 支持从 2.0.0、2.0.1、2.0.2、2.0.3、2.0.4、2.0.5、2.0.6 同线升级。

## 安装和升级

- **已安装用户**：在「软件更新」面板或终端 `zy-mail update check` 查看可用更新，按结果前往 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases/tag/v2.0.7) 下载对应平台安装包，覆盖安装后重新打开 App；CLI wrapper、Skills 与 DSH 绑定会随 App 启动自动同步，完整重启 DSH / Agent 后加载新版本。
- **首次安装**：从 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases/tag/v2.0.7) 下载对应平台的原生安装包——macOS 选 `Zy-Mail-aarch64.dmg`（Apple Silicon）或 `Zy-Mail-x64.dmg`（Intel）；Windows 选 `Zy-Mail-x64-setup.exe`（纯无外网用 `Zy-Mail-x64-offline-setup.exe`）。下载后按同页 `SHA256SUMS` 或 `latest.json` 核对摘要。Linux 使用 `zymail-2.0.7.tgz`。

已有安装不需卸载，也不要删除 `~/.zymail`。该版本是 v2.x 同线升级，可以一步完成；详见 [升级指南](UPGRADE.md)。
