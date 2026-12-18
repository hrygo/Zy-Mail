# 分析交接与确定性产物

本文件描述旧 `daily` / `init` 的文件交接及兼容恢复。[当前日报](daily.md)用 `daily-workflow` 回执交接，其读页、分析提交和投递统一通过该入口。旧入口仍以原 run 声明的 `analysis_contract` 为准。

## 路径与身份

`data.paths` 为当前实例绝对路径，`path_refs` 相对运行时根目录。只使用本次声明的 briefing、analysis_input、analysis_scaffold、analysis_context、analysis_evidence、analysis 和 artifact_manifest；声明不代表文件已生成。analysis_evidence 由提交服务生成，manifest/平台产物由 deploy 生成，Agent 不手写。

核对 pipeline、run_id、已提交 cursor、窗口、有序 message_id/mail_index/level/subject 和 P0/P1/P2 counts；保留原分类与顺序。ID 缺口不影响计数，不能用 cursor 差计算邮件数。

`zy-mail pipeline analysis-read --input <request.json> --agent-json` 只读当前快照。请求至少包含
`{"run_id":"<本次run_id>","report_date":"YYYY-MM-DD"}`；日期取本次 daily 回执并按当前任务核对。
`section` 可选 `handoff`、`content`（默认）或按需读取来源引用的 `evidence`。`max_bytes` 默认 content/evidence 16384、handoff 32768，范围 512–65536，
限制每页完整 JSON 信封及末尾换行的 UTF-8 字节数。预算容不下必要字段时返回 `PAGE_BUDGET_TOO_SMALL`。

首回执的 `summary` 给出已核验日期、cursor、计数、context 指纹与分片状态。单片 v2 使用 `section: "handoff"`，
按 `records` 顺序消费 header 和完整邮件记录，核对连续 `index` 及总数。后续沿用相同 section，将 `data.next_cursor` 原样填入请求的 `cursor`，直到 `has_more=false`。
若返回 `PAGE_BUDGET_TOO_SMALL`，在宿主可消费的范围内提高预算，或从无 cursor 的 `content` 首屏重新读取。
分片计划或旧契约返回 `ANALYSIS_HANDOFF_REQUIRES_CONTENT` 时也使用 `content`。

### compact 投影

handoff 请求可选 `projection`。缺省 `full` 返回完整记录，`compact` 裁剪展示字段，在同一字节预算下通常每页可容纳更多记录。
run 身份、记录总数、有序 `index`、签名和游标绑定规则保持一致。每页条数、`has_more` 和 `next_cursor` 按实际投影后返回的页尾计算，续页时使用本页回执。

- 正文 `text` 截断到 800 个 Unicode 码点。`[preview_start,preview_end)` 是本页实际展示区间。`text_chars` 是投影前快照的长度。需要续读正文时，将 `next_offset` 填入 `evidence-read` 请求的 `offset`。
- `to`、`cc` 不再返回，改为 `to_count`、`cc_count`、`principal_in_to`（本机账号是否在 To）和 `to_preview`、`cc_preview`（前 3 个地址）。
- 附件只保留 `{attachment_id, filename, mime_type, size, availability, read_mode}`：丢弃正文摘要与内容哈希等重字段，但保留 `availability` 和 `read_mode`，SOP 用它判断附件是否可读。
- 结果在 `data.projection` 与首屏 `data.summary.projection` 标记为 `compact`。

compact 只适合逐封概览和分级判断。需要完整正文、附件摘要或精确收件人时，改读 `content` 片段和 `evidence`/`evidence-read`；
`content` 与 `evidence` 不接受 compact，传入返回 `INVALID_ARGUMENT`。投影不改变 scaffold、证据引用、提交契约或游标语义。

`content` 和 `evidence` 按 `fragments` 顺序处理。
针对每个 `record_index` 从 `start=0` 起拼接 `json`，确认相邻 `start/end` 连续且 `complete=true` 后再解析该记录；
范围按 Unicode 码点计。content 的 header 提供不含邮件正文的 input、空 messages 的 scaffold 和 context，
后续每条 email 记录给出一次邮件正文与对应 scaffold_message。evidence 页面每条返回一个来源引用。
消费到 `has_more=false`；续页请求沿用 run、日期和 section，`cursor` 取上页回执的 `data.next_cursor`，`max_bytes` 可调小。
如果宿主截断某页（头部出现 `Warning: truncated output` 或正文出现 `…N tokens truncated…`），该页不可用于分析；使用该页的**输入 cursor** 把 `max_bytes` 降到 16384 重读，首屏使用无 cursor 的原请求重读。不要使用截断页中的不完整 cursor。
游标绑定 run、文件指纹、提交状态和读取位置，24 小时后或快照改变时须重新预检；CLI 无法感知宿主是否截断或模型是否理解内容。
分页使用现有签名键且不会创建该键；历史 v1 的键不可用时返回 `INDEX_UNAVAILABLE`，仍可按原契约分段读取本次声明的产物。

