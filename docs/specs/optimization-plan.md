---
title: Coremail 邮件自动化 — Agent-Native 端到端优化方案
date: 2026-09-07
status: approved
---

# Coremail 邮件自动化 — Agent-Native 端到端优化方案

> 当前有效方案：2026-09-01 v2.0 | 旧版“AI 分类 + 资料加工 + Obsidian 回流”方案已废止，历史内容保留在本文附录用于追溯。

## 当前方案摘要

zy-mail 是个人本地邮件数据平面、注意力工作台和外部 Agent 连接层。它不运行 Agent，不把所有邮件复制成 Workspace 资料，也不要求所有 Agent 结果先经过 Candidate 审核。

```text
邮件 / 线程 / 附件 = 第一手事实与原始知识
Today 事项          = 当前需要处理或持续关注的情况
KnowledgeEntry     = 用户主动保存的 Agent 分析结果
外部 Agent          = 查询、理解、推理、归纳和生成
zy-mail            = 读取、检索、保存状态、回写、追溯和展示
```

## 当前产品闭环

```text
邮件同步
  → 外部 Agent 通过 zy-mail 搜索/读取
  → Agent 分析当前情况
  → 用户要求跟踪或保存分析
  → zy-mail 写入 Today 事项或 KnowledgeEntry
  → WebUI 展示、核验、修正和追踪
```

核心入口是 Today 事项、全局邮件搜索和已保存知识。Workspace 的 Resource、Evidence、Candidate、Revision、Audit、Projection 作为按需支撑能力进入事项或知识详情。

## 当前实现判断

当前邮件数据库和 FTS 已经是可用的事实与检索底座；当前 Workspace 表为空并不表示邮件不可搜索，而是邮件采集和 Agent 回写尚未接入 Workspace。现有 `/api/today` 仍主要聚合 P0、未读线程、email action_items 和系统状态，尚未形成“情况”级 Today 事项。

现有 `command-result-v1` 只能表达 CLI 执行结果，下一步需要增加独立的 Agent 领域 Pull/Push/Readback 契约。现有 Candidate 流程适合批量、高风险、冲突和来源不足的结果，不再作为交互式保存 KnowledgeEntry 的默认前置流程。

## 六类 Workspace 能力处置

| 能力 | 方案中删除 | 方案中保留 |
|---|---|---|
| Overview | Workspace 计数和“从资料到知识”流程作为主入口 | 事项态势、回写状态、系统健康辅助信息 |
| Review | 所有 Agent 结果必须人工接受的默认门槛 | 高风险、冲突、批量变更和异常结果处理 |
| Knowledge | “接受 Candidate 后才成为知识”的唯一语义 | 用户主动保存的 KnowledgeEntry、版本和检索 |
| Sources/Evidence | 邮件必须先注册 Resource 才能使用 | 附件、外部文件和严格证据核验 |
| Publishing | 作为核心产出流程 | Obsidian、飞书、Markdown 等可选投影 |
| Audit | 作为日常主入口 | 重要回写的历史、追踪和排错 |

## 阶段计划

### Phase 0：方案和文档对齐

- 统一 Skill、产品手册、用户手册和 WebUI 文案；
- 移除“资料→证据→候选→审核→知识”的默认主叙事；
- 把邮件事实、Today 事项、KnowledgeEntry 和外部 Agent 的边界写入所有正式文档；
- 保留现有 Workspace 代码作为兼容基础，不因统计为零而批量导入邮件。

### Phase 1：外部 Agent 数据平面

建立可被 Claude Code、Codex、Hermes、OpenClaw 等调用的稳定接口：

```text
Pull：邮件搜索、邮件详情、线程、附件、关联邮件、事项、KnowledgeEntry
Push：Today 事项、行动项、等待关系、关联关系、KnowledgeEntry、用户修正
Readback：当前 Today、事项历史、知识版本、来源和 Agent 运行记录
```

要求：输入输出结构稳定、来源标识明确、写入可幂等、错误可读、普通本地回写低摩擦；发信、删除和高影响覆盖继续单独保留确认门。

### Phase 2：Today 事项模型

把现有 P0、未读、triage 和 action_items 作为事实输入，新增“需要处理或持续关注的情况”层：

- 一个事项可以关联多封邮件、多个线程、行动、截止日期、等待关系和项目；
- 支持进行中、等待他人、稍后跟进、已完成、已忽略；
- 同一原生线程自动归并；跨线程关联由 Agent 提议；
- 新邮件更新事项进展；
- Today 只展示当前需要关注的事项，普通邮件继续留在邮件库。

### Phase 3：KnowledgeEntry 直接保存

用户对外部 Agent 说“保存这个分析”时：

- Agent 先通过 zy-mail 获取邮件、线程或附件原文；
- Agent 回写标题、自然语言结论、结构化事实/决策/关系和来源标识；
- zy-mail 校验来源、格式和新建/明确更新语义；
- 新建默认直接保存；更新保留 revision；
- 冲突、来源不足或批量结果才进入 Candidate/Review。

### Phase 4：项目、人物和决策上下文

- 项目/主题聚合；
- 人物和组织关系；
- 决策事件时间线；
- 跨线程关联；
- 面向 Agent 的上下文读取；
- 用户修正对事项、项目和优先级的反馈闭环。

