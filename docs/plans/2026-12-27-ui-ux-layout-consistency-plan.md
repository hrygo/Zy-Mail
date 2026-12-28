# 小原 Mail（Zy-Mail）全应用 UI/UX 布局一致性可执行设计方案（v3 · EGM 双轮审查收敛终版）

- **日期**：2026-12-27（v3 终版：已合入 Round 1 全部 16 项 `A01–A16` 及 Round 2 全部 11 项 `R2-B01–B07`、`R2-M01–M04` 修订）
- **状态**：就绪待实施（EGM 2-Round Verified · Zero-Blocker Ready for Execution）
- **前置基线与覆盖声明**：
  - 继承 [`2026-12-27-native-chrome-and-single-row-responsive-plan.md`](./2026-12-27-native-chrome-and-single-row-responsive-plan.md) 中的原生桌面融合、无边框 Window Chrome、单行不换行与 `@container` 渐进精简体系。
  - **显式覆盖声明（解决 `A01`、`R2-B01`）**：现网 `webui/src/App.tsx` 与 `tokens.css` 已演进为「全高侧栏（展开 `220px`）+ 右侧 `52px` 统一顶栏 + `HeaderSlotContext` Portal」架构。本方案**正式确认保留全高侧栏架构**，并通过「macOS 桌面端非全屏（`:not([data-window-fullscreen="true"])`）收起态侧栏宽度锁定 `78px`」解决基线 Section 2.1 指出的 `60px < 78px` 红绿灯越界冲突，并清理 `search.css:2275` `.zymail-header.zymail-header--mac-collapsed` 的冗余左侧 padding 补偿；同时通过 Host Chrome Adapter 隔离 `desktop`（macOS/Windows）、`web` 与 `dsh` 的窗口控制避让与宿主最小宽差异（全端统一 `--native-toolbar-height: 52px`，见 `R2-M03`）。
- **审查追踪**：
  - Round 1：[`docs/reports/2026-12-27-ui-ux-layout-consistency-egm/consolidated_review_report.md`](../reports/2026-12-27-ui-ux-layout-consistency-egm/consolidated_review_report.md)（Resolved）
  - Round 2：[`docs/reports/2026-12-27-ui-ux-layout-consistency-egm/round2_review_report.md`](../reports/2026-12-27-ui-ux-layout-consistency-egm/round2_review_report.md)（Resolved）
- **适用范围**：`webui/`（React + TypeScript + Vite + CSS Tokens），覆盖 **Tauri v2 Desktop（macOS >= 12.0、Windows 10/11）**、**Web** 与 **DSH（`dsh-mail`）** 四端三运行模式，涵盖全部 **11 个 `PrimaryAppView` 路由（对应 10 个页面组件）** 及全局抽屉/弹窗/通知体系。

---

## 1. 问题根因、设计原则与范围边界

### 1.1 问题根因（基于源码实测）

1. **`HeaderSlot` 半迁移（4/10 组件已迁 vs 6/10 组件未迁）**：
   - 已接入 `useHeaderSlots`（4 个组件 / 5 个路由）：`TodayPanel`（`today`）、`PriorityRulesPanel`（`priority-rules`）、`ProtectedRecipientsPanel`（`protected-recipients`）、`ServiceStatusPanel`（`service-status` + `jobs`）。
   - 未接入（6 个组件 / 6 个路由）：`MailboxListPanel`（`mail`）、`MailDraftsPanel`（`mail-drafts`）、`ComposeMailView`（`compose`）、`SearchView`（`search`）、`ActionItemsPanel`（`actions`）、`KnowledgeWorkbench`（`knowledge-workbench`，位于 `webui/src/workspace/`）。
   - 结果：未迁移视图的 `52px` 顶栏左区空白，内容区又重复绘制页面头部；`KnowledgeWorkbench` 更形成“全局顶栏 + `.knowledge-workbench__header` + `.workspace-search`”三层堆叠。
2. **分栏轨道与断点割裂**：`tokens.css` 中 `--shell-list-width` 已派生 `--shell-split-rail`、`--layout-list-width`、`--mail-workspace-list-width`、`--workspace-mail-list-width`，但 `--layout-search-list-track` 仍独立硬编码 `clamp(300px, 32%, 384px)`，且 `SearchView` 私有 `ResizeObserver <= 820px` 与全站容器查询口径不一致。
3. **筛选、分页与列表密度碎片化**：5 个列表页存在 5 套筛选控件与 3 套分页 DOM（其中 `MailboxPagination` 已原生支持 `pageSizeOptions` 与 `onLimitChange`，可直接替代 `action-items-pagination`）。
4. **通知条堆叠与范围失控风险**：`App.tsx:2630–2704` 在顶栏与 `#main-content` 间纵向叠加 6 类提示条（`StandaloneDesktopStatusBanner`、`navigationError`、`sentLookup`、`suggestionMsg`、`suggestions`、`syncMsg`），触发时挤压视口高度。

### 1.2 核心设计原则与硬性红线

1. **单一顶栏权威 + 职责克制（解决 `A01`）**：
   - 顶栏 `leadingSlot` 仅承载当前视图标题（`16px/600`）+ 计数徽章 + **最多 3 项**分段切换；超过 3 项的筛选（如 `mail-drafts` 的 5 态筛选）一律下沉至列表栏 `SubToolbar`（核心 3 态 + `筛选 ▾`）。
   - 顶栏 `trailingSlot` 仅承载视图级核心动作（最多 1 个主按钮 + 1 个次按钮/溢出菜单）；**单封邮件阅读操作（回复/转发/归档/删除/标星/`···`）严格保留在 `MailDetail` 右侧详情窗格顶部单行工具条中**，遵循 Apple HIG 空间归属与 Fitts 定律，保证 `mail`、`today`、`search` 内嵌 `MailDetail` 体验完全一致。
2. **两套结构底座（解决 `A08`）**：
   - 将全站布局收敛为 **Split（主从分栏）** 与 **Canvas（参数化居中单栏，支持可选 `SideDrawer`）** 两套结构底座，消除重复 CSS 与孤立断点。
