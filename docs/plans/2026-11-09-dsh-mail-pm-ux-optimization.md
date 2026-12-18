# dsh-mail 产品经理与用户双视角深度优化方案（聚焦 DSH 交互与用户便利性）

> 状态：方案草案，未实施（仅输出方案设计，不改动业务代码）。分析基于 2026-11-09 的当前工作树（含 `packages/dsh-mail/client.js`、`packages/dsh-mail/src/setup.mjs`、`webui/src/navigation.ts` 等实现），衔接 [2026-11-08-dsh-mail-email-entry.md](2026-11-08-dsh-mail-email-entry.md) 与 [2026-11-09-installation-and-dsh-mail-user-journey.md](2026-11-09-installation-and-dsh-mail-user-journey.md)，以**“极致提升 DSH 内交互体验与用户操作便利性”**为核心目标，从产品经理（PM）与最终用户（UX）双视角给出完整优化方案。
>
> 修订（2026-11-09）：按宿主 `InputActions` 契约（`captureInsertion` / `insertText(text, span)`）、`src/services/mail-draft-delivery.js`、`src/webui/services/email-query.js`、`webui/src/navigation.ts` 与 DSH slot/composer 布局约定逐条核对后修订：补齐插入 API、审批 `approval_request_id` 前置条件、通知数据源与语义、气泡浮层包含块与深链校验、文档纠偏和跨包发版约束。仍为草案，未实施。

> 修订（2026-11-10）：`/zymail` 命令面已整体移除——宿主只保留胶囊、面板、`zymail_status` 与产品 Skill，登录/深查/停服交终端。本文 Stage 2 与 Stage 3 中「扩充 `commands.mjs`」的条目**作废**，界面边界以 [dsh-mail-host-surface](../specs/dsh-mail-host-surface.md) 为准。

## 1. 核心诊断：当前 DSH 交互与用户便利性的六大摩擦点

在审视现有 `packages/dsh-mail/client.js`、`packages/dsh-mail/src/setup.mjs` 与 `webui/src/navigation.ts` 的联动逻辑后，我们发现影响日常高频使用便利性的核心瓶颈已不再是底层安装，而是 **DSH 会话内的人机交互效率与跨端接力摩擦**：

1. **「一击直达 WebUI」与「展开 Agent 面板」的交互冲突**
   - 原方案（[2026-11-08-dsh-mail-email-entry.md](2026-11-08-dsh-mail-email-entry.md) §2.3）强调“就绪后一次点击直接打开 WebUI”，但加入 Agent 快捷指令后，当前 `packages/dsh-mail/client.js` 将胶囊点击改为一律打开弹窗面板。
   - 这导致高频想要直接看邮件的用户被迫“点胶囊 → 等弹窗 → 点打开邮件”（2 步操作）；而如果改回直接跳浏览器，用户又无法呼出面板使用 Agent 快捷指令。单一按钮承载双重意图造成了操作拧巴。

2. **全屏遮罩模态框（Modal）打断 DSH 会话上下文阅读**
   - 当前 `MailOverlay` 采用全窗口居中模态框（`position: fixed; inset: 0; backdropFilter: blur(4px)`），打开时会彻底遮挡背后的 DSH 聊天记录。
   - 用户在 DSH 中与 Agent 讨论邮件时的真实动线是“边看聊天记录中的邮件分析结论，边点选下一步指令或补充发件人名称”。全屏毛玻璃遮罩迫使用户在“看对话”和“点面板”之间反复开关切换。

3. **快捷指令过于僵化：缺乏“参数槽位”与“组合筛选”能力**
   - 现有 5 张卡片（今日简报、分析最新高优邮件、汇总待批准草稿、梳理未完成待办、打开草稿箱）中 4 张是写死的静态长句，点击即关窗。
   - 用户在日常办公中往往带有明确限定（例如：“只看**近 3 天**来自**某部门/某人**的邮件”、“分析后**直接帮我起草回复**”），静态指令迫使用户在填入输入框后再手动移动光标增删文字。
   - **点击其实并没有“填入”**：`sendPromptToComposer` 调用宿主 `insertText(formatted)` 时缺少必需的 `span`，而宿主实现是 `if (span.draftRev !== this.rev) return false`，缺参直接抛 `TypeError` 并被本地 `catch` 吞掉，于是每次都落到剪贴板兜底。面板副标题「点击自动填入输入框，回车即可」与事实不符；同处还把指令包在 `span.dsh-mail-prompt` HTML 标签内，且 `MESSAGES.zh` 漏配 `promptAuditTodos` 导致中文界面填入英文指令。

4. **WebUI 跳转路由失配与“深链直达（Deep-Link）”能力缺失**
   - **现存路由 Bug**：`packages/dsh-mail/client.js` 中点击「📂 打开草稿箱」拼接的地址是 `${url}drafts`，而 `webui/src/navigation.ts` 只解析查询参数 `?view=`（或 `#/` 形式），且客户端 `isLoopbackUrl()` 校验严格只接受根路径。`/drafts` 命中 WebUI 的 SPA `notFoundHandler` 回退 `index.html`，页面启动时没有 `view` 参数，解析结果回落 `localStorage` 里上次的视图——于是「打开草稿箱」既不生效、还可能把用户带到上次残留的设置页（如优先级规则页）。
   - **缺乏场景化直达**：`webui/src/navigation.ts` 的 `VALID_VIEWS` 覆盖 `today`、`mail`、`compose`、`search`、`mail-drafts`、`actions`、`jobs`、`priority-rules`、`protected-recipients`、`knowledge-workbench`，但 `dsh-mail` 面板只有一个笼统的「打开邮件」根地址入口。

