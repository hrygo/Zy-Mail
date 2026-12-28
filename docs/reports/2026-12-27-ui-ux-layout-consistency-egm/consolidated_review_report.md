# Consolidated EGM Review Report — 小原 Mail UI/UX 布局一致性方案

- **Target Document**: `docs/plans/2026-12-27-ui-ux-layout-consistency-plan.md`
- **Review Mode**: Uninterrupted Full Flow (Stages 5 → 6 → 7 → 8 → 9)
- **Status**: `resolved`（用户确认 `ac all`，A01–A16 已全部合入目标方案 v2）
- **Overall Gate Verdict**: **RESOLVED → Ready for Wave 0 Execution**
- **Stage Reports**:
  - Stage 5: [`zoom_out_report.md`](./zoom_out_report.md)
  - Stage 6: [`comprehension_report.md`](./comprehension_report.md)
  - Stage 7: [`critic_report.md`](./critic_report.md)
  - Stage 8: [`intermediate_zoom_out_report.md`](./intermediate_zoom_out_report.md)
  - Stage 9: [`implementation_readiness_report.md`](./implementation_readiness_report.md)

---

## 一、汇总统计与核心阻断结论

本轮跨 5 个阶段共识别 **58 条原始发现**，去重归并后形成 **16 项可执行修订动作（A01–A16）**：
- **🔴 Blocker（7 项，A01–A07）**：涉及几何死锁、真实代码路径错误、CSS 变量循环引用、`index.css` 遗漏、Wave 1 并行写入冲突与范围裁剪裁决，**必须全部解决后再启动编码**。
- **🟡 Major（7 项，A08–A14）**：涉及原型收敛、组件完整契约、全量通知与弹窗层级、契约测试绑定与宿主适配。
- **🟢 Nit（2 项，A15–A16）**：涉及模糊修辞量化、筛选可见性与术语规范化。

---

## 二、优先级修订动作清单（Prioritized Action Items）

### 🔴 Blocker（实施前必须关闭）

1. **`A01` — 裁决桌面壳层几何模型与 X/Y 轴 Chrome 硬预算**
   - **解决目标**：解除 macOS `78px` 红绿灯撞 `60px` 全高折叠侧栏的几何冲突、Windows `960px` 顶栏 `426px` 水平预算爆仓（尤以 `mail-drafts` 5 标签 + 3 按钮最严重）、以及 `960×640` 纵向 Chrome 占 `196px / 30.6%` 的三方死锁。
   - **可执行改法**：
     1. 明确壳层裁决：**保留前置基线 Section 2.1 的通栏贴边顶栏**，或若保留现网全高侧栏则必须将 macOS 收起态左侧避让提升至 `>= 78px`（并在顶栏左区写明条件补偿契约），明确与基线文档的继承/覆盖关系。
     2. 严控全局 52px 顶栏职责：**`leadingSlot` 仅放视图标题 + 最多 3 项分段切换（`mail-drafts` 5 态筛选下沉至列表 `SubToolbar` 走“核心 3 态 + `筛选 ▾`”）**；`MailDetail` 单封邮件动作保留在右侧详情栏单行工具条中，避免跨栏违背 Fitts 定律且彻底解放顶栏 `trailingSlot` 水平空间。
     3. 增补 `height <= 700px` 矮屏紧凑模式（隐藏次要摘要条、`FilterChips` 默认收进 `FilterPopover` 计数徽章内，保证 `960×640` 纵向 Chrome `<= 128px`）。

2. **`A02` — 修复 `tokens.css` 变量依赖方向与 `index.css` 遗漏**
   - **解决目标**：消除 CSS 变量循环引用与层叠覆盖风险。
   - **可执行改法**：
     1. 以现有 `tokens.css:277` `--shell-list-width`（含 `-lg`/`-md`）为唯一根变量，让 `--shell-split-rail`、`--layout-list-width`、`--mail-workspace-list-width`、`--workspace-mail-list-width`、`--layout-search-list-track` 全部单向指向 `--shell-list-width`（禁止反向环引用）。
     2. 对账 `--layout-compose-max: 960px`（`tokens.css:246`）与新提 `--shell-compose-max-width: 920px`，统一为单一值并复用既有 `--shell-sidebar-width: 220px` 与 `--native-toolbar-height: 52px`。
     3. 将 `webui/src/styles/index.css` 显式写入 `T01`、`T04`、`T09`、`T11`、`T12` 的改动清单。

3. **`A03` — 修正真实代码路径错误（`workspace/` 目录）**
   - **解决目标**：修复 `T07` 中不存在的 `webui/src/components/KnowledgeWorkbench.tsx` / `KnowledgeLibrary.tsx` 路径。
   - **可执行改法**：更正为 `webui/src/workspace/KnowledgeWorkbench.tsx`、`KnowledgeLibrary.tsx`、`KnowledgeSourceDrawer.tsx`、`KnowledgePolicySettings.tsx`、`KnowledgeEditor.tsx` 及对应 `*.test.tsx`。

