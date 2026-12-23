# 小原 Mail 原生桌面能力 — 详细实施手册与依赖规划（团队执行版）

> **母方案**：[`2026-12-23-native-desktop-messaging-capabilities-plan.md`](2026-12-23-native-desktop-messaging-capabilities-plan.md)（PR #97）
> **关联跟踪**：Issue #98（P1 底座）、Issue #99（P2 Rust 核心引擎）、Issue #100（P3 双端真机验收）、Issue #91（路线 B 品牌收尾）
> **适用对象**：前端 / Node / Rust 实施工程师与测试人员。按本手册编号顺序执行，**不要跳步、不要私自改契约字段名**。

---

## 一、先看懂命名规则（严禁改错）

动手前先核对这张表。**左边可以给用户看，右边是冻结技术标识，任何时候都不允许改名**：

| 类别 | 允许改 / 必须统一为 | 永久冻结（严禁修改） |
| --- | --- | --- |
| 产品展示名（窗口标题、通知来源、托盘、文案） | `小原 Mail`（Rust 用 `crate::brand::DISPLAY_NAME`，前端用 `BRAND_DISPLAY_NAME`） | — |
| 命令行与协议 | — | `zy-mail`、`zy-mail://` |
| 包名 / 插件 ID / Bundle ID | — | `zymail`、`dsh-coremail`、`dsh-mail`、`com.zymail.desktop` |
| 钥匙串与数据目录 | — | `com.zymail.desktop.kek`、`~/.zymail`、`ZYMAIL_HOME` |
| 旧服务迁移探测名 | — | `com.zymail.webui.plist`、`com.zymail.webui`、`"Zy-Mail WebUI"` |

---

## 二、新人防踩坑 7 条铁律（提交 PR 前逐条核对）

1. **新增 Tauri IPC 命令必须「四处同步」**：只要在 `desktop/src-tauri/src/commands.rs` 新增一个 `#[tauri::command]` 函数，必须同步修改另外 3 个文件，漏掉任何一处前端调用都会直接报错 `Command not allowed`：
   - `desktop/src-tauri/src/commands.rs`（定义函数）
   - `desktop/src-tauri/src/lib.rs`（在 `tauri::generate_handler![...]` 里注册）
   - `desktop/src-tauri/build.rs`（在 `AppManifest::new().commands(&[...])` 数组里加命令名字符串）
   - `desktop/src-tauri/capabilities/default.json`（在 `permissions` 数组里加 `"allow-<命令名把下划线换连字符>"`，例如 `set_badge_mode` → `"allow-set-badge-mode"`）
2. **偏好结构体新字段必须加 `#[serde(default)]`**：老用户的 `desktop-preferences.json` 里没有新字段；不加 `#[serde(default)]` 会导致升级后配置读取失败并重置用户设置。
3. **Windows 没有 `set_badge_count`**：macOS Dock 徽标用 `window.set_badge_count(...)`；Windows 必须用 `window.set_overlay_icon(...)`（贴数字小图标），必须用 `#[cfg(target_os = "macos")]` 和 `#[cfg(target_os = "windows")]` 隔离，不能混调。
4. **绝对安全红线（零正文、零凭据、零自动发送）**：
   - 通知标题限 80 字、正文摘要限 240 字；**严禁**把邮件正文、附件内容、密码、Cookie、SID、Token 放进通知、Deep Link、IPC 或日志。
   - **OS 通知快捷按钮严禁提供「直接批准发送」**，草稿批准只能在小原 Mail 原生 App 审阅页由人工点击完成。
5. **路径安全必须 `canonicalize` 防穿越**：`reveal_downloaded_file(path)` 必须先把 `path` 和用户 `Downloads` 目录都 `canonicalize()`，确认 `canonical_path.starts_with(&canonical_downloads)` 后才能打开，否则返回错误。
6. **严禁在 `main` 分支直接写代码**：每张任务卡开独立分支和独立 `git worktree`；不要把临时文件、截图或 `.DS_Store` 提交进仓库。
7. **本地门禁全绿才能提 PR**：每次提交前，必须运行对应任务卡列出的验证命令并确认退出码为 0。

---

## 三、总体依赖关系与 4 波次排期

### 3.1 依赖拓扑与合入顺序

