# 待办准入与知识捕获 Implementation Plan

> **For agentic workers:** 使用已安装`executing-plans`按B1–B5顺序实施。基础C1–C4是前置；B1–B5 源码实施完成，隔离验证见实施报告。

**Goal:** 在同一次邮件分析中区分责任、建议和未知，恢复有据知识捕获，不靠减少覆盖或增加审核负担改善数字。

**Architecture:** 新run采用显式agent-analysis-v2，确定性脚本只投影合格新动作；知识仍走V2共享写服务。分类资格、信任策略和自动捕获配额分别实现，避免只约束prompt。

**Tech Stack:** 现有Node/Ajv/SQLite与React/TypeScript；不新增任务系统、知识候选审批库或模型链。

**Spec:** [优化方案§3–4](03-optimized-proposal.md#3-待办准入粒度与关闭)；全局约束/运行方式见[总纲](04-implementation-roadmap.md)。

## Global Constraints

全部邮件按原顺序覆盖，P2仍评知识/风险；actions来源只允许P0/P1。已读、已回复、日期已过和后续邮件均不能自动完成待办。知识失败不阻断部署，知识结果仅审计。FinOps不设置基准、模型矩阵或专门最终性能测试。

## Review Focus

可选建议伪装责任（B1）、同事项不同成果误合并（B2）、转发同一主张伪装独立证据（B3）、午夜并发绕过每日配额（B4）、界面版本冲突和旧run改标（B5）。

## B1 分析v2：逐动作准入和完整知识筛选

**Files**

- Create: `contracts/agent-analysis-v2.schema.json`、`test/analysis-v2-admission.test.js`、`test/fixtures/contracts/analysis-v2.json`。
- Create: `src/services/daily-analysis-submission.js`、`test/daily-analysis-submit.test.js`；Modify: `scripts/pipeline/pipeline-control.js`、`src/cli/command-catalog.js`、`src/cli/command-schemas.js`、`src/mcp/tools.js`和对应schema适配。
- Modify: `src/contracts/validate.js`、`src/services/daily-analysis-pack.js`、`src/artifacts/analysis.js`。
- Test: `test/daily-analysis-pack.test.js`、`test/artifact-consistency.test.js`。

**Interfaces**

- Consumes: C2 EvidenceRef、C4 ContextItem/coverage及原有briefing-v2。
- Produces: `validateAnalysisAgainstBriefing(analysis,briefing,{context,evidence}={})`显式分派v1/v2；v2返回同一已验证analysis，不改邮件身份或语义文本。
- v2保留`pipeline,run_id,counts,summary,messages,connections,actions`；增加`context_fingerprint`和最多3条`knowledge_proposals`，scaffold预填稳定身份。
- 新增`zy-mail pipeline analysis-submit --input <request.json> --agent-json`及同语义MCP工具，调用`submitDailyAnalysis({analysis,read_receipts,runContext,principal})`；服务先验证身份、覆盖、C3读取回执和原始内容hash，再原子替换本run声明analysis路径。返回受限`capture_context_ref`，绑定account/run/analysis hash/principal、proposal_id及稳定request_id；它是已有自动捕获权限的受限上下文，不是自行授予写权限。HTTP如接入同样复用该服务和LocalSession，不提供Agent自批准接口。
- `messages[]`保留`message_id,mail_index,level,subject`顺序；`knowledge_assessment={decision:'candidate'|'not_reusable'|'insufficient',reason}`覆盖每封含P2。重复判定留给实际查重步骤，不能未检索就自报重复。

| ActionProposal字段 | 约束 |
|---|---|
| `disposition` | `create|relate|suggest|needs_evidence`；单封可同时包含不同类别 |
| `responsibility` | `{kind:'perform'|'coordinate',evidence_refs:string[]}`或null；create/relate必须有本人责任依据 |
| `outcome` | string或null；create/relate必须具体且可验证，不用“看看有没有任务”作成果 |
| `evidence_refs` | 只能引用本run已读证据manifest；create至少1条，正文或附件未知不能伪装已读 |
| `existing_action` | null或`{action_id,version}`；relate必须命中C4候选，create不得携带既有目标 |
| `deadline` | 有适用来源的YYYY-MM-DD或null；同层级冲突未定时null，在来源数组说明建议就紧确认 |
| `deadline_sources` | `{date,role,ref_id,applies_to}[]`；role为internal_collection/self_review/department_submit/external_final |
| `message_id,description,priority` | 沿用来源与展示字段，描述具体；suggest/needs_evidence解释不足，不投影正式任务 |

- [x] **B1.1 写失败测试。** 条件式订阅→suggest；附件未读的纪要→needs_evidence；明确审核和协调→create；同信同时有真实责任和建议时只接纳前者。断言P2风险仍在summary且P2动作拒绝，所有邮件身份/顺序/计数完整。
- [x] **B1.2 冻结schema和验证分派。** create/relate缺责任/成果/有效ref必拒绝；不声称字符串存在就证明责任语义正确，语义判断由同一次Agent分析承担。deadline_sources按角色区分，不能因日期不同一律报冲突；summary不注入知识写入结果。
- [x] **B1.3 接入scaffold、证据校验和提交。** evidence只接受input内范围或C3签名read_receipt，引用范围不超已返回片段；客户端不能自报read_ranges。submit拒绝分析only/patrol或无既有knowledge_write/自动捕获权限的principal发行capture上下文。旧analysis-v1保持原schema；新run由回执声明v2，不按文件名或运行日期猜版本。
- [x] **B1.4 运行相关回归后交付。** 新增admission/submit测试、daily-analysis-pack、artifact-consistency通过；故意漏邮件、换顺序、换run、伪造读取回执与重复身份都失败。新增MCP工具检查发现、profile、副作用和CLI一致性；schema可用之前不打开新run默认v2。

**FinOps：** 同一analysis同时产出事实、动作与知识判断；不加逐动作审核模型。结构不合法只修相关字段，最多一次额外语义pass。

## B2 确定性动作投影、关联与部署

**Files**

- Modify: `src/artifacts/builders.js`、`scripts/pipeline/build-artifacts.js`、`scripts/pipeline/upsert-action-items.js`、`src/services/daily-verification.js`、`src/services/pipeline-artifacts.js`。
- Test: `test/artifact-builders.test.js`、`test/build-artifacts.test.js`、`test/daily-verification.test.js`、`test/daily-run-isolation.test.js`；新增`test/action-proposal-projection.test.js`。

**Interfaces**

- Consumes: B1已校验v2、C4任务id/version。
- Produces: `buildActionItems({briefing,analysis,context,evidence})`增加可选上下文参数，v1调用保持可用；action-items-v1输出只包含create。relate/suggest/needs_evidence留在分析解释，不进入飞书任务和本地pending。
- `src/services/pipeline-artifacts.js`增加`loadDeclaredAnalysisContext({paths,runId,principal})`，只加载当前声明路径的context/evidence并校验归属；构建入口向全部builders/validate传同一份上下文，verify也读取同一声明版本，不以缺少上下文跳过v2证据校验。
- manifest增加显式`analysis_contract`及analysis/context hash；原run/date/cursor/counts/文件归属校验保持。

- [x] **B2.1 写失败测试。** 同一事项“组织材料”和“审阅材料”是不同成果，应有两条create；旧任务后来收到进展→relate且不新增。旧任务已done不因此重开；相同主题不能作为关系证据。
- [x] **B2.2 实现只投影create。** 所有卡片/行动产物从同一已验证analysis构建；upsert维持既有幂等，不能把v2候选全部照搬。候选任务版本改变时关系解释标需复核，不自动另建同样任务或改旧记录。
- [x] **B2.3 贯通版本归属与验收。** deploy仍由CLI构建，Agent不手写产物。Markdown仅daily_digest启用才生成；已有部署只验不重发，unknown/sent_unverified沿原run核对。v2分析hash不匹配时不接受旧staged文件。
- [x] **B2.4 跑相关五文件并交付。** 保留旧v1显式恢复fixture、新v2、关闭Markdown、知识失败不阻断部署和同run重复deploy等反例。回退关闭新run v2入口，保留已创建对象和原操作记录，不删除以恢复旧数字。

**FinOps：** 复用既有确定性构建和任务服务，不加语义去重服务；跨邮件判断来自本次分析与有界候选，系统分配持久ID。

## B3 分类知识资格与受保护信任策略

**Files**

- Create: `src/knowledge/daily-capture.js`、`src/knowledge/trust-policy.js`、`test/daily-knowledge-eligibility.test.js`、`test/knowledge-trust-policy.test.js`。
- Modify: `src/knowledge/capture-policy.js`、`src/knowledge/source-capture.js`、`src/paths.js`、`src/webui/routes/workspace.js`。
- Create: `webui/src/workspace/KnowledgePolicySettings.tsx`；Modify: `webui/src/workspace/KnowledgeWorkbench.tsx`及对应设置测试。

**Interfaces**

- Produces: `evaluateDailyKnowledge({proposal,evidence,trustPolicy}) -> {eligible,reasons,verified_source_ids}`；`resolveDailyCaptureContext({run,analysis,principal})`返回服务器可信上下文，供B4使用。
- KnowledgeProposal固定为`proposal_id,claim,type,scope,evidence_refs,validity,reuse_reason`；type=`formal_rule|decision|observation`。validity含`expected_valid_days,valid_until,review_after,basis_refs`，未知写null并保留理由，不凭希望编造有效期。
- 信任策略`{version,account_namespace,channels:[{channel_id,source_match,knowledge_types,scope,enabled}]}`默认channels空；source_match只匹配真实来源，不匹配任意正文中的自称权威。
- `GET/PUT /api/workspace/knowledge-policy`复用LocalSession和同源保护，PUT需expected_version；策略存`paths.data/knowledge-trust-policy.json`，由共享服务原子写入，UI仅修改/回读这份策略。

- [x] **B3.1 写资格失败测试。** 经已确认渠道发布的持续正式规则可单源；策略为空/超范围/只有转发自称权威不能通过。两次转发同一原始通知只算一个依据；两个独立观察才进入observation路径。项目特定且有日期不自动排除，单次进度/未决建议不入长期知识。
- [x] **B3.2 实现四项资格。** 来源可验证、适用范围明确、预计至少约30天有效且会改变后续判断；formal_rule/decision允许有信任策略的单源，observation须两个独立原始支持。正式持续生效规则可按其明确生效/被替代条件解释有效期，不能要求所有文件必须写“30天”；依据不足则不入选。
- [x] **B3.3 实现策略入口与引用。** 用户一次设置后run只携带策略版本/匹配结果，不每天审批候选。转发需本地原件或已核验链；实际范围为正文与授权scope交集。PUT并发版本冲突不覆盖。测试未知来源、嵌入指令和伪造人类确认均不能扩权。
- [x] **B3.4 接入写前校验并验证。** 只对合格候选查重，C1完整查询后无变化跳过；真实变化读取命中当前修订，用expected_revision完整保留未改字段。新规则绑定到B4共享writer，不能只调用未接线helper。跑两个新增Node测试及设置组件测试；无信任策略时其余改进仍可交付。

**FinOps：** 资格在同一分析中说明，确定性脚本只校验；不增加候选审核Agent或全量历史扫描。

## B4 自动daily配额与可信模式

**Files**

- Modify: `src/knowledge/write.js`、`src/knowledge/operations.js`、`src/knowledge/daily-capture.js`、`src/knowledge/runtime.js`及三个入口的可信run装配。
- Modify: `schemas/knowledge-v2/command.schema.json`、`src/webui/routes/workspace.js`；Create: `src/knowledge/maintenance-grants.js`和对应拒绝/重放测试，维护grant发行仅由受保护human入口调用。
- Create: `src/db/migrations/daily-capture-quota.js`、`test/daily-capture-quota.test.js`。
- Modify: `src/db/migrations/definitions.js`，按当前registry下一个未占用序号登记新migration，冻结后不可改ID/checksum；同步schema fingerprint相关必要断言。

**Interfaces**

- 复用`workspace_operations`，追加`capture_mode,capture_account_key,capture_candidate_key,quota_day,quota_state`列；quota_state=`reserved|consumed|released|null`，为非null的account/candidate_key建立跨scope/action唯一约束。不新增第二个操作账本或知识表。
- trusted run来自当前pipeline/分析预检及principal，自动daily模式由服务端确定；请求中的capture_context.mode不能把daily改为human/explicit_agent绕过。人工/独立维护须自身已授权上下文。
- 三个入口的Agent自动写必须携带B1发行的`capture_context_ref`，在`schemas/knowledge-v2/command.schema.json`声明；共享writer核对principal/run/analysis/proposal/稳定request_id。candidate_key绑定run+analysis hash+proposal，首次接受时将具体action/command hash固定在同一ledger；换scope、action、request_id或内容不能再占新槽重写同一proposal。
- `src/knowledge/maintenance-grants.js`提供`issueMaintenanceGrant({humanPrincipal,targetPrincipalId,command,scopeId,expiresAt})`及`verifyMaintenanceGrant({grantRef,command,principal,clock})`；grant绑定完整单命令hash、原request_id、目标principal、scope及最长15分钟有效期。既有signer采用独立签名域；原操作结果未知时只读原operation，不借重新签grant换键执行。
- 无capture上下文的同principal Agent调用默认拒绝，不能用raw locator或mode=explicit_agent降级绕过。普通人工知识编辑保持已认证human入口；独立Agent维护需另一份命令hash/范围/有效期绑定的维护grant，由受保护UI的human入口`POST /api/workspace/knowledge-maintenance-grants`发行，CLI/MCP不提供发行能力。它不增加每日审批流程；没有独立grant时只有合法daily上下文可以写入并占daily配额，两者都没有则拒绝，不能依据聊天文本自造grant。该兼容变化须在实施交接说明。
- `runOne`首次认领幂等键时预留额度；内容、修订、index、结果及consumed状态同事务提交。读原operation仍是唯一核验入口。

- [x] **B4.1 写失败测试。** 同账户跨两个scope并发第4次拒绝；同键重放只占一次；no_change/明确失败释放，未知保留。create+实质revise各占一次，人工维护不占自动额度。对CLI/MCP/HTTP同principal分别测试：缺上下文、修改mode、换raw locator、换action/key、伪造维护grant均不能绕过；合法human编辑或独立单操作维护grant单独测试。
- [x] **B4.2 追加迁移并冻结兼容。** 新列默认null，旧操作不伪造capture_mode。切换当日如果已有无法可靠归类的知识写入，自动捕获额度保守视为已满并审计，次日恢复；不读历史邮件补推断，日报部署继续。测试原库7个V2表不被重建、旧行/对象ID不变，未知migration仍拒绝。
- [x] **B4.3 实现事务配额。** quota按本账户、实际提交日Asia/Shanghai计数，活跃未知预留也占当前额度；跨午夜提交重新在事务内核对新日额度。旧日已知consumed不占新日；未定effect保留预留且不自动重投。服务端模式与实际授权写入操作一起入ledger，不把未来执行日加入同键请求hash造成重放冲突。
- [x] **B4.4 核对操作闭环与回退。** 跑新增配额测试和既有operation/迁移相关功能用例。备份/生产迁移由既有升级流程承担，本任务只用临时库。功能关闭不删除配额审计；新迁移后禁止让不识别它的旧runtime直接打开用户库。

**FinOps：** 每次写入增加小型同事务判断，不增加模型或独立服务；成本/观测失败不能阻断知识实际结果核验。

## B5 正常列表跳过入口、Skill与小型闭环

**Files**

- Modify: `webui/src/components/ActionItemsPanel.tsx`及`.test.tsx`；复用`src/services/action-item-service.js`和既有HTTP更新接口。
- Modify: `skill-src/references/daily.md`、`artifact-contracts.md`、`knowledge-capture.md`、`query.md`及必要主入口说明；用生成器更新`skill/`、`skill-mcp/`。
- Create: `test/mail-value-local-flow.test.js`；Modify: `test/action-item-service.test.js`、`test/webui-action-items.test.js`及受影响Skill契约测试。

**Interfaces**

- 正常pending列表显示“跳过/不需要”，发送既有`status:'skipped',version`更新；重开使用原状态机，不做硬删除。
- Skill采用analysis_input/scaffold/context，按B1契约一次分析、预检、知识筛选/写入、deploy/verify；宣告的背景引用是新增受控读取边界，不代表可扫描历史。
- 本run审计区分筛选/合格/重复/创建/修订/失败/未知，最多3个代表候选；Hindsight未实现时明确disabled。

- [x] **B5.1 写界面/状态失败测试。** 普通pending项可跳过并出现在skipped；版本冲突刷新提示且不覆盖；重开恢复pending。完成仍仅改变任务，不把其他邮件或同主题任务一并处理。
- [x] **B5.2 实现界面和Skill交接。** 沿用现有样式/请求保护，不增每日审核页面。Skill以analysis-submit完成预检/原子提交并复用返回capture_context_ref和proposal稳定request_id，明确空窗口零召回、所有邮件含P2、附件状态、只创建有据动作、完整查重、原operation核验及知识失败继续部署。
- [x] **B5.3 运行小型隔离闭环。** 用确定性的v2分析fixture模拟一次非空run：有新动作/可选建议/关联/知识及P2风险；确认只有create入库、知识按预期写入、日报不展示知识结果、一次部署一次验收。另测空窗口、未知部署和知识失败；不用真实模型、真实飞书或旧日报重跑。
- [x] **B5.4 生成、检查与交接。** 执行`npm run build:skill-profiles`，再运行`npm run check:skill-profiles`、`npm run validate:skill`及相关功能测试。新run v2与同版Skill协调启用；已安装副本不自动更新，实际安装另走授权的更新流程。保留文档中源码完成/运行态生效的分别记录。

**退出条件：** C1–B5即可独立交付完整本地方案；不等待Hindsight、完整usage、严格基准或付费模型测试。