4. **`A04` — 统一权威 View Registry 口径（10 vs 11 视图矛盾）**
   - **解决目标**：消除全文 11 视图 vs `4/10 vs 6/10` vs 10 行表格的口径分裂。
   - **可执行改法**：以 `PrimaryAppView` 枚举为准建立声明式 View Registry 表（明确 `mail` 含 inbox/outbox/spam 子视图、`jobs` 合并至 `service-status` 视图的路由重定向策略，精确列出“中文名（`route-id`）→ 组件文件 → 原型 → HeaderSlot 现状”）。

5. **`A05` — 明确 `@container` 测量层级与 L1–L4 精确宽度阈值**
   - **解决目标**：消除 `@media` 与 `@container` 混用、补全 L1–L4 断点、消除 Type A (`780px`) 与 Type B (`1040px`) 的无依据断层。
   - **可执行改法**：明确侧栏自动收起（`<= 1100px`）走视口 `@media`，主工作区内所有布局与工具栏降级全部绑定 `@container workspace-stage`（不含侧栏的主内容区）与 `@container sub-toolbar`，给出 L1（`>= 860px`）/ L2（`680–859px`）/ L3（`520–679px`）/ L4（`< 520px`）的精确元素隐藏/折叠表，统一 Split 切换阈值。

6. **`A06` — 完整映射 `App.tsx` 全部 6 类通知条与单槽抢占契约**
   - **解决目标**：补齐被遗漏的 3 类提示条（含 `suggestions`、`syncMsg`、`suggestionMsg`）。
   - **可执行改法**：列出全部 6 类通知的精确去向表（瞬态 3 类 → `SyncToast`；阻塞/需操作 3 类 → `UnifiedBannerSlot`），并写明并发上限（最多 1 条 `36px`）、抢占优先级、关闭后队列回填与防布局抖动规则。

7. **`A07` — 拆分巨型/冲突任务卡并做范围 Go/No-Go 裁剪**
   - **解决目标**：消除 Wave 1 并行修改 `App.tsx` 冲突、拆分 `T05` 两个 200KB+ 巨型组件、明确必挂测试迁移规约，并裁决非布局范围（T09 行内预览数据层 / T13 `CommandPalette`）。
   - **可执行改法**：
     1. `T04` 与 `T08` 改为串行依赖（先 `T08` 抽离 `UnifiedBannerSlot` 降低 `App.tsx` 耦合，再执行 `T04`）；
     2. `T05` 拆分为 `T05a`（`MailDraftsPanel`）与 `T05b`（`ComposeMailView`）；
     3. 合并 `T11` 列表行规范至 `T04`/`T05a`/`T06`，避免同一大文件跨 Wave 重复改造；
     4. 明确 `Sidebar.test.tsx:187`（`"管理与支持"`）与 `ActionItemsPanel.test.tsx:212`（`.action-items-pagination__select`）的断言迁移策略；
     5. 明确将 `CommandPalette`（T13）与 `actions` 后端/状态机数据层剥离为独立后续迭代（或仅在 `actions` 复用既有 `fetchMailDetail` 缓存接口并补齐四态规范）。

---

### 🟡 Major（修订方案时同步补齐）

