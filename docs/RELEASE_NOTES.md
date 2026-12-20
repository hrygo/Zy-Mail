# Coremail 版本升级说明（V2.0.2 → V2.0.3）

发布日期：2026-12-20

> **原生安装包状态**：本仓库未配置 Apple 签名与公证凭据，本次 macOS DMG 为未签名构建；Windows NSIS 安装包按既有约定未签名。在 Gatekeeper 或 SmartScreen 受管设备上首次运行可能需要显式放行。

Zy-Mail 2.0.3 修复了桌面端每次启动都重新弹出「Zy-Mail 职场办公上手指南」的问题：现在完成或跳过指南后会跨启动记住。

## 本次优化与改进

- **上手指南不再每次启动都弹出**：桌面壳每次启动都会换一个随机本机端口，页面来源（origin）变化导致保存在 localStorage 的已读标记失效。现在桌面端会在 `desktop-preferences.json` 中记录 `onboarding_completed`，点击「跳过指南」、右上角关闭、Esc 或走完最后一步后，下次启动不再弹出；旧偏好文件缺少该字段时按「未完成」处理。浏览器 WebUI 行为不变。
- **升级窗口**：2.0.3 支持从 2.0.0、2.0.1、2.0.2 同线升级。

## 安装和升级

- **已安装用户**：在 Zy-Mail 工作台点击左上角版本号打开「软件更新」面板即可更新；也可在终端使用 `zy-mail update check` 获取候选 ID，再执行 `zy-mail update apply --candidate <candidate_id>`。
- **首次安装**：从 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases/tag/v2.0.3) 下载对应平台的原生安装包——macOS 选 `Zy-Mail-aarch64.dmg`（Apple Silicon）或 `Zy-Mail-x64.dmg`（Intel）；Windows 选 `Zy-Mail-x64-setup.exe`（纯无外网用 `Zy-Mail-x64-offline-setup.exe`）。下载后按同页 `SHA256SUMS` 或 `latest.json` 核对摘要。

升级时安装器会检查本机数据库的实际结构，无需手动寻找桥接包或逐段安装中间版本：能够直接演进的旧版本将一步完成升级；无法直接转换的旧版本会保持原版继续运行，并生成只读快照与 Agent 辅助迁移交接，确保数据安全。详见 [升级指南](UPGRADE.md)。
