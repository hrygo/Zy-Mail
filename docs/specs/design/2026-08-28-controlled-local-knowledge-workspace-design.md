---
title: Zy-Mail 受控本地知识工作区与可选 Obsidian 投影设计
date: 2026-08-28
status: reference
---

# Zy-Mail 受控本地知识工作区与可选 Obsidian 投影设计

> 状态：Implemented — Release 1 验收闭合项已纳入 v1.9.0；后续能力仍按独立 capability gate 发布
>
> 日期：2026-08-28
>
> 修订：v1.2 — 闭合评审发现的契约、规范化、敏感级别、自动应用、LocalSession、外部副作用和首期范围问题
>
> 类型：架构总规格；不直接作为单一实施计划执行

## 1. 执行摘要

本设计把现有“本地文件中心 + 日报 Markdown 部署”重构为 Zy-Mail 专用的受控本地知识工作区。

核心结论：

1. 本地 SQLite 目录与受控对象存储共同组成系统事实源。
2. 邮件、附件、证据、候选知识、正式知识和外部投影是不同领域对象，文件只是物理载体。
3. Obsidian 是用户可选的增强投影，不是事实源；未启用时系统完整可用。
4. 永久笔记不再按日期或邮件批次生成，只保存可复用、可验证、可维护的知识。
5. Agent 负责提出候选，确定性策略负责质量门禁；只有对既有知识的显式可验证事实更新可以自动应用。
6. WebUI 采用决策优先工作台，支持查看、检索、审核、差异与冲突处理，不提供绕过版本控制的自由编辑器。
7. 邮件核心链、知识链和投影链独立提交、独立失败、独立重试。
8. 存量用户通过 Expand → Shadow → Switch → Contract 渐进迁移；不移动、不改写、不删除已有邮件、附件或 Obsidian 笔记。
9. 本地监听地址不是认证；所有工作区 API，包括读取接口，都受严格 Host 校验和本地 UI 会话保护。
10. 邮件、附件、Obsidian 文件和 Agent 输出都属于不可信输入；只有服务器独立验证后的类型化事实补丁才可能自动应用。

本规格是对现有架构的渐进替换，不改变 Coremail 认证与同步、线程回复保护、本地邮件游标、发送后验证、飞书可选集成和邮件事实表的主权。

v1.2 不推翻原架构方向，而是把评审发现的跨层问题固化为可测试的不变量和明确的首期边界：首期只交付只读资源、不可变 Evidence 和人工知识闭环；自动应用、Obsidian 三方对账、历史全量 fingerprint 和旧路径 Contract 均属于后续能力，必须满足本规格的独立门禁后才能启用。在本版本重新获批并拆出实施计划前，不修改运行时代码。

## 2. 背景与当前问题

### 2.1 当前文件中心是路径视图，不是知识工作区

现有 src/webui/services/file-browser.js 和 src/webui/routes/files.js 以三个固定目录为根，提供目录浏览、文本预览和文件下载。它已经具备路径 containment、realpath 和符号链接逃逸检查，但其领域模型仍然是：

~~~text
root + relative path → file or directory
~~~

因此用户只能回答“文件放在哪里”，不能回答：

- 这个附件来自哪封邮件、哪个线程和哪次分析？
- 哪条知识由它支撑？
- 是否已有更新版本或冲突证据？
- 它是永久证据、临时解析结果，还是可以重建的缓存？
- 当前搜索结果为什么命中？

现有 readContent 还会把完整文件读入 Buffer。新工作区需要把路径访问改成资源句柄访问，并为大文件采用流式读取。

### 2.2 当前 Obsidian 产物把运行记录误当成知识

现有 src/artifacts/builders.js 从 agent-analysis-v1 生成按日报窗口组织的 Markdown；scripts/pipeline/obsidian-writer.js 负责把 Markdown 写入邮件目录，并可维护 MOC、Daily Note 和实体 marker。

这条链路具有可靠的原子写、run_id 校验和路径保护，但内容模型存在根本问题：

- 一次日报运行对应一篇笔记，时间边界替代了概念边界。
- 事实、解释、行动项和通知被混在同一产物。
- 同一长期主题会在多个日期重复出现。
- 笔记缺少独立知识身份、版本、有效期和证据关系。
- 当前 builders 没有把 connections 转换成正式知识关系。
- 行动项和日报计数属于运营状态，却被长期保存在知识库。

结果是持续增长的流水账，而不是可复用知识。

### 2.3 已有高价值基础必须保留

本设计复用以下已落地能力：

- emails、attachments、entities 和线程关系继续由 SQLite 保存。
- patrol 与 daily 继续使用独立本地 cursor 和 pipeline_runs。
- briefing-v2 继续是稳定的本地运行快照。
- agent-analysis-v1 继续支撑直接报告、行动项和飞书卡片。
- 邮件搜索继续使用现有 emails_fts v2 及 LIKE 降级路径。
- 搜索索引继续是可删除、可重建的派生数据。
- 配置继续以 config.has("obsidian") 判断 Obsidian 是否启用。
- WebUI 写操作现有 same-origin mutation 防护与乐观并发继续作为兼容基础；新工作区在其上增加覆盖所有 API 的本地会话与 Host 校验。
- migration-backups、维护锁、原子替换和 doctor 状态模型继续复用。

## 3. 设计目标

### 3.1 产品目标

1. 把本地邮件、附件和分析产物组织为可追溯的证据与知识，而不是文件树。
2. 让用户快速审核真正需要判断的候选、冲突和外部编辑。
3. 让 Agent 能以有限、确定、可审计的方式召回既有知识。
4. 让正式知识具有稳定身份、不可变修订、有效期和证据闭环。
5. 让 Obsidian 只承载高价值知识的友好阅读与链接体验。
6. 在不重新配置、不搬迁存量数据的情况下完成升级。
7. 让索引、解析和投影故障不影响邮件核心能力。

### 3.2 工程目标

1. 领域边界清楚：Source、Evidence、Candidate、Knowledge、Projection 分离。
2. SQLite 保存目录、状态、关系和修订；对象存储保存受控二进制内容。
3. 所有公共接口使用不透明资源 ID，不接受本机物理路径。
4. 所有派生内容可重建，所有提交具备幂等指纹。
5. 迁移分阶段、可检查、可恢复、可回退。
6. 临时兼容层集中在适配器中，完成迁移后可以删除，不形成永久双架构。
7. 所有集合 API 首版即提供游标分页；所有 mutation 首版即提供幂等请求 ID、稳定错误和版本冲突语义。
8. Evidence 永远指向不可变 SourceVersion；来源当前值改变时，过去证据仍可复核。
9. SQLite 事务只做短时规范状态写入和持久任务登记，不包含网络、文件解析、LLM 或 Vault IO。
10. 任何能力都按本机实例独立切换；升级过程不依赖远程遥测或用户安装中间版本。

## 4. 非目标

本阶段不包含：

- 通用桌面文件管理器、任意目录浏览或任意文件上传。
- 把 Obsidian Vault 整体导入 Zy-Mail 或把 Vault 变成事实源。
- 自动批量改写、移动、合并或删除已有 Obsidian 笔记。
- 把每封邮件、每个附件或每天日报都投影到 Obsidian。
- 用向量相似度自动断言事实、合并实体或合并知识。
- 内置远程知识库、团队协作服务或云端遥测。
- 改变 Coremail API、浏览器认证、线程回复和发送后验证规则。
- 改变 patrol、daily 的本地 cursor 窗口语义。
- 自动删除存量附件、历史 Markdown 或 legacy archive。
- 在本次架构中新增本地数据库加密、完整备份产品或密钥管理体系。
- 引入多用户账户、远程登录或公网访问；本地 UI 会话只用于保护 loopback HTTP 信任边界。

## 5. 已确认的架构决策

| 决策点 | 采用方案 | 不采用方案 |
|---|---|---|
| 事实源 | SQLite 目录 + 受控对象存储 | Obsidian 或普通文件夹作为事实源 |
| 工作区范围 | Zy-Mail 专用证据/知识工作区 | 通用文件管理器 |
| Obsidian | 可选、选择性、可对账的投影 | 必需依赖或全量双向同步 |
| 存储架构 | 目录数据库 + 不可变内容寻址对象 | 文件系统优先；完整事件溯源 |
| 知识晋升 | 确定性门禁 + 混合审核 | 全自动；全部人工 |
| 自动应用 | 只更新既有知识中的显式可验证事实 | 自动创建、推断、冲突裁决、实体合并 |
| WebUI | 决策优先三栏工作台 | 知识库浏览优先；自由 Markdown 编辑器 |
| 存量笔记 | 原地保留并登记为 legacy | 批量导入、覆盖或删除 |
| 搜索 | 统一入口、分类型索引、词法优先 | 单一大索引；仅向量检索 |
| 升级 | Expand → Shadow → Switch → Contract | 一次性大爆炸迁移；永久双写 |
| 本地 HTTP | 严格 Host + 一次性启动凭据 + 本地会话 | 仅依赖 127.0.0.1、CORS 或不透明 ID |
| Evidence | 不可变 SourceVersion + 固定派生链 | 只记录可变来源定位器与哈希 |
| Agent 权限 | 不可信 Proposal + 服务端 Evaluation + 类型化 patch | 由模型声明置信度并直接改变知识 |
| 异步工作 | SQLite 持久 outbox/job + 幂等消费者 | 内存 fire-and-forget 或跨存储双写 |
| 附件升级 | 统一 AttachmentContentStore，双读比对后逐项切换 | 只兼容 /api/files，遗漏 parsed_path 消费者 |
| 首期交付 | 只读资源 + 可复核 Evidence + 人工 Candidate/Knowledge 闭环 | 首发同时启用自动应用、双向投影和全量历史迁移 |
| API 契约 | 规范字段、状态机、错误、分页、幂等和流式内容契约先于路由实现 | 先写路由再补 Schema |
| 敏感级别 | Source/Evidence/Knowledge 单调不降；仅可对脱敏派生投影执行用户发起的 declassification | 直接降低正式知识或由 frontmatter 降级 |
| 自动应用 | 仅限已登记 fact schema、确定性 extractor 和 renderer 的 `kind=fact/update_fact`，默认长期 shadow | 以自然语言 claim 或模型置信度作为自动写入依据 |

### 5.1 v1.2 评审闭合矩阵

| 评审问题 | 本版本的闭合规则 | 验收位置 |
|---|---|---|
| API 只有路由清单 | 固定机器可读契约文件、DTO 最小字段、流式内容、错误、分页和幂等语义；契约先于路由 | §11.7、§18.2、§18.8 |
| 哈希和 Evidence locator 不可复核 | 固定 hash taxonomy、canonicalization、locator 联合类型和 SourceVersion 状态 | §8.3、§18.1 |
| typed patch 可能留下旧 claim | 引入 fact registry + renderer，首期只允许 `kind=fact` | §10.2.1、§10.6、§18.6 |
| 敏感级别存在降级冲突 | 正式来源/证据/知识单调不降，declassification 只生成脱敏派生投影 | §9.5、§13.1、§13.5 |
| LocalSession 与旧客户端边界不清 | 固定 Host allowlist、bootstrap 线协议、LocalClient 和旧客户端清单 | §9.3、§11.7、§18.4 |
| 外部副作用可能重复 | 按 job kind 定义 receipt、sent_unverified、needs_action 和恢复点 | §8.2、§14.1、§18.5 |
| 候选批次/迁移/容量状态不完整 | 增加 candidate batch、external re-stat、回滚不覆盖 live DB 和容量保护 | §8.2、§16.2、§16.6、§18.1 |
| 首期范围过大 | Release 1 固定为切片 0–2，其余能力独立发布和独立批准 | §19、§22 |

## 6. 领域模型

### 6.1 Source

Source 是原始来源身份，而不是任意文件。

首期来源包括：

- SQLite 中的邮件；
- 邮件附件；
- 附件解析结果；
- 已登记的 legacy 文件；
- 已登记的 legacy Obsidian 笔记。

Source 只表达“内容从哪里来”，不代表其结论已经可信。

Source 身份与 Source 内容版本必须分离：

- Source 是稳定身份，例如某封邮件、某个附件或某个 legacy 文件。
- SourceVersion 是该来源在某一时点的不可变内容版本，至少保存 canonical_hash、字节资源、捕获时间、可用性和派生信息。
- emails、attachments 等现有业务行可以继续更新当前状态，但 Evidence 不得直接绑定这些可变行的当前正文。
- 同一来源内容未变化时复用已有 SourceVersion；内容变化时追加新版本，不覆盖旧版本。

### 6.2 Evidence

Evidence 是对 Source 中某一可定位片段的稳定引用。

一个 Evidence 至少包含：

- 不透明 evidence_id；
- source_id、source_version_id 与承载内容的 resource_id；
- 定位器，例如邮件正文区段、附件页码、表格区域或解析文本范围；
- 当时的内容哈希；
- 必要的短显示摘要；
- 敏感级别；
- 创建时间与生成方式；
- 解析器/工具名称与版本、规范化版本、输入哈希和派生输出哈希。

普通资源登记阶段不复制整封邮件或整份附件。Candidate 进入人工接受或自动应用前，EvidenceService 必须把其依赖的规范来源版本固定为不可变对象；若来源已经是 managed_object，可以直接 pin。external_legacy 无法固定、数据库当前值与 source_hash 不一致或派生链无法重建时，Evidence 标记为 unverifiable，禁止自动应用，也禁止创建正式 Knowledge revision。用户可以延期、拒绝或补充并固定正确来源，但不能用一次确认绕过正式知识的证据不变式。

因此 source_hash 不只是变化探针，Evidence 还必须能够读取当时版本。display_excerpt 可以重新生成，但其生成输入必须是固定 SourceVersion，而不是来源的最新状态。

### 6.3 Candidate

Candidate 是 Agent 或确定性规则提出的知识变更建议。

它可以表达：

- create：创建新知识；
- update_fact：更新既有知识中的显式事实；
- supersede：用新结论替代旧知识；
- conflict：报告证据冲突；
- merge 或 split：建议合并或拆分知识；
- operational_only：仅作为本轮运营信息，不进入知识库。

Candidate 不是正式知识，不能直接进入 Obsidian。

Agent 生成的是 CandidateProposal，属于不可信输入；CandidateEvaluation 由服务端按固定 policy_version 独立计算。Agent 可以表达建议与自评置信度，但不能设置门禁结果、敏感级别、审核状态、自动应用权限或知识当前指针。

### 6.4 Knowledge

Knowledge 是经过策略门禁或用户审核后接受的长期资产。

首期知识类型：

- decision：已作出的决定及其原因和影响；
- constraint：必须遵守的约束与边界；
- rule：可重复适用的业务或工程规则；
- fact：对持续对象的明确事实；
- lesson：可复用经验及适用条件；
- relationship：经过确认的实体或知识关系。

Knowledge 具有稳定 ID，内容通过不可变 revision 演进。当前状态可以是 active、superseded、expired 或 archived。

relationship 类型用于保存“关系本身就是需要解释和引用的知识”时的正文与修订；knowledge_links 只保存知识条目之间的有类型边。二者不得为同一语义事实建立两套互相竞争的当前状态。

Knowledge 的敏感级别至少继承其全部支撑 Evidence 的最高级别；自动流程和 Agent 只能提升，不能降低。

