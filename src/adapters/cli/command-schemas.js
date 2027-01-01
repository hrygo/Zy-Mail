import { COMMAND_CATALOG } from "./command-catalog.js";
import { MAIL_QUERY_COMMANDS, mailQueryInputSchema } from "../../operations/mail-query-spec.js";
import { IDEMPOTENCY_KEY_PATTERN_SOURCE, PUBLIC_ID_PATTERN_SOURCE } from "../../workspace/ids.js";
import { DAILY_WORKFLOW_INPUT_LIMITS, TOPIC_INPUT_CONTRACTS, TOPIC_TARGET_TYPES } from "../../contracts/input-fields.js";
import { TOKEN_PATTERN } from "../../security/patterns.js";
import { bundleKnowledgeSchema } from "../../knowledge/contracts.js";
import { readFileSync } from 'node:fs';
const ANALYSIS_V2_SCHEMA=JSON.parse(readFileSync(new URL('../../../contracts/agent-analysis-v2.schema.json',import.meta.url),'utf8'));
const { $schema: _decisionSchemaDialect, $id: _decisionSchemaId, ...DAILY_SEMANTIC_DECISION_SCHEMA } =
  JSON.parse(readFileSync(new URL('../../../contracts/daily-semantic-decision-v1.schema.json', import.meta.url), 'utf8'));
const ANALYSIS_V1_SCHEMA = JSON.parse(readFileSync(new URL("../../../contracts/agent-analysis-v1.schema.json", import.meta.url), "utf8"));
const analysisSemanticFields = ['summary', 'connections', 'actions', 'knowledge_proposals', 'context_fingerprint'];
const messageSemanticFields = ['mail_index', 'facts', 'interpretation', 'action_state', 'knowledge_assessment'];
const pickProperties = (schema, keys) => Object.fromEntries(keys.map(key => [key, schema.properties[key]]));
const DAILY_ANALYSIS_SEMANTIC_SCHEMA = {
  type: 'object', additionalProperties: false, required: [...analysisSemanticFields, 'messages'],
  properties: {
    ...pickProperties(ANALYSIS_V2_SCHEMA, analysisSemanticFields),
    messages: { type: 'array', items: { type: 'object', additionalProperties: false, required: messageSemanticFields,
      properties: pickProperties(ANALYSIS_V2_SCHEMA.properties.messages.items, messageSemanticFields) } },
  },
};

const workflowRunId = { type: "string", pattern: "^daily-wf-\\d{4}-\\d{2}-\\d{2}-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$" };
const workflowBytes = { type: "integer", minimum: 512, maximum: DAILY_WORKFLOW_INPUT_LIMITS.maxResponseBytes };
const coordinateBytes = {
  ...workflowBytes, minimum: 1024,
  description: "完整 command-result-v1 JSON 与末尾换行的 UTF-8 字节上限；coordinate 至少 1024。",
};
const workflowOffset = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const workflowPositive = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const workflowChars = { type: "integer", minimum: 1, maximum: DAILY_WORKFLOW_INPUT_LIMITS.maxReadChars };
const workflowProposal = ANALYSIS_V2_SCHEMA.properties.knowledge_proposals.items.properties.proposal_id;
const workflowKnowledgeDecision = {
  type: "object", additionalProperties: false, required: ["proposal_id", "decision"],
  properties: { proposal_id: workflowProposal, decision: { enum: ["skip", "create", "revise"] },
    entry_id: { type: "string", pattern: "^kn_[a-z2-7]{26}$" },
    revision_id: { type: "string", minLength: 1, maxLength: 128 }, version: workflowOffset },
  if: { properties: { decision: { const: "revise" } } },
  then: { required: ["entry_id", "revision_id", "version"] },
  else: { not: { anyOf: [{ required: ["entry_id"] }, { required: ["revision_id"] }, { required: ["version"] }] } },
};
const definedWorkflowRequest = (action, properties = {}, required = []) => ({
  type: "object", additionalProperties: false, required: ["action", ...required],
  properties: { action: { const: action }, ...properties },
});
const { message_id: _workflowMessageId, ...workflowActionFields } = ANALYSIS_V2_SCHEMA.properties.actions.items.properties;
const workflowMessage = DAILY_ANALYSIS_SEMANTIC_SCHEMA.properties.messages.items;
const dailyWorkflowAnalysis = {
  ...DAILY_ANALYSIS_SEMANTIC_SCHEMA,
  required: ['summary', 'messages', 'actions', 'connections', 'knowledge_proposals'],
  properties: {
    summary: DAILY_ANALYSIS_SEMANTIC_SCHEMA.properties.summary,
    messages: { ...DAILY_ANALYSIS_SEMANTIC_SCHEMA.properties.messages, maxItems: DAILY_WORKFLOW_INPUT_LIMITS.maxMails,
      items: { ...workflowMessage, properties: { ...workflowMessage.properties,
        ...pickProperties(ANALYSIS_V2_SCHEMA.properties.messages.items, ['risk', 'evidence_gaps']),
      } },
    },
    connections: DAILY_ANALYSIS_SEMANTIC_SCHEMA.properties.connections,
    knowledge_proposals: { ...DAILY_ANALYSIS_SEMANTIC_SCHEMA.properties.knowledge_proposals, maxItems: 3 },
    actions: { type: 'array', maxItems: 240, items: {
      type: 'object', additionalProperties: false, required: ['mail_index', 'description', 'disposition', 'deadline', 'evidence_refs'],
      properties: { mail_index: { ...workflowPositive, description: '行动项来源必须是当前日报的 P0 或 P1 邮件。' }, ...workflowActionFields,
        responsibility: { ...workflowActionFields.responsibility, description: 'create 和 relate 均需要责任类型和同封已读证据。' },
        outcome: { ...workflowActionFields.outcome, description: 'create 和 relate 均需要具体可交付成果。' },
        existing_action: { ...workflowActionFields.existing_action, description: 'relate 沿用已验证待办的 action_id 与 version。' },
        deadline_sources: { ...workflowActionFields.deadline_sources, description: '日期口径相同的来源使用相同 role 和 applies_to。冲突时 deadline 为 null。' },
      },
    } },
    shards: { ...ANALYSIS_V2_SCHEMA.properties.shard_summaries,
      description: "按邮件末页 analysis_template 及 required_shard_summaries 填写。single 省略或传空数组，sharded 填齐摘要并保留编号顺序。摘要字符串数组序列化后的 Unicode 码点数受 max_shard_summary_chars 限制。" },
  },
};

