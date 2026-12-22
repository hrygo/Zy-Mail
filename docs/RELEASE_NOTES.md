# Coremail 版本升级说明（V2.0.8 → V2.0.9）

发布日期：2026-12-22

> **原生安装包状态**：本仓库未配置 Apple 签名与公证凭据，本次 macOS DMG 为未签名构建；Windows NSIS 安装包按既有约定未签名。在 Gatekeeper 或 SmartScreen 受管设备上首次运行可能需要显式放行。

Zy-Mail 2.0.9 修复了更新 App 后需要重新登录、以及邮件能同步却显示登录状态不正确的问题，并让后台增量同步不再被会话探活失败阻塞。

## 本次优化与改进

- **更新后保留登录状态**：系统钥匙串拒绝访问（未签名构建更新后常见）时，桌面壳改用仅当前用户可读（`0600`）的本机 KEK 文件持久化同一把 32 字节密钥，受管会话仍以 AES-256-GCM 密文保存，不再退化为纯内存会话。
- **会话单一真源**：受管加密会话保存时同步写入 `0600` 的 CLI 明文镜像；受管密文缺失或无法解密时回退读取仍然有效的镜像会话；Sidecar 派生的同步子进程继承运行时握手，直接读写同一份受管会话。
- **静默续期可用**：App 启动时把已保存会话的 Cookie（含 HttpOnly `Coremail.sid`）注入系统 WebView 的 Cookie 存储；AuthBroker 返回 `409 AUTH_INTERACTIVE_REQUIRED` 时归类为需要交互登录并按 5 分钟退避，不再每分钟按 `refresh-failed` 重试。
- **后台同步不被会话探活阻塞**：调度器在会话探活失败时仍按到期时间执行增量收件/发件同步；通讯簿同步仍要求有效会话。
- **状态更准确**：缺少 `next_run_at` 的历史同步记录按 `last_success_at` 判定过期；状态卡区分「后台将重试」与「需要重新登录（无法静默续期）」。
- **升级窗口**：2.0.9 支持从 2.0.0 至 2.0.8 同线升级。

## 安装和升级

- **已安装用户**：在「软件更新」面板或终端 `zy-mail update check` 查看可用更新，按结果前往 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases/tag/v2.0.9) 下载对应平台安装包，覆盖安装后重新打开 App；CLI wrapper、Skills 与 DSH 绑定会随 App 启动自动同步，完整重启 DSH / Agent 后加载新版本。
- **首次安装**：从 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases/tag/v2.0.9) 下载对应平台的原生安装包——macOS 选 `Zy-Mail-aarch64.dmg`（Apple Silicon）或 `Zy-Mail-x64.dmg`（Intel）；Windows 选 `Zy-Mail-x64-setup.exe`（纯无外网用 `Zy-Mail-x64-offline-setup.exe`）。下载后按同页 `SHA256SUMS` 或 `latest.json` 核对摘要。Linux 使用 `zymail-2.0.9.tgz`。

已有安装不需卸载，也不要删除 `~/.zymail`。该版本是 v2.x 同线升级，可以一步完成；详见 [升级指南](UPGRADE.md)。
