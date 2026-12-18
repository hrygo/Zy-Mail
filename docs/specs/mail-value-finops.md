---
title: 日报动作准入、知识捕获与可选记忆
date: 2026-11-05
status: implemented
---

# 日报动作准入、知识捕获与可选记忆

Zy-Mail 使用本地快照、一次有界背景准备、一次语义分析和确定性部署。Knowledge V2 是正式知识的权威；Hindsight 是用户配置现成邮件专用 bank 后的可选增强。本文描述源码契约，安装态生效由安装与活体端点验收另行确认。

## 交接与证据

新建 daily briefing 显式声明 `analysis_contract: agent-analysis-v2`；旧 run 保留 v1，不改标。回执声明 analysis input、scaffold、context、analysis/evidence 和 manifest 路径；空窗口不分析、不召回、不捕获、不部署。

所有邮件含 P2 按原身份、分类、主题与顺序覆盖。邮件/附件 source_ref 绑定账户、run、窗口、有序集合和内容 fingerprint；其本身不授予写权限。附件保留本地 ID、真实 remote_id、可用状态与内容 hash，未读/未解析/内容不足明确区分。正文续读与附件读取返回绑定 run/principal/Unicode 码点范围的读取回执，使用当前窗口的本地材料。

附件优先读取已有文本。对已缓存的 XLSX、DOCX、PPTX 和带文字层的 PDF 原件，`local_parse` 使用受限读取取得文件字节，再交给共用解析器。回执绑定读取时的原件哈希、文本哈希和实际读到的区间。提交时重验文本，构建和部署前重验原件及邮件归属。该路径不物化文本、不下载附件。缺少 PDF 工具、无可提取文字、格式不匹配或平台不支持安全打开原件时不签发读取回执。扫描 PDF 和图片的独立 OCR 不进入日报签名证据。

同一附件的原件哈希或文本哈希变化后，日报要求从 `offset:0` 重读。成功取得新版首段后，旧版回执失效。分析封存前可用 `discard_attachment_evidence` 清除单个附件的回执并提交证据缺口。封存后原件失配时，配置交付返回 `delivery_block`，本地报告和既有交付回读仍可用。当日恢复原件后可显式重试配置交付。

`pipeline analysis-submit` 接受完整分析、补读回执及必要 shard_results，核对背景 seal、原文 hash、读取范围、覆盖和顺序，原子替换 analysis/evidence。只有可信非空完整日报预检可发行候选绑定的 capture_context_ref / request_id。CLI、MCP 与 HTTP 共用领域规则，不从自报 mode 或正文获得权限。

输入计划优先完整连续线程；单片预算 48000 字符，最多 8 片，超长单信按码点切分并保留 256 字符重叠。宿主已有独立上下文能力时每片一次分析，最多一次 reduce，结果总预算 16000 字符；不增加模型 transport。无能力、超限或不完整时停止本 run 部署。整个 run 最多一次额外语义 pass，reduce 占用该额度。

## 日报提交与补报

`daily-workflow` 在邮件末页返回 `analysis_template`，计入同一回执的 UTF-8 字节预算。`analysis_plan.required_shard_summaries` 表示提交时所需的摘要数。`single` 为 0，允许省略 `analysis.shards` 或提交空数组。`sharded` 沿模板的零起始分片编号填写摘要。摘要字符串数组 JSON 序列化后的 Unicode 码点数上限由 `analysis_plan.max_shard_summary_chars` 给出。超限回执在 `/analysis/shards` 返回 `SHARD_SUMMARY_BUDGET_EXCEEDED`、`limit` 和 `actual_chars`。逐封分析使用快照内的 `mail_index` 和原顺序。

提交未通过 Schema 时，`failure_stage=input` 回执给出有界的字段、规则与限制。进入工作流后，分片和邮件覆盖校验沿用 `INVALID_ARGUMENT`，给出期望与实际条数。分片顺序错误包含期望及实际编号，逐封覆盖错误包含首个不符位置。普通批次多填的分组摘要可按 `repair` 移去。每个 run 在确认业务写入尚未开始的首次输入校验失败时提供一次自动修正续步。其后同一批次保持 `needs_analysis`，状态回执包含最新的 `last_validation_issue`，包括仍需补读的证据。重交最近一次确定性输入错误会重放原回执。写入中断使用原 run 的封存恢复，阶段未知时查询原 run 状态。

