# Stage 8: Intermediate Zoom Out Report

**Target**: `docs/plans/2026-12-27-ui-ux-layout-consistency-plan.md`  
**Reviewer**: `egm-zoom-out` (Cross-Stage Systemic Audit)  
**Inputs**: `zoom_out_report.md`, `comprehension_report.md`, `critic_report.md`

## Cross-Stage Systemic Findings

- **`inter-1` | 🔴 Blocker**：`zoom-out-1`（全高 `60px` 侧栏撞 macOS `78px` 红绿灯）、`zoom-out-2`（`960×640` 纵向 Chrome 达 `196px / 30.6%`）与 `zoom-out-4`/`design-2`（Windows `960px` 顶栏仅剩约 `426px` 水平预算）构成三方几何死锁。若不先确立“单一全局顶栏预算 + 垂直/水平硬性降级优先级”，独立修补会在 X 轴与 Y 轴间来回搬运溢出。
- **`inter-2` | 🔴 Blocker**：若按 `design-3` 将 `MailDetail` 动作保留在右侧详情栏，且按 `design-2` 将 `mail-drafts` 5 标签筛选下沉出顶栏，则多数视图的 `trailingSlot` 被抽空，同时 `Split` 视图出现“52px 全局顶栏 + 40–48px 详情动作栏”双层 Chrome，反噬 `zoom-out-2`。必须先明确 `trailingSlot` 的保留边界及是否需要 `PageHeaderPortal`。
- **`inter-3` | 🔴 Blocker**：`comp-4`（6 类 notice 仅映射 3 类）与 `design-5`（遗漏 `suggestions`）若直接补进 `UnifiedBannerSlot` 而无单槽抢占与并发上限契约，将直接恶化 `zoom-out-2` 与 `comp-3`。必须立硬上限：单时刻最多 1 条 `36px` 横幅 + 抢占队列 + 与 `SubToolbar` 合并高度上限。
- **`inter-4` | 🔴 Blocker**：`zoom-out-5`（判定 T09 内联预览与 T13 `CommandPalette` 属范围蔓延）与 `comp-3`/`struct-4`（要求补全其 props 与异步状态机）方向相反，必须在进入修订前做前置 Go/No-Go 范围裁决。
- **`inter-5` | 🔴 Blocker**：`comp-2`（L1–L4 阈值缺失）、`comp-5`（`@media` vs `@container` 混用）、`zoom-out-3`（`780px` vs `<1040px`）与 `zoom-out-6`（DSH 宽度未定义）指向同一根因：未唯一指定 `@container` 测量的容器层级（外壳 vs 不含侧栏的主内容区）与防抖动安全边界。
- **`inter-6` | 🟡 Major**：缺少 Host Chrome Adapter 抽象，未隔离 `desktop`（macOS/Windows）、`web` 与 `dsh` 嵌入态在顶栏高度（`44–48px` vs `52px`）、系统安全区与拖拽区上的差异。
- **`inter-7` | 🟡 Major**：`comp-1`（11 vs 10 视图矛盾）的根因是缺少声明式单一 View Registry Schema，仅修正文字数字无法防止后续路由、原型、顶栏槽位漂移。
- **`inter-8` | 🟡 Major**：缺失动态布局切换（`Split` ↔ 单栏、侧栏收起/展开）、浮层叠放（`Modal`/`Drawer`/`Popover`）及异步横幅插入下的焦点管理、`Esc` 拦截优先级与滚动位置恢复契约。
- **`inter-9` | 🟡 Major**：跨全应用的原型与 API 重构缺少渐进迁移顺序与单视图回滚隔离策略。
- **`inter-10` | 🟢 Nit**：`catalyst-3` 压缩独立 `32px` `FilterChips` 时需确保 `FilterPopover` 触发器上保留非零计数徽章与一键清除入口，避免隐藏筛选导致“数据丢失”错觉。
