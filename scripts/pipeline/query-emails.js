#!/usr/bin/env node
/**
 * Atomic email query commands for Agent-driven analysis.
 *
 * Usage: node scripts/pipeline/query-emails.js <command> [options]
 *
 * Commands:
 *   stats              DB overview: totals, by month/level/source, action item status
 *   search [filters]   Search emails by keyword/sender/date/level, return list
 *   show <id>          Full detail of one email (bounded body excerpt, metadata, attachments, actions, thread)
 *   thread <id>        All emails in the same thread (bounded body excerpt per email)
 *   actions [filters]  Structured action items with email context
 *   senders [filters]  Top senders with frequency and priority breakdown
 *   related <id>       Find related emails (same sender, same thread, keyword overlap)
 *
 * All commands output JSON to stdout (for Agent consumption).
 * Human-readable output not provided — Agent formats the answer.
 *
 * Body disclosure: show and thread use `body`. Search includes `text_body` only
 * with `--include-body`. `--max-chars` sets the excerpt limit (up to 20000).
 * `--full` lifts that limit on each command. Only show also returns the raw row.
 *
 * Search filters (apply to: search, actions, senders, threads):
 *   --keyword <text>   Search sender/subject/body/attachment name/500-char attachment summary, in that order
 *   --keyword-mode <phrase|all_words>
 *                       phrase (default) keeps whitespace-insensitive contiguous matching;
 *                       all_words requires every whitespace-separated term to match, possibly in different fields
 *   --from <text>      Substring match on from_addr / from_name
 *   --to <text>        Substring match on to_addr / to_list
 *   --since <date>     Start date (YYYY-MM-DD)
 *   --until <date>     End date (YYYY-MM-DD)
 *   --level <P0|P1|P2> Classification level
 *   --has-action       Only emails with pending action items
 *   --limit <N>        Max results (default 30)
 *   --include-body     Include text_body in search results
 *   --direction <inbound|outbound>  Filter by direction
 */
import { LEVEL_SUBQUERY, closeDb, getDb } from '../../src/db/index.js';
import { isAgentHandoffCaller } from "../../src/domain/agent-handoff/cli-command-policy.js";
import {
  assertEmailNotSpam,
  assertThreadNotSpam,
  nonSpamEmailSqlPredicate,
} from "../../src/services/agent-spam-guard.js";
import {
  actionItems as reportActionItems,
  mailStats,
  relatedMail,
  senderSummary,
} from "../../src/services/mail-report.js";
import { paths } from "../../src/paths.js";
import {
  CONTACT_OUTPUT_LIMIT,
  normalizeOrgPath,
  resolveContactQuery,
} from "../../src/services/contact-directory.js";
import { openReadOnlyDb, withReadSnapshot } from "../../src/db/read-only.js";
import { SEARCH_ROW_FIELDS, THREAD_ROW_FIELDS, buildWhere, searchMail, searchThreads } from "../../src/services/agent-mail-query.js";
import { projectAttachmentRow } from "../../src/services/agent-attachment-read.js";
import { CursorError } from "../../src/services/mail-search-cursor.js";
import { htmlToText } from '../../src/constants.js';
import { ArgumentError, parseStrictArgs } from '../../src/operations/args.js';
import { createAgentResult, errorAgentResult, writeAgentResult } from "../../src/cli/agent-result.js";
import { IDEMPOTENCY_KEY_PATTERN_SOURCE, isIdempotencyKey, isPublicId } from "../../src/workspace/ids.js";
import {
  MAIL_QUERY_ACTION,
  MAIL_QUERY_COMMANDS,
  MAIL_QUERY_DELIVERY,
  MAIL_QUERY_FILTERS,
  MAIL_QUERY_SEARCH,
  MAIL_QUERY_SELECTOR,
  MAIL_QUERY_THREADS,
} from '../../src/operations/mail-query-spec.js';

const argv = process.argv.slice(2);
const cmd = argv[0] || 'stats';
const rawRest = argv.slice(1);
// `--agent-json` is a transport flag, not a business selector: bin/zy-mail.js
// strips it before spawning this script and signals the same intent through
// ZYMAIL_AGENT_JSON. It is honoured here so a direct invocation behaves
// identically to going through the CLI.
const AGENT_JSON = process.env.ZYMAIL_AGENT_JSON === "1" || rawRest.includes("--agent-json");
const rest = rawRest.filter((value) => value !== "--agent-json");