5. **「Agent 预写草稿 → WebUI 人工审批 → DSH 确认发送」跨端接力繁琐**
   - 根据 `src/webui/routes/mail-drafts.js`，人类在 WebUI 点击批准后只持久化授权（返回 `sent: false, next_action: "The draft is approved. The agent sends it in its next turn."`），不会自动发信。
   - 当前用户在 WebUI 点完“批准”切回 DSH 后，没有任何界面提示，必须自己在聊天框手打“我已经批准了，请调用发送工具发出去”。整个发信流程跨越两个窗口、需要 6 步以上操作。
   - **还有一道更硬的约束**：`zymail_send_draft` 必须带 `approval_request_id`，`sendAuthorizedDraft` 会 `grantsService.getRequest(id)` 并校验 `requested_actor`；而这个 id 只在 `zymail_preview_draft` 的返回里出现过，草稿读接口并未暴露。因此“网页批准 → Agent 投递”目前只对“本次会话里 Agent 自己发起过预览、且还记得该 id”的草稿成立。接力闭环必须先解决这颗螺丝，见 §2.4。

6. **状态黑盒与降级锁死：不感知 MCP/Skill 就绪度，Session 过期即封锁全局**
   - `packages/dsh-mail/src/setup.mjs` 未向前端透出 `mcp`（是否启用、权限档位 `read-only`/`full`）与 `skill`（是否被 CLI 副本遮蔽）状态，导致用户点完快捷指令才发现 Agent 根本没有工具权限。
   - 当远端 Coremail Session 过期（`stale`）时，`next_action` 变为 `LOGIN`，面板隐藏了本地 WebUI 入口和所有本地历史检索指令，让本可离线工作的本地 SQLite 检索与知识库能力完全停摆。

## 2. DSH 交互体验升级方案：让每一次点击都省时省力

### 2.1 输入框分体式智能胶囊（Split-Action Capsule）：兼顾“一击开面板”与“一击开网页”

将挂载于 `conversation.input.left` 的单一按钮改造为**分体式胶囊组件（Split Pill）**，在同一视觉容器内提供精细化的热区响应：

```text
┌───────────────────────────────────────────────────────────┐
│  [ ✉️ 邮件   🔥 2   ✍️ 1   📌 3   ● ]  │  [ ↗ ]            │
│  └──────── 主热区：展开轻量气泡面板 ────┘  └─ 副热区：一击直达 ─┘ │
└───────────────────────────────────────────────────────────┘
```

| 交互区域 / 动作 | 触发方式 | 响应行为与便利性价值 |
|---|---|---|
| **胶囊主区域（左侧图标+文字）** | 鼠标左键单击 | 展开/收起锚定在输入框上方的轻量级 **Agent 邮件副驾气泡面板（Popover）**，不遮挡聊天主视图 |
| **胶囊徽标热区（`🔥 2` / `✍️ 1` / `📌 3`）** | 鼠标单击对应数字徽标 | 打开气泡面板并**自动定位/高亮对应模块**（如点击橙色 `✍️ 1` 徽标直接聚焦“待批准草稿接力卡”） |
| **胶囊右侧外链区（`↗` 图标）** | 鼠标左键单击（或在主区域按住 `⌘/Ctrl + 单击`） | **零弹窗、1 次点击直接打开 Zy-Mail WebUI**；若当前存在待批准草稿（`draft > 0`），智能直达草稿审批页，否则直达今日工作台 |
| **胶囊悬停态（Hover Tooltip）** | 鼠标悬停 300ms | 显示单行结构化速览：`工作台: 运行中｜Agent: 完整协作档｜待处理高优: 2｜待批草稿: 1（⌘+点击直达网页）` |

实现约束：

- 分体不是两个 slot entry：仍在 `conversation.input.left` 注册**一条** entry，在组件内部切成主热区与外链热区，避免依赖宿主对多 entry 排布的假设。
- `⌘/Ctrl+单击` 需读 `event.metaKey || event.ctrlKey`，不能依赖浏览器默认行为；外链热区与主区域的 `title`/`aria-label` 必须区分，否则读屏用户无法辨别两个动作。
- 打开 WebUI 一律走 `openExternal()`，并保留现有弹窗拦截回退（`opened === null` 时展开面板并显示可点击地址），不得因新增热区而丢掉这条兜底。

### 2.2 锚定式单屏轻量气泡面板（Anchored Single-Screen Popover）：输入框左上方对齐 + 零滚动全功能布局

取代原有的全屏遮罩或固定左侧偏置弹窗（避免遮挡 DSH 左侧导航栏或出现内部纵向滚动条），将 `MailOverlay` 升级为**锚定在聊天输入框（Composer）正上方、左边缘与输入框对齐的单屏无滚动气泡卡片**：