3. **X/Y 轴硬性预算（解决 `A01`、`R2-M01`、`R2-M02`）**：
   - **最小窗口 `960×640`**：零水平滚动条、零工具栏折行、零关键操作裁切。
   - **纵向 Chrome 硬上限（`R2-M02`）**：
     - 无告警横幅常规态：列表栏 `52 + 40 + 36 = 128px`，详情栏 `52 + 40 = 92px`。
     - 存在 `UnifiedBannerSlot` 告警横幅时：列表栏 `128 + 36 = 164px`（详情栏 `92 + 36 = 128px`）。
     - 矮屏紧凑态（`@media (max-height: 700px)`）：`--list-row-min-height` 降至 `60px`，`--shell-banner-height` 压缩至 `32px`（含横幅列表 Chrome `160px` / 详情 `124px`），且不展开独立 `32px` 筛选条件行，统一内联计数徽章于 `FilterPopover` 触发按钮内。
   - **横向顶栏预算（`R2-M01`）**：
     - **Windows `960px`（最严苛场景）**：总宽 `960px` − 侧栏 `60px` − Windows 窗口控制 `138px` − 顶栏左右内边距 `padding-inline: 12px`（合计 `24px`）= **`738px` 净可用宽度**；扣除搜索框（最小 `220px`，`flex: 1 1 220px`）+ 紧凑同步（`36px`）+ `?`（`32px`）+ 间距（`24px`）后，剩余 **`426px`** 分配给 `leadingSlot`（`min-width: 180px`，标题单行省略）与 `trailingSlot`（`960px` 下硬上限 `210px`，超宽进 `···`，并在 L3 档位切纯图标兜底）。
     - **macOS `960px`**：总宽 `960px` − 收起侧栏 `78px` − `padding-inline` `24px` = **`858px` 净可用宽度**（无右侧窗口控制区），扣除固定项后剩余 `546px`，余量充裕。
4. **范围边界（Go/No-Go 裁决，解决 `A07`）**：
   - **本方案期内（Wave 0–2）**：完成全站布局架构、Token 收敛、4 个共享原语、全部 10 个页面组件的 `HeaderSlot` 与两套原型统一、6 类通知单槽收敛、`actions` 视图布局统一与只读邮件预览抽屉（复用既有邮件详情读取接口，不改写业务状态机）、以及 12 份契约测试对齐。
   - **显式剥离至后续独立需求（Out of Scope for Layout Consistency）**：全局 `CommandPalette`（`Cmd+K` 全能命令面板）与 `actions` 预览窗格内直接执行邮件写操作（归档/删除回写待办状态机）不阻塞本布局一致性验收基线，另立独立迭代。
5. **消息正文隔离红线**：严禁修改 `RichEmailBody` 及草稿/发件 HTML 正文内部样式。

---

## 2. 权威 View Registry 与全局浮层栈（解决 `A04`、`A11`、`R2-B02`）

### 2.1 唯一权威 View Registry（对齐 `webui/src/workspace/state.ts:3`）

`PrimaryAppView` 共有 **11 个路由枚举值**，对应 **10 个页面组件**（`jobs` 与 `service-status` 共享 `ServiceStatusPanel`，`mail` 通过 `folder?: "inbound" | "outbound"` 及文件夹筛选承载收件箱/发件箱/垃圾邮件）：

| `PrimaryAppView` 路由 ID | 中文名称 | 页面组件真实路径 | 布局底座 | 原 `HeaderSlot` 状态 |
| :--- | :--- | :--- | :--- | :--- |
| `today` | 今日聚焦 | `webui/src/components/TodayPanel.tsx` | Canvas (`920px`) + 分诊分栏/抽屉 | 已接入（对齐新契约） |
| `mail` | 收件箱 / 发件箱 / 垃圾邮件 | `webui/src/components/MailboxListPanel.tsx` + `MailDetail.tsx` | Split | **待迁入** |
| `compose` | 写邮件 | `webui/src/components/ComposeMailView.tsx` | Canvas (`960px`) + 辅助抽屉 | **待迁入** |
| `mail-drafts` | 草稿箱 | `webui/src/components/MailDraftsPanel.tsx` | Split | **待迁入** |
| `search` | 全局搜索 | `webui/src/components/SearchView.tsx` | Split | **待迁入** |
| `actions` | 行动项 | `webui/src/components/ActionItemsPanel.tsx` | Canvas (`920px`) + 预览抽屉 | **待迁入** |
| `knowledge-workbench` | 知识工作台 | `webui/src/workspace/KnowledgeWorkbench.tsx` + `KnowledgeLibrary.tsx` | Split | **待迁入** |
| `priority-rules` | 优先级规则 | `webui/src/components/PriorityRulesPanel.tsx` | Canvas (`760px`) | 已接入（补 `trailingSlot`） |
| `protected-recipients` | 收件人保护 | `webui/src/components/ProtectedRecipientsPanel.tsx` | Canvas (`760px`) | 已接入（补 `trailingSlot`） |
| `service-status` | 同步与状态 | `webui/src/components/ServiceStatusPanel.tsx` | Canvas (`760px`) | 已接入（补 `trailingSlot`） |
| `jobs` | 同步任务（并入状态页分节） | `webui/src/components/ServiceStatusPanel.tsx`（定位至任务队列分节） | Canvas (`760px`) | 已接入（随状态页统一） |

### 2.2 全局浮层、`z-index` 层级栈与焦点 / `Esc` 闭环（解决 `A11`、`R2-B02`）

**严格保留 `webui/src/styles/tokens.css:361–367` 现网层级数值（零破坏既有组件）**，仅在空档位增补 3 个抽屉与灯箱 Token，按由低到高顺序定义层级与 `Esc` 逐层关闭闭环（`Esc` 优先关闭最顶层）：

