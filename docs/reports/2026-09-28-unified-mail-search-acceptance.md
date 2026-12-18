# 统一邮件搜索优化验收报告

日期：2026-09-28  
范围：`feature/unified-mail-search` 分支的 A→B→C→D 交付  
方案：`docs/specs/design/2026-09-28-unified-mail-search-optimization-proposal.md`

## 总结

方案列出的 18 项验收均已实现并有自动化或实屏证据。A 批提交 `06c1bd0`，B 批 `da307b1`，C 批 `22f1642`，D 批为本报告所在提交。搜索继续使用现有 SQLite FTS5/LIKE 与 `/api/emails`，没有引入新搜索服务，也没有改变邮件或附件事实数据。

## 18 项验收

| # | 验收项 | 结果 | 证据 |
| ---: | --- | --- | --- |
| 1 | 非搜索页面顶部发起不继承邮箱条件 | 通过 | `App.test.tsx` 顶部全局搜索用例；请求 `direction=all` 且无邮箱浏览筛选。 |
| 2 | 收/发入口提交前显示范围，取消后无残留 | 通过 | `App.test.tsx` 范围草稿用例；`focusGlobalSearch` 只更新可见草稿，离开入口不污染已提交查询。 |
| 3 | 每邮箱一个主搜索入口，可显式沿用筛选 | 通过 | `MailboxListPanel.test.tsx`、`Header.test.tsx`；一个主按钮，次级选项显式复制条件。 |
| 4 | 唯一范围控件保留其他条件并按草稿状态决定立即提交或等待 | 通过 | `search-state.test.ts`、`App.test.tsx`；范围变更不清除附件、日期、联系人，脏文字不会被静默提交。 |
| 5 | 纯筛选可查询；仅范围或仅“包含垃圾邮件”不触发 | 通过 | `search-state.test.ts`；联系人/日期/附件有效，方向和 `includeSpam` 单独无效，空状态不发请求。 |
| 6 | 收件人覆盖完整 To，抄送单列 | 通过 | `webui-fts-search.test.js` 多 To 与 Cc 测试；服务、OpenAPI、类型、筛选面板一致。 |
| 7 | 列表已读/处置确实请求、失败回滚、重复点击不重复 | 通过 | `App.test.tsx` 搜索列表持久化、并发去重和失败回滚用例。 |
| 8 | 页外详情与回复取消后恢复原查询和详情 | 通过 | `SearchView.test.tsx` 页外 ID 用例；`App.test.tsx` 搜索→详情→回复→取消恢复用例。 |
| 9 | FTS/LIKE 对标点、短词、附件边界和多词模式返回一致 ID 集合 | 通过 | `webui-fts-search.test.js`；多词、附件 `CHAR(31)` 边界、标点与短词用例。 |
| 10 | 旧响应不覆盖新查询；保留旧结果时不误报 | 通过 | `App.test.tsx` stale response 用例；`SearchView.test.tsx` 旧结果等待态用例。 |
| 11 | IME、方向键、Enter、Esc、Tab 和焦点恢复 | 通过 | `GlobalMailSearch.test.tsx` IME/键盘用例；`SearchView.test.tsx` 面板焦点用例；实屏 220px 滚动与行焦点恢复。 |
| 12 | 稳定双栏、320px、200%、长文本、状态与可访问性 | 通过 | `docs/reports/evidence/2026-09-28-search-ui/report.json` 与截图；7 视口横向溢出均为 0，控制台错误为 0。 |
| 13 | 未提交关键词与已提交条件分离 | 通过 | `App.test.tsx` 草稿/筛选分离用例；删除附件标签只更新已提交“预算”，草稿仍为“合同”。 |
| 14 | 桌面和窄屏筛选面板只在应用时请求，Cancel/Esc 不提交 | 通过 | `SearchView.test.tsx` 面板用例；实屏桌面锚定面板和 390px 底部对话框。 |
| 15 | 收件人只通过明确筛选承诺，多字段为 AND | 通过 | 输入提示不承诺 To/Cc；发件范围显示收件人筛选说明；`recipient+cc` 独立 AND 测试。 |
| 16 | 顶部无第二套范围控件，空条件不保留标签，开合不横向跳动 | 通过 | `GlobalMailSearch.test.tsx` 唯一范围控件；`SearchView.test.tsx` 起始态；实屏宽屏详情开合无横向位移。 |
| 17 | 各返回层级恢复自己的邮件、页码、滚动和焦点 | 通过 | `App.test.tsx` Compose/详情返回；`SearchView.test.tsx` 详情栈与滚动；实屏选中行、220px 滚动恢复。 |
| 18 | 最近搜索只记录成功查询，按整套条件去重并保留 6 条 | 通过 | `App.test.tsx` 成功后才记录；`search-state.test.ts` 模式参与去重、上限 6；起始态提供“清除历史”。 |