### Phase 5：工作台重构与外部投影

主界面重构为：

```text
Today
 ├─ 事项详情
 │   ├─ 邮件/线程
 │   ├─ 行动与等待
 │   ├─ Agent 分析
 │   ├─ 项目上下文
 │   └─ KnowledgeEntry
 ├─ 全局搜索
 └─ 已保存知识
```

六类 Workspace 能力在上述流程中按需出现；Obsidian、飞书和 Markdown 只是投影，不是主存储或前置环节。

## 不再执行的旧方向

- 用 LLM 替换 P0/P1/P2 规则；规则继续作为不漏重要邮件的兜底，Agent 负责增强；
- 把全部历史邮件批量加工成永久知识；
- 把 Workspace Resource/Evidence 作为邮件可检索的前置层；
- 把 Candidate 人工审核作为所有分析结果的默认流程；
- 把 Obsidian Daily Note、飞书卡片或 Markdown 文件作为事实主存储；
- 在 zy-mail 内置模型、Agent runtime、模型路由或多 Agent 调度；
- 建设多租户、复杂 ACL、组织级审批和分布式知识治理。

---

## 附录：v1 历史方案（已废止）

以下内容保留用于历史追溯，不属于当前产品路线。旧方案中的同步、线程、发送安全、附件解析和本地持久化等已经实现且不与当前方向冲突的部分，仍以当前代码和正式文档为准。

---

## 一、现状评估

### 1.1 已有能力

| 模块 | 实现 | 状态 |
|------|------|------|
| 登录认证 | Keychain + Playwright persistentContext | 稳定 |
| 未读抓取 | 浏览器自动化→打包下载→解压→.eml 解析 | 稳定 |
| 附件提取 | xlsx/docx/pptx/pdf 四种格式 | 基本可用 |
| 优先级分类 | 硬编码 P0/P1/P2 规则 | 脆弱 |
| Agent 分析 | Codex 读取 JSON → 生成 Obsidian + 飞书卡片 | 可用 |
| 写入通知 | Obsidian copyFile + lark-cli card | 可用 |
| 写邮件草稿 | 浏览器自动化填表 | 已验证选择器 |

### 1.2 架构缺陷（按严重度排序）

**S1 — 无状态，无记忆**
每次运行完全无状态。不记录历史分析结果，不积累发件人画像，无法做趋势对比。两次运行之间的邮件如果重叠，会重复分析。

**S2 — 分类是硬编码规则，不是 AI**
`extract-attachments.js` 的 `classify()` 函数依赖固定的姓名和关键词列表。新领导上任、部门改名、新关注人加入，都需要手动改代码。这是最大的 "fake AI" 点 — 系统号称 Agent + Program 混合，但最关键的分类决策完全是 if/else。

**S3 — 无邮件线程追踪**
Coremail 的 .eml 文件中包含 `References` / `In-Reply-To` 头，但当前解析器完全忽略了它们。无法识别 "这是一封邮件的第 N 轮回复"，丧失了邮件语境中最有价值的上下文线索。

**S4 — 无定时调度**
每次需要手动触发 `node scripts/pipeline/fetch-unread.js`。没有 cron/launchd 定时执行，也没有 webhook 触发。

**S5 — 无回复起草能力**
系统是 "只读" 的 — 只能收、分析、通知，不能帮你起草回复。Missive/Shortwave/Fyxer 在 2026 的核心卖点就是 AI 起草 + 人类审批。

**S6 — 附件处理脆弱**
PPTX 先尝试 python3 pptx 库，失败则 unzip 手剥 XML。PDF 依赖系统安装的 pdftotext。没有统一的 fallback 策略，遇到新格式直接跳过。

**S7 — 无反馈闭环**
Agent 分析完就结束，用户无法反馈 "这封分类错了" 或 "这条行动项不重要"。系统无法从纠正中学习。

