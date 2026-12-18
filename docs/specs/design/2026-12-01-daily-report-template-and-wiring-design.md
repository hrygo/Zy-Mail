---
title: Daily Report Best-Practice Templates and Multi-Channel Wiring Design
date: 2026-12-01
status: reference
revision: r3 (finalized after 2 Goldfish review rounds)
---

# 日报最佳模板与多通道系统接线设计

## 状态

已完成全部三阶段实施与合并后复核优化并合入 `main`（阶段 1：PR #102 / Issue #88；阶段 2：PR #103 / Issue #90；阶段 3：PR #104 / Issue #92；复核优化：PR #105），当前作为多通道日报模板与接线架构的设计参考归档。

## 背景与问题

Zy-Mail 当前的本地邮件日报体系围绕 `agent-analysis-v2`（`contracts/agent-analysis-v2.schema.json`）构建，向四个消费面产出日报内容：会话正文（Agent Chat）、Obsidian Markdown 归档、飞书卡片 2.0（`feishu-card.json`）以及 WebUI 晨报抽屉（`webui/src/components/TodayDailyReportDrawer.tsx`）。

对照项目现网代码与外部最佳实践，当前实现存在四类结构性断点：

1. **会话模板未接入新主流程**：`skill/assets/daily-chat-report-template.md` 仅在 `skill/references/daily-legacy.md` 第 16 行被引用；当前主流程 `skill/references/daily.md` 第 4 步仅要求沿 `report_next_action` 交付中文正文，未绑定规范模板，导致不同宿主 Agent（Claude Code、DeepSeek Harness 等）的排版与字段完整度容易漂移。
2. **多通道信息层级割裂**：`src/artifacts/builders.js` 中，飞书卡片将 `📌 行动与建议` 置于 P0/P1/P2 邮件之后，且缺少 `connections`（跨信关联）；Obsidian Markdown 缺少独立的跨信关联与证据缺口总览区；而 WebUI 抽屉已具备结构化分诊、行动转化与跨信关联视图。
3. **模板资产双份维护与代码旁路**：`templates/email-digest.md` 与 `skill/assets/email-digest-template.md`（以及 `templates/email-digest-example.md` 与 `skill/assets/email-digest-example.md`）双份并存；`buildMarkdownArtifact()` 在 `dailyWorkflowPresentation=true`（`presentation_version === 1`）时通过硬编码分支覆盖章节标题与 P2 结构，与示例文件产生语义偏移。
4. **排序、风险提级与期限解析逻辑分散**：`attentionRank`、`renderDeadline`、`dailyMessageFlags` 仅作为局部函数存在于 `src/artifacts/builders.js`，且现网 `PRIORITY_RANK = { high: 0, medium: 1, low: 2 }` 与 `agent-analysis-v2.schema.json` 的 `high / normal / low` 枚举错配，导致 `normal` 优先级排序异常；同时上述逻辑未与 WebUI 抽屉共享同一口径。

### 外部最佳实践依据

结合高管晨报、AI 邮件摘要与多端卡片/笔记工具的行业实践，提炼以下四条核心原则并映射到 `agent-analysis-v2` 契约：