| 层级 Token | 数值 | 状态 | 承载组件与交互契约 |
| :--- | :--- | :--- | :--- |
| `--layer-base` | `0` | 既有保留（L361） | 常规内容画布 |
| `--layer-raised` | `2` | 既有保留（L362） | 卡片、吸顶列表分组头 |
| `--layer-dropdown` | `50` | 既有保留（L363） | 主视图内基础下拉菜单 |
| `--layer-header` | `100` | 既有保留（L364） | 全局 `52px` 顶栏与 `UnifiedBannerSlot` |
| `--layer-popover` | `120` | 既有保留（L365） | 顶栏同步下拉、`FilterPopover`、`···` 溢出菜单（点击外部或 `Esc` 关闭，焦点回到触发按钮） |
| `--layer-drawer` | `500` | **新增** | `SideDrawer`（`TodayPlanDrawer`、`TodayDailyReportDrawer`、`KnowledgePolicySettings`、`KnowledgeSourceDrawer`、`ActionMailPreviewDrawer`、`ComposeAssistDrawer`、`RuleEditorDrawer`）。同一时刻**最多打开 1 个右侧抽屉**（打开新抽屉自动替换旧抽屉），打开时不遮挡顶栏原生窗口控制区，按 `Esc` 关闭并将焦点还回触发源 |
| `--layer-drawer-popover` | `520` | **新增** | `SideDrawer` 内部的下拉菜单/日期选择/Tooltip，避免被抽屉遮罩或自身层级裁切 |
| `--layer-modal` | `1000` | 既有保留（L366） | 居中阻塞弹窗——`OnboardingModal`、`SoftwareUpdateModal`、`HotkeysHelpModal`、`ConfirmModal`、`MailRecallApprovalView`（强制 Focus Trap，最大宽 `560–640px`，顶栏拖拽区禁用） |
| `--layer-toast` | `1100` | 既有保留（L367） | 右下角 `SyncToast`（非阻塞，不抢焦点，单队列最多堆叠 2 条，始终可见于弹窗之上） |
| `--layer-lightbox` | `1200` | **新增** | `ImageLightbox`（全屏图片预览，全站最高层级，`Esc` 最先关闭） |

---

## 3. Design Tokens 精确收敛规范（`webui/src/styles/tokens.css`，解决 `A02`、`R2-B01`、`R2-B02`、`R2-B05`、`R2-B06`、`R2-M02`、`R2-M03`）

严格遵循既有单向依赖方向，**严禁反向引用造成 CSS 变量循环**：

| Token 名称 | 目标值 / 依赖关系 | 现状对账与变更说明 |
| :--- | :--- | :--- |
| `--shell-list-width` | `clamp(284px, 22.8vw, 348px)` | **既有唯一根变量（L277，保持不变）**；保留 `--shell-list-width-lg`（L278，`clamp(272px, 24vw, 324px)`）与 `--shell-list-width-md`（L279，`clamp(264px, 27vw, 312px)`）供窄视口降级 |
| `--shell-split-rail` | `var(--shell-list-width)`（`workspace-stage <= 960px` 时切换为 `var(--shell-list-width-md)`，上限 `312px`） | 既有别名（L280）；配合 `<= 960px` 窄轨降级，确保 `312 + 400 = 712px <= 750px` 零溢出（解决 `R2-B05`） |
| `--layout-list-width` | `var(--shell-list-width)` | 既有别名（L226，保持不变） |
| `--mail-workspace-list-width` | `var(--shell-list-width)` | 既有别名（L301，保持不变） |
| `--workspace-mail-list-width` | `var(--shell-list-width)` | 既有别名（L565，保持不变） |
| `--layout-search-list-track` | `var(--shell-list-width)` | **修改（L233）**：废弃原 `clamp(300px, 32%, 384px)` 独立值，单向指向根变量 |
| `--shell-sidebar-width` | `220px` | 既有变量（L274，显式复用） |
| `--shell-sidebar-collapsed-width` | `60px`（macOS 非全屏桌面态覆盖为 `78px`） | **关键修复（`A01`、`R2-B01`）**：在 `html[data-embed="desktop"][data-desktop-platform="macos"]:not([data-window-fullscreen="true"])` 下收起宽度锁定 `78px`，完全包住 macOS `78px` 交通灯安全区；同步移除 `search.css:2275` `.zymail-header.zymail-header--mac-collapsed` 冗余左侧 padding |
| `--native-toolbar-height` | `52px` | **既有变量（L609，全端统一锁定 `52px`，取消 `web`/`dsh` 降 `48px` 分叉，解决 `R2-M03`）** |
| `--shell-detail-min-width` | `400px` | Split 右侧详情栏最小可读宽度（搭配 `<= 960px` 列表轨上限 `312px`，`312 + 400 = 712px <= 750px`，匹配 `<= 750px` 单栏切换阈值，解决 `R2-B05`） |
| `--shell-subtoolbar-height` | `40px` | 列表栏顶部与分诊区顶部统一二级筛选工具条高度 |
| `--shell-pagination-height` | `36px` | 底部分页栏固定高度 |
| `--shell-banner-height` | `36px`（`@media (max-height: 700px)` 压缩至 `32px`） | 顶栏下方唯一持久化告警槽高度（解决 `R2-M02`） |
| `--shell-canvas-max-width-sm` | `var(--shell-form-max-width)`（`760px`） | 设置与治理单栏（`priority-rules`、`protected-recipients`、`service-status`/`jobs`） |
| `--shell-canvas-max-width-md` | `920px` | 分诊工作台单栏（`today`、`actions`） |
| `--shell-canvas-max-width-lg` | `var(--layout-compose-max)`（`960px`） | **对账既有 L246**：复用 `--layout-compose-max: 960px` |
| `--shell-drawer-width` | `min(440px, max(340px, 34cqw), calc(100% - 96px))` | `SideDrawer` 默认宽度（`width="default"`，改为容器百分比 `cqw` + `100%` 钳制，适配 DSH `760px` 窄宿主，解决 `R2-B06`） |
| `--shell-drawer-width-wide` | `min(620px, max(360px, 46cqw), calc(100% - 96px))` | `SideDrawer` 宽抽屉档位（`width="wide"`，用于 `today`/`actions` 邮件预览与日报，解决 `R2-B06`） |
| `--shell-drawer-header-height` | `48px` | `SideDrawer` 统一头部高度 |
| `--list-row-min-height` | `68px`（`@media (max-height: 700px)` 降为 `60px`） | 统一列表行高与矮屏紧凑退让 |
| `--list-row-padding` | `10px 12px` | 统一列表项内边距 |
| `--list-row-radius` | `var(--radius-md)` | 统一列表项圆角 |
| `--layer-drawer` / `--layer-drawer-popover` / `--layer-lightbox` | `500` / `520` / `1200` | 在既有 `tokens.css:361–367` 层级栈空档增补（解决 `R2-B02`） |

