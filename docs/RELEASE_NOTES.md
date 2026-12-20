# Coremail 版本升级说明（V1.29.0 → V2.0.0）

发布日期：2026-12-20

> **原生安装包状态**：本仓库未配置 Apple 签名与公证凭据，本次 macOS DMG 为未签名构建；Windows NSIS 安装包按既有约定未签名。在 Gatekeeper 或 SmartScreen 受管设备上首次运行可能需要显式放行。

Zy-Mail 2.0 新线正式发布：新增 macOS / Windows 独立原生桌面端，DSH 插件与 CLI 统一接入原生 App；同时完成架构收敛与发布流水线升级，后续版本通过 GitHub Release 三件套资产交付。

## 本次优化与改进

- **原生桌面体验**：独立桌面端使用系统 WebView 完成 Coremail 登录，不需要外部浏览器；提供 macOS 原生应用/编辑/窗口菜单、Dock 重开，以及托盘版本显示、脱敏诊断导出、显示与退出。
- **旧版服务原地接管**：首次启动检测到既有 CLI 后台服务时，可在确认后停止旧服务并原地复用本地邮件库；旧明文 `api-session.json` 不迁移，需重新登录一次。
- **DSH 插件直达原生 App**：面板的打开、登录、审阅草稿和打开邮件动作优先走 desktop-ipc，失败回退 `zy-mail://` Deep Link；未安装原生 App 时直接给出安装引导。
- **统一入口与架构收敛**：CLI 薄入口、按域拆分的命令与 Sidecar 路由，Draft / Pipeline / Mail / Action / Knowledge 按 domain / application / infrastructure 分层；退出独立 WebUI 常驻服务，保留无头一次性审批页。
- **新线三件套交付**：GitHub Release 固定 8 项资产——四件原生安装包（`Zy-Mail-aarch64.dmg`、`Zy-Mail-x64.dmg`、`Zy-Mail-x64-setup.exe`、`Zy-Mail-x64-offline-setup.exe`）、`zymail-2.0.0.tgz`、`dsh-coremail-2.0.0.tgz`、`SHA256SUMS` 和 `latest.json`。
- **升级窗口**：2.0.0 以冻结旧线 1.30.0 为唯一一次性接管来源；1.x 不再新增版本。

## 稳定性与修复

- 原生 WebView 使用仅宿主可访问的本机 API Cookie 完成登录，并收紧三端会话导入与鉴权边界。
- 修复 macOS 系统菜单条件编译与未配置签名身份时的构建路径；桌面 staging 载荷断言零 Playwright，并报告四项体积指标（JS 静态 ≤ 15 MiB）。
- 新增零遗留静态门禁，防止已退役的旧受管层、旧 DSH 内嵌模式与独立 WebUI 服务注册回归。

## 安装和升级

- **首次安装**：从 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases/tag/v2.0.0) 下载对应平台的原生安装包——macOS 选 `Zy-Mail-aarch64.dmg`（Apple Silicon）或 `Zy-Mail-x64.dmg`（Intel）；Windows 选 `Zy-Mail-x64-setup.exe`（纯无外网用 `Zy-Mail-x64-offline-setup.exe`）。下载后按同页 `SHA256SUMS` 或 `latest.json` 核对摘要。CLI / Skills 包为 `zymail-2.0.0.tgz`，DSH 插件包为 `dsh-coremail-2.0.0.tgz`。详见 [安装指南](INSTALL.md)。
- **已安装用户**：可直接安装 2.0.0 原生桌面端并在确认后原地接管旧后台服务与数据；也可在终端使用 `zy-mail update check` 获取候选 ID，再执行 `zy-mail update apply --candidate <candidate_id>`。

升级时安装器会检查本机数据库的实际结构，无需手动寻找桥接包或逐段安装中间版本：能够直接演进的旧版本将一步完成升级；无法直接转换的旧版本会保持原版继续运行，并生成只读快照与 Agent 辅助迁移交接，确保数据安全。详见 [升级指南](UPGRADE.md)。
