# Stage 6: Comprehension Test Report

**Target**: `docs/plans/2026-12-27-ui-ux-layout-consistency-plan.md`  
**Reviewer**: `egm-comprehension` (Zero External Context)

## Feature Specification Paraphrase (Sections 1–5)

该方案旨在收敛 `webui/`（React + TypeScript + Vite + CSS Tokens）的全局布局与视觉规范，覆盖 Tauri v2 Desktop（macOS >= 12.0、Windows 10/11）、Web 与 DSH（`dsh-mail`）三种运行模式，前置基线为 `2026-12-27-native-chrome-and-single-row-responsive-plan.md`。

- **第 1 节（背景、原则与红线）**：指出 HeaderSlot 半迁移（4/10 vs 6/10）、分栏轨道与阈值割裂、筛选/分页/列表密度碎片化、`App.tsx` 顶栏下方叠加 6 类提示条及快捷键入口分散。提出四条原则（单一顶栏权威、四大页面原型、单行不换行 + `@container` L1→L4 四级渐进精简、辅助任务抽屉化）和四条红线（三端避让 macOS 78px / Windows 138px / web / dsh、最小窗口 960x640 零水平滚动/零折行/零裁切、Token 唯一真相源、不改 `RichEmailBody` HTML 正文样式）。
- **第 2 节（Design Tokens）**：在 `webui/src/styles/tokens.css` 新增/收敛分栏轨道（`--shell-split-rail`）、详情最小宽 `420px`、紧凑分栏断点 `780px`、子工具栏 `40px`、筛选标签栏 `32px`、分页栏 `36px`、横幅 `36px`、各原型最大宽度、抽屉宽度/头部高度及列表行密度变量。
- **第 3 节（App Shell 与四大原型）**：定义左侧全高侧栏（220px/60px，`<=1100px` 自动收起）、52px 顶栏（`leadingSlot` + `trailingSlot` + 全局固定区）与单一反馈槽（`SyncToast` + `UnifiedBannerSlot`），以及 Type A–D 四套原型骨架。
- **第 4 节（共享 UI 基础组件）**：在 `webui/src/components/ui/` 与 `ui.css` 新增/收敛 `PageHeaderPortal.tsx`、`SubToolbar.tsx`、`FilterPopover.tsx`、`SideDrawer.tsx`、`CommandPalette.tsx`（P3）。
- **第 5 节（逐页规格）**：声明覆盖 11 个视图，表格包含 10 行。

## Detailed Implementation Plan Paraphrase (Sections 6–7)

- **第 6 节**：按 Wave 0–3 拆分为 T01–T14 共 14 项任务卡及并行依赖拓扑。
- **第 7 节**：定义 5 条自动化验证命令与 4 分辨率 × 3 模式 × 6 指标的多端验收矩阵。

## Comprehension Gaps, Ambiguities & Contradictions

- **`comp-1` | 🔴 Blocker | L6, 1.1/1.2, 3.1, 5**：主视图总数自相矛盾（11 个 vs 4/10 vs 6/10 vs 10 行表格）；未明确“发件箱/垃圾邮件”是 `mail` 子文件夹还是独立视图。
- **`comp-2` | 🔴 Blocker | 1.2, 3.2**：核心原则要求 `@container` L1→L4 四级渐进精简，但全文未定义 L1–L4 的具体容器宽度阈值及每级隐藏/折叠元素清单。
- **`comp-3` | 🔴 Blocker | 4.2, 4.3, 4.5**：`FilterPopover.tsx` 与 `CommandPalette.tsx` 缺少 props 接口签名；`SubToolbar.tsx` 未明确 `batchBar` 与 `activeFilters` 的高度叠加/互斥语义。
- **`comp-4` | 🔴 Blocker | 1.1, 3.1**：1.1 称 `App.tsx` 有 6 类提示条，但 3.1 `UnifiedBannerSlot` 仅列 3 类（`StandaloneDesktopStatusBanner > navigationError > sentLookup`），其余 3 类归宿及高优横幅关闭后的队列/回填语义未定义。
- **`comp-5` | 🔴 Blocker | 2, 3.2**：`<=1100px`、`<1040px`、`<780px`、`<640px` 未明确区分 `@media` 视口查询与 `@container` 容器查询。
- **`comp-6` | 🟡 Major | 2, 3.2**：`--shell-split-rail` 使用 `vw` 单位但嵌套在 `@container workspace-stage` 内，收起/展开侧栏时列宽不自适应；未说明 `SideDrawer` 打开时为覆盖式还是推挤式。
- **`comp-7` | 🟡 Major | 1.3, 3.1**：全高侧栏收起态 `60px < macOS 78px` 交通灯避让，缺少跨容器 padding 分配方案。
- **`comp-8` | 🟡 Major | 3.2**：Type B 选中双栏态未说明是否解除 `920px` 最大宽限制及列间 `gap`。
- **`comp-9` | 🟡 Major | 4.4**：`SideDrawer` 声明 `width?: "default" | "wide"` 但缺少 `"wide"` 对应的 Token/像素值，及遮罩/多抽屉互斥规则。
- **`comp-10` | 🟡 Major | 1.1/1.2, 4.1**：`HeaderSlot` 与 `PageHeaderPortal` 关系及 `fallbackInline` 触发条件未明示，未说明已迁移 4 页是否统一改用 `PageHeaderPortal`。
- **`comp-11` | 🟡 Major | 3.2**：Type A 单栏状态 `data-detail-open="true|false"` 缺少初始值、缩窄保持、切筛选重置与返回保留滚动位置的状态机定义。
- **`comp-12` | 🟡 Major | 6, 7**：验收矩阵中“3 模式（Desktop/Web/DSH）”与 1.3 节“macOS/Windows/web/dsh”口径需对齐（明确 Desktop 需分 macOS 与 Windows 分别验收）。
- **`comp-13` | 🟢 Nit | 1.1, 3.2**：正文中混用组件名（`TodayPanel`）与路由/视图 ID（`mail`），缺少统一映射表。