// Bounded by default (--full/--max-chars to expand), mirroring `mail context`.
const BODY_MAX_CHARS_DEFAULT = 8000;
const THREAD_BODY_MAX_CHARS_DEFAULT = 2000;
const SEARCH_BODY_MAX_CHARS_DEFAULT = 2000;

// Codepoint-aware excerpt; never splits surrogate pairs (emoji).
function bodyExcerpt(text, html, limit) {
  const source = (typeof text === "string" && text.trim()) ? text : htmlToText(html || "");
  if (!source) return { text: "", source: "none", truncated: false };
  const chars = Array.from(source);
  if (chars.length <= limit) return { text: source, source: (text && text.trim()) ? "text_body" : "html_body", truncated: false };
  return { text: chars.slice(0, limit).join(""), source: (text && text.trim()) ? "text_body" : "html_body", truncated: true };
}

// Every command in this file only reads. Opening through the read-only path
// means a query against an uninitialized or un-migrated mailbox reports
// DB_NOT_INITIALIZED / DB_SCHEMA_NOT_READY instead of silently creating a
// database, enabling WAL, or running migrations behind the caller's back.
// The handle is opened inside the dispatcher's try block so an open failure
// becomes a normal error envelope instead of an unhandled top-level throw.
let db = null;

function closeReadDb() {
  if (!db) return;
  try { db.close(); } catch { /* already closed */ }
  db = null;
}

// ── Helpers ──────────────────────────────────────────────

function output(data) {
  process.stdout.write(JSON.stringify(data, null, 2) + '\n');
}

// ── Field projection ─────────────────────────────────────

// Verified over the whole mailbox: `to_list`/`cc_list` hold exactly the same `Name <addr>`
// entries as `to_addr`/`cc_addr` (only whitespace differs), so they are pure duplication.
// The remaining keys are import/thread bookkeeping no analysis needs. Dropping them cuts the
// per-email payload by ~38%; `--full` returns the raw row for diagnostics.
const RAW_ONLY_FIELDS = [
  'to_list', 'cc_list',
  'batch_id', 'eml_file', 'fetched_via',
  'thread_source', 'thread_root_api_mid', 'thread_updated_at',
  'local_read_override',
];

function projectEmail(row, isFull) {
  const out = { ...row };
  if (!isFull) for (const field of RAW_ONLY_FIELDS) delete out[field];
  out.fields_mode = isFull ? 'full' : 'compact';
  return out;
}

// ── Commands ─────────────────────────────────────────────

function cmdStats() {
  output(mailStats({ db }));
}
function cmdSearch() {
  const opts = parseFilters(MAIL_QUERY_SEARCH);
  output(searchMail(db, { ...opts, bodyDefault: SEARCH_BODY_MAX_CHARS_DEFAULT }));
}

