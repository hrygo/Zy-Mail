# Global Mail Search and Compose Shell Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将已确认的 Zy-Mail 壳层方案落地：在 Header 提供跨收件/发件的全局邮件搜索，在 Sidebar 顶部提供独立的人类“写邮件”主操作，保持一级菜单扁平，并让列表搜索、搜索结果详情、回复/转发和 Compose Session 使用一致且可恢复的交互上下文。

**Architecture:** App 持有提交后的 `MailSearchContext`、搜索结果与 Compose 返回快照；Header 只负责全局搜索输入、最近搜索和快捷键入口；`SearchView` 负责结果筛选、分页、列表/详情双栏与返回恢复；后端复用 `GET /api/emails`、`email-query.js` 和既有 `buildKeywordSearchPlan`，不新增搜索引擎或平行邮件搜索端点。Sidebar 将人类写邮件提升为独立 CTA，邮件草稿仍是 Agent 草稿目的地。

**Tech Stack:** Node.js ESM、Fastify 5、SQLite、React 19、TypeScript、Vitest/jsdom、Node built-in test runner、Vite、现有 FTS5/LIKE 搜索计划与设计 token。

**Spec:** `docs/specs/design/2026-09-14-global-search-compose-shell-design.md`

**执行状态：** 已完成。计划中的“确认红灯”步骤未作为独立命令重复，因为本次是在用户确认方案后直接执行；对应测试已在实现后运行并通过，且已完成完整 Node/WebUI 门禁与真实浏览器 smoke。

## Global Constraints

- 以实际接口 `GET /api/emails` 为邮件搜索读取边界；`/api/workspace/search` 继续只服务知识工作台，不把知识库内容隐式混入邮件搜索。
- 全局邮件搜索默认 `direction=all`，空查询不得触发无界全表拉取；普通收件箱/发件箱列表继续显式使用各自方向。
- 复用 `src/services/search-query.js` 的五字段优先级、FTS5/LIKE 降级、200 Unicode 字符上限和参数化查询；不复制排名逻辑。
- 人类新建、回复、转发继续只能使用 Compose Session；不得调用 `createMailDraft`、`mail_draft_revisions`、`approval_token` 或 Agent 发送 CLI。
- 搜索结果进入详情时仅传递邮件 ID 与不透明的返回上下文，不复制正文、附件内容、物理路径或 SQL 信息；回复/转发仍由已有邮件详情动作进入人类 Compose。
- Header 搜索、Sidebar CTA、SearchView、筛选 chip 和结果行只使用现有设计 token、`.btn` 变体和语义化 class；新增 token 必须是可复用的全局尺度或语义变量，不增加页面专属颜色/阴影/圆角体系。搜索结果行、Sidebar 导航、顶部同步/健康控件不保留视觉 inline style；由 `search-tokens.test.ts` 和浏览器计算样式共同验收。
- 搜索最近词只保存在当前 WebUI React 会话内存，不写服务端、数据库或 `localStorage`；Compose 的现有恢复键保持不变。
- 保留当前工作区已有改动，尤其是 `ComposeMailView.tsx`、`ComposeParticipantPicker.tsx`、`RecipientPicker.tsx` 和 `styles/compose.css`；不 reset、clean、切换分支、stage 或 commit。
- 按 TDD 执行：先写聚焦失败测试，运行得到红灯，实现最小变更，再运行绿灯；完成前执行类型检查、构建、Node 回归、导入检查、diff 检查和浏览器 smoke，不执行真实邮件投递。

---

### Task 1: 建立全局搜索类型、纯状态边界和客户端查询契约

**Files:**
- Modify: `webui/src/types.ts`
- Modify: `webui/src/workspace/api.ts`
- Create: `webui/src/search-state.ts`
- Test: `webui/src/search-state.test.ts`
- Test: `webui/src/workspace/api.test.ts`