## 分析 v2

使用 input 的实际正文与已读证据，context 为有界背景。已有任务带 id/version/status，背景不可用时保留不确定性。

| 字段 | 约束 |
| --- | --- |
| schema_version | `2`，与本 run 声明一致 |
| pipeline/run_id/cursor/counts | 原样保留 |
| context_fingerprint | 复制本次 context.fingerprint |
| summary | 非空，实质风险和期限前置；包括 P2 风险，不加入知识写入结果 |
| messages | 每封一条，原顺序、身份、分类、主题不变 |
| facts/interpretation | 证据支持的事实及影响/下一步；不足时说明缺口 |
| action_state | required / optional / none / unknown |
| knowledge_assessment | 每封含 P2：candidate / not_reusable / insufficient 和非空 reason |
| connections | 无关联用 `[]`，重要内容也写相关 interpretation |
| knowledge_proposals | 最多 3 条，字段与分类见 knowledge-capture |

每个 action 保留 `message_id,description,priority,deadline`，增加：

- `disposition: create|relate|suggest|needs_evidence`。同信可以有多种动作；只有 create 投影为正式任务。
- `responsibility: {kind:perform|coordinate,evidence_refs:[...]}` 或 null；create/relate 需明确本人责任。
- `outcome` 为具体可核验成果，create/relate 非空；不能用“看看有没有任务”代替。
- `evidence_refs` 只能引用本 run 实际已读的正文/附件范围；create/relate 至少一条，附件可读取不等于已读。
- `existing_action` 为 null 或 `{action_id,version}`；relate 必须命中本次背景候选，create 不带既有目标，不自动修改/完成旧任务。
- `deadline_sources: [{date,role,ref_id,applies_to}]`；role 为 internal_collection/self_review/department_submit/external_final。相对日期结合邮件日期，无依据写 null；同角色适用范围的冲突未定时 deadline 为 null，解释建议就紧待确认。过期仅核实状态。

actions 仅来自 P0/P1。P2 风险与期限留在总摘要和逐封解释，不改分类。已回复、已读或到期不能证明完成。

## 读取回执、分片与提交

附件使用 `zy-mail attachment text --id <attachmentId> --run-id <runId> --offset <n> --max-chars <n> --agent-json`；正文续读使用 `zy-mail pipeline evidence-read --input <request.json> --agent-json`，输入 message_id/run_id/offset/max_chars。日报 run 先调用 `zy-mail pipeline evidence-open --input - --agent-json`（`{run_id, report_date}`）取得 `evidence_session_ref`：它幂等创建本 run 的证据会话、自动记录 `analysis_started`，重复调用返回同一句柄。随后两条读取路径都带会话（`evidence-read` 的 `evidence_session` 字段、`attachment text` 的 `--evidence-session`），CLI 把签名回执按 `ref_id` 存入本 run 会话（`data/evidence/<run_id>.json`，mode 0600，最多 256 条），结果只返回 `receipt_ref`（`^der_[A-Za-z0-9_-]{22}$`），不再返回 `read_receipt`；会话文件存的是回执原文，不存正文或附件字节。省略会话字段时行为不变，仍返回完整 `read_receipt`（兼容路径）。会话句柄只是查找凭据：每次读取和提交都重新校验 run、run 指纹、本机 principal 与签名，句柄失配或会话缺失返回 `SOURCE_NOT_AVAILABLE`，需重新读取证据而不是提交猜测。已缓存的 XLSX、DOCX、PPTX 和带文字层的 PDF 原件可加 `--local-parse`，PDF 依赖 `pdftotext`。原件哈希和文本哈希仅绑定读取时的本地观测，`snapshot_file_hash_bound=false` 不证明 briefing 创建时的文件字节。提交时重新解析并验证，部署前校验当前原件及身份。该路径不物化附件文本，不作为可捕获的附件知识快照。Windows 等无法确保不跟随符号链接的平台返回 `ATTACHMENT_LOCAL_PARSE_UNSUPPORTED`，保留未解析状态。只读本地文件，不 fetch/extract。offset 按 Unicode 码点，以 next_offset 前进；回执对应真实读取范围，不能自报 read_ranges。未读/未解析/未缓存/空内容/截断分别说明。

context 续页使用 `pipeline context-read`，输入 run_id、section（tasks/local_knowledge）和本次 cursor；只展开已声明候选，不扩大历史检索，也不把背景当本次邮件证据。