function cmdShow() {
  const selector = parseSelector();
  const id = selector.id;

  const row = db.prepare(`
    SELECT e.*, c.level, c.classified_by
    FROM emails e LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
    WHERE e.id = ?
  `).get(id);
  if (!row) {
    output({
      code: "EMAIL_NOT_FOUND",
      error: `Email ${id} not found`,
      retryable: false,
      next_action: { code: "SEARCH_FIRST", command: "zy-mail query search --limit 10 --agent-json" },
    });
    return;
  }
  const handoffCaller = isAgentHandoffCaller();
  if (handoffCaller) {
    assertEmailNotSpam(db, id);
  }

  const isFull = selector.isFull;
  const maxChars = selector.maxChars ?? BODY_MAX_CHARS_DEFAULT;
  const excerpt = bodyExcerpt(row.text_body, row.html_body, isFull ? Number.MAX_SAFE_INTEGER : maxChars);
  const email = projectEmail(row, isFull);
  delete email.html_body;
  delete email.text_body;
  email.body = excerpt.text;
  email.body_source = excerpt.source;
  email.body_chars = excerpt.text.length;
  email.body_truncated = excerpt.truncated;
  email.body_limit = isFull ? null : maxChars;
  if (isFull) { email.html_body = row.html_body ?? null; email.text_body = row.text_body ?? null; }

  const actions = db.prepare("SELECT * FROM action_items WHERE email_id = ?").all(id);
  // Opt in to the unified attachment receipt projection shared across read paths.
  const attachments = selector.includeAttachments
    ? db.prepare("SELECT id AS attachment_id, email_id, remote_id, filename, mime_type, size, parsed_path, content_summary, category FROM attachments WHERE email_id = ? ORDER BY id")
        .all(id)
        .map((att) => projectAttachmentRow(att, { root: paths.attachments, includeQueryFields: true }))
    : undefined;
  const threadMails = email.thread_id
    ? db.prepare(`
        SELECT e.id, e.api_mid, e.subject, e.from_addr, e.from_name, e.date, c.level
        FROM emails e LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
        WHERE e.thread_id = ? AND e.id != ? ${handoffCaller ? `AND ${nonSpamEmailSqlPredicate("e")}` : ""}
        ORDER BY e.date ASC
      `).all(email.thread_id, id)
    : [];

  output({ email, actions, ...(attachments ? { attachments } : {}), threadMails });
}

function cmdThread() {
  const selector = parseSelector();
  const id = selector.id;

  const email = db.prepare('SELECT thread_id, subject FROM emails WHERE id = ?').get(id);
  if (!email) {
    output({
      code: "EMAIL_NOT_FOUND",
      error: `Email ${id} not found`,
      retryable: false,
      next_action: { code: "SEARCH_FIRST", command: "zy-mail query search --limit 10 --agent-json" },
    });
    return;
  }
  if (isAgentHandoffCaller()) {
    assertEmailNotSpam(db, id);
    if (email.thread_id) {
      assertThreadNotSpam(db, email.thread_id);
    }
  }
  if (!email.thread_id) { output({ info: 'Email has no thread_id', email_id: id }); return; }

  const mails = db.prepare(`
    SELECT e.id, e.api_mid, e.message_id, e.subject, e.from_addr, e.from_name,
           e.to_addr, e.to_list, e.date, e.direction, e.text_body, e.html_body, c.level
    FROM emails e LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
    WHERE e.thread_id = ?
    ORDER BY e.date ASC
  `).all(email.thread_id);

  const isFull = selector.isFull;
  const maxChars = selector.maxChars ?? THREAD_BODY_MAX_CHARS_DEFAULT;
  const attachmentStatement = selector.includeAttachments
    ? db.prepare("SELECT id AS attachment_id, email_id, remote_id, filename, mime_type, size, parsed_path, content_summary, category FROM attachments WHERE email_id = ? ORDER BY id")
    : null;
  const bounded = mails.map((m) => {
    const excerpt = bodyExcerpt(m.text_body, m.html_body, isFull ? Number.MAX_SAFE_INTEGER : maxChars);
    const out = projectEmail(m, isFull);
    delete out.text_body;
    delete out.html_body;
    out.body = excerpt.text;
    out.body_source = excerpt.source;
    out.body_chars = excerpt.text.length;
    out.body_truncated = excerpt.truncated;
    if (isFull) out.html_body = m.html_body ?? null;
    if (attachmentStatement) {
      out.attachments = attachmentStatement.all(m.id).map((att) =>
        projectAttachmentRow(att, { root: paths.attachments, includeQueryFields: true }),
      );
    }
    return out;
  });

  // Whether we have already written into this thread is a fact an Agent needs
  // before drafting a reply, and it is one boolean here instead of a scan of
  // every `direction` it just received.
  output({
    thread_id: email.thread_id,
    count: bounded.length,
    has_outbound: bounded.some((mail) => mail.direction === "outbound"),
    emails: bounded,
  });
}

function cmdActions() {
  const opts = parseFilters(ACTION_OPTIONS);
  const page = withReadSnapshot(db, () => {
    const { where, params } = buildWhere(db, opts);
    return reportActionItems({
      db, where, params,
      status: opts.status,
      priority: opts.priority,
      limit: opts.limit,
      repliedOnly: opts.repliedOnly === true,
      cursor: opts.cursor ?? null,
    });
  });
  output(page);
}
/**
 * `--fields` naming a column that does not exist would silently return rows
 * missing the very field that was asked for, so it fails at the boundary with
 * the accepted list instead.
 */
