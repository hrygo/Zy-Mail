# 小原 Mail 原生桌面能力与 AI 消息联动优化方案

> **日期**：2026-12-23 · **适用范围**：小原 Mail（Tauri 2 桌面壳 + Rust + Sidecar + WebUI + `dsh-mail`）· **状态**：待实施（已通过方案审查修订）

本方案面向**小原 Mail**（CLI 与内部技术名 `zy-mail`）的跨平台原生桌面能力建设，结合 **Apple（macOS HIG）最佳实践**、**Windows 原生桌面最佳实践**、**消息/邮件类应用最佳实践**以及本项目的核心差异化定位——**「外部 Agent（DSH / Codex / Claude Code）的本地邮件数据平面 + 人工受控审批面」**，给出可直接落地的架构设计与分期实施计划。

---

## 一、设计原则与不可破边界

1. **后台可靠性由 Rust 主进程兜底，不依赖隐藏态 WebView**：主窗口关闭后隐藏至托盘（`window.hide()`），macOS App Nap / WebKit 节流与 Windows WebView2 后台挂起会暂停前端定时器。后台事件消费、通知决策、去重、风暴折叠与徽标同步必须由 **Sidecar → Rust 主进程** 直接驱动；WebUI 仅负责前台状态投影与偏好设置。
2. **安全与审批红线不可突破**：
   - 系统通知、Deep Link（`zy-mail://`）、托盘菜单与 IPC 负载**严禁携带**邮件正文、附件内容、密码、Cookie、SID 或自动发送指令。
   - **OS 通知快捷按钮严禁提供「直接批准发送」**：草稿批准必须在小原 Mail 原生 App 的受保护审阅界面由人工核对后点击放行，防止锁屏或误触绕过审批。
3. **品牌与技术标识严格解耦**：
   - 用户可见展示名统一为 **「小原 Mail」**（`brand::DISPLAY_NAME` / `BRAND_DISPLAY_NAME`）。
   - 技术标识永久冻结：`zy-mail` CLI、`zy-mail://` Scheme、`com.zymail.desktop` Bundle ID、`com.zymail.desktop.kek` Keychain Service、`~/.zymail` 数据根、`dsh-coremail` / `dsh-mail`。
4. **零管理员权限与离线兼容**：Windows NSIS `currentUser` 安装与协议注册严格限定在 `HKCU\Software\Classes`，禁止触碰 `HKLM`。

---

## 二、总体分层架构

```text
[邮件与 AI 事件源: Sidecar (Node) / DSH (dsh-mail) / desktop_integration.rs]
  ├─ 增量同步完成 & 新邮件摘要 (仅 messageId / threadId / priority / sender / subject)
  ├─ 草稿待人工审批 (draftId / subject / recipientSummary / expiresAt)
  ├─ 会话失效 / 钥匙串降级 (auth_required / keychain_degraded)
  └─ 本机 AI 接入健康态 (CLI_WRAPPER_CONFLICT / DSH_PROFILE_BUSY / SIDECAR_VERSION_MISMATCH)
                    │  (loopback SSE / desktop-ipc，零正文、零凭据)
                    ▼
[Rust 原生事件与策略引擎: desktop/src-tauri/src/notifications.rs & badge.rs]
  ├─ 前台抑制: window.is_focused() && 当前视图匹配 → 仅交 WebUI 轻提示 (SyncToast)
  ├─ 分级与专注模式:
  │    • draft_approval_needed / auth_required → 强提醒 (macOS TimeSensitive)
  │    • new_mail (仅 P0/P1 高优)              → 常规提醒 (macOS Active)
  │    • sync_completed / P2 普通邮件          → 静默（仅刷新列表与徽标）
  ├─ 去重与休眠风暴折叠:
  │    • 15s 滑动窗口去重 (按 category + threadId + action + targetId)
  │    • 同会话 (threadId) 折叠合并
  │    • 休眠唤醒/批量拉取 > 3 封高优 → 折叠为 1 条汇总通知，点击直达 zy-mail://view/today
  ├─ 免打扰门控: dnd_until_epoch_ms 生效期间抑制非 auth_required 横幅
  └─ 已读/已审撤回: 邮件已读或草稿已处理时，按 identifier 主动撤回 OS 通知中心残留条目
                    │
        ┌───────────┼───────────────────┐
        ▼           ▼                   ▼
[OS 原生通知]  [BadgeService]     [系统托盘 / 菜单栏]
macOS: UNUser  macOS: Dock 计数    动态未读/待审计数
Win: Toast+    Win: Overlay Icon   快捷动作 + AI 健康点
AUMID 协议激活 (1..9 / 9+ / 红点)  + 免打扰 1 小时
        │
        └─ 点击通知 → zy-mail:// 路由 → deep_link.rs (冷/热启动 FIFO + 单实例聚焦)
```

