/**
 * Does every scenario issue argv the product actually accepts?
 *
 * The §7 denominator work means writing 20+ end-to-end goals. A goal is a
 * sequence of `agent.ask([...])` calls, and the failure mode is quiet: a flag
 * that does not exist makes the goal fail, which looks like a product
 * regression rather than a typo, and a subcommand that does not exist wastes
 * the whole scenario. Worse, `askSelfCorrecting` would silently repair an
 * invented flag, so the goal could pass while measuring the wrong thing.
 *
 * So argv is checked here, not trusted. The goals are driven against a
 * recording stub — the argv captured is the argv the real control flow emits,
 * including argv built inside loops and branches — and then validated against
 * the product's own contracts:
 *
 *   - the command must exist in COMMAND_CATALOG
 *   - `query <sub>` is parsed with the real `parseStrictArgs` and the real spec
     from MAIL_QUERY_COMMANDS, which is the same strictness the Agent meets
   - every other command's subcommand must be one the product publishes
 *
 * Coverage is reported per command, because pretending that a structural check
 * is a strict parse would be the exact overclaiming this repo keeps catching.
 * Where no machine-readable spec exists, the probe says so instead of counting
 * it as verified.
 */
import { COMMAND_CATALOG } from "../../src/cli/command-catalog.js";
import { MAIL_QUERY_COMMANDS } from "../../src/operations/mail-query-spec.js";
import {
  introspectionEntries,
  schemaForCommand,
  schemaForSubcommand,
} from "../../src/cli/command-schemas.js";
import { parseStrictArgs, ArgumentError } from "../../src/operations/args.js";
import { GOALS } from "../../scripts/measure-agent-efficiency.js";

const COMMAND_NAMES = new Set(COMMAND_CATALOG.map((c) => c.name));
const PUBLISHED = new Set(introspectionEntries());
// `help`, `schema` and `version` are the introspection surface itself: they are
// dispatched by the root parser rather than by a catalog script, so they are
// legal argv with no catalog entry.
const INTROSPECTION = new Set(["help", "schema", "version"]);
// Flags the root parser consumes before a subcommand ever sees them. Only these
// may be dropped from a subcommand's argv; anything else has to reach
// `parseStrictArgs` so an invented flag is reported rather than filtered away.
const ROOT_FLAGS = new Set(["--agent-json"]);
for (const command of COMMAND_CATALOG) {
  for (const option of command.options) ROOT_FLAGS.add(option.flag.split(" ")[0]);
}

const results = [];
const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail });

/**
 * A stand-in for the agent that records instead of running.
 *
 * One flat payload does not work. Commands return different shapes — `schema`
 * returns a list of subcommands, `query thread` returns a thread, `knowledge
 * list` returns entries — and a goal that asks the same command twice for two
 * different things (list, then show) needs different answers each time. A
 * single blob made every goal stop at its first guard, which is the failure
 * this audit exists to prevent: the argv after that point is never checked, and
 * the report still reads clean.
 *
 * So the stub is keyed on the command, and the status the goal branches on is
 * applied after the payload rather than before. Spreading the payload last
 * would let its own `status` field overwrite the computed one — which is
 * exactly what happened at first, and why every `draft preview` looked ready.
 */