function validateFields(opts, allowed) {
  const requested = String(opts.fields ?? "").split(",").map((field) => field.trim()).filter(Boolean);
  if (requested.length === 0) return;
  const unknown = requested.filter((field) => !allowed.includes(field));
  if (unknown.length > 0) {
    throw new ArgumentError(`unknown field(s): ${unknown.join(", ")}`, {
      path: "--fields",
      details: { allowed },
    });
  }
}

function cmdThreads() {
  const opts = parseFilters(MAIL_QUERY_THREADS);
  output(searchThreads(db, opts));
}
function cmdSenders() {
  const opts = parseFilters();
  const { where, params } = buildWhere(db, opts);
  output(senderSummary({ db, where, params, limit: opts.limit }));
}
function cmdRelated() {
  const id = parseSelector().id;
  const results = relatedMail({ db, id });
  if (!results) {
    output({
      code: "EMAIL_NOT_FOUND",
      error: `Email ${id} not found`,
      retryable: false,
      next_action: { code: "SEARCH_FIRST", command: "zy-mail query search --limit 10 --agent-json" },
    });
    return;
  }
  output(results);
}
// ── Arg parsing ──────────────────────────────────────────

// Agent-facing commands validate argv strictly: an unknown flag or an
// out-of-range number fails here, before SQLite, the filesystem or the network
// is touched. Silently ignoring a mistyped flag used to cost a full round
// trip to notice, and `--limit -1` used to return the whole mailbox.
const FILTER_OPTIONS = MAIL_QUERY_FILTERS;
const SELECTOR_OPTIONS = MAIL_QUERY_SELECTOR;
const ACTION_OPTIONS = MAIL_QUERY_ACTION;

function parseFilters(spec = FILTER_OPTIONS) {
  const { values } = parseStrictArgs(rest, { options: spec });
  // The spec owns flag → option-key mapping (`opts`), so a new filter becomes
  // readable here the moment it is declared.
  const out = {};
  for (const [flag, option] of Object.entries(spec)) {
    if (option.opts) out[option.opts] = values[flag];
  }
  return out;
}

function parseSelector() {
  const { values, positionals } = parseStrictArgs(rest, {
    options: SELECTOR_OPTIONS,
    positionals: [{ name: 'id', type: 'integer', min: 1 }],
  });
  if (positionals.id !== undefined && values['--id'] !== undefined) {
    throw new ArgumentError('provide the positional id or --id once', { path: 'id' });
  }
  const id = positionals.id ?? values['--id'];
  if (!id) throw new ArgumentError('a positive email id is required', { path: 'id' });
  return {
    id,
    isFull: values['--full'],
    maxChars: values['--max-chars'],
    includeAttachments: values['--include-attachments'] === true,
  };
}

function inputFailure(error) {
  return {
    error: error?.code || 'INVALID_ARGUMENT',
    message: String(error?.message || error).slice(0, 240),
    ...(error?.path ? { path: error.path } : {}),
    ...(error?.details ? { details: error.details } : {}),
    retryable: false,
  };
}

// ── Contacts: resolve name → email ───────────────────────

// `query contacts` 的用途是"姓名 → 邮箱"和发现重名，不是列名单。一个字母就能命中几千人
// （实测量级：`query contacts l` 返回 5,749 条候选 / 595 KB JSON），这些候选会整段进 Agent
// 上下文，而真正有用的通常只有最靠前的几条，所以默认只输出前 20 条 —— 与 HTTP
// `/api/contacts` 的默认上限一致。要更多时显式 `--limit <N>`，要全量用 `--all`。
const CONTACT_LIMIT_DEFAULT = CONTACT_OUTPUT_LIMIT;
const CONTACT_OPTIONS = MAIL_QUERY_COMMANDS.contacts.options;
const CONTACT_REMOTE_LIMIT = 200;

