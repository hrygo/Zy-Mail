# Coremail 版本升级说明（V2.0.1 → V2.0.2）

发布日期：2026-12-20

> **原生安装包状态**：本仓库未配置 Apple 签名与公证凭据，本次 macOS DMG 为未签名构建；Windows NSIS 安装包按既有约定未签名。在 Gatekeeper 或 SmartScreen 受管设备上首次运行可能需要显式放行。

Zy-Mail 2.0.2 修复了 2.0.1 桌面端首次登录的一个阻断问题：欢迎表单保存公开邮箱配置时被 Tauri 能力白名单拒绝，导致无法打开 Coremail 登录窗口。

## 本次优化与改进

- **修复桌面首次登录无法打开 Coremail 登录窗口**：2.0.1 的欢迎表单调用 `save_public_product_profile` 保存公开邮箱配置时返回 `Command save_public_product_profile not allowed by ACL`。现已把该命令加入本地 main 窗口能力白名单与 loopback WebUI 运行时能力白名单，首次登录填写邮箱账号后可以正常打开 Coremail 登录窗口。
- **补齐 ACL 回归测试**：新增一致性测试，`build.rs` 注册的每条 Tauri 命令都必须同时出现在 `capabilities/default.json` 和 `WEBUI_REMOTE_PERMISSIONS` 中。
- **升级窗口**：2.0.2 支持从 2.0.0、2.0.1 升级。

## 安装和升级

- **已安装用户**：在 Zy-Mail 工作台点击左上角版本号打开「软件更新」面板即可更新；也可在终端使用 `zy-mail update check` 获取候选 ID，再执行 `zy-mail update apply --candidate <candidate_id>`。如果 2.0.1 的欢迎表单被 ACL 拒绝、无法进入工作台，请直接从 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases/tag/v2.0.2) 下载 2.0.2 安装包覆盖安装。
- **首次安装**：从 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases/tag/v2.0.2) 下载对应平台的原生安装包——macOS 选 `Zy-Mail-aarch64.dmg`（Apple Silicon）或 `Zy-Mail-x64.dmg`（Intel）；Windows 选 `Zy-Mail-x64-setup.exe`（纯无外网用 `Zy-Mail-x64-offline-setup.exe`）。下载后按同页 `SHA256SUMS` 或 `latest.json` 核对摘要。

升级时安装器会检查本机数据库的实际结构，无需手动寻找桥接包或逐段安装中间版本：能够直接演进的旧版本将一步完成升级；无法直接转换的旧版本会保持原版继续运行，并生成只读快照与 Agent 辅助迁移交接，确保数据安全。详见 [升级指南](UPGRADE.md)。
