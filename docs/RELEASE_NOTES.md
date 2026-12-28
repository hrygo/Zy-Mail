# 小原 Mail 版本更新说明（V2.2.2 → V2.2.3）

发布日期：2026-12-29

> **原生安装包状态**：本仓库未配置 Apple 签名与公证凭据，本次 macOS DMG 为未签名构建；Windows NSIS 安装包按既有约定未签名。在 Gatekeeper 或 SmartScreen 受管设备上首次运行可能需要显式放行。

小原 Mail 2.2.3 完成「今日」「写邮件」「收件箱 · 发件箱 · 草稿箱（Agent 草稿 · 人类 HITL）」「知识」四大核心工作台的深度 UX/UI 打磨、无障碍修复与生命周期闭环。

## 本次优化与改进

- **「今日」工作台**：优化核心分诊闭环与交互体验，打磨卡片层次、空态与键盘焦点衔接。
- **「写邮件」画布**：优化编辑画布密度与浮层边界，修复 Markdown 列表与分隔线快捷转换在 Chromium 中的嵌套问题并完善无障碍支持。
- **收件箱、发件箱与草稿箱（HITL）**：强化 Agent 草稿的人类审阅（HITL）信息架构与状态层级，优化筛选、详情阅读、待核验草稿收口与窄屏响应式布局。
- **「知识」工作台**：打通「合并到…」与已归档条目「恢复」闭环；安全渲染 `<blockquote>` 与 fenced 代码块，提交前自动规范化无引用引用块；引用选取框支持 `Enter` 搜索与自动滚动，补充脏表单关闭保护；消除抽屉重复关闭按钮，策略说明改为单列堆叠；来源抽屉稳定读取时间并支持复制反馈；移除标题占位中的硬编码示例。
- **全局 UI 与无障碍**：修复多轮验收发现的布局裁切、筛选空态残留、错误提示常驻、徽标拉伸与设计令牌问题。
- **升级窗口**：2.2.3 支持从 2.1.0 至 2.2.2 同线升级。

## 安装和升级

- **已安装用户**：在「软件更新」面板或终端 `zy-mail update check` 查看可用更新，按结果前往 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases) 下载 `v2.2.3` 对应平台安装包，覆盖安装后重新打开 App；CLI wrapper、Skills 与 DSH 绑定会随 App 启动自动同步，完整重启 DSH / Agent 后加载新版本。
- **首次安装**：从 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases) 下载 `v2.2.3` 对应平台的原生安装包——macOS 选 `Zy-Mail-aarch64.dmg`（Apple Silicon）或 `Zy-Mail-x64.dmg`（Intel）；Windows 选 `Zy-Mail-x64-setup.exe`（纯无外网用 `Zy-Mail-x64-offline-setup.exe`）。下载后按同页 `SHA256SUMS` 或 `latest.json` 核对摘要。Linux 使用 `zymail-2.2.3.tgz`。

已有安装不需卸载，也不要删除 `~/.zymail`。该版本是 v2.x 同线升级，可以一步完成；详见 [升级指南](UPGRADE.md)。
