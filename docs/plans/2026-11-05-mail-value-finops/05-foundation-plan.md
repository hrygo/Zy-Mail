# 基础契约修复 Implementation Plan

> **For agentic workers:** 使用已安装`executing-plans`按C1–C4顺序实施并更新复选框。C1–C4 源码实施完成，隔离验证见实施报告。

**Goal:** 先让知识查重、来源绑定和本地证据交接可靠，再向分析增加小而可信的背景。

**Architecture:** 复用Knowledge V2共享服务；新增可信run来源引用和有界本地上下文服务，三种入口只装配/适配。不会访问Coremail、解析远端附件或调用模型。

**Tech Stack:** 现有Node.js ESM、Ajv、SQLite、签名cursor、受控附件读取服务。

**Spec:** [优化方案§5](03-optimized-proposal.md#5-工具与上下文的确定性优化)；全局约束和执行方法见[总纲](04-implementation-roadmap.md)。

## Global Constraints

沿用总纲所有约束。C1–C3不改变知识准入规则；C4只提供背景，不能据此扩充本次邮件窗口。MCP发现阶段仍不创建数据库、签名密钥或访问网络。

## Review Focus

重点是过滤后的分页完整性（C1）、跨进程签名稳定（C1）、跨run来源伪装（C2）、附件不可用状态（C3）、背景截断不等于无重复（C4）。

## C1 搜索分页、完整性与共享装配

**Files**

- Modify: `src/knowledge/search.js`、`src/knowledge/cursor.js`、`src/knowledge/read.js`。
- Create: `src/knowledge/runtime.js`、`test/knowledge-search-completeness.test.js`、`test/knowledge-runtime.test.js`。
- Modify: `scripts/pipeline/knowledge.js`、`src/webui/server.js`、`src/mcp/runtime.js`、`schemas/knowledge-v2/search-result.schema.json`及相关契约说明。

**Interfaces**

- Consumes: 现有`createCursorService({db,secret,clock})`、`createSearchService({db,index,cursors})`。
- Produces: `createKnowledgeRuntime({db,resources,accountNamespace,clock})`返回共享`search/read/writer/cursors/signer`；signer提供`sign(domain,payload)`和`verify(domain,token)`，按用途分离签名域；保持既有search输入。
- `coverage`增加`query_truncated`；优先级为index_unavailable、budget_limited、query_truncated、complete；细项进入warnings。`search_complete`仅在词项覆盖完整且无后续可见页时true。

- [x] **C1.1 写最小失败测试并运行。** 构造7条可见/3条不可见/过期和tag不匹配条目，limit=2遍历；断言全部可见条目恰好一次、末页complete=true。另构造首个候选页全部不可见但后面有结果，不能返回无cursor的假终点；超过16 tokens必须完整性为false。
- [x] **C1.2 修正分页。** 对已授权且通过状态/tag/期限过滤、位于cursor之后的序列取limit+1；browse和关键词路径一致。返回前limit条，以多出的可见条目判断more；不得暴露隐藏条目数。
- [x] **C1.3 接入稳定签名器。** 新runtime惰性创建共享签名服务；签名key位于`paths.workspaceCache`下的专用私有文件，由系统随机生成、独占原子创建，POSIX权限0600，Windows沿用户私有目录ACL，不记录key。CLI重启后和同principal HTTP/MCP续页仍能验证；principal/query/scope/policy或store generation变化明确拒绝，不无签名回退。只读profile禁止签名key缺失时偷偷扩权，可返回可解释的分页不可用状态。
- [x] **C1.4 核对相关回归并交付。** 运行新增两文件及`test/mcp-runtime-read-boundary.test.js`、受影响知识读分页测试；测试必须断言CLI/HTTP/MCP均装配cursors且发现无副作用。同步schema/帮助/Skill的complete定义。回退仅停用新召回，不能将不完整查重伪报完整。

**FinOps/退出条件：** 多页确定性续取，无新增LLM轮次；同run不重复搜索同一失败条件。真正覆盖不完整仍跳过知识写入。

## C2 可信账户/run来源引用

**Files**

- Create: `src/services/daily-source-context.js`、`test/daily-source-context.test.js`。
- Modify: `src/services/daily-analysis-pack.js`、`src/knowledge/source-capture.js`、`src/knowledge/runtime.js`、`schemas/knowledge-v2/citation-input.schema.json`、`schemas/knowledge-v2/provenance.schema.json`。
- Modify: `scripts/pipeline/knowledge.js`、`src/mcp/runtime.js`、`src/webui/routes/knowledge.js`及其schema适配。

**Interfaces**

- Consumes: C1签名服务、可信本账户namespace、本run briefing和有序身份hash。
- Produces: `issueDailySourceContext({briefing,accountNamespace,signer})`返回本run evidence manifest；`resolveDailySourceRef({sourceRef,runContext,principal,signer})`返回底层严格locator。
- 公共`source_ref`增加与现有显式locator互斥的`{source_kind:'email',run_source_ref:string}`分支。opaque token绑定account/run/message/api_mid/内容hash/权限范围，不把账户配置交给Agent猜测。

- [x] **C2.1 写失败测试。** 同一api_mid在两个账户不能互用；其他run token、篡改hash、非本次邮件和无principal均拒绝。合法token应产生带本账户account_key的同一不可变来源版本。
- [x] **C2.2 实现发行和解析。** runContext由当前已提交pipeline记录及声明的分析输入确定，不能信任请求自报run授权。底层`resolveLocator`的账户校验保持严格；source-capture前统一正规化token，不在三个入口各自补字段。
- [x] **C2.3 核验来源闭环。** 真实原文excerpt只引用已读范围；附件必须绑定所属邮件。fixture中create/revise后读原operation一次，断言来源可读取；旧显式locator继续可用但仍校验namespace，不默认为其他账户。没有可定位原文时保留missing/unverifiable，不生成伪证据。
- [x] **C2.4 同步契约并交付。** 跑`test/daily-source-context.test.js`及相关MCP/HTTP schema一致性测试；更新query/knowledge-capture示例。回退保留已写来源版本，拒绝新token写入时不能换键重写未知操作。

**FinOps/退出条件：** 消除Agent读配置/猜账户/契约返工；不为补来源追读历史或远端数据。

## C3 紧凑输入、受控附件引用与准确计数

**Files**

- Modify: `src/services/local-briefing.js`、`src/briefing.js`、`src/services/daily-analysis-pack.js`、`scripts/pipeline/run-all.js`。
- Reuse: `src/services/agent-attachment-read.js`的`readAttachmentText(db,input,{root})`。
- Modify: `src/cli/command-catalog.js`、`src/cli/command-schemas.js`及CLI执行适配，以公开只读附件分页能力；不切换宿主profile。
- Create: `scripts/pipeline/attachment-read.js`，仅作为CLI执行适配调用共享读取服务。
- Test: `test/local-briefing.test.js`、`test/daily-analysis-pack.test.js`、`test/agent-attachment-reachability.test.js`；新增`test/daily-attachment-evidence.test.js`。
- Create: `src/services/daily-analysis-shards.js`、`test/daily-analysis-shards.test.js`，只负责确定性超限识别与证据分段，不执行模型请求。

**Interfaces**

- Consumes: 现有附件id/email_id、解析可用性、C2 EvidenceRef。
- Produces: `emails[].attachments[]`含`attachment_id,source_ref,availability,media_type,size,content_hash`；无本地hash则null并注明未知，不为生成hash触发解析。
- CLI新增`zy-mail attachment read --input <request.json> --agent-json`，输入`attachment_id,offset,max_chars,run_id`；通过共享服务读取已解析本地文本，必须校验run内归属。
- pack附`evidence_refs/read_ranges`及原文续读引用；初始已读范围只含input实际提供内容。公开本地补读响应增加签名`read_receipt`，绑定run/principal/resource hash/offset/end，不把“可读取”当成“已读”。`readAttachmentText`原有offset以Unicode code point解释，默认8000/max20000字符保持。
- `planDailyAnalysisShards({pack,maxChars=48000,maxShards=8,overlapChars=256})`按Unicode code point给出shard_id、原邮件全局顺序、内容hash/位置和归属；单线程超限才分段。字符默认是可下调的工程限制，不是模型token容量证明；超过8片则state=too_large，不丢剩余邮件。

- [x] **C3.1 写失败测试。** 3封邮件、2份附件，其中1份已解析/1份未解析；断言逐邮件引用、总附件数=2、已解析数=1。P2附件不能漏；无内容、不在缓存、未解析、截断必须可区分。
- [x] **C3.2 修briefing投影和计数。** 从本地快照保留受控引用，不只传文件名；run-all统计基于实际附件记录，不再对已丢弃字段求length。完整briefing和紧凑pack同run、同顺序、同counts。
- [x] **C3.3 补CLI等价读取。** 薄适配复用共享读取；越界路径、symlink逃逸、外run附件拒绝；offset严格前进。测试请求不能触发fetch/extract/parser或写邮箱状态。
- [x] **C3.4 固定主输入约定。** analysis_input+scaffold为正常分析材料；完整briefing只核必要身份差异，按需展开被截断正文。仅对可验证重复引用压缩，保留hash/位置映射，期限和否定句不能因去重丢失。跑上述四个测试文件及命令schema一致性测试后交付。
- [x] **C3.5 验证超大输入的安全边界。** 用合成单封长正文、多线程和超过8片的输入，断言全局身份/覆盖、256字符重叠和原文位置可还原。宿主具备独立分片上下文时每片一次主分析、最多一次16000字符结果预算的reduce；reduce占全run额外语义pass，不另行修复。不具备该能力、结果超限或覆盖不全时保留原run未完成且不部署，不自动创建子代理或新LLM transport。测试只用假分析结果，不调用模型。

**FinOps/退出条件：** 不再重复读两份相同正文；附件按需分页，已就绪证据可读但不强制全文灌入prompt。

## C4 一次有界本地任务/知识背景

**Files**

- Create: `src/services/daily-analysis-context.js`、`contracts/daily-analysis-context-v1.schema.json`、`test/daily-analysis-context.test.js`。
- Modify: `src/services/daily-analysis-pack.js`、`src/services/action-item-service.js`、`scripts/pipeline/run-all.js`、`src/paths.js`、`src/contracts/validate.js`和公开回执路径映射。
- Modify: `scripts/pipeline/pipeline-control.js`、`src/cli/command-catalog.js`、`src/cli/command-schemas.js`、`src/mcp/tools.js`及schema适配，公开context-read而不直连数据库。
- Test: `test/daily-pending.test.js`、`test/daily-run-isolation.test.js`、`test/pipeline-telemetry.test.js`。

**Interfaces**

- Produces: `prepareDailyAnalysisContext({briefing,principal,local,budget,memoryProvider=null}) -> Promise<DailyAnalysisContext>`。
- `local`注入受权任务候选查询、知识search/read；`memoryProvider`接口在H1定义。默认任务12、知识合计6、背景16384 UTF-8 bytes；本地优先。
- context包含RunIdentity、来源明确的ContextItem、各路coverage和next_refs；本次`data.paths/path_refs`增加`analysis_context`，不猜产物路径。

- [x] **C4.1 写失败测试。** 为空窗口时任务/知识/可选provider均零调用；精确来源/线程/Situation优先，相关任务带id/version。截断有原因和续取引用，不可见条目不暴露；其他run背景拒绝。
- [x] **C4.2 实现确定性候选准备。** 精确关联优先，再用当前邮件的有界关键词；不用模型生成查询或逐封搜索。单独的任务候选查询受principal过滤，不能把整库全部pending塞进上下文。保留已完成的精确关联任务，避免重复创建，但不据此修改状态。
- [x] **C4.3 接入一次准备与只读续取。** 同run优先复用已声明、身份/hash匹配的context；新增`zy-mail pipeline context-read --input <request.json> --agent-json`，输入run_id、section、cursor，section仅tasks/local_knowledge；通过pipeline-control共享适配，MCP映射同语义只读工具。绑定principal和C1 cursor；只返回已声明候选的后续页，不扩展历史检索。run-all在已提交非空快照后串行等待准备；本地知识失败显式unavailable，不把它当空库。Hindsight尚未配置时返回disabled，不发网络请求。
- [x] **C4.4 轻量观测和回归。** 声明context字节、条数、裁剪和可用性metadata；原阶段事件能容纳则复用，其余入context诊断，不新建计费数据库。跑上述测试与新增schema验证；确认背景不改变邮件数、cursor、P2或知识查重完整性。

**FinOps/退出条件：** 只多一次确定性本地准备；缺usage不阻断。C4和B1–B5协调启用，新run此前仍沿原交接；回退关闭背景注入，保留正式知识与原run文件。