function recordingAgent(recorded) {
  const base = {
    total: 35,
    next_cursor: null,
    // Every receipt carries its side effects, because several goals assert on
    // them — a refusal that claims a remote write would be its own finding.
    side_effects: {
      local_read: true,
      remote_read: false,
      local_write: false,
      remote_write: false,
      external_notification: false,
      // The real envelope always carries this, and a goal that asserts a
      // preview had no destructive effect should not have to special-case a
      // stub that omits the field and reads as `undefined`.
      destructive_remote: false,
    },
  };

  // Per-command shapes, taken from the services the commands actually call.
  //
  // Entries may be functions of `(args)` and of the stub's own state. That is
  // not decoration: a goal that creates a topic and reads it back, or binds a
  // contact and lists the bindings, depends on an earlier answer, and a stub
  // that answers from a fixed table makes those goals fail for a reason that
  // has nothing to do with the argv under audit.
  const ANCHOR_SUBJECT = "项目评审：议程与结论";
  const ANCHOR_MID = "90001";
  const state = {
    inputs: [],
    pages: 0,
    drafts: new Map(),
    contexts: new Map(),
    bindings: [],
    // The seeded fixture home holds one knowledge entry (see `seed` in
    // measure-agent-efficiency.js), and both write goals add their own. A stub
    // that answered browse with an empty list would stop
    // `read-a-knowledge-entry` at its first guard and leave the read and revise
    // argv below it unaudited.
    knowledgeEntries: [{
      entry_id: "ke_abcdefghijklmnopqrstuvwx",
      revision_id: "kr_abcdefghijklmnopqrstuvwx",
      title: "项目评审负责人",
      claim: "项目评审由示例联系人负责",
      text: "项目评审由示例联系人负责。",
      kind: "relationship",
      version: 1,
    }],
    knowledgeSeq: 0,
    recalls: new Map(),
  };
  const lastInput = () => state.inputs.at(-1) || {};
  const draftFor = (args) => state.drafts.get(args[2]) || null;

  // Paged, so a goal that asks for thirty subjects has to walk the cursor
  // rather than being handed everything on the first call.
  const pagedSearch = (args) => {
    // Rows carry `direction` because the real ones do, and a goal is allowed
    // to filter on it. A stub that omitted the field made the recall goal stop
    // at an empty result, which reads as a clean audit while auditing none of
    // its remaining argv.
    const pool = [];
    for (let index = 0; index < 30; index += 1) {
      pool.push({
        id: index + 1,
        subject: `${ANCHOR_SUBJECT} #${index + 1}`,
        date: "2026-09-01T09:00:00+08:00",
        direction: index % 7 === 0 ? "outbound" : "inbound",
      });
    }
    const dirAt = args.indexOf("--direction");
    const filtered = dirAt >= 0 ? pool.filter((row) => row.direction === args[dirAt + 1]) : pool;
    const limitAt = args.indexOf("--limit");
    const limit = limitAt >= 0 ? Number(args[limitAt + 1]) : 5;
    const start = state.pages * 5;
    const results = filtered.slice(start, start + Math.min(limit, 5));
    state.pages += 1;
    return { results, next_cursor: start + 5 < filtered.length ? `cursor-${state.pages}` : null };
  };

  // Attachments exist only when the goal asked for them. A goal that reads one
  // without the flag has to fail for that reason rather than find it anyway.
  const emailShow = (args) => ({
    email: {
      email_id: 1,
      api_mid: ANCHOR_MID,
      subject: ANCHOR_SUBJECT,
      body: "正文内容 项目评审与会议纪要",
    },
    ...(args.includes("--include-attachments")
      ? { attachments: [{ attachment_id: 1, filename: "评审纪要.pdf", size: 2048 }] }
      : {}),
  });

  // A delivery exists for the draft that was written and for no other id.
  // Answering every request id is how an Agent concludes an unsent mail sent.
  const deliveryLookup = (args) => {
    const at = args.indexOf("--request-id");
    const requestId = at >= 0 ? args[at + 1] : null;
    if (requestId && requestId !== "req_benchdelivery001") return null;
    return { source: "legacy_draft", stage: null, server_accepted: null, draft_status: "draft" };
  };

  // Contacts are ambiguous until something is bound. That transition is the
  // whole point of the binding scenarios, so it cannot be a constant.
  const contactLookup = () => (state.bindings.length > 0
    ? {
      default_contact: { name: "示例联系人", email: "contact1@example.invalid" },
      binding_required: false,
      contacts: [{ name: "示例联系人", email: "contact1@example.invalid" }],
    }
    : {
      default_contact: null,
      binding_required: true,
      contacts: [
        { name: "示例联系人", email: "a@example.invalid" },
        { name: "示例联系人", email: "b@example.invalid" },
      ],
    });

  /**
   * The knowledge search, read and write shapes, as the four V2 tools return
   * them.
   *
   * `list`, `show`, `find`, `create` and `revise` are retired: the goals call
   * `knowledge search|read|write`, so a stub still answering the old surface made
   * four goals return at their first guard while the report read clean. The
   * shapes below are the ones the real CLI returns for the same inputs, including
   * the receipt fields the write goals read (`outcome`, `entry_id`,
   * `revision_id`) and the `REVISION_CONFLICT` refusal the stale-write goal
   * exists to see.
   */
  const knowledgeEntryOf = (entryId) => state.knowledgeEntries.find((entry) => entry.entry_id === entryId) ?? null;
  const nextKnowledgeId = (prefix) => {
    state.knowledgeSeq += 1;
    return `${prefix}${String(state.knowledgeSeq).padStart(26, "0")}`;
  };
  const knowledgeSummary = (entry, matchedFields = []) => ({
    claim: entry.claim,
    entry_id: entry.entry_id,
    kind: entry.kind,
    matched_fields: matchedFields,
    review_due: false,
    revision_id: entry.revision_id,
    sensitivity: "normal",
    source_count: entry.source_count ?? 0,
    status: "active",
    title: entry.title,
    updated_at: "2026-10-04T00:00:00.000Z",
    version: entry.version,
    warnings: [],
  });

  const knowledgeSearch = () => {
    const input = lastInput();
    const query = typeof input.query === "string" ? input.query.trim() : "";
    // A recall query filters on the text an Agent would actually search; browse
    // has no query and lists what the scope holds.
    const matched = query === ""
      ? state.knowledgeEntries
      : state.knowledgeEntries.filter((entry) => `${entry.title}\n${entry.claim}\n${entry.text}`.includes(query));
    return {
      coverage: "complete",
      items: matched.map((entry) => knowledgeSummary(entry, query === "" ? [] : ["body"])),
      next_cursor: null,
      schema_version: 2,
      search_complete: true,
      warnings: [],
    };
  };

  const knowledgeRead = () => {
    const input = lastInput();
    const items = (input.items ?? [])
      .map((item) => knowledgeEntryOf(item.entry_id))
      .filter(Boolean)
      .map((entry) => ({
        citations: [],
        content_hash: `sha256:${"0".repeat(64)}`,
        current_revision_id: entry.revision_id,
        document: {
          schema_version: 1,
          blocks: [{ id: "bk_1", kind: "paragraph", text: entry.text, citation_ids: [] }],
        },
        next_cursor: null,
        state: {
          schema_version: 1,
          scope_id: "personal",
          kind: entry.kind,
          status: "active",
          sensitivity: "normal",
          tags: [],
          valid_until: null,
          verified_at: null,
          review_due_at: null,
          recipient_group: null,
          identity_key: null,
          merged_into_id: null,
          origin: {},
        },
        summary: knowledgeSummary(entry),
        truncated: false,
        view: "document",
        warnings: [],
      }));
    return { items };
  };

  const knowledgeWrite = () => {
    const commands = lastInput().commands ?? [];
    // A stale `expected_revision_id` is refused at the envelope, the way the
    // product reports it: the goal accepts `KNOWLEDGE_WRITE_FAILED` and the goal
    // under test is the optimistic lock, so a stub that always accepted would
    // assert nothing.
    const stale = commands.some((command) => command.action === "revise"
      && command.expected_revision_id !== undefined
      && command.expected_revision_id !== knowledgeEntryOf(command.entry_id)?.revision_id);
    if (stale) return { refusal: true, code: "KNOWLEDGE_WRITE_FAILED", message: "Knowledge entry was modified by someone else" };

    const results = commands.map((command) => {
      if (command.action === "create") {
        const entry = {
          entry_id: nextKnowledgeId("ke_"),
          revision_id: nextKnowledgeId("kr_"),
          title: command.title,
          claim: command.claim,
          text: (command.document?.blocks ?? []).map((block) => block.text ?? "").join("\n"),
          kind: command.kind,
          version: 1,
        };
        state.knowledgeEntries.push(entry);
        return {
          changed_fields: [],
          entry_id: entry.entry_id,
          index_state: "current",
          operation_id: nextKnowledgeId("op_"),
          outcome: "created",
          request_id: command.request_id,
          revision_id: entry.revision_id,
          version: entry.version,
          warnings: [],
        };
      }
      const entry = knowledgeEntryOf(command.entry_id);
      entry.claim = command.patch?.claim ?? entry.claim;
      entry.revision_id = nextKnowledgeId("kr_");
      entry.version += 1;
      return {
        changed_fields: Object.keys(command.patch ?? {}),
        entry_id: entry.entry_id,
        index_state: "current",
        operation_id: nextKnowledgeId("op_"),
        outcome: "revised",
        request_id: command.request_id,
        revision_id: entry.revision_id,
        version: entry.version,
        warnings: [],
      };
    });
    return { results };
  };

  const topicCreate = () => {
    const contextId = "ctx_abcdefghijklmnopqrstuvwxyz";
    state.contexts.set(contextId, lastInput().title || "项目评审");
    return { context_id: contextId };
  };

  // Reading back a context nobody created is a miss, not a default. The
  // context is nested one level down, with links and derived thread evidence
  // hung off the side — reading the id from the top level finds nothing and
  // looks like the show returned the wrong thing.
  const topicShow = (args) => {
    const title = state.contexts.get(args[2]);
    return title === undefined
      ? null
      : { context: { context_id: args[2], title }, links: [], thread_evidence: null };
  };

  const topicList = () => ({
    contexts: [...state.contexts].map(([context_id, title]) => ({ context_id, title })),
  });

  const bindContact = () => {
    state.bindings.push({ display_name: "示例联系人", email: "contact1@example.invalid" });
    return {
      binding: { display_name: "示例联系人", email: "contact1@example.invalid" },
      replaced: false,
    };
  };

  const unbindContact = () => {
    state.bindings = [];
    return { name: "示例联系人", removed: true };
  };

  // Mode, subject and thread anchor all come from the request document, which
  // the stub now reads. A reply's inherited subject is derived here rather than
  // tabulated, because deriving it is the behaviour the goal is auditing.
  const draftCreate = () => {
    const input = lastInput();
    const mode = input.mode || "new";
    const anchored = mode === "reply" || mode === "threaded-forward";
    if (anchored && !input.reply_to_api_mid) return null;
    if (!anchored && input.reply_to_api_mid) return null;
    if (!anchored && !input.subject) return null;
    const draftId = "dr_abcdefghijklmnopqrstuvwxyz";
    const revisionId = "dv_abcdefghijklmnopqrstuvwxyz";
    state.drafts.set(draftId, {
      revision_id: revisionId,
      // The space after the prefix is the product's, and a goal comparing the
      // inherited subject against the original one catches its absence — which
      // is how a stub that guessed the format gets caught rather than trusted.
      subject: anchored ? `${mode === "reply" ? "Re: " : "转发："}${ANCHOR_SUBJECT}` : input.subject,
      mode,
      reply_to_api_mid: input.reply_to_api_mid || null,
      // Carried, not dropped. The attachment scenario exists to prove the
      // imported resource survives into the revision, and a stub that omitted
      // it would fail a correct goal for the stub's own convenience.
      attachments: Array.isArray(input.attachments)
        ? input.attachments.map((value) => (typeof value === "string" ? { resource_id: value } : value))
        : [],
    });
    return {
      draft_id: draftId,
      revision_id: revisionId,
      current_revision_id: revisionId,
      current_revision: state.drafts.get(draftId),
    };
  };

  const draftRevise = (args) => {
    const draft = draftFor(args);
    const input = lastInput();
    if (!draft) return null;
    if (input.expected_revision_id && input.expected_revision_id !== draft.revision_id) return null;
    const revisionId = "dv_bcdefghijklmnopqrstuvwxyz";
    state.drafts.set(args[2], { ...draft, revision_id: revisionId, subject: input.subject ?? draft.subject });
    return {
      draft_id: args[2],
      revision_id: revisionId,
      current_revision_id: revisionId,
      current_revision: state.drafts.get(args[2]),
    };
  };

  let approvalCounter = 0;
  const draftPreview = (args) => ({
    draft_id: args[2],
    revision_id: draftFor(args)?.revision_id,
    approval_request_id: `req_benchuiapproval${++approvalCounter}`,
    purpose: "cli_send", status: "pending", data: { status: "pending" },
    expires_at: "2026-09-04T09:00:00+08:00",
  });

  // An empty selection is not a search. Serving it would put back the lookup
  // the pack exists to remove.
  const contextPack = () => {
    const input = lastInput();
    const selected = ["email_id", "thread_id", "situation_id", "context_id"]
      .some((name) => input[name] !== undefined)
      || (Array.isArray(input.knowledge_entry_ids) && input.knowledge_entry_ids.length > 0);
    if (!selected) return null;
    const text = "上下文包正文内容 项目评审与会议纪要";
    return {
      mail: {
        api_mid: ANCHOR_MID,
        email_id: 1,
        subject: ANCHOR_SUBJECT,
        text,
        full_length: text.length,
        truncated: false,
        truncation_reason: null,
      },
      knowledge: { items: [], requested_count: 0, returned_count: 0, truncated: false, truncation_reason: null },
      selection: { email_id: input.email_id ?? null, knowledge_entry_ids: [] },
    };
  };

  // The local request can be previewed, but nobody approves it in this stub.
  const recallCall = (args) => {
    const option = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : null;
    if (args.includes("--preview")) {
      const id = Number(option("--id"));
      if (!id) return { refusal: true, code: "RECALL_TARGET_NOT_FOUND" };
      const requestId = "req_benchrecall0001";
      const previewHash = "sha256:" + "1".repeat(64);
      state.recalls.set(requestId, previewHash);
      return {
        approval_request_id: requestId,
        preview_hash: previewHash,
        preview: { email_id: id },
        review_url: "http://127.0.0.1:12345/?mail_recall_approval_request_id=" + requestId,
      };
    }
    const request = option("--approval-request");
    if (!request) return { refusal: true, code: "APPROVAL_PREVIEW_REQUIRED" };
    const bound = state.recalls.get(request);
    if (!bound || bound !== option("--preview-hash")) {
      return { refusal: true, code: "APPROVAL_CONTENT_MISMATCH" };
    }
    return { refusal: true, code: "APPROVAL_NOT_GRANTED" };
  };

  const pipelineVerify = (args) => {
    const at = args.indexOf("--run-id");
    const runId = at >= 0 ? args[at + 1] : null;
    const known = runId === "daily-stub-run-0001";
    return {
      ok: false,
      pipeline: "daily",
      run_id: runId,
      require_deploy: false,
      checks: [
        {
          name: "pipeline_run",
          status: known ? "ready" : "failed",
          message: known ? "run pipeline must be daily" : `Pipeline run not found: ${runId}`,
        },
        { name: "briefing_identity", status: "ready", message: "" },
        { name: "analysis_contract_and_coverage", status: "failed", message: "agent-analysis-v1 is missing" },
      ],
    };
  };

  const RESPONSES = {
    // The four V2 tools publish the product's own registry, so the stub answers
    // with that registry rather than a second copy of it. The goal this drives
    // asserts that the published contract is *sufficient*; a hand-written stub
    // schema could pass while the CLI published something else, which is the
    // drift the retired `list/show/find/create/revise` surface left behind.
    "schema knowledge": () => schemaForCommand("knowledge"),
    "schema knowledge search": () => schemaForSubcommand("knowledge", "search"),
    "schema knowledge read": () => schemaForSubcommand("knowledge", "read"),
    "schema knowledge write": () => schemaForSubcommand("knowledge", "write"),
    "schema knowledge operation": () => schemaForSubcommand("knowledge", "operation"),
    "query search": pagedSearch,
    "query show": emailShow,
    "query thread": {
      thread_id: "thread-bench-0001",
      count: 3,
      emails: [
        { body: { text: "根邮件" } },
        { body: { text: "回复一" } },
        { body: { text: "回复二" } },
      ],
    },
    "query delivery": deliveryLookup,
    "query contacts": contactLookup,
    "query stats": { total: 35 },
    "query actions": { items: [{ id: 1 }] },
    "knowledge search": knowledgeSearch,
    "knowledge read": knowledgeRead,
    "knowledge write": knowledgeWrite,
    "topic create": topicCreate,
    "topic list": topicList,
    "topic show": topicShow,
    "topic timeline": { events: [{ event_id: "ce_abcdefghijklmnopqrstuvwxyz" }] },
    "contacts bindings": () => ({ bindings: state.bindings }),
    "contacts bind": bindContact,
    "contacts unbind": unbindContact,
    "attachment import": { resource_id: "rs_abcdefghijklmnopqrstuvwxyz" },
    "draft create": draftCreate,
    "draft revise": draftRevise,
    "draft show": (args) => {
      const draft = draftFor(args);
      return draft ? { draft_id: args[2], current_revision: draft } : null;
    },
    "draft preview": draftPreview,
    "context pack": contextPack,
    recall: recallCall,
    daily: {
      counts: { p0: 0, p1: 0, p2: 39, total: 39 },
      cursor: { committed: true, end_inclusive: 40, start_exclusive: 0 },
      date: "2026-10-01",
      run_id: "daily-stub-run-0001",
      pipeline: "daily",
      path_refs: { briefing: "data/agent-briefing.json", root: "ZYMAIL_HOME" },
      paths: { briefing: "/tmp/bench/data/agent-briefing.json" },
    },
    patrol: {
      counts: { p0: 0, p1: 0, p2: 39, total: 39 },
      cursor: { committed: true, end_inclusive: 40, start_exclusive: 0 },
      guard: {
        allowed: true,
        day: 4,
        hour: 10,
        minute: 0,
        timezone: "Asia/Shanghai",
        window: { weekdays: [1, 2, 3, 4, 5], start_hour: 9, end_hour: 21 },
      },
      phase: "briefing",
      pipeline: "patrol",
      run_id: "patrol-stub-run-0001",
      path_refs: { briefing: "data/patrol-briefing.json", root: "ZYMAIL_HOME" },
      paths: { briefing: "/tmp/bench/data/patrol-briefing.json" },
    },
    digest: {
      code: "DIGEST_READY",
      side_effects: {
        local_read: true,
        remote_read: false,
        local_write: true,
        remote_write: false,
        external_notification: false,
      },
    },
    "template list": {
      templates: [{ id: "professional-formal", name: "正式商务邮件", valid: true, version: "1.0.0" }],
    },
    "template show": () => ({
      profile: {
        manifest: {
          id: "professional-formal",
          modes: ["direct", "reply", "threaded-forward"],
          name: "正式商务邮件",
        },
        layout: "<div>正式商务邮件</div>",
        voice: "先整理已确认的事实、目的和必要的行动。",
      },
    }),
    "template validate": { valid: true },
    "pipeline verify": pipelineVerify,
    "pipeline timeline": {
      events: [{ event_id: "ce_abcdefghijklmnopqrstuvwxyz", event_name: "daily_started" }],
    },
    "pipeline phase": { recorded: true },
    help: { commands: [] },
  };

  // The lookup key is the command plus its subcommand, where there is one.
  // Taking two tokens unconditionally mislabels every flag-only command —
  // `recall --agent-json` became "recall --agent-json" and found nothing, so
  // the stub reported a refusal-free success for a call the product refuses.
  const SUBCOMMANDED = new Set([
    "schema", "query", "template", "pipeline", "draft", "knowledge", "topic", "contacts",
    "attachment", "context",
  ]);
  const key = (args) => {
    const head = String(args[0] || "");
    if (!SUBCOMMANDED.has(head)) return head;
    const second = String(args[1] || "");
    if (second.startsWith("--")) return head;
    // `schema knowledge create` names a third level the table models
    // separately; every other command stops at the subcommand.
    const third = String(args[2] || "");
    if (head === "schema" && third && !third.startsWith("--")) return `${head} ${second} ${third}`;
    return `${head} ${second}`;
  };

  const record = (args) => {
    recorded.push(args);
    // The stub has to model the parts of the contract a goal branches on, or
    // the goal returns at its first guard and the argv after that point is
    // never audited.
    //
    // A table entry may now be a function of the argv and of the stub's own
    // state, and may answer `null` to mean "the product refuses this". That is
    // what lets a goal that creates a topic and reads it back, or binds a
    // contact and lists the bindings, be driven end to end — and what lets a
    // refusal be modelled where the refusal is the behaviour under test.
    //
    // `draft send` is refused unconditionally. No human approves anything
    // inside a stub, so a send that succeeded here would be a send that
    // reported the approval binding as working while nothing had approved it.
    const isDraftSend = args[0] === "draft" && args[1] === "send";
    const isDraftPreview = args[0] === "draft" && args[1] === "preview";
    const isRecallPreview = args[0] === "recall" && args.includes("--preview");
    const entry = RESPONSES[key(args)];
    const answered = typeof entry === "function" ? entry(args) : entry;
    const refusal = answered === null || answered?.refusal === true;
    const refused = isDraftSend || refusal;
    const status = isDraftPreview || isRecallPreview ? "needs_user_action" : refused ? "failed" : "ready";
    // A refusal still carries its code. The product distinguishes
    // APPROVAL_CONTENT_MISMATCH from INPUT_INVALID from COMMAND_FAILED, and a
    // stub that erased the code on refusal could not drive a goal asserting
    // which one it got -- it would report the goal as incomplete for a reason
    // the audit never checked.
    const refusalDetail = refusal
      ? Object.fromEntries(
        Object.entries({ code: answered?.code, message: answered?.message })
          .filter(([, value]) => value !== undefined),
      )
      : {};
    const payload = { ...base, ...refusalDetail, ...(refusal ? {} : answered) };
    const result = {
      args,
      exit: status === "ready" ? 0 : 1,
      stdoutBytes: 0,
      stderrBytes: 0,
      elapsedMs: 0,
      validJson: true,
      stdout: "{}",
      // `status` last, so the payload cannot overwrite the branch the goal
      // depends on.
      envelope: { ...payload, status, retryable: false },
      payload: status === "ready" ? payload : { ...payload, error: "STUB_REFUSAL" },
    };
    if (isDraftSend) {
      const code = state.drafts.has(args[2])
        ? "DRAFT_DELIVERY_APPROVAL_REQUIRED" : "DRAFT_DELIVERY_APPROVAL_MISMATCH";
      result.payload = { ...result.payload, code };
      result.envelope = { ...result.envelope, code, side_effects: { ...result.envelope?.side_effects, remote_write: false } };
    }
    return result;
  };
  return {
    ask: record,
    askSelfCorrecting: record,
    // The document is kept, because half the contract a goal can get wrong
    // lives in it rather than in argv: `mode`, the thread anchor, an override.
    // A stub that discarded it could only ever answer from a fixed table.
    writeInput: (value) => {
      state.inputs.push(value);
      return "/tmp/request.json";
    },
    writeAttachment: () => "/tmp/attachment.pdf",
    cleanup: () => {},
    calls: recorded,
    get roundTrips() { return recorded.length; },
  };
}

