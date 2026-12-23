# 小原 Mail 原生桌面能力与消息体验优化方案

> **日期**：2026-12-23 · **适用范围**：小原 Mail（Tauri 2 桌面壳 + Rust + Sidecar + WebUI）· **状态**：待实施

基于小原 Mail 现有的 **Tauri 2 桌面壳 + Rust 后端 + Sidecar + WebUI 桥接** 架构（已落地 `contracts/native-notification-v1.schema.json`、`webui/src/utils/nativeNotifications.ts`、`desktop/src-tauri/src/deep_link.rs`、`desktop/src-tauri/src/desktop_preferences.rs`、`desktop/src-tauri/src/lib.rs`、`desktop/src-tauri/src/downloads.rs`），本文给出面向**消息/邮件类原生桌面应用**（对标 Apple Mail / Mimestream / Spark / Slack 桌面端）的完整最佳实践方案。

---

## 一、总体分层架构

```text
[邮件事件源: Sidecar 增量同步 / 草稿审批 / 会话状态]
                    │ (仅传摘要与对象 ID，严禁传正文/凭据)
                    ▼
[策略层: nativeNotifications.ts / Rust NotificationEngine]
  ├─ 前台抑制 (窗口聚焦 + 当前会话已打开 → 不弹横幅)
  ├─ 分级静默 (new_mail / draft_approval / auth_required 弹横幅；sync_completed 静默)
  ├─ 滑动窗口去重 + 同会话 (threadId) 折叠合并
  └─ 免打扰时段 (DND / Focus) 与用户偏好门控
                    │
        ┌───────────┴───────────┐
        ▼                       ▼
[OS 原生通知中心]        [Dock / 任务栏 / 托盘徽标]
  - 点击 → zy-mail://      - 未读/待审批数实时聚合
  - macOS/Win 动作按钮     - 归零自动 clearAppBadge
```

---

## 二、六大核心原生能力与最佳实践

### 1. 消息提醒与通知中心（核心体验）

| 能力项 | 最佳实践标准 | 小原 Mail 落地方式 |
| --- | --- | --- |
| **分级与静默策略** | 不是所有事件都该打断用户 | `new_mail`（P0/P1 高优）、`draft_approval_needed`、`auth_required` 弹系统横幅；`sync_completed` 仅静默更新状态栏与徽标；常规 P2/营销邮件不弹横幅 |
| **会话合并（Thread Grouping）** | 同一邮件往来连来 5 封，通知中心只占 1 条 | 复用 `native-notification-v1` 的 `threadId` 聚合；超过 1 条时标题变为 `"[发件人] 等 N 封新邮件"` |
| **前台抑制（Foreground Suppression）** | 用户正在看该窗口/该邮件时不弹系统横幅 | 通过 Tauri `window.isFocused()` 门控：窗口聚焦且在收件箱时只刷列表与轻提示（`SyncToast`），后台/最小化/托盘驻留时才发 OS 横幅 |
| **隐私与锁屏保护** | 锁屏/共享屏幕不泄露正文与敏感附件 | 契约硬限制 `title <= 80`、`body <= 240`，只展示发件人、主题与单行短摘要；可选提供「锁屏仅显示“收到 1 封新邮件”」隐私开关 |
| **通知点击与冷/热启动直达** | 点通知立刻聚焦窗口并定位到目标邮件 | 复用 `deep_link.rs` 现有 FIFO 冷启动队列与单实例聚焦，映射 `zy-mail://mail/<id>`、`zy-mail://draft/<id>/approve`、`zy-mail://auth/login`（**仅打开审阅页，绝不自动批准/发送**） |
| **去重与节流（Anti-Spam）** | 轮询/重连/唤醒后不连弹重复通知 | 复用 `NotificationDeduplicator`（15s 滑动窗口 + 256 上限淘汰），批量拉取多封新邮件时合并为一条汇总通知 |

### 2. 徽标（Badge）、托盘与菜单栏联动

- **Dock / 任务栏未读数**：在 `desktop/src-tauri/src/lib.rs` 中将 Sidecar 聚合的 `unreadPriority + awaitingApprovalDrafts` 同步到 `app.set_badge_count()`（macOS Dock / Windows 任务栏覆盖图标），提供偏好开关（「徽标仅计高优与待审批 / 计全部未读 / 关闭」）。
- **托盘菜单快捷操作（Menu Bar / System Tray）**：
  - 现有：「显示主窗口」「导出脱敏诊断日志」「安装/续期 `zy-mail` CLI」。
  - 新增：**「立即同步收件箱」「写新邮件」「前往草稿箱（带数量）」「免打扰 1 小时」**，满足消息类应用“不切主窗口也能秒级响应”的习惯。

