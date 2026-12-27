# Zy-Mail 原生桌面外壳融合与全应用单行响应式优化方案

- **日期**：2026-12-27
- **适用范围**：`desktop`（Tauri v2：macOS >= 12.0、Windows 10/11）、`web`、`dsh` 嵌入模式
- **前置约束**：Rust MSRV `1.80`、复用已有 `windows-sys = "0.59"`、保持 `web`/`dsh` 零回归、保持 `native-webview-effects.test.ts` 与 `responsive-layout.test.ts` 契约

---

## 一、背景与核心目标

当前桌面客户端与 WebUI 存在两类集中影响质感与可用性的问题：

1. **桌面外壳原生感不足**：
   - 窗口仍使用系统默认外置标题栏，与 WebUI 内的 `.zymail-header` 形成“双层顶栏”。
   - `html[data-embed="desktop"] .app-shell-root` 存在 `8px` 外边距与外间隙（`--shell-desktop-outer-padding` / `--shell-desktop-outer-gap`），且 `.zymail-header` 采用圆角、边框、阴影的悬浮卡片样式，导致上、左、右边缘出现明显缝隙与“套娃感”。
2. **全应用工具栏在小屏下折行或静默裁切**：
   - 不止今日聚焦（`.today-command-bar`）在 `@container (max-width: 979px)` 强制折成双行，收件箱/发件箱、邮件详情、草稿箱、行动项、知识工作台及优先级规则均存在依赖 `flex-wrap: wrap` 折行或横向滚动静默裁切的问题。
   - 在最小窗口（`960×640`）和中等窗口（`960–1200px`）下，主工作区工具栏高度膨胀、信息密度失衡。

本方案确立两项核心目标：

- **原生融合**：在 macOS（Overlay 原生红绿灯融合）与 Windows（**方案 A**：无边框单层融合 + 原生比例 Fluent 窗口控制按钮 + DWM 分层边框/圆角/阴影 + Windows 11 Snap Layout）上实现贴边一体化的原生桌面外壳。
- **单行响应式**：在全应用范围内废除工具栏折成双行的退化布局，建立统一的「`@container` 容器查询 + 四级渐进精简」单行响应式体系。

---

## 二、原生桌面外壳融合方案（Native Chrome Fusion）

### 2.1 架构选型对比与最终决策

| 维度 | 备选：全高侧边栏 + 分段统一工具栏（Apple Mail / Arc） | **选定：通栏贴边统一标题栏 + 零外边距分栏（VS Code / Slack / Notion / Outlook）** |
| --- | --- | --- |
| 全局搜索与同步定位 | 全局搜索跨视图存在，需在不同视图顶部重复布局或跨栏对齐 | 全局搜索、状态与同步天然归属顶层通栏，结构最清晰 |
| `<= 1100px` 侧栏自动收起 | 侧栏收起至 `52px`，小于 macOS 红绿灯 `78px` 安全区，必然冲突 | 顶栏通栏占位，侧栏在下方自由切换 `168px` / `52px`，零冲突 |
| macOS + Windows 统一性 | 双平台顶栏分界线差异大，维护成本高 | 仅左右安全区与控制按钮位置差异，DOM 结构完全一致 |
| `desktop` / `web` / `dsh` 同构 | 需要条件渲染不同壳层结构 | 通过 `html[data-embed="desktop"]` + `data-desktop-platform` 纯属性切换，零回归 |

**结论**：采用 **通栏贴边统一标题栏 + 零外边距分栏（Hairline 分隔）** 架构。

### 2.2 桌面端视觉去“套娃感”规范

仅在 `html[data-embed="desktop"]` 生效（`web` 与 `dsh` 模式保持现有样式）：

1. **外边距归零**：
   - `--shell-desktop-outer-padding: 0px`
   - `--shell-desktop-outer-gap: 0px`
2. **顶栏去卡片化**：
   - `.zymail-header` 移除 `border-radius`、`box-shadow` 与四周外边框，改为全宽贴边通栏（高度 `44px–48px`），底部仅保留 `1px solid var(--shell-border)` 分隔线。