---

## 4. 全局壳层、容器查询阶梯与反馈槽契约

### 4.1 Host Chrome Adapter（`desktop` / `web` / `dsh`，解决 `A12`、`R2-B01`、`R2-M03`）

通过 `<html>` 属性统一驱动壳层差异，业务视图组件禁止写平台分支：
- **macOS Desktop**（`data-embed="desktop" data-desktop-platform="macos"`）：侧栏展开 `220px` / 收起 `78px`（全屏态 `[data-window-fullscreen="true"]` 恢复 `60px`）；交通灯位于侧栏左上角 `52px` 拖拽安全区内，`.zymail-header` 左侧无需额外补偿，彻底移除 `search.css:2275` `.zymail-header--mac-collapsed` 冗余避让规则。
- **Windows Desktop**（`data-embed="desktop" data-desktop-platform="windows"`）：侧栏展开 `220px` / 收起 `60px`；`.zymail-header` 右侧保留 `--desktop-caption-right-clearance: 138px` 承载 Fluent 窗口按钮。
- **Web 与 DSH 嵌入态**（`data-embed="web" | "dsh"`）：无系统窗口控制避让；顶栏高度保持全端统一的 `52px`；DSH 宿主容器最小适配宽度定为 `760px`（`<= 760px` 时自动收起侧栏并触发 Split 单栏模式，`SideDrawer` 通过 `cqw` + `calc(100% - 96px)` 自动钳制不溢出）。

### 4.2 容器查询测量层级与双轨阈值（解决 `A05`、`R2-B03`、`R2-B04`、`R2-B05`）

明确区隔视口查询与容器查询，杜绝断点混用、宽屏/窄屏跳变与轨宽溢出：
- **唯一视口查询（`@media`）**：仅用于全局壳层——① `@media (max-width: 1100px)` 侧栏自动收起；② `@media (max-height: 700px)` 触发矮屏垂直紧凑模式（`--list-row-min-height: 60px`，`--shell-banner-height: 32px`）。
- **主工作区容器（`@container workspace-stage`）**：绑定在 `#main-content`（**不含侧栏**的主内容画布，`container-type: inline-size; container-name: workspace-stage`），驱动两套结构底座：
  - **Split 底座（`.archetype-split`）**：`grid-template-columns: var(--shell-split-rail) minmax(var(--shell-detail-min-width), 1fr)`。在 `@container workspace-stage (max-width: 960px)` 下将 `--shell-split-rail` 切为 `var(--shell-list-width-md)`（上限 `312px`），在 `@container workspace-stage (max-width: 750px)` 下切为单栏主从（`312 + 400 = 712px <= 750px`，彻底杜绝 `720–748px` 区间横向溢出，解决 `R2-B05`），由 `data-detail-open="true|false"` 控制显隐，详情顶部显示 `← 返回列表`。
    - **状态机契约（解决 `A10`）**：初始无选中项时为 `false`；窗口从双栏缩窄至 `<= 750px` 且已有选中项时保持 `true`；在单栏详情态切换文件夹/筛选/搜索/翻页时自动重置为 `false`；点击 `← 返回列表` 切回 `false` 并保持列表滚动位置（`scrollTop`）与选中高亮。
  - **Canvas 底座（`.archetype-canvas`）**：通过 `data-canvas-size="sm|md|lg"` 映射 `760px / 920px / 960px` 居中单栏；其中 `today` / `actions` 在 `@container workspace-stage (min-width: 820px)` 且选中条目时切换为内联双栏分诊（解除 `920px` 最大宽限制，`grid-template-columns: minmax(360px, 1fr) minmax(380px, 46%); gap: 0` + `1px` 分隔线，最小轨宽和 `740px <= 820px`；窗口在 `1100px → 1101px` 跨越侧栏展开阈值时，`workspace-stage` 为 `881px >= 820px`，彻底消除反向跳变为抽屉的抖动，解决 `R2-B04`），在 `< 820px` 时选中条目以 `SideDrawer(width="wide")` 覆盖层滑入。
- **顶栏与列表子工具条双轨渐进精简（解决 `R2-B03`）**：由于全局顶栏宽度通常在 `520–1200px` 而列表栏子工具条宽度仅 `264–348px`，严禁共用同一套阈值，拆分为独立双轨：

**轨道 A：全局顶栏（`@container header-bar`，`flex-wrap: nowrap` 铁律）**

| 级别 | `header-bar` 宽度阈值 | 精确精简行为 |
| :--- | :--- | :--- |
| **L1 完整态** | `>= 860px` | 图标 + 完整按钮文案 + 计数徽章 + 完整搜索框（`260–340px`） |
| **L2 紧凑态** | `680px – 859px` | 隐藏次要副标题/日期星期；搜索框弹性收缩至 `220px`；分段标签隐藏计数括号外修饰词 |
| **L3 图标态** | `520px – 679px` | 顶栏 `trailingSlot` 次按钮切换为纯图标 + `title` Tooltip；保留主按钮短文案（`<= 4` 字） |
| **L4 溢出态** | `< 520px` | 所有非主动作自动收进统一 `···` 溢出菜单；`leadingSlot` 标题截断省略（`min-width: 80px`），保底主按钮与搜索框可用 |