### 6.5 Projection

Projection 是 Knowledge 在外部介质中的呈现。

首期投影包括：

- Obsidian Markdown；
- Obsidian Bases 入口；
- 可导出的 Markdown 或 JSON；
- WebUI 阅读 DTO。

删除、修改或损坏 Projection 不改变 Knowledge 本身。

## 7. 总体架构与数据流

~~~text
Coremail / local files
          │
          ▼
SQLite mail facts ───────► workspace resource catalog
          │                         │
          │                         ▼
          │                 immutable object store
          │                         │
          ▼                         ▼
briefing-v2 ─────► operational analysis ─────► report / actions / Feishu
                         │
                         └────► candidate batch
                                      │
                                      ▼
                           deterministic policy gate
                              │               │
                              ▼               ▼
                         review queue    safe auto-update
                              │               │
                              └──────┬────────┘
                                     ▼
                          immutable knowledge revision
                                     │
                    ┌────────────────┴───────────────┐
                    ▼                                ▼
              WebUI workspace                optional projections
                                                └─ Obsidian
~~~

三条链路拥有独立提交边界：

1. 邮件核心链：同步、SQLite、briefing、运营分析、报告和行动项。
2. 知识链：上下文召回、候选、质量门禁、审核和修订。
3. 投影链：投影任务、Markdown/Bases、外部变更检测和冲突。

知识或 Obsidian 失败不得回滚邮件窗口；Obsidian 失败不得回滚知识修订。

提交协议统一为“规范状态 + 本地 outbox 同事务，副作用提交后执行”：

- 邮件机械阶段事务提交 pipeline run/snapshot，并只登记下一步分析请求或回执期待；不等待 LLM、网络或 Vault。
- 通过 run_id/snapshot 校验的 agent-analysis-v1 在第二个短事务登记 operational_delivery 与 candidate job，避免在分析结果尚不存在时预创建业务候选。
- KnowledgeService 提交 revision、current pointer、审计事件与 index/projection job；对象或投影失败不制造第二套事实源。
- ProjectionService 只提交对账状态；外部文件永远不反向覆盖当前知识。
- 每条链有自己的 status、attempt、last_error 和完成定义。上游只依赖下游 job 已被可靠登记，不依赖它已经成功执行。
- 旧 CLI/Agent JSON 的对外成功语义在 Shadow 期间保持不变；新增细分状态只能兼容扩展。

“独立提交边界”明确指执行结果和失败传播边界，不要求每条链完全分离数据库。允许 Knowledge revision 与 projection job 在同一短 SQLite 事务中原子登记；该事务不包含 Vault IO，且 Knowledge revision 提交成功后 projection 仍可独立失败、重试或进入 needs_action。任何实现都不得把“projection 已同步”作为 Knowledge revision 的提交条件。

## 8. 存储架构

### 8.1 目录布局

在 ZYMAIL_HOME 下新增独立工作区根：

~~~text
workspace/
├── objects/
│   └── sha256/ab/cd/<full-hash>
├── cache/
│   ├── extracted/
│   ├── previews/
│   └── indexes/
├── exports/
├── quarantine/
├── trash/
└── tmp/
~~~

规则：

- objects 是内容寻址、不可变对象。
- cache 是可删除、可重建的派生数据。
- exports 是显式用户导出，不参与事实判断。
- quarantine 保存未通过 MIME、大小或解析安全检查的输入。
- trash 用于可恢复删除；首期不自动永久清空。
- tmp 只允许同一文件系统上的原子落盘中间文件。

物理路径只在内部存储适配器中出现，不进入 WebUI DTO、审计消息或知识 frontmatter。

### 8.2 核心表

以下表与现有邮件业务表共用 mail.db，以便使用同一 SQLite 事务、备份和完整性检查；对象内容仍在受控文件系统中。

#### workspace_sources、来源关联表与 source_versions

workspace_sources 是所有来源的规范父表：

- source_id、source_kind、version；
- current_source_version_id；
- lifecycle_state、sensitivity；
- created_at、updated_at。

不使用 source_table/source_pk 多态外键。每种 database_native 来源通过真实关联表绑定现有业务表：

- email_sources(source_id → workspace_sources, email_id → emails)；
- attachment_sources(source_id → workspace_sources, attachment_id → attachments)；
- legacy_file_sources(source_id → workspace_sources, root_key、relative_path 与登记时文件身份)，其中 root_key 是存储适配器的封闭 allowlist 键，不是任意路径；
- derived_sources(source_id → workspace_sources, parent_source_version_id → source_versions)。

source_versions 保存不可变来源内容：

- source_version_id、source_id、version_no；
- canonical_hash、canonicalization_version；
- content_resource_id；
- verification_state：pending_fingerprint、verified、superseded；
- availability：available、missing、changed_external、unverifiable；
- captured_at、created_by；
- parser_name、parser_version、transform_config_hash、derived_output_hash。

database_native 现有行只是来源当前状态；进入正式知识的 Evidence 必须指向固定 source_version_id。来源关联表的真实外键和唯一约束负责完整性，不依赖应用层解释动态表名。

首期规范内容规则固定为：附件和普通 legacy 文件使用原始字节；Obsidian legacy 笔记使用原始 UTF-8 字节及换行规范版本；邮件优先固定原始 RFC822，无法取得时使用带 schema_version 的确定性 JSON，字段只含发件/收件信息、主题、日期、规范 text/html 正文和附件身份；解析结果使用 parser/version/config 生成的规范 UTF-8 或结构化 JSON。canonicalization_version 变化必须追加 SourceVersion，不能就地重算旧哈希。

#### workspace_resources

保存资源目录：

- resource_id、version；
- kind；
- storage_class：managed_object、external_legacy、database_native、derived_cache；
- object_hash 与内部 object_key；
- media_type、size、sensitivity；
- lifecycle_state；
- retention_policy、pinned_at、pin_reason；
- created_at、updated_at。

source_versions.content_resource_id 单向指向 workspace_resources，避免资源表与版本表形成循环外键。公共接口只暴露 resource_id。object_key、legacy 路径和现有数据库主键只在对应存储/来源适配器内部解析。

#### evidence_refs

保存稳定证据定位：

- evidence_id；
- source_id、source_version_id、resource_id；
- locator_type 与 locator_json；
- source_hash；
- display_excerpt；
- sensitivity；
- availability；
- derivation_json；
- created_by、created_at。

#### knowledge_candidates

保存候选与策略结果：

- candidate_id、candidate_batch_id、fingerprint、version；
- run_id 与 pipeline；
- operation；
- target_entry_id 与 expected_revision；
- proposal_schema_version 与 proposal_json；
- evaluation_schema_version、policy_version 与 evaluation_json；
- extractor_id、extractor_version 与 fact_schema_version；
- retrieval_trace_id；
- status；
- decided_by、decided_at、decision_reason；
- created_at、updated_at。

version 从 1 开始，每次候选状态或决策字段变化原子递增，decision API 的 expected_version 与它比较。candidate_batch_id 必须指向同一批提案的持久批次记录；批次允许部分失败，但必须能区分“无候选”和“候选生成未完成”。

fingerprint 的规范算法固定为 SHA-256(schema_version、operation、target_entry_id 或空、expected_revision 或空、fact_schema_version、extractor_id/version、policy_version、规范化业务内容、按 evidence_id 规范排序后的 source_hash + locator_hash + derivation_hash)。update_fact 的业务内容只取类型化 patch 与 scope_hash，不取标题措辞；create/supersede/conflict/merge/split 取规范化知识字段和关系。run_id、时间戳和 Agent 自评置信度不参与 fingerprint；目标修订、事实值、范围、证据版本、定位器、extractor 或 policy 版本变化时必须产生新 fingerprint。相同业务内容在 policy 版本不变时仍只保留一个候选；policy 版本变化时重新评估并产生新指纹。

#### knowledge_candidate_batches

保存候选批次的完整性与重试边界：

- candidate_batch_id、run_id、pipeline；
- proposal_schema_version、batch_fingerprint、expected_count、accepted_count、rejected_count、failed_count；
- status：generated、evaluating、succeeded、partial、failed；
- source_high_water、knowledge_high_water、retrieval_trace_id；
- created_at、updated_at、completed_at、last_error_code。

batch_fingerprint 对规范化提案列表排序后计算；同一 run、同一知识高水位和同一提案内容只能登记一个批次。`succeeded` 表示所有提案都有业务或技术终态；技术失败只能是 `partial/failed` 并由持久 job 重试，不能把批次误报为“零候选成功”。

#### knowledge_entries 与 knowledge_revisions

knowledge_entries 保存稳定身份和当前指针：

- entry_id、kind、status、version、identity_key；
- current_revision_id；
- sensitivity；
- created_at、updated_at。

knowledge_revisions 保存不可变内容：

- revision_id、entry_id、revision_no；
- parent_revision_id；
- title、claim、context、rationale、implications；
- facts_json、fact_schema_version、scope_hash；
- valid_from、valid_until；
- content_hash；
- authored_by、created_at。

facts_json 保存允许类型化更新的规范事实槽；没有规范事实槽的自由文本 revision 永远不能自动 update_fact。identity_key 仅对已经登记规范身份的类型化事实生成，首期为 `kind + entity_id + fact_path + canonical_scope` 的 SHA-256；有 identity_key 的 entry 唯一，无法形成稳定 identity_key 的自由知识必须由人工处理重复。更新知识只能追加 revision，并以 expected_revision 做乐观并发检查。

#### candidate_evidence、knowledge_evidence、knowledge_links 与 knowledge_aliases

- candidate_evidence 连接候选与 evidence，使门禁不依赖 proposal_json 中未经约束的 ID。
- knowledge_evidence 连接 revision 与 evidence，并记录 support、contradict、context 等关系。
- knowledge_links 保存 supersedes、relates_to、depends_on、applies_to 等有类型关系；每条 link 都有方向、端点类型、scope 和来源 Evidence。
- knowledge_aliases 保存 merge/split 后的旧 ID、别名和规范目标，使旧链接始终可以解析。

关系必须有方向、类型和来源，不能只保存无语义 backlink。若“关系”本身具有独立 claim、适用范围和证据，则必须创建 `kind=relationship` 的 Knowledge entry，并由 `knowledge_links` 只保存该关系 entry 与其他 entry 的连接；若关系只是连接语义，则不得再创建第二个竞争的 relationship entry。服务端以规范关系键检查重复，用户接受冲突时保留双方历史，不静默合并。

#### workspace_projections

保存投影对账状态：

- projection_id、adapter、entry_id、version；
- projected_revision_id；
- external_locator；
- base_revision_hash；
- renderer_version、base_rendered_object_hash、base_semantic_hash；
- exported_content_hash；
- observed_content_hash；
- observed_file_identity；
- state；
- last_exported_at、last_observed_at、last_error。

`workspace_projection_policies` 保存每个本机实例、adapter 和用户决策的有效边界：`policy_id`、`adapter`、`max_sensitivity`（`normal` 或 `confidential`；`restricted` 永不作为投影上限）、`version`、`decided_by`、`decided_at`、`reason`。旧 `config.has("obsidian")` 只初始化 `normal-only` 的兼容策略，不写入 confidential 授权；提升边界必须经过受保护 mutation 和审计，降低边界可以立即生效且不需要 declassification。

#### retrieval_traces、api_idempotency、workspace_jobs、workspace_events 与 workspace_migrations

- retrieval_traces 保存规范化 query_hash、允许审计的 query_class、过滤器、索引版本、source_high_water、indexed_high_water、召回顺序、得分解释、截断原因和内容哈希；默认不保存原始查询、完整关键词或重复正文，确需显示时只保存按敏感策略脱敏后的摘要。
- api_idempotency 保存 mutation request_id、operation、request_hash、result_type/result_id、response_status、最小响应快照、expires_at、state（live/tombstone）与 tombstone_until；不得保存凭据、正文或附件内容。response snapshot 到期可以清空，但 request_id、operation、request_hash 和结果指针必须保留为不可重用 tombstone；若实例需要回收 tombstone，必须先改变 request_id 命名空间/密钥版本，不能在同一命名空间复用旧 ID。
- workspace_jobs 是本地 transactional outbox，保存 operational_delivery、candidate、index、projection、reconciliation、migration_fingerprint 和 GC report 任务。
- workspace_events 保存本地审计事件，不保存邮件或附件全文。
- workspace_migrations 与 migration_items 保存阶段、检查点、数量、差异和回滚信息。

workspace_meta 为 resource、evidence、knowledge 分别保存单调 source_generation 与 indexed_high_water，更新和 job target_generation 在同一事务提交。

workspace_events 是审计日志，不承担完整事件溯源；当前状态仍由规范表直接保存。

workspace_jobs 至少包含：

- job_id、kind、dedupe_key、version；
- aggregate_id、aggregate_version、payload_hash；
- payload_schema_version、payload_json；
- priority、budget_class；
- status：pending、leased、retry_wait、succeeded、sent_unverified、needs_action、dead_letter、cancelled；
- outcome：success、retryable、degraded、rolled_back、needs_action；
- attempt、max_attempts、available_at；
- lease_owner、lease_expires_at；
- last_error_code、last_error_at；
- created_at、started_at、completed_at。

dedupe_key 固定为 SHA-256(kind、aggregate_id、aggregate_version、payload_hash)，不包含 attempt、lease、时间戳或 worker 身份。payload_json 只保存执行所需的稳定 ID、版本、策略和哈希，不保存来源全文或认证信息。

生产者必须在规范状态变化的同一 SQLite 事务中登记 job。消费者通过 version 与条件 UPDATE/RETURNING 原子租约，并在长 IO 期间有界续租；租约过期后可以恢复。状态只允许 pending/retry_wait → leased → succeeded，或 leased → retry_wait/dead_letter；cancelled 只允许从尚未产生外部副作用的 pending/retry_wait 进入。失败采用有上限的指数退避与抖动，超过上限进入 dead_letter/needs_action。消费者按 dedupe_key 幂等，重复执行不能产生第二个 revision、文件或通知。

`leased → sent_unverified/needs_action` 是外部副作用无法安全确认时的终态，不得被旧的 retry/dead-letter 规则覆盖；只有经过回执核对或用户决定后才能进入 succeeded、cancelled 或受控重试。本段扩展了上面的基础状态转换，`sent_unverified/needs_action` 必须作为 Schema 中明确的终态和可审计恢复入口。priority/budget_class 保证 operational_delivery 高于 candidate/index/projection，高成本 migration_fingerprint 与 GC report 最低；低优先级采用 aging 防止永久饥饿。历史哈希、索引重建和 reconciliation 必须分批让出事件循环与数据库写锁，不能挤占收件同步和用户审核。

“幂等消费者”不等于外部副作用天然 exactly-once。每个 job kind 必须在 `workspace-job-v1` 中声明副作用、完成标记和恢复方式：