input.analysis_plan 为确定性分片计划。分页结果的 shard parts 只携带 `global_index/start/end` 和原哈希；按 Unicode 码点从对应 email.text 取 `[start,end)` 还原分片正文，不再重复传输。single 一次主分析；sharded 仅在当前环境已有独立上下文能力时每片一次分析、最多一次 reduce，reduce 输入结果总预算 16000 字符，并提交按原顺序的 shard_results（shard_id/input_hash/message_ids/summary）。不自动建子代理或新模型 transport；环境不支持、too_large、结果超限或覆盖不足时保持本 run 未完成，不部署。整个 run 最多一次额外语义 pass，reduce 已占用时不再加修复 pass。

已授权完整日报优先提交 `{run_id,semantic,read_receipts?,shard_results?}`。`semantic` 含 `summary`、`connections`、
`actions`、`knowledge_proposals`、首屏 `summary.context_fingerprint` 和原顺序的 `messages`。
每条 message 只填 `mail_index`、`facts`、`interpretation`、`action_state`、`knowledge_assessment`。
使用证据会话时改为 `{run_id,semantic,evidence_session,receipt_refs}`：CLI 按 `receipt_refs`（最多 64 个）从会话解析回签名回执，
与同时给出的 `read_receipts` 合并后走同一条校验路径；`receipt_refs` 必须带 `evidence_session`，句柄失效或缺失在写入前返回失败，
两者都不给时仍是旧的 `read_receipts` 路径。CLI 从已提交快照重建骨架。旧调用方可提交 `{run_id,analysis,read_receipts?,shard_results?}`，复制原 scaffold 后填写语义字段。

```bash
zy-mail pipeline analysis-submit --input <request.json> --agent-json
```

它校验有序覆盖、可信背景、读取回执和原文 hash，再原子替换本次 analysis/evidence；返回 knowledge_screening 与绑定 proposal 的 request_id/capture_context_ref。无可信非空预检不写知识、不部署。仅分析场景保留本地分析交付，不进入自动捕获/部署。

请求 Schema 不符时，CLI 在写入前返回 `INVALID_ARGUMENT`，在 `data.validation_issues` 中提供有限条字段路径和规则，枚举错误还给出允许值。`next_action.code=FIX_ANALYSIS_INPUT` 表示先修正输入；`retryable=false` 仍禁止原样重试。邮件的 `messages[].action_state` 通常以 `unknown` 表示证据未能确定状态；`needs_evidence` 属于 `actions[].disposition`，其余判断仍以本次证据为准。
遗留提交中的证据会话签名无效时，校验回执使用 `/evidence_session` 和规则 `signature`。重取同 run 的引用后按遗留入口的单次修正规则提交。签名器不可用时，回执为 `SOURCE_NOT_AVAILABLE`，原因是 `EVIDENCE_SIGNER_UNAVAILABLE`。

`handoff` 页和提交、验收回执分别提供 `read_ms`、`submit_ms`、`verification_ms`，表示 CLI 内对应操作的耗时。
`pipeline timeline` 的日报 `timings` 由阶段事件计算，端点缺失时对应值为 null。`analysis_ms` 含模型和工具间隔。

## 构建与验收

本日调用一次 `zy-mail deploy --agent-json`，由 CLI 校验同一份 analysis/context/evidence，生成 Feishu envelope、仅 create 的 action items 与 manifest。Markdown 只按 `[obsidian].daily_digest`（缺省 false）生成；关闭时不补写笔记。manifest 绑定 analysis contract/hash、context fingerprint、evidence hash、cursor 和 counts。

暂存产物身份/分析 hash 不匹配时不继续部署；使用当前公开 CLI 的明确构建分支，不删产物、改标或调用内部构建器。部署尝试/已有部署待验后，按原 run 调用一次 `pipeline verify --run-id <id> --require-deploy --agent-json`；供应商回执按原 run 保存。收到 `DEPLOY_SENT_UNVERIFIED` 时，用 `send-feishu --reconcile <run_id>` 回读消息 ID。历史旧 run 用 `pipeline verify --run-id <run_id>` 只读核验本地产物，原供应商身份缺失时保留未核验状态。

## 旧 v1 恢复

仅本日原 run 或用户明确指定的历史 run，保留 `schema_version:1`、原身份和原契约。可以核对已有 v1 分析和产物。公开 `pipeline analysis-submit` 要求 v2，缺少已封存分析的 v1 按[旧入口恢复](daily-legacy.md#恢复与异常路径)处理。v1 没有 v2 的 action disposition、知识评估或签名捕获上下文，独立知识维护使用已授权的限定入口。空窗口只记审计，不分析、沉淀、部署或全量验收。
