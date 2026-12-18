const LEVELS = Object.freeze(["P0", "P1", "P2"]);

function requireBriefing(briefing) {
  if (!briefing || typeof briefing !== "object") throw new TypeError("briefing is required");
  if (!Array.isArray(briefing.emails)) throw new TypeError("briefing.emails must be an array");
  if (typeof briefing.run_id !== "string" || briefing.run_id.length === 0) throw new TypeError("briefing.run_id is required");
  return briefing;
}

function countsFor(briefing) {
  const counts = { total: briefing.emails.length, p0: 0, p1: 0, p2: 0 };
  for (const email of briefing.emails) {
    const level = String(email?.level || "P2").toLowerCase();
    if (Object.hasOwn(counts, level) && level !== "total") counts[level] += 1;
  }
  return counts;
}

function nonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function copyIfArray(value) {
  return Array.isArray(value) ? value.slice() : [];
}

function attachmentNames(email) {
  const names = email?.attachmentNames || email?.attachment_names;
  return Array.isArray(names) ? names.filter((name) => typeof name === "string" && name.length > 0) : [];
}

function projectEmail(email) {
  const names = attachmentNames(email);
  return {
    db_id: email?.db_id ?? email?.id ?? null,
    mail_index: email?.mail_index ?? email?.db_id ?? email?.id ?? null,
    api_mid: typeof email?.api_mid === "string" && email.api_mid.trim() ? email.api_mid : null,
    message_id: email?.message_id || "",
    level: LEVELS.includes(email?.level) ? email.level : "P2",
    date: email?.date || "",
    subject: email?.subject || "(无主题)",
    from: email?.from || "",
    to: email?.to || "",
    cc: email?.cc || "",
    to_list: Array.isArray(email?.to_list) ? email.to_list.slice() : null,
    cc_list: Array.isArray(email?.cc_list) ? email.cc_list.slice() : null,
    text: email?.text || "",
    text_truncated: email?.text_truncated === true,
    has_attachment: Boolean(email?.hasAttachments || email?.has_attachment || names.length > 0),
    attachment_names: names,
    attachments: (email?.attachments||[]).map(a=>({...a,read_ranges:[]})),
    thread_id: email?.thread_id || null,
    thread_size: nonNegativeInteger(email?.thread_size) ? email.thread_size : 1,
    thread_peers: copyIfArray(email?.thread_peers),
    replied_by_me: email?.replied_by_me === true,
    replied_at: email?.replied_at || null,
    reply_subject: email?.reply_subject || null,
    deadlines: copyIfArray(email?.deadlines),
    analysis_hints: copyIfArray(email?.analysis_hints),
  };
}

/**
 * Build a compact, derived view for Agent analysis. The complete briefing
 * remains the source of truth; this view intentionally omits contact
 * inventories and other fields that are not needed to write the analysis.
 *
 * `api_mid` is kept on every email because it is the stable Coremail identity
 * the Agent needs for provenanced writes: threaded replies (`--reply-to`) and
 * knowledge `source_refs`. `message_id` is an RFC identity and cannot stand in
 * for it. It is null for legacy rows fetched before the API pipeline.
 */
export function buildDailyAnalysisPack(briefing, { evidence = null } = {}) {
  const source = requireBriefing(briefing);
  return {
    schema_version: source.analysis_contract==='agent-analysis-v2'?2:1,
    kind: "daily-analysis-input",
    source: "briefing-v2",
    pipeline: source.pipeline,
    run_id: source.run_id,
    generated_at: source.generated_at || null,
    cursor: source.cursor ? { ...source.cursor } : null,
    counts: countsFor(source),
    dates: Array.isArray(source.dates)
      ? source.dates.map((date) => ({
        date: date.date,
        count: date.count,
        text_limit: date.text_limit,
        guidance: date.guidance,
      }))
      : [],
    threads: Array.isArray(source.threads) ? source.threads.map((thread) => ({ ...thread })) : [],
    emails: source.emails.map(email=>{
      const projected=projectEmail(email);
      projected.attachments=projected.attachments.map(a=>({...a,source_ref:evidence?.items.find(r=>r.attachment_id===a.attachment_id)?.source_ref??null}));
      return projected;
    }),
    ...(evidence ? {evidence_refs:evidence.items,run_fingerprint:evidence.run_fingerprint} : {}),
  };
}

/**
 * Pre-populate only stable identity and classification fields. Empty values
 * deliberately do not satisfy agent-analysis-v1 until the Agent fills them.
 */
export function buildAnalysisScaffold(briefing) {
  const source = requireBriefing(briefing);
  return {
    schema_version: source.analysis_contract==='agent-analysis-v2'?2:1,
    kind: "agent-analysis-scaffold",
    source: "briefing-v2",
    pipeline: source.pipeline,
    run_id: source.run_id,
    cursor: source.cursor ? { ...source.cursor } : null,
    counts: countsFor(source),
    summary: "",
    messages: source.emails.map((email) => ({
      message_id: email.message_id || "",
      mail_index: email.mail_index ?? email.db_id ?? email.id ?? null,
      level: LEVELS.includes(email.level) ? email.level : "P2",
      subject: email.subject || "(无主题)",
      facts: [],
      interpretation: "",
      action_state: "unknown",
      ...(source.analysis_contract==='agent-analysis-v2'?{knowledge_assessment:{decision:'insufficient',reason:''}}:{}),
    })),
    connections: [],
    actions: [],
    ...(source.analysis_contract==='agent-analysis-v2'?{context_fingerprint:'',knowledge_proposals:[]}:{}),
  };
}

export function validateDailyAnalysisPack(pack, briefing) {
  const errors = [];
  try { requireBriefing(briefing); } catch (error) {
    return { valid: false, errors: [error.message] };
  }
  if (!pack || typeof pack !== "object") errors.push("pack must be an object");
  if (![1,2].includes(pack?.schema_version)) errors.push("schema_version must be 1 or 2");
  if (pack?.kind !== "daily-analysis-input") errors.push("kind must be daily-analysis-input");
  if (pack?.source !== "briefing-v2") errors.push("source must be briefing-v2");
  if (pack?.pipeline !== briefing.pipeline) errors.push("pipeline does not match briefing");
  if (pack?.run_id !== briefing.run_id) errors.push("run_id does not match briefing");
  if (JSON.stringify(pack?.cursor) !== JSON.stringify(briefing.cursor)) errors.push("cursor does not match briefing");
  if (!Array.isArray(pack?.emails)) errors.push("emails must be an array");

  const expectedIds = briefing.emails.map((email) => email.message_id);
  const actualIds = Array.isArray(pack?.emails) ? pack.emails.map((email) => email.message_id) : [];
  if (actualIds.length !== expectedIds.length) errors.push("email count does not match briefing");
  if (new Set(actualIds).size !== actualIds.length) errors.push("email identities must be unique");
  if (JSON.stringify(actualIds) !== JSON.stringify(expectedIds)) errors.push("email identities do not match briefing order");
  if (JSON.stringify(pack?.counts) !== JSON.stringify(countsFor(briefing))) errors.push("counts do not match briefing");
  return errors.length === 0 ? { valid: true } : { valid: false, errors };
}

export function assertDailyAnalysisPack(pack, briefing) {
  const result = validateDailyAnalysisPack(pack, briefing);
  if (!result.valid) {
    const error = new Error(`Invalid daily analysis input: ${result.errors.join("; ")}`);
    error.code = "ANALYSIS_PACK_INVALID";
    error.data = { details: result.errors };
    throw error;
  }
  return pack;
}

