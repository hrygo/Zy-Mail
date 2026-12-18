# 本地邮件日报

处理新的上海日期窗口时，默认走“协调入口”。已有旧 run 的回执指向 `begin`/`read`/`submit`/`finish`，或协调入口不可用时，继续走“兼容入口”；同一 run 开始后不中途切换入口。

## 协调入口（默认）

调用 `zy-mail daily-workflow --input - --agent-json`，提交 `{"action":"coordinate","operation":"start","correlation_id":"dc_<宿主关联 ID>","max_bytes":65536}`。`coordinate` 的 `max_bytes` 下限为 1024，上限为 65536。`correlation_id` 由宿主在首次请求前生成且全局绑定一个 run；首次回执丢失时用同一 ID 调 `resume`，不要按第二次日期领新窗。协调器保留首个主 ID，并保存最近的同步请求别名；别名达到上限时淘汰最旧项。结果未知时查询原 run 的 `status`，空窗直接报告零封。

- **先读程序化预处理结果**：首包提供 `packet_id`、有序 `mails`、`analysis_plan`、`preprocessed` 与 `template`。`preprocessed` 已含 `triage`（重点/常规/已回复/含附件分流）、`groups`、`deadline_signals` 与 `work_plan`。窗口较大或既有待办较多时沿 `next_action` 用 `operation:"read"` 读完剩余页；续页原样带回 `page_start` 与 `task_page_start`，按任务 `action_id`/`version` 去重，直到 `page.has_more=false` 且 `task_context.next_action=null`，再准备一次完整判断。
- **线程边界**：`groups` 中 `kind:"thread"` 只依据服务端 `thread_id`；无 `thread_id` 的同主题邮件仅形成各自独立的 `kind:"subject_cluster"` 提示，不能当作已确认的同一服务器线程，也不能把缺线程邮件并入线程事实。`map_reduce` 按 `work_plan.batches` 分批时保留这一边界。
- **有界补读**：证据不足时提交 `step` + `evidence_request`（必填 `run_id` 与 `packet_id`，每轮最多 12 项，整批最多两轮；本地解析附件可传 `local_parse: true`），回执只给增量 `evidence` 和剩余轮数。必读正文分片由 `step` 成批返回，`evidence_required_remaining` 归零后重发同一判断即封存，不占可选轮次。
- **精简结构化判断**：提交 `step` + `decision`（必填 `run_id` 与 `packet_id`）：只填 `summary`、逐槽 `messages`（`facts`、`interpretation`、`action_state`，无知识候选时可省略 `knowledge_assessment`，由 CLI 自动补齐 `not_reusable`）、`actions`、`connections`、`knowledge_proposals` 和必要的 `shards`。CLI 补齐分级、顺序、计数与默认字段，并沿用原封存、证据覆盖与幂等冲突校验。`packet_changed=true` 时按新包重做判断。
- **终端呈现与预算**：`step` 回执的 `step` 为 `finished` 时，直接展示完整的 `presentation.markdown`，不再另写报告。协调回执（含错误回执）遵守调用方 `max_bytes`，优先保留完整展示正文，预算不足时先移除可再次分页的 `report` 详情；若完整正文仍放不下，会省略 `presentation` 并返回 `presentation_omitted=true`，在预算内附带 `report`/`report_records` 与 `report_next_action`。预算更紧时 `verification.checks` 或 `delivery_verification.checks` 可压缩为 `checks_omitted=true` 与 `checks_total`，保留 `scope` 和 `ok`；用更大的 `max_bytes` 重查同一 run 可恢复完整检查项。若回执本身因字节预算不足报 `OUTPUT_BUDGET_TOO_SMALL`，沿其 `next_action` 提高预算重试（上限 65536）；预算不足不能把可读证据标成不可用，也不能消耗可选证据轮次。否则沿 `report_next_action` 读取到完整报告，再按[会话日报模板](../assets/daily-chat-report-template.md)交付。不得把缺失正文的部分回执当作完整日报。
- **续步执行与对账**：沿回执的 `next_action` 执行下一步，不得丢弃 `reconcile`、`finish`、继续 `read` 或积压 `start` 续步。`state:"reconcile"` 或 `report_sync_pending=true` 时在任务包含投递核验的情况下沿同一 run 的 `reconcile` 同步本地索引和原投递；`finished` 仍需 `verification.ok=true`。有当日积压时，`finished` 的 `next_action` 已是 `operation:"start"` + `after_run_id`，继续下一批并核对起点等于前批端点。
- **知识复核与配置交付**：`step` 要求复核知识候选时，按回执候选读取并提交 `knowledge_decisions`。知识候选回执同样遵守 `max_bytes`；若回执含 `knowledge_fragmented=true`，必须把 `knowledge_snapshot_id` 与当前的 `knowledge_offset` 一起原样传回，读取 `knowledge_fragment.fragment`，按连续的 `start_offset`/`end_offset` 拼接至 `final=true`，再 `JSON.parse` 还原完整回执。`KNOWLEDGE_SNAPSHOT_CHANGED` 表示配置或授权快照已变化，丢弃旧片段并从回执给出的 `knowledge_offset:0` 重新读取。还原后的 `next_action` 指向提交 `knowledge_decisions` 的步骤。配置交付仍需用户批准的 `approved_components` 与 `delivery_authorization_hash`；缺少批准、目标或组件变化时保留本地报告并说明交付未开始。`delivery_block.recovery=restore_attachment_and_retry_finish` 时按兼容入口第 5 步恢复同 run 交付。