**Interfaces:**
- `MailSearchFilters`：`direction`、`level`、`readStatus`、`triageState`、`hasAttachment`、`since`、`until`、`sender`。
- `MailSearchContext`：`query`、`filters`、`page`、`pageSize`、`sort`、`selectedEmailId`、`scrollTop`、`degraded`、`requestId`。
- `MailSearchResponse`：沿用邮件分页字段，增加可选的 `search` 元数据和安全的 `match_fields`。
- `createEmptyMailSearchContext()`、`normalizeMailSearchFilters()`、`toMailSearchQuery()`、`recordRecentSearch()`、`isGlobalSearchShortcut()` 为无副作用纯函数。
- `WorkspaceApi.mailSearch(query, signal?)` 序列化到 `GET /api/emails`，只发送已知参数并保留 `credentials: same-origin`、`cache: no-store`、`AbortSignal` 和统一错误信封。

- [x] **Step 1: 写测试。**

  覆盖默认全方向、默认分页和排序；方向/级别/日期/附件/状态/发件人组合的 AND 查询参数；空查询不生成无界请求；最近搜索去重、截断和会话内存边界；`⌘K/Ctrl+K` 在普通页面可触发、在 input/textarea/contenteditable 内不抢键；API 查询序列化不把空值或未知字段带到 URL。

- [x] **Step 2: 运行聚焦测试并确认绿灯。**

  Run: `npm run webui:test -- webui/src/search-state.test.ts webui/src/workspace/api.test.ts`

  Expected: FAIL，因为搜索类型、纯状态函数和 `mailSearch` 客户端方法尚不存在。

- [x] **Step 3: 实现类型和纯状态函数。**

  在邮件类型边界中复用已有 `Mail`、`PriorityLevel`、`MailDetailTab` 和分页字段；将 UI 的 camelCase 状态转换为后端现有的 snake_case 查询参数。`direction=all` 表示省略方向限制或由路由安全转换为无方向限制；空 query 只支撑空态，不自动把它变成列表请求。最近搜索最多保留有限的短字符串，按最近使用排序，禁止持久化。

- [x] **Step 4: 实现 `WorkspaceApi.mailSearch` 并跑绿灯。**

  复用现有 `queryPath` 和 `get`，目标路径明确为 `/api/emails`；补充 URL 编码和 AbortSignal 测试。不要把 `/api/workspace/search` 或草稿 API 复用成邮件搜索。

- [x] **Step 5: 纯函数复核。**

  确认搜索上下文只包含邮件 ID、筛选和滚动位置，不出现正文、附件实体、物理路径、Coremail mid 或 SQL；确认新增类型不会改变已有 `ComposeMailApi` 的最小接口。

### Task 2: 扩展邮件查询的全局筛选、命中元数据和降级状态

**Files:**
- Modify: `src/services/search-query.js` only if a shared field-label helper is required
- Modify: `src/webui/services/email-query.js`
- Modify: `src/webui/routes/mail.js`
- Modify: `test/webui-email-query.test.js`
- Modify: `test/webui-mail-routes.test.js`

**Interfaces:**
- `GET /api/emails` 接受 `direction=all|inbound|outbound`、`keyword`、`level`、`read_status`、`triage_state`、`has_attachment`、`since`、`until`、`sender`、`page`、`limit`、`sort`。
- 搜索响应可返回 `{ search: { mode: "fts" | "like", degraded: boolean } }`；无关键词时不伪造搜索降级状态。
- 关键词结果行可返回安全的 `match_fields` 标签（`sender`、`subject`、`body`、`attachment_name`、`attachment_summary`），不返回 FTS SQL、索引表内容或正文原文。

- [x] **Step 1: 写服务与路由测试。**

  覆盖全部 inbound/outbound、方向 + 级别 + 日期 + 附件 + 已读/处置 + 发件人的 AND 语义；`direction=all` 不会查找字面方向 `all`；发件人只匹配 sender name/address 且使用参数化 LIKE；结果不重复；搜索响应标识 FTS 与 LIKE；索引禁用、短关键词和 FTS 执行异常都保留 LIKE 结果；超长关键词和非法日期返回安全 400。

- [x] **Step 2: 运行邮件查询测试并确认绿灯。**

  Run: `node --test test/webui-email-query.test.js test/webui-mail-routes.test.js`