**S8 — 安全审计缺失**
Martin Fowler 专门写了 [Agentic Email](https://martinfowler.com/bliki/AgenticEmail.html) 警告 "Lethal Trifecta"（不可信内容 + 敏感信息 + 外部通信）。当前系统没有操作审计日志、没有 agent 行为边界限制。

---

## 二、行业调研 — AI Native Email 六大模式

### 2.1 从 Assistant 到 Agent 的光谱

2026 年 AI 邮件工具分为两个阵营：

- **Assistant（被动）**：你问，它帮忙。代表：Superhuman Write with AI、Copilot in Outlook、Gemini in Gmail。
- **Agent（主动）**：它读、分类、起草、路由，你审批。代表：Missive AI Rules、Fyxer、Shortwave Tasklet。

你的系统本质上在走 Agent 路线，但当前只做到了 "Read Agent"，缺少 "Write Agent" 和 "Schedule Agent"。

### 2.2 六大核心模式

基于对 Shortwave、Missive、Fyxer、Agentic MailBot 论文、Martin Fowler 文章的交叉分析，AI Native Email 的核心模式如下：

**模式 1：智能分类路由（Intelligent Triage）**
- Shortwave：AI 自动 label/star/archive，用户用自然语言定义规则
- Missive：AI Rules 读邮件内容 → 触发路由/标签/起草
- Fyxer：server-side 分类为优先级类别
- 关键差异：这些系统的分类是 LLM 驱动的，不是硬编码规则

**模式 2：上下文感知起草（Context-Aware Drafting）**
- 读取完整线程历史（不只是当前邮件）
- 接入外部工具（CRM、日历、文档）获取上下文
- 从用户的模板库和历史回复学习写作风格
- 核心原则：AI 起草，人类审批，永不自主发送

**模式 3：触发驱动自动化（Trigger-Driven Automation）**
- Shortwave Tasklet：三种触发器 — 定时/email 到达/webhook
- 你的系统当前只有 "手动触发"
- 目标：每天 8:00 AM 自动运行 → 飞书推送 → 你审批行动项

**模式 4：持久记忆（Persistent Memory）**
- 知道 "上次分析时这封邮件被标记为 P1"
- 知道 "同事B上周发过类似主题的邮件"
- 知道 "你从来不回复这类周报"
- 本质：向量数据库 + 实体图谱

**模式 5：多 Agent 协作（Multi-Agent）**
- Agentic MailBot 论文：分类 Agent → 意图识别 Agent → 专业知识检索 Agent → 起草 Agent
- 每个领域一个专家 Agent，而不是一个通用 Agent 处理所有事
- 你的 SKILL.md 已经提到 "邮件 > 5 封时创建子 agent"，但还没实现

**模式 6：安全沙箱（Safety Sandbox）**
- Martin Fowler：只读访问 + 纯文本输出 + 无外部通信
- 审计日志：每次 agent 操作都记录
- 人类审批门：任何对外动作（发消息、写文档）需人类确认

---

## 三、优化方案 — 五个阶段

### Phase 0：地基加固（1-2 天）

目标：修复当前最痛的稳定性问题，为后续 AI 改造铺路。

**0.1 引入 SQLite 作为持久层**
```
data/mail.db
  ├── emails          — 已处理邮件（message_id, subject, from, to, date, level, batch_id）
  ├── classifications — 分类记录 + Agent 推理过程
  ├── action_items    — 提取的行动项（deadline, status, linked_email）
  ├── senders         — 发件人画像（频率、部门、历史分类分布）
  └── runs            — 每次运行日志（timestamp, input_count, output_count, duration）
```

好处：
- 去重：按 `message_id` 判断是否已处理过
- 增量：只分析新增邮件
- 追溯：可以查 "上周同事B发了什么"

**0.2 解析 .eml 的线程头**
在 `fetch-unread.js` 的解析阶段提取 `References`、`In-Reply-To`、`Message-ID` 头，写入 JSON。这为后续线程归并提供数据基础。

**0.3 统一附件处理管道**
建立 `src/parsers/` 下的插件式架构：
```js
// 每种格式一个 parser
parsers/xlsx.js   → XLSX.readFile → CSV text
parsers/docx.js   → mammoth → text
parsers/pptx.js   → unzip + XML extraction (no python dependency)
parsers/pdf.js    → pdftotext or pdf-parse (pure JS fallback)
parsers/generic.js → binary info only (filename, size, mime)
```
根据文件扩展名自动路由到对应 parser，未知格式 fallback 到 generic。

---

### Phase 1：AI 驱动分类（2-3 天）

目标：用 LLM 替换硬编码分类规则。

**1.1 分类 Agent**
替换 `classify()` 函数，改为调用 LLM：

```js
// 输入：email 结构化数据（from, to, cc, subject, text 前 500 字）
// 输出：{ level: "P0"|"P1"|"P2", intent: string, confidence: number, reasoning: string }
```

Prompt 设计：
```
你是一个邮件分类助手。根据以下邮件信息判断优先级。

我的身份：张三，基础技术研发部
我关注的人：[从 senders 表动态加载]
我关注的关键领域：[从历史 P0/P1 邮件中学习]

分类标准：
- P0：需要我本人行动，或我在 To 中且内容需回复
- P1：我关注的人/领域，或包含我需要知悉的重要信息
- P2：常规通知、周报、抄送知悉

同时判断邮件意图：审批/会议/任务/预算/采购/变更/知悉/...
```

**1.2 发件人画像自动学习**
从 `emails` 表统计：
- 每个发件人的历史分类分布
- 回复率（我是否回过这类邮件）
- 频率（每天/周/月几封）

新发件人首次出现时，LLM 可以参考同部门其他人的画像来推断。

**1.3 批量分类优化**
为减少 API 调用，对 P2 候选邮件做批量判断：
- 先用规则做粗筛（关键词匹配排除明显的通知/周报）
- 剩余邮件逐个 LLM 分类
- P0 邮件做二次确认（避免误分类）

---

### Phase 2：触发调度 + 通知升级（2-3 天）

目标：从 "手动跑脚本" 升级到 "定时自动运行 + 主动推送"。

**2.1 launchd 定时调度**
```xml
<!-- ~/Library/LaunchAgents/com.example.email-check.plist -->
<!-- 每天 8:00 和 13:00 各运行一次 -->
<!-- 执行: node scripts/pipeline/run-all.js -->
```

`run-all.js` 是编排脚本，串行执行：
1. `fetch-unread.js`（Phase 1 机械层）
2. `classify-emails.js`（新增：AI 分类，替代硬编码）
3. `extract-attachments.js`（只处理 AI 判定的 P0/P1）
4. Agent 分析（内嵌在 run-all.js 中，读取 JSON → 生成 md + card）
5. `write-note.js` + `send-feishu.js`

**2.2 飞书卡片升级**
当前卡片是静态 JSON。升级为：
- P0 邮件带 "已读" / "跟进" / "忽略" 按钮（interactive card action）
- 按钮回调写回 `action_items` 表，形成闭环
- 如果检测到紧急截止日期（< 24h），卡片用红色 header

**2.3 智能摘要分级**
不是所有邮件都需要完整 Obsidian 笔记：
- 0 封 P0 + 少量 P1 → 飞书简短文本即可
- 有 P0 → 完整 Obsidian 笔记 + 飞书卡片
- 大量 P2 → 一行汇总

---

### Phase 3：回复起草 + 线程追踪（3-5 天）

目标：从 "只读" 升级到 "可写"，实现 Martin Fowler 推荐的人类审批模式。

**3.1 线程归并**
利用 Phase 0 提取的 `References` / `In-Reply-To` 头，构建线程树：
```
Thread: "Q3 预算审批"
  ├── 邮件 1（原始）— 6/1 李四 → 全部门
  ├── 邮件 2（回复）— 6/2 张三 → 李四
  └── 邮件 3（最新）— 6/3 李四 → 张三  ← 需要你行动
```

线程上下文让 Agent 判断更精准：如果之前已回复过，当前邮件可能是追问或确认。

**3.2 草稿 Agent**
对 P0 邮件，Agent 不仅分析，还生成回复草稿：

```markdown
## 回复建议

**收件人**：王五 <wangwu@example.com>
**抄送**：原 CC 列表
**主题**：Re: 模型适配情况-调研情况-模版-20260529

**正文**：
王五你好，
收到 GPU 模型适配调研请求。我这边负责的基础模型部分已安排赵六在跟进，
预计 5/31 前可以完成填报表中的 BERT/LLaMA 系列适配数据。
如有其他芯片型号需要补充测试，请提前告知。

张三
```

草稿保存到 `data/drafts/` 目录，通过飞书卡片发送给用户审批：
- "发送" → 调用写邮件流程
- "修改" → 用户在飞书里输入修改指令，Agent 重新生成
- "跳过" → 标记为已处理

**3.3 安全边界**
遵循 Martin Fowler 的 "Lethal Trifecta" 防护：
- Agent 永远不直接发送邮件，只生成草稿
- 所有操作写入审计日志
- 草稿中的收件人必须与原邮件的 From/To/CC 匹配，防止被诱导发到外部地址
- 草稿正文使用纯文本，防止 HTML 注入

---

### Phase 4：记忆 + 学习闭环（持续迭代）

目标：系统越用越懂你。

**4.1 向量记忆**
用 SQLite 的 `vec0` 扩展（或外挂 ChromaDB）存储邮件 embedding：
- 按语义相似度检索历史邮件
- "这封邮件和上个月同事B发的那个立项申请是不是一回事？"
- 跨批次趋势检测："最近两周预算相关邮件明显增多"

**4.2 反馈闭环**
- 飞书卡片上的 "分类错误" 按钮 → 记录纠正
- 定期导出纠正数据，微调分类 prompt
- 追踪行动项完成状态 → 归纳 "你通常 3 天内处理这类邮件"

**4.3 多 Agent 协作**
当邮件量 > 10 封/天时，启动并行分析：
- 主 Agent：编排 + P2 汇总
- P0 子 Agent（per-email）：深度分析 + 起草回复
- P1 子 Agent：批量精简摘要
- 最终由主 Agent 合并输出

---

## 四、目标架构

```
┌─────────────────────────────────────────────────────────┐
│                    调度层 (launchd)                       │
│          8:00 AM / 1:00 PM / 手动触发                     │
└──────────────┬──────────────────────────────────────────┘
               │
┌──────────────▼──────────────────────────────────────────┐
│                 编排器 (run-all.js)                       │
│   Phase 1 → Phase 2 → ... → Phase N，串行 + 状态检查      │
└──────────────┬──────────────────────────────────────────┘
               │
     ┌─────────┼─────────┬──────────────┐
     ▼         ▼         ▼              ▼
┌─────────┐ ┌──────┐ ┌────────┐ ┌───────────┐
│ 抓取层   │ │分类层 │ │ 分析层  │ │ 输出层     │
│ Playwright│ │LLM   │ │ Agent  │ │ Obsidian  │
│ → .eml   │ │+规则 │ │+Thread │ │ + 飞书卡片 │
│ → JSON   │ │→P0/P1│ │+草稿   │ │ + 审批按钮 │
└────┬─────┘ └──┬───┘ └───┬────┘ └─────┬─────┘
     │          │         │            │
     └──────────┴────┬────┴────────────┘
                     ▼
            ┌─────────────────┐
            │  SQLite 持久层   │
            │ emails/classify │
            │ actions/senders │
            │ threads/drafts  │
            └─────────────────┘
```

---

## 五、优先级建议

| 阶段 | 投入 | 收益 | 风险 | 建议 |
|------|------|------|------|------|
| Phase 0 地基 | 1-2 天 | 消除重复分析、线程可见 | 低 | **立即开始** |
| Phase 1 AI分类 | 2-3 天 | 分类准确率大幅提升 | 中（LLM 幻觉） | Phase 0 后 |
| Phase 2 调度 | 2-3 天 | 每天省 15 分钟手动操作 | 低 | 可与 Phase 1 并行 |
| Phase 3 起草 | 3-5 天 | 从"只读"到"可写"的质变 | 高（安全） | Phase 1+2 完成后 |
| Phase 4 记忆 | 持续 | 长期越用越好 | 中 | 渐进式 |

**推荐路径**：Phase 0 → Phase 1 + Phase 2（并行）→ Phase 3 → Phase 4

---

## 六、安全原则（来自 Martin Fowler Agentic Email）

1. **人类审批门**：任何对外动作（发消息、写邮件、改文档）必须人类确认
2. **只读 + 草稿模式**：Agent 对邮箱是只读的，只能生成草稿，不能发送
3. **纯文本输出**：防止 HTML/Markdown 注入攻击
4. **操作审计**：每次 Agent 操作写入 `runs` 表，可追溯
5. **收件人校验**：草稿的收件人必须匹配已知域名（@example.com）
6. **敏感信息保护**：不在飞书卡片中展示完整金额/密码等，用脱敏替代

---

## 七、关键参考

- [Martin Fowler — Agentic Email](https://martinfowler.com/bliki/AgenticEmail.html)：安全框架
- [Agentic MailBot (IEEE TechRxiv)](https://www.techrxiv.org/doi/full/10.36227/techrxiv.175339133.38674811/v1)：多 Agent 架构
- [Shortwave / Tasklet](https://www.shortwave.com/blog/introducing-tasklet-ai-automation/)：触发式自动化
- [Missive AI Rules](https://missiveapp.com/blog/ai-email-assistant)：AI 驱动分类 + 路由
- [Missive 2026 AI Email Landscape](https://missiveapp.com/blog/ai-email-assistant)：行业全景分析

---

## 八、邮件 → Obsidian 第二大脑：知识回流架构

### 8.1 问题诊断：当前邮件是"死胡同数据"

分析一下当前数据流：

```
邮箱 → fetch-unread → Agent 分析 → 飞书卡片 → （已读、遗忘）
                        ↓
                   Obsidian 笔记 → 3-Resources/邮件/ → （孤立文件，无连接）
```

问题清单：

1. **知识不入图**：邮件摘要写入 `3-Resources/邮件/` 但没有 `[[wikilink]]` 连接到 vault 中已有的实体（人、系统、项目）。在 Obsidian Graph View 里，邮件笔记是孤岛。
2. **行动项不追踪**：Agent 提取的行动项写在飞书卡片里，看完就消失。没有进入 Obsidian 的 task 系统（`tasks` 插件），无法在 `Home.md` 的待办列表中呈现。
3. **时间线断裂**：Daily Note 里手动粘贴了邮件日报内容（如 `2026-06-06.md`），但这是纯文本，没有 dataview 查询、没有 backlink、没有结构化 frontmatter。
4. **附件知识浪费**：Agent 已提取附件内容（如预算明细 xlsx、立项报告 docx），但分析完就丢弃。附件中的项目预算、系统名称、人员安排等关键信息没有回流到对应的 Obsidian 实体页。
5. **人物画像断层**：邮件是最丰富的人际关系数据源 — 谁发给你什么、谁抄送你、谁需要你审批。但这些信息没有汇入 `2-Areas/Career/基础技术研发部/团队管理/员工档案/` 下已有的 60+ 人员 profile。
6. **系统档案无活水**：`项目跟踪/系统档案/` 下有 61 个系统 profile，但邮件中频繁提到的系统变更、上线清单、预算调整等，从未自动更新到这些 profile。

**核心问题**：邮件是你在公司中最频繁、最真实、最高保真的信息源，但它和你的第二大脑之间没有任何管道。

### 8.2 目标架构：邮件作为 Obsidian 知识图谱的一等信源

```
┌──────────────────────────────────────────────────────────────────┐
│                    邮件 → Obsidian 知识回流                       │
├──────────────────────────────────────────────────────────────────┤
│                                                                  │
│  邮件实体提取（Agent）                                             │
│  ┌────────────┐  ┌────────────┐  ┌────────────┐  ┌────────────┐ │
│  │ 👤 人物     │  │ 📦 系统    │  │ 📋 项目    │  │ 💰 预算    │ │
│  │ name/email │  │ system_id  │  │ project    │  │ amount     │ │
│  │ dept/role  │  │ change_type│  │ phase      │  │ dept       │ │
│  │ send_freq  │  │ deadline   │  │ owner      │  │ status     │ │
│  └─────┬──────┘  └─────┬──────┘  └─────┬──────┘  └─────┬──────┘ │
│        │               │               │               │        │
│        ▼               ▼               ▼               ▼        │
│  ┌─────────────────────────────────────────────────────────┐     │
│  │              Obsidian Vault 实体页（已存在）              │     │
│  │                                                         │     │
│  │  员工档案/xxx.md    系统档案/xxx.md    项目页/xxx.md      │     │
│  │  + 最近邮件提及     + 变更时间线       + 预算更新记录     │     │
│  │  + 沟通频率统计     + 上线清单链接     + 关联邮件链接     │     │
│  └─────────────────────────────────────────────────────────┘     │
│                                                                  │
│  时间线写入                                                      │
│  ┌─────────────────────────────────────────────────────────┐     │
│  │  Daily-Notes/YYYY-MM-DD.md                              │     │
│  │  + 邮件摘要 section（dataview inline query）              │     │
│  │  + 行动项（- [ ] task，带 due date 和 email backlink）    │     │
│  └─────────────────────────────────────────────────────────┘     │
│                                                                  │
│  每周/月聚合                                                     │
│  ┌─────────────────────────────────────────────────────────┐     │
│  │  3-Resources/邮件/YYYY-MM-DD 邮件摘要.md                 │     │
│  │  → 升级为 MOC 风格索引（链接到相关实体页）                 │     │
│  └─────────────────────────────────────────────────────────┘     │
└──────────────────────────────────────────────────────────────────┘
```

### 8.3 五层知识回流管道

#### 第一层：Daily Note 深度集成

当前 Daily Note 模板已有 `tasks` 查询和结构化 section，但邮件日报是手动粘贴的纯文本。改为自动写入：

```markdown
## 📧 邮件速览
> [!mail-summary] 今日邮件：共 N 封（🔴 P0=N 🟡 P1=N ⚪ P2=N）
> 关键行动项见下方任务列表

### 行动项
- [ ] 📧 回复同事A：确认非项目任务预算调减 👤同事A 📦某非项目任务集 ⏫ 📅 2026-06-08
- [ ] 📧 确认防火墙变更评审是否参会 📦变更管理 ⏫ 📅 2026-06-05
- [ ] 📧 检查上线清单中本部门系统 📦上线变更 📅 2026-06-07

### P0 邮件摘要
```dataview
TABLE subject, from, level
FROM "3-Resources/邮件"
WHERE date = date(YYYY-MM-DD) AND level = "P0"
SORT date DESC
```
```

实现方式：Agent 分析完成后，`write-note.js` 升级为 `obsidian-writer.js`，同时：
1. 写邮件摘要到 `3-Resources/邮件/YYYY-MM-DD 邮件摘要.md`（保留 frontmatter）
2. 在 `Daily-Notes/YYYY-MM-DD.md` 中找到或创建 `📧 邮件速览` section，写入结构化内容
3. 行动项用 `- [ ]` 格式写入，被 `tasks` 插件自动索引，在 `Home.md` 的待办中呈现

#### 第二层：实体页动态更新

邮件中提取的实体，自动更新到 Obsidian 已有的实体页：

**人员档案** — `2-Areas/Career/基础技术研发部/团队管理/员工档案/xxx.md`

```markdown
## 最近邮件动态
```dataview
TABLE subject, level, date
FROM "3-Resources/邮件"
WHERE contains(from, "user@example.com") OR contains(to, "user@example.com")
SORT date DESC
LIMIT 5
```

最近 30 天沟通：N 封 | 主要话题：xxx、yyy
```

**系统档案** — `2-Areas/Career/基础技术研发部/项目跟踪/系统档案/xxx.md`

```markdown
## 邮件相关变更
| 日期 | 邮件主题 | 类型 |
|------|----------|------|
| 2026-06-05 | 本周上线变更清单 | 上线 |
| 2026-05-29 | 模型适配调研 | 采购 |
```

实现方式：在 Agent 分析阶段，增加一个 "实体提取" 步骤：
1. LLM 从邮件中提取提及的人物、系统、项目
2. 与 vault 中已有的实体页做名称匹配（读取目录列表作为候选）
3. 对匹配到的实体页，append 一个 "邮件相关变更" section（去重，不重复添加）

#### 第三层：附件知识持久化

当前附件提取后存在 `data/attachments/parsed/` 临时目录，Agent 分析完就不再使用。改为：

1. **预算/金额类附件** → 提取关键数字，写入对应系统档案的 `## 预算` section
2. **立项/采购类附件** → 生成项目摘要，链接到 `1-Projects/` 下对应项目页（如果存在）
3. **制度/规范类附件** → 写入 `3-Resources/` 对应主题目录，作为参考资料
4. **周报/数据类附件** → 提取关键指标，与历史数据对比，写入趋势分析

```
附件处理路由：
  ├── 包含 "预算"/"费用"/"万元" → 写入系统档案.md#预算
  ├── 包含 "立项"/"采购"/"项目" → 摘要写入项目页 or 0-Inbox/
  ├── 包含 "制度"/"规范"/"流程" → 3-Resources/制度规范/
  └── 周报/数据类 → 2-Areas/.../周报月报/ + 趋势对比
```

#### 第四层：关系图谱自动织网

邮件天然包含人际关系图谱。从邮件的 From/To/CC 头提取的关系，比手动维护的组织架构更真实。

**发件人-收件人关系**：每周生成一个 `沟通网络-YYYY-WNN.md` 文件，记录：
- 谁发给你最多邮件（Top 10 发件人频率）
- 你被抄送最多的主题（关注领域热度）
- 跨部门沟通桥梁（谁同时出现在多个部门的 CC 列表中）
- 待回复邮件（你收到了但未回复的 P0 邮件）

**知识图谱连接**：每封邮件摘要中的实体自动生成 `[[wikilink]]`：
- 人物 → `[[xxx]]`（指向 `员工档案/xxx.md`）
- 系统 → `[[系统名]]`（指向 `系统档案/系统名.md`）
- 项目 → `[[项目名]]`（指向对应项目页）

这样在 Obsidian Graph View 中，邮件不再是孤岛，而是把人物、系统、项目连接起来的"粘合剂"节点。

#### 第五层：时间维度 — 周报/月报自动生成

当前周报需要人工整理。邮件中已经包含了你需要的大部分数据：

**自动周报素材**：
- 本周收到邮件 N 封，P0=N，P1=N
- 本周行动项 N 个，已完成 X 个，逾期 Y 个
- 本周参与的变更评审 N 次
- 本周涉及预算调整的项目
- 本周系统上线变更清单

**自动月报素材**：
- 月度邮件趋势（与上月对比）
- 沟通最频繁的 10 个人 + 主要话题
- 预算相关的邮件汇总
- 所有 P0 邮件的行动项完成率

这些素材直接写入 `2-Areas/Career/基础技术研发部/周报月报/` 下的对应笔记，供你写周报时直接引用。

### 8.4 Vault 目录调整

当前 `3-Resources/邮件/` 是空目录。调整为：

```
3-Resources/邮件/
  ├── YYYY-MM-DD 邮件摘要.md         # 每日邮件摘要（已有格式，增加 wikilink）
  ├── MOC-邮件索引.md                 # 邮件内容地图，按主题/项目/人物索引
  └── 沟通网络/
      ├── 沟通网络-YYYY-WNN.md        # 每周沟通网络分析
      └── 发件人画像.json             # 发件人频率/主题统计

2-Areas/Career/基础技术研发部/
  ├── ... (existing)
  ├── 会议纪要/
  │   └── （邮件中提取的会议通知 → 自动创建纪要模板，等会后填写）
  └── 周报月报/
      ├── 周报素材-YYYY-WNN.md        # 自动生成的周报素材
      └── 月报素材-YYYY-MM.md         # 自动生成的月报素材
```

### 8.5 模板增强

**邮件摘要模板**（替代当前 `obsidian-note.md` 临时文件）：

```markdown
---
type: email-digest
date: YYYY-MM-DD
source: user@example.com
total: N
p0: N
p1: N
p2: N
people: [同事A, 同事B, 同事C, ...]          # 新增：提及的人物
systems: [某电子签系统, 某研发平台, ...]   # 新增：提及的系统
projects: [某非项目任务集, 某核心项目, ...]   # 新增：提及的项目
tags: [邮件, type/email-digest]
---

> [!summary] 总览
> YYYY-MM-DD 收取 **N 封**未读邮件...

## 🔴 P0 — 行动项

### 1. 邮件主题

| 字段 | 值 |
|------|-----|
| 发件人 | [[同事A]] |
| 收件人 | [[张三]] |
| 日期 | 2026-06-05 |
| 关联系统 | [[某研发平台]]、[[某云平台]] |
| 关联项目 | [[某非项目任务集]] |

> [!warning] 行动项
> - [ ] 确认团队预算是否被正确调减 📅 2026-06-08
> - [ ] 检查质绩目标是否合理 📅 2026-06-10

**关键数据**：
- 本期非项目任务共 22 项，涉及开发测试预算 1097 万元
- 基础技术研发部相关任务：X 项，预算 Y 万元

## 🟡 P1 — 关注
...

## ⚪ P2 — 知悉
...

## 💡 洞察

- **预算窗口**：本周连续出现 2 封采购相关邮件（某采购 72 万、调研），预示 Q2 预算窗口密集期
- **[[某核心项目]]** 进入交付物归档阶段，确认你的交付清单是否完整
- **变更管理**：防火墙替换评审 + 上线清单 44 项，本周基础设施变更密集

## 📊 趋势

| 指标 | 本周 | 上周 | 变化 |
|------|------|------|------|
| 总邮件数 | N | N | +N |
| P0 行动项 | N | N | = |
| 平均响应时间 | ? | ? | — |
```

### 8.6 实体识别与匹配策略

邮件中的人名、系统名需要准确映射到 Obsidian 实体页。策略如下：

**人物匹配**：
1. 从 vault 读取 `员工档案/` 目录下所有文件名，构建人名 → 文件路径的映射表
2. 邮件地址 → 人名映射（维护一份 `email→name` 对照表在 `data/contacts.json`，从历史邮件中自动构建）
3. 匹配时做模糊搜索（"同事B" 匹配 "同事B"），不区分中文空格

**系统匹配**：
1. 从 `系统档案/` 读取所有 system_name frontmatter
2. 邮件正文/主题中出现的系统名做子串匹配
3. 匹配率统计：未匹配的记录为候选新系统，定期人工确认

**项目匹配**：
1. 从 `1-Projects/` 和邮件主题中的关键词匹配
2. 邮件中频繁出现但 vault 中没有对应页面的项目 → 自动在 `0-Inbox/` 创建候选笔记

 ### 8.7 实现路径
 
 将 Obsidian 知识回流融入原有 Phase 规划：
 
 | 原阶段 | 新增 Obsidian 任务 | 投入 | 状态 |
 |--------|-------------------|------|------|
 | Phase 0 | SQLite 持久层增加 `entities` 表（person/system/project 映射） | +0.5 天 | **已完成** |
 | Phase 1 | Agent 分析时增加实体提取步骤；邮件摘要模板升级（wikilink） | +1 天 | **已完成** |
 | Phase 2 | `obsidian-writer.js` 双模式：DAILY 单摘要 + INIT 按日期分组 + 实体页更新 | +1.5 天 | **已完成** |
 | Phase 3 | 附件知识路由（预算→系统档案、立项→项目页） | +1 天 | 待实施 |
 | Phase 4 | 周报/月报素材自动生成 + 沟通网络分析 | +2 天 | 待实施 |

### 8.8 Obsidian 知识回流的最佳实践参考

**PARA 方法论**（Tiago Forte）下的邮件定位：
- **Projects**：邮件触发的具体项目行动 → `1-Projects/`
- **Areas**：持续责任领域的邮件洞察 → `2-Areas/Career/`
- **Resources**：邮件中的参考知识 → `3-Resources/邮件/`
- **Archives**：过期邮件摘要 → `4-Archives/邮件/`

**Zettelkasten** 下的邮件笔记：
- **Fleeting Notes**：每日邮件摘要本身就是 Fleeting Notes
- **Permanent Notes**：从邮件中提炼的独立洞察（如 "GPU 算力采购需要提前 2 个月启动"）→ `Zettelkasten/Permanent-Notes/`
- **Literature Notes**：附件中的文档摘要 → 归入对应主题

**关键原则**：
1. 邮件是 **信源** 不是 **终点** — 邮件中的信息必须流动到它属于的地方
2. 每封 P0 邮件至少产生一个 `[[wikilink]]` 连接 — 确保不产生孤立笔记
3. 行动项必须是 `- [ ]` task 格式 — 被 Obsidian tasks 插件索引，在 Home 待办中呈现
4. 实体页用 dataview 查询而非硬编码列表 — 保持自动更新
5. 附件知识提炼后再写入 — 不做原文堆砌，Agent 先总结再入库
 6. 保留原始邮件的 backlink — 每个从邮件提取的信息都链接回 `[[YYYY-MM-DD 邮件摘要]]`，确保可追溯
 
 ### 8.9 双模式实现：DAILY vs INIT
 
 核心洞察：初始化阶段的历史邮件是珍贵的知识资产，不应与日常模式混为一谈。
 
 **问题**：500 封历史邮件全部塞进今天的 Daily Note，导致：
 - 今天变成一个巨大的异常日，Graph View 被污染
 - 历史邮件失去了时间维度的上下文
 - P2 邮件被简单跳过，但它们包含重要的组织知识（变更记录、人员变动、项目进展）
 
 **解决方案**：双模式分流。
 
 ```
 run-all.js (orchestrator)
   │
   ├── DAILY (默认，≤30 封)
   │     ├── 单份摘要 → 3-Resources/邮件/<today> 邮件摘要.md
   │     ├── Daily Note → 更新今天
   │     ├── 实体页 → P0/P1 only
   │     ├── 附件 → P0/P1 only
   │     └── 飞书推送 → 有
   │
   └── INIT (--init, >30 封)
         ├── 按发送日期分组 → 每日期独立摘要
         ├── 每日期 Daily Note → 没有则创建模板
         ├── 实体页 → ALL（全量人员/系统画像）
         ├── 附件 → ALL（包括 P2）
         ├── P2 输出 → 带摘要的完整列表（不跳过）
         ├── MOC 索引 → 3-Resources/邮件/MOC-邮件索引.md
         └── 飞书推送 → 无
 ```
 
 **P2 处理差异**：
 
 - DAILY：P2 是简单的表格行（主题+发件人），因为日常邮件中 P2 多为常规通知
 - INIT：P2 带主题+发件人+日期+摘要（≤50封时用列表，>50封时用含摘要列的表格）
 
 **实体画像差异**：
 
 - DAILY：只更新 P0/P1 提及的人员/系统的 `## 最近邮件动态` section
 - INIT：从 ALL 邮件提取人物/系统提及，为每个匹配的 vault 实体页添加通信记录
 
 **产出文件差异**：
 
 ```
 DAILY 产出：
   3-Resources/邮件/2026-06-07 邮件摘要.md (1 file)
   Daily-Notes/2026-06-07.md (updated)
   员工档案/xxx.md (P0/P1 people updated)
 
 INIT 产出（假设 500 封邮件跨越 30 天）：
   3-Resources/邮件/2026-05-01 邮件摘要.md
   3-Resources/邮件/2026-05-02 邮件摘要.md
   ... (30 files)
   3-Resources/邮件/MOC-邮件索引.md
   Daily-Notes/2026-05-01.md (created)
   Daily-Notes/2026-05-02.md (created)
   ... (30 files)
   员工档案/*.md (ALL people updated)
   系统档案/*.md (ALL systems updated)
 ```