## 实屏结果

Playwright 使用隔离的 `/tmp/zymail-search-qa` 数据目录和 72 封合成邮件，不读取用户真实邮箱。200% 缩放用 1280→640 CSS px 的等效视口模拟。

| 视口 | 布局 | 横向溢出 | 界面完成更新 |
| --- | --- | ---: | ---: |
| 1440 | 双栏 | 0 | 15.657ms |
| 1280 | 双栏 | 0 | 14.099ms |
| 1024 | 双栏 | 0 | 13.592ms |
| 768 | 列表→详情 | 0 | 15.275ms |
| 390 | 列表→详情 | 0 | 9.705ms |
| 320 | 列表→详情 | 0 | 14.563ms |
| 640（200% 等效） | 列表→详情 | 0 | 11.164ms |

桌面筛选面板为 `role=group` 的锚定面板，位于视口内；窄屏为 `role=dialog`、`aria-modal=true`、有遮罩、贴底且“取消/应用”始终可见。Esc 关闭后焦点回到筛选按钮。详情返回后选中行和 220px 滚动位置均恢复；1440px 下详情开合的列表列宽位移为 0。

## 可访问性核对

- 结果行使用原生按钮；状态修改按钮不嵌套在主按钮内。
- 图标/标签删除区域至少 24×24 CSS px；主要搜索控件为 30px，窄屏筛选输入和操作为 44px。
- 正文次要色 `--text-secondary` 为 slate-700，浅色背景对比度约 10.3:1；muted 为 slate-600，约 7.6:1；焦点色 blue-600 约 5.2:1。
- 查询完成数量使用单一 `aria-live=polite`；加载和保留旧结果使用 `role=status`，错误使用 `role=alert`；不在每次键入时播报。
- 减少动态效果偏好下取消非必要动画和过渡。

## 性能

详见 `docs/reports/2026-09-28-unified-mail-search-performance.md`。5 万封合成邮件下：连续匹配 p95 8.785ms，全部词 p95 8.006ms，发件收件人结构化筛选 p95 70.664ms。单字 LIKE p95 362.730ms，按方案作为独立短词预算记录。

与基线提交 `0ad3835` 的对比：相同查询 p95 上升 1%–23%。本分支不是性能优化，换来的是 FTS/LIKE 匹配集合一致、真实命中片段和收件人/抄送结构化筛选。

## 未宣称事项

- 未在真实邮箱、生产数据量、并发或常驻 SSD 缓存下测性能。
- 未实现按会话聚合搜索结果；本期搜索固定按邮件返回。
- 未把收件人加入普通关键词索引；收件人只通过明确结构化筛选提供。
- 未引入内容级遥测；性能证据来自可重复的合成基准。

## 方案 §5.3 交互契约补充核对

第 9 节的 18 项验收不覆盖 §5.3 的全部常驻操作与范围说明要求，下表逐条补齐并同样通过。