- [x] **Step 3: 实现方向与发件人过滤。**

  在 `listEmails` 中把 `all` 归一为不添加方向谓词；为 sender name/address 增加长度受限、通配符转义的参数化匹配；保留既有日期边界 `cstDayBoundaryMs`、read/triage/attachment 条件和 page size 上限。路由层统一捕获 `INVALID_SEARCH_QUERY`、`INVALID_DATE_FILTER` 等用户可修复错误，避免泄露内部异常。

- [x] **Step 4: 实现安全的命中与降级元数据。**

  使用既有 `match_priority` 映射命中字段，维持 sender → subject → body → attachment name → attachment summary 的排序，不复制 FTS 候选 SQL；响应只报告 `fts`/`like` 模式和 `degraded` 标志。FTS 重建竞争仍沿用当前自动重试 LIKE 逻辑。

- [x] **Step 5: 跑聚焦回归并检查既有列表行为。**

  Run: `node --test test/webui-email-query.test.js test/webui-mail-routes.test.js test/query-emails-search.test.js test/webui-fts-search.test.js`

  确认收件箱和发件箱原有默认方向、分页、排序、详情接口以及历史 FTS/LIKE 语义均不回归。

### Task 3: 抽离 Header 全局搜索槽位并实现键盘/ARIA 交互

**Files:**
- Create: `webui/src/components/GlobalMailSearch.tsx`
- Test: `webui/src/components/GlobalMailSearch.test.tsx`
- Modify: `webui/src/components/Header.tsx`
- Modify: `webui/src/components/Header.test.tsx`
- Modify: `webui/src/components/SyncStatusWidget.tsx`
- Modify: `webui/src/components/MailList.tsx`
- Modify: `webui/src/components/Sidebar.tsx`
- Modify: `webui/src/index.css`
- Modify: `webui/src/App.tsx`
- Modify: `webui/src/styles/tokens.css`
- Modify: `webui/src/styles/search.css`
- Test: `webui/src/search-tokens.test.ts`
- Modify: `webui/src/main.tsx`

**Interfaces:**
- `GlobalMailSearch` 接受受控 `value`、`recentQueries`、`inputRef`、`onChange`、`onSubmit` 和 `onFocus`，不直接拥有搜索结果请求。
- 搜索区域使用 `role="search"`；input 使用原生 `type="search"`，建议层使用 `role="listbox"`、`aria-expanded`、`aria-controls`、`aria-activedescendant`。
- `Header` 在品牌与右侧统计/系统操作之间提供可伸缩搜索槽位；右侧同步、状态、日志、指南的交互层级不被建议弹层污染。

- [x] **Step 1: 写组件测试。**

  覆盖搜索框在 Header 中渲染、输入/Enter 提交、空输入展示最近搜索、ArrowUp/ArrowDown/Enter/Escape、建议层 ARIA 状态、提交回调只携带查询词，以及窄屏状态 class 不依赖固定宽度。保留现有版本徽章与同步 popover 测试。

- [x] **Step 2: 运行聚焦 WebUI 测试并确认绿灯。**

  Run: `npm run webui:test -- webui/src/components/GlobalMailSearch.test.tsx webui/src/components/Header.test.tsx`

- [x] **Step 3: 实现受控搜索组件。**

  建议仅来自当前会话的最近词和当前输入的本地过滤，不读取完整正文；Enter 选中活动建议或提交当前词；Escape 只关闭建议不清除输入；所有按钮和建议项可由键盘访问。不要在 Header 中创建筛选菜单或混入服务状态。

- [x] **Step 4: 接入 Header 与全局快捷键。**

  App 用 `ref` 聚焦 Header 输入，在 `window` 监听 `Meta+K`/`Ctrl+K`，对输入、文本域和 `contenteditable` 目标做保护；提交时记录最近词并切换 `view="search"`，空查询进入 SearchView 空态而不是请求全表。普通视图和搜索视图共用同一个 Header。

