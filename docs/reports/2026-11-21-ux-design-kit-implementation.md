# UX 设计规范落地：全局 Token 继承、状态派生与一致性收口

日期：2026-11-21。依据：`ZyMail-UX-Design.zip`（设计规范、18 态更新文案表与计数契约）及全局工程一致性标准。

## 1. 结论与范围

本轮把设计规范吸收为仓库内可执行资产，并按**继承与改良、全局设计风格一致**的路线落地：

- **单一全局设计层**：`webui/src/styles/tokens.css` 保留 `:root` 作为全站唯一设计变量真相源，不引入局部作用域平行色板或局部暗色覆写；公共按钮（`.btn-secondary`、`.btn-ghost`）、全站共享通知条（`.app-notice` 与 `.mail-journey-notice`）、详情空态（`.detail-empty-state`）、顶部一体化品牌 Banner（`.brand-banner-silver` 双区布局 + `--brand-banner-divider` + 全动效 `prefers-reduced-motion` 收口 + 多断点渐进折叠）与共享原语（`StatusBadge`、`CountText`）统一消费 `:root` 语义 token，保持全站统一的字阶、圆角、控件尺寸（含全局 `btn-sm` 30px / `btn-md` 36px 比例与统一 `2px` 焦点环偏移）与视觉密度，同时保持邮件正文的独立展示边界。
- **状态语义统一与顶栏/弹窗一体化**：`webui/src/update/update-presentation.ts` 将更新状态归并为 18 个用户可见态，并通过 `updateBadgeKind()`（8 类徽标含 `checking`）、`updateBadgeStatusLabel()` 与 `updateBadgeProgressPercent()` 为顶栏与 `SoftwareUpdateModal` 提供单一事实来源；Header 徽标与弹窗共享 `KNOWN_UPDATE_HANDOFF_CODES`，支持顶栏实况短签、原生 `<progress>` 进度轨、打开态/聚焦态外框与对应语义色联动；断连期（`reconnecting`）即时清空下载进度与百分比并同步为「重连中」；弹窗通过中性底色 Hero 语义顶边条、`.update-card__notice--warning` / `--danger`、诊断双列自适应网格、20px 圆形三步徽章及同源品牌标识实现一致层级；更新刷新页面经 `requestNavigation` 守卫，保护草稿箱内联未保存编辑。
- **计数契约**：`CountText` 强制 `范围 + 数量 + 单位`（单位覆盖工作、待办、邮件、知识、更新、草稿六类，未知值输出“数量未知”而非 `0`），已接入知识库检索结果与草稿箱头部计数，准确区分全部提案、已加载个人草稿与当前查询结果。
- **操作栏与首屏协同**：邮件详情与会话时间线共用 `MailComposeActions` 并保持统一按钮高度，仅在存在不可用原因、原信附件披露或会话最新邮件提示时渲染说明行；回复/转发模式下采用紧凑发送前检查布局，保证编辑区可视空间。

本次不改变后端 API、数据库、更新状态机、批准与投递协议。模块信息架构重构（今日三段式详情与三标签、知识详情结论/依据分栏、更新版本摘要与工作环境栏）属于后续批次范围。

## 2. 设计层结构与守卫

### 2.1 `:root` 单一真相源

- 全局色彩原语、语义表面/文字/边框/状态色、圆角（`--radius-*`）、字阶（`--font-*`）、间距（`--space-*`）、按钮高度（`--button-height-*`）、焦点环（`--focus-ring`）与工作区别名（`--mail-workspace-*`）全部集中声明于 `webui/src/styles/tokens.css` 的 `:root` 块内。
- 共享原语样式 `webui/src/styles/ui.css`（`.zy-badge` 与 `.zy-count`）全部引用 `:root` 变量，覆盖 `neutral` / `info` / `success` / `warning` / `danger` 五种状态色调，全站模块可直接复用。
- 全应用级通知横幅（`.app-notice` 与 `.mail-journey-notice` 共用规范）与详情空态（`.detail-empty-state`）定义在 `webui/src/index.css` 中，保持一致的内边距、字号、按钮高度与语义配色。
- 写邮件与草稿箱遵循全局 `.btn-sm`（30px）/ `.btn-md`（36px）控件契约，工具栏按钮与图标按钮水平对齐，筛选标签对齐 `--control-sm`（30px），触屏粗指针由 `@media (pointer: coarse)` 统一保底 44px。

### 2.2 自动化设计系统门禁

- `webui/src/design-token-contrast.test.ts`：仅解析 `styles/tokens.css` 中的 `:root` 块并验证 WCAG 2.2 AA 对比度（正文与链接 ≥ 4.5:1、控件边界与焦点环 ≥ 3:1、状态标签及半透明复合表面 ≥ 4.5:1），确保全局标准不被局部选择器遮蔽。
- `webui/src/global-tokens.test.ts`：
  - 验证 `styles/tokens.css` 为唯一 `:root` 定义块，全仓 CSS 不存在局部主题覆写或未使用的 `--zy-*` 变量；
  - 验证 `styles/ui.css` 消费的每个变量均声明于 `:root`；
  - 将 `MailDraftsPanel.tsx`、`SoftwareUpdateModal.tsx`、`TodayPanel.tsx`、`KnowledgeLibrary.tsx`、`SearchView.tsx` 一并纳入 `jsxAuditRelativeFiles`，统一执行 TSX 内联视觉字面量审计。

