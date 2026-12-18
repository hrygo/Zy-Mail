# Direct Knowledge Entry Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为已授权的普通交互式文档增加 `analysis` 直接知识条目写入链，复用同一服务供 CLI 与 WebUI 使用，并保留现有 Candidate 接受链和严格 Evidence 语义。

**Architecture:** 先通过安全 SQLite 重建和契约固定 `analysis`、直接写入 DTO、来源状态及错误语义；再由 source resolver 在普通引用和显式快照之间分流，最后由 `knowledge.js` 事务服务统一处理 revision、幂等和 audit。搜索、CLI、HTTP 和 WebUI 只做适配，不复制写入规则。

**Tech Stack:** Node.js `>=22.16.0`、SQLite、现有 workspace service、Fastify、OpenAPI/JSON Schema、Node test runner 与现有 Vitest WebUI 测试。

**Spec:** 本计划依据已确认的直接知识条目要求：`knowledge_entries.kind` 新增 `analysis`；默认使用 email/attachment 稳定引用、fingerprint 和必要 excerpt；仅 `snapshot:true` 创建不可变 SourceVersion/Evidence；revision immutable、`expected_revision`、`req_` 幂等和 audit 必须成立。

**Global Constraints:** 不调用真实邮箱、真实用户数据库或外部服务；所有测试使用临时 SQLite、固定 fixture、fake source adapter 或 Fastify inject；每个任务只能修改其列出的文件；旧 Candidate/Evidence 条目和未涉及的邮件行为保持不变。

---

## 目标与非目标

目标是允许授权的普通交互式文档绕过 Candidate 直接保存为 `kind=analysis`，保存结构化段落标记、稳定来源引用、当前 revision 和 audit，并通过同一 service 支持 Agent CLI 与人类 WebUI 的读写。普通保存默认只保存来源引用、fingerprint 与必要 excerpt；显式 `snapshot:true` 时才在同一事务中固定 SourceVersion/Evidence。

非目标包括：改写 Candidate 接受/拒绝/延后流程；放宽旧 Evidence 的严格来源约束；按主题、`Re:`、本地数据库 ID、thread ID 或 RFC `Message-ID` 猜测 email 来源；自动联网抓取来源；覆盖或删除 immutable revision；引入新的用户、租户、权限或远程服务模型；顺手修改当前工作树中的其他文件。

## 迁移安全约束

- `knowledge_entries` 的现有 `CHECK` 不得用 `ALTER TABLE` 直接修改。注册一个有版本号和 checksum 的迁移，按现有事务性 migration 流程执行安全重建。
- 在现有迁移事务内创建带有“原 CHECK 全部既有值 + `analysis`”的新表，按显式同列列表复制全部数据，再重建原有外键、索引和触发器，验证后才交换表名。
- 迁移必须保留每个旧 `knowledge_entries` 行、主键、revision、Candidate 关联、Evidence 关联及 audit 关联。通过行数、主键集合、关键列 fingerprint、`PRAGMA foreign_key_check` 和 `PRAGMA integrity_check` 验证；任何一步失败都回滚并保留旧表。
- 外键开关和触发器重建必须复用现有迁移约定并恢复原连接状态；不得留下半完成的新表、关闭的外键校验或丢失的触发器。
- 迁移测试必须同时放入旧 kind、已接受 Candidate、严格 Evidence 和存在外键/触发器的 fixture，验证迁移后旧路径仍可读写；不得把旧条目重分类为 `analysis`。

## 公共 DTO、来源状态和错误语义

`KnowledgeKind` 是当前契约中已有的所有 kind 值并增加 `analysis`，不得删除或改名已有值。直接创建 DTO 只接受 `kind: "analysis"`；旧 kind 仍由 Candidate 接受链产生。

直接文档 DTO 固定为以下字段语义：