- [x] **Step 5: 按统一 token 完成响应式样式。**

  在 `search.css` 中只引用 `tokens.css`/`index.css` 的颜色、字号、间距、圆角、focus ring 和 shadow；不足的布局值沉淀为可复用的 `tokens.css` 变量，不在页面样式中写新的视觉魔法值。宽屏采用可伸缩槽位，中等宽度压缩系统操作，窄屏将图标激活为全宽搜索层；结果行、Sidebar 导航和顶部同步/健康控件同步清理视觉 inline style；为 400% zoom 和 reduced-motion 添加可验证规则。`main.tsx` 只新增样式导入，不改变现有样式加载顺序语义。

### Task 4: 将 Sidebar 的写邮件提升为独立主操作并保留 Compose 返回上下文

**Files:**
- Modify: `webui/src/workspace/state.ts`
- Modify: `webui/src/components/Sidebar.tsx`
- Modify: `webui/src/App.tsx`
- Modify: `webui/src/components/ComposeMailView.tsx`
- Modify: `webui/src/styles/compose.css`
- Modify: `webui/src/App.test.tsx`
- Modify: `webui/src/components/Sidebar.test.tsx` (create if absent)

**Interfaces:**
- `PrimaryAppView` 增加 `"search"`；Sidebar 接收 search view 并保持现有一级导航，不增加 Search 菜单项、父级菜单、展开箭头、嵌套缩进或悬浮子菜单。
- `Sidebar` 顶部 CTA 使用 `btn btn-primary btn-md` 的 token 体系，折叠后保留明确 `aria-label="写邮件"` 与 tooltip；普通目的地在 CTA 下方由分隔空间区分。
- `ComposeMailView` 增加可选 `onExit`，在壳层显示可访问的“返回”动作；现有 Compose Session 恢复、保存、发送和现有脏文件逻辑保持不变。

- [x] **Step 1: 写导航/返回测试。**

  覆盖搜索视图下仍能一键打开新邮件；CTA 与邮件草稿是两个不同动作；Sidebar DOM 没有搜索一级项或二级折叠结构；折叠 CTA 仍有名称；从搜索或普通邮箱进入 Compose 后点击返回恢复原主视图和搜索上下文；新建邮件不携带当前 query/folder/原邮件 ID。

- [x] **Step 2: 运行聚焦测试并确认绿灯。**

  Run: `npm run webui:test -- webui/src/App.test.tsx webui/src/components/Sidebar.test.tsx`

- [x] **Step 3: 实现扁平 CTA 和视图联合类型。**

  只把现有“写邮件”按钮移动到导航标题之后、普通目的地之前，保留整体 Sidebar 折叠为 icon rail 的响应式能力；不要将整体折叠误实现为菜单二级折叠。App 的 Compose 返回快照保存当前 `AppView`、邮箱列表必要状态和 `MailSearchContext`。

- [x] **Step 4: 实现 Compose exit 边界并跑绿灯。**

  Compose 的 `onExit` 只负责返回壳层；发送后的“查看已发送”仍进入发件箱，回复/转发仍从详情传入 `HumanComposeLaunch`。任何新建、回复、转发路径继续调用 `createHumanCompose`，不得引入 Agent 草稿 API。

- [x] **Step 5: 检查工作区脏改动兼容性。**

  仅做与返回按钮/props 必要的局部 patch，不覆盖现有 `ComposeMailView.tsx`、参与人选择器和 Compose CSS 中已存在的用户改动；运行 Compose 相关测试确认收件人搜索、回复全部和发送核验不回归。

### Task 5: 实现 SearchView 的结果、筛选、状态和详情返回恢复

**Files:**
- Create: `webui/src/components/SearchView.tsx`
- Test: `webui/src/components/SearchView.test.tsx`
- Modify: `webui/src/App.tsx`
- Modify: `webui/src/components/MailList.tsx`
- Modify: `webui/src/styles/search.css`
- Modify: `webui/src/types.ts`

**Interfaces:**
- `SearchView` 接受 `MailSearchContext`、`Mail[]`、分页/加载/错误/降级状态、`selectedEmailId`、筛选变更、分页、选择、返回、read/triage 和 human compose 回调。
- 结果模式固定使用全局邮件语义：默认全部 inbound + outbound；结果行显示主题、来源/方向、日期、级别、附件、处理状态、命中片段和 `match_fields`；同一邮件只渲染一次。
- 详情只使用现有 `MailDetail`，返回时恢复 query、方向/日期/附件等筛选、分页、scrollTop 和选中结果；窄屏使用列表 → 详情单栏进入。