旧 `ANALYSIS_INPUT_REJECTED` 窗口可在状态和待补报清单查看恢复候选。恢复使用显式 `begin(run_id)`，核对原账户、上海日期、已提交区间、快照指纹和签名证据。只接受确认未开始业务写入的分片或逐封覆盖校验错误。封存标记、产物或投递账本存在时保留阻塞状态。核验通过后在日报锁内原子恢复为待分析，保留原拒绝原因和尝试次数。

引用证据未读时，`validation_issues` 指向提交中的引用字段。同封证据尚未读时先补读，同一分析重新验证证据，补读不消耗自动修正额度。错封或窗口外的行动引用、重复知识提案编号和缺少引用按输入错误修正。两类问题同时出现时，CLI 先报告需要更正的字段，再应用诊断条数上限。提交或续读发现附件变更时，回执保留原读取方式，提供同一附件从头读取的续步。成功读取新版首页后，弃用该附件的旧分页回执。

本地报告以 `verification.scope=report` 且 `ok=true` 验收。跨日补报沿原日期及已提交游标生成本地报告。分析已封存时，`finish(mode=report_only)` 在原 run 提取报告。`read(section=report)` 的 `ready` 表明本页读取成功，报告完整性以验收回执及取完续页为准。`data.state` 保留原投递进度。投递终验失败的 `status` 和 `begin` 保持投递阻塞，并提供已验证报告及适用的续批。字节预算不足时回执保留原 run 和已有核验信息，给出扩大预算的安全续步。

读取保留已有投递记录，缺失的报告行从已保存的投递结果初始化。批次编号按经核验的同日父子链计算，补行顺序不影响编号。投递对账沿原身份执行，首次对账可同时补齐报告行。配置投递、对账和 WebUI 回填建立 Markdown 链接时，核对清单和文件的批次归属。同步本地索引时复核已有链接，清理归属不符的链接。

配置投递或对账的索引写入失败时，`DAILY_REPORT_SYNC_FAILED` 保留投递验收信息和同一 run 的对账续步。终验结果与索引待同步标记一并落盘，直到索引写入成功。`status` 和 `begin` 返回 `report_sync_pending=true` 及原 run 的 `reconcile` 续步。终验已有结果时，该续步只同步本地索引。终验失败的回执用 `delivery_verification` 保留失败证据，仍可同时通过 `verification.scope=report` 验收本地报告。

跨日续批使用原先预留的身份及截止游标。可验证的旧日预留仍持有下一段游标时，当天 `begin` 和兼容入口 `daily` 均返回 `DAILY_RESERVED_BATCH_PENDING` 及旧批续步。续完之后可以启动当天日报。未预留的积压由当天入口领取。正常续批链需要先生成前批报告，待补清单在每个上海日期最多有一个缺报告的批次，按日期向前翻页。

## 有界背景与待办

本地背景最多 12 条任务；本地知识加 Hindsight 合计最多 6 条，其中 Hindsight 最多 3 条；公共 context 预算 16 KiB，保留签名余量。任务优先当前邮件/线程的精确关联，其次有界关键词；已完成任务可供解释但不会因此重开。固定候选续页带签名，不扩大历史搜索；续页中的任务可用于 relate，提交/构建/验收共用封印验证后的私有固定候选，不扩大公共 context。不可用与未命中分开表达。

| disposition | 行为 |
| --- | --- |
| `create` | 明确本人执行/协调责任、可核验成果及实际已读证据；仅 P0/P1，投影为新正式待办 |
| `relate` | 指向背景中的既有 task id/version，只说明关系，不更新其状态或期限 |
| `suggest` | 可选建议，显示解释，不建待办 |
| `needs_evidence` | 责任、成果或材料不足，说明缺口，不建待办 |

P0/P1 是邮件分类，不等于本人责任。期限保留来源日期、角色和适用范围；同一角色范围内冲突未定时 deadline 为 null 并说明建议就紧待确认。缺依据为 null；已回复或过期不证明任务完成。P2 实质风险与期限进入总摘要和逐封解释。