- **动态输入框寻址与左对齐定位（`measureAnchorRect`）**：
  - 胶囊挂载或点击展开时，从 `[data-dsh-mail-float="true"]` 向上遍历父节点（最多 6 层），自动定位包含 `textarea / [contenteditable="true"] / [role="textbox"]` 的聊天输入框外框容器（`composerEl`）。
  - 以输入框外框的 `getBoundingClientRect()` 计算坐标：`left = composerRect.left`（与输入框左边缘精准对齐，彻底避开左侧会话边栏），`bottom = window.innerHeight - composerRect.top + 8`（悬浮于输入框正上方 `8px` 处），并在窗口 `resize` / `scroll` 时实时跟随更新。
- **静默健康态与舒展留白（彻底剔除日常就绪态下的运维噪音与拥挤感）**：
  - **首次设置完成后隐藏底层状态与安装底栏**：当服务与会话正常就绪（`isReady && !isSessionStale`）时，不再展示「本地邮件工作台已就绪 / 端口地址 / 已注册 30 项工具」等底层探针信息，也彻底隐藏底部的「服务状态 / 产品与安装说明 / 刷新 / 打开邮件」操作栏，将视觉空间 100% 留给高频功能。
  - **消除桌面端伪弹窗拦截提示（`openWebuiView`）**：在 DSH 桌面端（Electron / WebView）中，点击 WebUI 视图直达按钮时宿主通过 `setWindowOpenHandler` 调用系统默认浏览器打开外链并向渲染进程返回 `null`。针对用户同步点击的视图跳转使用 `openWebuiView`，不再误报「浏览器拦截了新窗口，请点击下面的地址」黄色横幅。
  - **呼吸感三段式布局（总高约 `310px`，单屏零滚动且宽松舒适）**：
    1. **顶栏**：标题「邮件工作台」+ 内联概览胶囊（`🔥 待处理高优 N`、`⊙ 待办 N`）+ 右侧固定/关闭按钮。
    2. **5 等分视图直达栏**：无外框包裹的清爽 5 列按钮（`☀️ 今日`、`✏️ 写信`、`📂 草稿`、`📌 待办`、`🧠 知识`），点击即开对应深链并自动收起面板。
    3. **舒展的 `2×2 + 底部通栏` 指令网格**：去掉伪交互的时间范围胶囊（如 `今日 / 近 3 天 / 本周 / 全部未读`），以充足留白（`gap: 10px`、`padding: 11px 13px`）排列 5 张 Agent 快捷指令卡片。

### 2.3 面板内原地“点选邮件”交互（In-Popover Mail Picker，方案 A）

彻底改变“点击卡片只能塞入含 `【填入项目或主题关键词】` 的半成品句子”的现状，移除顶部伪交互的范围切换条，针对单封邮件操作引入**面板内原地二级选择器（In-Popover Mail Picker）**：

```text
┌───────────────────────────────────────────────────────────┐
│ ← 返回   选择要研判的邮件              直接填入通用模板 ↗ │
├───────────────────────────────────────────────────────────┤
│ [🔍 搜索主题或发件人...                                 ] │
│ ┌───────────────────────────────────────────────────────┐ │
│ │ [P0] 张敏   Q2 架构评审纪要               #1042   [1] │ │
│ └───────────────────────────────────────────────────────┘ │
│ ┌───────────────────────────────────────────────────────┐ │
│ │ [P1] 李雷   合同法务终审确认               #1039   [2] │ │
│ └───────────────────────────────────────────────────────┘ │
└───────────────────────────────────────────────────────────┘
```

1. **宿主只读预取候选邮件（`recent_mails`）**
   - `packages/dsh-mail/src/setup.mjs` 在 `state()` 刷新时向本地 WebUI 请求 `/api/emails?direction=inbound&triage_state=open&sort=attention&limit=6`（若为空则回退 `/api/emails?direction=inbound&sort=attention&limit=6`）。
   - 严格脱敏：仅保留 `{ id, level, subject, sender, unread }` 五个字段（最多 6 条），剥离完整邮箱地址（`@domain`）与邮件正文，不突破隐私边界。

2. **点击「🔍 深度研判邮件」或「✉️ 起草回复 / 写新草稿」原地展开候选列表**
   - 当 `recent_mails.length > 0` 时，点击卡片 2 或卡片 5（含只读档下的“仅在对话中起草回复文本”）不立即关闭面板，而是原地切换为邮件选择器：
     - **一键点选或按数字键 `1`–`5`**：直接把精确的 `#id + 《主题》 + （发件人）` 填入 DSH 输入框并关闭面板：
       - 研判示例：`请使用 zy-mail 深度研判邮件 #1042《Q2 架构评审纪要》（发件人：张敏），读取相关邮件线程与历史上下文，评估影响并给出处理建议。`
       - 起草示例：`请针对邮件 #1042《Q2 架构评审纪要》（发件人：张敏）起草回复邮件草稿，包含针对性回复要点，并在完成后调用预览以便我在网页端审批。`
     - **过滤与兜底**：候选超过 3 封时自动展示实时搜索框（支持按主题、发件人或 `#id` 过滤）；右上角提供「直接填入通用模板 ↗」按钮，左上角提供「← 返回」（或按 `Esc` 退回上一级）。

