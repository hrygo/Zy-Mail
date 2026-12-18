import { IDEMPOTENCY_KEY_PATTERN_SOURCE } from "../workspace/ids.js";

// Single source of truth for the `zy-mail query` contract.
//
// The argv specs drive strict parsing in scripts/pipeline/query-emails.js; the
// JSON Schemas are published through `zy-mail schema`. Keeping both next to
// each other is what stops "documented
// flags", "accepted flags" and "advertised to the model" from drifting apart.

// flag → published schema property. One table, because three things derive
// from it: the JSON Schema property name, the argv spec's `opts` key (what the
// service layer reads), and therefore the cursor identity. A flag missing here
// is a flag the model cannot use.
const PROPERTY_NAMES = Object.freeze({
  "--keyword": "keyword",
  "--keyword-mode": "keyword_mode",
  "--from": "from",
  "--to": "to",
  "--since": "since",
  "--until": "until",
  "--level": "level",
  "--has-action": "has_action",
  "--read-status": "read_status",
  "--has-attachment": "has_attachment",
  "--triage-state": "triage_state",
  "--reply-status": "reply_status",
  "--fields": "fields",
  "--include-body": "include_body",
  "--include-attachments": "include_attachments",
  "--direction": "direction",
  "--limit": "limit",
  "--cursor": "cursor",
  "--paginate": "paginate",
  "--total": "total",
  "--max-chars": "max_chars",
  "--full": "full",
  "--status": "status",
  "--priority": "priority",
  "--id": "email_id",
  "--name": "name",
  "--q": "q",
  "--all": "all",
  "--remote": "remote",
  "--request-id": "request_id",
  "--draft-id": "draft_id",
  "--reconcile": "reconcile",
  "--replied-only": "replied_only",
});

const camel = (name) => name.replace(/_([a-z])/g, (_, char) => char.toUpperCase());

// A filter narrows the result set unless it only shapes the response. The
// default is deliberately "predicate": a new filter then joins the cursor
// identity and the thread filter set on its own, instead of being accepted by
// argv and silently ignored by pagination — the drift that made two lists go
// stale in the same month.
const RENDER_ONLY = new Set(["--include-body", "--limit", "--max-chars", "--full", "--fields", "--paginate", "--cursor", "--total"]);

function defineOptions(spec) {
  const out = {};
  for (const [flag, option] of Object.entries(spec)) {
    const property = PROPERTY_NAMES[flag] ?? flag.slice(2);
    out[flag] = {
      ...option,
      // `--full` is the one flag the service layer names differently.
      opts: option.opts ?? camel(property),
      predicate: option.predicate ?? !RENDER_ONLY.has(flag),
    };
  }
  return Object.freeze(out);
}

export const MAIL_QUERY_FILTERS = defineOptions({
  "--keyword": { type: "string", maxLength: 512, description: "关键词，匹配发件人/主题/正文/附件名" },
  "--keyword-mode": { type: "enum", values: ["phrase", "all_words"], default: "phrase", description: "短语（默认）或全部词匹配" },
  "--from": { type: "string", maxLength: 320, description: "发件人名称或地址子串" },
  "--to": { type: "string", maxLength: 320, description: "收件人子串" },
  "--since": { type: "date", description: "起始日期 YYYY-MM-DD（含）" },
  "--until": { type: "date", description: "结束日期 YYYY-MM-DD（含）" },
  "--level": { type: "enum", values: ["P0", "P1", "P2"], description: "优先级级别" },
  "--has-action": { type: "boolean", default: false, description: "仅含未完成行动项的邮件" },
  // Same closed vocabulary as the WebUI's `read_status` parameter, so the CLI
  // and the UI answer "unread" with one definition instead of two.
  "--read-status": { type: "enum", values: ["all", "unread", "read"], default: "all", description: "本地读状态；all 为不筛（取自本地快照，不代表服务器实时状态）" },
  "--has-attachment": { type: "boolean", default: false, description: "仅含附件的邮件" },
  // Same effective-state definition the WebUI panel uses (snooze expiry, spam
  // inherited from classification, recent P0 counting as open). Unlike the
  // panel, `all` here does not drop spam: a query tool that hides rows the
  // caller did not ask to hide is a tool you cannot trust with a count.
  "--triage-state": { type: "enum", values: ["all", "open", "handled", "snoozed", "spam", "none", "nonspam"], default: "all", description: "有效处理状态；all 含垃圾，nonspam 只排除垃圾" },
  "--reply-status": { type: "enum", values: ["all", "replied", "unreplied"], default: "all", description: "来信是否已有同线程外发回复（仅对来信有意义）" },
  "--include-body": { type: "boolean", default: false, description: "返回限长正文摘要" },
  "--direction": { type: "enum", values: ["inbound", "outbound"], description: "邮件方向" },
  "--limit": { type: "integer", min: 1, max: 100, default: 30, description: "返回条数上限（1-100）" },
  "--max-chars": { type: "integer", min: 1, max: 20000, description: "单封正文字符上限（1-20000）" },
  "--full": { type: "boolean", default: false, opts: "isFull", description: "展开完整正文与全部字段" },
});