| 契约条款 | 结果 | 证据 |
| --- | --- | --- |
| 「重置搜索」收入更多操作菜单，同时清除草稿、已提交条件与关键词，范围恢复全部并进入起始态 | 通过 | `App.test.tsx` 更多菜单重置用例；实屏 `moreMenu` 为 `role=menu`，仅含「重置搜索」，Esc 关闭；重置后不再发请求。 |
| 「清除条件」按钮说明写明保留关键词和邮件范围 | 通过 | `SearchView.test.tsx` title/`aria-describedby` 断言；实屏 `clearFiltersHint`。 |
| 无结果时提供「移除某个条件」「改搜全部邮件」，扩大范围由用户触发 | 通过 | `SearchView.test.tsx` 无结果用例；实屏 `emptyStateWidening`。 |
| 全部邮件默认不含垃圾邮件，应在范围说明中明确 | 通过 | 范围说明渲染为「全部邮件（不含垃圾邮件）」，勾选后为「含垃圾邮件」；`SearchView.test.tsx` 与实屏 `scopeDescription`。 |
| 「包含垃圾邮件」作为独立选项，从垃圾邮件视图发起时显式携带垃圾状态 | 通过 | `App.test.tsx` 垃圾邮件视图主入口用例，请求含 `triage_state=spam`；`includeSpam` 仍是独立结构化选项。 |
| 「取消编辑」仅在草稿与已提交条件不同时显示 | 通过 | `GlobalMailSearch.tsx` dirty 判定；`App.test.tsx` 草稿分离用例。 |
| 清空关键词仅修改草稿 | 通过 | 输入为 `type="search"`，原生清空只触发 `onChange` 改草稿，不发请求。 |
| 无关键词时强制最新排序，不显示无意义的相关度选项 | 通过 | `toMailSearchQuery` 无关键词时固定 `latest`；`SearchView` 相关度选项在无关键词时禁用。 |
| 清除/重置类操作不常驻：条件标签与「清除条件」仅在有结构化条件时出现，「重置搜索」留在菜单里 | 通过 | `SearchView.tsx` 的 `hasFilters` 门控；排序与「筛选(n)」按 §7.1 布局示意保留在标题行。 |

§8.4 要求的「查看完整会话」由详情的「会话线程」标签页提供，搜索结果与邮箱浏览共用同一详情组件。

未纳入本期实现：§7.2 提到的命中位置导航（「上一处 / 下一处」）。它属于推荐布局示意中的增强项，不在第 9 节 18 项验收范围内；本期结果列表已提供真实命中片段与附件命中入口，详情提供正文、附件和会话线程三个标签页。

## 设计 token 与 UX/UI 审计

2026-09-28 对已交付的搜索界面做了一次专项审计。自动 token 测试（`global-tokens`、`search-tokens`、`button-design-tokens`、`radius-tokens`、`compose-tokens`、`design-token-contrast`，共 60 项）全部通过，说明没有硬编码色值、圆角、阴影或间距字面量。但自动测试覆盖不到设计**意图**与实际渲染，以下六项是审计另外发现并修复的。

| 问题 | 性质 | 处理 |
| --- | --- | --- |
| 「更多」菜单用 `min-width: var(--control-2xs)`，把 14px 的控件高度 token 当宽度用 | token 语义错误 | 新增 `--layout-search-menu-min-width: 160px`，并加契约测试禁止用 `--control-*` / `--button-*` 当宽度 |
| 「重置搜索」菜单项只改背景色表示 `:focus-visible`，无可见焦点环 | 键盘可达性 | 改用 `--focus-ring`，与搜索区其他控件一致 |
| 已应用条件标签和附件命中入口同样只有颜色变化表示焦点 | 键盘可达性 | 补 `--focus-ring`；附件入口原先还写了 `outline: 0` |
| 声明了 `role="menu"` 却没有方向键导航 | ARIA 契约不完整 | 补 ArrowUp/ArrowDown/Home/End/Tab，触发器 ArrowUp 开菜单并落在最后一项，Esc 关闭并把焦点还给触发器 |
| 菜单项没有 `:active` 态，也没有粗指针 44px 触控目标 | 交互一致性 / 触控 | 对齐既有 `.today-dropdown-item` 的 hover+active 双态，补 `@media (pointer: coarse)` 目标尺寸 |
| 320px 下菜单 `right: 0` 向左展开到 x=-23，溢出视口 | 响应式缺陷 | 窄容器（`@container search (max-width: 820px)`）改为 `left: 0` 向右展开，宽度再按 `100cqw` 夹紧 |

其中「菜单键盘焦点未进入」与「320px 溢出」是 jsdom 单元测试无法暴露的：前者源于 `requestAnimationFrame` 早于 React 提交执行，后者只有真实布局才发生。两者都改为在浏览器中实测确认。

审计结论与证据：`docs/reports/evidence/2026-09-28-search-ui/ux-design-token-report.json`，截图 `ux-more-menu-focus-1440.png`、`ux-more-menu-320.png`、`ux-filter-chip-focus-1440.png`。实测焦点环为 `rgb(37, 99, 235) 0px 0px 0px 2px`（即 `--focus-ring` / `--focus-color`），菜单项悬停 `--color-slate-100`，1440 与 320 视口横向溢出均为 0，控制台错误为 0。