3. **纯文本安全注入与失败兜底**
   - 点击卡片或邮件行：先 `captureInsertion()` 取当前草稿选区与 `draftRev`，再 `insertText(纯文本, span)`；返回 `false`（版本已变、编辑器冻结、提交锁）视为失败，进入剪贴板兜底。
   - 彻底移除 `<span class="dsh-mail-prompt">` HTML 包装——宿主按纯文本编辑插入，标签会原样出现在输入框里；插入与 `navigator.clipboard.writeText` 均失败时，保持面板打开并展开只读选中框供用户按 `⌘C` 复制，不得关窗后只闪一条 toast。

### 2.4 跨端草稿审批与投递的“零打字”接力闭环

针对 Zy-Mail 特有的「Agent 创建草稿 → 人类在 WebUI 批准 → Agent 执行发送」三段式安全链路，设计全自动状态感知与一键接力横幅：

```mermaid
sequenceDiagram
    participant U as 用户 (DSH 窗口)
    participant P as dsh-mail 气泡面板
    participant A as DSH Agent (MCP)
    participant W as Zy-Mail WebUI (浏览器)

    U->>A: 1. 点击「✉️ 起草高优邮件回复」
    A->>A: 调用 zymail_prepare_draft & zymail_preview_draft
    A-->>U: 提示草稿已冻结，等待 WebUI 审批
    Note over P: 轮询感知 awaiting_confirmation 草稿 > 0
    U->>P: 2. 点击胶囊橙色徽标「✍️ 1」
    P->>W: 3. 点击「前往 WebUI 审批 ↗」直达 ?view=mail-drafts
    U->>W: 4. 核对收件人与正文，点击「批准发送」
    U->>U: 5. 切回 DSH 窗口 (触发 window.focus 立即刷新)
    Note over P: 感知 approved_draft > 0，横幅变绿
    P->>U: 浮现绿色横幅「✅ 1 份草稿已批准，等待投递」
    U->>P: 6. 点击「🚀 让 Agent 立即发送」
    P->>A: 自动填入投递指令，Agent 调用 zymail_send_draft（受下方硬前置约束）
```

- **阶段一：待审批态（`awaiting_confirmation`）**
  - 横幅展示：`✍️ N 份 Agent 草稿等待你在网页端审批`
  - **主按钮「前往草稿箱审批 ↗」**：直接打开 WebUI 的草稿箱深链视图。
  - **次按钮「让 Agent 解读改动」**：向输入框填入指令，让 Agent 在对话中对比修订差异。
- **阶段二：已批准待投递态（`approved_pending_send`，派生状态）**
  - 当用户在 WebUI 点击“批准”后切回 DSH 窗口，`window` 的 `focus` 事件立即触发 `fetchState({ fresh: true })`，并同时调用 `status.invalidate()`（理由见 §3.2 约束 6）。
  - 后端判定口径：`notifications.approved_draft` = `mail_drafts` 中 `status = 'awaiting_confirmation'` 且 `approved_revision_id IS NOT NULL` 的行数。草稿状态集里没有 `approved` 这一状态（`draft/awaiting_confirmation/sending/sent/sent_unverified/failed/cancelled`），批准是独立维度，**不要新造状态值**。
  - **硬前置（决定文案怎么写，不能跳过）**：`zymail_send_draft` 必须携带 `approval_request_id`，服务端 `sendAuthorizedDraft` 会 `grantsService.getRequest(id)` 并校验 `requested_actor`；而该 id 只在 `zymail_preview_draft` 的返回里出现，草稿读接口目前不暴露。因此登出/换会话/网页直接批准后，Agent 无法投递。两条路线择一：
    - **A 方案（推荐，本期做）**：草稿读接口暴露该草稿最近一次 `approval_request_id`。`mail-draft-delivery.js` 的注释已确认「holding the request ID is a locator, not a grant」，同 actor 暴露不扩权，投递时 actor 校验仍然生效。这样绿卡对「Agent 发起过预览 + 用户在网页批准」的草稿都能成立。
    - **B 方案（不改服务端）**：绿卡仅在同一会话内 Agent 自己发起过预览时可用，文案必须降级为「让 Agent 重新预览后投递」，**不得**承诺“已批准即可发送”。
  - 绿色接力卡的文案按所选方案二选一；未落实 A 方案时禁止使用「✅ 已完成审批 · 点击立即投递」这类无条件表述。

### 2.5 WebUI 五大核心视图的“一击深链直达栏”（Quick Launch Dock）

修复当前 `${url}drafts` 路径错误，结合 `webui/src/navigation.ts` 支持的标准视图与客户端 loopback 安全白名单校验，在面板中部提供 **WebUI 快捷直达栏**，让用户无需先打开首页再切菜单：

