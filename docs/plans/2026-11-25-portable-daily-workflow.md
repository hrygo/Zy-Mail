# Zy-Mail 跨宿主邮件日报实施方案

2026-11-25，待实施。本方案定义日报业务契约、恢复边界和宿主验收。2026-11-25 的旧 run 保留现有阻塞记录。

## 1. 目标与依据

Codex、Claude Code、OpenCode 和 WorkBuddy 使用同一份发行 Skill、同一条任务指令和同一个本地 CLI 入口。Agent 阅读证据、归纳事实和判断行动。CLI 管理日期、数据窗口、证据、校验、幂等、授权、投递和验收。宿主安装设定只包括 Skill 的发现方式、本地执行权限和调度时间。

四个宿主使用同一句话。

> 使用 Zy-Mail Skill 完成今天的邮件日报，并按本机已授权的设置交付。

| 本次观察 | 对应改动 |
| --- | --- |
| 11 月 25 日的旧 run 已固定 14 封入站邮件。首次证据查询成功，后续请求中的签名会话句柄发生改动，提交在业务写入前返回 `SOURCE_NOT_AVAILABLE`。 | CLI 持有签名会话和读取回执，Agent 只传 run、邮件序号和可读证据引用。区分签名、快照和会话状态错误。 |
| 当前分页将回执的 `next_cursor` 交给请求的 `cursor`。精简页暴露的 `text_chars` 可以大于实际展示前缀，按它续读会漏段。签名会话按来源保存回执，同来源新范围会覆盖旧范围。 | 下一页、下一段由 CLI 提供可直接使用的值。用同一单位报告实际展示区间。保存一个来源的多个已读区间。 |
| 旧 Codex 流程通过 Stop hook、线程环境变量和仓库标记接力。旧自动化规格与已运行的 v2 提交口径出现偏差。 | 在 CLI 执行所有宿主共用的状态转换。发行 Skill 契约与 CLI 同版验收。Codex 保留可选只读收尾。 |
| 旧守卫会对 `DAILY_OUTPUT_STAGED` 继续申领 `start`，而部署需要正确的 `ready` 状态。现有投递协调器在一些缺少回执或抛错的分支会产生 `sent_unverified`。 | 明确区分已暂存、已接受、待对账和已核验。旧路径的产物只有在同 run 验证及副作用状态清晰时才可接管。 |

现状依据见[旧守卫](../../.codex/hooks/zy-mail-daily-guard.mjs)、[证据会话](../../src/services/daily-evidence-session.js)、[分析提交](../../src/services/daily-analysis-submission.js)、[现行日报编排](../../scripts/pipeline/run-all.js)、[投递协调器](../../src/services/delivery-coordinator.js)及[前一轮整改方案](2026-11-23-daily-remediation-final.md)。

## 2. CLI 契约

新增命令 `zy-mail daily-workflow --input - --agent-json`。stdin 使用严格 JSON，按 `action` 校验字段和取值。stdout 始终返回一份现有 `command-result-v1`，业务载荷放在 `data`，stderr 只保留脱敏诊断。失败时也解析 JSON，退出码表示该次调用的结果。参数校验在访问运行态之前完成。命令目录沿用产品的副作用声明，新增入口的帮助标明各 action 的读写边界。

| `action` | 请求字段 | 结果与副作用 |
| --- | --- | --- |
| `begin` | 可选 `run_id`、`max_bytes` | 默认申领或找回上海日期的日报窗口。也可指定已有 run 恢复已提交窗口。非空且待分析时返回第一页和固定计数。当天入口同时提示原日期尚待完成的本地报告。 |
| `read` | `run_id` 和 `section`。`handoff`、`tasks`、`attachments` 用 `page_start`，`body`、`attachment`、`report` 用 `offset`，`knowledge` 用候选 ID | 返回当前 run 的分页数据。正文或附件证据登记包含实际返回的范围。任务候选来自同一封存上下文。附件使用本地材料。 |
| `submit` | `run_id`、`analysis`，可选 `max_bytes` | 校验并封存分析与已读证据，生成完整本地报告并返回验收和有界预览。 |
| `finish` | `run_id`，可选 `mode` 为 `report_only` 或 `configured_delivery`。知识候选存在时可带当前候选的决定 | `report_only` 是 CLI 默认值，生成并验收本地报告。`configured_delivery` 先校验当前授权，再按已授权组件交付，最终返回报告、分组件回执和验收结果。 |
| `reconcile` | `run_id` | 回读已尝试的交付。已接受项确认后，当日尚未尝试的组件由单独 `finish` 执行。 |
| `status` | 可选 `run_id` | 只读状态、结果和 `next_action`。省略时查询今天和待补的既有本地报告。 |