/**
 * 姓名可以从位置参数或 `--name` / `--q` 传入，三者等价；`--limit` 与 `--all`
 * 互斥，因为同时给出时"截断到 N 条"和"返回全部"无法同时成立，猜一个执行会让
 * 调用方拿到与意图相反的候选集。
 */
function parseContacts() {
  const { values, positionals, provided } = parseStrictArgs(rest, {
    options: CONTACT_OPTIONS,
    positionals: MAIL_QUERY_COMMANDS.contacts.positionals,
  });
  if (provided.has('--all') && provided.has('--limit')) {
    throw new ArgumentError('--all and --limit cannot be combined', { path: '--limit' });
  }
  const query = (positionals.name || values['--name'] || values['--q'] || '').trim();
  if (!query) {
    throw new ArgumentError('a contact name or email is required', {
      path: 'name',
      details: { usage: 'query contacts <name or email> [--remote] [--limit <N> | --all]' },
    });
  }
  const limit = values['--all'] ? null : values['--limit'] ?? CONTACT_LIMIT_DEFAULT;
  return { query, limit, useRemote: values['--remote'] };
}

async function cmdContacts() {
  const { query, limit, useRemote } = parseContacts();

  let extraCandidates = null;
  let remote = null;
  let remoteRead = false;
  if (useRemote) {
    const { ApiSession, SessionExpiredError } = await import("../../src/auth/api-session.js");
    const session = new ApiSession();
    remote = { status: "local_fallback", reason: "session_unavailable", coverage: "none" };
    if (session.loadPersisted()) {
      remoteRead = true;
      try {
        const contacts = await session.searchOAB(query, { limit: CONTACT_REMOTE_LIMIT, readOnly: true });
        extraCandidates = contacts.map((contact) => ({
          ...contact,
          dept: normalizeOrgPath(contact.location) || normalizeOrgPath(contact.dept),
          source: contact.duty ? `oab:live (${contact.duty})` : "oab:live",
        }));
        // Coremail quickSearch exposes a limited list without a cursor or
        // authoritative total. Even --all concerns only fetched candidates.
        remote = {
          status: "ready",
          coverage: "first_page",
          fetched: contacts.length,
          limit: CONTACT_REMOTE_LIMIT,
          limit_reached: contacts.length >= CONTACT_REMOTE_LIMIT,
          continuation_available: false,
        };
      } catch (error) {
        if (["PROFILE_UNAVAILABLE", "PROFILE_INVALID"].includes(error?.code)) {
          remoteRead = false;
          remote.reason = "profile_unavailable";
        } else {
          remote.reason = error instanceof SessionExpiredError ? "session_rejected" : "remote_unavailable";
        }
      }
    }
  }

  const data = {
    ...resolveContactQuery({ db, query, limit, all: limit === null, extraCandidates }),
    ...(remote ? { remote } : {}),
  };
  if (AGENT_JSON) {
    writeAgentResult(createAgentResult({
      command: "query", code: "QUERY_READY", message: "Contact candidates read",
      data, sideEffects: { localRead: true, remoteRead },
    }), { exitCode: 0 });
    return;
  }
  output(data);
}

// ── Delivery ─────────────────────────────────────────────

// The parsed selector is stashed at module scope so the dispatcher can run
// this validation *before* the read-only handle is opened. A malformed or
// ambiguous selector must cost zero database work; opening a handle to answer
// a question that was never well-formed is exactly the avoidable cost this
// boundary exists to remove.
let deliverySelector = null;
let deliveryRemoteReadAttempted = false;
let deliveryLocalWrite = false;

/**
 * Resolve `query delivery`'s three selectors into exactly one lookup.
 *
 * The positional argument always means a delivery id. A request id shares the
 * `req_` prefix, so the two are never told apart by shape — passing a request
 * id positionally is answered as "no delivery with that id", not silently
 * retried against the other table. Request keys use the send contract.
 * Delivery and draft selectors use their product-minted ID formats.
 */