3. **主工作区分栏贴边**：
   - 侧边栏、列表栏、详情栏去除悬浮外圆角与外间距，统一以 `1px` hairline 分割线衔接，消除上、左、右所有间隙。
4. **原生拖拽与防误选**：
   - 顶栏空白区域绑定 `data-tauri-drag-region`，交互控件（输入框、按钮、下拉菜单）保持 `pointer-events: auto` 且不拦截点击；
   - 保留 `WebkitUserSelect: "none"` 及 `native-webview-effects.test.ts` 中对字面量 `-webkit-backdrop-filter: blur(...)` 的契约要求。

### 2.3 macOS 原生融合详细设计

1. **Tauri 窗口配置（`desktop/src-tauri/`）**：
   - 启用 `TitleBarStyle::Overlay` 与 `hiddenTitle: true`。
   - 配置 `trafficLightPosition`（基线 `x: 16, y: 22`，按 `44–48px` 顶栏高度做像素级垂直居中校准）。
   - WebUI 侧沿用 `tokens.css` 已预置的 `--desktop-traffic-light-left-clearance: 78px`，在 `html[data-embed="desktop"][data-desktop-platform="macos"]` 下为 `.zymail-header` 左侧注入 `78px` 安全区留白。
2. **规避 Tauri v2 `set_title` 重置红绿灯缺陷**：
   - 现状：`desktop/src-tauri/src/lib.rs` 在 `WebviewWindowBuilder::from_config(...).build()?` 之后调用了 `window.set_title(brand::DISPLAY_NAME)`。
   - 已知问题：Tauri v2 在 macOS 上执行 post-build `set_title` 会导致 `trafficLightPosition` 复位（`tauri#13044`）。
   - 修复：在 `.build()` 之前通过 builder 设置标题，并移除 macOS 下的 post-build `set_title` 调用。
3. **全屏与失焦态自适应**：
   - 监听 Tauri 窗口全屏事件（`isFullscreen`），进入原生全屏时红绿灯自动隐藏，前端同步将左侧 `78px` 安全区归零，避免顶栏左侧出现空白洞；退出全屏时恢复。
   - 监听窗口焦点事件（`focused`），窗口失焦时降低顶栏前景文字/图标不透明度，贴合 macOS 原生非活跃窗口反馈。

### 2.4 Windows 方案 A（无边框单层融合与“边框”视觉精修）详细设计

1. **窗口配置与权限（严禁 `transparent: true` 假圆角）**：
   - Windows 构建配置启用 `decorations: false` 与 `shadow: true`，**保持不透明窗口**（不采用 `transparent: true` + CSS `border-radius` 模拟圆角，避免与 DWM 原生阴影冲突导致上角不圆、方形残影 `tauri#9287` 及动画退化）。
   - 启动窗口使用 `visible: false`，待 Rust 侧完成 DWM 暗色/边框属性初始化且 WebView2 首帧挂载主题后再调用 `window.show()`，彻底消除首帧白底/白框闪烁。
   - 在 `desktop/src-tauri/capabilities/default.json` 补齐窗口控制权限：
     - `core:window:allow-start-dragging`
     - `core:window:allow-minimize`
     - `core:window:allow-toggle-maximize`
     - `core:window:allow-close`
     - `core:window:allow-is-maximized`
2. **Windows 11 vs Windows 10 分层“边框”视觉规范（复用 `windows-sys = "0.59"`）**：
   - 不引入重型第三方窗口插件，在 `window_state.rs` 中基于已有 `windows-sys = "0.59"`（兼容 `rust-version = "1.80"` MSRV）按系统 Build 号分流处理：