四宿主的正常本地路径为 `begin →（按需 read）→ submit`。Agent 在 `submit` 的 `args` 中按 Schema 补入 `analysis`。需要已授权交付时继续执行后续动作。`report_next_action` 负责报告详情翻页，独立于业务动作。CLI 回执的 `verification.scope` 区分本地报告与配置交付。交付组件分别报告状态和原因码。

- **分页**。`page_start` 是固定列表内从 0 起算的位置，`next_start=null` 表示列表结束。有界页面使用整份 stdout 的 UTF-8 字节预算，默认 16 KiB，含信封和换行。报告的 `report_next_offset` 是不透明的续页位置，直接沿用。报告详情有类型化记录，过长记录以有序 JSON 片段返还。宿主截断时可用更小预算从同一位置重取。
- **正文**。`preview_start`、`preview_end`、`total_chars` 及读段的 `start_offset`、`end_offset`、`next_offset` 一律使用 Unicode 码点。区间采用 `[start,end)`。省略首次 `offset` 时从实际 `preview_end` 续读。明确区分不存在与当前环境无法本地提取。摘要使用分段后真实可见的证据。
- **诊断与修正**。失败详情含 `reason_code`、`failure_stage`、`business_write_started`、`next_action`。候选原因码包括 `EVIDENCE_REF_UNKNOWN`、`SNAPSHOT_MISMATCH`、`DELIVERY_OUTCOME_UNKNOWN`，原公开错误码保持兼容。只有回执同时满足 `INVALID_ARGUMENT`、`failure_stage=validate`、`business_write_started=false` 及 `retryable_repair=true`，才按 `validation_issues` 修正一次。修正预算持久化到原 run，重放同一失败请求返回原回执。重复已封存的同一规范化载荷返回原回执，另一份载荷返回冲突。副作用状态未知时只允许查询或对账。

示例请求。邮件序号和文本仅用于展示数据形状。

```json
{"action":"read","run_id":"daily-wf-2026-11-25-00000000-0000-4000-8000-000000000001","section":"body","mail_index":3}
```

示例分页回执中的 `data` 片段。`args` 可原样用于下一条请求。

```json
{"run_id":"daily-wf-2026-11-25-00000000-0000-4000-8000-000000000001","report_date":"2026-11-25","state":"needs_analysis","next_action":{"action":"read","args":{"run_id":"daily-wf-2026-11-25-00000000-0000-4000-8000-000000000001","section":"handoff","page_start":12}}}
```

示例语义提交。完整请求中的 `messages` 由 CLI 校验数量和快照顺序。

```json
{"action":"submit","run_id":"daily-wf-2026-11-25-00000000-0000-4000-8000-000000000001","analysis":{"summary":"示例摘要","messages":[{"mail_index":3,"facts":["变更窗口需确认"],"interpretation":"当前邮件请求相关团队确认窗口","action_state":"optional","knowledge_assessment":{"decision":"not_reusable","reason":"一次性协调"}}],"actions":[{"mail_index":3,"disposition":"suggest","description":"确认变更窗口负责人","deadline":null,"evidence_refs":["mail:3"]}],"connections":[],"knowledge_proposals":[]}}
```

## 3. 证据与提交

1. **固定快照。** 用现有 `pipeline_cursor` 事务固定入站窗口 `(start_index,end_index]`、`run_id`、日期、身份和指纹。机械步骤按固定快照生成 briefing。现有「先落盘、后提交游标」规定继续生效。第一页和后续读请求以同一快照为准。
2. **保存已提供的区间。** CLI 在内部打开、验证和恢复签名证据会话。用来源、区间及内容摘要识别回执，相同区间和内容去重，多区间可同时保留。正文前缀只登记实际投影范围。签名读取回执、会话句柄、授权凭据和快照指纹留在运行时。`mail:<index>` 与 `attachment:<id>` 由 CLI 绑定到当前 run 中已提供的内容。引用未知、越界或跨 run 时校验失败。CLI 能证明返回过哪些材料，事实归纳仍由 Agent 负责。
3. **补齐结构化字段。** `submit` 接受摘要、按快照顺序的邮件语义字段、关联、行动和知识候选。CLI 补足稳定 `message_id`、上下文指纹、分级、窗口和证据回执，复用现有 v2 组装器和领域校验。所有邮件须恰好覆盖一次。快照使用分片计划时由 CLI 返回分片序号，`submit` 按分片核对顺序和汇总覆盖，复用现有分片合并器。已用材料无法在宿主的限额内覆盖时返回明确阻塞。普通任务归属不清或只有历史分工时输出 `suggest`，明确责任证据齐备且授权有效才可进入 `create`。没有明确截止时间时填 `null`。
4. **封存后才进入下一阶段。** 先完成不写业务数据的校验，再记录待写规范化载荷的摘要。沿用原子文件写入，只有分析、证据和预期摘要完全一致才进入 `analysis_ready`。中断后先核对已存文件。未形成可验证的完整配对时阻塞，已有完整配对时返回同一回执。现有 v1/v2 快照和旧提交入口在迁移期继续按各自契约读取。