**轨道 B：窄轨列表子工具条（`@container sub-toolbar`，绑定在列表栏 `SubToolbar`）**

| 级别 | `sub-toolbar` 宽度阈值 | 精确精简行为 |
| :--- | :--- | :--- |
| **S1 完整态** | `>= 320px` | 最多 3 个筛选胶囊（含数字计数）+ `筛选 ▾` 文字图标按钮 + 排序/批量图标 |
| **S2 紧凑态** | `260px – 319px` | 筛选胶囊省略括号/次要计数徽章；`筛选 ▾` 按钮切为纯漏斗图标 + 数字角标 |
| **S3 极窄态** | `< 260px` | 筛选胶囊折叠为单一当前态下拉菜单 + 漏斗图标（含数字角标），保证 `40px` 单行零溢出 |

### 4.3 `App.tsx` 全部 6 类通知映射与单槽抢占契约（解决 `A06`）

彻底消除顶栏下方纵向多条堆叠，将 `App.tsx:2630–2704` 全部 6 类提示精确归口：

| 原通知来源（`App.tsx`） | 归口目标 | 优先级与交互规则 |
| :--- | :--- | :--- |
| 1. `StandaloneDesktopStatusBanner` | `UnifiedBannerSlot` | **P1（最高）**：服务离线/认证失效等系统阻塞态，不可被低优抢占 |
| 2. `navigationError` | `UnifiedBannerSlot` | **P2**：路由/加载失败提示，带关闭按钮；关闭后队列自动回填下一条 |
| 3. `sentLookup`（仅 `mail` 发件箱） | `UnifiedBannerSlot` | **P3**：投递定位失败，含 `重试定位` 按钮与关闭按钮 |
| 4. `suggestions`（分类建议数组） | `UnifiedBannerSlot` | **P4（最低）**：聚合为单行 `有 N 条智能分类建议` + `查看处理`（点击打开 `SideDrawer` 逐条接受/忽略），不再多行平铺 |
| 5. `suggestionMsg` | `SyncToast` | 瞬态操作结果（3.5s 自动消失），零布局偏移 |
| 6. `syncMsg` | `SyncToast` | 瞬态同步结果（3.5s 自动消失），零布局偏移 |

**硬性不变量**：`UnifiedBannerSlot` 单时刻**最多渲染 1 条**横幅（常规 `36px` / 矮屏 `32px`）；存在多条待显告警时右侧显示 `+N` 队列角标，关闭当前条自动顺延下一条。

---

## 5. 共享 UI 原语契约（`webui/src/components/ui/`，解决 `A09`、`A16`）

所有 10 个页面组件统一迁入 `PageHeaderPortal`（消除旧 `useHeaderSlots` + `createPortal` 散落代码导致的双轨 API），并在 `webui/src/styles/ui.css` 统一定义样式：

```tsx
// 1. PageHeaderPortal.tsx（内部唯一消费 HeaderSlotContext，全部 10 个页面组件统一调用）
export interface PageHeaderPortalProps {
  leading?: ReactNode;
  trailing?: ReactNode;
  /** 无 HeaderSlotProvider（如单测独立渲染组件）时默认渲染轻量内联 fallback 头部 */
  fallbackInline?: boolean;
}

// 2. SubToolbar.tsx（高度锁定 var(--shell-subtoolbar-height): 40px，内置 container-name: sub-toolbar）
export interface SubToolbarProps {
  leading?: ReactNode;   // 最多 3 个筛选胶囊或紧凑分段控件
  trailing?: ReactNode;  // FilterPopover、排序、批量开关
  /** 批量模式激活时原地互斥替换 leading + trailing，高度保持 40px 不叠加 */
  batchBar?: ReactNode;
  className?: string;
}

// 3. FilterPopover.tsx（替代各页零散原生 <select> 与常驻 32px FilterChips 行）
export interface FilterPopoverProps {
  activeCount: number;       // >0 时触发按钮高亮并显示数字徽章 + 一键清除图标（解决 A16）
  onResetAll: () => void;
  label?: string;            // 默认 "筛选"
  align?: "start" | "end";
  children: ReactNode;       // 弹层内表单项
}

// 4. SideDrawer.tsx（统一全站右侧滑入抽屉，z-index: var(--layer-drawer): 500）
export interface SideDrawerProps {
  open: boolean;
  title: string;
  subtitle?: string;
  headerActions?: ReactNode;
  onClose: () => void;       // 绑定 Esc 键与遮罩点击
  width?: "default" | "wide";// default: --shell-drawer-width; wide: --shell-drawer-width-wide
  children: ReactNode;
}
```

---

## 6. 逐页精细化布局规格（10 个页面组件 / 11 个路由）