| 维度 | Windows 11（Build >= 22000） | Windows 10（Build < 22000） |
| --- | --- | --- |
| **圆角** | 显式设置 `DWMWA_WINDOW_CORNER_PREFERENCE = DWMWCP_ROUND`，由 DWM 原生裁剪 WebView2 内容，最大化/贴靠自动切回直角 | 保持与系统一致的锐角边界，不强行模拟假圆角 |
| **1px 边框绘制** | **DWM 原生托管**：通过 `DWMWA_BORDER_COLOR` 控色（无需 CSS 画边框） | **全客户区 + CSS 精控 1px 内描边**：`WM_NCCALCSIZE` 全客户区覆盖消除系统残缺黑/白边（`tauri#11088` / `tauri#16304`），前端仅在 `data-windows-build="win10"` 且非最大化/非全屏时施加 `box-shadow: inset 0 0 0 1px` |
| **阴影** | 保留 `WS_THICKFRAME` + `shadow: true`（无需 Win10 的 `cyTopHeight: 1` hack） | 保留 `WS_THICKFRAME` + `DwmExtendFrameIntoClientArea` 维持原生阴影 |

   - **Windows 11 `DWMWA_BORDER_COLOR` 策略**：
     - 同步设置 `DWMWA_USE_IMMERSIVE_DARK_MODE` 与应用主题一致；
     - 首选为浅/暗主题自定义贴合产品灰阶的 `COLORREF (0x00BBGGRR)` 边框色，并**严格监听 `WM_ACTIVATE`（活跃/失焦切换）动态更新边框色**（微软规范要求：自定义 `DWMWA_BORDER_COLOR` 后系统不再自动变灰，必须由应用接管活跃/失焦层次）；或设为 `DWMWA_COLOR_DEFAULT (0xFFFFFFFF)` 完全跟随系统强调色与焦点行为。避免使用 `DWMWA_COLOR_NONE (0xFFFFFFFE)`，防止同色系双窗口叠放边界粘连。
   - **Windows 10 四边对称策略**：
     - `WM_NCCALCSIZE` 返回 `0` 令客户端区铺满整个窗口矩形，避免 Win10 默认“左/右/底三边有线、顶部缺线”或突兀白线问题；
     - 后端向 WebUI 暴露系统版本标识（`data-windows-build="win10" | "win11"`），仅在 Win10 常规态由 CSS 绘制 1px 活跃/失焦双态内描边，确保四边对称且与浅/暗主题完全一致。
3. **四大边缘交互与缩放细节（`WM_NCCALCSIZE` / `WM_NCHITTEST`）**：
   - **最大化（`IsZoomed`）防 8px 屏幕裁切**：在 `WM_NCCALCSIZE` 中检测 `IsZoomed(hwnd)`，按当前窗口 DPI 动态内缩 `GetSystemMetricsForDpi(SM_CXSIZEFRAME, dpi) + GetSystemMetricsForDpi(SM_CXPADDEDBORDER, dpi)`，避免顶栏与窗口按钮被裁切 7–8px；最大化与全屏态同步移除 Win10 CSS 1px 边框，规避全屏 1px 白/黑边（`tauri#11788`）。
   - **Windows 11 Snap Layout（悬停贴靠布局）**：在 `WM_NCHITTEST` 中将右侧最大化/还原按钮矩形命中返回 `HTMAXBUTTON`，原生触发 Snap Layout 菜单。
   - **缩放热区与贴边滚动条解耦**：`WM_NCHITTEST` 的边缘缩放（`HTLEFT`/`HTRIGHT`/`HTTOP`/`HTBOTTOM`）**向内侵入宽度严格控制在 `3–4 DIP`**（而非整块 `SM_CXSIZEFRAME + SM_CXPADDEDBORDER` 约 8 DIP），外侧由系统不可见帧承接，防止右侧贴边垂直滚动条被窗口缩放热区劫持。
   - **Per-Monitor DPI 实时换算**：边框内缩厚度、向内缩放热区与 `HTMAXBUTTON` 坐标均基于 `GetDpiForWindow(hwnd)` 实时换算，保障跨屏 125%/150%/200% 缩放下精准命中。