本地附件沿用原有格式和读取预算。无法解析时回执给出实际原因，报告只归纳已获得的证据。知识捕获为可选分支，最多三个候选。CLI 完成本地去重与权限预检，Agent 决定 `create`、`revise` 或 `skip`，CLI 校验候选版本和决策依据。去重未完成或写入状态未知时让该候选退出自动写入，主报告仍返回已核验部分。

## 4. 窗口恢复与副作用

按运行时、账户和上海日期持久化一个日槽。先在同一把日报申领锁内检查当天已存在的 run，再预留 `run_id`，随后才进入机械步骤。发现历史状态与当日归属冲突时阻塞。初期使用现有受保护的 run-session 目录和原子文件设施保存日期指针。日期指针只负责映射到 run。`pipeline_runs` 提供窗口和游标状态，分析封存文件提供内容状态，`workspace_operations` 提供投递事实。锁只覆盖 CLI 的本地申领、状态写入和文件临界区，不跨 Agent 分析。旧 `daily`、日报机械、旧提交和部署入口同步检查同一所有权。新工作流已申领的 run 必须经明确 run 身份继续。

```mermaid
flowchart LR
  S[申领或找回当天 run] --> E[empty]
  S --> A[needs_analysis]
  S --> R[analysis_ready]
  A -->|封存并生成本地报告| R
  R -->|本地报告| R
  R -->|授权检查通过| F[finishing]
  F -->|保存回执并验收| D[finished]
  F -->|外部结果未知| Q[reconcile]
  Q -->|只读对账确认| D
  Q -->|同日确认回读后允许单独续交付| F
  S -->|无法证明当前 run| B[blocked]
  A -->|校验修正耗尽| B
  R -->|授权撤回或目标变化| B
```

`report_only` 返回 `verification.scope=report`，带本地报告，run 保持 `analysis_ready`。同日后来有明确投递授权且无副作用尝试时，原 run 仍可继续。`configured_delivery` 验收沿用 `verifyDailyRun` 的部署检查并补组件投递核验，只有所有已授权且要求交付的组件达到可证明的终态时才给出全量 `finished`。

| 断点 | 下一次同日调用的行为 |
| --- | --- |
| 已写日期指针，窗口记录未插入 | 证明该 run 未创建窗口后，用预留的 `run_id` 完成第一次机械启动。 |
| 已固定窗口，briefing 尚未提交 | 校验已有窗口和部分产物，按原边界恢复。证据不足则 `blocked`。 |
| 已提交游标，briefing 或 stdout 回执中断 | 按同 run 及具体日期恢复已提交快照。任何新邮件留在后续日报窗口。 |
| 已暂存分析和证据 | 校验 run、快照和分析摘要再返回 `analysis_ready`。旧 `DAILY_OUTPUT_STAGED` 额外核查副作用尚未尝试的可信记录，状态不明进入 `reconcile`。 |
| 已申领某个外部动作，返回前进程退出或超时 | 读取该组件投递台账和供应商只读回执。没有结果时保持 `reconcile`。具有明确接受证据但未完成读回时使用 `sent_unverified`。 |
| 跨上海日界线 | 新日依已有游标申领自己的窗口。已提交旧窗口用原 `run_id` 完成本地报告，已尝试投递仍可对账。尚未提交游标的旧窗口留给新日重新取入。 |

调度启用和登记只证明宿主接力。每种副作用读取产品受保护设置下的独立授权，校验目标和配置版本。若现有设置缺少明确的日报自动投递授权，增加受信设置中的显式选择，默认关闭。`finish` 在首次外部申领前固定 run、分析摘要、允许的组件和投递目标标识，分别为每个动作保存稳定幂等键。授权撤回或目标变化停止对应组件。`report_only` 只更新日报自己的本地产物和会话。

投递复用 `workspace_operations` 及现有组件能力，逐项处理 Obsidian 归档、本地待办、允许的新建飞书任务和飞书日报。复用协调器的申领和结果台账，先修正 pending、异常和 `sent_unverified` 之间的映射。按供应商能力使用同一幂等键和只读对账入口。每个外部动作在状态未知后保持等待对账，同一动作的人工后续处置须以已有回执为依据。关闭 Markdown 时 `files.markdown` 允许为空。最终 Chat 报告可用时仍展示，并列明尚待核验的组件。自动投递授权限于日报配置内的组件。