- `DirectKnowledgeCreateDTO`：`title`、`kind`、`body`、可选 `paragraphs`、必填 `source_refs`、可选 `snapshot`（默认 `false`）和必填 `request_id`。`source_refs` 至少一个元素。
- `DirectKnowledgeUpdateDTO`：可更新的 `title`、`body`、`paragraphs`、`source_refs`、`snapshot`，以及必填 `expected_revision` 和 `request_id`。省略的字段沿用当前 revision；禁止无 `expected_revision` 的覆盖写。
- `ParagraphDTO`：`text` 与可选 `classification`；`classification` 只能是 `quote`、`observation`、`inference`、`recommendation`。未提供分类的正文必须保留为未分类文本，搜索可命中，但读取、证据和事实投影不得把它当作事实。
- `SourceRefDTO`：`type`（`email` 或 `attachment`）、`stable_id`、非空 `fingerprint` 和可选 `excerpt`。email 的 `stable_id` 必须是 Coremail `api_mid`；attachment 的 `stable_id` 必须是现有稳定附件引用，不能用本地 ID、thread ID 或 RFC `Message-ID` 替代。来源暂时无法解析时，保存的引用仍须保留必要 excerpt。
- `KnowledgeReadDTO`：返回 `id`、`kind`、标题/正文、段落分类、`current_revision`、revision 历史、来源对象和 audit 引用。来源对象保留原始 refs/fingerprint/excerpt，并可带 `source_version_id`、`evidence_id`。
- `KnowledgeSearchResultDTO`：至少返回 `id`、`title`、`kind`、`current_revision`、匹配片段、段落分类摘要和 `source_state`，以便 CLI/WebUI 不需要读取数据库内部字段。

`source_state` 只有三个公开值：

- `reference_resolved`：默认引用模式，稳定 ref/fingerprint 已保存且当前可解析；不得创建 `source_versions` 或 `evidence` 行。
- `reference_unavailable`：引用、fingerprint 和已有 excerpt 仍在，但当前无法解析来源；读取应明确显示该状态，不能把 excerpt 宣称为新鲜事实。
- `snapshot_fixed`：调用明确带 `snapshot:true`，来源和 fingerprint 已在同一事务中校验，并固定不可变 SourceVersion/Evidence。

所有写入都由 service 接收 `actor_kind`（`human` 或 `agent`）和 `request_id`。相同 `request_id` 加相同规范化 payload 必须返回第一次结果且不新增 revision/audit；相同 `request_id` 加不同 payload 返回 `IDEMPOTENCY_CONFLICT`。更新必须携带 `expected_revision`，不匹配返回 `REVISION_CONFLICT` 并带当前 revision；revision 只能追加，旧 revision 和 snapshot 记录不可更新/删除。每个真实写入恰好产生一条 audit，幂等重放不重复记审计。

错误语义统一为：`INVALID_REQUEST`/`REQUEST_ID_INVALID`（400，DTO 或 req_ 格式错误）、`KNOWLEDGE_NOT_FOUND`（404）、`SOURCE_REFERENCE_REQUIRED`/`SOURCE_REFERENCE_INVALID`/`SOURCE_FINGERPRINT_MISMATCH`/`SOURCE_SNAPSHOT_UNAVAILABLE`（422）、`REVISION_CONFLICT`/`IDEMPOTENCY_CONFLICT`/`SNAPSHOT_IMMUTABLE`/`LEGACY_ENTRY_PROTECTED`（409）。响应和 CLI 输出都保留稳定 `code`、人类可读 `message`、`request_id`，冲突可附 `current_revision`；不会以普通新邮件或放宽旧 Evidence 的方式降级。

## 顺序任务

### Task 1: schema + contracts

**独占文件范围：**

- Modify: `src/db/migrations/definitions.js`
- Modify: `src/db/migrations/supported-upgrade-sources.json`
- Modify: `contracts/workspace-domain-v1.schema.json`
- Modify: `contracts/workspace-api-v1.openapi.json`
- Modify: `test/workspace-migration.test.js`
- Modify: `test/db-migrations.test.js`
- Create: `test/direct-knowledge-migration.test.js`
- Create: `test/direct-knowledge-contracts.test.js`

**依赖：** 无。输出供 Task 2–6 使用的 schema、OpenAPI 路径、错误码和 migration version。

- [ ] **RED：** 先写临时 SQLite 迁移 fixture，断言旧 kind/Candidate/Evidence/audit/FK/trigger 全部保留、`analysis` 可写；再写契约断言，覆盖直接 DTO、四种段落分类、三个 `source_state` 和稳定错误响应。不得连接真实邮箱或用户库。

  验收命令：`node --test --test-concurrency=1 test/direct-knowledge-migration.test.js test/direct-knowledge-contracts.test.js`

  预期：新增断言因 `analysis` CHECK、直接 DTO、来源状态或错误 schema 尚未实现而失败。