const workflowDelivery = {
  approved_components: { type: "array", minItems: 1, maxItems: 6, uniqueItems: true,
    description: "首次配置交付时，须显式提交原回执已获授权的完整组件清单。",
    items: { enum: ["obsidian", "local_actions", "archive_mail", "feishu_card", "feishu_tasks", "knowledge"] } },
  delivery_authorization_hash: { type: "string", pattern: "^[0-9a-f]{64}$",
    description: "首次配置交付时，须原样提交用户批准所依据回执的授权摘要。已绑定交付可沿用原授权。" },
};
const workflowKnowledgeDecisions = { type: "array", maxItems: 3, items: workflowKnowledgeDecision };
const coordinateEvidenceItem = {
  type: "object", additionalProperties: false, required: ["mail_index", "section"],
  properties: {
    mail_index: { ...workflowPositive, description: "本包 mails 中的邮件槽位。" },
    section: { enum: ["body", "attachment"] },
    attachment_id: { ...workflowPositive, description: "section 为 attachment 时必填，取自该槽位 attachments。" },
    offset: { ...workflowOffset, description: "Unicode 码点偏移，缺省 0。默认该槽位已读预览之后继续。" },
    max_chars: { ...workflowChars, description: "本次最多返回的码点数，上限 8000。" },
    local_parse: { type: "boolean", description: "section 为 attachment 时可选：就地解析本地已缓存原件（仅支撑日报阅读，不可作为知识快照）。" },
    reason: { type: "string", minLength: 1, maxLength: 600,
      description: "这次补读可能改变哪项判断（风险、责任、期限、知识来源或已有待办）。" },
  },
};
const coordinateRequest = {
  ...definedWorkflowRequest("coordinate", {
    operation: { enum: ["start", "resume", "read", "step"] },
    correlation_id: { type: "string", pattern: "^dc_[A-Za-z0-9_-]{8,64}$",
      description: "宿主在首次 start 前生成的关联 ID。首次回执丢失时用它定位原窗口，不用第二次日期领新窗。" },
    run_id: workflowRunId,
    after_run_id: { ...workflowRunId, description: "operation 为 start 时可选：沿上一批 next_action 续跑当日积压批次。" },
    packet_id: { type: "string", pattern: "^dpkt_[a-f0-9]{32}$",
      description: "分析包身份。step 提交 evidence_request/decision 时必填，不一致时返回新包和 packet_changed。" },
    page_start: workflowOffset,
    task_page_start: { ...workflowOffset,
      description: "operation 为 read 时续取分页的既有待办。首次读取包含待办页时缺省 0；后续按回执 next_action 原样传入。" },
    knowledge_offset: { ...workflowOffset,
      description: "operation 为 read 时续取分页的知识候选回执 JSON 片段。只在回执给出 knowledge_fragmented 时按 next_action 原样传入。" },
    knowledge_snapshot_id: { type: "string", pattern: "^dks_[a-f0-9]{32}$",
      description: "知识候选分页快照标识。knowledge_offset 大于 0 时必须原样带入。" },
    max_bytes: coordinateBytes,
    evidence_request: { type: "object", additionalProperties: false, required: ["items"],
      properties: { items: { type: "array", minItems: 1, maxItems: 12, items: coordinateEvidenceItem } } },
    decision: DAILY_SEMANTIC_DECISION_SCHEMA,
    knowledge_decisions: workflowKnowledgeDecisions,
    ...workflowDelivery,
  }, ["operation"]),
  allOf: [
    {
      if: { properties: { operation: { const: "step" } }, required: ["operation"] },
      then: {
        required: ["run_id"],
        oneOf: [
          { required: ["evidence_request", "packet_id"] },
          { required: ["decision", "packet_id"] },
          { required: ["knowledge_decisions"] },
        ],
      },
    },
    {
      if: { properties: { operation: { const: "read" } }, required: ["operation", "knowledge_offset"] },
      then: {
        required: ["run_id"],
        properties: { page_start: false, task_page_start: false },
      },
    },
    {
      if: {
        properties: { knowledge_offset: { type: "integer", minimum: 1 } },
        required: ["knowledge_offset"],
      },
      then: {
        properties: { operation: { const: "read" } },
        required: ["knowledge_snapshot_id"],
      },
      else: { properties: { knowledge_snapshot_id: false } },
    },
  ],
};
const workflowRead = (section, properties, required) => definedWorkflowRequest("read", {
  run_id: workflowRunId, section: { const: section }, ...properties,
}, ["run_id", "section", ...required]);
const dailyWorkflowRequest = { oneOf: [
  definedWorkflowRequest("begin", { run_id: workflowRunId, max_bytes: workflowBytes }),
  definedWorkflowRequest("begin", {
    after_run_id: { ...workflowRunId, description: "按 next_batch_action 从已封存报告的游标端点继续，不与 run_id 同传。" },
    max_bytes: workflowBytes,
  }, ["after_run_id"]),
  definedWorkflowRequest("status", { run_id: workflowRunId, max_bytes: workflowBytes }),
  definedWorkflowRequest("status", {
    unfinished_reports_before: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$",
      description: "补报分页。列出严格早于该上海日期的未完成日报，不与 run_id 同传。" },
    max_bytes: workflowBytes,
  }, ["unfinished_reports_before"]),
  workflowRead("handoff", { page_start: workflowOffset, max_bytes: workflowBytes }, ["page_start"]),
  workflowRead("tasks", { page_start: workflowOffset, max_bytes: workflowBytes }, ["page_start"]),
  workflowRead("report", { offset: workflowOffset, max_bytes: workflowBytes }, []),
  workflowRead("attachments", { mail_index: workflowPositive, page_start: workflowOffset, max_bytes: workflowBytes }, ["mail_index", "page_start"]),
  workflowRead("body", { mail_index: workflowPositive, offset: workflowOffset,
    max_chars: workflowChars, max_bytes: workflowBytes }, ["mail_index"]),
  workflowRead("attachment", { mail_index: workflowPositive, attachment_id: workflowPositive,
    offset: workflowOffset, max_chars: workflowChars, max_bytes: workflowBytes,
    local_parse: { type: "boolean", description: "就地读取已缓存的 XLSX、DOCX、PPTX 或 PDF 原件，PDF 需要 pdftotext" },
  }, ["mail_index", "attachment_id"]),
  definedWorkflowRequest("discard_attachment_evidence", { run_id: workflowRunId, attachment_id: workflowPositive },
    ["run_id", "attachment_id"]),
  workflowRead("knowledge", { proposal_id: workflowProposal }, ["proposal_id"]),
  definedWorkflowRequest("submit", { run_id: workflowRunId, analysis: dailyWorkflowAnalysis, max_bytes: workflowBytes }, ["run_id", "analysis"]),
  definedWorkflowRequest("finish", { run_id: workflowRunId, mode: { enum: ["report_only", "configured_delivery"] },
    ...workflowDelivery,
    knowledge_decisions: workflowKnowledgeDecisions, max_bytes: workflowBytes }, ["run_id"]),
  definedWorkflowRequest("reconcile", { run_id: workflowRunId, max_bytes: workflowBytes }, ["run_id"]),
  coordinateRequest,
] };

const PUBLIC_ID_PATTERN = PUBLIC_ID_PATTERN_SOURCE;
const IDEMPOTENCY_KEY_PATTERN = IDEMPOTENCY_KEY_PATTERN_SOURCE;
const APPROVAL_TOKEN_PATTERN = TOKEN_PATTERN.source;
export const UPDATE_CANDIDATE_PATTERN = /^[a-f0-9]{64}$/u;