| 视图（路由 ID） | 底座 | `leadingSlot`（52px 顶栏左区） | `trailingSlot`（52px 顶栏中右区） | 需移除旧结构与核心布局要点 |
| :--- | :--- | :--- | :--- | :--- |
| **今日聚焦（`today`）** | Canvas (`md: 920px`) + 分诊分栏/抽屉 | 分段切换（3 项）：`今日(N)` / `等待中(N)` / `持续跟踪(N)` | 进度徽章 `X/Y` + `日报` + `规划今天` | 移除底部常驻快捷键条（迁入 `HotkeysHelpModal`）；`TodayPlanDrawer`/`TodayDailyReportDrawer` 切 `SideDrawer(width="wide")`；`workspace-stage >= 820px` 选中条目右侧展开内联分栏，`< 820px` 走 `SideDrawer(width="wide")` |
| **邮箱（`mail`：`inbound`/`outbound`/垃圾）** | Split | 文件夹名 + 未读/总数徽章 + `对话/单封` 切换 | 无选中时仅 `全标已读`；批量选中时无顶栏冗余（批量条留在列表 `SubToolbar`） | 移除 `.mailbox-panel__header`；列表栏用 `SubToolbar`（`全部/未读/待处理` + `FilterPopover` 含 `P0/P1`）+ 统一三行列表 + `MailboxPagination`；**单封操作保留在 `MailDetail` 右侧单行动作条（统一 `···` 溢出菜单）** |
| **写邮件（`compose`）** | Canvas (`lg: 960px`) + 辅助抽屉 | `← 返回` + `写邮件/回复/转发` + 保存时间戳 | `发送(▾)` 主按钮 + `丢弃` + `AI 辅助` 抽屉开关 | 移除 `.compose-shell__header` 与独立 `?` 弹层；无外框细底线收件人/主题区 + 单行不换行格式工具条 + 正文区；AI 辅助与原邮件对照收进 `SideDrawer(width="default")` |
| **草稿箱（`mail-drafts`）** | Split | `草稿箱` + 总数徽章（**5 态筛选不再塞入顶栏，解决 `A01`**） | `新建草稿` 主按钮 | 移除 `.mail-drafts-list-header` 与旧 5 列挤压芯片；列表栏顶部改用 `SubToolbar`（`全部 / 待审批(N) / 我的草稿` + `FilterPopover` 含 `已批准/已拒绝`）+ `MailboxPagination`；Agent 审批决策条固定在右侧详情栏顶部单行 |
| **全局搜索（`search`）** | Split | `← 返回` + `搜索结果` + `共 N 条` | `排序 ▾` + `FilterPopover`（发件人/文件夹/时间/附件） | 移除全宽 `.search-view__header` 与私有 `ResizeObserver <= 820px`；完全对齐 `.archetype-split` 与 `MailboxPagination`；列表与 `MailDetail` 高亮命中词 |
| **行动项（`actions`）** | Canvas (`md: 920px`) + 预览抽屉 | `行动项` + 分段切换（3 项）：`待办(N)` / `已完成(N)` / `全部` | `FilterPopover`（整合原 2 切换按钮 + `<select>`）+ `新建行动项` | 移除独立 `<header>` 与 `.action-items-pagination`（迁移至 `MailboxPagination`，保留每页条数选择）；高密度分组行；点击来源邮件展开 `SideDrawer(width="wide")` 只读预览原邮件（定义四态：骨架加载 / 拉取失败重试 / 已删邮件墓碑态 / 只读正文 + `在收件箱打开` 跳转按钮，解决 `A10`） |
| **知识工作台（`knowledge-workbench`）** | Split | `知识工作台` + 2 项切换（`知识库` / `来源索引`）+ 计数 | `FilterPopover` + `同步策略`（抽屉）+ `新建知识` | **彻底移除** `.knowledge-workbench__header` 大横幅与 `.workspace-search` 顶条；列表栏 `SubToolbar` 承载关键词过滤；`KnowledgePolicySettings` 与 `KnowledgeSourceDrawer` 统一使用 `SideDrawer` |
| **优先级规则（`priority-rules`）** | Canvas (`sm: 760px`) | `优先级规则` + 启用计数 | `新建规则` 主按钮 + `历史记录` | 统一 `.archetype-canvas[data-canvas-size="sm"]`；Hero 摘要卡 → Inset 分组列表 → 规则编辑走 `SideDrawer(width="default")` |
| **收件人保护（`protected-recipients`）** | Canvas (`sm: 760px`) | `收件人保护` + 保护对象数 | `添加保护对象` 主按钮 | 像素级对齐 `priority-rules` 的 Hero 卡与 Inset 分组列表间距及 `SideDrawer` 编辑交互 |
| **同步与状态 / 同步任务（`service-status` / `jobs`）** | Canvas (`sm: 760px`) | `同步与状态` + 健康状态徽章 | `立即增量同步` 主按钮 + `···` | 路由 `jobs` 定位至本页“同步任务队列” Inset 分节；Hero 卡 → 任务队列（点击展开日志）→ 本地存储分节 |

---

## 7. Detailed Implementation Plan（Wave 0 – Wave 2，共 13 张无冲突原子任务卡）

### 7.1 渐进迁移顺序与显式跨波次依赖门禁（解决 `A07`、`A14`、`R2-B07`、`R2-M04`）

严格遵循单文件所有权隔离，**同波次任意两张任务卡的改动文件清单交集必须为空**，且每个门禁（Gate）通过第 8.1 节自动化回归命令后方可进入下一波次：

1. **Wave 0（底座与原语，无业务页改动）**：
   - `T01`（Tokens + 底座原型 CSS + 共享 `index.css` / `mail-workspace.css` 底座清理）
   - **Gate 0a (`T01 → T02 / T03`)**：`T01` 合入并通过 Token 契约测试后，并行执行 `T02`（4 个共享原语）与 `T03`（Sidebar/Header 精简与 `search.css:2275` 清理）。
2. **Wave 1（通知单槽 + Canvas 类与低耦合页并行迁移）**：
   - **Gate 1a (`T02 + T03 → T04`)**：`T02`、`T03` 均完成后，先单独合入 `T04`（`App.tsx` 接入 `UnifiedBannerSlot` + `SyncToast`）。
   - **Gate 1b (`T04 → T05 / T06 / T07 / T08`)**：`T04` 通过后并行推进 `T05`（设置三页，**仅改 `protected-recipients.css` / `service-status.css`，不碰 `index.css`**）、`T06`（`knowledge-workbench`，独立 `workbench.css`）、`T07`（`actions`，独占 `index.css` 中 actions 区块）、`T08`（`today`，独立 `today.css`）。
3. **Wave 2（Split 核心邮件链路并行迁移 + 终验）**：
   - **Gate 2a (`T05–T08 → T09 / T10 / T11 / T12`)**：Wave 1 全绿后并行推进 `T09`（`mail`，独占 `index.css` 中 mail 区块）、`T10`（`search`，独立 `search.css`）、`T11`（`mail-drafts`，**仅改 `drafts.css`，不碰 `mail-workspace.css`**）、`T12`（`compose`，**仅改 `compose.css`，不碰 `mail-workspace.css`**）。
   - **Gate 2b (`T09–T12 → T13`)**：Wave 2 全绿后执行 `T13`（全量自动化回归 + 四端四分辨率视觉验收）。