- **倒金字塔与「3 秒看懂」**：晨报应以一句话总览与核心负载计数开篇，优先突出 3–5 项最紧迫的行动、决策与截止风险，每条聚焦「来源 + 事项/影响 + 期限 + 下一步」，避免退化为冗长背景汇报（[Otto Executive Daily Briefing](https://www.ottohq.app/blog/executive-daily-briefing)、[Confidence Playbook](https://www.confidenceplaybook.org/blog/executive-email-communication-best-practices-that-get-read)）。
- **三层优先级阅读路径与渐进压缩**：按「需要处理（P0）/ 值得关注（P1）/ 仅供知悉（P2）」分层并结合色标与结构标记；P0 详述事实与行动，P1 提炼影响，P2 折叠压缩，且每条结论均保留原始邮件/附件溯源引用（[OpenDesign Daily Email Digest](https://open-design.ai/showcase/daily-email-digest-design/)、[Teamo AI Inbox Briefing](https://www.teamazing.com/teamo-ai/templates/inbox-briefing/)）。
- **飞书卡片结构化与预算内降级**：卡片强调清晰排版、克制间距与确定性折叠，在飞书单卡体积限制内优先保留高优行动与风险信号（[Feishu Card Overview](https://open.feishu.cn/document/uAjLw4CM/ukzMukzMukzM/feishu-cards/feishu-card-overview)、[Message Card Design Specifications](https://open.feishu.cn/document/tools-and-resources/design-specification/message-card-design-specifications)）。
- **Obsidian 轻量固定结构与可查询元数据**：笔记固定为 1 个摘要 Callout 加 5 个稳定正文板块、精简可被 Dataview 查询的 YAML Frontmatter 字段，并采用兼容 Tasks 插件与 Callout 的简洁语法（[ObsiBrain Daily Notes](https://www.obsibrain.com/blog/obsidian-daily-notes-documentation/)、[Lifestack Obsidian Daily Notes Template](https://lifestack.ai/blog/obsidian-daily-notes-template)）。

## 目标

1. 建立**单一中间视图模型（Canonical View-Model）**及无 `briefing` 依赖的共享投影子函数，使会话、Obsidian Markdown、飞书卡片 2.0 与 WebUI 晨报抽屉共享完全一致的排序、风险提级、期限冲突解析与证据缺口聚合规则。
2. 制定四通道最佳日报模板，落实「总览与信号头 → 行动与风险置顶 → P0/P1 分诊 → 跨信关联 → P2 压缩」的倒金字塔信息层级。
3. 通过 `presentation_version: 2` 与**版本分离模板文件**实现严格向后兼容，确保 `patrol` 流水线与所有既有 `v0/v1` 历史 run 的本地核验、对账、哈希校验与现网测试套件字节级不变。
4. 建立 `templates/` 到 `skill/assets/` 的明确单源同步守卫，并补齐 `skill/references/daily.md` 到会话日报模板的正式接线。

## 非目标

- 不修改 `contracts/agent-analysis-v2.schema.json` 的必填结构，不要求模型提交新的分析字段。
- 不修改 `makeDailyWorkflowReport()` 存盘生成的 `report-v2.json` 结构与 `slot.report_hash` 哈希算法。
- 不新增 SQLite 表结构或数据库迁移（继续复用 `daily_reports` 与 `daily_report_emails`）。
- 不改变 `sent_unverified`、证据签名回执、审批哈希（`delivery_authorization_hash`）与游标推进语义。
- 不对 `patrol` 流水线或历史已完成 run 重新生成、覆写已归档产物。

## 核心架构：统一中间视图模型（Canonical View-Model）

新增纯函数模块 `src/artifacts/daily-view-model.js`，拆分两层导出（全部为无副作用纯函数，不原地修改输入数组或对象）：

1. **无 `briefing` 依赖的共享投影子函数**（同时供 `buildDailyReportViewModel()`、`daily-workflow` 报告读取投影、`daily-report-store.js::getHydratedDailyReport()` 复用）：
   - `computeReportSignals({ messages = [], actions = [] })` → 返回 `{ risk_count, action_create_count, action_relate_count, action_suggest_count, action_needs_evidence_count, gap_count }`（其中 `risk_count` 统计 `typeof m.risk === "string" && m.risk.trim().length > 0` 的邮件数；`gap_count` 统计 `Array.isArray(m.evidence_gaps) && m.evidence_gaps.length > 0` 的邮件数；现网 `report-v2.json` 的 `priorities` 与 `other_messages` 均完整保留 `risk` 与 `evidence_gaps`，拼接 `[...priorities, ...other_messages]` 即可直接计算）。
   - `sortDailyActions(actions = [], { levelByMessageId = new Map() } = {})` → 接收 `Map` 实例（缺省时回退读取每条 action 自身的 `level` 或 `"P2"`），返回**全新排序后的浅拷贝数组**，完整保留条目上已水合的 `email_live`、`live_action` 与原始 `index` 字段。
   - `extractPromotedP2Risks(messages = [])` → 返回满足 `m.level === "P2" && typeof m.risk === "string" && m.risk.trim().length > 0` 的条目列表（按 `mail_index` 升序）。
   - `normalizeConnections(connections = [], { mailIndexByMessageId = new Map() } = {})` → 返回归一化后的有效关联数组。
   - `resolveDeadlineDisplay(action)` → 在**单条 `action.deadline_sources` 作用域内**解析期限与多口径冲突。
2. **完整视图模型构建器**：`buildDailyReportViewModel({ briefing, analysis, context, evidence, batchSeq = 1 })`，专供 `presentation_version: 2` 下的 `buildMarkdownArtifact()` 与 `buildFeishuEnvelope()` 消费。

### 1. 契约字段到视图模型归一化规则

| 最佳实践维度 | `agent-analysis-v2` 字段 | 视图模型归一化规则 |
| --- | --- | --- |
| 一句话总览与负载预览 | `summary`、`counts` | 生成 `headline`（非空裁剪）与 `meta.signals`（由 `computeReportSignals()` 计算） |
| 行动优先与责任闭环 | `actions[].disposition`、`responsibility`、`outcome`、`priority` | 按 `create → relate → suggest → needs_evidence` 分桶排序；未知 `disposition` 兜底归入 `suggest`；格式化「本人执行/协调 + 可核验成果 + 依据」 |
| 期限解析与冲突检测 | `deadline`、`deadline_sources[]` | 1. **格式与日历校验**：仅接受真实日历合法的 `YYYY-MM-DD`（拒绝 `2026-02-30` 等非法日期）；若输入为 ISO-8601 时间戳则转换为 `Asia/Shanghai` 的 `YYYY-MM-DD`；空值或无法解析文本置 `null`（排序 nulls-last）。<br>2. **冲突作用域**：严格限定在**单条 `action.deadline_sources` 内部**按 `[source.role, source.applies_to]` 分组检测（跳过 `role` 与 `applies_to` 皆空的条目），绝不跨无关邮件误报；同组出现多个不同日期时输出「期限冲突，建议先按最早日期准备并确认」。 |
| P2 隐性风险提级 | `messages[].risk` | 仅当 `level === "P2" && typeof message.risk === "string" && message.risk.trim().length > 0` 时设置 `promoted_from_p2: true` 进入 `urgent_radar`（排布在 P0/P1 紧急项之后）；该邮件**仍保留在 `groups.P2` 且 `counts.p2` 不变**，不重复计入总邮件数 |
| 跨信上下文归一化 | `connections[]` | 兼容开放对象结构：标题取首个非空 `topic / title / theme / label`，说明取 `description / summary / reason / relation / note / detail / insight`，关联邮件序号合并 `mail_indexes / email_ids / mails / emails`（支持经 `mailIndexByMessageId` 反查）并去重升序；无有效文本且无有效邮件序号的空条目自动过滤 |
| 发件人 `from` 来源 | `briefing.emails[].from` / SQLite `email_live` | `buildDailyReportViewModel()` 从 `briefing.emails` 按 `message_id` 取 `from`（缺省 `"未知"`）；`getHydratedDailyReport()` 从 SQLite `email_live?.from_name || email_live?.from_addr || "未知"` 取值，不依赖修改 `report-v2.json` |

### 2. View-Model 字段 × 四通道呈现矩阵

| View-Model 字段 | 模板 A（会话日报） | 模板 B（Obsidian Markdown） | 模板 C（飞书卡片 2.0） | 模板 D（WebUI 晨报抽屉） |
| --- | --- | --- | --- | --- |
| `headline` + `meta.signals` | 顶部 `> 总览` + `> 范围` 信号行 | `[!summary]` Callout + Frontmatter 信号键 | 顶部计数与信号条 + 摘要块 | 总览卡摘要 + `风险 N` / `缺口 N` 徽章 |
| `urgent_radar`（含 P2 风险提级） | 「优先跟进（含风险提级）」置顶列表 | 在 P0 详述，P2 表格行首标 `⚠️` 提示 | 合并入首位「📌 行动与风险置顶」区 | 重点分诊区顶部「P2 风险提级」提示条 |
| `actions`（4 类分桶） | 「行动与待核实」按 4 类分组呈现 | 「📌 行动与待核实」：`create` 用 Tasks 复选框，其余用普通列表 | 首位「📌 行动与风险置顶」（优先 `create`/`relate`/冲突项） | 「行动与建议转化」区按统一 comparator 排序 |
| `groups.P0` / `groups.P1` | P0 入「优先跟进」，P1 入「其余重点」 | 独立 `🔴 P0` 与 `🟡 P1` 章节（含 Callout） | `🔴 P0`（上限 15）与 `🟡 P1`（上限 10）单行列表 | 「重点邮件分诊」卡片列表 |
| `connections` | 「其余重点与跨信关联」子项 | 独立 `🔗 跨信关联` 章节（空则省略） | 独立 `🔗 跨信关联` 块（上限 3，空则省略） | 既有「跨信关联」区 |
| `evidence_gaps` | 汇总在「行动与待核实 → 证据缺口」 | 随对应邮件 `[!warning] 证据缺口` Callout + Frontmatter `gap_count` | 随对应邮件 `证据待核` 标记 + 顶部 `🔍 缺口 N` | 随对应卡片 `待核材料` 行 + 顶部 `证据缺口 N` 徽章 |
| `groups.P2` | 「低优邮件归纳」1–3 行摘要 | `⚪ P2 仅供知悉` 紧凑 Markdown 表格 | `⚪ P2` 压缩至 3 条或单行计数 | 既有折叠区 `<details>` |

### 3. 确定性排序与 `PRIORITY_RANK` 历史缺陷修复

- **邮件组内排序**：`attentionRank(message)` 升序（`0`: 非空 `risk`；`1`: 非空 `evidence_gaps` 或 `action_state === "unknown"`；`2`: 常规）→ `mail_index` 升序。
- **固定枚举权重映射**：
  - `LEVEL_RANK = Object.freeze({ P0: 0, P1: 1, P2: 2 })`（未知兜底 `9`）
  - `DISPOSITION_RANK = Object.freeze({ create: 0, relate: 1, suggest: 2, needs_evidence: 3 })`（未知兜底 `9`）
  - `PRIORITY_RANK_V2 = Object.freeze({ high: 0, normal: 1, medium: 1, low: 2 })`（未知兜底 `9`；`v0/v1` 分支保留现网旧 `PRIORITY_RANK` 不调用 `sortDailyActions()`，保障历史字节级兼容）
- **行动 6 级确定性比较器（`sortDailyActions`）**：
  1. `level`（`LEVEL_RANK`）
  2. `disposition`（`DISPOSITION_RANK`）
  3. `priority`（`PRIORITY_RANK_V2`）
  4. `deadline`（合法 `YYYY-MM-DD` 按字典序升序；`null` 恒定置后 nulls-last）
  5. `mail_index` 升序（缺省按 `Number.MAX_SAFE_INTEGER` 置后）
  6. 原始数组索引升序（稳定兜底 tie-breaker）

### 4. 全运行场景契约（空窗口 / 多批续跑 / `report_only` / `patrol`）

| 场景 | View-Model 与产物行为 | 四通道输出约定 |
| --- | --- | --- |
| **空窗口（`emails.length === 0`）** | 上游短路：跳过 `buildDailyReportViewModel()`；`buildMarkdownArtifact()` 与 `buildFeishuEnvelope()` 维持返回 `null`；不进入 `stageArtifacts()`；`getHydratedDailyReport()` 返回全 0 `signals` 与空 `promoted_p2_risks: []` | 仅会话通道按 `daily-chat-report-template.md`「已确认空窗口」输出；WebUI 正常展示空态 |
| **单批（`batch_seq === 1`）** | 正常构建 `v2` 视图模型与产物 | 会话与飞书标题省略批次号；Markdown `batch_seq: 1` |
| **多批续跑（`after_run_id` 非空，`batch_seq > 1`）** | `slot.delivery.batch_seq` 在首次初始化 `slot.delivery` 时按 `run_id` 从 `daily_reports` 查得并封存；Markdown 文件名继续追加 `--${start_exclusive}-${end_inclusive}.md`（生成独立文件，不覆盖同日旧批） | 会话标题追加 `（第 N 批）`；飞书副标题为 `YYYY-MM-DD · 第 N 批 · 共 M 封`；WebUI 历史下拉框按 `batch_seq` 区分 |
| **`report_only` 模式** | 不进入 `stageArtifacts()`，不生成 Obsidian/飞书外部产物；本地报告写入 `report-v2.json` 与 SQLite `daily_reports`（`delivery_status = 'local_ready'`） | 会话通道按模板 A 输出，末尾「交付状态」明确写「仅本地验收完成，未触发外部交付」 |
| **`patrol` 流水线** | `presentationVersion >= 2` 严格限定仅在 `briefing.pipeline === 'daily'` 生效；`patrol` 强制锁定 `presentationVersion = 0`，不进入 `daily-view-model.js` | 飞书卡片保持现网 `📬 邮件巡逻` 标题与既有结构，零回归影响 |

## 四通道最佳日报模板规范

### 模板 A：会话日报模板（`skill/assets/daily-chat-report-template.md` v2）

保留「非空窗口 / 已确认空窗口 / 确实阻塞」三态，采用倒金字塔阅读顺序；无内容的可选小节直接省略。

**`presentation_hints` 轻量投影与 `maxBytes` 预算契约**：
- 为避免宿主 LLM 手工重算计数与排序，`daily-workflow.js` 在 `read --section report`（仅首页 `offset === 0`）与 `finish` 的返回投影中实时附带只读 `presentation_hints`（**不写入 `report-v2.json`、不影响 `slot.report_hash`**）。
- **轻量数据结构**（禁止复制正文或行动对象）：
  ```json
  {
    "signals": { "risk_count": 2, "action_create_count": 2, "action_relate_count": 0, "action_suggest_count": 1, "action_needs_evidence_count": 0, "gap_count": 1 },
    "promoted_p2_indexes": [132],
    "action_order_indexes": [1, 0, 2]
  }
  ```
- **预算兜底**：`presentation_hints` 纳入 `projectDailyWorkflowReport` / `pageDailyWorkflowReport` 的 `measure()` 与 `ensureBudget()` 统一字节计量；若因极小 `maxBytes` 导致附带 `presentation_hints` 触发预算不足，优先整体省略 `presentation_hints` 并置 `presentation_hints_omitted: true`，确保永不撑爆 `ensureBudget()`。

```markdown
## ZyMail 邮件日报｜{{DATE}}{{BATCH_SUFFIX}}

> **总览**：{{HEADLINE}}
> **范围**：共 {{TOTAL}} 封（P0 {{P0}} · P1 {{P1}} · P2 {{P2}}）｜风险 {{RISK_COUNT}} · 拟建待办 {{CREATE_COUNT}} · 证据缺口 {{GAP_COUNT}}

### 优先跟进（含风险提级）

- **{{主题}}（{{优先级}} · 邮件 #{{MAIL_INDEX}}）**：{{发件人}}。{{核心事实与影响}}；**期限**：{{期限或冲突提示}}；**下一步**：{{具体行动}}。

### 行动与待核实

- **已建/拟建待办**：{{描述}}｜{{本人执行/协调}}｜成果：{{outcome}}｜截止：{{deadline}}（依据 {{refs}}）
- **关联已有待办**：{{描述}} → 待办 #{{action_id}}（v{{version}}）
- **建议跟进**：{{描述}}（邮件 #{{MAIL_INDEX}}）
- **证据缺口**：{{邮件/附件与缺失原因，及对结论的影响}}

### 其余重点与跨信关联

- **{{主题}}（P1 · 邮件 #{{MAIL_INDEX}}）**：{{关键事实与影响}}
- **跨信关联**：{{关联主题}}（涉及邮件 {{MAIL_INDEXES}}）

### 低优邮件归纳（P2 · {{P2}} 封）

- {{按主题合并的一句话摘要；无实质风险时控制在 1–3 行}}

**交付状态**：{{本地核验结果及实际外部交付状态；sent_unverified 固定写为「飞书已接受卡片发送，送达未确认」}}
```

### 模板 B：Obsidian Markdown 归档模板（新增 `templates/email-digest-v2.md`）

**版本隔离策略**：原 `templates/email-digest.md` 保持冻结不变，专供 `v0/v1`；新增 `templates/email-digest-v2.md` 作为 `presentation_version: 2` 的唯一编辑源（同步镜像至 `skill/assets/email-digest-template-v2.md`）。

**增量兼容 Frontmatter**：保留全部旧顶层键（含 `email_ids` 列表与全部顶层标量键，确保 `scripts/pipeline/obsidian-writer.js` 与 `markdownRunId()` 零破坏兼容），增量追加 `template_version`、`batch_seq` 与 3 个信号统计键；正文结构为 **1 个摘要 Callout（`[!summary]`）+ 5 个固定正文板块**：

```markdown
---
type: email-digest
template_version: 2
date: {{DATE}}
pipeline: daily
run_id: {{RUN_ID}}
batch_seq: {{BATCH_SEQ}}
source: local-db
index_start: {{INDEX_START}}
index_end: {{INDEX_END}}
email_ids: [{{EMAIL_IDS}}]
total: {{TOTAL}}
p0: {{P0}}
p1: {{P1}}
p2: {{P2}}
risk_count: {{RISK_COUNT}}
action_count: {{ACTION_COUNT}}
gap_count: {{GAP_COUNT}}
depth: {{DEPTH}}
tags:
  - 邮件
  - 邮件/日报
---

> [!summary] {{DATE}} 共 {{TOTAL}} 封（🔴 {{P0}} · 🟡 {{P1}} · ⚪ {{P2}}）— {{HEADLINE}}

{{ACTIONS_SECTION}}
{{P0_SECTION}}
{{P1_SECTION}}
{{CONNECTIONS_SECTION}}
{{P2_SECTION}}
```

各板块与转义规范：
- `ACTIONS_SECTION`（`## 📌 行动与待核实`）：
  - `create` 类渲染为 Tasks 插件兼容单行复选框：`- [ ] {{PRIORITY_ICON}} {{DESCRIPTION}}{{DEADLINE_TAG}} — 邮件 #{{MAIL_INDEX}} · 本人{{执行/协调}} · 成果：{{OUTCOME}}（依据：{{REFS}}）`。优先级符号映射固定为 `high -> ⏫`、`normal/medium -> 🔼`、`low -> 无符号`；有效 `deadline` 渲染为 ` 📅 YYYY-MM-DD`，缺失或冲突时省略 `📅` 并在尾部注明「期限待确认」或冲突建议；行动描述与成果中的 `\r`/`\n` 均压缩为单个空格，防止破坏 Obsidian Tasks 单行解析。
  - `relate / suggest / needs_evidence` 类渲染为普通列表项，避免误入 Tasks 待办查询。
- `P0_SECTION`（`## 🔴 P0 优先处理`）：每封采用 `### {{SUBJECT}}（邮件 #{{MAIL_INDEX}}）`，含发件人、日期、事实要点、`> [!note] 解读与下一步`，按需追加 `> [!danger] 风险提示` 与 `> [!warning] 证据缺口`。
- `P1_SECTION`（`## 🟡 P1 值得关注`）：展示发件人、日期、首条关键事实与 `> [!tip] 解读`，仅在存在风险或证据缺口时追加对应 Callout。
- `CONNECTIONS_SECTION`（`## 🔗 跨信关联`）：存在有效归一化关联时渲染；为空时整节省略。
- `P2_SECTION`（`## ⚪ P2 仅供知悉`）：紧凑 Markdown 表格（`| # | 邮件 | 主题 | 发件人 | 简评 / 风险标记 |`），含风险的 P2 行首加 `⚠️`；所有单元格文本经 `markdownTableCell()` 转义（将 `|` 替换为 `\|`、换行压缩为空格）。

### 模板 C：飞书卡片 2.0 模板（`buildFeishuEnvelope` v2）

严格限定 `briefing.pipeline === 'daily'` 且 `presentationVersion === 2` 时启用；沿用 Card JSON 2.0（`schema: "2.0"`）、头部色标 `cardColor(counts)` 与 `DAILY_CARD_CONTENT_BYTES = 24_000` UTF-8 字节硬上限：

1. **Header**：`title` 为 `📬 邮件日报`；`subtitle` 在 `batchSeq > 1` 时为 `{{DATE}} · 第 {{BATCH_SEQ}} 批 · 共 {{TOTAL}} 封`，单批为 `{{DATE}} · 共 {{TOTAL}} 封`。
2. **摘要与信号条**：第一块展示 `🔴 {{P0}}  🟡 {{P1}}  ⚪ {{P2}}` 与非零信号徽标（`⚠️ 风险 N · 📌 拟建待办 N · 🔍 缺口 N`）；第二块展示 `headline`（初始上限 360 Unicode 码点）。
3. **📌 行动与风险置顶**（移至首位，上限 8 条）：合并展示 `actions` 与 `urgent_radar` 中的 P2 风险提级项，**内部严格按 `discardRank` 升序排列**。
4. **🔴 P0 优先处理（上限 15 条）/ 🟡 P1 值得关注（上限 10 条）**：每封 1 行，内部按 `discardRank` 升序排列。
5. **🔗 跨信关联（如有，上限 3 条）**：空则省略。
6. **⚪ P2 仅供知悉**：默认最多 3 条代表主题 + 折叠计数；若全为常规通知且数量 > 5，直接压缩为单行计数提示。
7. **底部 WebUI 引导块**：仅当存在非空 `briefing.run_id` 时渲染 `完整原文、证据回执与一键待办转化，请查看本机 WebUI 晨报（run: \`{{RUN_ID}}\`）。`；无 `run_id` 时省略该块。

#### 完整 `feishu-envelope-v2` 卡片 JSON 样例（`presentation_version: 2`）

```json
{
  "schema_version": 2,
  "pipeline": "daily",
  "run_id": "daily-wf-20261201-01",
  "source": "agent-analysis",
  "counts": {
    "total": 13,
    "p0": 3,
    "p1": 7,
    "p2": 3
  },
  "summary": "数据安全制度修订与行业技术调研需在明日截止前反馈，另有 1 封 P2 邮件存在合规口径风险。",
  "card": {
    "schema": "2.0",
    "header": {
      "template": "orange",
      "title": {
        "tag": "plain_text",
        "content": "📬 邮件日报"
      },
      "subtitle": {
        "tag": "plain_text",
        "content": "2026-12-01 · 共 13 封"
      }
    },
    "body": {
      "elements": [
        {
          "tag": "div",
          "text": {
            "tag": "lark_md",
            "content": "🔴 **13 封** · 🔴 3  🟡 7  ⚪ 3｜⚠️ 风险 2 · 📌 拟建待办 2 · 🔍 缺口 1"
          }
        },
        {
          "tag": "div",
          "text": {
            "tag": "lark_md",
            "content": "数据安全制度修订与行业技术调研需在明日截止前反馈，另有 1 封 P2 邮件存在合规口径风险。"
          }
        },
        {
          "tag": "hr"
        },
        {
          "tag": "div",
          "text": {
            "tag": "lark_md",
            "content": "**📌 行动与风险置顶 (4)**\n- 拟新增待办 · 提交行业技术能力调研问卷 · 邮件 123 · 本人执行（依据 mail:123） · 期限冲突，建议先按 2026-12-02 准备并确认 · 2026-12-02 内部收集（部门汇总 · mail:123） · 2026-12-04 对外截止（监管报送 · attachment:88）\n- 拟新增待办 · 反馈《数据安全管理办法》修订意见 · 邮件 121 · 本人协调（依据 mail:121） · 截止 2026-12-02 · 成果 汇总并提交部门修订意见\n- ⚠️ 风险提级（P2 · 邮件 132）· 重新收集服务器需求 · 风险 配置名录变更可能影响本季度合规台账\n- 建议 · 跟进企业级技术平台预算评审结论 · 邮件 125 · 责任待确认 · 期限待确认"
          }
        },
        {
          "tag": "hr"
        },
        {
          "tag": "div",
          "text": {
            "tag": "lark_md",
            "content": "**🔴 P0 优先处理 (3)**\n🔴 **关于对《数据安全管理办法》等制度征求意见的通知** — 风险 存量训练数据尚未分级标注 · 涉及数据分级细则与跨境传输规则，需安排同事C牵头排查\n🔴 **行业技术能力调研问卷（征求意见稿）** — 证据待核 attachment:89（ocr_required） · 监管机构下发，需同事C配合提供资源数据\n🔴 **关于开展内部阵地风险自查自纠工作的通知** — 常规内部自查工作，建议安排同事D牵头"
          }
        },
        {
          "tag": "hr"
        },
        {
          "tag": "div",
          "text": {
            "tag": "lark_md",
            "content": "**🟡 P1 值得关注 (7)**\n🟡 **【请审核】企业级技术平台项目** — 预算评审公开招标，与本团队规划直接相关\n🟡 **2026 技术峰会参会报告** — 参会收获分享，关注与部门试点方向一致的内容\n…其余 5 封已折叠，详见本机 WebUI 晨报"
          }
        },
        {
          "tag": "hr"
        },
        {
          "tag": "div",
          "text": {
            "tag": "lark_md",
            "content": "**🔗 跨信关联 (1)**\n- **数据合规与资源台账**：邮件 121、123、132 均涉及集群数据与资源清单口径，建议合并核对一次"
          }
        },
        {
          "tag": "hr"
        },
        {
          "tag": "div",
          "text": {
            "tag": "lark_md",
            "content": "**⚪ P2 仅供知悉 (3)**\n⚪ **重新收集服务器需求** — ⚠️ 风险 已提级至顶部\n⚪ **网络链路切换变更评审会议纪要** — 网络变更，与本部门无直接关系\n⚪ **项目群值班人员信息报送** — 常规值班安排"
          }
        },
        {
          "tag": "hr"
        },
        {
          "tag": "div",
          "text": {
            "tag": "lark_md",
            "content": "完整原文、证据回执与一键待办转化，请查看本机 WebUI 晨报（run: `daily-wf-20261201-01`）。"
          }
        }
      ]
    }
  }
}
```

#### 24 KB 折叠边界、有序不变量与 `discardRank` 精确分值表

沿用 `src/artifacts/builders.js` 的 **UTF-8 字节**预算度量口径：

```js
const DAILY_CARD_CONTENT_BYTES = 24_000;
const contentBytes = () => Buffer.byteLength(JSON.stringify({ content: JSON.stringify(card) }), 'utf8');
```

**1. 精确整数 `discardRank` 分值表（数值越大越优先淘汰，因此 section 内按 `discardRank` 升序排列即高优项居前）**

| 区块与条目类别 | 精确分值 | 折叠优先级 |
| --- | --- | --- |
| P2 常规项（无风险/缺口） | `60` | 第 1 |
| 跨信关联（`connections`） | `50` | 第 2 |
| P1 常规项（无风险/缺口） | `40` | 第 3 |
| 行动区 `suggest` / `needs_evidence` 项 | `35` | 第 4 |
| P2 含证据缺口或 `action_state=unknown` 项 | `30` | 第 5 |
| P1 含证据缺口或 `action_state=unknown` 项 | `25` | 第 6 |
| P0 常规项（无风险/缺口） | `20` | 第 7 |
| 行动区非高优 `create` / `relate` 项 | `15` | 第 8 |
| P0 含证据缺口或 `action_state=unknown` 项 | `12` | 第 9 |
| 行动区 P2 风险提级项（`promoted_from_p2: true`） | `8` | 第 10 |
| 行动区高优 `create` / `relate`（无期限冲突） | `5` | 第 11 |
| P0 含风险项 | `3` | 第 12 |
| 行动区期限冲突 `create` 项 | `0` | 最后折叠（核心保底） |

**2. Section 内部有序不变量与三阶段确定性折叠循环**

- **有序不变量**：每个非空 section 的 `rows` 在进入 `limitDailyCard()` 前**必须按其条目 `discardRank` 升序排列**（同分值按 `sortDailyActions` 或 `mail_index` 升序保持展示顺序），确保 `rows[visible - 1]` 恒为该区当前最不重要的一行。原本为空的 section 不加入 `sections` 数组，避免渲染空标题。
- **确定性 tie-breaker**：多个候选 section 的末行 `discardRank` 并列最大时，按 **section 在卡片中的逆序**（靠后的区先折叠）确定性裁决。
- **三阶段降级循环**：
  1. **阶段 A（保留各区首条）**：当 `contentBytes() > 24_000` 时，在 `visible > 1` 的区块中选出末行 `discardRank` 最大者将 `visible -= 1`，刷新该区折叠尾注（纳入重算）。
  2. **阶段 B（退化为计数摘要）**：若仍超限，在 `visible > 0` 的区块中按同规则减至 `0`，保留标题与折叠统计行（注明隐藏的风险/缺口数）。
  3. **阶段 C（兜底截断、低优标题裁剪与硬保护）**：若全部区块 `visible === 0` 仍超 `24_000` 字节，先按 Unicode 码点截断顶部 `headline`（`Array.from(headline).slice(0, 120).join('') + '…'`）并重算；若仍超限，按 `discardRank` 从高到低依次移除 `visible === 0` 的低优非核心区块（P2 → 跨信关联 → P1）及其分隔线；若仍超限，则维持现网防御行为抛出 `Daily card metadata exceeds the Feishu request budget`。

### 模板 D：WebUI 晨报抽屉（`TodayDailyReportDrawer.tsx`）增量对齐

- 更新 `webui/src/types.ts` 中的 `DailyReportDetail`，新增可选字段 `signals?: DailyReportSignals` 与 `promoted_p2_risks?: DailyReportPriorityItem[]`（前端对缺省历史记录做安全空态兜底，不显示 `0` 徽章）。
- **`getHydratedDailyReport()` 执行顺序约束**：先从 `payload_json` 解析 `actions`，为每条绑定**原始数组下标 `index`** 与水合后的 `email_live` / `live_action`，**然后再调用纯函数 `sortDailyActions()`** 排序；这样 WebUI 的 `adopt:${action.index}` 与 React key 始终指向稳定条目，杜绝排序后下标错位。前端直接消费后端排序结果，不再重复排序。
- 在总览卡统计条展示非零 `风险 N` 与 `证据缺口 N` 徽章；在「重点邮件分诊」区顶部展示「P2 风险提级」提示条（支持一键查看原邮件）。

## 系统接线设计

### 1. 端到端数据流

```text
briefing-v2 + agent-analysis-v2 + context + evidence
        │
        ├──► src/artifacts/daily-view-model.js (v2 纯函数层)
        │      ├─ buildDailyReportViewModel(batchSeq) ──► builders.js (v2)
        │      │    ├─ templates/email-digest-v2.md ──► obsidian-writer.js ──► Obsidian 归档
        │      │    └─ feishu-card.json (Card 2.0)  ──► lark-cli 推送
        │      └─ 共享无 briefing 投影子函数
        │           ├─ daily-report-store.js::getHydratedDailyReport() ──► WebUI 抽屉 (直通 API)
        │           └─ daily-workflow.js 读报告首页投影 (轻量 presentation_hints) ──► daily.md + daily-chat-report-template.md
        │
        ├──► src/services/daily-workflow-report.js (保持 report-v2.json 与 slot.report_hash 100% 不变)
        │
        └──► src/artifacts/consistency.js + src/services/daily-verification.js
               └─ 校验 manifest / analysis_hash / markdownRunId / feishu-envelope-v2 / action-items-v1
```

### 2. `resolvePresentationVersion` 与 `template` 参数优先级矩阵

`buildMarkdownArtifact()` 将 `template` 参数默认值改为 `template = undefined`（保留 `DEFAULT_TEMPLATE` 导出作为 `DEFAULT_TEMPLATE_V1` 别名）：
- **显式模板优先**：若调用方显式传入非空 `template` 字符串，始终优先使用调用方模板；仅当 `template == null` 时由 `resolvePresentationVersion()` 决定选用 `DEFAULT_TEMPLATE_V2`（`version === 2`）还是 `DEFAULT_TEMPLATE_V1`（`version <= 1`）。

`resolvePresentationVersion({ pipeline, dailyWorkflowPresentation, presentationVersion })` 解析规则（对 `null`、非整数或越界数值一律按缺省回退，绝不隐式升级存量 slot）：

| `pipeline` | `presentationVersion` | `dailyWorkflowPresentation` | 实际执行版本 | 模板与行为 |
| --- | --- | --- | --- | --- |
| `'patrol'` | 任意 | 任意 | `0` | 锁定现网 `patrol` 渲染（`📬 邮件巡逻` + `templates/email-digest.md`） |
| `'daily'` | `2`（严格整数） | 任意 | `2` | 启用 `daily-view-model.js` + `templates/email-digest-v2.md` + 飞书卡片 v2 |
| `'daily'` | `1`（严格整数） | 任意 | `1` | 维持现网 `v1` 渲染 + `templates/email-digest.md`（字节级不变） |
| `'daily'` | `undefined / null / 非法值` | `true` | `1` | 兼容现网传入 `dailyWorkflowPresentation: true` 的调用方与测试 |
| `'daily'` | `undefined / null / 0 / 非法值` | `false / undefined` | `0` | 兼容存量无 `presentation_version` 的历史 slot、遗留 `run-all.js` 与旧单测（字节级不变） |

### 3. `batch_seq` 精确查询与封存时序

现网 `finishConfiguredDaily()`（`src/services/daily-workflow-delivery.js`）在调用 `stageArtifacts()` 之前执行 `if (!explicitReconcile) prepareReport()`（其中 `upsertDailyReport()` 对同一 `run_id` 采用 `ON CONFLICT(run_id) DO UPDATE` 幂等落库并确定唯一 `batch_seq`）；当 `explicitReconcile === true && !slot.delivery` 时现网已直接抛出 `DAILY_RUN_EXPIRED`。接线规则如下：

1. 首次创建 `slot.delivery` 时，通过精确主键查询 `SELECT batch_seq FROM daily_reports WHERE run_id = ?` 获取当前 run 的 `batch_seq`（严禁按日期 `COUNT(*)`；仅在 `daily_reports` 表不存在的轻量单测环境中回退 `1`），与 `presentation_version: 2` 一同持久化封存入 `slot.delivery.batch_seq`。
2. `stageArtifacts()` 始终读取 `slot.delivery.batch_seq ?? 1` 与 `slot.delivery.presentation_version` 传入 `builders.js`，彻底保证首次构建、崩溃重试与对账核验的字节级确定性。
3. 会话通道（模板 A）与 WebUI（模板 D）同样从 `daily_reports` 按 `run_id` 读取同一 `batch_seq`，确保四通道批次号完全一致。

### 4. 逐模块接线清单

| 模块 / 文件 | 接线职责 | 关键变更点 | 兼容与安全边界 |
| --- | --- | --- | --- |
| `src/artifacts/daily-view-model.js`（新增） | 统一视图模型与共享投影 | 导出 `buildDailyReportViewModel()` 及 5 个无 `briefing` 依赖的共享纯函数；修复 v2 `PRIORITY_RANK_V2` | 纯函数无 I/O；不改变 `counts` 与原分级 |
| `src/artifacts/builders.js` | Markdown 与飞书卡片构建 | 保留 `DEFAULT_TEMPLATE` / `DEFAULT_TEMPLATE_V1`（`templates/email-digest.md`），新增 `DEFAULT_TEMPLATE_V2`（`templates/email-digest-v2.md`）；`template = undefined` 显式优先；按 `resolvePresentationVersion()` 分流 | `v0/v1` 与 `patrol` 保持字节级不变 |
| `src/services/daily-workflow-delivery.js` | 交付编排与版本/批次封存 | 新建 `slot.delivery` 时按 `run_id` 查 `daily_reports` 封存 `batch_seq` 与 `presentation_version: 2`；`stageArtifacts()` 透传 `presentationVersion` 与 `batchSeq` | 历史 `v1`（及无 `presentation_version`）slot 重试/对账走原分支 |
| `src/services/daily-workflow-state.js` | Slot 状态读写 | 兼容持久化 `slot.delivery.batch_seq` 与 `presentation_version: 2` | 存量磁盘 slot 缺省字段安全回退 |
| `src/services/daily-workflow.js` | 工作流主入口与报告读取 | `read --section report`（首页）与 `finish` 附带轻量 `presentation_hints` 并纳入 `ensureBudget()` 计量（不落盘、不改 `slot.report_hash`） | `report-v2.json` 与 `slot.report_hash` 零变更 |
| `src/services/daily-workflow-report.js` | 本地报告生成与分页 | **保持存盘结构不变**，仅在首页投影钩子中允许按预算附带 `presentation_hints` | 不破坏历史 `report_hash` 与分页游标 |
| `src/services/daily-report-store.js` | SQLite 持久化与水合 | `getHydratedDailyReport()` 先绑定原 `action.index` 并水合 `email_live`（缺失回退 `"未知"`），再调用共享纯函数输出 `signals`、`promoted_p2_risks` 与排序后 `actions` | 无需表迁移；老 `payload_json` 与空窗口安全补算 |
| `scripts/pipeline/obsidian-writer.js` | Obsidian 归档写入 | 验证兼容 v2 增量 Frontmatter（保留 `email_ids` 列表与全部旧标量键） | 保持 `--digest-only` 归档与幂等校验通过 |
| `webui/src/types.ts`、`webui/src/components/TodayDailyReportDrawer.tsx` | WebUI 类型与晨报抽屉 | `DailyReportDetail` 增加可选 `signals?` 与 `promoted_p2_risks?`；抽屉增加信号徽章与 P2 风险提级条；直通消费后端排序 | 历史无新字段记录安全空态兜底 |
| `templates/email-digest-v2.md`（新增）、`templates/email-digest-example.md` | 唯一模板编辑源 | `templates/email-digest.md` 冻结服务 v0/v1；新增 v2 模板并更新示例 | 禁止覆写 `templates/email-digest.md` |
| `skill/assets/email-digest-template-v2.md`（新增）、`skill/assets/email-digest-example.md`、`skill/assets/daily-chat-report-template.md` | Skill 模板资产 | 与 `templates/` 单源同步；升级会话模板为 v2 | 单测强校验字节一致 |
| `skill/references/daily.md` | 会话日报接线修复 | 第 4 步显式引用 `../assets/daily-chat-report-template.md`，说明优先消费首页 `presentation_hints` | 与 `daily-legacy.md` 共用同一模板路径 |
| `packages/dsh-mail/src/skill.mjs`、`scripts/build-delivery.js`、`test/dsh-mail-plugin.test.js` | 打包资产清单与同步单测 | 将 `assets/email-digest-template-v2.md` 加入打包资产列表并在插件单测中校验单源同步 | 确保发包与 `dist/release-manifest.json` 完整 |
| `src/artifacts/consistency.js`、`src/services/daily-verification.js` | 一致性与终验门禁 | 校验 v2 Markdown（`markdownRunId`）、`feishu-envelope-v2` 与 `artifact_manifest` | 既有错误码与核验项不变 |
| `src/db/migrations/supported-upgrade-sources.json` | 升级策略指纹清单 | 改动 `src/` 后运行 `scripts/generate-upgrade-policy.js` 自动同步 | 避免 CI `UPGRADE_POLICY_STALE` 失败 |

### 5. 回滚与跨版本共存策略

因 `presentation_version` 与 `batch_seq` 均按 run 封存在 `slot.delivery` 中：
- 若线上需回滚，仅需将 `daily-workflow-delivery.js` 新建 `slot.delivery` 的默认 `presentation_version` 切回 `1`。
- 已生成的 `v2` slot 在 `reconcile` / `verify` 时仍按 `slot.delivery.presentation_version === 2` 重建，不会触发 `DAILY_ARTIFACT_CHECK_FAILED`；`obsidian-writer.js` 忽略未知 Frontmatter 键，WebUI 对可选 `signals` / `promoted_p2_risks` 做空态兜底，实现零数据迁移安全回滚与 v1/v2 共存。

## 校验、测试与发布守护要求

1. **视图模型单测**：覆盖 `PRIORITY_RANK_V2`（`high / normal / medium / low` + 未知值 + `deadline` 真实日历校验与 nulls-last）、纯函数不原地修改、单条 `action.deadline_sources` 冲突检测、P2 风险提级（仅非空字符串 `risk` 触发且 `counts.p2` 不重复计数）、异构 `connections` 归一化与空条目过滤。
2. **向后兼容与 `patrol` 回归测试**：保留 `test/obsidian-writer.test.js`、`test/pipeline-manifest-deploy.test.js`、`test/pipeline-agent-json.test.js`、`test/compatibility-fixtures.test.js`、`test/artifact-builders.test.js` 与 `test/daily-workflow-delivery-presentation.test.js` 的全部 `v0/v1` 及 `patrol` 黄金用例；覆盖显式传入 `template` 优先、`resolvePresentationVersion` 非标入参（`null`/字符串/越界值）及无 `presentation_version` 存量 slot 回退 `0/1`。
3. **24 KB 飞书卡片边界测试**：验证 UTF-8 字节口径、`discardRank` 13 档精确排序不变量、逆序 tie-breaker、阶段 A（保首条）、阶段 B（降 0 留标题与折叠计数）、阶段 C（Unicode 码点截断 `headline` 至 120 + `…`、低优空标题移除、最终抛 `Daily card metadata exceeds the Feishu request budget`）及无 `run_id` 时省略底部引导块。
4. **`presentation_hints` 预算与 `batch_seq` 幂等测试**：验证极小 `maxBytes` 下 `presentation_hints` 降级省略（`presentation_hints_omitted: true`）且 `slot.report_hash` 不变；验证 `batch_seq > 1` 按 `run_id` 查询封存、崩溃重试幂等、`explicitReconcile` 的 `DAILY_RUN_EXPIRED` 保护、空窗口与 `report_only` 行为。
5. **模板单源、打包与 Obsidian 集成测试**：断言 `templates/email-digest-v2.md === skill/assets/email-digest-template-v2.md`、`templates/email-digest-example.md === skill/assets/email-digest-example.md`、`skill/references/daily.md` 含有效 `daily-chat-report-template.md` 相对链接、`obsidian-writer.js` 对 v2 增量 Frontmatter 与 Tasks 单行/表格转义校验通过，以及 `test/dsh-mail-plugin.test.js` 打包清单通过。
6. **WebUI 兼容与下标稳定测试**：在 `webui/src/components/TodayDailyReportDrawer.test.tsx` 中覆盖历史无 `signals` 记录空态兜底、零信号徽章隐藏、P2 风险提级条渲染、空窗口安全渲染，以及 `actions` 排序后 `action.index` 保持原下标不误操作。
7. **发布与升级策略同步**：实际修改 `src/` 下文件后，必须运行 `scripts/generate-upgrade-policy.js` 更新 `src/db/migrations/supported-upgrade-sources.json`（该清单追踪 `src/` 源码指纹而非仅限 DB 迁移，未同步会触发 CI `UPGRADE_POLICY_STALE`）；若 CLI 帮助或命令参考有变，同步运行 `scripts/generate-command-reference.js`。

## 分阶段实施路线图

1. **阶段 1 — 视图模型、版本隔离与 `batch_seq` 封存**：新增 `src/artifacts/daily-view-model.js` 与 `templates/email-digest-v2.md`，改造 `src/artifacts/builders.js`、`src/services/daily-workflow-delivery.js` 与 `src/services/daily-workflow-state.js` 接入 `presentation_version: 2` 与 `batch_seq` 封存，跑通 `v0/v1/patrol` 回归与 `v2`/24 KB 边界测试。
2. **阶段 2 — Skill 资产同步与会话接线**：同步 `skill/assets/email-digest-template-v2.md` 与示例文件，更新 `packages/dsh-mail/src/skill.mjs` 与 `test/dsh-mail-plugin.test.js`，升级 `skill/assets/daily-chat-report-template.md`，在 `daily-workflow.js` 读报告首页投影附加预算受控的 `presentation_hints` 并在 `skill/references/daily.md` 第 4 步完成正式引用接线。
3. **阶段 3 — WebUI 对齐与发布守护**：在 `src/services/daily-report-store.js`、`webui/src/types.ts` 与 `webui/src/components/TodayDailyReportDrawer.tsx` 完成共享投影接线与信号徽章/P2 提级展示，跑通全套 `daily-*`、`artifact-*`、`obsidian-writer`、`dsh-mail-plugin` 与前端测试，并执行 `scripts/generate-upgrade-policy.js`。