const str = (description, extra = {}) => ({ type: "string", description, ...extra });
const arr = (items, description) => ({ type: "array", items, description });
const recipientList = { type: ["array", "string"], items: { type: "string", maxLength: 1024 }, maxItems: 100, description: "收件人：字符串（逗号分隔）或字符串数组；可为 \"Name <email>\"，最多 100 个。" };
const modeEnum = { enum: ["new", "reply", "threaded-forward"], description: "发送意图；new 不得带回复目标，reply/threaded-forward 必须有 reply_to_api_mid。" };
const reqId = str(
  "幂等键 req_ + 8–128 位 [A-Za-z0-9_-]；新操作新键，重试沿用原键与输入",
  { pattern: IDEMPOTENCY_KEY_PATTERN },
);
const attachments = { type: "array", items: str("workspace 资源 ID（rs_ 前缀）或原邮件附件 email_attachment:<id> 引用"), maxItems: 100, description: "附件资源引用（rs_ 前缀或原邮件附件 email_attachment:<id>），最多 100 个" };
// `prepare` is the one draft entry that accepts a local path, because importing
// the file is part of what it does. Publishing it as the same `attachments`
// property with a wider meaning would make `create` look like it accepts paths
// too, and it refuses them.
const preparableAttachments = {
  type: "array",
  items: str("本地绝对路径，或已注册的 rs_ 资源 / email_attachment:<id> 引用"),
  maxItems: 100,
  description: "附件来源：本地绝对路径（由本命令导入为 workspace 资源）或已注册的 rs_ / email_attachment:<id> 引用，最多 100 个",
};
const sendAttachments = { type: "array", items: str("本地绝对路径"), maxItems: 100, description: "附件来源：本地绝对路径，最多 100 个。--attach 可与 --input 中的 attachments 合并，草稿修订与 UI 批准绑定合并后的列表。workspace 资源（rs_ 前缀）与原邮件附件（email_attachment:<id>）引用仅由 zy-mail draft 通道支持" };
const positiveVersion = { type: "integer", minimum: 1, description: "对象的当前版本号（写操作要求乐观锁）" };
const CONTEXT_ID_PATTERN = "^ctx_[a-z2-7]{26}$";
const EVENT_ID_PATTERN = "^ce_[a-z2-7]{26}$";
const DRAFT_ID_PATTERN = "^dr_[a-z2-7]{26}$";
const DRAFT_REVISION_ID_PATTERN = "^dv_[a-z2-7]{26}$";
const DRAFT_EVENT_ID_PATTERN = "^de_[a-z2-7]{26}$";
const DRAFT_STATUSES = ["draft", "awaiting_confirmation", "sending", "sent", "sent_unverified", "failed", "cancelled"];
const draftPageLimit = { type: "integer", minimum: 1, maximum: 200, default: 50, description: "返回条数上限（1-200，缺省 50）" };
const topicTarget = {
  type: "object",
  additionalProperties: false,
  required: ["type", "id"],
  description: "关联目标：Situation 或 Knowledge 条目",
  properties: {
    type: { enum: [...TOPIC_TARGET_TYPES], description: "目标类型" },
    id: str("目标公开 ID（sit_ 或 kn_ 前缀，必须与 type 一致）", { pattern: PUBLIC_ID_PATTERN }),
  },
};

function confirmedKnowledgeWriteSchema() {
  const schema=bundleKnowledgeSchema("write");
  const {authorization_ref: _authorizationRef, ...properties}=schema.properties;
  const command=properties.commands.items;
  return {...schema,properties:{...properties,commands:{...properties.commands,maxItems:1,items:{
    allOf:[command,{type:"object",required:["capture_context"],properties:{capture_context:{
      type:"object",additionalProperties:false,required:["mode"],properties:{mode:{const:"explicit_agent"}},
    }}}],
  }}}};
}

function draftCreate(extra) {
  return {
    type: "object",
    additionalProperties: false,
    required: ["request_id", "actor", "to", "html_body", ...(extra?.required || [])],
    properties: {
      request_id: reqId,
      actor: str("发件身份标识（如邮箱地址）", { maxLength: 128 }),
      to: recipientList,
      cc: recipientList,
      bcc: recipientList,
      subject: str("邮件主题。mode 为 reply/threaded-forward 时可省略：自动取原邮件主题并只补 Re:/转发： 前缀；省略比手写更安全。mode 为 new 或本机没有该原邮件时为必填", { maxLength: 998 }),
      html_body: str("HTML 正文；线程模式仅写新增内容，服务端保留签名与引用", { maxLength: 1_000_000 }),
      mode: modeEnum,
      reply_to_api_mid: str("回复目标的原邮件 Coremail api_mid（reply/threaded-forward 必填）", { maxLength: 998 }),
      reply_target_rfc_message_id: str("回复目标 RFC Message-ID（可选审计字段）", { maxLength: 998 }),
      attachments,
      ...(extra?.properties || {}),
    },
  };
}

