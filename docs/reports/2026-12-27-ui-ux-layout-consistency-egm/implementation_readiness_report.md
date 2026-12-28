# Stage 9: Implementation Readiness & Codebase Details Report

**Target**: `docs/plans/2026-12-27-ui-ux-layout-consistency-plan.md` (Sections 6–7)  
**Reviewers**: `egm-implementation-readiness`, `egm-codebase-details`

## 一、`egm-implementation-readiness`

- **`impl-1` | 🔴 Blocker | Wave 1 — `T04`, `T08`（及 `T13`）**：`T04` 与 `T08` 在 Wave 1 并行修改同一 100KB+ 核心文件 `webui/src/App.tsx`，必然引发合并冲突，需改为串行或先抽离独立子组件挂载点。
- **`impl-2` | 🔴 Blocker | Wave 1 — `T05`**：单卡捆绑两个 200KB+ 巨型组件（`ComposeMailView.tsx` 227KB / 测试 155KB + `MailDraftsPanel.tsx` 214KB / 测试 181KB），风险与上下文半径失控，必须拆分为独立任务卡。
- **`impl-3` | 🔴 Blocker | Wave 0–3**：跨 Wave 文件所有权未锁定（`T11` 与 `T05`/`T06` 重复修改 `MailDraftsPanel.tsx`/`SearchView.tsx`；`T09` 与 `T07` 重复修改 `workbench.css`），易产生二次返工与覆盖。
- **`impl-4` | 🔴 Blocker | Wave 0 `T03`, Wave 2 `T09`**：必挂既有单测缺少迁移规约：`Sidebar.test.tsx:187` 断言 `"管理与支持"`；`ActionItemsPanel.test.tsx:212` 断言 `.action-items-pagination__select`（需明确 `MailboxPagination` 是否支持每页条数选择或迁移该断言）。
- **`impl-5` | 🟡 Major | Wave 0–3**：全部 12 份样式/Token/布局/集成契约测试未绑定到对应改造卡（`responsive-layout.test.ts`、`native-webview-effects.test.ts`、`action-items-filters-style.test.ts`、`global-tokens.test.ts`、`compose-tokens.test.ts`、`search-tokens.test.ts`、`button-design-tokens.test.ts`、`radius-tokens.test.ts`、`typography-tokens.test.ts`、`design-token-contrast.test.ts`、`App.test.tsx`、`App.mail-navigation.test.tsx`）。
- **`impl-6` | 🟡 Major | Wave 0 `T02`**：新增原语缺少与 `.archetype-*`、`index.css` 的样式边界及对既有抽屉（`KnowledgeSourceDrawer`/`TodayPlanDrawer`/`TodayDailyReportDrawer`）的替换范围定义。
- **`impl-7` | 🟢 Nit | Wave 1 `T07`**：遗漏 `KnowledgeWorkbench.test.tsx`、`KnowledgeLibrary.test.tsx`、`KnowledgePolicySettings.test.tsx`。

## 二、`egm-codebase-details`

- **`code-1` | 🔴 Blocker | Wave 1 `T07`**：文件路径错误——写成了 `webui/src/components/KnowledgeWorkbench.tsx` 与 `KnowledgeLibrary.tsx`，真实路径为 `webui/src/workspace/KnowledgeWorkbench.tsx`、`KnowledgeLibrary.tsx`（及同目录 `KnowledgeSourceDrawer.tsx`、`KnowledgePolicySettings.tsx`、`KnowledgeEditor.tsx`）。
- **`code-2` | 🔴 Blocker | Wave 0 `T01`**：`tokens.css` 真实依赖方向相反——L280 `--shell-split-rail: var(--shell-list-width);` 已是别名，且存在 `--shell-list-width`（含 `-lg`/`-md`）、`--layout-list-width`、`--mail-workspace-list-width`、`--workspace-mail-list-width`；直接反向指向会触发 CSS 变量循环引用失效。正确做法是以 `--shell-list-width` 为根或统一翻转全部别名并保留 `-lg`/`-md` 变体。
- **`code-3` | 🔴 Blocker | Wave 0–2**：全方案完全遗漏 `webui/src/styles/index.css`（`.mailbox-panel__header`、`.mail-detail__action-bar`、`.mail-drafts-filter-chips`、`.action-items-header`、`.priority-rules-toolbar` 的真实定义文件），必然引发层叠冲突或死 CSS。
- **`code-4` | 🟡 Major | Section 2 / `T01`**：提出 `--shell-compose-max-width: 920px` 但未对账 `tokens.css:246` 既有的 `--layout-compose-max: 960px`（差值 40px）。
- **`code-5` | 🟡 Major | `T01`, `T03`**：未显式声明复用既有 `--shell-sidebar-width: 220px`（L274）与 `--native-toolbar-height: 52px`（L609）。
- **`code-6` | 🟡 Major | `T09`**：未核实 `MailboxPagination` 是否支持每页条数选择器（`.action-items-pagination__select`）。
- **`code-7` | 🟢 Nit | `T12`**：遗漏 `PriorityRulesPanel` 依赖的 `index.css` 及三页对应测试文件清单。
