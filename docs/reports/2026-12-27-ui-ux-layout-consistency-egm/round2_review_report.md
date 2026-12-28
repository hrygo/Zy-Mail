# Round 2 EGM Re-Audit Report — v2 方案复审

- **Target Document**: `docs/plans/2026-12-27-ui-ux-layout-consistency-plan.md` (v2 → v3)
- **Reviewers**: `egm-zoom-out` + `egm-design` (R2), `egm-comprehension` (R2), `egm-implementation-readiness` + `egm-codebase-details` (R2)
- **Status**: `resolved`（用户确认 `ac all`，R2-B01–B07 与 R2-M01–M04 已全部合入 v3 终版）
- **Round 2 Gate Verdict**: **RESOLVED → v3 Ready for Wave 0 Execution**

## 一、🔴 Blocker（必须修复）

1. **`R2-B01`（源码属性名失真，`r2-code-1`）**：v2 写 `:not([data-desktop-fullscreen="true"])`，但真实代码（`webui/src/embed-mode.ts:95`、`webui/src/styles/search.css:395,2274,2508`）使用的是 **`data-window-fullscreen="true"`**，且 `search.css:2275` 已存在 `.zymail-header.zymail-header--mac-collapsed` 需同步清理/联动，避免全屏态失效或双重留白。
2. **`R2-B02`（`z-index` 层级栈倒置与撞车，`r2-code-2`、`r2-comp-5`）**：v2 写的 `100/200/250/300/400` 与 `webui/src/styles/tokens.css:361–367` 真实基线（`--layer-base: 0`、`--layer-raised: 2`、`--layer-dropdown: 50`、`--layer-header: 100`、`--layer-popover: 120`、`--layer-modal: 1000`、`--layer-toast: 1100`）直接冲突，且把 Toast 压到了 Modal 下方。必须以 `tokens.css:361–367` 为唯一真源，仅增量定义 `--layer-drawer: 500`、`--layer-drawer-popover: 520` 与 `--layer-lightbox: 1200`。
3. **`R2-B03`（`sub-toolbar` 共用 `header-bar` 阈值导致永久锁死 L4，`r2-design-1`）**：Split 列表栏宽仅 `284–348px < 520px`，共用 `860/680/520` 会令 `sub-toolbar` 在 4K 屏下也锁死 L4。必须拆分独立窄栏阶梯：`@container sub-toolbar`（L1 `>= 320px`、L2 `260–319px`、L3 `< 260px`）。
4. **`R2-B04`（`1100px → 1101px` 反向跳变，`r2-comp-1`、`r2-design-4`）**：`1100px` 收起侧栏时 `workspace-stage = 1040px >= 960px`（双栏）；拉宽 1px 到 `1101px` 展开 `220px` 侧栏后 `workspace-stage = 881px < 960px`（反而倒退回抽屉）。将 `today`/`actions` 分栏阈值下调至 **`>= 820px`**（`minmax(360px, 1fr) minmax(380px, 46%)`，最小和 `740px <= 820px`），彻底消除反向跳变。
5. **`R2-B05`（`Split` 721–748px 区间横向溢出，`r2-design-3`）**：`348px + 400px = 748px > 721px`。将 Split 单栏断点上调至 **`<= 750px`**（同时窄容器下 `--shell-list-width-md` 上限 `312px`，`312 + 400 = 712px <= 750px`），数学上杜绝溢出。
6. **`R2-B06`（`SideDrawer(width="wide")` 使用 `vw` 导致 DSH 760px 容器爆宽至 81.6%，`r2-design-2`）**：改为容器相对夹紧 `clamp(360px, 46cqw, 620px)` 且叠加 `max-width: calc(100% - 96px)`。
7. **`R2-B07`（同波次样式文件并行写冲突，`r2-impl-1`、`r2-impl-2`）**：Wave 1 中 `T05` 与 `T07` 同时修改 `webui/src/styles/index.css`；Wave 2 中 `T11` 与 `T12` 同时修改 `webui/src/styles/mail-workspace.css`。需将共享样式清理前置至 `T01`，`T05`/`T07` 与 `T11`/`T12` 各自只修改专属样式文件或显式串行。

## 二、🟡 Major（同步收口）

- **`R2-M01`（`r2-design-5`）**：Windows `960px` 顶栏预算补算 `padding-inline: 12px`（共 `24px`），将 `trailingSlot` 在 `960px` 下的硬上限收紧至 `210px`（超宽自动 L3 图标化）。
- **`R2-M02`（`r2-design-6`）**：垂直预算表显式列出带 `UnifiedBannerSlot (36px)`（`164px`）与 `MailDetail` 顶部单行动作条（`40px`）的实测余量，并在 `max-height: 700px` 下将 Banner 压缩至 `32px`。
- **`R2-M03`（`r2-code-3`）**：取消 `web`/`dsh` 单独降为 `48px` 的改动，全端统一沿用 `tokens.css:609` 既有的 `--native-toolbar-height: 52px`，避免与 `search.css` 既有 52px 定位产生 `4px` 错位。
- **`R2-M04`（`r2-comp-10`）**：在 Wave 依赖图中显式写出波次间门禁（`T02/T03 → T04`、`T05–T08 → T09–T12`）及 `T01` 冻结前置条件。