// Response shaping, not selection: the same definition is used by every
// command that returns rows, so `--fields` cannot mean two things.
// Subcommands that aggregate over mail rows — `threads`, `actions`, `senders` —
// accept exactly the filters that constrain the query, never the ones that only
// shape a body excerpt. Spreading the whole table would let `query actions
// --include-body` parse, appear in help, and change nothing, which is the same
// "accepted but ignored" defect the argv map was rewritten to remove.
const PREDICATE_OPTIONS = Object.fromEntries(
  Object.entries(MAIL_QUERY_FILTERS).filter(([, option]) => option.predicate),
);

const MAIL_QUERY_PROJECTION = defineOptions({
  "--fields": { type: "string", maxLength: 512, description: "逗号分隔的返回字段（默认全部；id 始终返回）" },
});

// `search` and `actions` are resumable, each with its own `--cursor` documented
// on its subcommand. `senders` and `threads` aggregate over the whole filtered
// set, so a cursor there would advertise a page boundary that does not exist.
export const MAIL_QUERY_SEARCH = defineOptions({
  ...MAIL_QUERY_FILTERS,
  ...MAIL_QUERY_PROJECTION,
  "--full": { ...MAIL_QUERY_FILTERS["--full"], description: "与 --include-body 同用时取消单封正文裁剪，仍保留搜索字段集和回执字节预算" },
  "--paginate": { type: "boolean", default: false, description: "返回 next_cursor 以便续页（has_more 总是返回）" },
  // Opt-in, because the count re-scans the filtered set; a caller that asks for
  // a topic page and no count must keep paying only for the page. The number
  // arrives in the same round trip, so "how many are there" stops costing a
  // probe call with a tiny --limit and a guess about what `count` meant.
  "--total": { type: "boolean", default: false, description: "同时返回精确总数（额外一次计数）" },
  "--cursor": { type: "string", maxLength: 4096, description: "上一页返回的 next_cursor；续页沿用原筛选与 --paginate" },
});

// A thread aggregates the rows its filters select, so it accepts exactly the
// predicate filters plus a limit. `--max-chars`, `--full` and `--include-body`
// are deliberately absent: a thread row has no body, and accepting them would
// promise an effect they cannot have.
export const MAIL_QUERY_THREADS = Object.freeze({
  ...PREDICATE_OPTIONS,
  "--limit": MAIL_QUERY_FILTERS["--limit"],
  "--fields": MAIL_QUERY_PROJECTION["--fields"],
});