- `candidate`、`index`、`migration_fingerprint`、`reconciliation` 和 `GC report` 只能产生本地可按 dedupe_key 重放的状态；
- `projection` 以目标 projection_id + revision + observed file identity 为幂等键，临时文件原子替换后必须回读字节/语义哈希；崩溃恢复先检查目标哈希，再决定重试；
- `operational_delivery` 的 action-items 使用数据库唯一键幂等，Feishu 等不可天然幂等的通知必须持久保存 provider receipt。服务端已接受但 receipt 未确认时状态为 `sent_unverified`/`needs_action`，禁止自动重发；
- `export` 必须先登记唯一 export_id，再以内部 resource_id 写入受控目录，重复执行先回读已有 resource，不接受用户物理路径；
- lease 过期只能允许安全重试的 job 被接管。dead-letter 重新入队必须有用户/运维决定、reason 和审计；非幂等副作用没有 receipt 时只能人工核对，不能靠增加 attempt 自动突破。

每个 job 都必须定义“副作用前、已产生副作用、完成提交”三个检查点。任何检查点后的进程终止都必须写入明确的 `outcome`（`success`、`retryable`、`degraded`、`rolled_back` 或 `needs_action`）及 reason_code；`retryable/degraded` 是 outcome，不是 status。不得留下无法解释的 unknown 状态。job payload 不保存正文，但必须包含恢复所需的稳定 ID、版本、目标哈希和 provider receipt 引用。

Job 状态机的权威转换为：`pending/retry_wait → leased → succeeded`；`leased → retry_wait/dead_letter/sent_unverified/needs_action`；`pending/retry_wait → cancelled` 仅限尚未产生外部副作用。`sent_unverified` 和 `needs_action` 必须由回执核对或用户/运维决定显式离开，不能由普通 worker 自动改回 `leased`。`dead_letter → pending` 只允许经过独立人工/运维决定、receipt 核对、reason 和 requeue_id 审计后执行，并递增 job version；不能被普通重试循环隐式恢复。

SQLite 同一时刻只有一个 writer。事务内只允许同步、短时的状态写入、约束检查和 job 登记；文件写入、解析、哈希历史大文件、网络、LLM、Obsidian 与索引构建都在提交后执行。

核心唯一性约束至少包括：

- 每个来源关联表的业务外键唯一，且 source_id 唯一指向 workspace_sources；
- 同一 source_id 下 version_no 与 canonical_hash 不重复；
- evidence_refs.resource_id 必须等于其 source_version_id 的 content_resource_id；需要引用解析结果时先建立 derived Source/SourceVersion；
- managed_object 的 object_hash 可复用；
- knowledge_candidates.fingerprint 唯一；
- api_idempotency 中 operation/request_id 唯一；
- workspace_jobs.dedupe_key 唯一；
- knowledge_candidate_batches.batch_fingerprint 唯一，且 knowledge_candidates.candidate_batch_id 必须存在；
- 同一 entry_id 下 revision_no 与 content_hash 不重复；
- 同一 fact identity_key 唯一；普通自由文本 entry 的 identity_key 为 NULL，不以模糊标题做唯一约束；
- 同一 adapter 与 entry_id 只有一个当前投影；
- 所有候选、知识和投影关系均通过外键指向现存身份。

### 8.3 规范化、哈希与可验证不变量

本节是规范契约，不是实现建议。首个工作区切片必须把这些规则落成机器可验证的 Schema、canonicalizer、fixture 和 invariant test；实现不得自行选择另一套编码或哈希语义。

#### 不透明身份

公共 ID 使用带领域前缀的不透明字符串，例如 `src_`、`sv_`、`rs_`、`ev_`、`kc_`、`kn_`、`kr_`、`pj_` 和 `job_`，后接固定长度的小写 base32url 随机部分。ID 不编码数据库主键、路径、邮件地址、时间或主题；前缀只用于输入校验和错误分类，不用于推断内部存储位置。公共 DTO、日志、审计、frontmatter 和 page token 均不得暴露物理路径或本地数据库主键。

#### 哈希语义

| 字段 | 规范输入 | 用途 |
|---|---|---|
| `canonical_hash` | SourceVersion 的规范字节 | 来源版本身份与 Evidence 固定 |
| `object_hash` | resource 实际存储字节 | 对象完整性；即使字节相同也不与 `canonical_hash` 互换 |
| `source_hash` | Evidence 创建时复制的 `source_versions.canonical_hash` | 只读快照，不允许独立计算或指向当前来源 |
| `content_hash` | revision 字段的规范 JSON（含 `fact_schema_version`） | 知识修订幂等与不可变身份 |
| `payload_hash` | job 执行所需 payload 的规范 JSON | job 幂等 |
| `scope_hash` | 规范化适用范围对象 | 类型化事实作用域匹配 |
| `old_value_hash` | 当前 fact slot 的规范 typed value | 自动更新的乐观匹配 |
| `locator_hash` | locator 联合类型的规范 JSON | 区分同一 SourceVersion 上的不同证据片段 |
| `derivation_hash` | parser/version/config 与父版本关系的规范 JSON | 固定派生链身份 |
| `base_rendered_object_hash`、`exported_content_hash`、`observed_content_hash` | Obsidian 文件原始字节 | 投影三方对账 |
| `base_semantic_hash` | frontmatter + 正文 AST 的规范化语义树 | 排除换行、属性顺序和 renderer 噪声 |

哈希字段不得互换。每类哈希都使用独立 domain tag、对应 schema/canonicalization version 和规范字节作为 SHA-256 输入，防止不同语义的相同字节互相冒充。所有规范 JSON 使用 UTF-8、LF、对象键按 Unicode code point 排序、数组保持语义顺序、无多余空白；数字、日期、时区、空值和 Unicode 处理由对应 Schema 固定。原始内容需要保真的来源先保存原始对象，再按 `canonicalization_version` 计算逻辑哈希；canonicalization 版本改变必须新增 SourceVersion。

首期来源规范固定为：RFC822 邮件使用捕获到的原始字节（`rfc822-raw-v1`，不改写换行）；API 无法取得原文时使用字段白名单、固定字段顺序和固定空值规则的 `email-json-v1`；附件和 legacy 文件使用原始字节（`raw-bytes-v1`）；解析文本使用 UTF-8、LF、不 trim 的 `derived-text-v1`；结构化解析 JSON 使用上述规范 JSON 规则。source 的原始哈希和规范哈希都必须被记录，不能用 provisional fingerprint 支撑 Evidence 或自动应用。

#### Evidence locator 与来源版本状态

首期 `locator_type` 只允许以下带版本化 Schema 的联合类型：`message_header`（header 名称与 occurrence）、`text_range`（resource_id、坐标单位、start、end、excerpt_hash）、`file_byte_range`（start、end）、`attachment_page`（页码、渲染器版本和可选区域）和 `table_range`（sheet、单元格范围、extractor 版本、值哈希）。所有 locator 必须同时记录坐标空间、输入 SourceVersion 和派生链；不能只保存模糊关键词或“附近文本”。`display_excerpt` 的哈希输入必须是固定 SourceVersion/derived resource，不得从来源当前值重新生成。

SourceVersion 状态为 `pending_fingerprint → verified → superseded`，并可从 `verified` 转为 `missing` 或 `unverifiable`。`changed_external` 只表示尚未固定的 external_legacy 当前观察值发生变化：系统创建新 SourceVersion；已 pin 的历史 SourceVersion 及其 managed object 保持 `available`，不得被标记为变化或覆盖。Evidence 校验必须依次确认 SourceVersion、resource、object_hash、locator 坐标和 excerpt/value hash；任一步失败返回 `EVIDENCE_STALE` 或 `EVIDENCE_UNVERIFIABLE`。

derived Source 的唯一身份由 `parent_source_version_id + parser_name + parser_version + transform_config_hash + output_schema_version` 决定。解析器升级只产生新 derived SourceVersion，不改写旧派生内容。

#### 必须保持的不变量

- `evidence_refs.source_version_id` 必须属于 `source_id`，且 `resource_id` 必须等于该 SourceVersion 的 `content_resource_id`。
- 正式 Evidence 必须指向可读取的 `verified/available` SourceVersion；provisional、changed_external、missing 和 unverifiable 只能保留在候选或迁移状态。
- 所有 revision、projection 和 job 的幂等键都由规范字节计算，不包含时间、租约、worker 或重试次数。
- 任何公共读取都先解析不透明 ID，再通过目录记录得到内部位置；不存在“ID 直接拼路径”的回退。

## 9. 文件生命周期与安全

### 9.1 分层保留

| 内容 | 默认性质 | 删除策略 |
|---|---|---|
| 邮件事实、资源身份、证据定位、知识修订 | 永久规范数据 | 只能显式归档或受控迁移 |
| 被 Candidate/Knowledge Evidence 引用的 SourceVersion 对象 | 自动 pin | 引用解除、保留检查与用户确认前不删除 |
| 被正式知识引用的原始附件 | 自动 pin | 知识引用解除并经用户确认前不删除 |
| 当前 projection 的 base_rendered_object | 对账基线 | projection 终止且冲突/回滚窗口结束后才可回收 |
| 用户手动 pin 的原件 | 永久保留 | 用户显式解除 |
| 未引用的新附件原件 | 可配置保留 | 首期只报告候选，不自动删除 |
| 解析文本、缩略图、预览、索引 | 可重建缓存 | 按预算自动回收 |
| 日报 Markdown、旧 staging/archive | legacy | 原地保留，只报告重复与可回收空间 |

GC 首期采用 report-only。任何自动永久删除都需要独立设计批准。

由于对象、SourceVersion 和回滚窗口只增不删，必须同时定义本机容量保护：workspace、objects、cache、tmp 各自有可观测预算和最小可用空间阈值。超过 cache/tmp 预算时先暂停可重建任务；接近 workspace 最小空间时暂停历史 fingerprint、导出和 GC report 之外的低优先级写入，并在 doctor/status 标记 `needs_action`。不得因磁盘压力自动删除被 pin 的对象、Evidence、知识修订或用户文件；用户清理只能通过后续独立的可恢复/确认流程。

### 9.2 内容寻址写入

受控对象写入顺序：

1. 流式写入 workspace/tmp，同时计算 SHA-256、字节数和 MIME。
2. 执行大小、格式和安全策略。
3. fsync 文件及必要目录。
4. 原子移动到 objects/sha256 对应位置。
5. 在 SQLite 事务中登记资源与幂等任务。
6. 对象已存在时复用同一内容，不制造副本。

对象落盘而数据库提交失败时，由恢复任务识别为未引用对象；数据库已登记而对象缺失时资源状态为 missing，不能伪装成可用。

### 9.3 威胁模型与本地 HTTP 信任边界

受保护资产包括邮件正文、附件、Evidence、Knowledge、审核决定、审计记录、本地会话和对象存储。主要不可信边界包括：

- 浏览器到 loopback HTTP 的每一个请求；
- 可被伪造的 Host、Origin、Fetch Metadata 和 DNS 解析结果；
- 邮件、附件、legacy 文件和 Obsidian 文件内容；
- Agent/LLM 输出及其自报置信度；
- 解析器、文件系统竞态和外部同步软件。

绑定 127.0.0.1、CORS、same-origin mutation、不透明 ID 和“只有本机用户”都不能单独充当认证。除 bootstrap exchange 和最小 liveness 外，所有 /api 路由，包括 GET、Range、下载、旧 /api/files 和详细状态，统一经过 LocalSessionService：

1. 服务端只接受与实际监听地址、端口完全匹配的 Host；不得根据未验证的 request.headers.host 构造信任来源。
2. 对通过严格 Host 校验的初始文档导航，服务端返回 no-store、无业务数据的 bootstrap 页面，并在响应体中注入一次性高熵 nonce；CLI/桌面仍只需打开原有 127.0.0.1 URL，现有书签也无需重新配置。跨来源脚本即使触发导航，也不能读取该响应体。
3. bootstrap 页面在同源内只允许交换一次 nonce；成功后从 DOM/内存清除 nonce，并换取 host-only、HttpOnly、SameSite=Strict 的本地会话。会话默认空闲 12 小时、绝对 7 天到期，服务重启轮换签名密钥；未来启用 loopback HTTPS 时同时设置 Secure。到期后刷新页面自动重新 bootstrap，不出现账户登录或配置向导。
4. nonce 和会话只保存在内存或权限受控的本地会话存储，不进入 query string、日志、审计、Obsidian、导出文件或长期配置。
5. Origin、Sec-Fetch-Site、JSON Content-Type 和 x-zymail-ui 继续作为纵深防护；mutation 仍要求 expected_version/request_id。
6. bootstrap exchange 只接受一次性 nonce、严格 Host、规定方法和 Content-Type，并限速；唯一其他例外是现有 /api/health。为保证安装器、doctor、WebUI 刷新和存量脚本无感升级，/api/health 保留既有 status/service/dataVersion/sync 形状与语义，但不得新增 workspace、knowledge、路径、配置或正文信息。其他会话缺失、过期、Host 不合法或来源不合法的读取与写入都失败关闭。静态启动页不能泄漏业务状态。

所有页面与 API 设置 no-store、X-Content-Type-Options: nosniff、Referrer-Policy: no-referrer 和禁止 framing 的 CSP；CSP 默认只允许 self，不以宽松 CORS 替代会话验证。

Obsidian 中的证据链接只包含 evidence_id 和固定本机路由，不包含 nonce 或 session。没有有效会话时，链接只引导重新通过 Zy-Mail 受控入口打开。

该边界只防止浏览器跨来源、DNS rebinding、偶然暴露和未授权本地 HTTP 读取，不声称抵御已获得同一 OS 用户权限的恶意进程。后者属于本阶段明确记录的剩余风险。

#### LocalSession 线协议与客户端矩阵

LocalSession 的线协议在首期固定如下：

1. WebUI 只绑定显式 loopback 地址。服务启动后根据实际监听结果生成 Host allowlist；默认只允许 `127.0.0.1:<port>` 和 `[::1]:<port>` 中确实被监听的项。`localhost`、通配地址、反向代理转发头、DNS 解析结果、Host 尾点、用户信息和任意其他端口都不自动信任；若产品未来显式支持其他 loopback 端点，必须作为版本化配置加入 allowlist 并通过同一安全测试。
2. 内置页面的初始导航仅返回 `text/html`、`Cache-Control: no-store` 的静态启动页和一次性 nonce。页面不包含邮件数量、路径、配置、索引、迁移或用户身份。nonce 只存在于响应 DOM 和页面内存；服务端不把它写入 access log、错误、审计或持久表。
3. `POST /api/local-session/bootstrap` 只接受 `application/json`，请求体严格为 `{ "nonce": "..." }`，并要求通过 Host、方法、来源、Fetch Metadata、速率和一次性校验。成功响应为 `200`，形状固定为 `{ "authenticated": true, "expires_at": "...", "request_id": "..." }`，同时设置 `zymail_local_session` cookie；失败使用统一错误形状，不返回 nonce、签名密钥或会话值。
4. cookie 固定为 host-only、`HttpOnly`、`SameSite=Strict`、`Path=/`、`Secure`（HTTPS 时），空闲 12 小时、绝对 7 天；服务重启立即使旧会话失效。会话只保存不可逆 session id、签发/过期时间和能力版本，不保存邮箱凭据、SID、Cookie、正文或路径。
5. 除 `/api/health` 外，所有 GET、HEAD、Range、下载、静态资源后的 `/api` 请求都必须经过同一个会话 middleware；bootstrap 端点本身不接受业务字段。`/api/health` 仍须严格 Host 校验，并只能返回既有 `status/service/dataVersion/sync` 字段。
6. 浏览器 mutation 要求精确 Origin、`Sec-Fetch-Site=same-origin`、`Content-Type=application/json` 和 `x-zymail-ui: 1`；非浏览器客户端不得伪造浏览器 Origin，而必须使用下述 LocalClient 流程。Origin 缺失仅对声明为受支持的本地 LocalClient 放行，且仍须持有有效会话。

