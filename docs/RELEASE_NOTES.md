# Coremail 版本升级说明（V2.0.0 → V2.0.1）

发布日期：2026-12-20

> **原生安装包状态**：本仓库未配置 Apple 签名与公证凭据，本次 macOS DMG 为未签名构建；Windows NSIS 安装包按既有约定未签名。在 Gatekeeper 或 SmartScreen 受管设备上首次运行可能需要显式放行。

Zy-Mail 2.0.1 为首次登录的办公用户带来内置邮箱配置：邮件服务器地址与邮箱后缀由发布构建内置，只需填写邮箱账号即可进入 Coremail 登录流程。

## 本次优化与改进

- **桌面首装内置邮件服务器地址与邮箱后缀**：发布构建内置固定的 Webmail 地址与邮箱后缀。首次登录欢迎表单不再显示服务器地址输入框；邮箱输入框只填写账号本地部分，`@后缀` 固定显示并自动拼接，随后进入 Coremail 登录流程。
- **公开构建保持原流程**：未配置内置值的公开源码构建，仍显示 Webmail 地址与完整邮箱账号两个输入框。
- **升级窗口**：2.0.1 支持从 2.0.0 升级。

## 安装和升级

- **已安装用户**：在 Zy-Mail 工作台点击左上角版本号打开「软件更新」面板即可更新；也可在终端使用 `zy-mail update check` 获取候选 ID，再执行 `zy-mail update apply --candidate <candidate_id>`。
- **首次安装**：从 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases/tag/v2.0.1) 下载对应平台的原生安装包——macOS 选 `Zy-Mail-aarch64.dmg`（Apple Silicon）或 `Zy-Mail-x64.dmg`（Intel）；Windows 选 `Zy-Mail-x64-setup.exe`（纯无外网用 `Zy-Mail-x64-offline-setup.exe`）。下载后按同页 `SHA256SUMS` 或 `latest.json` 核对摘要。CLI / Skills 包为 `zymail-2.0.1.tgz`，DSH 插件包为 `dsh-coremail-2.0.1.tgz`。详见 [安装指南](INSTALL.md)。

升级时安装器会检查本机数据库的实际结构，无需手动寻找桥接包或逐段安装中间版本：能够直接演进的旧版本将一步完成升级；无法直接转换的旧版本会保持原版继续运行，并生成只读快照与 Agent 辅助迁移交接，确保数据安全。详见 [升级指南](UPGRADE.md)。