export const MAIL_QUERY_SELECTOR = defineOptions({
  "--id": { type: "integer", min: 1, description: "本地邮件 ID（等价于位置参数）" },
  // Declared, not ignored. `show` and `thread` always return a bounded body
  // excerpt, so this flag changes nothing — but an Agent that learned it from
  // `search` and applies it here used to be silently tolerated by the old
  // argv reader, and rejecting it costs a whole round trip to relearn a fact
  // the flag itself already implies. An unknown flag is still an error.
  "--include-body": { type: "boolean", default: true, description: "返回限长正文摘要（show/thread 默认即返回，此标志仅显式声明）" },
  "--max-chars": { type: "integer", min: 1, max: 20000, description: "正文字符上限（1-20000）" },
  "--full": { type: "boolean", default: false, description: "展开完整正文与全部字段" },
  // Attachment metadata includes the id used by `zy-mail attachment text`.
  "--include-attachments": { type: "boolean", default: false, description: "附带附件元数据（含 attachment text 所需的 attachment_id）" },
});

export const MAIL_QUERY_ACTION = defineOptions({
  ...PREDICATE_OPTIONS,
  "--limit": MAIL_QUERY_FILTERS["--limit"],
  "--status": { type: "enum", values: ["pending", "done", "all"], default: "pending", description: "行动项状态；all 包括 pending、done 和 skipped" },
  "--priority": { type: "enum", values: ["high", "normal"], description: "行动项优先级，省略时不限" },
  "--replied-only": { type: "boolean", default: false, description: "仅来源已处理且同线程有本地外发的来信，仍按 --status 过滤行动项" },
  "--cursor": { type: "string", maxLength: 4096, description: "上一页返回的 next_cursor，用于续页" },
});

// Three strictly mutually exclusive selectors. The positional argument always
// means a delivery id and is never guessed from the `req_` prefix, because a
// request id shares that prefix: resolving one against the other table would
// answer a question nobody asked.
export const MAIL_QUERY_DELIVERY = defineOptions({
  "--request-id": {
    type: "string",
    maxLength: 132,
    pattern: IDEMPOTENCY_KEY_PATTERN_SOURCE,
    description: "原始投递幂等键（req_ 后 8–128 位字母、数字、连字符或下划线）",
  },
  "--draft-id": { type: "string", maxLength: 64, description: "按草稿 ID 查询最近一次投递（dr_ 前缀）" },
  "--reconcile": { type: "boolean", description: "用已有会话核对原投递；取得确证后更新本地投递和邮件记录" },
});

export const MAIL_QUERY_SENDERS = defineOptions({
  ...PREDICATE_OPTIONS,
  "--limit": MAIL_QUERY_FILTERS["--limit"],
});

export const MAIL_QUERY_COMMANDS = Object.freeze({
  stats: { options: {}, positionals: [], summary: "邮箱统计概览" },
  search: { options: MAIL_QUERY_SEARCH, positionals: [], summary: "按条件搜索邮件列表" },
  show: { options: MAIL_QUERY_SELECTOR, positionals: [{ name: "id", type: "integer", min: 1 }], summary: "读取单封邮件详情" },
  thread: { options: MAIL_QUERY_SELECTOR, positionals: [{ name: "id", type: "integer", min: 1 }], summary: "展开邮件线程" },
  actions: { options: MAIL_QUERY_ACTION, positionals: [], summary: "行动项清单" },
  threads: { options: MAIL_QUERY_THREADS, positionals: [], summary: "按线程聚合同一议题的邮件（消息数、未读、附件、待办、最高级别）" },
  senders: { options: MAIL_QUERY_SENDERS, positionals: [], summary: "发件人统计" },
  related: { options: MAIL_QUERY_SELECTOR, positionals: [{ name: "id", type: "integer", min: 1 }], summary: "关联邮件发现" },
  delivery: {
    options: MAIL_QUERY_DELIVERY,
    positionals: [{ name: "delivery_id", type: "string", maxLength: 64 }],
    summary: "读取投递结果（server_accepted 三态；查不到不证明未发送）",
  },
  contacts: {
    options: {
      "--name": { type: "string", maxLength: 320, description: "按姓名查询" },
      "--q": { type: "string", maxLength: 320, description: "通用查询串" },
      "--limit": { type: "integer", min: 1, max: 200, default: 20, description: "返回候选上限" },
      "--all": { type: "boolean", default: false, description: "不截断已获取的候选" },
      "--remote": { type: "boolean", default: false, description: "用已有会话只读查询企业通讯录；覆盖范围与本地降级见 remote" },
    },
    positionals: [{ name: "name", type: "string", maxLength: 320 }],
    summary: "联系人解析与重名消歧",
  },
});