CLI、doctor、安装器和后台脚本分为两类：直接调用内部 Service/SQLite 的组件不经过 HTTP；需要 HTTP 的组件必须使用受支持的 LocalClient，按“GET 启动页 → 内存提取 nonce → 同一 Host POST bootstrap → 内存保存 cookie”的流程建立会话，不得复用 api-session、浏览器 Cookie 或把 session 写入配置。旧 `/api/files` 的 WebUI 请求与新工作区请求走同一 middleware；任何仍使用 root/path 的旧客户端都必须在兼容清单中登记，否则只提供迁移提示，不关闭会话校验。

启动页、bootstrap、健康检查、旧文件 API、Range/下载、IPv4/IPv6、非法 Host、DNS rebinding、跨来源导航、无会话 GET 和服务重启后的重 bootstrap 都必须有契约测试。未通过这些测试前不得切换旧读取 API 的强制会话开关。

### 9.4 公共读取边界

- API 只接受 resource_id 或 evidence_id。
- 服务端根据目录记录解析内部位置。
- 通过目录记录解析位置后打开文件句柄，立即重新 fstat，确认是预期普通文件、大小和身份未变化；整个 stream 从同一句柄读取，结束后再次 fstat，任何身份/大小变化都丢弃响应并标记 resource/evidence 为不可验证，不能重新按路径读取。
- 对 external_legacy 同时执行 realpath containment、符号链接检查和打开后复核。
- 平台支持时使用 O_NOFOLLOW；不支持时保持打开后身份校验。
- 大文件使用流式响应与 Range，不整体读入 Buffer 或 JSON。
- Content-Disposition 文件名必须清洗。
- HTML、SVG、Office、压缩包和未知二进制默认只下载，不内联执行。
- MIME 同时参考文件签名、扩展名和声明值，冲突时采用更保守策略。
- 邮件、附件、Agent proposal、Evidence excerpt 与 Obsidian 外部 diff 在 WebUI 中一律按不可信数据编码；Markdown renderer 禁止原始 HTML 和危险 URI scheme，不能把模型生成内容直接交给 innerHTML。

Node Permission Model 只作为纵深限制，不能被视为恶意代码的安全边界。解析高风险文件使用受限子进程，设置输入大小、超时、内存、输出字节和临时目录预算。

### 9.5 隐私与敏感信息

敏感级别形成单调格：normal < confidential < restricted。

来源没有显式分类或分类状态未知时，effective sensitivity 按 confidential 处理，不能默认降为 normal。

- normal：允许在已认证本地 WebUI 中读取；Obsidian 只有在 `normal-only` 或更高的本机 projection policy 下才能导出。
- confidential：本地 WebUI 可读；默认不投影、不导出完整提取文本到 Obsidian，远程模型与语义能力必须满足用户显式数据处理配置；confidential 最小结论投影还需要独立审计授权。
- restricted：只允许最小本地读取；默认不投影、不进入远程模型、不建立完整正文索引。
- 派生资源、Candidate 和 Knowledge 的级别不得低于其全部来源的最高级别。
- Agent、解析器和自动策略只能保持或提升级别。Source、Evidence、Knowledge entry/revision 的有效敏感级别单调不降；普通 `sensitivity-decision` 只能保持或提升，不提供直接降低正式知识、证据或来源的动作。
- 用户如确需降低对外可见内容，必须发起独立的 `declassify_projection` 决策：服务生成经过固定 `redaction_profile` 的新 derived projection/export resource，并为该派生物单独计算敏感级别；原始 SourceVersion、Evidence 和 Knowledge 保持原级别。该决策必须携带 `expected_version`、必填 reason、目标输出范围和用户 actor，写入 `sensitivity_declassified` 审计事件；Agent、Obsidian frontmatter 和外部文件不能触发或批准 declassification。

- 资源、搜索和状态 API 不返回 SID、Cookie、密码、绝对路径或完整环境信息。
- 知识默认只保存必要结论与短证据摘要，不复制整封邮件。
- Agent 上下文只提供任务所需的最小片段，并遵循用户已配置的模型处理边界。
- Obsidian frontmatter 不保存 api_mid、RFC Message-ID、完整邮件 ID 列表或原始正文；frontmatter 也不能改变来源、Evidence、Knowledge 或 projection 的敏感级别。
- 不增加远程遥测；所有质量、迁移和搜索指标保存在本机。
- 所有错误、job payload、审计和 retrieval trace 都使用字段 allowlist；不得因为调试方便保存原始提示词、完整模型输出或来源全文。

## 10. 高质量知识与候选协议

### 10.1 知识笔记的必要性

永久知识的价值不在于“记录发生过什么”，而在于未来能否：

- 支持新的决定；
- 避免重复调查；
- 解释一个约束为何存在；
- 识别事实已经变化；
- 找到可靠证据；
- 连接到相关系统、人员、项目或知识。

因此一篇高质量知识笔记必须概念导向、证据支持、可独立理解、具有适用范围，并能被修订。日报、通知、行动项和邮件原文只是输入或运营产物，不天然构成知识。

永久知识采用“删除测试”：如果不保存它，未来是否很可能重新调查同一问题、违反同一约束、误用已经变化的事实，或失去一个可重复适用的判断依据？只有答案为是，且能固定证据与适用范围时才值得创建 Knowledge。否则留在邮件搜索、行动项、报告或审计中即可。

质量不以笔记数量、篇幅或日报覆盖率衡量：

- 一个概念/决定/约束对应一个稳定 entry，不能按日期、邮件、线程或附件数量机械拆分。
- 新证据优先更新或反驳既有 entry，不为同一主题生成第二篇近义笔记。
- claim 必须在脱离原邮件后仍可理解；scope、有效期和例外不能藏在上下文中。
- evidence、rationale 和 implication 必须各自有信息增量，禁止客套、原文复述、“需跟进”或空模板段落。
- 一次 daily 产生零个 Candidate 是正常且优质的结果；不得设最低笔记产量 KPI。

### 10.2 knowledge-candidate-proposal-batch-v1

新增独立提案契约，不扩张 agent-analysis-v1 的职责。它是 Agent 输出，不是授权结果：

~~~json
{
  "schema_version": 1,
  "run_id": "daily-...",
  "pipeline": "daily",
  "retrieval_trace_id": "rt_...",
  "proposals": [
    {
      "operation": "update_fact",
      "target_entry_id": "kn_...",
      "expected_revision": "kr_...",
      "kind": "fact",
      "title": "示例标题",
      "claim": "可独立验证的明确事实",
      "context": "适用范围",
      "implications": ["未来使用该事实时需要注意的影响"],
      "valid_from": "2026-08-28",
      "valid_until": null,
      "evidence_ids": ["ev_..."],
      "entities": ["entity_..."],
      "patch": {
        "fact_path": "facts.contract_end_date",
        "old_value_hash": "sha256:...",
        "new_value": {
          "type": "date",
          "value": "2026-12-31"
        },
        "scope_hash": "sha256:..."
      },
      "model_assessment": {
        "explicitness": "high",
        "evidence_strength": "direct",
        "novelty": "update"
      }
    }
  ]
}
~~~

proposal 文件只作为跨进程契约；落库后的 knowledge_candidates 才是审核状态事实源。model_assessment 仅用于解释和离线评估，不参与权限、状态或自动应用判断。

### 10.2.1 fact schema registry 与目标身份

类型化事实不是任意 JSON。首期必须随契约提交并版本化 `contracts/knowledge-fact-registry-v1.schema.json`，每个可自动处理的 `fact_path` 都登记：`kind`、`fact_path`、JSON Schema 类型、单位/时区、取值范围、规范化规则、`extractor_id/version`、`renderer_id/version`、允许的 scope 字段和敏感策略。Registry 本身是 allowlist；未登记的 path、类型、单位、范围或 renderer 一律只能进入人工审核。

`knowledge_revisions.facts_json` 必须带 `fact_schema_version`，并通过 registry 校验。首期自动应用只开放 `kind=fact`、单一规范 entity、单一 `fact_path`、现存 `identity_key` 和有确定性 renderer 的条目；decision、constraint、rule、lesson、relationship 以及包含自由文本 claim 的条目即使提案看似明确，也只能 `pending_review`。`identity_key` 由单一实体、fact_path 和规范 scope 组成，服务端计算，不接受 Agent 指定的任意目标身份；多实体、无实体或 scope 不完整时 identity_key 为 NULL，只能人工处理。fact_path、实体和规范 scope 是 entry identity 的不可变部分；需要改变它们时必须创建新 entry 或进入人工 merge/split 流程，不能通过普通 update_fact 改写。

对 `update_fact`，Agent 提供的 `claim/context/implications` 只用于人工 diff 和解释。自动路径只读取当前 revision 的 typed facts、scope、有效期和固定 SourceVersion，经 registry 指定的 renderer 重新生成所有受影响的展示字段并计算新的 `content_hash`；若 renderer 不能完整生成 claim、适用范围、有效期或必要影响说明，则不得自动应用。这样可以避免 facts_json 已更新而自然语言结论仍是旧值。

### 10.3 candidate-evaluation-v1

CandidateService 对 proposal 做第二次独立评估，生成只允许服务端写入的 evaluation：

~~~json
{
  "evaluation_schema_version": 1,
  "policy_version": "knowledge-policy-v1",
  "candidate_id": "kc_...",
  "checks": [
    { "code": "SOURCE_VERSION_FIXED", "result": "pass" },
    { "code": "DETERMINISTIC_EXTRACTOR_MATCH", "result": "pass" },
    { "code": "TYPED_PATCH_MATCHES_CURRENT", "result": "pass" },
    { "code": "RETRIEVAL_FRESH", "result": "pass" }
  ],
  "computed": {
    "evidence_strength": "direct",
    "novelty": "update",
    "sensitivity": "normal"
  },
  "disposition": "pending_review",
  "auto_apply_eligible": false,
  "reason_codes": ["AUTO_APPLY_SHADOW"]
}
~~~

服务端必须重新解析 evidence_id、source_version_id、事实槽、当前 revision、索引高水位与敏感策略。proposal 中的 computed 类字段、状态、policy_version、source hash 或权限字段即使出现也必须拒绝或忽略，不能覆盖服务端结果。

Evaluation 还必须由服务端计算 `identity_key`、`fact_schema_version`、`extractor_id/version` 和 `renderer_id/version`，并将它们写入 evaluation；proposal 中同名字段只作为输入候选，不能改变结果。目标条目不存在、identity_key 与目标不匹配、敏感级别尝试降低或 renderer 不可用时，候选可以保留为 `pending_review/rejected` 供解释，但绝不能进入 `auto_applied`。

### 10.4 硬门禁

候选依次通过：

1. 契约完整性：字段、枚举和引用有效。
2. 证据固定：每条 claim 至少有一个可读取、可哈希验证的 SourceVersion；changed_external、missing 或 unverifiable 失败关闭。
3. 内容类别：不是日报计数、提醒、客套、行动项或邮件复述。
4. 独立可理解：脱离原邮件仍能理解结论和适用范围。
5. 复用价值：能影响未来判断、规则、约束或持续事实。
6. 确定性提取：自动候选的 locator 必须由 policy allowlist 中的版本化 extractor 直接产出 fact_path 与 typed value；任意自然语言语义映射、OCR 结果或只做“值出现在附近”的匹配不算 direct。
7. 类型化 patch：update_fact 指向现存 fact_path，旧值哈希、类型、单位、scope_hash 与当前 revision 完全一致。
8. 新颖性：与当前知识不是同义重复。
9. 冲突与新鲜度：不存在未处理反证或并发修订，且用于 novelty/conflict 的知识索引达到所需 high-water。
10. 敏感策略：服务端计算的内容级别不低于来源，且与目标能力兼容。
11. 操作权限：服务端 policy_version 明确允许该操作，自动应用范围没有越界。

任何硬门禁失败都不能写入正式知识。

### 10.5 候选状态

~~~text
generated
  └─ evaluating

evaluating
  ├─ operational_only
  ├─ rejected
  ├─ pending_review
  └─ auto_applied

pending_review
  ├─ accepted
  ├─ rejected
  └─ deferred
~~~

evaluation job 的技术失败保持 generated/evaluating 并重试，不能伪装为业务 rejected。rejected 必须保存稳定 reason_code，避免同一低价值内容反复出现。每次状态变化都递增 candidate.version。

### 10.6 自动应用白名单

自动应用必须同时满足：

- operation 为 update_fact；
- target_entry_id 指向现有 active、`kind=fact` 且有服务端计算 `identity_key` 的知识；
- expected_revision 与当前修订一致；
- patch.fact_path 指向当前 revision 的规范 facts_json，old_value_hash 与 scope_hash 精确匹配；
- `fact_schema_version`、`fact_path`、`extractor_id/version` 和 `renderer_id/version` 均存在于已启用的 registry；
- new_value 通过该 fact_path 的封闭类型、格式、单位和范围校验；
- claim 来自固定 SourceVersion 中由服务端验证的显式陈述；
- 证据为服务端计算的 direct，定位、派生链与哈希完整；
- 新值和 fact_path 来自已启用的确定性 extractor 输出，而不是 Agent 的自由语义映射；
- 不改变知识类型、实体身份和适用范围；
- 不存在冲突、推断、合并、拆分或敏感级别提升；
- 知识索引与 retrieval trace 达到目标 revision 所需 high-water；
- 确定性策略全部通过，且该 policy_version 已被显式启用；
- 单次运行、单个来源和时间窗口均未超过服务端速率与数量上限。

自动应用不得直接改写自由文本。KnowledgeService 只把类型化 patch 应用到 facts_json，再由 registry 指定的确定性 renderer 依据完整 typed facts、scope 和有效期生成新 claim/context/implications/content_hash，并追加 revision。renderer 的输入、输出和 golden fixtures 必须版本化；任何无法用封闭 schema 完整表达或无法完整重建展示字段的更新都进入人工审核。

首期 auto-apply extractor 只允许结构化来源，例如受控邮件头、明确键值字段和具有稳定表头/单元格定位的表格；普通邮件段落、PDF/OCR 自然语言、总结性附件文本和模型推断全部 pending_review。新增 extractor 或 renderer 等同扩大权限，必须独立安全审查、版本化 golden fixtures 和 shadow 回放。

以下情况始终进入人工审核：

- 创建新知识；
- 解释或推断；
- 冲突裁决；
- 实体合并；
- 知识合并或拆分；
- 改变适用范围；
- 覆盖用户在 Obsidian 提出的修改。

自动应用初期只运行 shadow mode，能力开关默认关闭。只有固定 policy_version 的 golden suite、恶意邮件/提示注入用例、真实 shadow 回放和人工抽检全部通过，且无越权案例，才可通过独立发布审批启用；任何索引 stale/degraded、Evidence 失效、策略版本变化或越权事件立即失败关闭并回到 shadow。

### 10.7 修订与冲突