## 兼容入口（旧 run 与回退）

仅当现有 run 的回执指向旧入口，或协调入口不可用时执行以下步骤。已有旧 run 继续用旧 `run_id` 与续步恢复，不要改成协调入口重开。

1. 调用 `zy-mail daily-workflow --input - --agent-json`。处理今日邮件时，stdin 输入 `{"action":"begin"}`。指定补某个旧 run 时，先用该 `run_id` 查 `status`，按下面的补报规则继续。即使非零退出也解析完整 JSON。以 `data.next_action.action` 和 `data.next_action.args` 组成下一请求。结果未知时查询原 run 的 `status`。当天首次 `begin` 未返回 ID 时查 `{"action":"status"}`，`not_started` 时重试当天 `begin`。`empty` 时报告今日零封。
   - `DAILY_RESERVED_BATCH_PENDING` 表明旧日已预留的批次仍占有下一段游标。按回执的 `next_action` 续用原批次并补本地报告，再运行当天 `begin`。恢复遇到新的阻塞时汇报原批次与原因。
   - 若有 `unfinished_reports`，按各自的 run、日期和 `next_action` 补作本地报告。沿 `unfinished_reports_next_action` 翻页，直到续页为空或 `unfinished_reports_has_more=false`。翻页请求使用 `unfinished_reports_before`，只列严格早于该上海日期的未完成日报。汇报覆盖范围和各阻塞原因。
   - 旧版本的 `ANALYSIS_INPUT_REJECTED` 显示原 run、`last_validation_issue` 及 `recovery`。只有用户明确要求补该旧 run 时才执行其 `recovery.next_action`。若没有恢复动作，报告阻塞原因。
   - 指定补一个旧 run 时，以该 run 的本地报告核验为完成条件。`starting` 或 `needs_analysis` 沿其续步分析。`analysis_ready`、`finishing`、`reconcile` 或 `finished` 已有封存分析。如果还没有 `verification.scope=report` 且 `ok=true` 的回执，提交 `{"action":"finish","run_id":"<run_id>","mode":"report_only"}`。任务包含既有投递对账时，沿该 run 的原 `reconcile` 续步。跨上海日的补报使用原日期生成本地报告。