4. **Fluent 窗口控制按钮（WebUI）**：
   - 在 `html[data-embed="desktop"][data-desktop-platform="windows"]` 下，于 `.zymail-header` 最右侧渲染原生比例窗口按钮（最小化 / 最大化或还原 / 关闭），单键宽 `46px`、高 `32px` 或通高贴顶，总宽 `138px`（直接匹配 `tokens.css` 已预置的 `--desktop-caption-right-clearance: 138px`）。
   - 关闭按钮 hover 背景 `#C42B1C`、前景 `#FFFFFF`；最大化/还原图标随 `isMaximized()` 状态实时切换；顶栏空白区支持拖动与双击切换最大化/还原。

---

## 三、全应用响应式治理方案（单行不折行 + 渐进精简）

### 3.1 四条统一工程规范

1. **容器查询优先（`@container`）**：每个主视图与分栏建立独立的 `container-type: inline-size` 容器，所有降级规则基于面板自身宽度触发，确保三栏、双栏、侧栏收起或缩放窗口时行为一致。
2. **严禁工具栏折成双行**：所有命令栏、标题行、筛选条、详情操作条统一使用 `flex-wrap: nowrap`，彻底废除 `flex-wrap: wrap` 与 `order: 3; flex: 1 0 100%` 类的双行折叠样式。
3. **四级渐进精简阶梯**：
   - **L1（宽屏完整态）**：图标 + 完整文案 + 次要状态信息。
   - **L2（中屏紧凑态）**：隐藏冗长前缀/副标题，保留核心短文案与数字角标。
   - **L3（窄屏图标态）**：操作按钮切换为「图标 + `title`/Tooltip」，次要筛选合并进「筛选 ▾」弹出面板。
   - **L4（极窄溢出态）**：非高频操作自动收拢至统一的 `···` 溢出菜单（Popover），单行永不溢出、永不静默截断。
4. **全局断点协同**：
   - 最小窗口 `960×640` 为硬性底线；
   - `<= 1100px` 侧栏自动收起为 `52px`，列表栏宽度 `--shell-list-width-md: clamp(264px, 27vw, 312px)`，右侧详情区宽度约 `596–736px`，所有组件断点围绕这一实际可用宽度设计。

### 3.2 各视图审计与具体精简设计

#### 1. 全局 Header（`Header.tsx`、`search.css`、`tokens.css`）
- **现状问题**：融合 macOS `78px` 或 Windows `138px` 窗口控制区后，在 `960–1180px` 窗口下，品牌区 + 搜索框 + 右侧「总计 2306 + 同步收件 + 同步发件 + 帮助」会明显挤压。
- **精简阶梯**：
  - `<= 1220px`：隐藏版本号（`v2.0.11`），收紧搜索框最小宽度并保持 `flex: 1 1 auto` 弹性伸缩。
  - `<= 1080px`：隐藏“总计”前缀文案（保留紧凑数字徽标或并入同步按钮 Tooltip）；将「同步收件 / 同步发件」双按钮合并为单个「同步」图标按钮 + 下拉选择（点击默认执行同步收件，下拉可选同步发件）。
  - `<= 960px`：品牌区可仅保留应用图标，确保搜索框始终保留充足输入宽度（`>= 260px`）。

#### 2. 今日聚焦（`TodayPanel.tsx`、`today.css`、`workbench.css`）
- **现状问题**：`.today-command-bar` 使用 `flex-wrap: wrap`，`@container today-page (max-width: 979px)` 强制 `.today-command-center` 折到第二行（`order: 3; flex: 1 0 100%`）；且“今日 0/15 · 全部未完成待办 6”“今日暂未生成晨报”文案过长，在 `1020–1100px` 即触发拥挤。
- **精简阶梯（全程单行 `flex-wrap: nowrap`）**：
  - 左侧：保留「今日聚焦」与核心视图切换分段控件（`今日 / 等待中 / 持续跟踪(6)`）；`<= 1040px` 隐藏星期（`周六`），`<= 860px` 隐藏日期（移入标题 Tooltip）。
  - 中部：将“今日 0/15 · 全部未完成待办 6”精简为紧凑进度胶囊 `0/15 · 待办 6`（hover 显示完整说明）；晨报按钮在 `<= 980px` 切换为「图标 + 状态点」（已生成/未生成）紧凑按钮，移除“今日暂未生成晨报”长文案；`<= 780px` 将进度胶囊并入右侧信息提示或下拉状态面板。
  - 右侧：`<= 920px` 将「分栏 / 规划今天 / 刷新」依次精简为「图标 + 短文案」或纯图标按钮（保留主 CTA「规划今天」辨识度），确保在最小宽度下依然稳居单行。