| 直达按钮 | 目标视图标识（对齐 `navigation.ts`） | 解决的用户便利性痛点 |
|---|---|---|
| **☀️ 今日工作台** | `?view=today` | 避免受浏览器 `localStorage` 上次残留页面影响，100% 稳定直达「今日聚焦 / 需要看一眼 / 持续跟踪」主面板 |
| **✏️ 写新邮件** | `?view=compose` | 当用户想自己直接写信（走人类直写通道，无需 Agent 审批流）时，在 DSH 内一键唤起 WebUI 写信页 |
| **📂 草稿与审批** | `?view=mail-drafts` | 一键进入草稿箱审校 Agent 预生成的草稿或查看历史修订记录 |
| **📌 待办清单** | `?view=actions` | 一键查看所有从邮件中提炼出的行动项、截止日期与飞书同步状态 |
| **🧠 知识工作台** | `?view=knowledge-workbench` | 一键进入单源知识面检索沉淀结论或进行 P0/P1/P2 纠错反哺 |

> **安全边界保障（两层校验，不得合并成一层）**：
> 1. 基址仍由现有 `isLoopbackUrl()` 严格校验：协议 `http:`、主机 `127.0.0.1` 或 `[::1]`、显式端口、路径 `/`、无 `search`、无 `hash`。这个函数同时用于校验服务端返回的 `webui.url` 与 `guide_url`，**不放宽它**。
> 2. 另加 `isViewUrl(base, alias)`：先要求基址通过第 1 层，再只接受固定枚举（`today`、`compose`、`mail-drafts`、`actions`、`knowledge-workbench`），用 URL 构造器把 `?view=<enum>` 拼到同一基址上，不接受服务端或外部传入的任意 path、`draft_id`、`mail_id` 等额外参数。
> 3. 深链一律以服务端产出的根基址（`validateLoopbackUrl` 的 `href`，末尾 `/`）为准，不复用 `window.location` 作为基址——否则残留的 `/drafts` 路径会被继续带下去。

### 2.6 `/zymail` 斜杠命令的键盘党提效扩展

针对习惯在 DSH 输入框直接敲斜杠命令的高阶用户，在不改变安全边界的前提下扩充 `packages/dsh-mail/src/commands.mjs` 的子命令便利性：

| 命令形式 | 新增/优化行为 | 便利性收益 |
|---|---|---|
| `/zymail` 或 `/zymail status` | 将原本偏底层的技术字段排版为分组清晰的「工作台状态 + Agent 协同状态 + 待办/未读摘要 + 可复制下一步命令」 | 一眼看清为什么工具没生效、是否有草稿卡在审批环节 |
| `/zymail open [today\|drafts\|compose\|actions\|knowledge]` | 在已存在的 `open` 子命令上增加视图别名参数（无参数默认 `today`） | 键盘党无需摸鼠标，敲 `/zymail open drafts` 直接弹出浏览器草稿审批页 |
| `/zymail copy-fix`（或状态内联提示） | 当存在 `CHECK_SKILL_CONFLICT` 或 `ENABLE_MCP_ROW` 时，直接输出可一键复制的修复指引 | 解决 Skill 被遮蔽或 MCP 未启用时用户不知道去哪改配置的痛点 |

别名到 `?view=` 的映射必须收敛到一处常量，Host（命令）与 Client（深链栏）共用，禁止各自抄一份：

| 命令别名 | 目标视图 |
|---|---|
| `today` | `today` |
| `drafts` | `mail-drafts` |
| `compose` | `compose` |
| `actions` | `actions` |
| `knowledge` | `knowledge-workbench` |

命令执行侧同样走 `isViewUrl` 同一套校验后再调平台打开，不接受任意 path 或查询参数。

## 3. 产品经理视角（PM）：双轨状态架构、数据契约与降级策略

### 3.1 「工作台 + Agent 能力」双轨状态卡片

为彻底消除“WebUI 绿灯但 Agent 没工具”的认知错位，面板顶部状态区由原本的单线 4 步进度条，演进为**配置期展示引导进度条、就绪期展示双轨状态卡**：

```text
┌───────────────────────────────────────────────────────────┐
│ ● 本地邮件工作台已就绪              [☀️今日] [✏️写信] [📂草稿] │
│   远端会话：正常 (或 ⚠️ 会话已过期，仅本地历史检索与工作台可用) │
├───────────────────────────────────────────────────────────┤
│ ● Agent 邮件协同：完整协作档 (full) · 已注册 N 项工具        │
│   (若只读档：🔒 只读档位 — 可查邮件/待办，起草回复需开 full 档) │
│   (若未启用：⚠️ Agent 邮件工具未启用 — [查看一键开启步骤])    │
│   (若被遮蔽：⚠️ Skill 档案冲突 — [复制命令同步 MCP Skill])    │
└───────────────────────────────────────────────────────────┘
```

1. **权限档位（`read-only` vs `full`）可视化与按需引导**
   - 当 `agent.permission_profile === "read-only"` 时，面板中的只读类快捷指令（简报、研判、待办、汇总草稿、查知识）正常高亮可用；写操作指令（如「✉️ 起草高优邮件回复」）显示 `需 full 档` 角标。
   - 用户点击写操作指令时，若当前为 `read-only`，面板不盲目把必然失败的写草稿指令发给 Agent，而是弹出温和引导：“当前为只读安全档，你可以：① 点击『先让 Agent 在对话中拟定回复正文』（纯对话生成，不调写工具）；或 ② 在插件设置中将 `profile` 设为 `full` 开启草稿箱写入。”——既保护了安全默认设置，又让用户在只读模式下也能立刻让 Agent 帮写邮件正文！

