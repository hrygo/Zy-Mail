# Global WebUI Design Token Standards Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 依照已批准的设计规范，把 Zy-Mail 应用自有 WebUI 的全局视觉变量收敛到统一 token，并统一按钮、圆角、颜色、对比度与焦点标准。

**Architecture:** `webui/src/styles/tokens.css` 成为全局视觉 token 的唯一权威来源；组件 CSS 使用原始色板映射出的语义角色 token。通过 Vitest 契约/对比度测试约束 CSS 与可识别的 JSX `style` 对象，同时把邮件正文、编辑器 HTML 和第三方内容排除在应用 token 改写之外。

**Tech Stack:** CSS Custom Properties、React/TSX、TypeScript Compiler API、Vitest、Vite、WCAG 2.2。

**Spec:** `docs/specs/design/2026-09-24-global-webui-design-token-standards-design.md`

## Global Constraints

- 只审计和调整应用自有 WebUI；不改变业务行为、邮件内容或信息架构。
- `webui/src/styles/tokens.css` 是唯一全局 token 定义源；不新增依赖。
- 按钮尺寸采用 xs/sm/md/lg = 24/30/36/44px，桌面 icon 为 30×30px，coarse pointer 目标至少 44×44px。
- 圆角沿用 4/6/8/12/16/9999px，并保持 xs→sm、sm/md/icon→md、lg→lg 的按钮映射。
- 初始浅色角色映射按 spec：`--text-primary` slate-900 `#0f172a`；`--text-secondary` slate-700 `#334155`；`--text-muted` slate-600 `#475569`；链接/焦点 blue-600 `#2563eb`；主要按钮白字配 blue-600/700/800；危险按钮白字配 rose-700/800；info/success/warning/danger 分别使用 blue-700/blue-50、emerald-700/emerald-50、amber-700/amber-50、rose-700/rose-50；必要控件边界初始 slate-500 `#64748b`。最终配对比率必须由测试验证。
- 焦点指示至少采用清晰的 2 CSS px 轮廓/可见间距，并达到相邻表面 3:1；不允许被容器裁剪或遮挡。
- WCAG 2.2 AA 文本对比度：普通文字至少 4.5:1、大文字至少 3:1；必要非文本信息至少 3:1；24×24 CSS px 为目标尺寸 AA 基线；44×44px 仅作为 coarse pointer 产品增强规则。
- 邮件正文、引用/签名、用户输入 HTML、附件中的第三方内容，以及 `webui/src/email-html.ts` 的邮件 HTML 清洗/生成逻辑不得被 token 注入或重写。
- 只改不合规或重复的应用视觉值；渐变、阴影、透明度和特殊半径必须有消费者、语义和验证依据。
- 不重置、覆盖或清理既有提交与用户改动；实现限定在独立变更分支，不推送远端。

## Review Focus

1. 邮件正文/撰写内容与应用外壳同处组件文件时，token 扫描只检查应用样式，不把变量写入被保存或发送的 HTML。由 `email-html.test.ts`、`components/RichEmailBody.test.tsx`、`components/MailDraftsPanel.test.tsx` 和 `components/MailDetail.test.tsx` 锁定。
2. TSX 中的 `var(...)`、色值或半径可能位于邮件模板字符串而非样式属性。扫描器只解析 JSX `style` 属性的对象表达式及应用 CSS，不扫描任意字符串；在 `global-tokens.test.ts` 覆盖。
3. alpha、叠层和渐变可能使 token 原色合格但实际配对不合格。`design-token-contrast.test.ts` 验证定义的状态配对；遗留渐变需检查最不利色点。
4. 按钮及图标按钮在粗指针下须达到 44×44px，且不得遮挡相邻目标。`button-design-tokens.test.ts` 做 CSS 契约检查，视觉验证再以 coarse-pointer 模式核实。
5. 键盘焦点可能被 overflow、sticky header 或弹层裁剪/遮挡。以键盘遍历确认 focus-visible，并运行 onboarding、Today、Workbench、搜索与弹层相关组件测试。

---

## File Structure

### Token 与共享按钮

- Modify: `webui/src/styles/tokens.css` — 全局原始色板、尺寸/半径、表面/文字/边框/操作/状态/焦点语义 token。
- Modify: `webui/src/index.css` — 移除重复全局 token 定义；更新共享按钮、焦点规则和仍未 token 化的应用级选择器。
- Modify: `webui/src/global-tokens.test.ts` — 验证单一 token 来源、声明/引用有效性和应用样式范围。
- Modify: `webui/src/radius-tokens.test.ts` — 从 token 文件读取半径，并验证映射。
- Create: `webui/src/button-design-tokens.test.ts` — 验证按钮尺寸、粗指针命中区、角色状态和焦点规则。
- Create: `webui/src/design-token-contrast.test.ts` — 以 WCAG 相对亮度公式核验语义前景/背景配对。