普通待办支持完成、跳过/不需要、重开；请求带版本，冲突刷新提示且不覆盖其他页面修改。任务状态与邮件处置保持独立。v2 以完整描述、成果和责任生成稳定 admission_key，不含 run_id/期限/优先级；不同成果共用描述前缀仍各自保存，人工修改后重放不覆盖。旧待办 ID、版本、状态、期限和外部引用保持原值；遗留前缀唯一约束仅适用 admission_key 为空的条目。

## 知识资格、查重与配额

每封填写 knowledge_assessment；同一次分析最多提出 3 条最高价值候选，不因项目特定、有日期或含待办整封排除。四项资格为可核验已读来源、明确适用范围、至少约 30 天的有效期依据或明确持续生效条件、能够改变未来同类判断的复用价值。未知期限保持 null。

`formal_rule` / `decision` 可由人类在受保护知识工作台确认的原始可信渠道单源支持；默认渠道为空，按账户和版本存储。`observation` 需要独立原始支持，重复转发不计独立。正文自称权威不改变策略。

仅合格候选查重。搜索在 SQL 内应用可见性/状态/有效期后按 keyset 分页；cursor 绑定 principal、查询、scope、策略和 generation。逐页到 `coverage=complete && search_complete=true` 才确认完整；`query_truncated`、预算不足、不可用或续页失败均跳过并审计。确定性短查询不另用 LLM。无实质变化跳过，修订保留 expected_revision_id 和未改字段。

自动 daily 写入的 proposal、claim、run、账户、principal、分析 hash、request_id 和真实签名来源共同绑定；新引用 excerpt 必须来自已读范围并能捕获为不可变本地来源版本。服务端再次校验资格与完整查重，不以 Agent 自报成功为依据。写一次、核对原 operation；未知不换键重写。

创建/实质修订按同账户跨 scope、实际提交日 Asia/Shanghai 在事务内合计最多 3 条；未知预留持续占用，跨午夜提交重新核对。重放、无变化、已确认失败不消耗额度。真实 LocalSession 人工编辑独立；CLI 独立维护可在用户聊天明确授权具体操作后，使用 `knowledge write-confirmed` 对单条命令在进程内签发并消费限定内容、principal、scope、请求及有效期的 grant；现有人类 UI grant 路径继续可用。聊天确认由本机 Agent 宿主判断，CLI 不独立验证聊天用户身份，该能力不适用于邮件发送。知识失败不阻断日报；结果只进入审计，不进入卡片、通知或待办。

LocalSession 知识编辑器和已验证的聊天授权单条写入可按 `api_mid` 选取本地邮件引用；共享运行时按安装归属补入 `account_key`。显式账户值不覆盖，缺少安装账户时不猜测；未授权的 Agent 和签名日报来源不使用该补全路径。引用仍须通过完整 locator 校验和本地快照捕获。

新增迁移 `v2-001-daily-capture-quota` 保留 V2 基线及已发布 ID/checksum。连接能力触发器阻止绕过迁移检查的旧知识写入器；关闭功能不删除账本。`v2-002-action-admission-identity` 另行新增待办 identity/outcome 与分离的唯一索引，不重写旧行，不改变 001 checksum。用户库升级由正式升级流程处理。

## 部署

analysis/context/evidence 与 manifest 绑定相同 contract/hash、run、cursor、counts。v2 暂存输出须与确定性 card/action items/可选 Markdown 完全相符；不匹配时走公开 CLI 的构建分支，构建校验失败不开始外部部署。只有 create 生成 action-items；旧任务不被覆盖。

`[obsidian].daily_digest` 缺省 false；关闭时不生成/部署/验收摘要 Markdown。已完成 run 的不同分析提交被拒；同 hash 仅只读重放，不重新发行捕获 grant。正常一次 deploy，部署尝试或已有部署后对原 run 一次 `pipeline verify --require-deploy`；本地验证不能证明外部送达。sent_unverified 与未知分别记录，均不换键重发。

## Hindsight

配置位于单层 `[hindsight]`，字段见 `config/user.example.toml`。缺 endpoint/bank、off 或无效配置不访问网络、凭据、bank；不扫描宿主配置、不创建 bank、不安装服务。非 loopback 必须显式允许且使用 HTTPS，不跟随重定向，不接受 URL 内凭据或明文 API key。鉴权仅走平台凭据引用；localhost 下游仍可能调用外部模型。