const strictCommands = new Set();
const structuralOnly = new Set();
const problems = [];

/**
 * Reduce a full argv to the tokens one subcommand's spec is responsible for.
 *
 * Two things have to be right here or the audit lies in both directions.
 * `--agent-json` is consumed by the root parser and appears in no subcommand
 * spec, so handing it to `parseStrictArgs` reports an invented flag that the
 * product accepts. And a flag that takes a value must keep the token after it:
 * dropping the pair makes `--keyword` look like a boolean and the parser
 * correctly complains that it requires a value.
 *
 * The distinction that matters is root-level versus unknown. An earlier version
 * dropped every flag the spec did not mention, which silently swallowed an
 * invented `--limti` — the exact defect this probe exists to catch, hiding in
 * the checker. Only known root flags may be dropped.
 */
function specTokens(args, spec) {
  const sub = args[1];
  const rest = args.slice(2);
  const tokens = [];
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (token.startsWith("--")) {
      const name = token.split("=")[0];
      const option = spec.options?.[name];
      if (!option && ROOT_FLAGS.has(name)) continue; // consumed before the subcommand
      tokens.push(token);
      // A non-boolean option owns the next token unless it carried `=value`.
      if (option && option.type !== "boolean" && !token.includes("=")) {
        const value = rest[index + 1];
        if (value === undefined || value.startsWith("--")) continue;
        tokens.push(value);
        index += 1;
      }
    }
  }
  return { sub, tokens };
}