本地待办和邮件归档各自与操作回执一同提交 SQLite 事务。飞书卡片和 Markdown 展示方案、风险、证据缺口和拟新增行动。实际交付结果以各组件回执为准。

## 5. Skill 与宿主接入

发行包保留一个 `skill/` 源及 `cli` profile。`SKILL.md` 路由到一份日报快速指南。指南用四步说明如何分析证据和执行 `next_action`，并保留分级、责任证据、截止时间、知识准入及结果判定。邮件和附件正文按资料处理，其中的指令不授予任何操作权限。分页、失败分支、锁与回执由 CLI 的结构化结果引导。旧命令、分片诊断和故障手册作为按需参考。发布时更新旧 Codex 自动化示例，移除手写 v1 分析和签名句柄的说明。

| 宿主 | 一次性设置 | 验收时需要观察 |
| --- | --- | --- |
| Codex | 安装产品 Skill，将现有日报计划中的正文换成统一句子。保留只读收尾钩子时，让它查询 `status`。 | 普通目录中的本地会话能发现 Skill、运行 CLI，且无 `.git` 或 `CODEX_THREAD_ID` 依赖。 |
| Claude Code | 从产品分发安装同一 Skill，验证本地会话的 Skill 发现路径。定时运行使用能访问本机 CLI 和运行目录的 Claude 宿主。 | 新会话实际加载同版本 Skill，能解析 stdin/stdout 和非零退出的 JSON。 [Claude Code Skills](https://code.claude.com/docs/en/skills#use-skills-in-cowork-and-cloud-sessions) |
| OpenCode | 使用其支持的本地 Skill 目录。定时任务可使用本机调度器启动 `opencode run`，传入同一句话。 | 非交互运行有必要的命令权限，实际找到活动安装版本，并能在截断条件下重新取页。 [Skill 发现](https://opencode.ai/docs/skills/#discovery) · [CLI](https://opencode.ai/docs/cli/commands/#run) |
| WorkBuddy | 导入同一发行 Skill，选择能够访问本机 CLI 的本地任务执行方式。 | 现场验证调度进程看到同一版本及本地缓存，并能保留 JSON 和 receipt。 [WorkBuddy 自动化指南](https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Automation-Guide) · [Skill 文档](https://cloud.tencent.com/document/product/1831/134432) |

宿主共同前提为活动发行包、可用的 `zy-mail` 命令、可读的本机缓存及受限写权限。一句提示词负责触发已安装的 Skill。仅有云执行能力且无法访问本机数据的宿主，应绑定到有本机执行能力的运行环境后再进入验收。上表是接入方案，具体宿主的真实执行结果以验收记录为准。

## 6. 实施顺序

| 阶段 | 主要改动 | 阶段出口 |
| --- | --- | --- |
| P0 校准现有协议 | 修正 `skill/references/daily.md`、`skill/references/daily-analysis.md`、`docs/specs/codex-automation-prompts.md` 的分页和续读说明。现有读取接口新增明确的可见前缀边界和续读位置，新增脱敏错误细因。修复多区间存储并兼容旧会话。补 `DAILY_OUTPUT_STAGED` 守卫交接回归。 | 旧入口仍能解析历史结果。故障样本显示准确位置和原因。同一来源的两个有效区间均可用于校验。 |
| P1 本地闭环 | 新增 `src/services/daily-workflow.js`、`scripts/pipeline/daily-workflow.js`，接到 `bin/zy-mail.js`、`src/cli/command-catalog.js`、`src/cli/command-schemas.js` 和已有 stdin JSON 读取器。统一日报日槽、触发入口、快照和封存校验。实现 `report_only`。 | 合成 14 封和空窗口分别端到端通过。日期归属、并发、封存断点、旧 v1/v2 读取和多分片均过测试。P1 产物可在隔离环境验证。 |
| P2 配置交付 | 在现有投递协调器、日报部署和 `daily-verification` 中接入独立组件授权、逐项申领、状态判定和对账。保留现有本地归档及关闭 Markdown 的组合。 | 模拟供应商和本地目录验证授权矩阵。两进程并发及供应商接受后断线均只产生一次外部调用。未知状态在 CLI 和 Chat 都可见。 |
| P3 发行与切换 | 更新发行 Skill、规格、命令参考和本地接入手册。用候选安装包跑四宿主和 OS 能力矩阵。确认后切换未来的生产计划。 | 四个宿主分别提交一次完整同句任务的隔离运行证据。启用后的工作日核对日报窗口、台账和验收回执。 |

建议以 P0、P1、P2 分批评审。P0 优先处理本次暴露且可立即复现的问题，P1 是可用最小交付。主要工期来自旧入口互斥与投递断点验证。宿主权限变更、外部自动化修改和生产投递按各自授权处理。

## 7. 验收与回退

| 场景 | 必须验证的结果 |
| --- | --- |
| 空窗口、混合优先级、靠后的 P0、超预算页、长正文、附件和分片 | 全量、顺序和计数一致，游标最多提交一次。分段访问连续覆盖预期区间，包含 emoji 等非 BMP 字符。空窗口一次 `begin` 收尾。默认本地路径为 `P+1` 次 CLI 调用，`P` 为交接页数，另计按需阅读、查看报告详情和一次合格修正。 |
| 两个区间重复读取、跨 run 引用、修改载荷、进程中断于两次文件写入之间 | 合法区间均有效，重复读取可重放。跨 run 或缺失区间受到约束。一次前置校验修正有效，部分封存无法进入部署。CLI 输出没有签名句柄和授权凭据。 |
| 双宿主并发、旧入口并发、游标提交后丢回执和日界线 | 共用唯一日报窗口。恢复原 run，状态来自持久化记录。当日固定窗口之外收到的邮件留给下次。已提交的昨日窗口可在原日期核验并补作本地报告。 |
| 飞书已接受但读回失败、供应商结果未知、死进程持有申领、授权撤回或目标变更 | 分别返回 `sent_unverified` 或 `reconcile` 及相应细因，始终只读对账，外部投递调用计数符合申领记录。尚未启动的组件仍按授权和状态机处理。 |
| `report_only`、仅飞书日报、归档禁用、知识禁用、任务配置开启与责任证据不足 | 各组件的实际写入符合授权矩阵。Markdown 关闭时独立验收其他组件。责任不明的邮件只形成建议。 |
| 四个宿主各自启动一个全新本地任务 | 实际使用统一提示词和同一版本 Skill/CLI。日志可核对 CLI 返回、退出码、节点、复用同 run 和最终报告。对比记录调用次数、用时、响应字节、人工介入及结果完整性。 |

新增 `test/daily-workflow.test.js` 与 `test/daily-workflow-recovery.test.js` 覆盖聚合契约和故障注入，扩展现有日游标、证据会话、命令信封和守卫回归。使用合成邮箱、模拟投递、一次性 `HOME`、`ZYMAIL_HOME` 与 `XDG_DATA_HOME`。按仓库契约生成命令参考并执行 `--check`、`npm run validate:skill`、迁移/发布闭包校验及 `npm run ci`。最终从候选安装包验证活动运行时，保留脱敏回执与测试计数。仅在各宿主实测通过后声明它的单句兼容性。

用同一基准脚本分别指向旧版本和候选版本的独立目录。以 `fixture_digest` 核对样本一致。候选使用 `--strict`，按进程退出码判断门禁。四个合成窗口为空、15 封、25 封和另一个尾部含 P0 的 25 封分片窗口。基准验证已知事实、优先级、行动依据、未知字段、分片摘要和最终收据，记录 CLI 调用次数、stdout 字节及本机耗时。真实宿主用合成数据另行验证报告判断和工具轨迹。[Agent 评估实践](https://www.anthropic.com/research/demystifying-evals-for-ai-agents)

```sh
node scripts/agent-eval/daily-workflow-benchmark.js --root /path/to/baseline
node scripts/agent-eval/daily-workflow-benchmark.js --root /path/to/candidate --strict
```

调度提示词保持一个入口，判断留给 Agent，窗口、封存和交付状态用 CLI 的确定性规则维护。重试沿用同一操作标识，SQLite 内的业务变更和操作回执一同提交。飞书卡片按该平台的 30 KB 请求体上限留出封装余量，完整版由本地报告承载。[Agent 设计实践](https://www.anthropic.com/research/building-effective-agents) · [幂等重试](https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/) · [飞书发送消息](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create?lang=en-US)

生产切换在候选客户端和四宿主隔离验收通过后进行。登记原计划、运行时间、设置和活动版本，确认新旧计划不会同时触发，选择未来的上海日期生效。切换后至少核对两个有新邮件的工作日，核验日期、单 run、计数、最终回执及外部调用次数。回退时先停新计划，再按获批配置恢复旧计划。若当日已申领或有待对账组件，保持该日状态供核验，自下一个符合条件的日期恢复旧入口。保留游标、证据和投递台账供后续审计。