### 现有应用样式表

- Modify: `webui/src/styles/compose.css`, `webui/src/styles/search.css` — 邮件撰写/搜索界面消费者。
- Modify: `webui/src/styles/onboarding.css`, `webui/src/styles/protected-recipients.css` — 引导与受保护收件人界面消费者。
- Modify: `webui/src/styles/today.css`, `webui/src/styles/workbench.css` — Today 与知识工作台消费者。

### TSX 中的应用 UI 样式候选

仅当审计确认命中属于应用 UI 的 style 属性/对象时修改；不因文件被扫描命中就重写其中的内容模板：

- `webui/src/App.tsx`
- `webui/src/components/ActionItemsPanel.tsx`
- `webui/src/components/AgentPromptAction.tsx`
- `webui/src/components/Badge.tsx`
- `webui/src/components/ComposeMailView.tsx`
- `webui/src/components/ConfirmModal.tsx`
- `webui/src/components/ContactHeader.tsx`
- `webui/src/components/Header.tsx`
- `webui/src/components/ImageLightbox.tsx`
- `webui/src/components/MailboxListPanel.tsx`
- `webui/src/components/MailDetail.tsx`
- `webui/src/components/RecipientPicker.tsx`
- `webui/src/components/StatusModal.tsx`
- `webui/src/components/SyncToast.tsx`
- `webui/src/components/ThreadTimeline.tsx`
- `webui/src/components/TodayReplyComposer.tsx`

### 回归测试候选

- Modify as needed: `webui/src/compose-tokens.test.ts`, `webui/src/search-tokens.test.ts`。
- Run/modify only when needed for changed selectors: `webui/src/components/OnboardingModal.test.tsx`, `webui/src/components/ProtectedRecipientsPanel.test.tsx`, `webui/src/components/TodayPanel.test.tsx`, `webui/src/today-presentation.test.ts`, `webui/src/components/Sidebar.test.tsx`, `webui/src/components/JobsPanel.test.tsx`, `webui/src/workspace/KnowledgeWorkbench.test.tsx`。
- Email boundary regressions: `webui/src/email-html.test.ts`, `webui/src/components/RichEmailBody.test.tsx`, `webui/src/components/MailDraftsPanel.test.tsx`, `webui/src/components/MailDetail.test.tsx`, `webui/src/components/ComposeMailView.test.tsx`。

## Tasks

### Task 1: 统一全局 token 来源并建立按钮/颜色契约

**Files:** Modify `webui/src/styles/tokens.css`, `webui/src/index.css`, `webui/src/global-tokens.test.ts`, `webui/src/radius-tokens.test.ts`; create `webui/src/button-design-tokens.test.ts`, `webui/src/design-token-contrast.test.ts`。

- [x] 在测试中先断言全局 token 唯一定义于 `tokens.css`、既定半径映射、规范按钮尺寸和语义前景/背景配对。
- [x] 在 contrast 测试中实现相对亮度与对比度计算，覆盖普通文字、必要非文本信息、primary/danger 按钮各状态和 info/success/warning/danger 状态角色。
- [x] 运行目标测试，确认旧实现因定义位置、按钮尺寸/焦点或配色契约而按预期失败。
- [x] 把 `index.css` 中全局 `:root` token 迁至 `tokens.css`，包括现有字色阶、圆角和全局基础尺度；保留组件局部自定义属性及样式规则。
- [x] 在 `tokens.css` 建立规范定义的 surface/text/border/action/status/focus 语义值；复用现有色板，不新增无消费者色值。
- [x] 更新共享按钮状态色与焦点表现；按 24/30/36/44px 更新 xs/sm/md/lg，icon 为 30×30px；coarse pointer 下适用按钮的命中区至少 44×44px。
- [x] 更新禁用状态，不再用全按钮单一 `opacity` 淡化；验证 focus-visible 使用共享、可见且有足够对比度的指示。
- [ ] 重新运行目标测试直至通过；为这一通过的基础切片作本地原子提交，不推送。

验证：

```bash
npm run webui:test -- webui/src/global-tokens.test.ts webui/src/radius-tokens.test.ts webui/src/button-design-tokens.test.ts webui/src/design-token-contrast.test.ts
```

### Task 2: 迁移 Compose 与 Search 样式消费者