- [ ] **GREEN：** 在 `src/db/migrations/definitions.js` 注册安全重建迁移，并更新受支持升级边界；在 domain schema 保留现有 kind 并加入 `analysis`，在 OpenAPI 固定 create/update/read/search DTO、HTTP 状态和错误 body。迁移执行前后完成行数/主键/fingerprint、外键、索引和触发器核对，失败回滚。

  验收命令：`node --test --test-concurrency=1 test/direct-knowledge-migration.test.js test/direct-knowledge-contracts.test.js`

  预期：PASS；旧 Candidate/Evidence fixture 保持原状态，契约只新增直接入口所需字段。

### Task 2: source refs/snapshot resolver

**独占文件范围：**

- Create: `src/workspace/source-refs.js`
- Create: `test/direct-knowledge-source-refs.test.js`

**依赖：** Task 1 的 schema 和迁移完成；必须调用现有 source/catalog/evidence 原语，不能修改其严格 Candidate/Evidence 行为。

**接口产出：** `normalizeDirectSource(input)` 规范化 `SourceRefDTO`；`prepareDirectSource(tx, normalized, { snapshot })` 返回可写入 revision 的来源状态、refs、fingerprint、excerpt 及可选 SourceVersion/Evidence ID。

- [ ] **RED：** 覆盖 email 使用 Coremail `api_mid`、attachment 稳定引用、缺 ref/fingerprint、错误 ID 类型、fingerprint 不匹配、来源不可解析、`snapshot:false` 不写 `source_versions/evidence`、`snapshot:true` 只在校验成功时创建 immutable pair；断言旧严格 Evidence fixture 仍按原语义工作。

  验收命令：`node --test --test-concurrency=1 test/direct-knowledge-source-refs.test.js`

  预期：PASS 前至少缺少 resolver 导出或 source-state 分流，因此失败。

- [ ] **GREEN：** 实现引用校验和规范化；默认模式只返回 `reference_resolved` 或 `reference_unavailable` 的引用元数据，绝不创建 SourceVersion/Evidence；快照模式在传入事务中解析来源、校验 fingerprint、固定不可变 SourceVersion/Evidence，失败抛 `SOURCE_SNAPSHOT_UNAVAILABLE` 或 `SOURCE_FINGERPRINT_MISMATCH` 且无部分写入。

  验收命令：`node --test --test-concurrency=1 test/direct-knowledge-source-refs.test.js test/workspace-evidence.test.js`

  预期：PASS；现有严格 Evidence 测试与新的引用/快照测试同时通过。

### Task 3: direct knowledge service

**独占文件范围：**

- Modify: `src/workspace/knowledge.js`
- Create: `test/direct-knowledge-service.test.js`

**依赖：** Task 1、Task 2。CLI 和 HTTP/WebUI 只能依赖本任务导出的 service，不得自行拼 SQL 或复制事务逻辑。

**接口产出：** `createDirectKnowledgeEntry(db, dto, context)` 和 `updateDirectKnowledgeEntry(db, entryId, dto, context)`；`context` 至少包含 `actor_kind` 和可注入的时间/事务依赖，返回 `KnowledgeReadDTO` 兼容的当前 revision 结果。现有 `appendRevisionInTransaction` 和 Candidate 接受导出保持兼容。

- [ ] **RED：** 写 service 测试，覆盖直接创建绕过 Candidate、kind 为 `analysis`、段落分类和未分类正文保存、默认引用不落 SourceVersion/Evidence、显式快照落不可变 pair、revision 追加不可变、缺失/过期 `expected_revision`、相同 req_ 重放、相同 req_ 不同 payload、一次 audit，以及旧 Candidate 接受链回归。

  验收命令：`node --test --test-concurrency=1 test/direct-knowledge-service.test.js`

  预期：因 direct create/update 导出或事务语义尚未存在而失败。