### 3. 窗口生命周期与 Apple HIG 交互质感

- **单实例与秒开恢复**：关闭主窗口（`CloseRequested`）默认隐藏到托盘驻留（保持后台会话与心跳），点击 Dock（`RunEvent::Reopen`）或托盘瞬间 `show + unminimize + set_focus`。
- **窗口几何状态持久化**：在 `desktop-preferences.json` 中记录主窗口上次宽高、位置与侧栏折叠态（脱离随机 loopback 端口的 `localStorage`）。
- **快捷键体系（全局 + 应用内）**：
  - `⌘N` 写邮件、`⌘K` 全局搜索、`⌘R` 回复、`⌘⇧R` 全部回复、`⌘F` 页内查找、`⌘Enter` 发送/批准确认、`⌘1/2/3` 切换今日/收件/草稿箱。
  - 原生编辑菜单（`Undo/Redo/Cut/Copy/Paste/Select All`）在 macOS `WKWebView` 与 Windows `WebView2` 中保持完整可用。
- **动效与无障碍**：维持 `150–220ms` 阻尼过渡、`scale(0.985)` 按压回弹、键盘 `focus-visible` 焦点环与 `prefers-reduced-motion` 全局降级。

### 4. 原生权限引导与优雅降级

- **首次引导不硬弹权限**：不在冷启动第 1 秒索要系统通知权限；在用户首次登录成功进入工作台或打开「偏好设置 → 通知」时，展示一句话价值说明后再调用 `requestNativeNotificationPermission()`。
- **权限被拒自愈**：检测到系统通知权限为 `denied` 时，在设置页展示状态与「打开系统通知设置」引导，同时自动降级为应用内轻量 `SyncToast` + 徽标提示。

### 5. 邮件附件与原生系统集成

- **附件下载防覆盖与打开**：复用 `desktop/src-tauri/src/downloads.rs` 的 `available_download_destination()` 自动重命名（`invoice (1).pdf`），下载完成后提供「在 Finder / 资源管理器中显示」。
- **外部链接安全隔离**：正文外链一律经 `tauri-plugin-opener` 交由系统默认浏览器打开，不在主 WebView 内导航跳转；`mailto:` 可选关联唤起小原 Mail 写信页。
- **钥匙串与异常自愈**：当系统钥匙串降级为仅内存/本机密钥文件模式时，给出非阻塞顶部提示条并保留「重试授权」「导出脱敏诊断日志」。

### 6. 品牌与安全红线（不可破）

- **展示名统一为「小原 Mail」**，窗口标题、通知来源名、托盘 Tooltip、关于页全部走 `brand::DISPLAY_NAME` / `BRAND_DISPLAY_NAME`。
- **技术标识永久冻结**：`zy-mail` CLI、`zy-mail://`、`com.zymail.desktop`、`~/.zymail` 不动。
- **安全边界**：通知负载、Deep Link、托盘菜单与 IPC 事件均**不携带**邮件正文、附件内容、密码、Cookie、SID 或自动发送指令。

---

## 三、分期落地路线（低风险、可验证）

| 阶段 | 范围 | 产出与验收 |
| --- | --- | --- |
| **P1（接线闭环）** | 前端接通现有能力 | 将 `dispatchNativeNotification()`、`NotificationDeduplicator` 与 `setAppBadgeCount()` 接入 `App.tsx` 的同步完成/新邮件/草稿待审批回调；清理 `StandaloneDesktopStatusBanner` 等组件硬编码品牌名到 `BRAND_DISPLAY_NAME` |
| **P2（原生壳增强）** | Rust `desktop/src-tauri/` | 增加托盘动态未读计数与快捷菜单（「写邮件」「草稿箱」「免打扰 1 小时」）、Dock 徽标同步命令 `set_badge_count`、窗口位置/大小持久化到 `desktop-preferences.json` |
| **P3（系统深度集成）** | 真机验收（macOS + Windows） | 核验权限引导、锁屏隐私摘要、通知点击冷/热启动直达 `zy-mail://mail/<id>`、附件下载显示在目录中、钥匙串降级提示与诊断导出 |