**Files:** Modify `webui/src/styles/compose.css`, `webui/src/styles/search.css`, `webui/src/compose-tokens.test.ts`, `webui/src/search-tokens.test.ts`。

- [x] 先补足/调整两份 token 测试，覆盖剩余的应用 UI 色值、半径、阴影、focus 与尺寸字面量；确认新增断言在旧样式上失败。
- [x] 按语义角色迁移颜色、边框、半径、焦点、阴影和过渡声明；不改写邮件正文内容预览或编辑器中的 HTML。
- [x] 分别运行 Compose 与 Search token 测试及对应组件测试；确认所有 token 引用已声明。
- [ ] 通过后作本地原子提交，不推送。

验证：

```bash
npm run webui:test -- webui/src/compose-tokens.test.ts webui/src/search-tokens.test.ts webui/src/components/ComposeMailView.test.tsx webui/src/components/SearchView.test.tsx
```

### Task 3: 迁移 Onboarding 与 Protected Recipients 样式消费者

**Files:** Modify `webui/src/styles/onboarding.css`, `webui/src/styles/protected-recipients.css`, `webui/src/global-tokens.test.ts`。

- [x] 在全局 token 测试中为这两份样式表增加 app-owned 色值、半径、阴影和焦点扫描；运行并确认旧实现失败。
- [x] 盘点 modal、表单、危险/警告状态与按钮的实际前景/背景/边框配对。
- [x] 迁移应用 UI 的本地颜色、焦点、半径和阴影至语义 token；仅在确属装饰时保留低对比度线条，必要控件边界须达到 3:1。
- [x] 运行 Onboarding 与 Protected Recipients 组件测试以及对应 token 扫描，确认流程与文案未变。
- [ ] 通过后作本地原子提交，不推送。

验证：

```bash
npm run webui:test -- webui/src/components/OnboardingModal.test.tsx webui/src/components/ProtectedRecipientsPanel.test.tsx
```

### Task 4: 迁移 Today 与 Workbench 样式消费者

**Files:** Modify `webui/src/styles/today.css`, `webui/src/styles/workbench.css`, `webui/src/global-tokens.test.ts`。

- [x] 为两份样式表增加应用 UI 色值、半径、阴影与焦点的针对性扫描；运行并确认旧实现失败。
- [x] 盘点 Today/Workbench 的语义状态、按钮、badge、边框、浮层和焦点实际配对，区分纯布局尺寸与视觉尺度。
- [x] 按扫描命中和消费者分批迁移至共享 token；对渐变/透明度按最不利背景与色点复核。
- [x] 运行 Today、Workbench、Sidebar、Jobs 相关组件测试及对应 token 扫描。
- [ ] 通过后作本地原子提交，不推送。

验证：

```bash
npm run webui:test -- webui/src/components/TodayPanel.test.tsx webui/src/today-presentation.test.ts webui/src/components/Sidebar.test.tsx webui/src/components/JobsPanel.test.tsx webui/src/workspace/KnowledgeWorkbench.test.tsx
```

### Task 5: 完成 `index.css` 剩余选择器迁移并启用全 CSS 审计

**Files:** Modify `webui/src/index.css`, `webui/src/global-tokens.test.ts`；必要时更新 `webui/src/styles/tokens.css` 中经消费者验证的语义值。

- [x] 先扩展全局测试，使其扫描应用 CSS 中未管理的颜色、半径、阴影及渐变；允许零圆角、full/circle 和有说明的非对称结构例外；确认现有 `index.css` 命中失败。
- [x] 逐选择器迁移邮箱、线程、列表、Today/Compose chrome、状态 badge 和弹层样式；仅对真实消费者保留/新增语义 token。
- [x] 对普通文字与背景按 4.5:1、大文字按 3:1、必要非文本按 3:1 分别断言；不把 `slate-500` 在 `slate-100` 上的 4.34:1 误判为普通文字合格。
- [x] 运行全 CSS token 扫描、index 样式消费者组件测试与 WebUI 测试。
- [ ] 通过后作本地原子提交，不推送。

验证：

```bash
npm run webui:test -- webui/src/global-tokens.test.ts webui/src/components/MailboxListPanel.test.tsx webui/src/components/MailDetail.test.tsx webui/src/components/Header.test.tsx
```

### Task 6: 迁移 TSX 应用样式并隔离邮件 HTML

**Files:** 仅按命中情况修改 File Structure 中列出的 16 个 TSX 候选；Modify `webui/src/global-tokens.test.ts`；邮件回归测试按需更新。`webui/src/email-html.ts` 不修改。