| 波次 | 任务卡 | 所属 Issue | 前置依赖（必须先合并） | 是否可并行 | 推荐负责角色 | 分支命名 |
| --- | --- | --- | --- | --- | --- | --- |
| **Wave 0**（已起草） | **T01** 偏好模型扩展 | #98 | 无 | 串行起点 | Rust | `feat/desktop-p1-preferences-and-brand`（PR #101） |
| **Wave 1**（P1 底座） | **T02** 6 个 IPC 契约登记与最小权限 | #98 | 依赖 **T01**（同 PR #101 追加） | 与 T03 串行或同 PR | Rust | `feat/desktop-p1-preferences-and-brand`（PR #101） |
| **Wave 1**（P1 底座） | **T03** 前端 `hostSurface.ts` 桥接 + #91 品牌收尾 | #98 / #91 | 依赖 **T02** 签名定稿 | 可与 T02 同步开发 | WebUI | `feat/desktop-p1-preferences-and-brand`（PR #101） |
| **Wave 2A**（P2 纯逻辑，可 3 人并行） | **T04** 跨平台徽标引擎 `badge.rs` | #99 | **PR #101 合入 `main`** | **可与 T05/T06 并行** | Rust A | `feat/desktop-p2-badge-service` |
| **Wave 2A**（P2 纯逻辑，可 3 人并行） | **T05** 通知策略核心 + 双平台适配 `notifications.rs` | #99 | **PR #101 合入 `main`** | **可与 T04/T06 并行** | Rust B | `feat/desktop-p2-notification-engine` |
| **Wave 2A**（P2 纯逻辑，可 3 人并行） | **T06** 窗口多屏恢复 + 深色标题栏 `window_state.rs` | #99 | **PR #101 合入 `main`** | **可与 T04/T05 并行** | Rust C | `feat/desktop-p2-window-state` |
| **Wave 2B**（P2 接线整合） | **T07** Sidecar 轻量事件推送 + Rust 后台订阅 + DSH 防重 | #99 | 依赖 **T04、T05 合入 `main`** | 可与 T08 并行 | Node + Rust | `feat/desktop-p2-background-events` |
| **Wave 2B**（P2 接线整合） | **T08** 托盘菜单增强 + AI 接入健康态联动 | #99 | 依赖 **T04、T05 合入 `main`** | 可与 T07 并行 | Rust | `feat/desktop-p2-tray-ai-health` |
| **Wave 2B**（P2 前端设置页） | **T09** 前端偏好设置 UI（徽标/隐私/免打扰/权限引导） | #99 | 依赖 **T03、T07 合入 `main`** | 独立前端 PR | WebUI | `feat/desktop-p2-webui-preferences` |
| **Wave 3**（P3 真机验收） | **T10** macOS + Windows 隔离真机全量验收（V1–V8） | #100 | **T04–T09 全部合入 `main`** | 串行收官 | QA + Rust | 验收证据回填 Issue #100 |

### 3.2 为什么必须按这个顺序拆？
- **先合 PR #101（T01–T03）**：把配置文件结构（`DesktopPreferences`）和 6 个 IPC 命令名钉死在 `main` 上。
- **再并行 Wave 2A（T04 / T05 / T06）**：三个新 Rust 模块互不修改对方文件，零冲突，3 个人可以同时写完并各自跑通 `cargo test`。
- **最后整合 Wave 2B（T07 / T08 / T09）**：把纯逻辑模块接到 `lib.rs` 托盘、Sidecar 事件流和 WebUI 设置页。

---

## 四、任务卡手把手执行剧本（T01 – T10）

### T01：偏好模型扩展（已完成提交至 PR #101）
- **状态**：已完成（Commit `ffdf9866`）。
- **改动文件**：`desktop/src-tauri/src/desktop_preferences.rs`。
- **已落地类型**：`BadgeMode`、`NotificationPrivacyMode`、`WindowBounds`、`DesktopPreferences` 新增 4 个带 `#[serde(default)]` 字段、`DesktopPreferencesState::is_dnd_active(now_ms)`。

---

### T02：登记 6 个 Rust IPC 命令与权限（追加至 PR #101）
- **前置依赖**：T01。
- **改动文件（严格 4 个，缺一不可）**：
  1. `desktop/src-tauri/src/commands.rs`
  2. `desktop/src-tauri/src/lib.rs`
  3. `desktop/src-tauri/build.rs`
  4. `desktop/src-tauri/capabilities/default.json`