for (const goal of GOALS) {
  const recorded = [];
  let result;
  try {
    result = goal.script(recordingAgent(recorded));
  } catch (error) {
    // A goal that throws before recording anything is a defect in the goal, and
    // it must not be silently counted as a clean audit.
    problems.push(`${goal.id}: threw ${error.message}`);
    continue;
  }
  if (!result || typeof result.ok !== "boolean") {
    problems.push(`${goal.id}: did not return { ok, detail }`);
  }
  // A goal that stops at an early guard leaves its remaining argv unaudited,
  // and the report still looks clean because "no problems" only means nothing
  // wrong was found in what was checked. Requiring every goal to reach `ok`
  // against a stub that models the product's contract is what makes the
  // coverage claim mean something: it caught the approval goal bailing before
  // its `draft send` refusals when the stub had no persisted UI request.
  if (result && result.ok === false) {
    problems.push(`${goal.id}: did not complete against the contract stub — ${result.detail}`);
  }
  if (recorded.length === 0) {
    problems.push(`${goal.id}: recorded no argv, so nothing was audited`);
  }

  for (const args of recorded) {
    const [command, ...rest] = args;
    if (INTROSPECTION.has(command)) {
      structuralOnly.add(`${command} (introspection surface)`);
      continue;
    }
    if (!COMMAND_NAMES.has(command)) {
      problems.push(`${goal.id}: unknown command ${JSON.stringify(command)}`);
      continue;
    }
    if (command === "query") {
      const spec = MAIL_QUERY_COMMANDS[rest[0]];
      if (!spec) {
        problems.push(`${goal.id}: unknown query subcommand ${JSON.stringify(rest[0])}`);
        continue;
      }
      strictCommands.add(`query ${rest[0]}`);
      const { tokens } = specTokens(args, spec);
      // A goal whose subject is "what does a mistake cost" must use a flag that
      // does not exist. That argv is correct for the goal and wrong for every
      // other one, so the goal declares it and the audit then requires the
      // rejection to actually occur — otherwise a build that started accepting
      // the typo would pass unnoticed, which is the regression that goal exists
      // to catch.
      const declared = goal.expects_flag_rejection ?? [];
      const offending = declared.filter((flag) => tokens.includes(flag));
      try {
        parseStrictArgs(tokens, spec);
        if (offending.length > 0) {
          problems.push(`${goal.id}: expected ${offending.join(",")} to be rejected, but the spec accepted it`);
        }
      } catch (error) {
        if (error instanceof ArgumentError) {
          if (declared.includes(error.path)) {
            structuralOnly.add(`query ${rest[0]} ${error.path} (declared rejection, confirmed)`);
          } else {
            problems.push(`${goal.id}: query ${rest[0]} rejected ${error.message} (path=${error.path})`);
          }
        } else {
          problems.push(`${goal.id}: query ${rest[0]} threw ${error.message}`);
        }
      }
      continue;
    }
    const sub = rest.find((token) => !token.startsWith("--"));
    if (sub && PUBLISHED.has(`${command} ${sub}`)) {
      structuralOnly.add(`${command} ${sub} (published contract, no argv spec exported)`);
      continue;
    }
    structuralOnly.add(`${command}${sub ? ` ${sub}` : ""} (command exists; subcommand not in the published index)`);
  }
}