#### 3. 收件箱 / 发件箱（`MailboxListPanel.tsx`、`index.css`）
- **现状问题**：列表栏在 `960–1100px` 仅 `264–312px` 宽。Row 1（`.mailbox-panel__title-row`）中“共 N 个会话”在 `<= 310px` 粗暴 `display: none`；Row 2（`.mailbox-filter-strip`）塞入 5 个芯片（`全部 / 未读 / 待处理 / P0 / P1`）及条件按钮“沿用筛选搜索”，采用 `overflow-x: auto; scrollbar-width: none`，导致 `P0`/`P1` 被静默裁切且无任何可滚动提示；底部分页条在窄宽度下折行或丢按钮。
- **精简阶梯**：
  - **标题行**：将“共 N 个会话”改为紧贴标题右侧的轻量数字角标（如 `收件箱 13`），任何宽度下均可见不消失；右侧保留紧凑模式切换与搜索图标按钮。
  - **筛选条**：采用「核心 3 态 + 弹出筛选」单行结构——左侧固定显示 `全部 / 未读 / 待处理` 3 个等比紧凑芯片，右侧固定放一个 `筛选 ▾` 按钮，将 `P0 / P1` 优先级与“沿用筛选搜索”收拢其中；当命中优先级筛选时，按钮高亮并展示激活标签（如 `P0 ▾`），彻底消除静默裁切。
  - **底部分页条**：全程单行，窄栏下仅保留 `‹`、`当前页/总页数`、`›`，去除折行。

#### 4. 邮件详情（`MailDetail.tsx`、`index.css`）
- **现状问题**：`.mail-detail__action-bar` 与 `.mail-detail__action-secondary-group` 均有 `flex-wrap: wrap`，且 `@media (max-width: 720px)` 强制 `flex-direction: column` 拆成双行；`.mail-detail__body-tools`（4 个 Tab + 亮/暗切换 + 复制正文）在 `<= 560px` 详情栏内折行；目前仅 `embeddedInToday` 模式拥有 `.mail-detail__overflow-menu`（`···`），独立收件箱模式缺失。
- **精简阶梯**：
  - **顶部操作栏**：全模式统一启用 `···` 溢出菜单。主栏固定保留高频操作（回复 / 转发 / 主状态操作），次要操作（标为已读/未读、标记已处理、标为垃圾、Agent 动作等）按 `@container mail-detail` 宽度阶梯式收进 `···` 菜单；删除 `flex-wrap: wrap` 与 `flex-direction: column`。
  - **正文工具条（`.mail-detail__body-tools`）**：锁死单行；`<= 620px` 时右侧「亮/暗切换」与「复制正文」切换为紧凑图标按钮；`<= 480px` 时 Tab 标签采用短文案（如 `正文 / 行动项 / 附件 / 线程`）。
  - **主题与联系人头部**：取消无序折行，发件人元信息与时间采用 `min-width: 0` + 省略号截断，保持视觉齐整。

#### 5. 草稿箱（`drafts.css`、`mail-workspace.css`、`index.css`）
- **现状问题**：`.mail-drafts-filter-chips` 在 `index.css`（5 列 `grid-template-columns: repeat(5, minmax(0, 1fr))`）与 `drafts.css`（`flex; overflow-x: auto; scrollbar-width: none`）存在样式冲突，导致窄栏内严重挤压或静默裁切；`.mail-draft-detail-toolbar`、`.mail-draft-actions`、`.mail-draft-editor-actions`、`.mail-draft-action-dock` 均使用 `flex-wrap: wrap`。
- **精简阶梯**：
  - 清理 `index.css` 与 `drafts.css` 重复冲突规则，筛选条与收件箱保持完全一致的「核心状态 + `筛选 ▾`」单行模式。
  - 详情工具栏与底部 Action Dock 取消折行：保留主发送/保存按钮，其余辅助按钮按容器宽度切换图标态或收进 `···` 溢出菜单。

