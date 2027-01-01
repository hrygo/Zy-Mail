# 小原 Mail 版本更新说明（V2.5.0 → V2.6.0）

发布日期：2027-01-01

> **原生安装包状态**：本仓库未配置 Apple 签名与公证凭据，本次 macOS DMG 为未签名构建；Windows NSIS 安装包按既有约定未签名。在 Gatekeeper 或 SmartScreen 受管设备上首次运行可能需要显式放行。

小原 Mail 2.6.0 全面统一全站按钮与基础组件体系（表单、开关、浮层、徽章、等宽键帽、空状态与提示卡），并加固叠层弹窗焦点捕获、热键路由、高对比度模式与双主题对比度表现。

## 本次优化与改进

- **全站按钮 UI/UX 与交互规范统一**：全量 11 个视图与子页面统一按钮层级、尺寸令牌与 8 套 `28px` 分段控件；禁用态移除整块泛白并改用高可读语义色；触控端统一 `44px` 最小热区并完善 `prefers-reduced-motion` 与高对比模式支持。
- **基础组件体系统一**：落地 `<Switch>`、`<Kbd>`、`<EmptyState>`、`<Callout>` 与增强 `<StatusBadge>` 原语，统一表单控件、弹窗/抽屉/灯箱（`16px` 圆角、滚动隔离）、等宽键帽与联系人胶囊的视觉与无障碍行为。
- **焦点管理、热键与对比度修复**：修复原生 Top-Layer `<dialog>` 与抽屉叠层时的 `Escape`/`Tab` 竞争和焦点抢夺；修复命令面板失焦后的 `⌘K` 关闭回退；消除焦点环裁切、高对比度下撤销键帽失边框、联系人头额外空隙与窄屏分页裁切；确保 Light/Dark 双主题表单边框与文本对比度达标。
- **升级窗口**：2.6.0 支持从 2.5.0 同线升级（清理超出窗口的 2.4.x 目录条目）。

## 安装和升级

- **已安装用户**：在「软件更新」面板或终端 `zy-mail update check` 查看可用更新，按结果前往 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases) 下载 `v2.6.0` 对应平台安装包，覆盖安装后重新打开 App；CLI wrapper、Skills 与 DSH 绑定会随 App 启动自动同步，完整重启 DSH / Agent 后加载新版本。
- **首次安装**：从 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases) 下载 `v2.6.0` 对应平台的原生安装包——macOS 选 `Zy-Mail-aarch64.dmg`（Apple Silicon）或 `Zy-Mail-x64.dmg`（Intel）；Windows 选 `Zy-Mail-x64-setup.exe`（纯无外网用 `Zy-Mail-x64-offline-setup.exe`）。下载后按同页 `SHA256SUMS` 或 `latest.json` 核对摘要。Linux 使用 `zymail-2.6.0.tgz`。

已有安装不需卸载，也不要删除 `~/.zymail`。该版本是 v2.x 同线升级，可以一步完成；详见 [升级指南](UPGRADE.md)。