## 3. 软件更新状态派生

`deriveUpdatePresentation()` 按设计规范优先级归并：运行中（下载与校验 / 安装与重启 / 核验新版 / 重连）→ 迁移待执行 → 需协助 → 需重新检查 → 需用户完成一步 → 可续跑的失败 → 不可续跑的失败 → 待刷新 → 未配置 / 检查中 / 未检查 / 检查失败 / 可更新 / 已最新。

Header 触发器与 `SoftwareUpdateModal` 共同遵守以下口径：

- `App.tsx` 与 `SoftwareUpdateModal` 共享 `KNOWN_UPDATE_HANDOFF_CODES` 与 `isCheckingUpdate`，保证 10 类已知交接操作、检查中状态（`checking`）及版本/状态短签在顶栏与弹窗中保持同源一致；顶栏容器 `.brand-banner-silver` 同步透传 `data-update-state` 与 `data-update-open` 并严格匹配各态悬停边框色。
- `phase = recovery_required` 先于运行标志判定：作业停摆时立即归入 `needs_support`（`danger` 语义），弹窗不显示进行中进度条、发行摘要或检查按钮，并采用 `--danger` 提示条与 `--grid` 诊断卡片布局；未知交接码进入 `needs_support` 时同样隐藏检查按钮与发行摘要。
- 迁移待执行（`migration_pending`）优先级高于“待刷新”，两者互斥，顶栏呈现 `warning` 语义与「待迁移」短签，弹窗使用 `--warning` 提示条且 footer 仅保留唯一「复制迁移提示词」主动作。
- `failed_not_resumable` 状态引导用户「重新检查更新」，不提供「重试更新」或直接启动更新入口；`canStart` 仅在 `presentation.kind === "available"` 时启用。
- `UpdateProgress` 与顶栏进度轨共同消费 `presentation.stage` 与 `presentation.fileProgress`，仅在 `total_bytes > 0` 且未进入 `reconnecting` 时显示下载百分比与进度条；一旦检测到服务断连即刻切换为「重连中」并保持当前安装步骤高亮。
- 弹窗顶部以中性浅底 `.update-card__hero` 搭配语义顶边条，区分版本对照卡、状态徽标与下方单色提示条；两列版本（`--pair`）与单列版本自适应排布，多步安装指引统一采用 20px 圆形步骤徽章。
- 点击「刷新工作台」时通过 `requestNavigation` 校验当前写信台或草稿箱内联编辑状态，避免在存在未保存修改时直接整页刷新导致内容丢失。

## 4. 计数契约

`CountText` 规范化输出 `范围 + 数量 + 单位`：

- 知识库检索结果在存在下一页时显示 `已加载 N 条知识`，否则显示 `当前查询 N 条知识`。
- 草稿箱头部计数区统一使用 `CountText`：提案列表完整加载后显示 `全部 N 封草稿`，个人撰写（仅拉取最近 50 封）显示 `已加载 N 封草稿`，存在过滤词时显示 `当前查询 N 封草稿`；加载中与加载失败空态保持明确文字提示，不以 `0` 替代未知状态。

## 5. 验证结果与边界

以下检查均在最近一次编辑后实测通过（测试使用 jsdom、独立存储与模拟服务响应，未访问真实邮箱或触发真实软件升级）：

| 项 | 命令 | 结果 |
| --- | --- | --- |
| 类型检查 | `npm run typecheck` | 通过 |
| WebUI 单元与组件测试 | `npm run test:webui` | **66 文件 / 819 用例通过**（0 失败、0 跳过） |
| 生产构建 | `npm run webui:build` | 通过（输出 `webui/dist/`） |
| 文档构建 | `npm run docs:build` | 通过（输出 `docs/dist/`） |
| 补丁格式检查 | `git diff --check` | 通过 |

说明：上述自动化验证覆盖源码逻辑、静态设计系统契约（Token 唯一性、对比度与 TSX 内联审计）、jsdom 组件交互与文档静态构建；尚未在真实 Chromium 浏览器中执行 1440px / 768px / 390px 实屏渲染核验，亦未在本批微调后重跑完整后端 `npm run ci`，合入前可按发布流程补充执行。

## 6. 后续批次范围与非目标

后续按模块推进信息架构重构（均不依赖新增后端契约）：

- 今日：三段式详情（为什么在这里 / 下一步 / 来源上下文）、三标签信息架构、分组计数与全局统一主题切换机制（需先完成各模块硬编码原语色向语义 Token 的整体迁移后再全局启用深色模式）。
- 知识：详情结论与依据分栏、`复制并附出处`、修订与历史版本入口合并、来源失效态。
- 软件更新：版本摘要、更新影响说明、当前工作环境栏与“更新时会发生什么”。

需要新增接口或数据模型、当前不做：今日服务端全量检索、持久化活动详情、知识复核队列、定时更新提醒与历史、受控认证交接、结构化更新说明。