#### 精确实现步骤
1. 在 `desktop/src-tauri/src/commands.rs` 顶部 `use crate::desktop_preferences::{...};` 中引入 `BadgeMode`、`NotificationPrivacyMode`。
2. 在 `commands.rs` 中新增以下 6 个命令函数：
   - `set_badge_mode(prefs: State<'_, DesktopPreferencesState>, mode: BadgeMode) -> Result<DesktopPreferences, String>`：加锁修改 `guard.badge_mode = mode`，调用 `prefs.persist(&updated)` 返回 `Ok(updated)`。
   - `set_notification_privacy_mode(prefs: State<'_, DesktopPreferencesState>, mode: NotificationPrivacyMode) -> Result<DesktopPreferences, String>`：同上。
   - `set_dnd_until(prefs: State<'_, DesktopPreferencesState>, epoch_ms: Option<u64>) -> Result<DesktopPreferences, String>`：若 `Some(v)` 且 `v == 0` 则归一化为 `None`；写入并持久化返回。
   - `sync_desktop_badge(prefs: State<'_, DesktopPreferencesState>, unread_priority: u32, unread_total: u32, awaiting_approvals: u32) -> Result<Option<u32>, String>`：P1 先按 `badge_mode` 计算有效数字（`Off` → `None`，`PriorityAndApprovals` → `unread_priority + awaiting_approvals`，`AllUnread` → `unread_total + awaiting_approvals`，归零返回 `None`，上限 `9999`）；P2 再接入 OS 渲染。
   - `dismiss_native_notifications(keys: Vec<String>) -> Result<usize, String>`：校验 `keys.len() <= 64`，每个 key 仅允许 ASCII 字母/数字/`._-` 且长度 `1..=128`（非法返回 `Err("INVALID_NOTIFICATION_KEY")`）；P1 返回 `Ok(0)`，P2 接入 OS 撤回。
   - `reveal_downloaded_file(app: AppHandle, path: String) -> Result<(), String>`：
     - 调用 `app.path().download_dir()` 获取用户下载目录并 `fs::canonicalize`。
     - 对入参 `PathBuf::from(&path)` 做 `fs::canonicalize`。
     - 若 `!canonical_target.starts_with(&canonical_downloads)`，返回 `Err("DOWNLOAD_PATH_OUT_OF_BOUNDS".into())`。
     - 校验通过后调用 `tauri_plugin_opener::reveal_item_in_dir(&canonical_target)`。
3. 在 `desktop/src-tauri/src/lib.rs` 的 `.invoke_handler(tauri::generate_handler![...])` 中追加这 6 个函数名。
4. 在 `desktop/src-tauri/build.rs` 的 `AppManifest::new().commands(&[...])` 中追加这 6 个命令名字符串。
5. 在 `desktop/src-tauri/capabilities/default.json` 的 `permissions` 数组中追加：
   - `"allow-set-badge-mode"`
   - `"allow-set-notification-privacy-mode"`
   - `"allow-set-dnd-until"`
   - `"allow-sync-desktop-badge"`
   - `"allow-dismiss-native-notifications"`
   - `"allow-reveal-downloaded-file"`

#### 必写单测（写在 `commands.rs` 的 `#[cfg(test)] mod tests`）
- `dismiss_native_notifications` 拒绝含空格、`../` 或超过 128 字符的 key。
- 路径校验辅助函数 `validate_path_within_dir(target, downloads)` 拒绝目录外文件与 `..` 路径穿越，放行目录内真实文件。
- `compute_badge_count` 覆盖 `Off`、`PriorityAndApprovals`、`AllUnread`、0 值归 `None`、超过 9999 截断。

#### 本地验证命令
```bash
cargo clippy --manifest-path desktop/src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path desktop/src-tauri/Cargo.toml
```

---

### T03：前端 `hostSurface.ts` 桥接类型同步 + #91 品牌收尾（追加至 PR #101）
- **前置依赖**：T02 签名确定。
- **改动文件**：
  1. `webui/src/utils/hostSurface.ts`
  2. `webui/src/utils/__tests__/hostSurface.test.ts`（或现有对应测试文件）
  3. `docs/product_guide.html`（按 `npm run docs:build` 或仓库文档构建脚本重新生成，若触发二进制哈希检查则同步白名单）