### 7.2 原子任务卡清单（含精确路径、零写冲突隔离与必改断言，解决 `A02`、`A03`、`A07`、`A13`、`R2-B07`）

| 卡号 | 目标 | 改动文件清单（真实路径，同波次零交集） | 必改既有断言 & 绑定契约测试 |
| :--- | :--- | :--- | :--- |
| **T01** | Token 单向收敛、macOS `78px` 避让、两套原型 CSS 与共享底座清理 | `webui/src/styles/tokens.css`<br>`webui/src/styles/ui.css`<br>`webui/src/styles/index.css`（仅共享底座与设置通用类）<br>`webui/src/styles/mail-workspace.css`（统一清理共享轨道与残留规则） | 绑定 `global-tokens.test.ts`、`radius-tokens.test.ts`、`typography-tokens.test.ts`、`button-design-tokens.test.ts`、`design-token-contrast.test.ts`、`responsive-layout.test.ts`、`native-webview-effects.test.ts` |
| **T02** | 新增 4 个共享原语组件 | `webui/src/components/ui/PageHeaderPortal.tsx`<br>`webui/src/components/ui/SubToolbar.tsx`<br>`webui/src/components/ui/FilterPopover.tsx`<br>`webui/src/components/ui/SideDrawer.tsx`<br>`webui/src/components/ui/index.ts`<br>`webui/src/components/ui/ui.test.tsx` | 覆盖 Portal 注入与 `fallbackInline`、批量条 `40px` 互斥替换、`SubToolbar` S1–S3 窄轨响应式、`FilterPopover` 计数徽章与一键清除、`SideDrawer` `Esc` 与 `cqw` 宽度钳制 |
| **T03** | 精简 `Sidebar` 底部、`Header` 固定区与清理 `mac-collapsed` 冗余避让 | `webui/src/components/Sidebar.tsx`<br>`webui/src/components/Header.tsx`<br>`webui/src/styles/search.css`（顶栏与 `search.css:2275` 清理）<br>`webui/src/components/Sidebar.test.tsx`<br>`webui/src/components/Header.test.tsx` | **显式迁移 `Sidebar.test.tsx:187`**：将 `"管理与支持"` 折叠抽屉断言更新为底部直达治理导航项与状态圆点断言；绑定 `responsive-layout.test.ts` |
| **T04** | `App.tsx` 6 类通知单槽收敛与 `UnifiedBannerSlot` 抽离 | `webui/src/App.tsx`<br>`webui/src/components/UnifiedBannerSlot.tsx`（新建）<br>`webui/src/components/SyncToast.tsx`<br>`webui/src/components/StandaloneDesktopStatusBanner.tsx`<br>`webui/src/components/SyncToast.test.tsx`<br>`webui/src/App.test.tsx`<br>`webui/src/App.mail-navigation.test.tsx` | 验证 6 类通知精确归口（P1–P4 单槽队列回填 + `suggestionMsg`/`syncMsg` 走 `SyncToast`），抽离后后续卡片不再与 `T04` 冲突 |
| **T05** | 设置域三页（Canvas `sm: 760px`）对齐与抽屉编辑 | `webui/src/components/PriorityRulesPanel.tsx`<br>`webui/src/components/ProtectedRecipientsPanel.tsx`<br>`webui/src/components/ServiceStatusPanel.tsx`<br>`webui/src/styles/protected-recipients.css`<br>`webui/src/styles/service-status.css`<br>`webui/src/components/PriorityRulesPanel.test.tsx`<br>`webui/src/components/ProtectedRecipientsPanel.test.tsx`<br>`webui/src/components/ServiceStatusPanel.test.tsx` | 全量切换 `PageHeaderPortal` 并补齐 `trailingSlot` 主按钮；对齐 Hero 卡与 Inset 列表间距（复用 `T01` 在 `ui.css`/`index.css` 预置的 Canvas 通用类，不写 `index.css`） |
| **T06** | `knowledge-workbench` 消除三层顶栏堆叠 | `webui/src/workspace/KnowledgeWorkbench.tsx`<br>`webui/src/workspace/KnowledgeLibrary.tsx`<br>`webui/src/workspace/KnowledgeSourceDrawer.tsx`<br>`webui/src/workspace/KnowledgePolicySettings.tsx`<br>`webui/src/workspace/KnowledgeEditor.tsx`<br>`webui/src/styles/workbench.css`<br>`webui/src/workspace/KnowledgeWorkbench.test.tsx`<br>`webui/src/workspace/KnowledgeLibrary.test.tsx`<br>`webui/src/workspace/KnowledgePolicySettings.test.tsx` | 移除 `.knowledge-workbench__header` 与 `.workspace-search`；切入 `.archetype-split` 与 `SideDrawer` |
| **T07** | `actions` 迁入 Canvas + `MailboxPagination` + 只读来源预览抽屉 | `webui/src/components/ActionItemsPanel.tsx`<br>`webui/src/styles/index.css`（仅 actions 区块）<br>`webui/src/components/ActionItemsPanel.test.tsx`<br>`webui/src/action-items-filters-style.test.ts` | **显式迁移 `ActionItemsPanel.test.tsx:212`**：保留每页条数选择能力（由 `MailboxPagination` 的 `pageSizeOptions`/`onLimitChange` 原生承接），将选择器查询更新为 `MailboxPagination` 语义角色/label；实现来源邮件预览四态（加载/重试/墓碑/只读） |
| **T08** | `today` 对齐 Canvas 分诊（`>= 820px`）与统一 `SideDrawer` | `webui/src/components/TodayPanel.tsx`<br>`webui/src/components/TodayPlanDrawer.tsx`<br>`webui/src/components/TodayDailyReportDrawer.tsx`<br>`webui/src/components/HotkeysHelpModal.tsx`<br>`webui/src/styles/today.css`<br>`webui/src/components/TodayPanel.test.tsx`<br>`webui/src/components/TodayDailyReportDrawer.test.tsx`<br>`webui/src/components/HotkeysHelpModal.test.tsx` | 迁入 `PageHeaderPortal` 与 `SideDrawer(width="wide")`；移除底部常驻快捷键条并汇总入 `HotkeysHelpModal` |
| **T09** | `mail` 迁入 `PageHeaderPortal`、`.archetype-split` 与统一三行列表密度 | `webui/src/components/MailboxListPanel.tsx`<br>`webui/src/components/MailList.tsx`<br>`webui/src/components/ThreadList.tsx`<br>`webui/src/components/MailDetail.tsx`<br>`webui/src/styles/index.css`（仅 mail 区块）<br>`webui/src/components/MailboxListPanel.test.tsx`<br>`webui/src/components/MailList.test.tsx`<br>`webui/src/components/MailDetail.test.tsx` | 移除 `.mailbox-panel__header`；列表栏改用 `SubToolbar`；`MailDetail` 保留右侧单行动作条并全模式启用 `···` 溢出菜单；统一列表三行密度与 `data-detail-open` 状态机 |
| **T10** | `search` 迁入 `PageHeaderPortal`、`.archetype-split` 与 `MailboxPagination` | `webui/src/components/SearchView.tsx`<br>`webui/src/styles/search.css`（仅 search-view 区块）<br>`webui/src/components/SearchView.test.tsx`<br>`webui/src/search-tokens.test.ts` | 移除 `.search-view__header` 与私有 `ResizeObserver <= 820px`；对齐 `--shell-list-width` 与统一三行列表密度 |
| **T11** | `mail-drafts` 独立拆卡迁入 `PageHeaderPortal` 与 `.archetype-split` | `webui/src/components/MailDraftsPanel.tsx`<br>`webui/src/styles/drafts.css`<br>`webui/src/components/MailDraftsPanel.test.tsx` | 5 态筛选下沉至 `SubToolbar`（`全部/待审批/我的草稿` + `FilterPopover`），彻底避免顶栏水平爆仓；对齐统一三行列表密度（不碰 `mail-workspace.css`） |
| **T12** | `compose` 独立拆卡迁入 `PageHeaderPortal` 与 Canvas (`lg: 960px`) | `webui/src/components/ComposeMailView.tsx`<br>`webui/src/styles/compose.css`<br>`webui/src/components/ComposeMailView.test.tsx`<br>`webui/src/compose-tokens.test.ts` | 移除 `.compose-shell__header` 与独立 `?` 弹层；AI 辅助与原邮件对照收进 `SideDrawer`；确保 `ComposeMailView.test.tsx`（155KB）与 `compose-tokens.test.ts` 全绿（不碰 `mail-workspace.css`） |
| **T13** | 全量自动化回归 + 四端四分辨率视觉验收 | 验收记录与 `docs/plans/INDEX.md` 状态更新 | 执行第 8 节全部校验命令与验收矩阵 |

