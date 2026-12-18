---
title: Agent 数据平面与事项、分析保存设计
date: 2026-09-05
status: reference
---

# Agent 数据平面与事项、分析保存设计

日期：2026-09-05

状态：已被用户要求重新论证；本文尚未实施，不作为实施批准。当前供决策方案见 `../2026-09-05-mail-office-knowledge-proposal.md`，其中重新明确了领域入口、文档式知识和按需来源快照策略。

## 用户结果

用户向外部 Agent 查询邮件，Agent 读取原文并分析；用户要求“跟踪这件事”或“保存这个分析”后，Agent 把结果写回本地 Zy-Mail，用户可在 WebUI 回看、修正并打开来源。一次保存形成一个分析条目，现有邮件、资料和原子知识保持原有身份与内容。

## 当前源码证据

- `src/webui/services/email-query.js:getTodaySummary` 聚合 action_items、P0、未读线程和系统状态，不能表达跨邮件情况与等待关系。
- `src/workspace/knowledge.js:createKnowledgeService` 的新建路径为 acceptCandidate，要求候选已评估并进入审核；appendRevision 保留不可变修订、证据关系、审计和索引任务。
- `src/db/migrations/definitions.js` 中 knowledge_entries.kind 只允许 fact/decision/constraint/rule/lesson/relationship，尚不能准确表示一次完整分析。
- `src/workspace/catalog.js:registerManagedResource` 已支持 emailId/attachmentId 与 verified SourceVersion；复用它可以保存用户选中分析所依赖的来源快照。
- `src/webui/routes/workspace.js` 已有知识列表、详情和修订读取；现有 HTTP 写保护继续保留。

## 采用方案

### 1. CLI 优先的统一领域接口

领域服务是 CLI 与未来 HTTP/MCP 的共同实现。先提供 `zy-mail agent` 下的 context、situation、knowledge 操作和 command-result-v1 结果，不要求 Agent 模拟 WebUI 请求头，也不新增令牌交换机制。WebUI 继续通过受现有会话和同源保护的本地 HTTP 接口读写同一服务。

Pull 返回邮件/线程的稳定身份、受限正文、附件元数据、内容摘要和截断信息。截断的结果必须明确标记，不能作为完整正文已读取的证据。不得把物理文件路径或浏览器会话作为来源标识。

所有 Push 必须有 request_id；相同请求重试返回原结果，相同 ID 携带不同内容报冲突。更新要求 expected_version 或 expected_revision_id；过期写入返回冲突，不覆盖用户的新改动。Readback 返回持久化对象、版本、来源和处理结果，而不是只返回“成功”。

### 2. Today 独立事项域

新增 situation 主表、邮件/线程关联和不可变状态历史。事项的基本字段为标题、说明、priority、status、deadline、next_follow_up_at、waiting_on、version、created_at、updated_at。

状态固定为 active/waiting/snoozed/completed/ignored。waiting 必须说明等待对象；snoozed 必须有下一次跟进时间。时区输入必须有明确偏移，内部使用可比较的标准时间。到期 snoozed 事项重新出现在 Today，但不得仅因读取接口被调用就悄悄改写历史状态。

邮件 triage、action_items 和 situation 各自保留语义。原生线程可作为事项关联身份，避免同一情况被重复创建；跨线程关联需显式请求。不得用相似主题自动合并事项。普通邮件不自动变成永久事项，现有 P0/未读提醒仍作为基础提醒保留。

新邮件到达后可提示关联事项有新进展，具体分析和状态变更由外部 Agent 或用户写回。CLI 不自行生成结论、行动描述或语义标题。

### 3. 直接保存完整分析

为 knowledge_entries 增加 analysis 类型，保留现有六种原子知识类型。一次保存创建一个 analysis 条目，其修订承载标题、完整分析、上下文和结构化事实/决策/关系。不能把一份分析自动拆成多个永久知识条目。

新增直接创建/修订领域入口，复用 Evidence、不可变 revision、敏感级别继承、审计和索引任务。交互式明确保存不要求先创建 Candidate；来源缺失、内容冲突或批量高影响操作仍返回可处理的异常，不隐式降低验证要求。

只在用户明确保存分析时，对该分析引用的邮件或附件按需保存来源快照。相同来源身份和内容摘要复用已有快照，不批量复制邮箱、不把注册 Resource 变成用户操作步骤。保存时重新核对 Agent 读取的正文摘要；来源已变化则返回冲突，要求重新读取。附件解析不可用时明确返回不支持的状态，不以文件名冒充附件原文。

本地保存完成即是成功，外部投影另行操作。知识索引等异步任务状态可回读，不把 pending 错称为已完成索引或发布。

### 4. 兼容与迁移

只新增已登记 schema migration，不改历史迁移和历史 checksum。迁移测试覆盖有存量知识、Evidence、修订、外键和不可变触发器的数据库；现有数据不得丢失。开发和验收只在隔离测试数据库执行，不运行真实用户库迁移或重启生产服务。

迁移须验证可备份恢复，失败保持原库一致；不承诺把新 analysis 数据无损降级成旧原子类型。正式应用到用户运行环境属于单独的部署步骤。

现有 send、patrol/daily 独立游标、线程解析、搜索 FTS、附件获取和会话保护不改变。邮件正文继续使用既有净化/沙箱展示。

## 其他方案及取舍

- 复用 triage/action_items 作为事项：改动较少，但无法保持跨邮件、waiting、ignored 的正确语义，弃用。
- 把分析映射成 lesson/fact 并继续 Candidate 审核：迁移较少，但违背“一次分析直接保存”的产品模型，弃用。
- 新建完全独立分析库：接口最容易隔离，但复制现有修订、证据、审计和搜索机制，维护成本较高，弃用。
- 全邮箱预先导入 Workspace：会增加重复存储和后台流程，且不是用户保存分析的必要条件，弃用。

## 分阶段验收

1. B1 只读 Agent context：临时邮件/线程可读取，来源身份与摘要稳定，截断明确，零隐式写入。
2. C1 事项存储：迁移、幂等、并发版本冲突、状态历史及关联约束。
3. C2 事项 CLI 与 Today 回读：能跟踪/等待/稍后跟进/完成/忽略，WebUI 能看见并打开来源。
4. D1 按需来源快照：摘要变化被拒绝，重复请求复用，失败无半成品知识。
5. D2 分析直接保存与修订：一个条目、来源可验证、旧修订不可变、重复/冲突请求可预测。
6. D3 分析 CLI 与 WebUI：从 Agent 保存到界面回读、版本对比和来源回链完整可用。

每一项再拆成独立测试、实现与两阶段审查任务。全流程验收使用模拟邮件与临时 ZYMAIL_HOME，不发信、不调用外部投影、不修改真实运行环境。

## 本阶段之后

项目/人物/决策长期上下文在 situation 与 analysis 稳定后增加；Workspace 导航重组以其实际可用接口为基础。P3 优先复用已存在的周期统计和投影，仅补齐与 analysis 的关系。语义检索涉及模型来源和运行成本，应另行确定后再实现，不擅自下载或加载模型。