#### 精确实现步骤
1. 在 `webui/src/utils/hostSurface.ts` 的 `DesktopPreferences` 接口中新增可选字段：
   - `badge_mode?: "priority_and_approvals" | "all_unread" | "off";`
   - `notification_privacy_mode?: "summary" | "minimal";`
   - `dnd_until_epoch_ms?: number | null;`
   - `window_bounds?: { x: number; y: number; width: number; height: number; maximized?: boolean } | null;`
2. 新增薄封装函数（全部通过现有 `invokeDesktopCommand` 调用，在 `browser-cli` 下自动返回 `null` 不发 IPC）：
   - `setDesktopBadgeMode(mode, surfaceOverride?)`
   - `setDesktopNotificationPrivacyMode(mode, surfaceOverride?)`
   - `setDesktopDndUntil(epochMs, surfaceOverride?)`
   - `syncDesktopBadge(counts, surfaceOverride?)`
   - `dismissNativeNotifications(keys, surfaceOverride?)`
   - `revealDownloadedFile(path, surfaceOverride?)`
3. 跑一次全局检查确认 `webui/src/` 不再有非 CLI/非 URL 的硬编码 `"Zy-Mail"` 展示名：
   ```bash
   grep -rn "Zy-Mail" webui/src/ || true
   ```
4. 本地验证：
   ```bash
   npm run test:webui && npm run typecheck && npm run check:imports && npm run scan:sensitive
   ```
5. PR #101 CI 全绿合并后，关闭 Issue **#98** 与 **#91**。

---

### T04：跨平台徽标引擎 `desktop/src-tauri/src/badge.rs`（Wave 2A，可并行）
- **前置依赖**：PR #101 已合入 `main`。
- **改动文件**：
  1. 新增 `desktop/src-tauri/src/badge.rs`
  2. 新增 Windows 覆盖图标静态资产 `desktop/src-tauri/icons/badges/{1..9,9plus,dot}.png`（32×32 透明底高 DPI 红底白字圆形图标）
  3. 修改 `desktop/src-tauri/src/lib.rs`（声明 `pub mod badge;`）
  4. 修改 `desktop/src-tauri/src/commands.rs`（`sync_desktop_badge` 改为调用 `badge::apply_badge`）

#### 精确实现步骤
1. 把 T02 中 `compute_badge_count` 迁入 `badge.rs` 作为唯一纯逻辑真相源。
2. 定义 `pub trait BadgeBackend { fn apply(&self, count: Option<u32>) -> Result<(), String>; }`。
3. macOS 实现（`#[cfg(target_os = "macos")]`）：获取主窗口 `app.get_webview_window("main")`，调用 `window.set_badge_count(count.map(i64::from))`。
4. Windows 实现（`#[cfg(target_os = "windows")]`）：
   - `None` → `window.set_overlay_icon(None)`
   - `Some(1..=9)` → `include_bytes!("../icons/badges/<n>.png")` 解码为 `tauri::image::Image` 并调用 `window.set_overlay_icon(Some(img))`
   - `Some(10..)` → 使用 `9plus.png`
5. 失败降级：OS API 返回错误时仅 `tracing::warn!`，绝不 `unwrap()` 或 panic。

#### 本地验证命令
```bash
cargo clippy --manifest-path desktop/src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path desktop/src-tauri/Cargo.toml badge
```

---

### T05：Rust 原生通知引擎 `desktop/src-tauri/src/notifications.rs`（Wave 2A，可并行）
- **前置依赖**：PR #101 已合入 `main`。
- **改动文件**：
  1. 新增 `desktop/src-tauri/src/notifications.rs`
  2. 修改 `desktop/src-tauri/src/lib.rs`（声明 `pub mod notifications;` 并注册 `NotificationEngineState` 到 `.manage(...)`）
  3. 修改 `desktop/src-tauri/src/commands.rs`（`dismiss_native_notifications` 接入引擎撤回方法）