- [x] 在 `global-tokens.test.ts` 加入 TypeScript Compiler API 扫描器，先用测试样例证明 JSX `style` 对象中的色值会被检出、普通文本与模板字符串中的同样字符不会被检出。
- [x] 运行扫描器识别真实命中；按文件核对每个命中属于 app chrome、控件或邮件内容，再迁移 app-owned 样式对象中的色值/半径/阴影。
- [x] 在 `MailDetail.tsx`、`ComposeMailView.tsx` 中只处理外围应用 UI style props；保留邮件 HTML/template、sanitize 逻辑、iframe 内容、用户正文保存和发送值原样。
- [x] 运行 AST 扫描、候选组件测试与邮件内容边界回归；修复误报/漏报，禁止通过豁免整份组件文件规避问题。
- [ ] 通过后作本地原子提交，不推送。

验证：

```bash
npm run webui:test -- webui/src/global-tokens.test.ts webui/src/email-html.test.ts webui/src/components/RichEmailBody.test.tsx webui/src/components/MailDraftsPanel.test.tsx webui/src/components/MailDetail.test.tsx webui/src/components/ComposeMailView.test.tsx
```

### Task 7: 全局审计、交互验证与完成检查

**Files:** 只修改验收发现问题的上述 token、CSS、TSX 或测试文件；不扩展至邮件内容或业务逻辑。

- [x] 全面复核唯一全局 token 来源、CSS 字面量扫描和 TSX AST 样式扫描；确认例外均有消费者与原因。
- [x] 复算语义色实际配对，检查透明度、渐变最不利区域，以及 disabled、selected、hover、pressed、focus-visible 与状态 badge。
- [x] 使用 `webapp-testing` skill 对代表性页面进行桌面/coarse-pointer 视觉核验：邮箱列表/详情、撰写、搜索、Today、Workbench、onboarding/弹层；键盘 Tab/Shift+Tab 检查焦点可见且不被裁剪/遮挡。
  - 做法：用真实组件 + 真实样式表搭建临时验收页（`playwright-core` 驱动系统 Chrome），在 1440×900 桌面与 390×844/`hasTouch`+CDP `EmulatedMedia(pointer: coarse)` 两种环境跑 33 项断言，并导出桌面、粗指针、状态弹窗三张截图目视复核。验收后临时页面、脚本与截图已清理，仓库不保留。
  - 结果 33/33 通过：桌面 `btn-md` 36px、`btn-lg` 44px、`btn-icon` 30×30、Today chip 24px、保护名单移除按钮 30px；粗指针下 `btn-xs/sm/md/lg`、icon 按钮、行动项删除、保护名单移除、提示条操作与 Today chip 全部 ≥44×44，Today chip 由 24px→44px 且无相互重叠。
  - 未选 Today chip 边界实测 `rgb(100,116,139)` on `rgb(241,245,249)` = **4.34:1**（修复前 1.23:1），高于控件边界 3:1 要求。
  - `ConfirmModal`：打开即聚焦、Tab 从末位回到首位、Shift+Tab 从首位回到末位、可聚焦控件恰为 2 个、焦点圈为 2px 可见描边、Escape 关闭并把焦点归还触发器。`StatusModal`：`role="dialog"` + `aria-modal` + labelledby/describedby 正确、打开聚焦、`需处理` 行背景等于 `--status-attention-bg`、标签色等于 `--status-attention-fg` 且落在 `--surface-default` 上、内联样式无残留硬编码色值、Escape 关闭并归还焦点。
  - 复核中另发现并修复一处本任务引入的问题：邮件详情里“这封邮件还有 N 项关联待办未完成／处理并完成待办…”与“还有 N 项关联待办未完成／查看并完成待办”两条提示在 `related_pending_count` 已回填但 `triage_state` 尚未刷新时会同时出现。现改为互斥渲染，并新增回归断言（移除该互斥条件时断言会失败，已实测确认）。