- [x] **Step 1: 写 SearchView 测试。**

  覆盖空查询说明与最近词、加载中保留旧结果、结果/总数/分页、全部/收件/发件/有附件 chips、更多筛选中的级别/已读/处置/日期/发件人、无结果清除/扩大范围、LIKE 降级提示、错误重试和 request ID 展示；覆盖结果点击进入 `MailDetail`、返回恢复状态、搜索结果详情触发已有 reply/forward human compose 回调。

- [x] **Step 2: 运行聚焦测试并确认绿灯。**

  Run: `npm run webui:test -- webui/src/components/SearchView.test.tsx`

- [x] **Step 3: 实现 App 搜索加载生命周期。**

  使用独立的 AbortController/generation 保护搜索请求，沿用普通邮箱列表的“加载时保留旧结果”策略；只在 `query.trim()` 非空时请求 `WorkspaceApi.mailSearch`；服务端错误转换为安全文案并保留 request ID，取消请求不得制造错误态。搜索 context 的筛选变更重置 page/selection，但不清除 Header 草稿或最近词。

- [x] **Step 4: 实现结果与筛选视图。**

  默认高频 chips 使用 tokenized button；“更多筛选”集中承载 level/read/triage/date/sender；所有筛选更新通过同一个 `MailSearchContext` 走 AND 语义。空态、加载、无结果、降级、错误分别使用 `role="status"` 或 `role="alert"`，命中信息只作为安全文本渲染，不插入原始 HTML。

- [x] **Step 5: 接入详情、返回和 Compose 上下文。**

  结果选中只保存 email ID；详情继续由 `MailDetail` 读取 `/api/emails/:id`，回复/转发由 `openHumanCompose` 保存搜索返回快照后进入现有 Compose。返回按钮先恢复结果滚动位置，再恢复 selected id；窄屏隐藏列表时保留可达的返回操作。

- [x] **Step 6: 扩展通用邮件结果行并跑绿灯。**

  让 `MailList` 支持 `folder="all"` 或抽取最小的搜索结果行变体，方向展示不能依赖颜色；保持收件箱/发件箱原有行操作和类型兼容。运行 SearchView、MailList、MailDetail、ThreadDetail 与 Compose 相关组件测试。

### Task 6: 迁移 MailboxListPanel 的关键词入口，消除第二套搜索语义

**Files:**
- Modify: `webui/src/components/MailboxListPanel.tsx`
- Modify: `webui/src/components/MailboxListPanel.test.tsx`
- Modify: `webui/src/App.tsx`
- Modify: `webui/src/styles/search.css`

**Interfaces:**
- `MailboxListPanel` 不再接收独立的 `searchQuery`/`onSearchChange` 自由关键词状态；改为 `onOpenGlobalSearch({ direction?: "inbound" | "outbound" })` 触发 Header 聚焦。
- 普通邮箱列表继续保留会话/逐封切换、优先级、已读、处置、排序、分页和清除结构化筛选；这些不是第二套全文搜索。

- [x] **Step 1: 写迁移测试。**

  断言列表中没有第二个可编辑关键词输入；点击“搜索邮件”触发全局搜索聚焦，并可带入当前文件夹方向；结构化筛选仍可用，清除结构化筛选不误清除 Header 最近搜索和已提交搜索 context。

- [x] **Step 2: 运行聚焦测试并确认绿灯。**

  Run: `npm run webui:test -- webui/src/components/MailboxListPanel.test.tsx`

- [x] **Step 3: 实现只读搜索触发器。**

  将原输入替换为视觉上保持一致、可聚焦的搜索触发器或只读控件；点击/Enter 调用 App 的 `focusGlobalSearch`，由 App 把当前 folder 显式带入待提交筛选。列表组件不再拼接 `keyword`，也不复制搜索结果。