function parseDeliverySelector() {
  const { values, positionals } = parseStrictArgs(
    rest.filter((value) => value !== "--agent-json"),
    {
      options: MAIL_QUERY_DELIVERY,
      positionals: MAIL_QUERY_COMMANDS.delivery.positionals,
    },
  );
  const selectors = [
    { kind: "delivery", flag: "delivery_id", value: positionals.delivery_id },
    { kind: "request", flag: "--request-id", value: values["--request-id"] },
    { kind: "draft", flag: "--draft-id", value: values["--draft-id"] },
  ].filter((selector) => selector.value !== undefined && selector.value !== null);

  if (selectors.length === 0) {
    throw new ArgumentError(
      "exactly one delivery selector is required: a delivery id, --request-id or --draft-id",
      {
        path: "delivery",
        details: { usage: "query delivery <delivery_id> | --request-id <request_id> | --draft-id <draft_id>" },
      },
    );
  }
  if (selectors.length > 1) {
    throw new ArgumentError(
      `delivery selectors are mutually exclusive; received ${selectors.map((s) => s.flag).join(", ")}`,
      { path: "delivery", details: { received: selectors.map((s) => s.flag) } },
    );
  }

  const [selector] = selectors;
  if (selector.kind === "request") {
    if (!isIdempotencyKey(selector.value)) {
      throw new ArgumentError(`--request-id must match ${IDEMPOTENCY_KEY_PATTERN_SOURCE}`, {
        path: selector.flag,
        details: { expected_pattern: IDEMPOTENCY_KEY_PATTERN_SOURCE },
      });
    }
  } else {
    const prefix = selector.kind === "draft" ? "dr" : "req";
    if (!isPublicId(selector.value, prefix)) {
      throw new ArgumentError(`${selector.flag} must be a ${prefix}_ public id`, {
        path: selector.flag,
        details: { expected_prefix: `${prefix}_` },
      });
    }
  }
  return { kind: selector.kind, value: selector.value, reconcile: values["--reconcile"] === true };
}

/**
 * `query delivery` — read the durable outcome of one send.
 *
 * A top-level `ready / DELIVERY_READY` means the *read*
 * completed — it never means the delivery succeeded, which is what the
 * `stage` and three-valued `server_accepted` in `data` are for.
 */
async function cmdDelivery() {
  const { createAgentMailDeliveryQueryService } = await import("../../src/services/agent-mail-delivery-query.js");
  const service = createAgentMailDeliveryQueryService({ db });
  const read = (selector) => selector.kind === "delivery"
    ? service.byDeliveryId(selector.value)
    : selector.kind === "request"
      ? service.byRequestId(selector.value)
      : service.byDraftId(selector.value);

  let data = read(deliverySelector);
  let reconcile = null;
  if (deliverySelector.reconcile) {
    const [{ createMailDeliveryAttemptsService }, { reconcileDelivery }, { ApiSession }] = await Promise.all([
      import("../../src/services/mail-delivery-attempts.js"),
      import("../../src/services/mail-delivery-reconcile.js"),
      import("../../src/auth/api-session.js"),
    ]);
    const readAttempts = createMailDeliveryAttemptsService({ db });
    reconcile = await reconcileDelivery({
      db,
      attemptsService: { getAttempt: readAttempts.getAttempt },
      // Settle an expired pre-send claim or finalize a verified server acceptance.
      withWritableDb: (finish) => {
        const writable = getDb();
        try {
          const result = finish(writable);
          deliveryLocalWrite = result.replayed !== true;
          return result;
        } finally {
          closeDb();
        }
      },
      deliveryId: data.delivery_id,
      sessionFactory: () => {
        const session = new ApiSession();
        return {
          init() {
            if (!session.loadPersisted()) throw new Error("No persisted session is available");
          },
          readMessage(mid, options) {
            deliveryRemoteReadAttempted = true;
            return session.readMessage(mid, { ...options, signal: AbortSignal.timeout(10000) });
          },
        };
      },
    });
    data = read({ kind: "delivery", value: data.delivery_id });
  }

  if (!AGENT_JSON) {
    output(reconcile ? { ...data, reconcile: reconcileSummary(reconcile) } : data);
    return;
  }
  const fallbackNeedsPreview = data.stage === "not_sent"
    && data.fallback?.applied === true
    && data.fallback?.approval_status === "reconfirmation_required";
  const nextActionCode = fallbackNeedsPreview
    ? "PREVIEW_DRAFT"
    : {
      prepared: reconcile?.reason === "prepared_binding_unavailable"
        ? "DELIVERY_PREPARED_DIAGNOSTIC_REQUIRED"
        : reconcile?.reason === "prepared_lease_active" ? "DELIVERY_PREPARED_WAIT" : "DELIVERY_PREPARED_CHECK",
      unknown: "DELIVERY_UNKNOWN_DO_NOT_RESEND",
      remote_started: "DELIVERY_UNKNOWN_DO_NOT_RESEND",
      accepted: "DELIVERY_READBACK_REQUIRED",
      not_sent: "HUMAN_DECISION_REQUIRED",
    }[data.stage];
  const canReconcile = data.server_api_mid || nextActionCode === "DELIVERY_PREPARED_CHECK";
  const readCommand = `zy-mail query delivery ${data.delivery_id}${canReconcile ? " --reconcile" : ""} --agent-json`;
  writeAgentResult(createAgentResult({
    command: "query delivery",
    status: "ready",
    code: reconcile?.reconciled === true ? "DELIVERY_RECONCILED" : "DELIVERY_READY",
    message: reconcile?.reconciled === true
      ? (data.stage === "not_sent" ? "Expired prepared attempt recovered locally. Nothing was sent." : "Delivery verified and reconciled")
      : reconcile
        ? `Delivery record read. Reconciliation left it unchanged (${reconcile.reason}).`
        : data.fallback?.applied === true
          ? 'Delivery not sent: cloud reply target unavailable; mode="new" fallback revision prepared'
          : "Delivery record read",
    data: reconcile ? { ...data, reconcile: reconcileSummary(reconcile) } : data,
    nextAction: nextActionCode ? {
      code: nextActionCode,
      delivery_id: data.delivery_id,
      ...(data.stage === "not_sent"
        ? {
          draft_id: data.draft_id,
          ...(data.fallback?.revision_id ? { fallback_revision_id: data.fallback.revision_id } : {}),
        }
        : { command: readCommand }),
    } : null,
    sideEffects: { localRead: true, remoteRead: deliveryRemoteReadAttempted, localWrite: deliveryLocalWrite },
    // Reading a delivery never becomes retryable: a delivery is not resolved
    // by asking again, and a `unknown` stage must never be turned into a resend.
    retryable: false,
  }), { exitCode: 0 });
}