8. **`A08` — 将 4 大原型收敛为 2 套结构底座（`Split` + 参数化 `Canvas`）**：将 Type B 未选中态、Type C、Type D 收敛为 `.archetype-canvas`（通过 `--shell-canvas-max-width: 760px | 920px` 控制），Type B 选中态即带 `SideDrawer` 或可切换 `Split` 的特例；同时明确 `Split` 使用容器百分比或安全 `clamp` 避免侧栏展开/收起时列宽僵死。
9. **`A09` — 消除 `HeaderSlot` 双轨 API 并补齐全部共享原语 Props 契约**：明确已迁移的 4 个视图是否统一迁至 `PageHeaderPortal`（或直接强化 `useHeaderSlots`）；补齐 `FilterPopover`、`SideDrawer`（含 `width="wide"` Token 数值与覆盖/推挤语义）与 `SubToolbar`（`batchBar` 互斥替换与 `activeFilters` 折叠规则）的完整 TypeScript 接口。
10. **`A10` — 补齐 `data-detail-open` 状态机与 `actions` 预览四态规范**：定义 Type A 单栏态的初始值、缩窄保持、切筛选重置与滚动位置恢复；定义 `actions` 原地预览的加载/失败/已删邮件墓碑态与只读/写操作联动策略。
11. **`A11` — 纳入全部全局弹窗/覆盖层与 `z-index` / 焦点 / `Esc` 栈**：归类 `MailRecallApprovalView`、`OnboardingModal`、`SoftwareUpdateModal`、`ImageLightbox`，规定全局层级栈、Focus Trap 与 `Esc` 逐层关闭顺序。
12. **`A12` — 补齐 Host Chrome Adapter 与 DSH 嵌入模式边界**：抽象 `desktop`（macOS/Windows）、`web`、`dsh` 的顶栏高度、安全边距与拖拽区差异；明确 DSH 宿主容器宽度区间及验收矩阵将 Desktop 拆分为 macOS 与 Windows 两项独立核验。
13. **`A13` — 将 12 份样式/Token/集成契约测试绑定到对应 Wave 任务卡**：把 `responsive-layout.test.ts`、`native-webview-effects.test.ts`、`action-items-filters-style.test.ts`、全部 `*-tokens.test.ts`、`App.test.tsx`、`App.mail-navigation.test.tsx` 显式分配至 `T01`/`T03`/`T04`/`T05a`/`T05b`/`T06`/`T08`/`T09`/`T12`。
14. **`A14` — 补充渐进迁移顺序与回滚隔离策略**：明确按“Registry + Tokens + 原语 → Canvas 类设置页 → Split 类邮件页”的渐进切换顺序及单视图级回滚边界。

---

### 🟢 Nit（打磨方案质量）

15. **`A15` — 替换全部模糊修辞为可测试指标**：消除“紧凑进度胶囊”“精简”“友好控制”“柔和底色”“按需”等措辞，改为精确 Token/字号/字符数/布尔条件；正文统一使用“中文名（`route-id`）”。
16. **`A16` — 保证筛选收起时的状态可见性**：取消独立 `32px` `FilterChips` 常驻行时，必须在 `FilterPopover` 按钮上保留非零激活计数徽章与一键清除入口，避免误导用户认为列表数据缺失。

---

## 三、追踪矩阵（Traceability Matrix）

| 修订动作 | 严重级 | 映射的原始审查发现 ID（Stages 5–9） |
| :--- | :--- | :--- |
| **A01** 壳层几何与 X/Y 轴 Chrome 预算 | 🔴 Blocker | `zoom-out-1`, `zoom-out-2`, `zoom-out-4`, `comp-7`, `design-1`, `design-2`, `design-3`, `inter-1`, `inter-2` |
| **A02** `tokens.css` 依赖方向与 `index.css` 补全 | 🔴 Blocker | `code-2`, `code-3`, `code-4`, `code-5`, `code-7` |
| **A03** 修正 `workspace/` 真实文件路径 | 🔴 Blocker | `code-1`, `impl-7` |
| **A04** 统一权威 View Registry（10 vs 11） | 🔴 Blocker | `zoom-out-7`, `comp-1`, `comp-13`, `struct-1`, `inter-7` |
| **A05** `@container` 层级与 L1–L4 精确阈值 | 🔴 Blocker | `zoom-out-3`, `comp-2`, `comp-5`, `design-4`, `inter-5` |
| **A06** `App.tsx` 6 类通知映射与单槽抢占 | 🔴 Blocker | `comp-4`, `design-5`, `inter-3` |
| **A07** 任务卡拆分、测试迁移与范围裁剪 | 🔴 Blocker | `zoom-out-5`, `impl-1`, `impl-2`, `impl-3`, `impl-4`, `code-6`, `inter-4` |
| **A08** 原型收敛为 Split + 参数化 Canvas | 🟡 Major | `catalyst-1`, `comp-6`, `comp-8` |
| **A09** 统一 Header API 与共享原语 Props | 🟡 Major | `catalyst-2`, `comp-3`, `comp-9`, `comp-10`, `struct-3`, `impl-6` |
| **A10** `data-detail-open` 与 `actions` 预览状态机 | 🟡 Major | `comp-11`, `struct-4` |
| **A11** 全局弹窗清单、`z-index` 与焦点/`Esc` 栈 | 🟡 Major | `struct-2`, `inter-8` |
| **A12** Host Chrome Adapter 与 DSH/多端验收 | 🟡 Major | `zoom-out-6`, `comp-12`, `inter-6` |
| **A13** 12 份契约测试绑定至 Wave 任务卡 | 🟡 Major | `impl-5` |
| **A14** 渐进迁移顺序与回滚策略 | 🟡 Major | `inter-9` |
| **A15** 模糊修辞量化与术语规范 | 🟢 Nit | `style-1`, `style-2` |
| **A16** 筛选折叠时的可见性与一键清除 | 🟢 Nit | `catalyst-3`, `inter-10` |