---

## 8. 验证命令与四端四分辨率验收矩阵

### 8.1 自动化回归命令（每个 Gate 必跑）

```bash
npm run typecheck
npm run webui:test
npm run webui:build
npm run check:imports
npm run desktop:check
```

### 8.2 四端 × 四分辨率验收矩阵（解决 `A12`、`R2-B01–B06`、`R2-M01–M03`）

在 **4 个窗口尺寸**（`1440×900`、`1280×800`、`1024×700`、`960×640`）× **4 个端形态**（macOS Desktop、Windows Desktop、Web、DSH 嵌入 `>= 760px`）下核验以下 6 项可量化硬指标：

| 验收指标 | 量化通过标准 |
| :--- | :--- |
| **1. 单顶栏一致性** | 全部 11 个路由（10 个页面组件）顶栏左区非空且全端高度锁定 `52px`；内容区零重复页面大标题；`knowledge-workbench` 顶部 Chrome 层数由 3 层降为 1 层顶栏 + 1 层 `40px` `SubToolbar`。 |
| **2. X/Y 轴硬预算** | Windows `960×640`（`738px` 净宽）下 `leadingSlot(>=180px) + trailingSlot(<=210px) + GlobalMailSearch(>=220px) + 同步(36px) + ?(32px)` 零换行、零裁切；常规无横幅纵向 Chrome `<= 128px`（含横幅列表 `164px` / 详情 `128px`）；`height <= 700px` 触发矮屏紧凑态（行高 `60px`，横幅 `32px`）。 |
| **3. macOS 交通灯零冲突** | macOS Desktop 非全屏（`:not([data-window-fullscreen="true"])`）收起侧栏宽锁定 `78px`，红绿灯完全落在侧栏左上角安全区内，零侵入 `.zymail-header`；全屏态侧栏恢复 `60px` 且无 `search.css:2275` 残留左空洞。 |
| **4. 分栏、分诊与抽屉零跳变** | 4 个 Split 视图左侧列宽单向继承 `--shell-list-width`（`<= 960px` 降级 `--shell-list-width-md` 上限 `312px`），`workspace-stage <= 750px` 一致切单栏且零溢出；`today`/`actions` 内联分诊阈值 `>= 820px`，`1100px → 1101px` 零反向跳变；`SideDrawer` 在 DSH `760px` 下按 `cqw`/`100% - 96px` 钳制不遮挡主画布入口。 |
| **5. 反馈与浮层真实层级** | 同步与分类建议结果走 `SyncToast`；`UnifiedBannerSlot` 单时刻最多 1 条横幅且关闭后队列回填；全站浮层严格遵循现网与新增 `z-index` 栈（`50 / 100 / 120 → 500 / 520 → 1000 → 1100 → 1200`）与 `Esc` 逐层关闭。 |
| **6. 契约测试全绿** | 全部 12 份样式/Token/布局/导航契约测试与组件单测通过，CI 无新增 warning。 |