2. **远端 Session 过期的「有损可用（Graceful Degradation）」设计**
   - 当 `runtime.state === "ready"` 且 `webui.state === "running"`，仅 `session.state` 为 `stale` 或 `login_required` 时：
     - **不封锁本地能力**：保留 WebUI 五大视图直达栏与全部本地只读 Agent 快捷指令，让用户在出差离线或未及时扫码登录时照常查历史邮件、看今日待办、搜知识库。
     - **同时解除计数门禁**：`notifications` 目前以 `session === "ready"` 为前提，但 `/api/dashboard` 查的是本地 SQLite，与远端会话无关。不改这一处，面板会「按钮可用但计数全空」，有损可用只剩空壳。`session` 只应影响远端拉取与发信。
     - **非侵入式恢复横幅**：在面板中部展示黄色恢复卡片，提供 `zy-mail login` 一键复制按钮；一旦用户在终端跑完登录并切回 DSH 窗口，面板监听 `focus` / `visibilitychange` 自动带 `?fresh=1` 刷新，无感恢复满血状态。

3. **状态数字必须来自契约，不得硬编码**
   - 工具数量（只读档实测 17、full 档实测 30）与「待处理高优」计数都由服务端快照给出；面板不得写死「27 项工具」这类常量，否则加一个工具就要改 UI。
   - 「待处理高优」沿用 Today 页既有口径（`triage_state = 'open'` 的 P0/P1），**不新造「P0 未读」**——同一产品里两个不同的高优数字会直接制造上一节要消灭的认知错位。

### 3.2 `/api/dsh-mail/email` 契约扩展规范

在 `packages/dsh-mail/src/setup.mjs` 中扩展 `state()` 返回字段（保持只读、无路径、无邮箱地址、无正文）：

```json
{
  "schema_version": 1,
  "observed_at": "2026-11-09T06:30:00.000Z",
  "runtime": { "state": "ready", "version": "1.18.11", "code": null },
  "configuration": { "state": "ready" },
  "session": { "state": "ready" },
  "webui": { "state": "running", "url": "<loopback_webui_url>" },
  "agent": {
    "mcp_registered": true,
    "tools_total": 17,
    "permission_profile": "read-only",
    "response_evidence": "observed_ok",
    "skill_effective": true,
    "skill_shadowed": false,
    "skill_in_sync": true
  },
  "notifications": {
    "mail": 12,
    "priority_mail": 2,
    "action": 5,
    "draft": 1,
    "approved_draft": 0
  },
  "guide_url": "<loopback_guide_url>",
  "next_action": {
    "code": "OPEN",
    "command": null,
    "absolute_command": null
  }
}
```

契约约束（逐条对应实现点）：

1. **`agent` 只读透传**：从 `status.snapshot()` 已有的 `mcp` / `skill` 块投影，不额外起 CLI 子进程，不携带本机路径。`tools_total` 取该快照的工具计数（只读档实测 17、full 档实测 30），客户端不得硬编码。
2. **数据源单一，不跨接口拼**：`mail`、`draft`、`approved_draft`、`priority_mail` 全部来自 `getDashboard(db)`（`/api/dashboard`）；`action` 来自 `/api/today/work-summary`。**不要**从 `/api/today` 取 `priority_mail`——它给的是 `openP0s` 最多 5 条的列表，超过 5 就会少算。
3. **口径定义写死**：
   - `approved_draft` = `mail_drafts` 中 `status = 'awaiting_confirmation'` 且 `approved_revision_id IS NOT NULL` 的行数。草稿状态集里没有 `approved`，不要新增状态值。
   - `priority_mail` = 「待处理高优」，沿用 Today 页的 `triage_state = 'open'` + P0/P1 口径，与 `unreadTotal` 不是同一个数；面板文案写「待处理高优」，不写「P0 未读」。
4. **独立可空、五键恒在**：`mail` / `priority_mail` / `action` / `draft` / `approved_draft` 各自独立取整数或 `null`；为 `0` 时也要出现（现有实现把 `draft: 0` 整个省略，需一并收敛）。`/api/dashboard` 成功而 work-summary 超时 → `{ mail: 12, priority_mail: 2, draft: 1, approved_draft: 0, action: null }`，绝不用 `0` 冒充失败。
5. **`notifications` 不再以 `session === "ready"` 为门**：它只读本地 SQLite；`session` 只影响远端拉取与发信。全失败时整体返回 `null`。
6. **`?fresh=1` 必须同时失效 status 缓存**：`status.snapshot()` 的 TTL 是 runtime 60s / webui 15s，而 `status.invalidate()` 目前只在 setup 动作后调用；只绕过 doctor 的 10s 缓存不足以支撑 §2.4「切回窗口立即变绿」。`state({ fresh: true })` 应先 `status.invalidate()` 再快照。
7. **版本与兼容**：`schema_version` 保持 `1`，只做「加字段」和「放宽为可空」，不改已有字段语义；客户端必须把缺失字段当作 `null`（兼容尚未升级、不返回 `approved_draft` / `priority_mail` / `agent` 的旧版 `zymail`），不得因字段缺失进入错误态。
8. **「新邮件到达」真值规则（唯一允许推断到达的路径）**：
   - 首次拉取成功只初始化 `lastMailCount = currMail`，**不置位** `hasNewArrival`。
   - 仅当后续轮询满足 `Number.isInteger(currMail) && Number.isInteger(prevMail) && currMail > prevMail` 时置位 `hasNewArrival = true`；计数下降或不可比较时不动它。
   - 面板内的「刚收到新邮件」横幅严格绑定 `hasNewArrival === true`；仅有历史存量时改为「今日有 N 封待处理高优邮件」卡片，不再冒用「刚收到」。
   - 保留局限说明：未读数上升不等于「新邮件到达」（远端已读者的本地快照、补拉都会影响计数）。这是与兄弟方案的已知取舍，见 §6。

