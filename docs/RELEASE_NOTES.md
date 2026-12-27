# 小原 Mail 版本更新说明（V2.1.0 → V2.1.1）

发布日期：2026-12-27

> **原生安装包状态**：本仓库未配置 Apple 签名与公证凭据，本次 macOS DMG 为未签名构建；Windows NSIS 安装包按既有约定未签名。在 Gatekeeper 或 SmartScreen 受管设备上首次运行可能需要显式放行。

小原 Mail 2.1.1 重点打磨原生桌面外壳融合与全应用单行响应式体验，同时重构草稿确认页并完善待核验草稿的收口处置。

## 本次优化与改进

- **原生桌面外壳融合**：macOS 原生红绿灯融入顶栏，Windows 改为无边框单层融合与原生比例窗口控制按钮，消除双层标题栏与边缘缝隙，提升桌面端整体一致性。
- **全应用单行响应式工具栏**：统一今日聚焦、收发件箱、邮件详情、草稿箱、行动项、知识工作台与优先级规则的容器查询单行布局，在 960×640 最小窗口到宽屏下均保持单行渐进精简，不再折行或静默裁切。
- **草稿确认页体验重构**：将草稿审阅页整理为状态聚焦卡、邮件内容卡、白话 AI 发信请求卡与固定底部操作栏，以日常办公语言替代底层技术标签，审阅与批准更直观。
- **待核验草稿收口修复**：完善 `sent_unverified` 草稿的核验与处置流程，避免投递结果未确认时卡住草稿列表或误触发重复发送。
- **升级窗口**：2.1.1 支持从 2.0.0 至 2.1.0 同线升级。

## 安装和升级

- **已安装用户**：在「软件更新」面板或终端 `zy-mail update check` 查看可用更新，按结果前往 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases) 下载 `v2.1.1` 对应平台安装包，覆盖安装后重新打开 App；CLI wrapper、Skills 与 DSH 绑定会随 App 启动自动同步，完整重启 DSH / Agent 后加载新版本。
- **首次安装**：从 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases) 下载 `v2.1.1` 对应平台的原生安装包——macOS 选 `Zy-Mail-aarch64.dmg`（Apple Silicon）或 `Zy-Mail-x64.dmg`（Intel）；Windows 选 `Zy-Mail-x64-setup.exe`（纯无外网用 `Zy-Mail-x64-offline-setup.exe`）。下载后按同页 `SHA256SUMS` 或 `latest.json` 核对摘要。Linux 使用 `zymail-2.1.1.tgz`。

已有安装不需卸载，也不要删除 `~/.zymail`。该版本是 v2.x 同线升级，可以一步完成；详见 [升级指南](UPGRADE.md)。