#### 6. 行动项（`ActionItemsPanel.tsx`、`index.css`）
- **现状问题**：`.action-items-header` 与 `.action-items-filters` 在 `<= 820px` 折成 2 行，在 `<= 560px` 折成 2 列网格。
- **精简阶梯**：重构为单行命令栏——左侧保留状态分段切换，右侧放置「筛选 ▾」（整合优先级、来源与时间范围）与可展开搜索图标，取消所有双行/网格折行断点。

#### 7. 知识工作台与优先级规则（`workbench.css`、`index.css`）
- **现状问题**：`.workspace-surface[data-workspace-surface="knowledge-library"] > .workspace-search` 设置了 `flex-wrap: wrap` 与 `min-width: 280px`；`.workspace-detail__toolbar`、`.knowledge-detail-actions`、`.priority-rules-toolbar` 均依赖 `flex-wrap: wrap` 或 `flex-direction: column`。
- **精简阶梯**：移除硬编码 `min-width` 与 `flex-wrap: wrap`，统一接入「主操作保留 + 次要按钮图标化/`···` 溢出菜单」的单行工具栏模式。

---

## 四、涉及文件清单与改动映射

### 阶段一：原生桌面外壳融合
- `desktop/src-tauri/tauri.conf.json`：配置窗口平台原生属性、`visible: false` 防白闪启动与最小尺寸校验
- `desktop/src-tauri/capabilities/default.json`：补齐窗口拖拽、最小化、最大化切换、关闭、状态查询权限
- `desktop/src-tauri/src/lib.rs`：macOS `TitleBarStyle::Overlay` / `hiddenTitle` / `trafficLightPosition` 配置，修复 post-build `set_title` 复位问题；Windows `decorations: false` + `shadow: true` 配置与首帧就绪显示
- `desktop/src-tauri/src/window_state.rs`：Windows 方案 A Win32 子类化（Win11 `DWMWA_WINDOW_CORNER_PREFERENCE` + `DWMWA_BORDER_COLOR` + `WM_ACTIVATE` 活跃/失焦双态；Win10 `WM_NCCALCSIZE` 全客户区 + 最大化 `IsZoomed` DPI 内缩；`WM_NCHITTEST` `HTMAXBUTTON` Snap Layout + `3–4 DIP` 向内缩放热区；Per-Monitor DPI 换算）
- `webui/src/embed-mode.ts`：向 `<html>` 注入 `data-desktop-platform="macos" | "windows"`、`data-windows-build="win10" | "win11"` 及最大化/全屏/焦点状态同步钩子
- `webui/src/components/Header.tsx`：接入 `data-tauri-drag-region`、Windows Fluent 窗口控制按钮、Header 小屏渐进精简逻辑
- `webui/src/styles/tokens.css`、`webui/src/styles/index.css`、`webui/src/styles/search.css`：桌面端零外边距贴边布局、顶栏去卡片化、平台安全区与全屏联动、Win10 1px 活跃/失焦内描边

### 阶段二：全应用单行响应式治理
- `webui/src/components/TodayPanel.tsx`、`webui/src/styles/today.css`：今日聚焦单行命令栏与四级精简
- `webui/src/components/MailboxListPanel.tsx`、`webui/src/styles/index.css`：收件箱/发件箱紧凑角标 +「核心 3 态 + 筛选 ▾」单行筛选条
- `webui/src/components/MailDetail.tsx`、`webui/src/styles/index.css`：全模式统一 `···` 溢出菜单、操作栏与正文工具条单行化
- `webui/src/styles/drafts.css`、`webui/src/styles/mail-workspace.css`：消除筛选条 CSS 冲突、草稿工具栏与 Dock 单行化
- `webui/src/components/ActionItemsPanel.tsx`、`webui/src/styles/workbench.css`、`webui/src/styles/index.css`：行动项、知识工作台、优先级规则单行工具栏治理
- `webui/src/responsive-layout.test.ts`、`webui/src/native-webview-effects.test.ts`：更新单行响应式与原生 WebView 契约测试

