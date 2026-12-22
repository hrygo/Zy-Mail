# Coremail 版本升级说明（V2.0.9 → V2.0.10）

发布日期：2026-12-22

> **原生安装包状态**：本仓库未配置 Apple 签名与公证凭据，本次 macOS DMG 为未签名构建；Windows NSIS 安装包按既有约定未签名。在 Gatekeeper 或 SmartScreen 受管设备上首次运行可能需要显式放行。

Zy-Mail 2.0.10 修复了 v2.0.9 真机验收发现的「更新后仍需重新登录」根因：未签名 macOS 构建每次更新都会换一个钥匙串命名空间；同时让静默续期被服务端拒绝时如实提示需要重新登录。

## 本次优化与改进

- **密钥跨更新稳定**：仅当前用户可读（`0600`）的本机 KEK 文件 `~/.zymail/data/.session-kek` 成为会话密钥的持久真源，系统钥匙串仅作为已签名安装的迁移来源与尽力镜像。ad-hoc 签名构建的钥匙串条目对下一个更新不可见（`NoEntry`），旧实现因此每次更新都静默生成新密钥，旧密文无法解密；现在更新后直接读到同一把本机密钥，受管会话继续可用。
- **静默续期被拒归类准确**：静默续期从系统 WebView 采到的 Cookie 被 Coremail API 拒绝（`AUTH_SESSION_API_VERIFY_FAILED`、`AUTH_SESSION_INVALID`、`AUTH_ACCOUNT_MISMATCH`）时归类为 `interactive-required` 并按 5 分钟退避，状态卡提示「无法静默续期，需要重新登录」，不再每分钟按 `refresh-failed` 重试。
- **升级窗口**：2.0.10 支持从 2.0.0 至 2.0.9 同线升级。

## 安装和升级

- **已安装用户**：在「软件更新」面板或终端 `zy-mail update check` 查看可用更新，按结果前往 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases/tag/v2.0.10) 下载对应平台安装包，覆盖安装后重新打开 App；CLI wrapper、Skills 与 DSH 绑定会随 App 启动自动同步，完整重启 DSH / Agent 后加载新版本。
- **首次安装**：从 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases/tag/v2.0.10) 下载对应平台的原生安装包——macOS 选 `Zy-Mail-aarch64.dmg`（Apple Silicon）或 `Zy-Mail-x64.dmg`（Intel）；Windows 选 `Zy-Mail-x64-setup.exe`（纯无外网用 `Zy-Mail-x64-offline-setup.exe`）。下载后按同页 `SHA256SUMS` 或 `latest.json` 核对摘要。Linux 使用 `zymail-2.0.10.tgz`。

已有安装不需卸载，也不要删除 `~/.zymail`。该版本是 v2.x 同线升级，可以一步完成；详见 [升级指南](UPGRADE.md)。