## 4. 衡量指标与实施路线图

### 4.1 核心体验提升对比（Before vs. After）

| 高频用户场景 | 优化前操作路径与体验 | 优化后操作路径与体验 | 效率/便利性提升 |
|---|---|---|---|
| **日常打开 WebUI 今日工作台** | 点击胶囊 → 弹出全屏遮罩 → 点击「打开邮件」→ 可能落在上次残留的设置页（2–3 步） | 直接点击胶囊右侧 `↗`（或 `⌘+Click`）→ 稳定直达 `?view=today`（**1 步**） | **减少 50%+ 点击**，消除残留页面迷航 |
| **打开 WebUI 审批草稿** | 点击面板「打开草稿箱」→ 访问错误的 `/drafts` 路径失效 → 需在网页左侧栏手动找草稿箱 | 点击胶囊 `✍️` 徽标或面板「📂 草稿与审批」→ 直达 `?view=mail-drafts`（**1 步**） | **修复路径失效**，1 击直达审批列表 |
| **WebUI 批准草稿后回 DSH 发信** | 切回 DSH → 点击输入框 → 手动打字“我已经批准了草稿，请发出去” → 回车（4–5 步 + 打字） | 切回 DSH 自动感知已批准 → 点击绿色横幅「🚀 让 Agent 立即发送」→ 回车（**1 击 0 打字**，采用 §2.4 A 方案时全量成立） | **省去全部手打输入**，跨端无缝接力 |
| **让 Agent 分析特定范围/对象邮件** | 点击固定指令 → 自动关窗 → 手动移光标修改句子里的范围和人名 → 回车 | 面板点选 `[近3天]` `[仅P0]` → 点击卡片填入带 `【占位符】` 的指令 → 替换占位符后回车 | **零句子结构调整**；自动选中占位符需宿主新 API，本期不做 |
| **只读档位（`read-only`）下想让 Agent 帮写回信** | 让 Agent 写草稿 → Agent 调写工具报错或直接拒绝 → 用户困惑不知所措 | 点击「起草回复」→ 面板提示只读档并提供「在对话中直接拟定回复正文」降级指令 | **100% 消除只读碰壁**，兼顾安全与便利 |
| **远端 Session 过期时查历史邮件/待办** | 面板被 `LOGIN` 状态完全锁死，隐藏打开按钮与所有快捷指令 | 顶部提示过期并提供复制登录命令，下方**照常开放本地工作台与历史检索指令** | **离线/半在线 100% 可用** |

### 4.2 分阶段落地计划（不破坏现有契约，渐进交付）

| 阶段 | 优先级 | 主题 | 具体交付项 | 涉及文件范围 | 预估工作量 |
|---|---|---|---|---|---|
| **Stage 1** | **P0（交互止血与直达修复）** | 零成本消除现有交互 Bug 与假阳性 | 1. 补齐 `MESSAGES.zh.promptAuditTodos`；`locale/*.json` 中英 key 对齐（现状 zh 20 / en 51）并新增 parity 断言（覆盖 `MESSAGES` 与两份 JSON）<br>2. `sendPromptToComposer` 改为 `captureInsertion()` → `insertText(纯文本, span)`；返回 `false`/异常时保留面板并展开只读文本供 `⌘C`<br>3. 「打开草稿箱」改 `?view=mail-drafts`，新增 `isViewUrl`（基址 `isLoopbackUrl` 校验不变）<br>4. 「刚收到新邮件」仅 `hasNewArrival === true`；`readNotifications` 各计数独立可空、五键恒在、不再用 0 冒充失败<br>5. 文档纠偏：入口统一表述为「输入框内部工具栏（权限控制右侧）」 | `packages/dsh-mail/client.js`<br>`packages/dsh-mail/src/setup.mjs`<br>`packages/dsh-mail/locale/*.json`<br>`packages/dsh-mail/test/client-shape.test.mjs`<br>`packages/dsh-mail/test/setup.test.mjs`<br>`packages/dsh-mail/README.md`<br>`packages/dsh-mail/assets/install-guide.html`<br>`docs/INSTALL.md` | **2 – 2.5 人日** |
| **Stage 2** | **P1（轻量气泡、分体胶囊与双轨状态）** | 重构 DSH 内高频操控体验 | 1. 分体胶囊（主热区开面板、`↗`/`⌘+Click` 直达 WebUI，含弹窗拦截回退）与悬停速览<br>2. `MailOverlay` 去毛玻璃并锚定到输入框上方（保留 `shell.overlay` 或显式 portal），`📌` 钉住，快捷键限定作用域<br>3. `/api/dsh-mail/email` 透出 `agent`（含 `tools_total`），面板实现双轨状态卡与只读档「对话内拟稿」降级<br>4. Session 过期有损可用：本地五大视图直达栏 + 只读检索指令 + 解除 `notifications` 的 session 门禁；`fresh` 先 `status.invalidate()` | `packages/dsh-mail/client.js`<br>`packages/dsh-mail/src/setup.mjs`<br>`packages/dsh-mail/src/commands.mjs`<br>`packages/dsh-mail/test/*.test.mjs` | **3.5 – 4.5 人日** |
| **Stage 3** | **P2（指令拼装器与跨端审批接力）** | 打造智能邮件副驾闭环 | 1. 快捷指令区范围筛选胶囊 + `【占位槽】`（明确不做自动选中）<br>2. `getDashboard` 增加 `approved_draft` / `priority_mail` 聚合；批准后 `focus` 刷新并浮现接力卡（投递能力取决于是否采用 A 方案暴露 `approval_request_id`）<br>3. `/zymail open <view>` 直达，别名与白名单常量 Host/Client 共用 | `packages/dsh-mail/client.js`<br>`packages/dsh-mail/src/setup.mjs`<br>`packages/dsh-mail/src/commands.mjs`<br>`src/webui/services/email-query.js`<br>`src/services/mail-draft-service.js`（仅 A 方案） | **4 – 5 人日** |