- 正式知识从不原位覆盖，只追加 revision。
- 更新必须携带 expected_revision。
- 并发更新返回 VERSION_CONFLICT，并保留双方候选。
- superseded、expired 和 archived 不删除历史修订或证据。
- 证据失效时标记 availability，不重写过去的来源哈希。
- merge/split 产生别名与跳转关系，旧稳定 ID 仍可解析。

## 11. 服务边界与 API

### 11.1 内部服务

按领域拆分：

- LocalSessionService：严格 Host、bootstrap nonce、本地会话与 API 授权。
- WorkspaceCatalog：资源登记、对象定位、保留与审计。
- AttachmentContentStore：统一现有 parsed_path、managed_object 与 external_legacy 的读取/写入/回退。
- EvidenceService：证据定位、读取和可用性检查。
- CandidateService：候选幂等写入、质量报告和状态机。
- KnowledgeService：修订、关系、冲突与生命周期。
- SearchService：分类型召回、过滤、解释和降级。
- ProjectionService：导出、观察、对账和冲突。
- WorkspaceJobService：事务内登记、租约、重试、dead-letter 与幂等执行。
- MigrationService：阶段、检查点、比对和回滚。

脚本、CLI 与 WebUI 路由必须调用这些服务，不能各自直接拼接路径或重复状态机。

### 11.2 WebUI API

首期资源接口：

~~~text
GET  /api/health
POST /api/local-session/bootstrap

GET  /api/workspace/review
GET  /api/workspace/candidates/:candidate_id
POST /api/workspace/candidates/:candidate_id/decision

GET  /api/workspace/knowledge
GET  /api/workspace/knowledge/:entry_id
GET  /api/workspace/knowledge/:entry_id/revisions

GET  /api/workspace/evidence/:evidence_id
GET  /api/workspace/resources/:resource_id
GET  /api/workspace/resources/:resource_id/content
PATCH /api/workspace/resources/:resource_id/lifecycle
POST /api/workspace/sensitivity-decisions

GET  /api/workspace/search
GET  /api/workspace/projections
POST /api/workspace/projections/:projection_id/decision

POST /api/workspace/exports
GET  /api/workspace/exports/:export_id
GET  /api/workspace/audit
~~~

所有 /api/workspace 读取与写入先通过第 9.3 节的 Host 与 LocalSessionService；mutation 再执行 same-origin 校验。

candidate decision 的 decision 只能是 accept、reject 或 defer，并至少包含 expected_version、request_id 和可选 reason；accept 必须再次验证固定 Evidence 与目标 revision。projection decision 的 action 只能是 adopt_external、restore_projection、keep_deleted 或 disable_projection，并携带 expected_version、request_id 和可选 reason。资源 lifecycle 只允许 pin、unpin、archive 和 restore，并携带 expected_version/request_id；首期不提供永久删除 mutation。

sensitivity-decisions 只接受 `action=raise`、target_type（source、resource 或 knowledge）、对应 target_id、new_sensitivity、expected_version、request_id 和必填 reason。`raise` 可以由确定性策略提出，但最终结果仍写入版本和审计。正式 Source/Evidence/Knowledge 不接受降低级别；需要对外降低内容级别时使用 `action=declassify_projection`，target_type 只能是 projection 或 export，并必须提供 redaction_profile、输出范围和用户 reason。服务端生成新的脱敏 derived resource，原对象、Evidence 和 Knowledge 版本不变。

WebUI 不提供任意 create/update knowledge 正文接口。Agent/CLI 通过 CandidateService 提案，用户再在 WebUI 决策。所有 mutation 的响应必须返回 `request_id`、目标 ID、目标 version/revision、审计事件 ID 和 job 状态（若有）；不得把内部 SQLite 行号、物理路径或原始 payload 返回给客户端。

### 11.3 集合、分页与幂等契约

GET /review、/knowledge、/knowledge/:entry_id/revisions、/search、/projections 和 /audit 从首版起采用游标分页：

- 请求使用 page_size、page_token、sort、direction 与各接口 allowlist filter。
- page_size 默认 50、最大 200；负数拒绝，超过最大值收敛到 200。
- page_token 是不透明、URL-safe、带完整性保护的游标，绑定接口、排序、过滤器和快照 high-water；客户端不得解析。
- page_token 默认有效 15 分钟，并绑定当前服务 generation；过期或 WebUI 服务重启后返回 INVALID_PAGE_TOKEN，客户端从第一页刷新，不能静默复用旧游标。
- 除 page_size 外，翻页时改变排序或过滤器返回 INVALID_PAGE_TOKEN。
- 响应统一为 data、next_page_token、snapshot_version、degraded；末页不返回 next_page_token。
- 不使用 OFFSET 作为外部契约；内部优先 keyset pagination，稳定并列项用不透明 ID 终结排序。

所有请求都获得 request_id；GET 未提供时由服务端生成。mutation 必须由客户端提供 request_id 并通过 api_idempotency 持久实现幂等：在至少 7 天的重试窗口内，相同 operation/request_id 与相同规范请求体返回首次结果；相同 operation/request_id 对应不同请求体返回 IDEMPOTENCY_CONFLICT。request_id 不替代 expected_version，两者分别防止网络重试重复与并发覆盖。响应记录过期后仍保留不可重用 tombstone；相同请求只能返回原始持久结果或 IDEMPOTENCY_EXPIRED，不得重放已失效决定，且仍必须经过 expected_version 和业务唯一约束。

分页响应中的 degraded 固定为 null 或 { code、reason、source_high_water、indexed_high_water }，不能用空 data 暗示系统正常。POST /exports 成功登记后返回 202、export_id 与 job 状态；产物完成后由 GET /exports/:export_id 返回元数据和受保护 resource_id，不接受用户指定物理输出路径。

每个接口在实施前必须先提交机器可验证的请求/响应 JSON Schema 和契约测试；字段只允许兼容添加，删除、重命名或改变语义需要独立迁移设计。

### 11.4 错误格式

继续使用：

~~~json
{
  "code": "VERSION_CONFLICT",
  "message": "知识已被其他操作更新，请刷新后重新审核",
  "details": {
    "current_revision": "kr_..."
  },
  "request_id": "req_...",
  "retryable": false
}
~~~

所有新工作区接口继续使用项目既有的平铺错误形状，不在同一 API 家族混用 { error: {...} }。HTTP 映射固定为：400 输入格式错误，401 本地会话缺失，403 来源/策略拒绝，404 不存在，409 版本/幂等/投影冲突，416 Range 无效，422 语义门禁失败，429 速率限制，500 非预期错误，503 可重试降级。

稳定错误码至少包括：

- RESOURCE_NOT_FOUND；
- RESOURCE_UNAVAILABLE；
- LOCAL_SESSION_REQUIRED；
- INVALID_HOST；
- INVALID_BOOTSTRAP_NONCE；
- EVIDENCE_STALE；
- EVIDENCE_UNVERIFIABLE；
- EVIDENCE_LOCATOR_INVALID；
- VERSION_CONFLICT；
- IDEMPOTENCY_CONFLICT；
- IDEMPOTENCY_EXPIRED；
- INVALID_PAGE_TOKEN；
- INVALID_DECISION；
- PROJECTION_NAME_COLLISION；
- UNSAFE_PROJECTION；
- PROJECTION_CONFLICT；
- INDEX_DEGRADED；
- RETRIEVAL_NOT_AUTHORITATIVE；
- SENSITIVITY_POLICY_REQUIRED；
- EXTERNAL_SIDE_EFFECT_UNVERIFIED；
- CAPACITY_LIMIT；
- MIGRATION_NOT_READY；
- JOB_DEAD_LETTER；
- UNSAFE_FILE；
- RETRYABLE_FAILURE。

details 不得泄漏物理路径、SQL、凭据或外部响应原文。

### 11.5 旧文件 API 兼容

旧 /api/files 接口在过渡期保留，由 LegacyFileAdapter 转换为 resource DTO。

- 旧 root/path 只在适配器内部解析。
- 新前端不再依赖 root/path。
- 兼容接口只读，不扩展新能力。
- 兼容接口与新接口使用同一 LocalSessionService，不因“旧 API”绕过读取授权。
- Contract 阶段移除前，必须证明没有受支持客户端仍依赖它。

### 11.6 附件内容兼容

LegacyFileAdapter 不能代替附件迁移。AttachmentContentStore 是 attachment-reader、attachment-download、attachment-store、图片预览、附件归档、发送附件和 pipeline 的唯一内容入口：

- Expand：保留 attachments.parsed_path，新增 nullable source_id/resource_id/object_hash，不移动文件。
- Shadow：写入或登记新内容后同时验证旧路径和 resource_id 的字节数、哈希与 MIME；差异时继续使用旧路径。
- Switch：按单个附件优先读取 resource_id，缺失时回退 parsed_path 并记录 adapter、资源 ID、原因和时间；写入通过一个适配器同时完成当前业务行和持久 job 登记。
- Contract：本机完整性检查通过且兼容观察窗口零 fallback 后，运行时可以停止 parsed_path 回退；一次性 importer 与历史只读解析继续保留在受支持升级窗口内。

所有消费者不得自行拼接 parsed_path、objects 路径或 legacy 根目录。

### 11.7 机器契约、流式内容与版本策略

本规格的 API 契约不是“实现后再补文档”。在第 0 个切片合并任何工作区路由前，仓库必须提交并由 CI 校验以下机器可读文件：

- `contracts/workspace-api-v1.openapi.json`：所有公开路径、参数、请求/响应、状态码和安全要求；
- `contracts/workspace-domain-v1.schema.json`：Source、SourceVersion、Resource、Evidence、Candidate、Knowledge、Projection DTO；
- `contracts/knowledge-fact-registry-v1.schema.json`：fact_path、typed value、scope、extractor 和 renderer allowlist；
- `contracts/workspace-job-v1.schema.json`：job payload、状态转换、错误类别和外部回执；
- `contracts/local-session-v1.schema.json`：bootstrap、cookie 会话和 LocalClient 线协议。

这些文件必须与本规格同一提交更新；未覆盖的字段、枚举、状态转换或错误码不得由实现自行发明。新工作区 API 统一使用项目现有的 `snake_case` 字段命名，ID 使用第 8.3 节的不透明格式；不存在同一接口一部分 camelCase、一部分 snake_case 的混合契约。

#### 公共响应基线

集合接口的规范响应固定为：

~~~json
{
  "data": [],
  "next_page_token": null,
  "snapshot_version": 42,
  "degraded": null,
  "request_id": "req_..."
}
~~~

`degraded` 只能是 `null` 或 `{ "code": "...", "reason": "...", "source_high_water": 0, "indexed_high_water": 0 }`；空 `data` 不能代替降级状态。单资源响应至少带 `id`、`version`、`created_at`、`updated_at` 和资源特有字段。除保持既有字段形状的 `/api/health` 外，JSON 响应中的服务端生成 `request_id` 必须同时出现在响应体和 `X-Request-Id` 响应头；二进制流没有响应体字段时，至少返回该响应头。

候选决策、资源生命周期、敏感策略和投影决策请求都必须包含 `request_id` 与 `expected_version`；响应固定返回 request_id、目标 ID、最新 version/revision、审计事件 ID、业务状态以及关联 job ID（如果已登记）。重复请求必须返回第一次的规范响应，不得再次执行外部副作用；不同规范请求体使用同一 operation/request_id 必须返回 `IDEMPOTENCY_CONFLICT`。

首期 DTO 的最小字段集固定如下，具体 JSON Schema 只能增加可选字段：

- `review.data[]`：`candidate_id`、`candidate_version`、`candidate_batch_id`、`operation`、`status`、`reason_codes`、`target_entry_id`、`expected_revision`、`evidence_ids`、`sensitivity`、`created_at`；详情接口再返回 proposal/evaluation 和受限证据摘要。
- candidate decision request：`decision`（`accept|reject|defer`）、`expected_version`、`request_id`、可选 `reason`；accept 响应必须返回新 `revision_id` 或明确的人工/失败状态。
- resource/evidence DTO：不透明 ID、kind/storage_class、media_type、size、availability/lifecycle、sensitivity、版本、hash 和 locator；excerpt 有字节/字符上限，不能用 DTO 传整份来源。
- knowledge DTO：`entry_id`、`kind`、`status`、`version`、`current_revision_id`、`identity_key`（仅展示哈希）、有效期、sensitivity、evidence/link 摘要；revision 接口才返回 claim 等正文，并受同一敏感策略约束。
- projection decision request：`action`（`adopt_external|restore_projection|keep_deleted|disable_projection`）、`expected_version`、`request_id`、可选 `reason`；外部正文只通过受保护 diff 资源按需读取。
- sensitivity request：`action`、目标 ID、`new_sensitivity` 或 `redaction_profile`、`expected_version`、`request_id`、必填 `reason`；`declassify_projection` 不接受 source/resource/knowledge 目标。

所有 ID、枚举、时间、哈希、locator、reason 长度、excerpt 上限和数组上限都必须在 Schema 中固定；超限或未知字段按接口约定拒绝，不能静默截断。Proposal JSON 不是公共 DTO，Agent 生成的长正文必须在进入审计、job 或 WebUI 前经过大小和字段 allowlist 校验。

#### 内容接口

`GET /api/workspace/resources/:resource_id/content` 是受会话保护的二进制接口，不返回 JSON。成功响应必须设置 `ETag: "<object_hash>"`、`Accept-Ranges: bytes`、准确 `Content-Length`、清洗后的 `Content-Disposition` 和 `X-Content-Type-Options: nosniff`；合法 Range 返回 206 与准确 `Content-Range`，非法或多范围请求返回 416。服务端以受控 stream 发送，不把完整内容装入 Buffer；HTML、SVG、Office、压缩包和未知二进制统一 attachment，只有经安全策略允许的文本或图片才可 inline。resource metadata 端点只返回目录字段，不返回 object_key、legacy path 或完整正文。

#### 状态、错误和兼容

candidate、projection、resource lifecycle 和 job 的状态转换必须在 Schema 中表达并由契约测试覆盖；未知状态、未知 action、过期 expected_version、失效 page token 和重复外部文件身份都不得被静默归一化。所有新接口使用第 11.4 节的平铺错误形状；错误 details 只含稳定字段，不含 SQL、绝对路径、凭据、第三方原文或正文。

`api_idempotency` 的响应记录保留至少 7 天；过期后不删除 request_id 的不可重用 tombstone，只可压缩 response snapshot。相同 operation/request_id 在当前 request-id 命名空间内仍返回原始持久结果或 `IDEMPOTENCY_EXPIRED`，不同请求体仍返回 `IDEMPOTENCY_CONFLICT`；request_id 永不重新分配。业务唯一键和 expected_version 仍是第二道保护，不能把 TTL 当成允许重复副作用的窗口。

兼容 `/api/files` 只保留旧字段和只读能力，新接口不依赖它。旧客户端清单必须记录调用方式、所需会话建立方式和移除版本；清单之外的匿名读取在 Switch 后一律失败关闭。

## 12. WebUI 决策工作台

### 12.1 导航

本地文件入口升级为工作区，包含：

1. 审阅；
2. 知识；
3. 证据；
4. 导出；
5. 审计。

邮件、今日、行动项和任务日志继续存在，工作区不取代邮件阅读。

### 12.2 默认三栏布局