const DATE_SCHEMA = { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" };

function propertyFor(option) {
  const base = { description: option.description };
  if (option.type === "integer") {
    return {
      type: "integer",
      ...base,
      ...(option.min !== undefined ? { minimum: option.min } : {}),
      ...(option.max !== undefined ? { maximum: option.max } : {}),
      ...(option.default !== undefined ? { default: option.default } : {}),
    };
  }
  if (option.type === "enum") {
    return {
      type: "string",
      ...base,
      enum: [...option.values],
      ...(option.default !== undefined ? { default: option.default } : {}),
    };
  }
  if (option.type === "date") return { ...DATE_SCHEMA, ...base, description: `${option.description}；必须是真实日历日期` };
  if (option.type === "boolean") {
    return { type: "boolean", ...base, ...(option.default !== undefined ? { default: option.default } : {}) };
  }
  return {
    type: "string",
    ...base,
    ...(option.maxLength !== undefined ? { maxLength: option.maxLength } : {}),
    ...(option.pattern ? { pattern: option.pattern } : {}),
  };
}


// The positional `delivery_id` and the two flags are the whole input surface,
// and exactly one of them must be present. `oneOf` (rather than `anyOf`) is
// what encodes "exactly one": a call carrying two selectors matches two
// branches and is rejected, so a mistyped call cannot silently resolve
// against the wrong id.
const DELIVERY_SELECTOR_ONE_OF = Object.freeze([
  { required: ["delivery_id"] },
  { required: ["request_id"] },
  { required: ["draft_id"] },
]);

// JSON Schema for one query subcommand's arguments.
export function mailQueryInputSchema(subcommand) {
  const definition = MAIL_QUERY_COMMANDS[subcommand];
  if (!definition) return undefined;
  const properties = {};
  for (const [flag, option] of Object.entries(definition.options)) {
    const name = PROPERTY_NAMES[flag];
    if (name) properties[name] = propertyFor(option);
  }
  for (const positional of definition.positionals) {
    if (positional.name === "id") properties.email_id = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "本地邮件 ID；CLI 使用位置参数或 --id" };
    if (positional.name === "name") properties.name = { type: "string", maxLength: 320, description: "联系人姓名；CLI 可用位置参数或 --name，优先于 --q" };
    if (positional.name === "delivery_id") {
      properties.delivery_id = {
        type: "string",
        pattern: "^req_[a-z2-7]{26}$",
        maxLength: 64,
        description: "投递 ID（req_ 前缀），等价于位置参数",
      };
    }
  }
  const schema = {
    type: "object",
    additionalProperties: false,
    properties,
  };
  if (["show", "thread", "related"].includes(subcommand)) {
    schema.required = ["email_id"];
  }
  if (subcommand === "contacts") {
    // Preserve the CLI's name priority and the empty-name fallback.
    schema.anyOf = [
      { required: ["name"], properties: { name: { pattern: "\\S" } } },
      { required: ["q"], properties: { name: { const: "" }, q: { pattern: "\\S" } } },
    ];
    // The CLI detects explicit --all even when its value is false.
    schema.not = { required: ["all", "limit"] };
  }
  if (subcommand === "delivery") {
    schema.oneOf = DELIVERY_SELECTOR_ONE_OF.map((branch) => ({ ...branch }));
    // The flags are published with the same shape the parser enforces, so the
    // schema rejects a malformed id at the boundary instead of after a
    // database open.
    schema.properties.draft_id = {
      type: "string",
      pattern: "^dr_[a-z2-7]{26}$",
      maxLength: 64,
      description: "草稿 ID（dr_ 前缀）",
    };
  }
  return schema;
}