交付约束：

- **跨包协同**：`dsh-mail` 依赖 `zymail` 精确版本（当前 `1.18.11`）。Stage 3 触及 `src/` 即需两包协同发版，并保证 dsh-mail 对旧版 `zymail` 缺失 `agent` / `approved_draft` / `priority_mail` 时按 `null` 降级，不进入错误态。
- **策略散列**：任何 `src/` 改动后执行 `node scripts/generate-upgrade-policy.js` 重绑 `migration_bundle_hash` / `policy_hash`，不得手改或放宽窗口。
- **测试基线**：当前 `node --test packages/dsh-mail/test/` 为 144 passed；Stage 1 会修改 `setup.test.mjs` 的 `deepEqual` 与 `client-shape.test.mjs` 的徽标断言，属计划内变更。
- **文档门禁**：`node --test test/docs-structure.test.js` 目前因 `docs/.DS_Store` 失败（与本方案无关）；声称文档门禁通过前需先清理该文件。

## 5. 安全与架构边界自检（Invariants Check）

本方案所有交互与便利性增强均严格运行在既有安全护栏内：

- **不突破凭据与隐私边界**：不收集密码/2FA/Cookie/SID；`/api/dsh-mail/email` 仅返回计数与状态枚举，不返回邮件正文、主题、收件人或本机绝对路径。
- **不突破人类审批边界**：接力卡只向聊天框填入自然语言指令，由 Agent 调用 `zymail_send_draft`；客户端不批准、不静默发信。投递仍受 `approval_request_id` + `requested_actor` 双重校验。
- **不放宽 URL 校验**：`isLoopbackUrl` 维持严格（根路径、无 query/hash）；深链是第二层 `isViewUrl`，只接受固定枚举，且以服务端产出并已校验的根基址拼接。
- **不破坏无 DSH 用户体验**：改动收敛在 `packages/dsh-mail`；`src/webui/services/email-query.js` 只做向后兼容的统计新增，未安装或未启用 DSH 的用户零影响。
- **跨包版本可解释**：`dsh-mail` 钉 `zymail` 精确版本，Stage 3 的两包改动按版本窗口协同发版，旧版 `zymail` 缺字段时客户端降级为 `null` 而不是报错。

## 6. 与兄弟方案的取舍记录

本方案与 [2026-11-09-installation-and-dsh-mail-user-journey.md](2026-11-09-installation-and-dsh-mail-user-journey.md) 覆盖同一片区域，三处判断不同，取舍如下（实现时以本节为准，避免同一文件被两份方案要求改成两种样子）：

| 议题 | 兄弟方案主张 | 本方案取舍 |
|---|---|---|
| 新邮件语义 | 未读数变化不能证明「新邮件到达」，没有可靠到达事件就一律用「未读邮件」 | 保留 `hasNewArrival`，但收紧为「首次不置位、仅计数上升置位、仅该标志为真才展示横幅」；存量未读改用「待处理高优」卡片。局限已在 §3.2-8 标注 |
| 待办口吻 | 「所有未关闭待办」超出有界报告接口的保证范围 | 采纳：`promptAuditTodos` 等文案改为「梳理未完成待办并说明范围与截断」，不再承诺全量 |
| 草稿横幅主次 | 「审查草稿」改为「让 Agent 汇总草稿」，另给「打开草稿箱」 | 采纳其方向，但主次按本方案：用户目标是完成审批，故直达草稿箱为主、Agent 解读为次；两者都保留 |

兄弟方案中已确认的其余判断（`insertText` 缺 `span`、`?fresh=1` 未必绕过全部缓存、dashboard 把草稿查询异常返回 0）与本方案一致，实现时按 §2.3 / §3.2 的条款执行。