function reconcileSummary(result) {
  return {
    reconciled: result.reconciled,
    reason: result.reason,
    ...(result.detail ? { detail: result.detail } : {}),
    ...(result.note ? { note: result.note } : {}),
  };
}

// ── Dispatch ─────────────────────────────────────────────

const commands = { stats: cmdStats, search: cmdSearch, show: cmdShow, thread: cmdThread, threads: cmdThreads, actions: cmdActions, senders: cmdSenders, related: cmdRelated, contacts: cmdContacts, delivery: cmdDelivery };

if (!commands[cmd]) {
  const available = Object.keys(commands);
  const error = Object.assign(new Error(`Unknown query command: ${cmd}`), {
    code: "UNKNOWN_SUBCOMMAND",
    retryable: false,
  });
  if (AGENT_JSON) {
    // This branch used to emit plain JSON and let the wrapper describe it with
    // `query`'s *possible* effects — remote_read and local_write for a command
    // that touched nothing. A receipt claiming a write that never happened is
    // worse than a missing one: it tells an agent to verify storage and tells
    // a human a rejected typo changed their mailbox. Naming the subcommand and
    // pointing at the scoped help is also the whole next step, so the caller
    // does not have to guess where the valid list lives.
    writeAgentResult(errorAgentResult({
      command: "query",
      error,
      data: { subcommand: cmd, available },
      sideEffects: {},
      nextAction: { code: "CHOOSE_SUBCOMMAND", command: "zy-mail help query --agent-json" },
    }), { exitCode: 1 });
  } else {
    output({ error: error.message, available });
  }
  process.exit(1);
}