就绪检查仅读取配置服务的 OpenAPI 和指定 bank，确认命名操作、必要字段与 `bank_id`；优先使用只读配置接口 `/config`，较早服务仅声明 `/profile` 时使用该接口。缺失、身份不符或读取失败均降级，构造/工具发现不探测，不通过写探针判断可用性。能力缓存按配置身份，60 秒到期；异步幂等、原 operation 查询、来源映射、文档读取/删除任一缺失时保持只读。

每非空 run 最多一次有界 recall：含就绪总 deadline 3000 ms，结果和支持事实总预算 1500 tokens、最多 3 项，本地优先且预算满时跳过。只发送确定性短查询和账户/scope 标签，返回后再核对当前本地 entry/revision、权限、状态、有效期及来源。observation 的所有原始支持须可映射；使用本地当前主张，远端综合不晋升为事实。背景身份/权限配置变化时同 run 不再次召回，降级为本地方案。

开启 `allow_write` 后，既有 WebUI 每 60 秒处理一次有界增量同步；无工作不探测服务，服务关闭取消在途请求，不新增 daemon。首次从启用事件序号开始，不回填历史。日报进程只准备背景，不 flush；未由后台处理时状态为 sync_deferred。

同步复用 workspace_events 与 `kind=projection` 的 workspace_operations。稳定 item key 包含账户/endpoint/bank/scope/entry/revision/payload hash；稳定 document_id 映射同一条知识。batch 的不可变 request.members 与预选 UUID 在 HTTP 前持久化，子操作 response 只缓存关联，清理不依赖可过期 response；checkpoint 在持久入队后原子推进，丢失时依稳定键收敛。

`knowledge operation --id <operation_id>`、HTTP 与 MCP 共用 `operation-result` 契约。`result` 包含单条知识写入回执、封闭的 Hindsight 同步元数据回执或 `null`。同步终态的 `state` 为 `verified`、`unavailable` 或 `too_large`，可附原远端 operation、所属 batch、配额日与 `usage=unknown`；不返回知识正文或原始请求。未成功或响应已过保留期时 `result=null`，原 `status/effect_state` 仍保留。读取只查询本地账本，不轮询外部服务、不触发同步或重发；本地成功回执仍须结合原远端核验判断实际交付。

每 tick 最多一批 retain、最多 10 文档；每上海日新/变化文档上限 10，未知预留保守计入。每文档最多 8000 码点，超长跳过外部而保留本地。接受与 verified 分离，每 tick 最多查询两个原 operation；未知、404/409、远端 failed/cancelled 不能证明无效果，只核对原 ID。仅明确无效果的失败以原 payload/UUID 最多尝试 3 次。同一文档版本串行，旧未知阻止新版本覆盖。

归档、过期或权限/来源撤销立即影响本地召回过滤，并派生单独删除作业；删除等待同文档在途 retain 核实，避免迟到写入复活。删除未知只读取原文档核对。能力失效停止新写入并记 needs_action；off 连清理都停止，保留对象引用，不清空 bank。usage 无回执即 unknown，不声称异步免费。

H4 原始证据记忆尚未启用，`retain_mode=evidence` 不开启写同步；默认不上传整封邮件、附件或未沉淀的观察。不调用 Reflect、不自动创建知识页、不改下游模型或 Batch 策略。

## 来源与验证

实现与必要隔离验证见 [实施报告](../reports/2026-11-05-mail-value-finops-implementation.md)，任务与裁决见 [顺序实施总纲](../plans/2026-11-05-mail-value-finops/04-implementation-roadmap.md)。效果改善需安装后观察，未执行严格费用/转化率基准。

HTTP 适配依据官方 [Retain](https://github.com/vectorize-io/hindsight/blob/main/hindsight-docs/docs/developer/api/retain.mdx)、[Recall](https://github.com/vectorize-io/hindsight/blob/main/hindsight-docs/docs/developer/api/recall.mdx)、[Operations](https://github.com/vectorize-io/hindsight/blob/main/hindsight-docs/docs/developer/api/operations.mdx) 和官方 Cloud OpenAPI（核验 2026-11-05）；实际部署能力仍由只读就绪确认。