---

## 三、四大维度最佳实践设计

### 1. 消息类应用原生体验（核心闭环）

| 能力项 | 设计标准 | 落地规则 |
| --- | --- | --- |
| **分级与静默** | 避免通知疲劳，高价值事件必达 | `draft_approval_needed`、`auth_required`、`new_mail`（P0/P1）发 OS 横幅；`sync_completed` 与 P2 邮件默认静默，仅更新状态与徽标 |
| **会话合并与风暴折叠** | 笔记本合盖唤醒拉取 50 封不轰炸 | 同一 `threadId` 合并为 1 条；单次增量批次中 P0/P1 新邮件超过 3 封时，强制折叠为 1 条汇总通知（`"收到 N 封高优邮件"`），点击跳转 `zy-mail://view/today` |
| **前台抑制** | 正在看当前窗口时不重复弹窗 | Rust 侧校验 `main_window.is_focused()`：聚焦时跳过 OS 横幅，改为向 WebUI 发射事件由 `SyncToast` 轻提示 |
| **已读/已审撤回** | 处理完的事项不残留在通知中心 | 当 Sidecar 上报邮件已读或草稿已批准/驳回时，Rust 调用 OS 通知撤回接口移除对应 `threadId` / `draftId` 通知 |
| **锁屏隐私保护** | 共享屏幕或锁屏不泄露内容 | 契约硬限制 `title <= 80`、`body <= 240`，绝不输出正文与附件内容；支持 `notification_privacy_mode`（`summary` 显示发件人与主题；`minimal` 仅显示「收到 1 封新邮件」） |
| **权限优雅引导** | 不在冷启动第 1 秒硬弹权限框 | 首次登录成功进入工作台或打开偏好设置时，用一句话说明价值后再触发授权；权限为 `denied` 时设置页显示状态、提供「打开系统通知设置」入口并自动降级为应用内 `SyncToast` + 徽标 |
| **离线与异常托盘态** | 后台故障可感知、不打断 | 断网、Coremail 会话过期或钥匙串降级时，托盘图标切换灰态/告警点并在菜单首行展示状态与一键恢复动作 |

### 2. Apple（macOS）原生最佳实践

- **通知点击与 Focus 分级**：
  - 通过 Rust 侧 macOS 桥接（`UNUserNotificationCenter` / `UNUserNotificationCenterDelegate`）注册通知响应代理，点击通知直接将 `userInfo.deepLink` 投递进 `deep_link.rs` 现有 FIFO 队列与单实例聚焦逻辑（复用冷/热启动路径）。
  - 通知中断级别映射：`draft_approval_needed` / `auth_required` → `UNNotificationInterruptionLevelTimeSensitive`；`new_mail` → `Active`；`sync_completed` → 不发横幅。
  - **未签名构建约束与降级**：当前仓库未配置 Apple Developer 签名与公证（ad-hoc 构建）。若 `UNUserNotificationCenter` 在未签名环境下不可用或权限漂移，自动降级为 `tauri-plugin-notification` 基础发送 + Dock 徽标 + 应用内提示，并在诊断日志记录 `NOTIFICATION_UNSIGNED_FALLBACK`，不阻塞主流程。
- **Dock 徽标与窗口质感**：
  - 徽标通过 `Window::set_badge_count(Option<i64>)` 实时同步，归零传 `None`。
  - 支持 `titleBarStyle: "Overlay"` 与交通灯安全区留白、系统深色模式同步（防启动白屏闪烁）、隐藏驻留时维持合理 App Nap 行为以免 Sidecar 心跳被过度挂起。
  - 保持 `RunEvent::Reopen` 点击 Dock 图标瞬间恢复主窗口；保留完整原生编辑菜单（`⌘C/V/X/Z/A`）。

### 3. Windows 原生最佳实践

- **Toast 通知与协议激活**：
  - NSIS `currentUser` 安装器在 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\小原 Mail.lnk` 写入固定 AUMID `com.zymail.desktop`（与 `tauri.conf.json` `identifier` 一致）。
  - Toast XML 显式声明 `activationType="protocol"` 与 `launch="zy-mail://mail/<id>"`（或 `draft/<id>/approve`、`auth/login`、`view/today`），点击通知由 Windows 直接唤起单实例 `tauri-plugin-single-instance` 并交由 `deep_link.rs` 路由。
  - `zy-mail://` 与可选 `mailto:` 注册严格写入 `HKCU\Software\Classes`，零管理员权限。