- [ ] **GREEN：** 在单事务内完成 request 幂等查找、DTO 规范化、来源准备、entry/revision 写入和 audit；普通文档不写 Candidate；更新只追加新 revision，按 `expected_revision` 做 compare-and-swap；snapshot 的 SourceVersion/Evidence 与 revision 一起提交；旧 Candidate/Evidence 分支原样保留。

  验收命令：`node --test --test-concurrency=1 test/direct-knowledge-service.test.js test/direct-knowledge-source-refs.test.js test/workspace-knowledge.test.js test/workspace-candidates.test.js`

  预期：PASS；幂等重放无新增 revision/audit，冲突不覆盖正文，旧测试无回归。

### Task 4: search/read integration

**独占文件范围：**

- Modify: `src/workspace/search.js`
- Create: `src/workspace/knowledge-read.js`
- Create: `test/direct-knowledge-search-read.test.js`

**依赖：** Task 1、Task 3。输出供 Task 5、Task 6 复用的 read/search 函数和 DTO 映射。

**接口产出：** `readKnowledgeEntry(db, entryId, options)` 返回当前 revision、immutable 历史、段落分类、来源状态和 audit 引用；`searchKnowledge(db, query)` 返回 `KnowledgeSearchResultDTO` 分页结果。结果必须同时兼容 direct `analysis` 和旧 Candidate/Evidence 条目。

- [ ] **RED：** 写本地 fixture 测试：direct 条目可按标题/正文/段落搜索，读取显示当前 revision 与历史；`reference_resolved`、`reference_unavailable`、`snapshot_fixed` 显示不同状态；未分类正文可检索但不进入事实/证据字段；旧严格条目仍按旧 DTO/状态返回。

  验收命令：`node --test --test-concurrency=1 test/direct-knowledge-search-read.test.js`

  预期：因 direct 条目尚未进入共享 search/read projection 而失败。

- [ ] **GREEN：** 在共享查询服务中加入 knowledge projection，保留现有邮件搜索排序和 LIKE/FTS 降级；read 服务只读 immutable revision/source/audit，不把未分类正文提升为事实；不可用来源明确返回 `reference_unavailable`，不自动联网修复。

  验收命令：`node --test --test-concurrency=1 test/direct-knowledge-search-read.test.js test/workspace-search.test.js test/workspace-knowledge.test.js`

  预期：PASS；direct 与 legacy 条目可在同一读/搜接口中区分且无邮件搜索回归。

### Task 5: CLI

**独占文件范围：**

- Modify: `src/cli/command-catalog.js`
- Create: `scripts/pipeline/knowledge-entry.js`
- Create: `test/direct-knowledge-cli.test.js`
- Modify: `skill/references/command-reference.md` (generated)

**依赖：** Task 3、Task 4。CLI 通过通用 command catalog 分发；适配器只解析参数、加载本地 DTO、调用 service/read/search 并映射错误，不访问 Coremail、不直接拼接领域 SQL。

**命令接口：** `zy-mail knowledge create --input <json> --request-id req_<id>`；输入 JSON 是 `DirectKnowledgeCreateDTO`（`request_id` 由 flag 覆盖/校验）。`zy-mail knowledge update <entry_id> --input <json> --expected-revision <n> --request-id req_<id>`；`zy-mail knowledge show <entry_id>`；`zy-mail knowledge search --query <text> [--kind analysis] [--source-state <state>]`。Agent CLI 的 `actor_kind` 固定为 `agent`，成功输出稳定 JSON，失败输出统一 error body。

- [ ] **RED：** 写 CLI fixture 测试，覆盖 create/update/show/search 参数校验、缺稳定来源、`--snapshot` DTO 传递、req_ 重放、revision 冲突、稳定退出码和 JSON 错误字段；所有测试注入临时 DB/service double。

  验收命令：`node --test --test-concurrency=1 test/direct-knowledge-cli.test.js`

  预期：因命令路由或脚本尚未存在而失败。

- [ ] **GREEN：** 接入 `knowledge` 子命令，严格复用 Task 3/4 service；`create/update` 不走 Candidate，`show/search` 走共享 read/search；将 `INVALID_REQUEST`、404、422 来源错误和 409 冲突映射为稳定 JSON/退出码，并保留 `request_id` 与 `current_revision`。

  验收命令：`node --test --test-concurrency=1 test/direct-knowledge-cli.test.js test/direct-knowledge-service.test.js test/direct-knowledge-search-read.test.js`

  预期：PASS；CLI 与 service 的 req_、revision、source_state 语义完全一致。

