---
title: 项目/主题上下文与周期回顾设计
date: 2026-09-05
status: reference
---

# 项目/主题上下文与周期回顾设计

状态：已实施并完成本地验收，待合并至 `main`。

本设计完成邮件办公与知识方案的第 4、5 项：为已有事项、知识和邮件事实增加轻量的长期上下文，并让周期回顾包含新对象的本地统计。它不增加 Agent runtime、模型调用、第二套数据库或项目管理系统。

## 目标与边界

一个 Context 表示用户明确维护的项目或主题。它只组织既有工作，不复制邮件、附件或知识正文：

```text
Context
  ├─ Situation（从 Situation 派生邮件、线程）
  └─ KnowledgeEntry（保留其现有来源和修订）
```

- 外部 Agent 负责提出标题、摘要、关联和解释；Zy-Mail 验证、持久化、版本控制和回读。
- 人可在 WebUI 创建、修订、关联和查看时间线；外部 Agent 使用同一领域服务的 CLI。
- `zy-mail context` 已是只读 Context Pack 命令，不能复用为写入命令。新的业务命令名为 `zy-mail topic`，但其 `kind` 可以是 `project` 或 `topic`。
- Context 不有成员、任务分配、层级、自动实体合并或自动从邮件创建的行为。跨主题关联必须由人或 Agent 显式写入。
- Context 的邮件和线程仅从已关联 Situation 派生；Context 不保存邮件副本，也不把标题相似当成关联依据。

## 领域模型

迁移 `017-office-contexts` 只追加以下表、索引和不可变触发器；任何旧表、邮件、事项和 KnowledgeEntry 都不重建或迁移。尤其不能为 Context 改写既有 `workspace_events`：Context 审计使用独立的追加表，保留旧审计表及其触发器。

```sql
office_contexts(
  context_id TEXT PRIMARY KEY,           -- ctx_ opaque public ID
  version INTEGER NOT NULL CHECK(version >= 1),
  kind TEXT NOT NULL CHECK(kind IN ('project', 'topic')),
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK(status IN ('active', 'archived')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)

context_situations(
  context_id TEXT NOT NULL REFERENCES office_contexts(context_id) ON DELETE CASCADE,
  situation_id TEXT NOT NULL REFERENCES situations(situation_id),
  created_at TEXT NOT NULL,
  PRIMARY KEY(context_id, situation_id)
)

context_knowledge(
  context_id TEXT NOT NULL REFERENCES office_contexts(context_id) ON DELETE CASCADE,
  entry_id TEXT NOT NULL REFERENCES knowledge_entries(entry_id),
  created_at TEXT NOT NULL,
  PRIMARY KEY(context_id, entry_id)
)

context_events(
  event_id TEXT PRIMARY KEY,
  context_id TEXT NOT NULL REFERENCES office_contexts(context_id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  event_type TEXT NOT NULL CHECK(event_type IN (
    'created', 'updated', 'situation_linked', 'situation_unlinked',
    'knowledge_linked', 'knowledge_unlinked'
  )),
  actor TEXT NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL
)

context_audit_events(
  event_id TEXT PRIMARY KEY CHECK(event_id GLOB 'evt_*'),
  event_type TEXT NOT NULL CHECK(event_type IN (
    'context_created', 'context_updated',
    'context_situation_linked', 'context_situation_unlinked',
    'context_knowledge_linked', 'context_knowledge_unlinked'
  )),
  aggregate_type TEXT NOT NULL CHECK(aggregate_type = 'context'),
  aggregate_id TEXT NOT NULL REFERENCES office_contexts(context_id),
  payload_hash TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL
)
```

`context_events` 和 `context_audit_events` 都只能追加，数据库触发器拒绝 update/delete。每个会改变 Context 的操作都在同一事务中：校验 `expected_version`、更新 `office_contexts.version`、写链接或解除链接、写 Context 时间线事件、写专用 Context 审计事件。全局审计读取器联合既有 `workspace_events` 与 `context_audit_events`，因此没有为新 aggregate 重建历史审计表。相同 `request_id` 和规范化输入重放同一结果；相同 ID、不同输入拒绝。冲突返回当前版本和稳定错误码，不覆盖人或 Agent 的更新。

`title` 为 1–200 Unicode code points，`summary` 最多 20,000；`actor`、`reason` 和所有 ID 使用现有公共输入清洗规则。链接目标必须存在；重复链接、缺失链接、未知字段、稀疏数组和不支持的 target type 均在写入前失败。

## 读取模型

Context summary 只含 ID、版本、类型、标题、状态、更新时间和关联计数。详情返回：

```text
context
linked_situations: 现有安全 Situation DTO 的摘要
linked_knowledge: 现有安全 KnowledgeEntry/当前 revision 摘要
derived_mail_thread_evidence: 从 linked_situations 派生的稳定 email/thread 身份与计数
timeline: context_events，按 created_at、event_id 稳定排序
```

详情不返回邮件 HTML、附件字节、对象路径、会话、token 或未经选择的 Knowledge 正文。关联事项、关联知识、派生邮件/线程证据和时间线均先统计总数，再在 SQL 中以 `LIMIT` 读取；普通详情默认每类 50 项，并返回总数、已返回数和截断状态给适配器使用。