- **任务栏未读覆盖图标（Overlay Icon）**：
  - 因 Windows 不支持 `set_badge_count`，Rust `BadgeService` 的 Windows 实现使用 `Window::set_overlay_icon(Option<Image>)`，预置透明背景高 DPI 圆形数字位图（`1`–`9`、`9+` 及纯红点状态），未读归零时传 `None` 清除。
- **多屏坐标防丢失与深色标题栏**：
  - 启动恢复窗口位置时，先遍历 `window.available_monitors()` 校验持久化坐标是否落在任一可见监视器工作区内（至少 100×80px 可见）；若外接屏已断开导致坐标越界，自动回退为居中默认尺寸（`1280×840`）。
  - 随系统主题同步 `DWMWA_USE_IMMERSIVE_DARK_MODE`，避免深色模式下出现亮白原生标题栏。

### 4. AI 原生应用联动（本项目核心差异化）

- **草稿人工审批（Human-in-the-Loop）专属闭环**：
  - 外部 Agent（DSH / Codex / Claude Code）调用 `zy-mail draft preview` 后进入等待批准态，Sidecar 立即推送 `draft_approval_needed` 事件。
  - 桌面端发出高优提醒（标题：`"草稿待人工审阅批准"`，副标题：主题，摘要：收件人概览），点击直达 `zy-mail://draft/<draftId>/approve` 受保护审阅页。
  - 审批临近过期时发出一次温和提醒；用户在 App 内点击「批准由 Agent 发送」后，自动撤回对应 OS 通知并在界面给出明确回执提示（引导返回原 Agent 会话继续 `zy-mail draft send`）。
- **DSH（`dsh-mail`）双端协同防重**：
  - DSH 邮件胶囊与原生 App 消费同一份未读与待审批数据源，保证徽标数字一致。
  - 从 DSH 点击「前往审批」/「打开邮件」（`desktop-ipc` 或 `zy-mail://`）后，Rust 侧将对应 `threadId`/`draftId` 标记为近期已处理（15s 防抖），避免同一动作前后再弹系统通知。
- **本机 AI 接入健康态（`desktop_integration.rs`）托盘暴露**：
  - 将 `DesktopIntegrationStatus`（CLI wrapper、宿主 Skills、`dsh-mail` 插件绑定）状态接入托盘菜单：
    - 正常态：菜单显示 `本机 AI 接入：已就绪`。
    - 异常态（`CLI_WRAPPER_CONFLICT`、`DSH_PROFILE_BUSY`、`SIDECAR_VERSION_MISMATCH`）：托盘菜单高亮告警项并提供一键 **「重新检查本机 AI 接入」** 与 **「导出脱敏诊断日志」**。

---

## Detailed Implementation Plan

### 阶段 1（P1）：数据契约、偏好模型与 Rust 事件总线基础

1. **扩展 `desktop/src-tauri/src/desktop_preferences.rs`**（严格向后兼容旧 JSON，所有新字段加 `#[serde(default)]`）：
   - `badge_mode: BadgeMode`（`PriorityAndApprovals` 默认 | `AllUnread` | `Off`）
   - `notification_privacy_mode: NotificationPrivacyMode`（`Summary` 默认 | `Minimal`）
   - `dnd_until_epoch_ms: Option<u64>`（免打扰截止时间戳）
   - `window_bounds: Option<WindowBounds>`（`x`, `y`, `width`, `height`, `maximized`）
2. **新增 Tauri IPC Commands（`desktop/src-tauri/src/commands.rs` + `build.rs` + `capabilities/default.json`）**：
   - `set_badge_mode(mode)` / `set_notification_privacy_mode(mode)` / `set_dnd_until(epoch_ms: Option<u64>)`
   - `sync_desktop_badge(unread_priority: u32, unread_total: u32, awaiting_approvals: u32)`（由 Sidecar 或前台状态同步触发）
   - `dismiss_native_notifications(keys: Vec<String>)`（邮件已读/草稿已审时撤回对应 OS 通知）
   - `reveal_downloaded_file(path: String)`（校验路径位于用户下载目录内后调用系统文件管理器高亮显示）
3. **清理 WebUI 硬编码品牌名**：
   - 将 `StandaloneDesktopStatusBanner.tsx`、`OnboardingModal.tsx`、`SoftwareUpdateModal.tsx` 中剩余硬编码 `"Zy-Mail"` 统一改为读取 `webui/src/brand.ts` 的 `BRAND_DISPLAY_NAME`。
4. **单测与门禁**：
   - `cargo test` 覆盖旧版 `desktop-preferences.json` 反序列化兼容、多屏坐标越界回退、DND 门控与风暴折叠策略。
   - `npm run test:webui && npm run typecheck && npm run scan:sensitive && npm run check:imports`。