const schemas = {
  "patrol-card": {
    analysis: {
      description: "本次巡逻的 agent-analysis-v1。pipeline 为 patrol，run_id、counts 和 message_id 均来自对应 briefing。用于 patrol --finish 和 patrol-card --analysis。",
      input: {
        ...ANALYSIS_V1_SCHEMA,
        properties: { ...ANALYSIS_V1_SCHEMA.properties, pipeline: { const: "patrol" } },
      },
    },
  },
  "daily-workflow": {
    request: {
      description: "开始或恢复日报窗口、按游标续跑积压、分段读取、按末页模板提交本地报告、执行已授权交付、回读已接受投递或同步原批次的报告索引。coordinate 为协调入口：start 返回经程序化预处理的有界分析包（含分级分流、线程聚类、期限冲突线索与上下文分批/Map-Reduce 计划）及提交模板，step 接受一次证据补充或一次结构化判断，并直接返回可展示的已核验报告。",
      input: dailyWorkflowRequest,
      examples: [{ action: "begin", max_bytes: 16384 }, { action: "status" },
        { action: "begin", after_run_id: "daily-wf-2026-08-27-00000000-0000-4000-8000-000000000001" },
        { action: "status", unfinished_reports_before: "2026-08-27" },
        { action: "coordinate", operation: "start", correlation_id: "dc_daily-20261207-01", max_bytes: 32768 }],
    },
  },
  update: {
    status: {
      description: "只读查询当前安装身份和与其匹配的受管更新缓存。",
      input: { type: "object", additionalProperties: false, properties: {} },
    },
    check: {
      description: "查询已批准的受管更新渠道，将检查状态写入本机缓存。",
      input: { type: "object", additionalProperties: false, properties: {} },
    },
    apply: {
      description: "在交互终端确认并应用本机当前的指定候选。非交互调用返回终端交接。",
      input: {
        type: "object", additionalProperties: false, required: ["candidate"],
        properties: { candidate: str("更新候选 ID", { pattern: UPDATE_CANDIDATE_PATTERN.source }) },
      },
    },
  },
  migration: Object.fromEntries([
    ["inspect", "只读核验辅助迁移交接、WAL 安全快照、完整性和关键数据计数。"],
    ["prepare", "在交接快照的隔离副本上完成计划、备份、转换、导入、索引、对账与演练；不修改活动源。"],
    ["refresh", "短暂停止旧服务，以旧版当前数据生成新的 WAL 安全快照并使旧准备回执失效。"],
    ["status", "读取交接状态和准备回执。"],
    ["apply", "复核活动源未变化后切换迁移数据库、目标运行时并验证服务；失败恢复旧安装。"],
  ].map(([subcommand, description]) => [subcommand, {
    description,
    input: {
      type: "object",
      additionalProperties: false,
      required: subcommand === "apply" ? ["handoff", "state", "confirm"] : ["handoff"],
      properties: {
        handoff: str("handoff.json 的绝对路径", { maxLength: 4096, pattern: "\\S" }),
        ...(subcommand === "apply" ? {
          state: str("prepare 返回的 migration-state.json 绝对路径", { maxLength: 4096, pattern: "\\S" }),
          confirm: str("prepare 返回的 acceptance hash", {
            pattern: "^sha256:[a-f0-9]{64}$",
          }),
        } : {}),
      },
    },
  }])),
  pipeline:{
    'analysis-read':{description:'只读核验已提交日报快照并按完整 JSON 信封的 UTF-8 字节预算分页；正文与分片范围分开，证据引用按需读取；handoff 可选 compact 投影。',input:{type:'object',additionalProperties:false,
      required:['run_id','report_date'],properties:{run_id:{type:'string',minLength:1,maxLength:256,description:'本次已提交日报的 run_id'},
        report_date:{type:'string',pattern:'^\\d{4}-\\d{2}-\\d{2}$',description:'日报回执中的实际日期，YYYY-MM-DD'},
        section:{enum:['content','evidence','handoff'],description:'handoff 为单片 v2 完整记录分页；content 为原分析输入（默认）；evidence 为按需来源引用'},
        projection:{enum:['full','compact'],description:'仅 handoff 生效。compact 把正文截断到 800 个 Unicode 码点并给出 text_chars/text_truncated，收件人聚合为 to_count/cc_count/principal_in_to/前 3 个地址，附件只留 id/文件名/类型/大小/可用性与读取方式；不影响游标、字节预算与 run 身份。content 或 evidence 传入返回 INVALID_ARGUMENT'},
        max_bytes:{type:'integer',minimum:512,maximum:65536,description:'完整 JSON 信封及末尾换行的 UTF-8 字节上限，默认 content/evidence 16384、handoff 32768'},
        cursor:{type:['string','null'],maxLength:16384,description:'上页 next_cursor；截断时重用该页输入 cursor 并缩小预算'}}}},
    'analysis-submit':{description:'提交本 run 的分析 v2。可提交完整 analysis 或由 CLI 组装的 semantic；均校验原顺序、证据与背景身份，并返回限定候选的知识捕获上下文。',
      input:{type:'object',additionalProperties:false,required:['run_id'],oneOf:[{required:['analysis']},{required:['semantic']}],
        properties:{run_id:{type:'string',minLength:1,maxLength:256},
        analysis:ANALYSIS_V2_SCHEMA,semantic:DAILY_ANALYSIS_SEMANTIC_SCHEMA,read_receipts:{type:'array',maxItems:64,items:{type:'string',minLength:1,maxLength:16384}},
        evidence_session:{type:'string',minLength:1,maxLength:16384,description:'pipeline evidence-open 返回的 evidence_session_ref；只从会话解析回执，不暴露签名原文'},
        receipt_refs:{type:'array',maxItems:64,items:{type:'string',pattern:'^der_[A-Za-z0-9_-]{22}$'},description:'会话中的回执句柄，最多 64 个；与 read_receipts 合并校验'},
        shard_results:{type:'array',maxItems:8,items:{type:'object',additionalProperties:false,required:['shard_id','input_hash','message_ids','summary'],
          properties:{shard_id:{type:'string'},input_hash:{type:'string'},message_ids:{type:'array',items:{type:'string'}},summary:{type:'string',maxLength:16000}}}}},
        dependentRequired:{receipt_refs:['evidence_session']}}},
    'context-read':{description:'读取本 run 已声明的任务/知识候选续页。先使用本次 analysis_context；只有 coverage 截断且需要更多背景时续取，cursor 绑定当前身份，不会扩大检索范围或修改对象。',input:{type:'object',additionalProperties:false,
      required:['run_id','section'],properties:{run_id:{type:'string',minLength:1,maxLength:256},
        section:{enum:['tasks','local_knowledge']},cursor:{type:['string','null'],maxLength:16384}}}},
    'evidence-read':{description:'续读本 run 被截断的本地邮件正文，返回签名 read_receipt。offset/max_chars 使用 Unicode 码点，最多 20000 字符；只读取当前快照关联的本地正文，不访问邮件服务器。',input:{type:'object',additionalProperties:false,
      required:['run_id','message_id'],properties:{run_id:{type:'string',minLength:1,maxLength:256},message_id:{type:'string',minLength:1,maxLength:998},
        offset:{type:'integer',minimum:0},max_chars:{type:'integer',minimum:1,maximum:20000},
        evidence_session:{type:'string',minLength:1,maxLength:16384,description:'选填 session 句柄；给出时把签名回执存入会话，结果只返回 receipt_ref'}}}},
    'run-session':{description:'本 run 的运行状态真源：open 幂等创建并签发 run_session_token；claim 按 stage（start/submit/deploy/verify）认领唯一一次动作并计入尝试预算；settle 用 outcome（ok/rejected/failed/sent_unverified）记录该动作结果，其中 sent_unverified 仅用于 deploy；state 只读返回当前阶段与尝试预算。状态文件绑定 run 指纹与本地 principal；open 校验简报，claim/settle/state 只按 token 解出的 run 绑定校验，不再比对简报。',input:{type:'object',additionalProperties:false,
      required:['action'],properties:{
        action:{enum:['open','claim','settle','state'],description:'open 创建/加载并签发 token；claim 认领一次动作；settle 记录动作结果；state 只读，不写盘、不访问邮箱数据库'},
        run_id:{type:'string',minLength:1,maxLength:256,description:'open/state 必填；claim/settle 从 token 解出 run'},
        report_date:{type:'string',pattern:'^\\d{4}-\\d{2}-\\d{2}$',description:'open 必填：本次日报的实际日期 YYYY-MM-DD'},
        run_session_token:{type:'string',minLength:1,maxLength:16384,description:'open 返回的 handle；claim/settle 必填，state 选填'},
        stage:{enum:['start','submit','deploy','verify'],description:'claim 必填；settle 只接受 submit/deploy/verify'},
        input_hash:{type:'string',pattern:'^(?:sha256:)?[a-f0-9]{64}$',description:'claim submit 必填：本次分析请求的摘要，用于拒绝同一输入重复提交'},
        outcome:{enum:['ok','rejected','failed','sent_unverified'],description:'settle 必填：rejected 仅用于 submit 的可修正校验失败；sent_unverified 仅用于 deploy，表示服务端已接受但回读不完整'},
        error_code:{type:'string',pattern:'^[A-Z][A-Z0-9_]{1,63}$',description:'settle 选填，保留字段：接受并校验格式，但当前不写入状态文件'}},
      allOf:[{if:{properties:{action:{const:'open'}},required:['action']},then:{required:['run_id','report_date']}},
        {if:{properties:{action:{const:'claim'}},required:['action']},then:{required:['run_session_token','stage']}},
        {if:{properties:{action:{const:'claim'},stage:{const:'submit'}},required:['action','stage']},then:{required:['input_hash']}},
        {if:{properties:{action:{const:'settle'}},required:['action']},then:{required:['run_session_token','stage','outcome']}},
        {if:{properties:{action:{const:'state'}},required:['action']},then:{required:['run_id']}}]}},
    'evidence-open':{description:'幂等创建或加载本 run 的证据会话，并记录 analysis_started。签名回执留在会话文件中，Agent 只持有短句柄；重复调用返回同一 handle。',input:{type:'object',additionalProperties:false,
      required:['run_id','report_date'],properties:{run_id:{type:'string',minLength:1,maxLength:256},
        report_date:{type:'string',pattern:'^\\d{4}-\\d{2}-\\d{2}$',description:'本次日报的实际日期，YYYY-MM-DD'}}}},
  },
  attachment: {
    text:{description:'只读分页读取附件正文；给定 run_id 时返回绑定该 run 的签名读取回执，未给时返回普通文本',input:{
      type:'object',additionalProperties:false,required:['attachment_id'],properties:{
        attachment_id:{type:'integer',minimum:1},run_id:{type:'string',minLength:1,maxLength:256},
        evidence_session:{type:'string',minLength:1,maxLength:16384,description:'选填 session 句柄；给出时把签名回执存入会话，结果只返回 receipt_ref'},
        offset:{type:'integer',minimum:0},pages:{type:'string',pattern:'^[0-9]+(-[0-9]+)?$',description:'PDF 页码或闭区间，例如 35-52；仅与 local_parse 一起使用'},max_chars:{type:'integer',minimum:1,maximum:20000,description:'单次返回的 Unicode 码点上限，默认 8000；本地 PDF 全文按 next_offset 续读'},
        local_parse:{type:'boolean',description:'只读解析本地 XLSX、DOCX、PPTX 或 PDF，不下载、不写库；PDF 需要 pdftotext。与 run_id 同用时，回执只证明读取时原件；无法安全打开原件的平台返回 ATTACHMENT_LOCAL_PARSE_UNSUPPORTED'}},
      dependentRequired:{evidence_session:['run_id']}}},
    import: {
      group: "data",
      description: "把调用方明确给出的一个本地文件导入为 workspace 资源（rs_），之后可被草稿 attachments 直接引用",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["request_id", "actor", "path"],
        properties: {
          request_id: str("幂等请求 ID：以 req_ 开头，后接 8-128 位字母、数字、连字符或下划线。同一 ID + 同一内容返回同一资源，不同内容报 IDEMPOTENCY_CONFLICT", { pattern: IDEMPOTENCY_KEY_PATTERN }),
          actor: str("导入行为的审计身份，例如 agent:compose", { minLength: 1, maxLength: 128, pattern: "\\S" }),
          path: str("调用方明确给出的本地文件绝对路径；不会扫描目录", { minLength: 1, maxLength: 4096, pattern: "\\S" }),
          filename: str("收件人看到的文件名；缺省用原 basename。分隔符会被替换，不按路径解释", { maxLength: 255 }),
          sensitivity: { enum: ["normal", "confidential", "restricted"], description: "最低资源敏感级，缺省 normal。已存在的资源级别较低时返回 ATTACHMENT_SENSITIVITY_CONFLICT，成功回执返回实际级别" },
        },
      },
      examples: [
        {
          note: "导入本地 PDF 后即可在 draft create 的 attachments 里引用返回的 rs_",
          input: {
            request_id: "req_drtfwefwc2lvzp4sshbnkt67x4",
            actor: "agent:compose",
            path: "/Users/me/Documents/合同 扫描件.pdf",
            sensitivity: "confidential",
          },
        },
      ],
    },
  },
  query: Object.fromEntries(
    Object.entries(MAIL_QUERY_COMMANDS).map(([subcommand, definition]) => [
      subcommand,
      {
        group: "data",
        description: definition.summary,
        input: mailQueryInputSchema(subcommand),
        examples: [],
      },
    ]),
  ),
  draft: {
    prepare: {
      group: "data",
      description: "一次性完成收件人解析、本地附件导入与草稿创建；同一 request_id 重跑是幂等重放",
      input: draftCreate({
        properties: { attachments: preparableAttachments },
      }),
      examples: [
        {
          note: "带本地附件准备草稿。同一 request_id 重跑不会重复导入，也不会建第二个草稿",
          input: {
            request_id: "req_drtfwefwc2lvzp4sshbnkt67x4",
            actor: "demo.sender@example.com",
            to: ["示例收件人"],
            subject: "评审结论",
            html_body: "<p>示例收件人，你好：</p><p>评审结论见附件。</p>",
            attachments: ["/Users/me/Documents/评审结论.pdf"],
          },
        },
      ],
    },
    "prepare-template": {
      group: "data",
      description: "从 Markdown、纯文本或 HTML 源文件渲染指定模板并创建单封草稿；可一次完成 UI 批准预览",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["template_id", "input", "to"],
        properties: {
          template_id: str("模板 ID", { pattern: "^[a-z][a-z0-9-]{0,63}$" }),
          input: str("Markdown、纯文本或 HTML 源文件的绝对路径；传 - 时从标准输入读取", { minLength: 1, maxLength: 4096 }),
          format: { enum: ["markdown", "text", "html"], description: "源格式；省略时按文件扩展名识别" },
          to: recipientList,
          cc: recipientList,
          bcc: recipientList,
          subject: str("邮件主题；new 模式必填，reply/threaded-forward 可省略以继承原主题", { maxLength: 998 }),
          actor: str("发件身份标识；省略时使用本机 identity 的邮箱", { maxLength: 128 }),
          mode: modeEnum,
          reply_to_api_mid: str("回复目标原邮件 Coremail api_mid", { maxLength: 998 }),
          attachments: preparableAttachments,
          preview: { type: "boolean", description: "创建草稿后立即生成 UI 批准请求；仍不会发送" },
          request_id: reqId,
        },
      },
      examples: [
        {
          note: "把 Markdown 渲染为办公邮件并在一次调用中准备 UI 批准",
          input: {
            template_id: "bank-office",
            input: "/Users/me/Documents/reply.md",
            to: ["示例收件人 <demo.contact@example.com>"],
            subject: "事项确认",
            preview: true,
          },
        },
      ],
    },
    create: {
      group: "data",
      description: "创建本地邮件草稿（线程回复/转发须绑定 reply_to_api_mid）",
      input: draftCreate(),
      examples: [
        {
          note: "线程回复（省略 subject：自动继承原邮件主题并补 Re: 前缀，这是推荐写法）",
          input: {
            request_id: "req_drtfwefwc2lvzp4sshbnkt67x4",
            actor: "demo.sender@example.com",
            to: ["示例收件人 <demo.contact@example.com>"],
            html_body: "<p>示例收件人，你好：</p><p>已审阅《项目-工作说明书》，同意。</p><p>示例发件人</p>",
            mode: "reply",
            reply_to_api_mid: "2:1demoReplyTargetMid00000000000000000000",
          },
        },
        {
          note: "线程转发（省略 subject：自动继承原邮件主题并补 转发： 前缀）",
          input: {
            request_id: "req_drtfwefwc2lvzp4sshbnkt67x4",
            actor: "demo.sender@example.com",
            to: ["示例收件人 <demo.contact@example.com>"],
            html_body: "<p>示例收件人，你好：</p><p>已审阅《项目-工作说明书》，同意。</p><p>示例发件人</p>",
            mode: "threaded-forward",
            reply_to_api_mid: "2:1demoReplyTargetMid00000000000000000000",
          },
        },
      ],
    },
    revise: {
      group: "data",
      description: "为既有草稿追加剧新版本（须带 expected_revision_id）",
      input: draftCreate({
        required: ["expected_revision_id"],
        properties: {
          expected_revision_id: str("当前修订 ID（dv_ 前缀），必须与草稿最新修订一致", { pattern: "^dv_" }),
        },
      }),
      examples: [
        {
          note: "追加修订（重发确认前必须先重新预览）",
          input: {
            request_id: "req_drtfwefwc2lvzp4sshbnkt67x4",
            actor: "demo.sender@example.com",
            expected_revision_id: "dv_2s5rlrzrgm6zknrbz7hzty5i5q",
            to: ["示例收件人 <demo.contact@example.com>"],
            subject: "Re: 【请审核】一站式可观测平台二期项目-工作说明书",
            html_body: "<p>示例收件人，你好：</p><p>已审阅，同意。</p>",
            mode: "reply",
            reply_to_api_mid: "2:1demoReplyTargetMid00000000000000000000",
          },
        },
      ],
    },
    preview: {
      group: "data",
      description: "生成安全预览与持久化审批请求；返回 review_url（一次性受保护审批页）与 deep_link（zy-mail://draft/<id>/approve）。用户须在原生 App 或受保护审批页批准，不签发发送凭据",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["draft_id", "actor"],
        properties: {
          draft_id: str("草稿公开 ID（dr_ 前缀）", { pattern: "^dr_" }),
          actor: str("与创建时一致的发件身份", { maxLength: 128 }),
          request_id: str("批准请求幂等键；省略时生成，同键重放不延长有效期", { pattern: IDEMPOTENCY_KEY_PATTERN }),
        },
      },
      examples: [
        { note: "预览", input: { draft_id: "dr_rjlcrz2qdoxte66v4wxovo6gtu", actor: "demo.sender@example.com" } },
      ],
    },
    send: {
      group: "data",
      description: "消费 UI 已批准的持久化请求并通过共享投递链发送、回读验证。使用 `zy-mail draft send <draft_id> --actor <actor> --approval-request <approval_request_id> --request-id <request_id>`；批准请求 ID 仅为定位符，令牌或布尔参数不能授予发送权限。若 mode=reply 草稿在未发出前命中云端原邮件已删除（DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE）且本地缓存存在原件，会自动追加无损 mode=new 修订并返回 PREVIEW_DRAFT，须重新预览并在 UI 批准后方可发送。",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["draft_id", "actor", "approval_request_id", "request_id"],
        properties: {
          draft_id: str("草稿公开 ID（dr_ 前缀）", { pattern: "^dr_" }),
          actor: str("与创建时一致的发件身份", { maxLength: 128 }),
          approval_request_id: str("preview 返回且已在 UI 批准的请求 ID", { pattern: IDEMPOTENCY_KEY_PATTERN }),
          request_id: str("稳定的投递幂等键；重放沿用此键，结果未知时禁止换键重发", { pattern: IDEMPOTENCY_KEY_PATTERN }),
        },
      },
      examples: [
        { note: "UI 批准后投递", input: { draft_id: "dr_rjlcrz2qdoxte66v4wxovo6gtu", actor: "demo.sender@example.com", approval_request_id: "req_approval_example", request_id: "req_delivery_example" } },
      ],
    },
    cancel: {
      group: "data",
      description: "软取消本地草稿并追加 cancelled 审计事件（发送中的草稿不可取消）",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["draft_id", "actor"],
        properties: {
          draft_id: str("草稿公开 ID（dr_ 前缀）", { pattern: "^dr_" }),
          actor: str("发起取消的身份标识", { maxLength: 128 }),
          reason: str("取消原因（可选，≤200 字符）", { maxLength: 200 }),
        },
      },
      examples: [
        { note: "取消草稿", input: { draft_id: "dr_rjlcrz2qdoxte66v4wxovo6gtu", actor: "demo.sender@example.com", reason: "不再需要" } },
      ],
    },
    list: {
      group: "data",
      description: "列出草稿摘要，按更新时间倒序。after 为上一页最后一个 draft_id，用于续页。",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          status: { enum: DRAFT_STATUSES, description: "按状态精确过滤" },
          limit: draftPageLimit,
          after: str("续页游标：上一页最后一个 draft_id", { pattern: DRAFT_ID_PATTERN, maxLength: 64 }),
        },
      },
      examples: [{ note: "只看等待确认的草稿", input: { status: "awaiting_confirmation" } }],
    },
    show: {
      group: "data",
      description: "读取完整草稿，含当前修订、投递状态与批准绑定情况。",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["draft_id"],
        properties: {
          draft_id: str("草稿 ID（dr_ 前缀）", { pattern: DRAFT_ID_PATTERN, maxLength: 64 }),
        },
      },
      examples: [{ note: "读取一个草稿", input: { draft_id: "dr_rjlcrz2qdoxte66v4wxovo6gtu" } }],
    },
    revision: {
      group: "data",
      description: "读取某个历史修订的完整内容。审计“当时到底发了什么”时读它，而不是猜当前修订。",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["revision_id"],
        properties: {
          revision_id: str("草稿修订 ID（dv_ 前缀）", { pattern: DRAFT_REVISION_ID_PATTERN, maxLength: 64 }),
        },
      },
      examples: [{ note: "读取一次历史修订", input: { revision_id: "dv_rjlcrz2qdoxte66v4wxovo6gtu" } }],
    },
    events: {
      group: "data",
      description: "列出草稿审计事件，回答“这个草稿经历了什么、什么时候、被谁批准的”。",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["draft_id"],
        properties: {
          draft_id: str("草稿 ID（dr_ 前缀）", { pattern: DRAFT_ID_PATTERN, maxLength: 64 }),
          limit: draftPageLimit,
          after: str("续页游标：上一页最后一个 event_id", { pattern: DRAFT_EVENT_ID_PATTERN, maxLength: 64 }),
        },
      },
      examples: [{ note: "读一个草稿的审计事件", input: { draft_id: "dr_rjlcrz2qdoxte66v4wxovo6gtu", limit: 20 } }],
    },
  },
  send: {
    create: {
      group: "data",
      description: "send-request-v1：直接发送请求（--input <request.json>）",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["to"],
        properties: {
          to: recipientList,
          cc: recipientList,
          bcc: recipientList,
          subject: str("邮件主题。mode 为 reply/threaded-forward（或带 replyTo）时可省略：自动取原邮件主题并只补 Re:/转发： 前缀；省略比手写更安全", { maxLength: 998 }),
          html: str("HTML 正文", { maxLength: 1_000_000 }),
          body: str("纯文本正文（无 html 时自动包裹为 <p>）", { maxLength: 1_000_000 }),
          attachments: sendAttachments,
          replyTo: str("回复目标 Coremail api_mid（reply/threaded-forward 必填）", { maxLength: 998 }),
          reply_to: str("replyTo 的别名，二者不可同时出现", { maxLength: 998 }),
          mode: modeEnum,
        },
      },
      examples: [
        { note: "线程回复（省略 subject：自动继承原邮件主题）", input: { to: ["示例收件人 <demo.contact@example.com>"], html: "<p>已审阅，同意。</p>", mode: "reply", replyTo: "2:1demoReplyTargetMid00000000000000000000" } },
      ],
    },
  },
  recall: {
    create: {
      group: "data",
      description: "recall --preview --input <request.json> 的本地已发邮件选择器。用户须在返回的 review_url（原生 App 或受保护审批页）批准，执行参数见 recall --help。",
      input: {
        type: "object",
        additionalProperties: false,
        oneOf: ["mid", "id", "emailId", "email_id"].map((field) => ({ required: [field] })),
        properties: {
          mid: str("Coremail 邮件 ID（可带 1: 前缀）", { maxLength: 998 }),
          id: { type: "integer", minimum: 1, description: "本地邮件数据库 ID（须为已发送邮件）" },
          emailId: { type: "integer", minimum: 1 },
          email_id: { type: "integer", minimum: 1 },
          mboxa: str("邮箱目录上下文", { maxLength: 998 }),
        },
      },
      examples: [
        { note: "按本地已发邮件 ID 预览", input: { email_id: 7396, mboxa: "" } },
        { note: "按唯一的本地 Coremail MID 预览", input: { mid: "1:example-sent-mid" } },
      ],
    },
  },
  topic: {
    list: {
      group: "data",
      description: "列出上下文。kind 与 status 精确过滤，query 对标题/摘要做子串检索；after 为上一页最后一个 ctx_id，用于续页。",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          kind: { enum: ["project", "topic"], description: "按类型过滤" },
          status: { enum: ["active", "archived"], description: "按状态过滤" },
          query: str("标题/摘要子串检索", { maxLength: 200 }),
          after: str("续页游标：上一页最后一个 ctx_id", { pattern: CONTEXT_ID_PATTERN, maxLength: 64 }),
          limit: { type: "integer", minimum: 1, maximum: 200, default: 50, description: "返回条数上限（1-200，缺省 50）" },
        },
      },
      examples: [{ note: "只看活跃项目", input: { kind: "project", status: "active" } }],
    },
    show: {
      group: "data",
      description: "读取单个上下文，含其链接目标与当前版本号。版本号是 revise/link/unlink 的 expected_version。",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["context_id"],
        properties: {
          context_id: str("上下文 ID（ctx_ 前缀）", { pattern: CONTEXT_ID_PATTERN, maxLength: 64 }),
        },
      },
      examples: [{ note: "读取一个目录上下文", input: { context_id: "ctx_aaaaaaaaaaaaaaaaaaaaaaaaaa" } }],
    },
    timeline: {
      group: "data",
      description: "按时间顺序读取某个上下文的事件流，用于回答“这个结论是什么时候、因为什么定下来的”。",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["context_id"],
        properties: {
          context_id: str("上下文 ID（ctx_ 前缀）", { pattern: CONTEXT_ID_PATTERN, maxLength: 64 }),
          after: str("续页游标：上一页最后一个事件 ID", { pattern: EVENT_ID_PATTERN, maxLength: 64 }),
          limit: { type: "integer", minimum: 1, maximum: 200, default: 50, description: "返回条数上限（1-200，缺省 50）" },
        },
      },
      examples: [{ note: "读取最近 10 条事件", input: { context_id: "ctx_aaaaaaaaaaaaaaaaaaaaaaaaaa", limit: 10 } }],
    },
    create: {
      group: "data",
      description: `创建项目或主题上下文（ctx_id 由 CLI 生成）。请求文件字段：${TOPIC_INPUT_CONTRACTS.create.allowed.join(", ")}。`,
      input: {
        type: "object",
        additionalProperties: false,
        required: ["request_id", "actor", "kind", "title"],
        properties: {
          request_id: reqId,
          actor: str("发起者标识（如 agent:codex）", { maxLength: 128 }),
          kind: { enum: ["project", "topic"], description: "project 为项目，topic 为主题或目录" },
          title: str("上下文标题", { maxLength: 200 }),
          summary: str("上下文摘要", { maxLength: 20_000 }),
          reason: str("创建原因（写入不可变时间线）", { maxLength: 1_000 }),
        },
      },
      examples: [
        {
          note: "创建一个承载本地槽位条目的目录上下文",
          input: {
            request_id: "req_drtfwefwc2lvzp4sshbnkt67x4",
            actor: "agent:codex",
            kind: "topic",
            title: "本地语义槽位目录",
            summary: "收件人群、角色、口径等可复用事实的目录，每条事实是一个 knowledge 条目",
            reason: "固化本地常识，避免每次任务重新推导",
          },
        },
      ],
    },
    revise: {
      group: "data",
      description: `追加上下文修订（至少一个被改字段）。请求文件字段：${TOPIC_INPUT_CONTRACTS.revise.allowed.join(", ")}；context_id 只来自位置参数，写进请求文件会被当作未知字段拒绝。`,
      input: {
        type: "object",
        additionalProperties: false,
        required: ["request_id", "actor", "expected_version"],
        anyOf: [{ required: ["title"] }, { required: ["summary"] }, { required: ["status"] }],
        properties: {
          request_id: reqId,
          actor: str("发起者标识", { maxLength: 128 }),
          expected_version: positiveVersion,
          title: str("新标题", { maxLength: 200 }),
          summary: str("新摘要", { maxLength: 20_000 }),
          status: { enum: ["active", "archived"] },
          reason: str("修订原因", { maxLength: 1_000 }),
        },
      },
      examples: [
        {
          note: "修订摘要（expected_version 取 topic show 回执的 context.version）",
          input: {
            request_id: "req_drtfwefwc2lvzp4sshbnkt67x4",
            actor: "agent:codex",
            expected_version: 1,
            summary: "新增收件人群槽位：某部门四位组长",
            reason: "补充槽位",
          },
        },
      ],
    },
    link: {
      group: "data",
      description: `把 Situation 或 Knowledge 条目挂到上下文（幂等）。请求文件字段：${TOPIC_INPUT_CONTRACTS.link.allowed.join(", ")}；context_id 由位置参数给出，不要写进请求文件。`,
      input: {
        type: "object",
        additionalProperties: false,
        required: ["request_id", "actor", "expected_version", "target"],
        properties: {
          request_id: reqId,
          actor: str("发起者标识", { maxLength: 128 }),
          expected_version: positiveVersion,
          target: topicTarget,
          reason: str("关联原因", { maxLength: 1_000 }),
        },
      },
      examples: [
        {
          note: "把知识条目挂到目录上下文：zy-mail topic link ctx_… --input link.json",
          input: {
            request_id: "req_drtfwefwc2lvzp4sshbnkt67x4",
            actor: "agent:codex",
            expected_version: 1,
            target: { type: "knowledge", id: "kn_aaaaaaaaaaaaaaaaaaaaaaaaaa" },
            reason: "挂载收件人群槽位",
          },
        },
      ],
    },
    unlink: {
      group: "data",
      description: `解除上下文与 Situation/Knowledge 条目的关联。请求文件字段与 link 相同（${TOPIC_INPUT_CONTRACTS.unlink.allowed.join(", ")}）；context_id 由位置参数给出。`,
      input: {
        type: "object",
        additionalProperties: false,
        required: ["request_id", "actor", "expected_version", "target"],
        properties: {
          request_id: reqId,
          actor: str("发起者标识", { maxLength: 128 }),
          expected_version: positiveVersion,
          target: topicTarget,
          reason: str("解除原因", { maxLength: 1_000 }),
        },
      },
      examples: [
        {
          note: "解除关联",
          input: {
            request_id: "req_drtfwefwc2lvzp4sshbnkt67x4",
            actor: "agent:codex",
            expected_version: 2,
            target: { type: "knowledge", id: "kn_aaaaaaaaaaaaaaaaaaaaaaaaaa" },
            reason: "槽位已迁移到新的目录",
          },
        },
      ],
    },
  },
  knowledge: {
    // The four tools publish the bundled V2 registry verbatim. A second
    // hand-written copy here is not redundancy, it is a second contract: it
    // already had drifted from what the CLI actually validates against
    // (`purpose: "dedupe"` against the registry's `"deduplicate"`, no `status`,
    // `tags`, `cursor` or `max_chars`), so an Agent composing from the
    // published schema was refused by the command it just read.
    search: {
      group: "data",
      description: "zy-mail knowledge search：按范围与查询召回当前版本的知识条目。旧版专有词不会命中当前知识。",
      input: bundleKnowledgeSchema("search"),
      examples: [{ note: "召回已有结论", input: { scope_id: "personal", query: "部署窗口", purpose: "recall" } }],
    },
    read: {
      group: "data",
      description: "zy-mail knowledge read：按条目或修订 ID 按需展开正文与引用。",
      input: bundleKnowledgeSchema("read"),
      examples: [
        {
          note: "读取一条结论的正文",
          input: { scope_id: "personal", items: [{ entry_id: "kn_aaaaaaaaaaaaaaaaaaaaaaaaaa", view: "document" }] },
        },
      ],
    },
    write: {
      group: "data",
      description: "zy-mail knowledge write：原子写入知识。commands 为空数组或整体被拒都不会产生部分写入；单条失败在回执的 results 中报告。",
      input: bundleKnowledgeSchema("write"),
      examples: [
        {
          note: "新建一条已获人类 UI 单命令维护 grant 的结论（示例 token 需替换）",
          input: {
            commands: [{
              request_id: "req_drtfwefwc2lvzp4sshbnkt67x4",
              scope_id: "personal",
              action: "create",
              title: "部署窗口",
              claim: "发布只在工作日进行",
              document: { schema_version: 1, blocks: [{ id: "bk_1", kind: "paragraph", text: "发布流程说明", citation_ids: [] }] },
              citations: [],
              kind: "rule",
              sensitivity: "normal",
              capture_context: { mode: "explicit_agent", maintenance_grant_ref: "copy-protected-human-ui-grant" },
            }],
          },
        },
      ],
    },
    "write-confirmed": {
      group: "data",
      description: "用户在聊天中明确授权具体单条知识操作后执行；CLI 信任本机 Agent 的确认声明，不独立验证聊天身份。输入与 write 相同，但仅允许一条命令、capture_context 只能为 {mode: explicit_agent}，不得携带 grant。",
      input: confirmedKnowledgeWriteSchema(),
    },
    projection: {
      group: "data",
      description: "只读查询知识当前修订的 Hindsight 投影状态；状态来自本地上次观测，不发起网络请求。",
      input: { type: "object", additionalProperties: false, required: ["entry_id"], properties: {
        entry_id: { type: "string", description: "通过 --entry 传入知识条目 ID" },
      } },
    },
    operation: {
      group: "data",
      description: "zy-mail knowledge operation：查询一次写入的操作回执。未知外部效果只核对，不重发。",
      input: bundleKnowledgeSchema("operation"),
      examples: [{ note: "核对一次写入", input: { operation_id: "op_abcdefghijklmnopqrstuvwxyz" } }],
    },
  },
  context: {
    bundle: {
      group: "data",
      description: "zy-mail context bundle：一步聚合并限长返回邮件、线程或主题关联的增量正文摘要、预处理线索（回复状态/期限冲突/待办与附件分诊）、行动项、附件状态（含 raw_only 本地解析引导）与本地知识（纯只读，支持总字节预算裁剪）。",
      input: {
        type: "object",
        additionalProperties: false,
        oneOf: [
          { required: ["email"] },
          { required: ["thread"] },
          { required: ["topic"] },
        ],
        properties: {
          email: { type: "integer", minimum: 1, description: "通过 --email 传入本地正整数邮件 ID" },
          thread: { type: "string", minLength: 1, maxLength: 512, description: "通过 --thread 传入规范 thread_id" },
          topic: { type: "string", minLength: 1, maxLength: 200, description: "通过 --topic 传入上下文 ID（ctx_）或主题关键词" },
          max_emails: { type: "integer", minimum: 1, maximum: 30, default: 10, description: "通过 --max-emails 限制最多返回的线程邮件封数（默认 10）" },
          max_chars: { type: "integer", minimum: 200, maximum: 20000, default: 3000, description: "通过 --max-chars 限制每封正文最大 Unicode 字符数（默认 3000）" },
          max_bytes: { type: "integer", minimum: 2048, maximum: 65536, default: 32768, description: "通过 --max-bytes 限制返回 JSON 的 UTF-8 总字节预算（默认 32768，超限时按优先级降级历史正文与次要元数据）" },
          include_attachments: { type: "boolean", default: true, description: "通过 --include-attachments / --no-attachments 控制是否包含附件清单" },
          include_knowledge: { type: "boolean", default: true, description: "通过 --include-knowledge / --no-knowledge 控制是否包含关联本地知识摘要" },
        },
      },
      examples: [
        { note: "按邮件 ID 一步读取线程上下文包（含字节预算）", input: { email: 42, max_emails: 10, max_chars: 3000, max_bytes: 32768 } },
        { note: "按主题上下文 ID 聚合（省略附件与知识）", input: { topic: "ctx_aaaaaaaaaaaaaaaaaaaaaaaaaa", include_attachments: false, include_knowledge: false } },
      ],
    },
    pack: {
      group: "data",
      description: "zy-mail context pack：按显式 email_id、thread_id、situation_id、context_id 或 knowledge_entry_ids 生成上下文包（--input <request.json>）。",
      input: {
        type: "object",
        additionalProperties: false,
        anyOf: [
          { required: ["email_id"] },
          { required: ["thread_id"] },
          { required: ["situation_id"] },
          { required: ["context_id"] },
          { required: ["knowledge_entry_ids"] },
        ],
        properties: {
          email_id: { type: "integer", minimum: 1, description: "显式邮件 ID" },
          thread_id: { type: "string", minLength: 1, maxLength: 512, description: "显式线程 ID" },
          situation_id: str("显式 Situation ID（sit_ 前缀）", { pattern: "^sit_[a-z2-7]{26}$" }),
          context_id: str("显式 Context ID（ctx_ 前缀）", { pattern: CONTEXT_ID_PATTERN }),
          knowledge_entry_ids: {
            type: "array",
            maxItems: 20,
            items: str("显式知识条目 ID（kn_ 前缀）", { pattern: "^kn_[a-z2-7]{26}$" }),
          },
          principal: {
            type: "object",
            additionalProperties: false,
            required: ["principal_id", "scopes", "clearance"],
            properties: {
              principal_id: str("调用方身份 ID", { maxLength: 128 }),
              scopes: { type: "array", minItems: 1, items: str("授权 scope_id", { maxLength: 128 }) },
              clearance: { enum: ["normal", "sensitive", "restricted"] },
              capabilities: { type: "array", items: str("能力标识", { maxLength: 128 }) },
            },
          },
          scope_id: str("知识作用域 ID", { minLength: 1, maxLength: 128 }),
          include_attachments: { type: "boolean", default: false },
          max_chars: { type: "integer", minimum: 1, maximum: 20000, default: 8000 },
          max_emails: { type: "integer", minimum: 1, maximum: 100, default: 20 },
          max_chars_total: { type: "integer", minimum: 1, maximum: 200000, default: 32000 },
          max_knowledge_entries: { type: "integer", minimum: 1, maximum: 20, default: 10 },
          max_knowledge_chars: { type: "integer", minimum: 1, maximum: 200000, default: 32000 },
        },
      },
      examples: [
        { note: "按邮件 ID 与 Situation ID 生成上下文包", input: { email_id: 42, situation_id: "sit_aaaaaaaaaaaaaaaaaaaaaaaaaa" } },
      ],
    },
  },
};