### Task 6: HTTP+WebUI

**独占文件范围：**

- Modify: `src/webui/routes/workspace.js`
- Modify: `src/webui/server.js`
- Modify: `webui/src/App.tsx`
- Create: `webui/src/workspace/directKnowledgeApi.ts`
- Create: `webui/src/workspace/DirectKnowledgeEditor.tsx`
- Create: `webui/src/workspace/DirectKnowledgeEditor.test.tsx`
- Create: `test/direct-knowledge-routes.test.js`

**依赖：** Task 1–5。HTTP route 复用 Task 3/4 service；WebUI 只调用 HTTP，不复制来源解析、revision 或幂等逻辑；实现时保留工作树已有 WebUI/server 修改。

**HTTP 接口：** `POST /api/workspace/knowledge` 直接创建，`PATCH /api/workspace/knowledge/:id` 带 `expected_revision` 更新，`GET /api/workspace/knowledge/:id` 读取，`GET /api/workspace/knowledge/search` 搜索；旧 Candidate accept 路径保持原样。写请求沿用 loopback Host、LocalSession 和同源保护，读取沿用现有 workspace API 保护，不新增第二套认证。所有响应按 Task 1 OpenAPI 返回 DTO 或统一 error body。

- [ ] **RED：** 写 Fastify inject 测试，覆盖四个路径、LocalSession/同源拒绝、直接写绕过 Candidate、默认引用与显式 snapshot、req_ 重放、409 revision/idempotency 上下文、旧 Candidate 路径回归；写 Vitest 测试，覆盖从当前 email/attachment 上下文带入稳定 ref、四种段落标记、未分类正文提示、保存后 revision 刷新和冲突保留编辑内容。

  验收命令：`node --test --test-concurrency=1 test/direct-knowledge-routes.test.js`

  验收命令：`npm run webui:test -- --run webui/src/workspace/DirectKnowledgeEditor.test.tsx`

  预期：新增 route/component 尚未接入时失败。

- [ ] **GREEN：** route 只做认证、DTO 校验、actor context 组装和 service 调用；WebUI 编辑器展示来源状态、当前 revision 和段落分类，生成并持久复用同一个 req_ 直到成功或用户修改内容，409 时不静默覆盖并允许重新读取后重试；所有错误显示稳定 code/message。

  验收命令：`node --test --test-concurrency=1 test/direct-knowledge-routes.test.js test/direct-knowledge-cli.test.js test/direct-knowledge-service.test.js`

  验收命令：`npm run webui:test -- --run webui/src/workspace/DirectKnowledgeEditor.test.tsx`

  预期：PASS；人类 WebUI 与 Agent CLI 共享同一 direct knowledge service 和来源/revision/idempotency 语义。

## 端到端验收场景

在临时 SQLite、fake email/attachment source adapter、Fastify inject 和 Vitest 渲染环境中，先放入 email `api_mid=mid-1`、attachment 稳定引用 `att-1`、fingerprint `fp-1` 和 excerpt。人类在 WebUI 对该邮件保存一篇 `kind=analysis` 文档，使用 `snapshot:false`、`req_human_001`，包含 `quote`、`observation` 和一段未分类正文；断言得到 revision 1、`source_state=reference_resolved`，`source_versions/evidence` 行数为 0 且产生一条 human audit。Agent 随后用 CLI 读取同一 entry，再以 `expected_revision=1`、`snapshot:true`、`req_agent_001` 添加 `recommendation`；断言得到 revision 2，只在这次写入创建 immutable SourceVersion/Evidence，revision 1 仍不可变且 audit 恰好两条。WebUI 重放 `req_human_001` 必须返回原结果而不新增 revision/audit；再用过期 `expected_revision=1` 更新必须返回 `REVISION_CONFLICT` 并保持 revision 2 正文。最终 read/search 必须显示两个 revision、正确段落标记和来源状态，未分类正文不得出现在事实/证据投影中，同时旧 Candidate/Evidence fixture 的严格状态保持不变。