### 阶段 2（P2）：Rust 跨平台通知、徽标、托盘与后台事件消费

1. **新增 `desktop/src-tauri/src/badge.rs`**：
   - 定义 `BadgeService` trait，计算有效徽标数（按 `badge_mode` 与 `dnd` 规则）。
   - `#[cfg(target_os = "macos")]` 调用 `main_window.set_badge_count(...)`。
   - `#[cfg(target_os = "windows")]` 嵌入 `1..9`、`9+`、红点 PNG 覆盖图并调用 `main_window.set_overlay_icon(...)`。
2. **新增 `desktop/src-tauri/src/notifications.rs`**：
   - 将 `contracts/native-notification-v1.schema.json` 校验、15s 滑动窗口去重、`threadId` 合并、单批 > 3 封高优风暴折叠与前台聚焦抑制（`window.is_focused()`）在 Rust 侧实现为纯逻辑核心（可 100% 跨平台 `cargo test`）。
   - 平台发送适配层：
     - macOS：绑定 `UNUserNotificationCenter` 点击代理路由至 `deep_link::accept_url`，并在未签名异常时安全降级。
     - Windows：使用固定 AUMID `com.zymail.desktop` 发送带 `activationType="protocol" launch="zy-mail://..."` 的 Toast 通知。
   - 实现已读/已审撤回（按 `threadId` / `draftId` 移除残留通知）。
3. **Sidecar → Rust 后台事件订阅**：
   - Sidecar 增量同步、草稿待审批、会话失效事件通过现有 loopback / `desktop-ipc` 通道推送轻量事件（不含正文与凭据）到 Rust 主进程，确保窗口隐藏驻留托盘时事件零延迟、不丢提醒。
4. **增强系统托盘菜单（`desktop/src-tauri/src/lib.rs`）**：
   - 菜单结构：
     - `打开小原 Mail`（带未读/待审计数副文）
     - `写新邮件`（路由 `zy-mail://view/compose`）
     - `草稿箱（N 待审批）`（路由 `zy-mail://view/mail-drafts`）
     - `立即同步收件箱`
     - 分隔线
     - `免打扰 1 小时` / `取消免打扰`（动态切换）
     - `本机 AI 接入：<状态>` → 子项：`重新检查本机 AI 接入`
     - `导出脱敏诊断日志`
     - `退出小原 Mail`
5. **窗口几何持久化与多屏安全恢复**：
   - 主窗口 `Moved` / `Resized` 事件防抖（500ms）写入 `desktop-preferences.json`；启动创建主窗口时校验监视器工作区，越界自动居中。

### 阶段 3（P3）：macOS + Windows 真机验收与回滚边界

| 验收项 | macOS 验收标准 | Windows 验收标准 |
| --- | --- | --- |
| **后台隐藏态提醒** | 关闭主窗口驻留托盘 10 分钟后，新 P0 邮件与草稿待审批 10 秒内弹出通知 | 关闭主窗口驻留托盘后，Toast 通知携带正确应用名「小原 Mail」准时到达 |
| **通知点击直达** | 冷/热启动点击通知聚焦主窗口并定位到目标邮件或草稿审阅页（不自动发送） | 点击 Toast 通过 `zy-mail://` 唤起单实例窗口并定位目标页 |
| **风暴折叠与去重** | 休眠唤醒一次拉取 10 封高优邮件仅弹 1 条汇总通知，点击跳 Today | 同左 |
| **徽标与撤回** | Dock 数字与未读高优+待审批一致；读完/批完后数字归零且残留通知撤回 | 任务栏覆盖图标随 `1..9` / `9+` / 清除准确切换 |
| **多屏与主题** | 拔掉外接屏重启不越界；暗色模式无启动白屏闪烁 | 拔掉外接屏重启自动居中；Win11 深色标题栏同步 |
| **DSH 与 AI 联动** | DSH 胶囊与 App 计数一致；`DSH_PROFILE_BUSY` 在托盘可见并可一键重试 | NSIS `currentUser` 零管理员权限完成安装与协议注册 |
| **安全与脱敏** | 锁屏/通知中心无正文泄露；诊断导出无 `sid`/`cookie`/`token`/`sessionKey` | 同左 |

**回滚与降级边界**：
- 所有新增能力均受 `desktop-preferences.json` 开关门控；任一平台原生通知或覆盖图标 API 失败时仅记录脱敏告警并自动降级为应用内 `SyncToast`，绝不影响收发邮件、草稿审批或 Sidecar 稳定性。
- `contracts/native-notification-v1.schema.json` 与 `contracts/deep-link-v1.schema.json` 保持向后兼容，不破坏既有 `zy-mail` CLI、DSH 插件或 `v2.x` 升级窗口。