~~~text
┌────────────────┬────────────────────────────┬──────────────────┐
│ 审阅列表       │ 候选 / 知识 / 证据详情     │ 质量与决策       │
│                │                            │                  │
│ 新知识         │ 结论与适用范围             │ 门禁结果         │
│ 更新           │ 与当前修订的 diff          │ 证据完整性       │
│ 冲突           │ 支撑与反对证据             │ 接受/拒绝/延期   │
│ Obsidian 编辑  │ 关系与历史                 │ 冲突处理         │
└────────────────┴────────────────────────────┴──────────────────┘
~~~

默认排序：

1. 冲突与外部双改；
2. 新知识；
3. 需要人工判断的更新；
4. Obsidian 外部编辑；
5. 低风险维护事项。

### 12.3 交互原则

- 每个候选展示“为什么进入审核”和“为什么不能自动应用”。
- diff 区分 claim、范围、有效期、关系和证据变化。
- 证据在侧栏按需展开，不把原始正文默认铺满。
- 接受、拒绝和延期都记录审计事件。
- 列表刷新不能覆盖用户正在看的候选。
- expected_version 冲突时不自动重试覆盖。
- 空态区分无候选、功能未启用、索引降级和迁移未完成。
- projection 外部编辑提供采用、恢复投影、保持删除和禁用四种明确动作。
- 资源详情提供 pin/unpin、archive/restore 与导出，不提供首期永久删除。
- 正常 CLI/桌面启动自动完成一次性本地会话交换，不显示账户登录；会话失效时只提示通过受控入口重新打开，不要求重新配置邮箱或增强项。

WebUI 是审核与阅读工具，不是自由 Markdown 编辑器。复杂内容修改由用户指示 Agent 形成提案。

## 13. Obsidian 可选投影

### 13.1 启用语义

- 没有 obsidian.vault_path：ProjectionAdapter 完全 disabled，不读取或写入 Vault。
- 已配置存量用户：沿用现有 Vault 和 email_dir，无需重新配置。
- 新知识目录默认为 email_dir 下的 知识 子目录。
- 系统不扫描 Vault 其他目录，不读取用户无关笔记。

既有 `config.has("obsidian")` 只代表用户已经允许既有邮件产物写入该 Vault，不自动代表用户同意新的 Knowledge 投影或 confidential 内容外流。升级后的兼容默认值固定为 `normal-only`：旧用户不需要重新配置，但 confidential 与 restricted 均不投影；用户必须在受保护 WebUI 中显式选择 `normal+confidential-minimal` 并留下本地审计决定，才能允许 confidential 的最小结论形式。该决定不写入 Obsidian frontmatter，也不由旧配置静默推导；用户可以随时收紧为 normal-only 或完全 disabled。新启用用户在增强选择阶段看到同一默认边界。

这里的 `normal-only` 只约束新版 Knowledge ProjectionService。Expand/Shadow 期间的 LegacyMarkdownAdapter 继续遵守旧能力开关以保持兼容，但不得消费新 Knowledge、不得扩大旧输出目录或新增 confidential 资料；切换到新版投影前不会把 legacy 内容回写为正式知识，切换后 legacy writer 是否停止由 §16 的独立门禁决定。

Obsidian 应用本身不是写入依赖。文件投影通过受控文件 API 完成；Obsidian CLI 仅可用于用户明确点击“在 Obsidian 中打开”，且应用未运行时不得成为后台任务阻塞条件。

### 13.2 投影结构

~~~text
<configured email_dir>/
├── 知识/
│   ├── <语义标题>--<short-knowledge-id>.md
│   └── ...
└── Zy-Mail Knowledge.base
~~~

- 文件名首次投影时使用语义标题加稳定短 ID；后续标题变化默认保持原文件名，不制造重命名噪声或第二个知识身份。
- Zy-Mail Knowledge.base 提供按类型、状态、实体、有效期和更新时间的属性视图；renderer 必须把配置解析得到的 Vault 相对知识目录作为 file.inFolder 的字符串实参，并与 source == "zy-mail" 组成全局 AND filters，禁止使用 Bases 默认的整个 Vault 数据集，也禁止把未解析占位符写入 .base 文件。
- legacy 日报、MOC 和历史实体 marker 原地保留，但不再作为新知识入口。

这是唯一自动维护的 Obsidian 索引入口。系统不再生成日报摘要、Daily Note 邮件速览、附件镜像或第二套 MOC。

知识目录和 Base 文件均采用 create-exclusive：

- 目标不存在时才创建，并在 workspace_projections 登记规范路径、初始文件身份和内容哈希。
- 同名文件已存在但没有匹配的受控投影记录时，状态为 name_collision/needs_action，绝不覆盖、接管或自动改名用户文件。
- 已登记文件被移动时，只有文件身份、受控 frontmatter 与目录记录唯一匹配才更新 external_locator；多个副本或重复 zy_id 一律进入 conflict。
- 用户可以在 Obsidian 中调整 Base 视图；系统检测到 Base 与共同基线不同后不得重建或覆盖。需要升级必需全局 filters 时先生成 diff，且不删除未知但合法的用户视图配置。外部编辑移除或放宽强制目录/source filters 时标记 unsafe_external，不能被“采用”为受控 Base，并在 WebUI 明确提示可能展示整个 Vault。

### 13.3 笔记格式

~~~yaml
---
source: zy-mail
zy_id: kn_example
zy_revision: 4
type: constraint
status: active
valid_from: 2026-08-28
valid_until:
entities:
  - entity_example
evidence_count: 2
zy_renderer: knowledge-markdown-v1
---
~~~

正文结构采用“必需核心 + 有内容才出现的扩展”：

1. 必需：一条清晰结论；
2. 必需：适用范围、有效期或例外；
3. 必需：必要证据引用；
4. 可选：确有信息增量的原因或背景；
5. 可选：对未来工作的具体影响；
6. 可选：有类型且有意义的相关知识链接。

renderer 不输出空标题、“暂无”“待补充”、重复结论或通用建议。任一必需核心无法生成时不创建投影。标题必须是概念语义标题，不使用日期、日报、通知或原邮件主题机械截断。

证据链接使用不透明 evidence_id 指向本机 WebUI，不写 api_mid、Message-ID、数据库行 ID 或完整正文。

frontmatter 是可被用户、插件或同步软件修改的不可信投影数据，不能反向充当身份或权限依据。workspace_projections 中的 projection_id、entry_id、规范路径与 observed_file_identity 才是权威映射；zy_id 只用于检测、解释和恢复。

### 13.4 投影对账

对每个投影保存：

- base_revision_hash：上一次双方共同基线；
- renderer_version：生成共同基线时使用的确定性 renderer；
- base_rendered_object_hash：上次成功导出字节的不可变对象；
- base_semantic_hash：规范化 frontmatter 与正文 AST 的语义哈希；
- exported_content_hash：工作区导出的内容；
- observed_content_hash：当前 Vault 文件内容。

状态矩阵：

| 工作区变化 | Obsidian 变化 | 处理 |
|---|---|---|
| 否 | 否 | 无操作 |
| 是 | 否 | 安全导出新 revision |
| 否 | 是 | 生成外部编辑候选，等待采用 |
| 是 | 是 | 三方冲突，禁止覆盖 |

用户在 Obsidian 中的修改永远先形成 diff。只有显式“采用”后才创建新的 Knowledge revision。

外部删除标记为 missing_external，不静默重建；用户可选择恢复投影、保持删除或禁用该投影。

三方 diff 以 base_rendered_object 为共同基线；仅换行、属性顺序和 renderer 版本变化通过语义规范化区分，不得制造伪冲突。renderer 升级本身使用独立 migration/shadow 比对，不能与知识 revision 更新混为一次覆盖。

外部变化检测采用“事件加速、周期对账兜底”：文件监听只触发去抖任务，启动时和固定间隔仍扫描受控知识目录及 Base 文件。disabled 时两者都不启动，保证 Vault 零读取；enabled 时也不扫描受控目录之外的文件。

### 13.5 敏感内容

ProjectionService 在导出前执行敏感策略：

- normal 在 `normal-only` 默认策略下按规则投影；confidential 只有 `workspace_projection_policies.max_sensitivity=confidential` 且存在用户审计决定时才可投影最小结论；restricted 不投影；
- 投影只包含必要结论和短证据描述；
- 不导出邮件正文、附件全文或认证信息；
- 敏感级别提升时，已有投影进入 review_required，不能自动覆盖。
- Obsidian Sync 可能把投影复制到其他设备，因此投影决策以“内容将离开本机工作区边界”评估；降级敏感级别不能由 Agent 或外部 frontmatter 触发。

## 14. 邮件、知识与投影流水线

### 14.1 邮件核心链

~~~text
local SQLite cursor window
  → briefing-v2
  → agent-analysis-v1
  → direct report / action-items / optional Feishu
~~~

现有 pipeline cursor 的 ready/completed 语义继续保留。日报成功不再以是否生成 Markdown 作为判断。

为避免当前 staged Markdown 门禁连带跳过行动项与飞书，先引入独立 DeliveryCoordinator：

1. agent-analysis-v1 通过 run_id/snapshot 校验后，先提交运营分析回执，并在同一 SQLite 事务登记 action-items、可选 Feishu 和 candidate 等持久 job。
2. legacy Markdown build/deploy/archive 作为单独兼容 job，不再是其他下游步骤的前置条件。
3. Expand/Shadow 期间用户可见的 daily/deploy 退出码、飞书和行动项行为保持现状；新状态只增加观测，不改变旧调用方判断。
4. Switch 后 pipeline_runs.completed 表示邮件窗口和规定的运营产物已完成；knowledge_status 与 projection_status 分别报告，二者失败不回滚 committed cursor。
5. operational delivery 原有失败语义未经独立批准不得弱化；内部拆 job 不得把原本可见的飞书/行动项失败静默改成成功。

DeliveryCoordinator 必须把“job 已登记”“本地 action-items 已提交”“外部 Feishu receipt 已确认”“直接报告已可读”分别建模；pipeline_runs.completed 只能按当前旧 CLI 合同判定，不得因候选/投影 job 仍 pending 而误报失败，也不得因外部副作用进入 sent_unverified 而误报成功。

### 14.2 知识链

~~~text
briefing + operational analysis
  → retrieve current knowledge
  → retrieval trace
  → knowledge-candidate-proposal-batch-v1
  → server candidate-evaluation-v1
  → deterministic gate
  → pending review or auto-applied revision
~~~

规则：

- patrol 只生成运营结果，不生成知识候选。
- daily 可以生成候选，但没有候选仍是成功。
- 历史 backfill/replay 只能生成 pending_review，禁止 auto apply。
- candidate job 失败不回滚 daily run。
- 同一 run、同一目标 revision、同一规范内容只产生一个 fingerprint。
- candidate、index 与 projection job 都由第 8.2 节的租约状态机执行；进程退出后可以恢复，技术失败不能被记录为业务 rejected。
- 每次 daily 生成一个 `knowledge_candidate_batches` 记录；Agent 输出缺失、Schema 校验失败、部分 proposal 落库或 evaluation 超时都保留批次状态与失败计数。只有所有 proposal 都达到业务终态或明确技术终态时，批次才可为 `succeeded`；`expected_count=0` 才表示真正的“无候选”。

### 14.3 投影链

~~~text
accepted knowledge revision
  → projection job
  → Markdown/Bases write
  → read-back hash
  → reconciliation state
~~~

Projection job 必须幂等。重复处理同一 revision 不产生第二个文件或重复属性。

知识 revision 与 projection job 在同一 SQLite 事务提交；Vault IO 只在事务提交后执行。投影写入成功必须回读文件身份、字节哈希和语义哈希后才进入 synced。

### 14.4 agent-analysis-v1 兼容

agent-analysis-v1 继续用于：

- 本轮摘要；
- 邮件事实与解释；
- 行动项；
- 飞书卡片；
- 直接报告。

它不再直接定义永久知识。边界适配器可以从 analysis、briefing 和当前知识上下文构造 candidate batch，但不得把现有 Markdown 当成知识事实源。

过渡期继续接受旧 Agent 生成的 staged Markdown：

- 在 Expand/Shadow 阶段按旧逻辑处理。
- Switch 后由隔离的 LegacyMarkdownAdapter 处理并标记 legacy。
- 新版 Skill 不再要求生成日报 Markdown。
- 兼容期结束前持续输出可操作的升级诊断。
- Contract 阶段删除运行时旧写路径，但历史文件保持可读。

## 15. 搜索、召回与知识维护

### 15.1 分类型索引

统一搜索入口联邦查询：

- emails_fts：复用现有邮件级 v2 索引；
- knowledge_fts：只索引正式知识的当前有效 revision；
- evidence_fts：默认索引证据元数据、附件名称和摘要；标准化提取文本按敏感级别、单资源字节上限与总预算选择性索引；
- 结构化表：状态、类型、实体、有效期、来源、日期和敏感级别。

不建立混合邮件、知识、证据的一张大 FTS 表。索引都是派生数据，不是事实源。

默认内容策略：

- normal：可以索引受预算限制的标准化提取文本；超限部分保存截断原因。
- confidential：默认只索引元数据和用户已确认摘要；只有用户显式启用本地全文索引时才加入提取文本。
- restricted：只索引最小结构化身份，不索引正文、提取文本或可还原敏感结论的片段。
- 任何级别都不得因为启用 semantic rerank 自动扩大远程模型可见范围。

### 15.2 查询流程

1. 解析精确 ID 和结构化过滤器。
2. 分类型执行词法 FTS 或兼容 LIKE。
3. 使用字段权重排序：
   - 知识标题与 claim；
   - 实体、别名和标签；
   - 摘要；
   - 正文或提取文本。
4. 最多扩展一跳有类型关系，并设置数量上限。
5. 用户显式配置语义能力时，可以执行 semantic rerank。

语义模型不是搜索可用性的依赖，且必须遵循本地/远程模型的数据处理配置。它不能单独决定结果集合、事实可信度、自动合并或自动应用。

### 15.3 结果解释

每条结果至少包含：

- 类型；
- 当前状态与有效期；
- 命中的字段和短片段；
- 支撑证据数量；
- 相关实体和日期；
- why_matched；
- 是否经过 semantic_rerank。

物理路径不进入结果。`why_matched`、命中短片段和支撑数量也必须经过同一敏感策略；restricted 结果只能返回最小结构化身份和不可还原的匹配原因，不能通过解释字段绕过正文索引限制。

### 15.4 Agent 召回

Agent 从 briefing 提取实体和关键词后：

- 只搜索 active 且敏感策略允许的知识；
- 使用固定 top-N 和 token 预算；
- 传入稳定 ID、claim、有效期、关系摘要和证据摘要；
- 不加载整篇 Obsidian 笔记或整个知识库；
- 保存 query_hash、query_class、过滤器、索引版本、候选顺序和截断原因到 retrieval_trace；原始查询只在用户显式开启本地诊断、且按敏感策略脱敏的短期诊断窗口内保留。
- 保存 source_high_water、indexed_high_water、degraded_reason 与 fallback 类型。

知识候选的 novelty 与 conflict 判断必须引用该 trace，使事后可以回答 Agent 当时看到了什么。