当前 Context Pack 增加可选 `context_id` selector，并仅在显式选择时返回有边界的 Context、关联事项、关联知识和已派生的安全邮件身份；它不做搜索、自动扩展或远端读取。它保留 Context 服务的 50 项读取上限，并在公开投影中对关联事项/知识再次设为 50 项、对证据/时间线设为防御性的 100 项硬上限；输出保留安全的总数与截断信息，并移除内部详情元数据。它先只读检查迁移状态，再以 SQLite read-only 打开已存在数据库；数据库缺失或未迁移时稳定返回 `CONTEXT_PACK_SCHEMA_NOT_READY`，不会初始化 schema、切换 journal mode 或创建 WAL sidecar。

## 稳定入口

### CLI

`zy-mail topic` 是本地 SQLite 适配器，使用 `command-input-v1` / `command-result-v1` 和 `--agent-json`：

```text
topic list [--kind project|topic] [--status active|archived] [--query <text>] [--limit N] [--after <cursor>]
topic show <ctx_id>
topic timeline <ctx_id> [--limit N] [--after <event_id>]
topic create --input <request.json>
topic revise <ctx_id> --input <request.json>
topic link <ctx_id> --input <request.json>
topic unlink <ctx_id> --input <request.json>
```

创建请求为 `{ request_id, actor, kind, title, summary? }`；修订请求为 `{ request_id, actor, expected_version, title?, summary?, status?, reason? }`；链接与解除链接请求为 `{ request_id, actor, expected_version, target: { type: "situation"|"knowledge", id }, reason? }`。所有命令只读写本地 SQLite，不能初始化 `ApiSession`、访问 Coremail 或执行投影。

### HTTP 与 WebUI

受保护 loopback API 使用现有 LocalSession、Host、同源、JSON allowlist 和 request-id 规则：

```text
GET  /api/workspace/contexts
POST /api/workspace/contexts
GET  /api/workspace/contexts/:context_id
PATCH /api/workspace/contexts/:context_id
GET  /api/workspace/contexts/:context_id/timeline
POST /api/workspace/contexts/:context_id/links
POST /api/workspace/contexts/:context_id/unlink
```

所有 mutation 要求 `X-ZyMail-UI: 1`、`Sec-Fetch-Site: same-origin`、loopback Origin 与 JSON Content-Type。OpenAPI DTO 禁止未知字段，公开响应不包含正文、路径、对象键、远端 ID 或凭据。

WebUI 将 Context 置于既有知识工作台的详情/高级入口，而不是新增一级项目管理产品。Context detail 可以打开已关联事项、知识和时间线：事项在同一工作台读取受保护的精确详情，知识切换到 Knowledge Library 并按精确 ID 读取，即使该条目不在当前列表页。邮件跳转继续使用现有 Situation 的邮件/线程证据入口。编辑和链接均显示当前 version，冲突时重新读取而不自动覆盖；切换选择或取消请求后，过期的异步响应不能覆盖当前详情。

## 周期回顾与投影

`digest-summary` 保持邮件统计为主，新增只读、本地的 `office_review` 段：

- 时间范围内创建/更新的 Context 数，按 kind/status 的计数；
- 关联 Situation 的状态、逾期/到期跟进计数；
- 时间范围内创建或修订的 KnowledgeEntry（含 Direct Analysis）计数；
- 不复制邮件、知识正文、附件或私密来源。

`--md` 把上述统计写入同一份本地周期 Markdown；`--json-only` 仍无 Markdown 写入。已有 Obsidian 部署路径可投放该周期 Markdown；写入失败只使本次 digest 失败或保留待部署状态，不能回滚或修改 Context、Situation、KnowledgeEntry。已有 `projection.js` 继续只投影 KnowledgeEntry，维持其 capability gate、三方对账和失败隔离；本阶段不把 Context/Situation 自动投影为独立文件。现有飞书日报/巡逻卡片不因 Context 自动发送，未来需要时另建显式、可验证的投影任务。

这满足“复用已有 Obsidian/飞书/周期统计，只补新对象缺少映射”的最小策略：本地状态始终为真相，周期回顾是受控输出，外部失败不影响本地保存。

## 验收与回退

本地集成场景已覆盖：创建带邮件/线程链接的 Situation，创建 Direct Analysis，创建 Context，分别关联两者，读回稳定详情和不可变时间线；Context Pack 只按显式 ID 返回有边界数据且不改变 SQLite 文件；CLI、HTTP 与 WebUI 读到同一版本与关联；周期 digest 出现统计；故意让 Markdown/投影输出失败后，所有 Context、Situation、Knowledge 表与版本保持不变。边界修复还覆盖了过量关联的 SQL 截断、公开 sensitivity 映射、关联详情跳转和前端乱序响应。

迁移只追加。升级失败可以通过现有 `zy-mail migrate --repair` 重试；未迁移数据库的 Context 入口报告稳定的本地能力错误，不假装空数据。归档 Context 只是状态变更，不删除链接或历史；外部投影禁用、失败或回滚也不删除本地 Context、Situation 或 KnowledgeEntry。