export function schemaForCommand(command) {
  const entry = COMMAND_CATALOG.find((item) => item.name === command);
  if (!entry) return undefined;
  const sub = Object.keys(schemas[command] || {});
  if (sub.length === 0 && !MAIL_QUERY_COMMANDS[command]) {
    return {
      name: command,
      group: entry.group,
      description: entry.description,
      available: [],
      schema_available: false,
    };
  }
  return {
    name: command,
    group: entry.group,
    description: entry.description,
    available: sub,
    schema_available: sub.length > 0,
  };
}

export function schemaForSubcommand(command, subcommand) {
  const action = schemas[command]?.[subcommand];
  if (!action) return undefined;
  const entry = COMMAND_CATALOG.find((item) => item.name === command);
  return {
    name: command,
    subcommand,
    group: entry?.group || "data",
    description: action.description,
    input_schema: action.input,
    examples: action.examples || [],
  };
}

export function schemaIndex() {
  return Object.fromEntries(
    Object.entries(schemas).map(([command, actions]) => [
      command,
      {
        group: COMMAND_CATALOG.find((item) => item.name === command)?.group || "data",
        description: COMMAND_CATALOG.find((item) => item.name === command)?.description || "",
        subcommands: Object.keys(actions),
      },
    ]),
  );
}

/**
 * 已发布输入契约的入口清单（`<command> <subcommand>`）。
 * `SCHEMA_UNAVAILABLE` 回执带上它，Agent 就能改查一个真实存在的契约，
 * 而不是继续猜字段。
 */
export function introspectionEntries() {
  return Object.entries(schemas).flatMap(([command, actions]) => Object.keys(actions).map((subcommand) => `${command} ${subcommand}`));
}