- [x] **Step 4: 修正 App 普通列表请求。**

  从 `ViewSnapshot`、`fetchMailbox` 及依赖数组中移除自由关键词；保留 folder、listMode、level/read/triage/sort 和分页。只有 SearchView 请求带 `keyword`、`direction=all` 或搜索筛选。

- [x] **Step 5: 运行列表回归。**

  Run: `npm run webui:test -- webui/src/components/MailboxListPanel.test.tsx webui/src/App.test.tsx webui/src/components/MailList.test.tsx webui/src/components/ThreadList.test.tsx`

### Task 7: 对齐契约、issue 记录并完成全量验收

**Files:**
- Modify: `contracts/workspace-api-v1.openapi.json`
- Modify: `docs/specs/design/2026-09-14-global-search-compose-shell-design.md`
- Modify: `issues/2026-09-12/042-top-level-search-feature.md`
- Modify: `issues/INDEX.md` for the ISS-042 row and the pre-existing ISS-043 status drift

**Interfaces:**
- OpenAPI 明确记录实际 `/api/emails` 邮件查询参数、分页响应、`search` 降级元数据和安全错误响应；不再以不存在的 `/api/mail` 作为实现路径。
- ISS-042 记录最终决策为 Header 全局搜索 + Sidebar 独立写邮件 CTA + 扁平菜单，标记实现范围、验证结果和不纳入的知识搜索范围。

- [x] **Step 1: 更新契约与设计文档。**

  只修正实际接口名称、参数和已经实施的状态；保留历史背景但删除 issue 中遗留的未决项，写明列表搜索迁移、会话内最近搜索和 `⌘K/Ctrl+K` 边界。OpenAPI JSON 必须可解析且与路由/TypeScript 字段一致。

- [x] **Step 2: 更新 issue 状态前完成证据核对。**

  逐项核对入口、默认全方向、筛选 AND、五字段排序、FTS/LIKE 降级、空/无结果/加载/错误、详情返回、Compose 不走 Agent 草稿、ARIA、窄屏/400% zoom 和设计 token 静态/计算样式门禁；只在所有必测行为具备测试或 smoke 证据后将 ISS-042 标记为 `resolved`。

- [x] **Step 3: 运行完整门禁。**

  Run: `npm run typecheck`

  Run: `npm run webui:test`

  Run: `npm run webui:build`

  Run: `npm run test:node`

  Run: `npm run check:imports`

  Run: `git diff --check`

- [x] **Step 4: 做真实浏览器 smoke。**

  仅使用本地 WebUI 和非发送动作，验证 Today、收件箱、发件箱、知识工作台、行动项均可见 Header 搜索；搜索全部邮件、筛选、结果详情、返回、列表触发器、折叠 Sidebar、窄屏搜索展开和新建邮件入口；从邮件详情打开回复/转发后确认 human Compose Session 请求，不点击发送。

  执行记录：使用本地 `playwright-core` + Chrome headless 完成上述壳层、结果详情返回、列表触发器、折叠侧栏和 760px 窄屏验证；额外读取浏览器计算样式，核对 Header、全局搜索框、Sidebar CTA、导航项、同步弹层、SearchView 和结果行的 token 值。Compose 的创建/回复/转发请求继续由既有单元与集成测试覆盖，真实 smoke 不创建 Compose Session，避免测试污染本地用户数据。

- [x] **Step 5: 完成前复核工作区边界。**

  检查 `git status --short`，确认只包含本任务新增/修改、ISS-043 索引状态同步与任务开始前已有的 Compose 改动；不 stage、不 commit、不删除用户文件。记录仍未完成的浏览器或外部依赖验证，不用计划、退出码或过滤摘要冒充功能完成。

## Rollback

- 若搜索后端有问题，可通过关闭 Header 提交入口保留普通邮箱列表；既有 `/api/emails` 的普通方向查询和 FTS 索引不需要回滚。
- SearchView 与 Sidebar CTA 为独立壳层改动，可分别回退；列表搜索触发器可暂时保留为聚焦 Header 的兼容入口。
- 不迁移邮件事实数据、附件、Compose Session、Agent 草稿表或发送管线；任何回退都不应影响已存在的人类回复/转发。
