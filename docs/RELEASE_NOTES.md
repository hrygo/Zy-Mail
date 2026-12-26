# 小原 Mail 版本更新说明（V2.0.11 → V2.1.0）

发布日期：2026-12-26

> **原生安装包状态**：本仓库未配置 Apple 签名与公证凭据，本次 macOS DMG 为未签名构建；Windows NSIS 安装包按既有约定未签名。在 Gatekeeper 或 SmartScreen 受管设备上首次运行可能需要显式放行。

小原 Mail 2.1.0 正式启用「小原 Mail」品牌，并为原生桌面端补齐通知、角标、托盘、偏好设置与后台事件推送，同时完成 WebUI 桌面响应式精修与撰写发送修复。

## 本次优化与改进

- **品牌升级为「小原 Mail」**：公开品牌配置、桌面 App 显示名、`dsh-mail` 插件名称与文案、WebUI 产品文案统一为「小原 Mail」；内部包名、命令与数据目录保持兼容，已有安装与数据不受影响。
- **原生通知与角标**：新增原生通知引擎与跨平台应用角标，按未读、待审批等状态更新；WebUI 可读取偏好并在支持范围内触发通知。
- **托盘与后台事件**：托盘展示未读、待审批、免打扰与本机 AI 状态并提供快捷动作；后台事件流经桌面桥接实时推送到 WebUI，并接通 DSH 相关动作。
- **偏好设置与窗口体验**：新增桌面偏好设置（角标、隐私、免打扰、窗口位置等）及 WebUI 偏好控制面板；跨显示器恢复窗口位置与尺寸；修复 macOS Dock 图标留白与启动、Windows 构建问题。
- **会话与同步**：静默认证在会话过期时通过隐藏 WebView 自动续期；同步失败在界面明确反馈并可重试；首次配置自动初始化默认收件人策略；sidecar 内置 doctor 辅助入口。
- **撰写与发送**：发送失败时展示明确错误提示与重试引导；修复收件人选择器失焦吞掉首次点击的问题；单击或快捷键发送前先落盘未保存编辑并校验待定收件人。
- **WebUI 桌面体验**：针对 960×640 至 1440px+ 的桌面窗口优化各模块响应式布局、滚动与工具栏行为；移除顶栏全局搜索以外的搜索框。
- **升级窗口**：2.1.0 支持从 2.0.0 至 2.0.11 同线升级。

## 安装和升级

- **已安装用户**：在「软件更新」面板或终端 `zy-mail update check` 查看可用更新，按结果前往 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases/tag/v2.1.0) 下载对应平台安装包，覆盖安装后重新打开 App；CLI wrapper、Skills 与 DSH 绑定会随 App 启动自动同步，完整重启 DSH / Agent 后加载新版本。
- **首次安装**：从 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases/tag/v2.1.0) 下载对应平台的原生安装包——macOS 选 `Zy-Mail-aarch64.dmg`（Apple Silicon）或 `Zy-Mail-x64.dmg`（Intel）；Windows 选 `Zy-Mail-x64-setup.exe`（纯无外网用 `Zy-Mail-x64-offline-setup.exe`）。下载后按同页 `SHA256SUMS` 或 `latest.json` 核对摘要。Linux 使用 `zymail-2.1.0.tgz`。

已有安装不需卸载，也不要删除 `~/.zymail`。该版本是 v2.x 同线升级，可以一步完成；详见 [升级指南](UPGRADE.md)。