用户搜索在索引不可用时可以降级到受限 LIKE/结构化查询，但自动应用必须失败关闭：只要 knowledge_fts 状态不是 ready、indexed_high_water 落后于目标 revision、完整性未知或查询发生降级，就只能生成 pending_review，并记录 RETRIEVAL_NOT_AUTHORITATIVE。

### 15.5 索引生命周期

沿用现有搜索索引模式：

- 版本、状态、开始/完成时间、最后错误和完整性检查；
- 独立构建锁；
- 可重建命令；
- FTS 不可用或损坏时降级；
- 索引故障不阻止 WebUI、邮件同步或知识读取。

知识 revision 与索引任务在同一 SQLite 提交中登记；索引内容由幂等 job 更新，失败时状态为 degraded，而不是返回假空。

每类索引保存 schema_version、content_policy_version、source_high_water、indexed_high_water 和 integrity_checked_at。FTS 外部内容表的触发器/任务与内容表必须一起做一致性探针；重建从规范表和固定 SourceVersion 产生，不能从旧 FTS 自身复制。

high-water 使用规范表提交时单调递增的整数 generation，不使用时间戳或字符串 ID。每次影响某类索引的事务同时递增 source_generation，并给 job 写入 target_generation；只有从当前 indexed_high_water 到目标之间不存在失败/缺口时才能推进连续 indexed_high_water，后到达的 job 不能越过失败 generation 把索引伪装为最新。

### 15.6 知识维护而非笔记堆积

- valid_until 到期、关键 Evidence 失效或出现 direct contradict Evidence 时生成维护 Candidate，不直接删除或改写历史。
- 相同实体/主题的新 Candidate 先召回 active、superseded 和近期 expired 知识，优先 update/supersede/conflict，只有没有规范目标时才允许 create。
- 长期未被召回不是自动删除依据；usage 只用于帮助用户发现低价值资产，不能替代证据和保留策略。
- archived、expired、superseded 仍可检索和解释，但默认不进入 Agent 正向上下文；冲突分析可以显式召回。
- WebUI 提供“待过期、证据失效、重复候选、未解决冲突”维护视图，不提供按日生成笔记或要求清空 inbox 的伪生产力指标。

## 16. 存量用户无感迁移

### 16.1 升级不变式

升级前后必须保持：

- 现有 CLI 名称、自动化计划和 WebUI 服务继续运行；
- 不要求重新输入邮箱身份、凭据、2FA、Obsidian 或飞书配置；
- 未启用 Obsidian 的用户仍保持未启用；
- 现有文件、Vault 笔记、数据库业务行不被移动、改写或删除；
- 邮件核心链不依赖迁移、知识或投影成功；
- 任一能力切换都可以回到上一稳定读取路径。

### 16.2 Expand

安装器或启动预检复用现有 migrate/doctor 机制：

1. 获取维护锁。
2. 检查数据库完整性、工作区权限和必要空间。
3. 创建 WAL-safe 备份。
4. 事务化创建新表与 workspace_meta。
5. 创建目录，但不复制历史内容。
6. 初始化 migration 状态、能力开关和 `workspace_projection_policies`；已配置 Obsidian 的实例只写入 `normal-only` 兼容策略，未配置实例保持 disabled 且不读取 Vault。
7. 为现有来源做 metadata-first 登记，状态设为 pending_fingerprint；首次启动不遍历读取全部历史文件正文。

现有文件登记为 external_legacy；已有 Obsidian 笔记登记为 legacy_unmanaged。同步阶段只保存必要 stat 元数据、登记身份和 provisional fingerprint，不改变原文件。完整 SHA-256、MIME 与 SourceVersion 固定由 migration_fingerprint job 在后台空闲窗口限速执行，按 checkpoint 恢复，并受 IO、CPU、单次文件数和运行时长预算约束。

provisional fingerprint 不能支撑正式 Evidence、去重删除或自动应用。某个资源只有完成内容哈希和读取比对后，才能单独进入 verified；无需等待整个历史库完成才使用已验证的新能力。

metadata-first 登记不把“登记过”视为文件永远未变。每次读取 external_legacy 前后都重新检查 file identity、size 和 mtime；后台在启动、固定间隔和迁移 checkpoint 恢复时执行受预算限制的 re-stat/fingerprint。发现变化时保留旧的 pinned SourceVersion，创建新的 pending/verified 版本或将当前来源标记为 `changed_external`；未完成比对的资源继续旧路径只读，不进入正式 Evidence、索引权威结果或自动应用。

### 16.3 Shadow

- 旧运行路径继续对用户服务。
- 新目录从同一 SQLite 提交事件构建资源、证据和索引。
- 采用单提交 + 幂等投影任务，不使用两个独立事实库双写。
- 比对数量、内容哈希、关系、可检索性和 legacy 文件不变性。
- AttachmentContentStore 对 parsed_path 与 resource_id 执行逐附件双读比对；任何消费者 fallback 都写本地计数和 reason_code。
- DeliveryCoordinator 同时观察旧 Markdown 门控结果与拆分后的 action-items/Feishu/candidate job，确认用户可见结果一致。
- LocalSessionService 先让内置 WebUI 自动 bootstrap，并对旧读取 API 记录 would_reject；新 /api/workspace 从第一天起强制会话，绝不以 shadow 名义公开敏感新接口。严格 Host 校验和 /api/health 字段冻结立即生效。
- 不一致时保持旧能力开关，并记录稳定 reason_code。
- 知识自动应用保持 shadow，仅报告本来会发生什么。

### 16.4 Switch

按能力独立切换：

1. 工作区只读资源；
2. 统一搜索；
3. 证据查看；
4. 候选审核和知识 revision；
5. 可选 Obsidian 投影；
6. 旧 WebUI 读取 API 会话强制。

每项切换前必须通过自己的 snapshot 和在线事件门禁。新前端只使用 resource/evidence API；旧 /api/files 仍由适配器服务。

Switch 以“能力 + 本机实例 + 已验证资源”三维执行，不做全局一次性翻转。未完成 fingerprint、内容不一致、SourceVersion 缺失或最近仍有 fallback 的资源继续走旧读取路径；这不阻止其他已验证资源使用新接口。

旧读取 API 会话强制只有在内置 WebUI、安装器、doctor 和已声明受支持客户端均通过 cookie/bootstrap 回归，且本机观察窗口没有无法解释的 would_reject 后才切换。切换对用户不显示登录；旧脚本若属于受支持客户端，必须先获得明确的本地非浏览器调用契约，不能通过关闭会话校验维持兼容。

已启用 Obsidian 的用户：

- 原有笔记原地保留；
- 自动创建受控知识子目录和 Bases 入口；
- 新版 daily 停止生产低价值日报；
- 只显示一次非阻塞迁移摘要；
- 高价值 legacy 笔记只形成候选，绝不自动纳入正式知识。

停止生成低价值日报前，必须先证明 DeliveryCoordinator 在无 staged Markdown 的夹具上仍完成 action-items、可选 Feishu、pipeline run 终态和稳定退出语义；否则保持旧 Markdown 能力开关。

### 16.5 Contract

只有在以下条件全部满足后才移除临时运行路径：

- 所有存量夹具迁移通过；
- 真实 shadow 比对无未解决差异；
- 回滚演练通过；
- 本机兼容观察窗口内无未解释 legacy fallback 命中；
- 所有受支持历史 schema/artifact 版本都能直接升级到当前版本，无需安装中间版本；
- 当前发布物继续携带受支持来源版本的一次性 migration/importer；
- 数据库备份、对象清单和能力开关回滚演练通过；
- 对象在回滚窗口内只增不删，GC 继续 report-only。

Contract 删除的是已确认不再命中的运行时适配器分支和可重建缓存，不是用户文件，也不是受支持旧版本的一次性 importer。历史 legacy 资源继续由目录记录只读访问。

Contract 分为两层：本机 Contract 只把该实例的 fallback capability 关闭，代码仍可随开关恢复；发布 Contract 才允许从二进制删除运行时分支，并且必须证明 SUPPORTED_UPGRADE_SOURCES 已不依赖该分支或由保留的 importer 完整覆盖。没有集中遥测时，不得把单个本机零命中推广为全体用户已经迁移。

### 16.6 迁移状态与恢复

每次迁移保存：

- migration_id、源/目标版本；
- phase、checkpoint；
- processed、skipped、failed；
- 输入指纹与比对结果；
- supported_source_version、migration_code_version；
- 上一个稳定能力开关；
- database_backup_manifest、object_manifest；
- started_at、completed_at、rolled_back_at；
- 脱敏错误。

重复执行必须幂等。进程中断后从 checkpoint 继续。

故障规则：

- schema 失败：事务回滚，不启用新能力；
- 文件登记失败：继续 external_legacy，不移动原件；
- 索引失败：降级搜索；
- candidate 失败：日报成功，知识任务重试；
- projection 失败：知识成功，投影任务重试；
- shadow 不一致：继续旧路径；
- 磁盘不足：停止对象复制和缓存，不影响现有读取。

回滚优先通过关闭 capability、停止新 job 和执行向前兼容的 compensating migration 完成；不得把升级前 WAL-safe backup 直接覆盖正在接收新邮件的 live mail.db，否则会丢失升级后的邮件事实、cursor 或用户决定。backup_manifest 只用于校验、取证和经明确授权的灾难恢复；若确需恢复，必须先停止写入、保存升级后增量并按 run/cursor 重放，且通过数据守恒门禁。对象目录在回滚窗口内只增不删，用户文件和历史 Vault 笔记永不作为回滚目标。

### 16.7 直接升级支持矩阵

仓库在 src/db/migrations/supported-upgrade-sources.json 维护机器可读 SUPPORTED_UPGRADE_SOURCES 清单，列出 schema version、旧附件/Markdown artifact version、最低应用版本和对应 importer；安装器、migrate、doctor 与 CI 从同一文件读取，禁止复制支持列表。规则如下：

- 工作区首发必须覆盖全部仍受支持、现实中可能存在的 pre-workspace schema 和 artifact，而不是只覆盖上一版本。
- 用户可以从清单中的任意版本直接升级到 current，不能被要求先安装 N-1。
- 删除某个来源版本支持前必须先有明确 EOL 政策、doctor 检测、可操作提示和独立批准；没有远程遥测时不得根据“没有看到命中”推断所有用户已经迁移。
- CI 对清单中每个来源版本运行安装/启动、三次幂等迁移、能力 Switch、回滚、再升级和用户文件哈希不变测试。
- 新版本 Contract 只影响已经完成本机门禁的实例；未完成实例继续保留上一稳定能力开关。

## 17. 可观测性与 Doctor

### 17.1 状态组件

在现有 /api/status 和 doctor --json 中增加：

- webui.local_session；
- workspace.catalog；
- workspace.objects；
- workspace.jobs；
- workspace.search；
- workspace.migration；
- knowledge.candidates；
- knowledge.auto_apply；
- projection.obsidian。

状态继续使用 healthy、unknown、stale、failed、needs_action 和 disabled。Obsidian 未配置时为 disabled，不降低 overall。

正常升级只显示简洁完成摘要。只有持续失败、权限缺失或需要用户裁决时才显示 needs_action。

状态详情至少提供 source/index high-water、pending/leased/retry/dead-letter/sent_unverified/needs_action job 数、最老 pending age、各兼容适配器 fallback 次数和最后命中原因、migration fingerprint 进度、candidate batch partial/failed 数、容量预算使用量及 Obsidian collision/conflict 数；不得包含 nonce、session、绝对路径、原始 query 或正文。

### 17.2 本地审计

审计事件至少覆盖：

- resource_registered；
- candidate_generated；
- candidate_decided；
- knowledge_revision_created；
- knowledge_status_changed；
- projection_exported；
- projection_external_change；
- projection_conflict；
- migration_phase_changed；
- capability_switched；
- rollback_applied；
- local_session_rejected；
- legacy_fallback_used；
- job_dead_lettered；
- sensitivity_declassified。

审计保存对象 ID、前后状态、actor、时间和 reason_code，不保存正文、附件内容或凭据。

### 17.3 健康不等于成功

- 对象目录存在不代表对象完整，必须校验哈希。
- 索引表存在不代表 ready，必须校验版本和完整性。
- Obsidian 文件存在不代表已同步，必须回读哈希。
- Agent 进程结束不代表候选已落库，必须有 candidate job 终态。
- migration phase 已写入不代表能力已切换，必须有独立 gate 结果。
- Host 校验通过不代表会话有效；API 健康检查与业务读取授权分别报告。
- job 处于 leased 不代表完成；必须检查租约、attempt 和最终状态。

## 18. 测试与验收门禁

### 18.1 数据守恒

- 迁移前后邮件、附件、实体关系和来源映射一致。
- legacy 文件路径、大小、哈希和 mtime 不变。
- 历史 Obsidian 笔记哈希不变。
- 不产生重复 resource、candidate、revision 或 object。
- 迁移连续执行三次，第二、三次零副作用。
- 对象孤儿和目录缺失都能被检测并给出确定状态。
- 邮件正文或 external_legacy 在 Evidence 创建后发生变化时，旧 SourceVersion 仍可读取并通过原哈希；不能固定时稳定变为 unverifiable。
- 解析器升级不会改写旧派生版本；新 parser_version 产生新 SourceVersion/derived resource。
- 同一 canonical 输入的 raw/canonical/object/source/content/payload/scope/semantic hash 符合第 8.3 节定义，错误的 hash 类型不能通过验证。
- 每一种 locator 都能在固定 SourceVersion 上复核坐标、excerpt/value hash 和 derivation；外部文件变更只创建新版本，不污染旧 Evidence。
- source、resource、Evidence、Knowledge 和 projection 的敏感级别不发生隐式降级；declassify_projection 只生成脱敏派生输出并保留原级别。

### 18.2 兼容性

- daily、patrol、fetch、deploy 和 Agent JSON 稳定退出语义回归。
- briefing-v2、agent-analysis-v1、行动项和飞书 envelope 回归。
- 旧配置、未启用 Obsidian、旧 staged Markdown 和旧 /api/files 回归。
- 新公共字段只做兼容扩展。
- WebUI 邮件、线程、附件、今日和行动项不回归。
- 所有集合接口验证默认/最大 page_size、不透明 token、稳定排序、过滤器绑定和末页语义。
- mutation 验证相同 request_id 同体幂等、异体冲突，以及 expected_version 并发失败。
- bootstrap、LocalClient、严格 Host、IPv4/IPv6、Range/下载、无会话 GET、服务重启和旧 `/api/files` 兼容均通过契约测试。
- request_id 过期后 tombstone 不允许重放，candidate batch 能区分空批次、部分失败和技术失败。
- SUPPORTED_UPGRADE_SOURCES 中每个历史版本都完成直接升级、回滚、再升级；不安装中间版本。
- 没有 staged Markdown 时仍完成现有行动项、可选飞书和 pipeline run 退出语义。

### 18.3 Obsidian 矩阵