#### 精确实现步骤
1. **纯逻辑层（不依赖 OS API，100% 跨平台单测）**：
   - 结构体 `NotificationEvent`：字段对齐 `contracts/native-notification-v1.schema.json`（`category`、`title`、`subtitle`、`body`、`thread_id`、`deep_link`）。
   - `PolicyContext`：`notifications_enabled: bool`、`window_focused: bool`、`dnd_active: bool`、`privacy_mode: NotificationPrivacyMode`、`now_ms: u64`。
   - `NotificationPolicyEngine`（内含 `HashMap<String, u64>` 15s 去重表，上限 256 条自动淘汰过期键）：
     - `evaluate_batch(events: Vec<NotificationEvent>, ctx: &PolicyContext) -> Vec<DispatchDecision>`：
       1. `notifications_enabled == false` → 全部抑制。
       2. `dnd_active == true` → 仅保留 `auth_required`，其余抑制。
       3. `window_focused == true` → 返回 `Decision::InAppToast`（前台轻提示），不发 OS 横幅。
       4. 过滤 `sync_completed`（静默不发横幅）。
       5. **风暴折叠**：本批 `new_mail` 超过 3 条时，合并为 1 条汇总通知（`title = "小原 Mail"`，`body = "收到 N 封高优邮件"`，`deep_link = "zy-mail://view/today"`）。
       6. 同 `thread_id` 合并为 1 条。
       7. `privacy_mode == Minimal` → 覆盖 `title = "小原 Mail"`、`body = "收到新邮件"` 或 `"有待审阅草稿"`（隐藏发件人与主题）。
       8. 长度硬截断：`title <= 80` 字符、`body <= 240` 字符（按 `chars().take(...)`，避免切碎中文 UTF-8 字节导致 panic！）。
       9. 校验 `deep_link` 必须通过 `crate::deep_link::parse_deep_link(&deep_link)` 白名单校验。
2. **平台发送与点击适配层**：
   - **macOS**：优先通过 `UNUserNotificationCenter` 发送，将 `deep_link` 写入 `userInfo`；代理回调 `didReceiveNotificationResponse` 调用 `crate::deep_link::accept_url(app, &url)`；`draft_approval_needed` / `auth_required` 设 `TimeSensitive`。若未签名 ad-hoc 环境初始化失败，自动降级为 `tauri-plugin-notification` 发送并打一条脱敏日志 `NOTIFICATION_UNSIGNED_FALLBACK`。
   - **Windows**：确保 NSIS `currentUser` 快捷方式带固定 AUMID `com.zymail.desktop`；Toast XML 使用 `activationType="protocol"` 与 `launch="zy-mail://..."`，严禁添加「批准发送」快捷按钮。
3. **撤回方法**：`dismiss(keys: &[String])` 在 macOS 调用 `removeDeliveredNotificationsWithIdentifiers`，在 Windows 调用 `ToastNotificationManagerCompat` 按 `tag` 移除。

#### 必写单测
- 中文截断不 panic（含 emoji 与多字节中文）。
- 15s 去重窗口命中与超时放行。
- 单批 4 封高优新邮件自动折叠为 1 条并指向 `zy-mail://view/today`。
- `dnd_active = true` 时屏蔽 `new_mail` 但放行 `auth_required`。
- `privacy_mode = Minimal` 时输出中不含原始发件人和主题。
- `window_focused = true` 时只返回 `InAppToast`。

#### 本地验证命令
```bash
cargo clippy --manifest-path desktop/src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path desktop/src-tauri/Cargo.toml notifications
```

---

### T06：窗口几何持久化、多屏防丢失与深色标题栏 `desktop/src-tauri/src/window_state.rs`（Wave 2A，可并行）
- **前置依赖**：PR #101 已合入 `main`。
- **改动文件**：
  1. 新增 `desktop/src-tauri/src/window_state.rs`
  2. 修改 `desktop/src-tauri/src/lib.rs`（在创建主窗口与 `on_window_event` 中接入）

#### 精确实现步骤
1. 纯函数 `sanitize_bounds(saved: WindowBounds, monitors: &[MonitorRect]) -> Option<WindowBounds>`：
   - 检查 `saved` 与任一监视器工作区的交集宽 `>= 100` 且高 `>= 80`，且 `width >= 960`、`height >= 640`。
   - 若满足则原样返回；若外接屏已断开导致无交集，返回 `None`（调用方回退默认居中 `1280×840`）。
2. 在 `lib.rs` 的 `on_window_event` 监听 `WindowEvent::Moved` / `WindowEvent::Resized`：使用 500ms 防抖将最新 `WindowBounds` 写入 `DesktopPreferencesState`（注意：窗口最小化或隐藏时不覆盖坐标）。
3. Windows 11 深色标题栏：在 `#[cfg(target_os = "windows")]` 下同步系统主题，确保深色模式标题栏不变白。

