# 小原 Mail 版本更新说明（V2.2.5 → V2.3.0）

发布日期：2026-12-30

> **原生安装包状态**：本仓库未配置 Apple 签名与公证凭据，本次 macOS DMG 为未签名构建；Windows NSIS 安装包按既有约定未签名。在 Gatekeeper 或 SmartScreen 受管设备上首次运行可能需要显式放行。

小原 Mail 2.3.0 完成桌面端 Sprint 1–10 视觉与原生能力收口：补齐 `desktop-ipc-v1` 全量 7/7 原生控制能力与 macOS 菜单/单色模板托盘，落地深色模式、`⌘K` 命令面板、全列表右键菜单、悬浮批量岛及知识顶栏净化等核心体验升级。

## 本次优化与改进

- **原生桌面壳与 `desktop-ipc-v1`**：补齐 `desktop-ipc-v1` 全量 7/7 能力与失焦重绘防御；新增 macOS 原生菜单快捷键（含邮件 / 今日 / 帮助菜单）、单色模板托盘图标（含异常状态区分）及内嵌全页偏好设置。
- **今日工作台与联动抽屉**：修复今日模块溢出与口径缺陷，落地 A+B 联动抽屉、发件人头像与语义色条，视觉层级更清晰。
- **深色模式与快捷交互**：完善深色模式与对比度收口，精简邮件头并统一语义优先级标签；新增 `⌘K` 命令面板；收口 `Escape` 退栈隔离与快捷键文档。
- **列表、会话与审批精修**：新增悬浮批量操作岛、线程折叠、线程底部快回、推迟菜单定位优化、受保护收件人前置预警、审批预检条与搜索令牌栏；行动项支持依据抽屉回复与倒计时撤销胶囊；全列表支持右键菜单并改用 Portal 防裁切。
- **知识工作台与搜索**：知识历史抽屉互斥、顶栏降噪净化，增强搜索结果高亮展示。
- **跨平台稳定性**：修复 Windows `clippy` 对 macOS 专属辅助符号的 `dead_code` 门控问题。
- **升级窗口**：2.3.0 支持从 2.2.0 至 2.2.5 同线升级。

## 安装和升级

- **已安装用户**：在「软件更新」面板或终端 `zy-mail update check` 查看可用更新，按结果前往 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases) 下载 `v2.3.0` 对应平台安装包，覆盖安装后重新打开 App；CLI wrapper、Skills 与 DSH 绑定会随 App 启动自动同步，完整重启 DSH / Agent 后加载新版本。
- **首次安装**：从 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases) 下载 `v2.3.0` 对应平台的原生安装包——macOS 选 `Zy-Mail-aarch64.dmg`（Apple Silicon）或 `Zy-Mail-x64.dmg`（Intel）；Windows 选 `Zy-Mail-x64-setup.exe`（纯无外网用 `Zy-Mail-x64-offline-setup.exe`）。下载后按同页 `SHA256SUMS` 或 `latest.json` 核对摘要。Linux 使用 `zymail-2.3.0.tgz`。

已有安装不需卸载，也不要删除 `~/.zymail`。该版本是 v2.x 同线升级，可以一步完成；详见 [升级指南](UPGRADE.md)。
