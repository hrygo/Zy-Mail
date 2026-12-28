# Stage 5: Initial Zoom Out & Inventive Catalyst Report

**Target**: `docs/plans/2026-12-27-ui-ux-layout-consistency-plan.md`  
**Reviewers**: `egm-zoom-out`, `egm-inventive-catalyst` (`Mode: REVIEW`)

## 一、Zoom Out 战略与宏观架构审查（`egm-zoom-out`）

### `zoom-out-1` | 🔴 Blocker | macOS `78px` 交通灯避让与 `60px` 全高折叠侧栏存在直接几何冲突，且推翻前置基线结论未作说明
- **位置**：目标文档 L5、L14、L30、L67；基线文档 Section 2.1、2.2、3.1
- **差异**：基线 Section 2.1 明确选择「通栏贴边统一标题栏 + 零外边距分栏」，并显式否决「全高侧边栏 + 分段统一工具栏」（理由：`<= 1100px` 侧栏收起至 `52px`，小于 macOS 红绿灯 `78px` 安全区，必然冲突）。目标文档直接按「全高侧栏 `220px/60px` + `52px` 顶栏」执行，`60px < 78px`（缺口 `18px`），未说明高度与宽度变更如何解决红绿灯越界问题。
- **依据**：`<= 1100px` 收起侧栏时红绿灯必然向右侵入主内容顶栏 `18px` 或压住侧栏按钮，与 L30 三端兼容红线冲突。

### `zoom-out-2` | 🔴 Blocker | `960×640` 最小窗口下纵向 Chrome 堆叠吞噬 30.6% 视口高度
- **位置**：目标文档 L31、L48–L51、L57、L73、L77
- **差异**：`52px` 顶栏 + `36px` Banner + `40px` SubToolbar + `32px` FilterChips + `36px` Pagination = `196px / 640px = 30.6%`，列表仅剩 `444px`（按 `68px` 行高仅显示约 `6` 行），未规定 `height <= 700px` 下的紧凑降级策略。
- **依据**：与减少垂直 Chrome 浪费的初衷相悖。

### `zoom-out-3` | 🟡 Major | Type A 与 Type B 的响应式断点口径分裂，且 `780px` 阈值在桌面最小窗口下永不触发
- **位置**：目标文档 L24、L31、L43–L47、L85–L86
- **差异**：Type A 最小分栏宽 `284 + 420 = 704px`，在 `960px`（主区 `900px`）与 `1101px`（主区 `881px`）下 `780px` 永不触发；Type B 最小双栏宽 `760px` 却在 `< 1040px` 切覆盖抽屉，且未标明 `< 1040px` 是 `@container` 还是 `@media`。
- **依据**：若为 `@container`，`1200px` 宽屏配 `220px` 侧栏时容器 `980px < 1040px` 反常触发抽屉；若为 `@media` 则违背 L24 且在 DSH 嵌入模式下失效。

### `zoom-out-4` | 🟡 Major | Windows 最小窗口（`960px`）顶栏横向预算吃紧，缺少 Slot 收缩优先级
- **位置**：目标文档 L30、L31、L73；基线文档 Section 3.2
- **差异**：Windows `960px` 下：`960 - 60 - 138 = 762px`；扣除搜索框 `>= 260px` 与同步/`?` 约 `64–72px`，仅剩约 `430px` 给 `leadingSlot` + `trailingSlot`，未定义三者 `min-width` 与 L1–L4 `@container` 阈值。
- **依据**：带分段器的视图在 `430px` 内必然截断标题或压垮搜索框。

### `zoom-out-5` | 🟡 Major | 范围蔓延：将非布局业务特性捆绑进布局一致性方案
- **位置**：目标文档 L4、L19、L67、L96、L166–L170（T09、T13）
- **差异**：T09（`actions` 行内预览邮件的数据与状态机改造）和 T13（P3 `CommandPalette` 新功能）超出布局一致性重构范畴，混入同一 Wave 链条。
- **依据**：放大回归面并掩盖纯布局回归问题。

### `zoom-out-6` | 🟡 Major | DSH（`dsh-mail`）嵌入模式缺少宿主宽度区间与边界断言
- **位置**：目标文档 L6、L30、L211
- **差异**：未定义 DSH 宿主容器实测宽度区间与宿主顶栏嵌套约束。
- **依据**：L211 验收矩阵在 DSH 端缺乏可执行的自动化/视觉断言标准。

### `zoom-out-7` | 🟢 Nit | 主视图数量口径不一致（10 vs 11）
- **位置**：目标文档 L6、L16、L23、L31、L145
- **差异**：L16 写 `4/10 vs 6/10`，其余各处写 `11` 个主视图。
- **依据**：验收覆盖率分母失真，易漏验 `jobs`。

## 二、反平庸与过度抽象审查（`egm-inventive-catalyst`, `Mode: REVIEW`）

### `catalyst-1` | 🟡 Major | 伪原型分裂：Type C、Type D 与未选中态 Type B 实为同一参数化单栏画布
- **位置**：目标文档 L24、L52–L54、L86–L88
- **差异**：三者同为居中单栏画布，仅 `max-width`（`920px` vs `760px`）与是否挂 `SideDrawer` 不同。
- **依据**：拆成三套独立原型类徒增 CSS 重复与孤立断点，应收敛为 **Split** 与 **Canvas（参数化 `--shell-canvas-max-width` + 可选 Drawer）** 两套结构底座。

### `catalyst-2` | 🟡 Major | 过度包装：`PageHeaderPortal.tsx` 在既有 `useHeaderSlots` 上制造双轨 API
- **位置**：目标文档 L14、L16、L96
- **差异**：既有 4 个视图已跑通 `useHeaderSlots`，新增 `PageHeaderPortal.tsx` 若不同时迁移旧 4 页则会形成双轨范式。
- **依据**：需明确“全部 10/11 视图统一采用新原语”或直接强化 `useHeaderSlots` 钩子。

### `catalyst-3` | 🟢 Nit | 伪折中：`SubToolbar` + `FilterPopover` + 独立 `FilterChips` 行浪费 `32px` 垂直高度
- **位置**：目标文档 L48–L49
- **差异**：在 `640px` 矮屏下占去 `72px` 垂直高度。
- **依据**：已激活筛选可内联计数徽章于 `FilterPopover` 按钮内，仅在条件 `>= 2` 且容器高度充足时展开第二行。