#### 本地验证命令
```bash
cargo test --manifest-path desktop/src-tauri/Cargo.toml window_state
```

---

### T07：Sidecar 轻量事件推送 + Rust 后台订阅 + DSH 防重（Wave 2B）
- **前置依赖**：T04、T05 已合入 `main`。
- **改动文件**：
  1. `src/webui/`（Sidecar 本地 HTTP 服务新增轻量事件流端点或复用现有 SSE，仅发送无正文/无凭据的摘要 JSON）
  2. `desktop/src-tauri/src/sidecar.rs` / `desktop/src-tauri/src/ipc_server.rs`（Rust 主进程订阅事件流并转发给 `notifications.rs` 和 `badge.rs`；收到 DSH `draft_open_review` 时写 15s 防重并撤回残留通知）
- **严格校验**：
  - 每次修改 `src/` 后，必须跑 `npm run verify:upgrade-window` 与 `npm run check:imports`。
  - 单元测试断言事件 JSON 中**不包含** `html_body`、`text_body`、`sid`、`cookie`、`token`。

---

### T08：系统托盘菜单增强与 AI 接入健康态（Wave 2B）
- **前置依赖**：T04、T05 已合入 `main`（可与 T07 并行）。
- **改动文件**：`desktop/src-tauri/src/lib.rs`（必要时抽离 `desktop/src-tauri/src/tray.rs` 保持 `lib.rs` 精简）。
- **精确菜单项**：
  1. `打开小原 Mail`（动态附加未读/待审计数）
  2. `写新邮件`（调用 `deep_link::accept_url(app, "zy-mail://view/compose")`）
  3. `草稿箱（M 待审批）`（调用 `deep_link::accept_url(app, "zy-mail://view/mail-drafts")`）
  4. `立即同步收件箱`
  5. 分隔线
  6. `免打扰 1 小时` / `取消免打扰`（写入 `dnd_until_epoch_ms = now + 3_600_000` 或 `None` 并刷新菜单文字）
  7. `本机 AI 接入：<已就绪 / 需处理>`（读取 `desktop_integration::read_status_file`）+ `重新检查本机 AI 接入`
  8. `导出脱敏诊断日志`
  9. `退出小原 Mail`

---

### T09：WebUI 偏好设置 UI（Wave 2B）
- **前置依赖**：T03、T07 已合入 `main`。
- **改动文件**：`webui/src/components/OnboardingModal.tsx`（或设置抽屉）、对应 Vitest 单测。
- **精确功能**：
  - 仅在 `surface === "standalone-desktop"` 显示，浏览器模式不渲染、不发 IPC。
  - 提供 3 个下拉/开关：
    1. 徽标计数模式（高优与待审批 / 全部未读 / 关闭）
    2. 通知隐私模式（显示发件人与主题 / 锁屏极简隐藏）
    3. 系统通知权限状态展示（若为 `denied`，显示引导文案并降级为应用内提示）
  - 附件下载完成提示增加「在文件夹中显示」按钮，调用 `revealDownloadedFile(path)`。

---

### T10：macOS + Windows 双端真机验收（Wave 3，Issue #100）
- **前置依赖**：T04–T09 全部合入 `main`。
- **执行方式**：严格按 Issue **#100** 的 **V1–V8 验收矩阵**逐项勾选执行。
- **清理红线**：macOS 删除临时 `ZYMAIL_HOME`；Windows 必须在 Parallels 一次性克隆中验收，结束后停止并删除当次克隆，严禁留常驻虚拟机。

---

## 五、统一 PR 提交前自查清单（团队贴在 PR 描述里）

```markdown
- [ ] 已在独立 git worktree 与独立分支开发，未直接修改 main
- [ ] 对外展示名全部使用 `小原 Mail` / `BRAND_DISPLAY_NAME` / `brand::DISPLAY_NAME`，未修改任何冻结技术标识
- [ ] 若新增 Tauri IPC 命令，已同步更新 commands.rs / lib.rs / build.rs / capabilities/default.json 四处
- [ ] 若修改 DesktopPreferences，新字段均带 `#[serde(default)]` 且已通过旧版 JSON 兼容单测
- [ ] 通知、Deep Link、IPC 与日志中零邮件正文、零附件内容、零凭据/Cookie/SID
- [ ] 本地门禁全部通过（cargo clippy + cargo test + npm run test:webui + npm run typecheck + npm run scan:sensitive）
```
