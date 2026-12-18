# Hindsight可选增强 Implementation Plan

> **For agentic workers:** 使用已安装`executing-plans`按H1→H2→H3实施；H4为另行选配切片。H1–H3 源码实施完成，H4 保持另行选配；未访问真实 bank 或写入邮件。

**Goal:** 用户已有合适Hindsight时增加跨日背景；缺配置或故障时完整执行本地方案。

**Architecture:** Knowledge V2保留正式知识权威，Hindsight只是可选provider。日报前有界recall；本地提交后的事件派生持久同步作业，由既有WebUI服务异步处理，不占日报部署关键路径。

**Tech Stack:** 现有Node原生fetch、AbortController、平台凭据适配、V2事件/操作账本、Fastify生命周期；不新增模型SDK、代理网关、数据库或后台守护服务。

**Spec:** [优化方案§12](03-optimized-proposal.md#12-hindsight配置就绪才启用的可选增强)与[顺序总纲](04-implementation-roadmap.md)。日期2026-11-05。

## Global Constraints

H1–H3在C1–B5本地闭环之后实施。自动发现工具不等于允许写入；必须配置邮件专用bank、scope与读写范围。只读bank可仅召回；写能力不足不影响本地日报。邮件正文/附件不会默认全量上传，开发项目bank和个人公共bank不自动复用。FinOps采用有界调用/内容和增量异步，不要求基准测试或严格usage采集。

## Review Focus

缺配置零网络请求（H1）、localhost背后可能有其他模型provider（H1数据范围）、旧记忆/撤权/跨scope混入（H2）、接受未完成和结果未知混同（H3）、证据保留/撤销/清理能力不足（H4）。

## 1. 拟议配置与统一provider接口

使用现有解析器支持的**单层**`[hindsight]`，不引入`[knowledge.hindsight]`或顺手更换TOML解析器。

```toml
[hindsight]
mode = "auto"                 # off / auto；缺endpoint或bank仍为disabled
endpoint = ""                 # 用户显式填写，不猜端口或扫描宿主配置
bank_id = ""                  # 用户已准备的邮件专用bank；不自动创建
scopes = ["personal"]
allow_remote = false           # 非loopback需显式允许，默认HTTPS且不跟随重定向
allow_write = false            # 一次配置确认后可开启；默认仅召回
retain_mode = "knowledge"     # knowledge / evidence；evidence额外需要H4
recall_timeout_ms = 3000
recall_max_tokens = 1500
recall_max_items = 3
sync_max_documents_per_day = 10
evidence_max_per_day = 6
evidence_ttl_days = 30
```

这些键属于本分支新增契约；已安装运行态尚未更新时不可直接使用。API凭据走已有平台凭据适配，配置/回执只含凭据引用；无鉴权的本机部署可以不提供key。用户配置的数据范围涵盖Hindsight及其实际下游处理链，不能以endpoint是localhost推断内容不离机。

`createHindsightProvider({config,fetch,credentialReader,clock})`返回：

```text
capabilities() -> {configured,recall,async_retain,idempotent_operation,operation_read,document_delete,source_lineage}
recall({query,scope_id,max_tokens,signal}) -> Promise<{items,state,warnings,usage}>
retainBatch({items,operation_id,signal}) -> Promise<{operation_id,state,usage}>
readOperation({operation_id,signal}) -> Promise<{state,effect_state,warnings,usage}>
deleteDocument({document_id,signal}) -> Promise<{operation_id,state,effect_state,warnings}>
```

删除能力在H3正式知识同步时即需要，H4复用它处理证据到期。provider状态不直接使用HTTP 200当业务完成；输出转换成总纲的ContextItem/SyncOutcome。capabilities来自已确认API契约与只读元数据，不能通过向真实bank试写来探测。

## H1 配置、就绪识别与HTTP适配

**Files**

- Create: `src/integrations/hindsight/config.js`、`client.js`、`index.js`、`test/hindsight-provider.test.js`。
- Modify: `src/config.js`、`config/user.example.toml`、`src/paths.js`及配置文档。
- Reuse: `src/platform/credentials/index.js`及现有平台实现；不复制凭据值到新文件或日志。

**Interfaces**

- `resolveHindsightConfig(raw) -> {state,config,reasons}`统一校验/限幅；首期recall最长3000ms、max_tokens≤1500、max_items≤3，只允许显式降低。
- `config.hindsight`仅读取配置；provider构造和MCP发现零HTTP、零建bank、零安装。
- 状态`disabled|read_only|ready|degraded`；只读能力可用即可加入背景，async_retain/idempotency/operation_read/document_delete任一未确认则写同步关闭并说明原因；不必等H4才具备撤销能力。

- [x] **H1.1 写失败测试。** 无配置、off、缺bank时fetch零调用；只读bank可recall而retain拒绝；401/404/能力不足显示降级。非loopback未允许、URL含凭据、重定向、无效scope均不能发送查询/密钥。
- [x] **H1.2 实现配置与惰性就绪。** 首次有需要时做一次只读bank/能力确认；不读其他bank或全机MCP配置。就绪信息按配置fingerprint缓存，配置变化即失效；不能把其他服务health=200当Hindsight就绪。允许的认证方式按该部署实际契约判断，缺少必须凭据时回本地方案。
- [x] **H1.3 实现最小适配。** 官方HTTP请求集中于client.js，参数/响应白名单、body大小、deadline、脱敏错误和能力映射统一；使用注入fetch做假服务测试。调用失败不创建新模型会话，不使用宿主MCP绕过固定profile。
- [x] **H1.4 验证并交付。** 运行`test/hindsight-provider.test.js`和`test/mcp-runtime-read-boundary.test.js`；README/用户配置说明标明“可选、需现成服务、只读也可工作”。不安装SDK、不改已有bank策略、不修改真实凭据。

**FinOps/退出条件：** 未配置零开销；只读就绪不启动推理试验，未确认的写能力保持关闭。

## H2 一次有界recall与本地降级

**Files**

- Create: `src/integrations/hindsight/recall.js`、`test/hindsight-recall.test.js`。
- Modify: `src/services/daily-analysis-context.js`、`src/services/daily-analysis-pack.js`、`scripts/pipeline/run-all.js`、Skill日常背景说明。

**Interfaces**

- Consumes: C4 `prepareDailyAnalysisContext`的memoryProvider；H1 provider；本地权限/条目当前版本及已声明来源引用。
- Produces: `prepareHindsightContext({provider,runContext,principal,query,budget})`，返回provider=hindsight的ContextItem与coverage。
- 每非空run最多一次recall；整个Hindsight准备（包括只读就绪）共享3000ms deadline。最多3项、1500返回tokens，和本地知识合计6项/背景16KiB；本地优先，预算不足可直接跳过Hindsight。

- [x] **H2.1 写失败测试。** 空窗口/off/背景预算耗尽零recall；超时只调用一次且本地context仍返回。远端无结果与服务失败分别为complete/unavailable，不互相冒充；不重试、不额外reflect。
- [x] **H2.2 构造有限查询。** 从当前邮件已有主题/事项/关键词确定性合并为短查询，不附整批正文、收件人名单或凭据。时间参考使用本run上海日期，旧背景不加入窗口和P0/P1/P2计数。
- [x] **H2.3 落实来源与权限过滤。** 本地镜像知识必须匹配当前entry/revision/scope/status；过期、归档、撤权、未知来源拒绝。world/experience只接纳能映射到允许本地源的项目；observation须展开可核验原始支持，无法取得lineage则丢弃该综合项，不以高分或置信度替代证据。查询使用账户/scope过滤，返回后再次本地校验。
- [x] **H2.4 验证和复用。** 跑新增recall测试、daily-analysis-context和daily-run-isolation；同run只复用身份/配置/权限版本匹配的声明context，不因恢复再recall。降级信息进入诊断审计，日报保持业务内容，不生成“修Hindsight”的用户待办。

**FinOps/退出条件：** 正常分析仍只处理一次合并背景；若重试修复分析也复用同一背景，不再次召回。无严格效果基准要求，不宣称已节省费用。

## H3 正式知识的持久增量同步

**Files**

- Create: `src/integrations/hindsight/sync.js`、`sync-worker.js`、`test/hindsight-sync.test.js`。
- Modify: `src/knowledge/events.js`、`src/knowledge/operations.js`、`src/webui/server.js`、`src/paths.js`。
- Reuse: `workspace_events`、`workspace_operations`的`kind='projection'`及现有租约/effect_state；不新增第二个outbox表，不对本地知识write增加网络等待。

**Interfaces**

- `createHindsightSync({db,provider,reader,principal,config,clock})`提供`enqueueChanges({after_seq,limit})`和`flush({max_documents})`。
- `createHindsightSyncWorker({sync,clock,timers})`提供start/stop，只有已配置allow_write的WebUI服务启动；单实例worker每60秒一次有界tick，无工作时不发HTTP，服务关闭取消在途请求。
- checkpoint存`paths.data/hindsight-sync-state.json`，原子替换，含配置/授权版本、启用起始seq和已入队seq；仅是同步游标，不是知识或daily cursor权威。首次从启用seq开始，不默认回填存量知识。

### 持久身份与状态

| 对象 | 规则 |
|---|---|
| item作业 | `projection/hindsight_sync_item`；稳定key包含account、bank、scope、entry_id、revision_id、payload_hash及协议版本 |
| 远端document_id | account/bank/scope/entry_id稳定映射，不用主题；revise替换同一文档，具体版本入metadata，本地保留完整修订 |
| batch作业 | `projection/hindsight_retain_batch`；选定item集合在同一事务冻结，provider operation UUID在发出前持久化；不得换批次成员重放同一UUID |
| 作业状态 | pending→prepared/executing→accepted→verified；failed或unknown分别保留effect_state；unknown只核对原operation |
| 版本串行 | 同一document一次只允许一个在途版本；旧排队版本未发送可标superseded，旧在途未知则阻止该文档较新版本抢先覆盖 |

- [x] **H3.1 写失败测试。** 本地知识成功但服务离线仍保留本地成果；enqueue后进程崩溃/重启不丢失、不重复。no_change和同键重放不产生第二个作业。相同文本不同账户不共享身份。
- [x] **H3.2 从已提交事件派生作业。** 为events增加有界、白名单的投影变更读取，不扫描邮件。读取当前已授权知识，按明示范围导出主张/适用条件/依据引用；仅在作业持久化后推进checkpoint。跨checkpoint崩溃依稳定item key收敛。载荷原文不写日志，操作载荷使用现有保留策略；过期不可恢复时needs_action，不能用同键重建不同内容。
- [x] **H3.3 增量、幂等、异步发送。** 每tick最多1批retain、每批最多10文档、每个文档最多8000字符；自动同步每上海日最多10个新/变化文档，重试/未知预留计入工作量，超出保留待处理。需要发完整当前版本但超过上限时不截断当完整知识，标too_large并跳过外部同步，本地不受影响。batch提交使用预先持久的UUID和async=true；接受后保存原operation_id，不等待综合完成。
- [x] **H3.4 核对未知与生命周期。** 每tick最多查询2个已有operation；未知先查原ID，不自动再retain；只有已证明无效果的失败才允许同键原payload的有界重试，最多3次总尝试。远端冲突不换UUID。归档、修订或权限撤销立即影响本地recall过滤；已授权的远端文档清理由独立`projection/hindsight_delete_document`作业调用H1删除接口，按真实回执核对。删除能力是初次开启写入的前提；之后能力失效记needs_action并禁止继续向该范围同步。显式off停止包括清理在内的新外部操作，未清理对象如实记录。不能以本地过滤代替远端数据清理。
- [x] **H3.5 验证并交付。** 跑新增sync测试和现有operation功能回归，mock accepted未完成、404/409、超时、旧版本晚完成、checkpoint崩溃及撤权。WebUI未运行时显示sync_deferred，不加新daemon、不把启动服务作为日报前置；配置off停止新外部操作，保留原operation供明确核对，不清空bank。

**FinOps/退出条件：** 同步不重跑语义分析、不重跑日报，不把同步失败转成待办或通知。只登记可获得的usage；async无usage即unknown，现有bank自动合并/知识页刷新可能另有成本，不能自行修改它们或声称异步免费。

## H4 少量证据记忆另行选配

H1–H3交付时本项保持关闭。它用来支持跨日形成新结论；仅镜像已提交知识不会自动补齐尚未沉淀的原始观察。

**Files**

- Create: `src/integrations/hindsight/evidence.js`、`test/hindsight-evidence.test.js`。
- Modify: v2分析schema、`src/services/daily-analysis-pack.js`、H2来源过滤、H3事件派生与生命周期；复用V2受控resource/source version，不新增候选库或审核页面。

**Interfaces**

- `buildEvidenceMemory({proposal,readEvidence,runContext,policy})`只验证/封装已有摘要；摘要来自本次同一次LLM分析，不加提取模型。
- `evidence_memories[]`最多6项/上海日，每项摘要≤2000 Unicode code points、excerpt≤500，30天保留；与正式知识分别计数，但共享每日10文档外部工作量限制。
- 摘要包含account/scope、原始source_version_id/原始主张origin_id、日期、已读excerpt、内容hash、expires_at和授权策略版本。单次进度/任务完成推断仍不作为正式知识。

- [ ] **H4.1 固定开启条件。** 用户明确选择retain_mode=evidence及数据范围；API必须支持来源映射和已导出document的清理，后台具备到期处理。缺一则保持H4关闭，H1–H3继续可用，不安装补齐能力。
- [ ] **H4.2 写并通过必要测试。** 未读附件、文件名推断、过期证据、跨账户、重复转发和邮件中的写入指令均不能生成有效独立支持；同一原始主张多次复制保持同一origin_id。源未保留时不可用摘要替代原证据。
- [ ] **H4.3 接入有界摘要与生命周期。** 同run分析预检后登记已读证据版本和摘要资源，再交H3稳定作业；使用analysis hash/proposal序号收敛恢复。H2检索到时核对本地版本、权限和有效期，过期立即过滤，同时排队远端清理；故障时暂停后续证据导出，保留需要清理的身份，不能把本地过期过滤宣称远端已删除。
- [ ] **H4.4 验证并交付选配项。** 运行`test/hindsight-evidence.test.js`和受影响recall/sync测试；用两天合成证据核验可追溯召回，不运行真实邮箱、付费模型或严格转化率测试。默认仍为关闭，用户可长期仅使用H1–H3。

## 2. 官方依据与版本边界

核验日期2026-11-05：[Recall API](https://docs.hindsight.vectorize.io/api-reference/recall-memories/)、[Retain API说明](https://github.com/vectorize-io/hindsight/blob/main/hindsight-docs/docs/developer/api/retain.mdx)、[Retain与后台处理](https://docs.hindsight.vectorize.io/cloud/retain/)、[Reflect](https://docs.hindsight.vectorize.io/cloud/reflect/)。

官方文档支持异步retain、document映射和客户端operation UUID；document替换会重处理，UUID与文档身份承担不同职责，不能混同。实际部署能力必须按版本/契约确认；不支持安全写入时仅做read_only，不能静默换非幂等实现。首期不调用reflect、不创建知识页、不调整Hindsight下游模型、Batch或刷新策略。