(async () => {
  try {
    // Validate using the same parser used by each command before opening SQLite.
    // The spec owns which flags a subcommand accepts, so validation reads it
    // instead of re-listing the subcommands here. The old hand-written chain
    // ended in `parseStrictArgs(rest, { options: {} })`, which silently
    // rejected every flag of any subcommand that was added without editing it.
    if (rawRest.filter((value) => value === "--agent-json").length > 1) {
      throw new ArgumentError("--agent-json was provided more than once", { path: "--agent-json" });
    }
    if (cmd === "delivery") deliverySelector = parseDeliverySelector();
    else if (cmd === "contacts") parseContacts();
    else if (["show", "thread", "related"].includes(cmd)) parseSelector();
    else {
      const opts = parseFilters(MAIL_QUERY_COMMANDS[cmd]?.options ?? {});
      if (cmd === "search") validateFields(opts, SEARCH_ROW_FIELDS);
      if (cmd === "threads") validateFields(opts, THREAD_ROW_FIELDS);
    }
    db = openReadOnlyDb(paths.db);
    await commands[cmd]();
    process.exitCode = 0;
  } catch (error) {
    if (AGENT_JSON && cmd === "delivery" && deliveryRemoteReadAttempted) {
      writeAgentResult(errorAgentResult({
        command: "query delivery",
        error,
        sideEffects: { localRead: Boolean(db), remoteRead: true, localWrite: deliveryLocalWrite },
      }), { exitCode: 1 });
      process.exitCode = 1;
      return;
    }
    if (error instanceof ArgumentError) {
      const nextAction = {
        code: "FIX_QUERY_ARGUMENTS",
        command: commands[cmd] ? `zy-mail help query ${cmd} --agent-json` : "zy-mail help query --agent-json",
      };
      if (AGENT_JSON) {
        writeAgentResult(errorAgentResult({
          command: cmd === "delivery" ? "query delivery" : "query",
          error,
          data: inputFailure(error),
          nextAction,
          sideEffects: {},
        }), { exitCode: 1 });
      } else {
        output({ ...inputFailure(error), next_action: nextAction });
      }
      process.exitCode = 1;
      return;
    }
    // A stale, expired or mismatched cursor is a caller-side restart, not a
    // fault to retry blindly: repeating the same call reproduces it exactly.
    if (error instanceof CursorError) {
      output({
        code: error.code,
        error: error.code,
        message: String(error.message).slice(0, 240),
        ...(error.details ? { details: error.details } : {}),
        retryable: false,
        next_action: { code: "RESTART_QUERY_WITHOUT_CURSOR" },
      });
      process.exitCode = 1;
      return;
    }
    if (error?.code === "SPAM_BLOCKED") {
      const data = {
        code: "SPAM_BLOCKED",
        error: "SPAM_BLOCKED",
        message: String(error.message || "Spam emails are blocked from agent access").slice(0, 240),
        retryable: false,
      };
      if (AGENT_JSON) {
        writeAgentResult(errorAgentResult({
          command: cmd === "delivery" ? "query delivery" : "query",
          error,
          data,
          sideEffects: { localRead: Boolean(db) },
        }), { exitCode: 1 });
      } else {
        output(data);
      }
      process.exitCode = 1;
      return;
    }
    if (error?.code === "RESULT_TOO_LARGE") {
      output({
        code: error.code,
        error: error.code,
        message: String(error.message).slice(0, 240),
        ...(error.details ? { details: error.details } : {}),
        retryable: false,
        next_action: { code: "NARROW_FILTERS_OR_LOWER_LIMIT" },
      });
      process.exitCode = 1;
      return;
    }
    if (typeof error?.code === "string" && error.code.startsWith("DB_")) {
      const data = {
        error: error.code,
        message: String(error.message).slice(0, 240),
        ...(error.details ? { details: error.details } : {}),
        retryable: Boolean(error.retryable),
        next_action: { code: "RUN_MAINTENANCE_COMMAND" },
      };
      if (AGENT_JSON) {
        writeAgentResult(errorAgentResult({
          command: cmd === "delivery" ? "query delivery" : "query",
          error,
          data,
          nextAction: data.next_action,
          sideEffects: { localRead: Boolean(db) },
        }), { exitCode: 1 });
      } else output(data);
      process.exitCode = 1;
      return;
    }
    output({ error: error?.code || "QUERY_ERROR", message: String(error?.message || error).slice(0, 240) });
    process.exitCode = 1;
  } finally {
    closeReadDb();
  }
})();