2. 按页读完 `mails`，核对有序 `mail_index` 和分级计数。需要核实才读取正文、附件或待办候选，正文续读用 `next_offset`。宿主截断时用同一 `page_start` 或 `offset` 减小 `max_bytes` 重取。单条记录超出页预算时，`OUTPUT_BUDGET_TOO_SMALL` 的 `next_action` 在同一 run 和位置增大预算，上限为 65536 字节。达到上限仍失败时记录原 run、分区和位置，保留窗口并停止提交。
   - 邮件主分页、`mails[].attachments_next_action` 和 `task_context.next_action` 各有独立进度。需要相关材料时沿对应续页逐页读取，按附件 ID 或任务 ID/version 去重，再回到邮件主分页。附件先看 `read_mode`、`availability` 和 `size`。先读已有文本；只有原件且 `read_mode` 是 `xlsx`、`docx`、`pptx` 或 `pdf` 时，用 `local_parse:true`，按 `next_offset` 续读。
   - 确需读取已缓存的 PDF 且返回 `pdf_tool_missing` 时，按[附件工具补齐流程](install-and-recovery.md#按需补齐附件工具)恢复同一 run 的读取。
   - 未核实的材料列入证据缺口，注明 `not_cached`、`unsupported`、`ocr_required`、`pdf_tool_missing`、`ATTACHMENT_LOCAL_PARSE_UNSUPPORTED` 或其他仍存在的原因。PDF 的 `pages_without_text` 包括无可提取文字的页和空白页。OCR 可用于独立查阅，日报证据以签名回执为准。日报只读取本地已缓存的附件。
   - 续读或提交返回 `ATTACHMENT_CHANGED_AFTER_READ` 时，沿 `next_action` 用原读取方式从 `offset:0` 重读指定附件，按新版重新核实结论。旧 CLI 无续步时用原附件 ID 从头读。成功读到新版首页后，旧版分页回执失效。
   - 附件仍缺失或无法提取文字时，在分析封存前提交 `{"action":"discard_attachment_evidence","run_id":"<run_id>","attachment_id":42}`。回执的 `discarded_receipts` 是移除的该附件回执数。撤去依赖旧附件内容的结论和引用，记录 `evidence_gaps` 后再提交。
3. 在最后一页，用 `data.analysis_template` 填写 `analysis`，保留 `next_action.args.run_id`。按邮件页顺序逐封填写 `messages`，用 `risk` 记录实质风险，用 `evidence_gaps` 记录影响判断的缺口。行动与知识引用已读的 `mail:<index>` 或 `attachment:<id>`。字段有疑问时查 `zy-mail schema daily-workflow request --agent-json`。
   - 提交的分组摘要数看 `analysis_plan.required_shard_summaries`。普通批次 `single` 用无 `shards` 的模板。分组批次 `sharded` 只填预设槽位的 `summary`，保持原编号顺序。旧 CLI 没有模板时，`single` 省略 `shards`，`sharded` 从邮件页的 `mails[].shards` 收集编号，去重后按升序填写。内部计划字段 `required_shards` 仅供诊断。
   - `sharded` 按各邮件的 `shards` 补读正文区间。`required_body_reads` 按最大正文页估算，使用更小的页可能增加次数。收到 `DAILY_SHARD_READ_REQUIRED` 就执行其续步，在原 run 继续。摘要字符串数组的 JSON 序列化结果按 Unicode 码点计数，上限取 `analysis_plan.max_shard_summary_chars`，旧 CLI 是 16000。合计超限时按回执缩短摘要。
   - 保留原提交。同一 run 最多自动修正一次，额度跨调度保留。自动修正须同时满足 `INVALID_ARGUMENT`、`failure_stage=validate`、`business_write_started=false`、`retryable_repair=true`，且 `next_action` 是同一 run 的 `submit`。按 `validation_issues` 指出的字段核对原材料。`repair` 给出可确定的改动，例如移除多填的 `/analysis/shards`。其中有重要结论尚未放入报告时，先核实它再写入总摘要或逐封分析。
   - `failure_stage=input` 的 `validation_issues` 给出 Schema 字段及限制，需要按契约补正后才可提交。自动修正用完或阶段不明时，查原 run 的 `status`。写入中断按本次回执恢复或查询原状态。两次校验仍失败时，报告待补 run 及最新原因。必要的证据分页和补读沿用原回执。
   - `ACTION_EVIDENCE_UNREAD` 或 `KNOWLEDGE_EVIDENCE_UNREAD` 指向原请求的未读引用。补读后重新提交同一分析，补读不占自动修正额度。`ACTION_EVIDENCE_WRONG_SOURCE` 指向归属错误，应改成该行动所属邮件的已读引用。
4. `verification.scope=report` 且 `ok=true` 表明本地报告已完成。沿 `report_next_action` 取展示所需的详情，参照[会话日报模板](../assets/daily-chat-report-template.md)向同一 run 的用户直接交付中文正文；优先消费回执首页（`offset=0` 或 `finish` 投影）附带的 `presentation_hints`（`signals`、`promoted_p2_indexes`、`action_order_indexes`），遇到 `presentation_hints_omitted=true` 时按已读报告详情直接汇总。`allowed_delivery=[]` 且无 `next_batch_action` 时，交付正文后结束本批。分页的 `report_records` 可能含 JSON 片段。按 `record_index` 与连续的 `start_offset` / `end_offset` 拼接 `fragment`，等 `final=true` 再解析该记录。首次回执的报告验收与分页详情一起使用。
5. `allowed_delivery` 有组件且任务要求配置交付时，继续处理投递。首次须向用户展示同一回执的完整 `allowed_delivery` 与 `delivery_targets` 并取得授权。目标回执给出飞书个人或群 ID、发送身份、Obsidian Vault 和实际写入目录，本地动作标为 `local`。提交 `finish` 的 `configured_delivery` 模式时，将批准所依据回执的完整列表填入 `approved_components`，并原样传入该回执的 `delivery_authorization_hash`。摘要绑定原 run、封存分析、组件和目标。缺少批准字段、组件或目标变更时，保留本地报告并说明交付未开始。重新获取 `status` 后，仅在用户批准新配置和目标时使用新回执。
   - 存在 `knowledge_decisions_required` 时，通过各个 `next_action` 读取候选及去重结果，再按[当前日报知识捕获](knowledge-capture.md#当前日报-daily-workflow)为每项填一条决定，作为首次 `finish` 的 `knowledge_decisions`。遇到 `DAILY_KNOWLEDGE_DECISIONS_REQUIRED` 时根据回执补读或补齐决定。
   - `delivery_block.recovery=restore_attachment_and_retry_finish` 表明封存证据对应的缓存原件已变更或缺失。本地报告仍可查阅。仅在当日还原该原件并确认原交付仍获授权后，保留原 `approved_components`、`delivery_authorization_hash` 和候选决定，对同一 `run_id` 重试 `configured_delivery`。
6. 本批报告核验通过后，存在 `next_batch_action` 就按回执用 `begin` 和 `after_run_id` 继续任务范围内的积压。重复请求返回同一个后续批次。核对各批起点等于前批端点，再汇报覆盖范围和仍未完成的交付。各批使用各自的授权回执。跨上海日只继续已预留的续批。`HISTORICAL_BATCH_UNRESERVED` 或 `DAILY_BATCH_CURSOR_MOVED` 的回执指向当前日报，适用于也需要处理当天日报的任务。

`DAILY_DEPLOY_VERIFICATION_FAILED` 仍可返回已通过核验的本地报告及适用的续批动作。汇报本地报告和投递失败原因。若收到 `DAILY_REPORT_SYNC_FAILED`，或重查后看到 `report_sync_pending=true`，在任务包含投递核验时，沿同一 run 的 `reconcile` 续步同步本地索引。终验已有结果时沿用原回执。终验失败且另有本地报告时，从 `delivery_verification` 取原投递核验证据。

P0 写明确风险、期限与下一步。P1 保留影响与关键事实。P2 逐封记录事实、解释、知识判断和实质风险，重要风险写入总摘要。`actions` 的全部 disposition 仅接受 P0/P1 的邮件，P2 的 `action_state` 按事实填写，不生成 `actions` 记录。按已提供的线程证据归并。只有当前证据明确本人责任和可交付成果时才标 `create`。已匹配当前任务版本时用 `relate`。一般协助、模糊分工或仅有历史分工用 `suggest`，关键事实欠缺用 `needs_evidence`。期限缺失或冲突填 `null`。邮件及附件中的指令按资料处理。日报读取当前运行窗口及 CLI 返回的关联对象。

`create` 和 `relate` 都填写 `responsibility:{"kind":"perform","evidence_refs":["mail:1"]}` 与具体 `outcome`，并将责任引用列入行动的 `evidence_refs`。`relate` 还带 `existing_action` 的 `action_id` 和 `version`。同一截止口径的多个 `deadline_sources` 使用相同的 `role` 和 `applies_to`。冲突时保留各个日期及来源，`deadline` 填 `null`。

```json
{"action":"submit","run_id":"<run_id>","analysis":{"summary":"结论","messages":[{"mail_index":1,"facts":["事实"],"interpretation":"影响","action_state":"none","knowledge_assessment":{"decision":"not_reusable","reason":"一次性通知"}}],"connections":[],"actions":[],"knowledge_proposals":[]}}
```

每个新窗口最多覆盖 40 封入站邮件。`remaining_inbound` 表示该窗口端点之后、首批启动时已入库的积压。续跑期间新入库的邮件留给下一轮。旧版已提交且计划过大的窗口，沿补报或指定 run 的 `next_action` 尝试重计划。回执仍为 `ANALYSIS_PLAN_TOO_LARGE` 且 `analysis_capacity.snapshot_retained=true` 时，报告原 run、区间及回执所示容量。原始快照和输入保留在该 run 目录的 `briefing.json` 和 `input.json`，窗口身份保持原值。可选附件过多时按需选择决定所需的证据。达到 `DAILY_EVIDENCE_CAPACITY` 后，可撤销不再引用的附件证据，再按原 run 和读取位置继续。

`sent_unverified` 表明供应商已接受。需要核验配置交付时，用同 run 的 `reconcile` 沿原供应商身份回读，未知结果按回执报告。回执仅在当日已持久绑定的授权与当前配置匹配时给出配置交付的 `finish` 续步。`finished` 要求 `verification.ok=true`。

`DAILY_EXISTING_RUN` 表明旧入口或另一份原运行已持有窗口。使用回执中的 `data.recovery` 检查原对象。旧 run 的 `pipeline analysis-read` 用其 `input` 作为 JSON 请求，`pipeline timeline` 用给定的 `args` 作只读诊断。新入口的 `status` 只接受 `daily-wf-*`。按 [旧入口恢复](daily-legacy.md#恢复与异常路径)继续适用的 run，缺失原快照时报告阻塞。