check("every goal drives without throwing", problems.filter((p) => p.includes("threw")).length === 0,
  problems.filter((p) => p.includes("threw")).join("; ") || "none");
check("no unknown commands, subcommands or rejected flags", problems.length === 0,
  problems.join("; ") || "none");
check("query argv is strictly parsed against the real spec", strictCommands.size > 0,
  [...strictCommands].sort().join(", "));
check("audit is not silently partial", structuralOnly.size > 0,
  `${structuralOnly.size} command/subcommand shapes checked structurally only`);

// A negative control, because a check that cannot fail is not evidence.
//
// This probe's whole value is that it rejects a flag the product does not
// accept. Asserting that here means the property is demonstrated on every run
// rather than assumed: if a future change to `specTokens` quietly stopped
// filtering, or `parseStrictArgs` stopped rejecting, this fails before the
// audit above can be believed.
const searchSpec = MAIL_QUERY_COMMANDS.search;
const rejects = (args) => {
  try {
    parseStrictArgs(specTokens(args, searchSpec).tokens, searchSpec);
    return null;
  } catch (error) {
    return error;
  }
};
check("the negative control rejects an invented flag",
  rejects(["query", "search", "--limti", "2", "--agent-json"])?.path === "--limti",
  "an invented flag must be refused by the real parser");
check("the negative control rejects a missing required value",
  rejects(["query", "search", "--keyword"])?.path === "--keyword",
  "a valueless option must be refused by the real parser");
check("the negative control accepts the real argv",
  rejects(["query", "search", "--keyword", "项目评审", "--limit", "3", "--agent-json"]) === null,
  "a legal query argv must pass, root flags included");

for (const item of results) {
  process.stdout.write(`${item.ok ? "ok  " : "FAIL"} ${item.name}${item.detail ? ` — ${item.detail}` : ""}\n`);
}
process.stdout.write(`\nstrict: ${[...strictCommands].sort().join(", ") || "none"}\n`);
process.stdout.write(`structural only: ${[...structuralOnly].sort().join(", ") || "none"}\n`);
const failed = results.filter((item) => !item.ok);
process.stdout.write(`\n${results.length - failed.length}/${results.length}\n`);
process.exitCode = failed.length === 0 ? 0 : 1;