- [x] 独立只读复核（`explorer` 子代理，未修改任何文件）复查上述 6 个范围，报出 4 条 Required 与 1 条 Nit；已逐条判定并处理：
  - `MailDetail`：复核发现 `related_pending_count: 0` 时 `linkedPendingCount` 为 `0`，组合处理提示会在详情刷新落地前短暂重现。已在 `MailDetail.tsx` 引入 `hasTriagePendingAnswer`（triage 应答一旦给出计数即为权威，直到新详情落地），并新增用例等待刷新、断言此时既无提示条也无组合按钮；移除该条件会实测失败。
  - `MailDetail`：同处发现 `linkedPendingCount` 未随 `id` 复位，切换邮件会继承上一封的计数。已在详情 `[id]` 副作用中复位。
  - `today.css`：复核指出粗指针 chip 规则被 `.today-page--detail .today-filter-chip`（特异性更高）与 `@container overview (max-width: 660px/540px)`、`@media (max-width: 540px)`（源码顺序更后）覆盖，窄栏与详情栏实际仍是 22/24px；`.today-page .btn`、`.today-page .btn.btn-sm`、`.today-page--detail .today-header-actions .btn`、`.today-zero-actions .btn` 同理覆盖了 `index.css` 的通用粗指针规则。已把粗指针块移到 `today.css` 末尾并用同等或更高特异性重述；`button-design-tokens.test.ts` 新增「末尾覆盖 + 尾部无翻盘规则」断言（追加一条尾部 chip 规则会实测失败）。同时在粗指针下把 chip 容器改为可横向滚动，避免扩大命中区后变成裁切。
  - `ContactHeader.tsx`：复核发现 `AVATAR_COLORS` 是字符串数组，既有的 JSX style 扫描、helper 对象扫描和 CSS 渐变扫描都不会覆盖它，6 条裸 `linear-gradient(...)` 与 12 个 hex 色值长期漏检。已迁移为 `--gradient-avatar-*` token（并补齐 `--color-purple-500` 以保持色停原值），新增扫描器 `findVisualStringCollectionViolations`（按可视化命名覆盖数组/映射中的静态字符串）并接入真实 TSX 审计；把裸渐变恢复回去会实测让审计失败。
  - Nit（`isManagedGradient` 只接受完全相等的 `var(--gradient-*)`）：核对后不成立——两处调用点都先要求值中含 `gradient(`，所以 `var(--gradient-x) center/cover` 这类简写不会被误报，未改动。
- [x] 复核修正后重跑：WebUI 56 个文件 / 515 条用例、`typecheck`、`webui:build`、`test:all`、`git diff --check` 全部通过；真实浏览器二次验收 13/13 通过（宽栏、600px 窄容器、详情左栏三种上下文的 chip 与 Today 按钮在粗指针下均为 ≥44×44，桌面高度保持 24/36px 不变，六组头像渐变与迁移前的 RGB 色停逐一相等）。
- [x] 运行 WebUI 全套、类型检查、生产构建、完整仓库测试和 diff 空白检查；把既有构建告警与本次回归区分记录。
- [x] 按 `code-review-and-quality` skill 审查完整分支，只修复本次变更引入的问题；确认所有本地提交仍未推送。

最终验证命令：

```bash
npm run test:webui
npm run typecheck
npm run webui:build
npm run test:all
git diff --check
```

---

## 完成状态（2026-09-24）

**已由自动化验证通过**

- `npm run test:webui`：56 个测试文件、515 条用例全部通过（含 token 架构、对比度、按钮几何、`ConfirmModal`/`StatusModal` 弹窗语义用例）。
- `npm run typecheck`、`npm run webui:build`、`npm run test:all`（All test suites passed）、`git diff --check` 均通过。
- 构建仅有既有的「chunk > 500 kB」体积告警，与本次变更无关。
- 渐变配方已全部收敛为 `--gradient-*` 命名 token，并由测试断言「无未命名直接渐变 + 无孤儿渐变 token」。
- 联系人头像配色改为 `--avatar-*` 语义 token，并由对比度测试覆盖 8 组前景/背景配对。
- `--status-attention-*`、`--status-neutral-*` 新增语义状态角色，替代 `StatusModal` 中经 helper 返回的硬编码色值。
- TSX 审计新增「helper 返回的颜色对象」扫描，覆盖此前漏检的 `getStateColor()` 形态。

**像素级与键盘验收（已完成）**

- 已有两轮真实浏览器证据：第一轮 33 项（组件级按钮几何、弹窗焦点与键盘圈定、粗指针命中区、chip 边界对比度），第二轮 13 项（针对复核指出的 Today 级联问题，覆盖宽栏/窄容器/详情左栏三种上下文）。全部通过，明细见 Task 7。
- 复核指出的 Today 粗指针级联缺陷、`ContactHeader` 渐变漏检、`MailDetail` 计数时序问题均已修复并补了会失败的回归断言。
- 验收用的临时页面、脚本与截图已在验收后清理，仓库未保留；`playwright-core` 已在 `dependencies` 中，可随时按同样方法复跑。

**尚未执行**

1. `- [ ]` 本地原子提交。全部改动仍在工作区（含本次之前已存在的未提交改动），未 `git commit`、未推送。是否提交、如何拆分提交需用户确认。