---

## 五、分阶段实施与验收清单

### Phase 1 验收项（原生外壳）
- [ ] macOS：无双层标题栏，红绿灯与顶栏垂直居中对齐，重启/切标题后红绿灯不复位；全屏时左侧留白自动归零；上/左/右无外边距缝隙。
- [ ] Windows 11：无边框单层顶栏，具原生 DWM 圆角与投影；1px 边框色匹配浅/暗主题且在活跃/失焦切换时层次清晰；鼠标悬停最大化按钮触发系统 Snap Layout（含 125%/150% 高 DPI 跨屏）；关闭按钮 hover `#C42B1C`；最大化与全屏零 8px 裁切、零白/黑边。
- [ ] Windows 10：无“三边有线顶部缺线”或突兀白线，常规态四边 1px 边框对称且区分活跃/失焦态，最大化/全屏态自动隐藏 1px 内描边，原生阴影与缩放/拖拽功能正常。
- [ ] Windows 交互细节：贴右边缘垂直滚动条可正常点击拖拽，不被窗口缩放热区劫持；冷启动深色模式零白闪。
- [ ] `web` 与 `dsh` 模式：布局与视觉零回归。

### Phase 2 验收项（全应用单行响应式）
- [ ] 在 `1440×900`、`1280×840`、`1100×720`、`960×640` 四个基准尺寸下，**全局 Header、今日聚焦、收件箱/发件箱、邮件详情、草稿箱、行动项、知识工作台、优先级规则**所有工具栏均保持严格单行，无双行折行、无元素溢出、无静默裁切。
- [ ] `responsive-layout.test.ts`、`native-webview-effects.test.ts` 及前端构建、Tauri Rust `cargo check` 全部通过。

---

## 六、参考资料

- Tauri v2 Window Customization: https://v2.tauri.app/learn/window-customization/
- Tauri v2 Configuration Reference: https://v2.tauri.app/reference/config/
- Tauri v2 macOS `set_title` resets `trafficLightPosition`: https://github.com/tauri-apps/tauri/issues/13044
- Tauri v2 Windows borderless rounded corners & shadow conflicts: https://github.com/tauri-apps/tauri/issues/9287
- Tauri v2 Windows 10 borderless top border issues: https://github.com/tauri-apps/tauri/issues/11088 , https://github.com/tauri-apps/tauri/issues/16304
- Tauri v2 Windows `decorations: false` fullscreen/size border issues: https://github.com/tauri-apps/tauri/issues/11788
- Apple macOS HIG — Sidebars: https://developer.apple.com/design/human-interface-guidelines/sidebars
- Microsoft Learn — `DWMWINDOWATTRIBUTE` (`DWMWA_BORDER_COLOR`, `DWMWA_WINDOW_CORNER_PREFERENCE`, `DWMWA_USE_IMMERSIVE_DARK_MODE`): https://learn.microsoft.com/en-us/windows/win32/api/dwmapi/ne-dwmapi-dwmwindowattribute
- Microsoft Learn — `WM_NCCALCSIZE` & Custom Window Frame Using DWM: https://learn.microsoft.com/en-us/windows/win32/dwm/customframe
- Microsoft Learn — Windows 11 Title Bar Customization: https://learn.microsoft.com/en-us/windows/apps/develop/title-bar
- Microsoft Learn — Windows 11 Snap Layouts (`WM_NCHITTEST` / `HTMAXBUTTON`): https://learn.microsoft.com/en-us/windows/apps/desktop/modernize/ui/apply-snap-layout-menu
