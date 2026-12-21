# Coremail 版本升级说明（V2.0.3 → V2.0.4）

发布日期：2026-12-21

> **原生安装包状态**：本仓库未配置 Apple 签名与公证凭据，本次 macOS DMG 为未签名构建；Windows NSIS 安装包按既有约定未签名。在 Gatekeeper 或 SmartScreen 受管设备上首次运行可能需要显式放行。

Zy-Mail 2.0.4 让桌面壳里的 WebUI 真正进入桌面嵌入布局，并把「软件更新」改为基于 GitHub Release `latest.json` 的只读更新发现；dsh-mail 面板回归 1.x 的完整能力并由原生 App 联动。旧线单文件安装器与 npm 发布链正式退役。

## 本次优化与改进

- **桌面壳进入 `embed=desktop` 布局**：桌面壳打开 WebUI 的 303 跳转统一带上 `embed=desktop`（根路径与深链都带）；顶栏获得窗口拖拽区，banner 版本胶囊恢复为纯版本徽章，不再带更新触发按钮。
- **GitHub Release 更新发现**：未配置受管更新渠道（`zy-mail update status` 为 `not_configured`）时，「软件更新」面板与 `zy-mail update check` 读取 GitHub Release 的 `latest.json`，并用同版本 `SHA256SUMS` 校验摘要；展示当前/目标版本、对应平台安装包、Release 链接与 SHA-256。结果缓存 15 分钟，手动「检查更新」绕过缓存；只做只读发现，下载安装请前往 GitHub Releases。
- **dsh-mail 面板回归完整功能**：恢复 1.x 的完整邮件面板（搜索、通知、待审阅草稿、引导与固定动作），与原生 App 联动的入口改走 `desktop-ipc` 或 `zy-mail://` Deep Link；并修复品牌化原生 App 的识别（bundle ID / cli-wrapper 元数据）。
- **安装与发布口径收口**：旧线 `install.sh` / `setup.ps1` 单文件安装器、在线启动器、旧 npm 发布链（build-release / verify-release 等）与受管更新安装入口退役；安装统一走 GitHub Release 的 8 个资产（dmg / exe / tgz + SHA256SUMS + latest.json）。更新请用「软件更新」面板或 `zy-mail update check` 只读发现。
- **升级窗口**：2.0.4 支持从 2.0.0、2.0.1、2.0.2、2.0.3 同线升级。

## 安装和升级

- **已安装用户**：在「软件更新」面板或终端 `zy-mail update check` 查看可用更新，按结果前往 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases/tag/v2.0.4) 下载对应平台安装包，覆盖安装即可升级。
- **首次安装**：从 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases/tag/v2.0.4) 下载对应平台的原生安装包——macOS 选 `Zy-Mail-aarch64.dmg`（Apple Silicon）或 `Zy-Mail-x64.dmg`（Intel）；Windows 选 `Zy-Mail-x64-setup.exe`（纯无外网用 `Zy-Mail-x64-offline-setup.exe`）。下载后按同页 `SHA256SUMS` 或 `latest.json` 核对摘要。Linux 使用 `zymail-2.0.4.tgz`。

已有安装不需卸载，也不要删除 `~/.zymail`。该版本是 v2.x 同线升级，可以一步完成；详见 [升级指南](UPGRADE.md)。