- disabled 时 Vault 零读取、零写入。
- enabled 时只写受控知识目录和入口文件。
- 历史笔记不变。
- 单方工作区变化安全投影。
- 单方 Obsidian 变化产生待采用 diff。
- 双方变化产生三方冲突。
- 外部删除不静默重建。
- Vault 不可用时知识 revision 仍然提交。
- Zy-Mail Knowledge.base 全局过滤受控知识目录与 source: zy-mail，不显示 Vault 其他文件。
- 同名 unmanaged Base、重复 zy_id、复制文件、移动文件和 renderer 升级都进入确定状态，不覆盖用户内容。
- disabled 时不启动文件 watcher 或周期 reconciliation；enabled 时 watcher 丢事件仍由周期对账发现。
- 旧配置只得到 `normal-only`；confidential 投影必须有用户审计授权，declassification 不降低原 Knowledge/Evidence 级别。

### 18.4 文件安全

- 路径穿越、编码绕过、绝对路径和未知 ID 被拒绝。
- symlink 逃逸与检查后替换被拒绝或检测。
- MIME/扩展冲突采用保守响应。
- 超大文件、压缩炸弹、恶意 PDF/Office、解析超时和内存超限被隔离。
- 下载期间权限或文件身份变化不会泄漏其他文件。
- 并发同步、迁移、索引和 GC 遵守锁与版本边界。
- 任意 Host、DNS rebinding 域名、无会话、过期会话和伪造 Origin 对 bootstrap 与兼容 /api/health 之外的所有 GET/POST /api 都被拒绝；两个例外也必须通过严格 Host，且 /api/health 的既有字段不能扩张。
- bootstrap nonce 只能成功使用一次，不出现在 HTTP access log、query、审计、导出或 Obsidian 链接中。
- 静态启动页、错误体和 /api/status 未授权响应不泄漏邮件数量、路径、索引、迁移或用户配置；/api/health 只保留经过回归锁定的既有低敏感合同。
- LocalClient 不把 session、nonce、api-session 或响应正文写入配置、日志或持久 job；strict Host 不接受 `localhost`、代理头、DNS rebinding 或未监听端口。

### 18.5 故障注入

在以下位置终止进程并验证恢复：

- 对象落盘前；
- 对象落盘后、数据库提交前；
- 数据库提交后、索引 job 前；
- job 获取租约后、心跳前和外部副作用后、完成提交前；
- 知识提交后、投影前；
- migration checkpoint 写入前后。

同时模拟磁盘满、SQLite busy/corrupt、索引损坏、Vault 只读或移动、WebUI 重启和并发同步。

每次测试必须得到 success、retryable、degraded 或 rolled_back 之一，不能留下 unknown commit state。

job 测试还必须覆盖租约过期接管、重复投递、相同 dedupe_key、指数退避、dead-letter、进程重启和 SQLite busy。消费者执行两次与执行一次的规范结果完全相同；通知等不可天然幂等的外部副作用必须保存 provider receipt 或进入 sent_unverified，禁止自动重复发送。
- job 测试还必须覆盖副作用前/后/完成提交三个故障点、provider receipt 缺失、sent_unverified/needs_action、人工重新入队和容量阈值；任何终止点都不能留下 unknown commit state。

### 18.6 知识质量

- 相同输入不产生重复候选或 revision。
- 所有正式知识都有至少一个可定位 Evidence。
- 自动应用 100% 符合 update_fact 白名单。
- create、inference、conflict、merge 和 split 永不自动应用。
- 历史回放只生成 pending_review。
- 日报计数、通知、客套、行动项和原文复述被稳定拒绝。
- 搜索结果提供 why_matched。
- 每次 Agent 召回都有 retrieval_trace。
- model_assessment 伪造 direct/high、提示注入、proposal 注入状态字段或降低 sensitivity 均不能改变服务端 Evaluation。
- stale/degraded/落后 high-water 的检索永不触发 auto apply。
- update_fact 只有 fact_path、old_value_hash、scope_hash、类型和值全部精确匹配时才可能自动应用。
- facts_json、fact_schema_version、registry、extractor 和 renderer 的 golden fixtures 必须证明自动更新后 claim/context/implications 与 typed facts 一致；无 renderer 的条目永不自动应用。
- 相同 identity_key 不产生第二个事实 entry；relationship entry 与 knowledge_links 的重复语义被确定性检测并转为人工处理。
- query_hash、retrieval trace、why_matched 和 restricted 结果均通过敏感字段泄漏测试。

自动应用在 golden policy suite 和真实 shadow 回放出现任何越权时保持关闭。

### 18.7 性能与容量

在当前规模和十倍规模夹具上记录硬件、行数、文本量、对象量和索引大小。

目标：

- 本地统一搜索 p95 小于 300ms；
- 列表与元数据接口不读取完整大文件；
- 下载和预览流式传输；
- candidate/projection 失败不增加邮件核心链等待；
- 增量迁移不复制全部存量附件；
- 首次升级只做 metadata-first 登记，不因历史文件完整哈希阻塞 WebUI 或邮件服务启动；
- 后台 fingerprint job 遵守 IO/CPU/时间预算，暂停和重启后从 checkpoint 继续；
- 缓存和索引可按预算回收；
- 邮件核心流水线相对升级前无明显性能回退。

绝对目标与升级前相对基线同时报告。

### 18.8 仓库门禁

实施阶段至少执行：

~~~text
npm test
npm run check:imports
npm run verify
git diff --check
~~~

每个实施子项目还必须运行其直接相关的 Node、WebUI、迁移、安全或浏览器测试。

在第一条工作区路由实现前，仓库必须已有请求/响应 JSON Schema、分页/错误/幂等契约测试和 Host/session 安全测试；不能把它们推迟到 UI 完成之后。

## 19. 发布与实施拆分边界

本规格不得作为一个巨型提交实现，也不按“先建完所有 schema、再建所有 service、最后一次接 UI”的水平分层方式推进。采用端到端垂直切片，每片都包含最小 schema、服务、API、兼容适配器、迁移、doctor 和测试：

发布边界固定为：Release 1 只包含切片 0–2（安全/契约基线、只读资源/Evidence、人工知识闭环），且不开放 auto-apply、Obsidian 投影或历史全量 fingerprint。切片 3–7 必须作为后续独立发布/独立批准的能力；任何切片都不能因为“框架已存在”而提前启用未通过其专属门禁的能力。每个切片都必须有上一稳定路径和可观察的降级状态。

0. **安全与契约基线**：LocalSessionService、严格 Host、通用错误/分页/幂等 JSON Schema、workspace_sources/source_versions、workspace_jobs 最小状态机；尚不开放知识写入。
1. **只读资源切片**：一封邮件和一个附件从旧身份登记到 WorkspaceCatalog，经 AttachmentContentStore 双读比对，由受保护 resource/evidence API 流式读取；旧 API 行为不变。
2. **人工知识闭环**：固定 SourceVersion、Evidence、CandidateProposal/Evaluation、pending_review、用户接受/拒绝和不可变 Knowledge revision；自动应用保持完全关闭。
3. **运营解耦切片**：DeliveryCoordinator 与 transactional jobs 解除 staged Markdown 对行动项/飞书/候选的门控，在 Shadow 中证明旧用户结果与退出语义一致。
4. **搜索与召回切片**：knowledge/evidence 分类型索引、敏感内容预算、high-water、降级解释和 retrieval trace；自动应用仍失败关闭。
5. **可选 Obsidian 切片**：create-exclusive 目录/Base、受控全局 filter、确定性 renderer、三方对账和 disabled 零 IO；不读取 Vault 其他目录。
6. **自动应用 Shadow 切片**：只执行类型化 update_fact 离线判定和真实 shadow 回放，不创建正式 revision；独立安全评审后才可提出启用计划。
7. **逐能力 Switch 与 Contract**：按本机实例和已验证资源切换，完成直接升级矩阵、兼容观察、回滚演练，再移除零命中的运行时分支；保留一次性 importer。

每个子项目都必须：

- 使用测试驱动实现；
- 保持旧公共接口可用；
- 明确 schema、回滚和故障测试；
- 只添加该切片真正使用的表、字段和 job kind，避免预建长期闲置抽象；
- 通过 capability flag 独立启停，并拥有上一稳定路径；
- 产生可以让真实存量夹具端到端验证的用户可见结果，而不只交付内部框架；
- 不混入无关重构；
- 完成代码质量审查与最小充分验证后再进入下一项。

## 20. 与既有规格的关系

### 20.1 保留

以下设计继续有效：

- 2026-08-27-local-pipeline-cursors-and-obsidian-design.md 中的本地 cursor、pipeline_runs、briefing-v2、核心与下游解耦。
- 2026-08-27-daily-pipeline-agent-result-observability-design.md 中的 Agent 回执、步骤状态和失败传播。
- 2026-08-28-email-search-ranking-design.md 中的 emails_fts v2、五字段优先级和 LIKE 降级。
- 2026-08-25-user-trust-decision-workspace-design.md 中的用户控制、乐观锁、状态与隐私原则。
- 2026-08-09-webui-read-workspace-completion-design.md 中的附件路径安全、线程阅读和 mutation 防护；其中“loopback + same-origin mutation 足以保护读取”的隐含边界由本规格第 9.3 节收紧为严格 Host + LocalSessionService。

### 20.2 被本规格替代

本规格替代以下旧行为的未来方向：

- 每个 daily run 必须生成一篇 Obsidian 日报。
- 把日报 Markdown 作为永久知识载体。
- 继续新增 MOC 日报条目和 Daily Note 邮件速览。
- 通过实体 marker 把未审核摘要直接写进长期实体页。
- 把 obsidian-output 与 obsidian-archive 作为新工作区主目录。
- 以 root/path 文件树作为新工作区公共模型。

旧实现会通过迁移适配器渐进退出，历史数据不删除。

## 21. 设计依据与参考

### 21.1 项目依据

- src/webui/services/file-browser.js：当前受控路径浏览、预览与下载。
- src/webui/routes/files.js：当前固定文件根路由。
- src/artifacts/builders.js：当前 agent-analysis-v1 → 日报 Markdown。
- scripts/pipeline/obsidian-writer.js：当前 Vault 写入、MOC、Daily Note 与实体 marker。
- scripts/pipeline/run-all.js：当前 daily 三阶段、下游步骤与 Markdown archive。
- src/services/pipeline-cursor.js：当前本地 cursor 与 pipeline run 原子边界。
- src/db/index.js：当前搜索索引状态、完整性和降级模型。
- src/config.js：当前 Obsidian 可选配置边界。

### 21.2 外部参考

- Obsidian 数据以本地 Markdown 文件保存，并会检测外部修改：
  https://obsidian.md/help/data-storage
- Obsidian Properties：
  https://obsidian.md/help/properties
- Obsidian Bases：
  https://obsidian.md/help/bases/syntax
- Obsidian Backlinks：
  https://obsidian.md/help/Plugins/Backlinks
- Obsidian CLI 依赖正在运行的应用：
  https://obsidian.md/help/cli
- Obsidian Sync 冲突处理：
  https://obsidian.md/help/sync/troubleshoot
- SQLite FTS5：
  https://www.sqlite.org/fts5.html
- SQLite 同时只允许一个 writer：
  https://www.sqlite.org/lang_transaction.html
- SQLite Foreign Keys：
  https://www.sqlite.org/foreignkeys.html
- Transactional Outbox 与幂等消费者：
  https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html
- API 集合首版分页与不透明 page token：
  https://google.aip.dev/158
- API request ID 与幂等：
  https://google.aip.dev/155
- W3C PROV 概览：
  https://www.w3.org/TR/prov-overview/
- Node.js 文件系统 API：
  https://nodejs.org/api/fs.html
- Node.js Permission Model：
  https://nodejs.org/api/permissions.html
- OWASP Path Traversal：
  https://owasp.org/www-community/attacks/Path_Traversal
- OWASP File Upload Cheat Sheet：
  https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html
- OWASP Node.js SSRF 与 DNS rebinding：
  https://owasp.org/www-community/pages/controls/SSRF_Prevention_in_Nodejs.html
- OWASP LLM05 Improper Output Handling：
  https://genai.owasp.org/llmrisk/llm052025-improper-output-handling/
- OWASP LLM06 Excessive Agency：
  https://genai.owasp.org/llmrisk/llm062025-excessive-agency/
- Strangler Fig：
  https://martinfowler.com/bliki/StranglerFigApplication.html
- Parallel Change：
  https://martinfowler.com/bliki/ParallelChange.html
- Branch by Abstraction：
  https://martinfowler.com/bliki/BranchByAbstraction.html
- Evergreen notes 的原子化、概念导向与密集链接：
  https://notes.andymatuschak.org/zR6RRbCfY5rFkiimFnaJZKB
- PARA 与可行动性：
  https://fortelabs.com/blog/para/
- Progressive Summarization：
  https://fortelabs.com/blog/progressive-summarization-a-practical-technique-for-designing-discoverable-notes/

## 22. 完成定义

本节区分 Release 1 和最终能力完成。Release 1 只能声明“只读证据与人工知识闭环完成”；自动应用、Obsidian 投影、全量历史 fingerprint 和旧路径 Contract 不属于 Release 1 的完成条件。

Release 1 必须同时满足：

- 第 0–2 个垂直切片的机器契约、LocalSession、Source/SourceVersion/Resource/Evidence 和人工 Candidate/Knowledge revision 通过测试；
- Evidence 可以按第 8.3 节的哈希和 locator 在固定 SourceVersion 上复核，且失败状态不会写入正式知识；
- candidate batch、job、request_id tombstone 和 expected_version 具备幂等/恢复语义；
- auto-apply capability、新版 Obsidian watcher/ProjectionService writer、历史全量 fingerprint 均保持 disabled；已有用户的 legacy Markdown adapter 按旧能力开关继续工作，邮件核心链和旧 `/api/files` 行为不回归；
- 迁移只做 metadata-first 登记，原始文件、Vault 笔记和邮件业务行哈希/身份不变，并可回到上一稳定读取路径。

只有在后续切片也分别满足其专属门禁后，才可声明完整的“受控本地知识工作区”完成：

1. 邮件核心链、知识链和投影链具有独立、经过故障测试的提交边界。
2. 所有本地 API 通过严格 Host、一次性 bootstrap 和本地会话保护，并通过 DNS rebinding/无会话读取门禁。
3. WebUI 通过不透明 ID、首版分页、幂等 request_id 和乐观版本完成资源、证据、知识、投影与审核闭环。
4. Evidence 指向可读取的不可变 SourceVersion，解析派生链和敏感级别可审计。
5. 高质量知识门禁、服务端 CandidateEvaluation、类型化自动应用白名单和不可变 revision 全部生效。
6. Obsidian 未启用时系统完整且 Vault 零 IO；启用时 Base 严格过滤，只投影受控高价值知识并可三方对账。
7. 存量文件与笔记未被移动、改写或删除；SUPPORTED_UPGRADE_SOURCES 全部可以直接升级、重跑与回滚。
8. durable job 的租约、重试、幂等和 dead-letter 生效，任一异步失败都不会产生 unknown commit state。
9. 搜索可解释、可降级、有 high-water；降级或陈旧检索永不驱动自动应用。
10. 旧日报 Markdown 与 parsed_path 运行路径完成真实兼容观察并可安全收缩，一次性 importer 继续保留。
11. 所有数据守恒、安全、质量、性能和发布门禁通过。

本规格已进入实施与验收闭合阶段。后续自动应用、Obsidian 投影写入、历史全量 fingerprint 与旧路径 Contract 仍需各自的独立门禁和用户批准，不能因本规格已实施而自动启用。
