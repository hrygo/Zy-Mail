/**
 * Post-delivery verification for Coremail sends.
 *
 * Sending and verification are intentionally separate operations.  Once the
 * deliver endpoint has accepted a message, every later failure is represented
 * as SENT_UNVERIFIED; this module never calls deliver again.
 */
import { setTimeout as delay } from "node:timers/promises";
import { htmlToText } from "../constants.js";
import { buildEmailRecord, bumpWebuiDataVersion } from "../db/index.js";
import { persistEmailAndSenderExactlyOnce } from "./mail-capture-store.js";
import {
  applyThreadUpdates,
  extractMessageIds,
  normalizeMessageId,
  planServerThreadUpdates,
} from "./thread-resolver.js";
import { analyzeReferenceQuotes } from "./reference-quote.js";
import { authoredMailHtml, authoredSignatureBlocks } from "./mail-signature.js";
import { acquireMaintenanceLock, isPersistentDatabase, releaseMaintenanceLock } from "./maintenance-lock.js";

const DEFAULT_DELAYS = [0, 250, 750];

export function normalizeSentMid(value) {
  const raw = typeof value === "object" && value !== null
    ? (value.mid || value.id || value.api_mid || "")
    : value;
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

export function normalizeSentIdentity(sendResult) {
  const savedSent = typeof sendResult?.savedSent === "object" && sendResult.savedSent !== null
    ? sendResult.savedSent
    : null;
  const readMid = normalizeSentMid(sendResult?.mid || savedSent || sendResult);
  const rawMsid = savedSent?.msid ?? sendResult?.msid;
  const msid = String(rawMsid ?? "").trim();
  const serverMid = readMid && !/^\d+:/.test(readMid) && /^\d+$/.test(msid)
    ? `${msid}:${readMid}`
    : readMid;
  return {
    readMid,
    serverMid,
    aliases: [...new Set([serverMid, readMid].filter(Boolean))],
  };
}

function normalizedText(value) {
  return String(value || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function containsReplyText(actual, expected) {
  if (actual.includes(expected)) return true;
  // HTML block boundaries become whitespace in Coremail's text projection;
  // ignore only that presentation whitespace, not the quote boundary itself.
  return actual.replace(/\s+/g, "").includes(expected.replace(/\s+/g, ""));
}

function hasUserContent(message, userHtml) {
  const expectedHtml = normalizedText(userHtml);
  const expectedText = normalizedText(htmlToText(userHtml));
  if (!expectedHtml || !expectedText) return false;
  const html = String(message?.htmlBody || "");
  const analysis = analyzeReferenceQuotes(html);
  const firstQuote = analysis.blocks.find((block) => block.referenceAncestorDepth === 0);
  const replyHtml = firstQuote ? html.slice(0, firstQuote.start) : html;
  const actualHtml = normalizedText(replyHtml);
  const actualText = normalizedText(htmlToText(replyHtml));
  // Coremail may normalize the editor DOM (for example, splitting one user
  // paragraph into several <p> nodes).  Compare only the pre-quote region so
  // identical text in quoted history cannot satisfy the reply-content gate.
  return containsReplyText(actualHtml, expectedHtml) || containsReplyText(actualText, expectedText);
}

function signatureFailure(html, userHtml) {
  const [signature] = authoredSignatureBlocks(userHtml);
  if (!signature) return null;
  const observed = authoredSignatureBlocks(html);
  if (observed.length > 1) return "signature_duplicate";

  const compact = (value) => normalizedText(htmlToText(value)).replace(/\s+/g, "");
  const expectedText = compact(signature.html);
  if (!expectedText) {
    return observed.some((block) => compact(block.html)) ? "signature_unexpected" : null;
  }
  // Coremail can remove custom attributes or reflow paragraphs. Compare
  // occurrences against the approved body so a name mentioned in the body or
  // in a quoted message does not count as another signature.
  const approvedCount = compact(authoredMailHtml(userHtml)).split(expectedText).length;
  const observedCount = compact(authoredMailHtml(html)).split(expectedText).length;
  if (observedCount < approvedCount) return "signature_missing";
  return observedCount > approvedCount ? "signature_duplicate" : null;
}

export function countReferenceQuotes(value) {
  return analyzeReferenceQuotes(value).total;
}

/**
 * Advisory warning for a verified send whose Coremail conversation index has
 * not listed the message yet.  Never a failure and never a reason to resend.
 */
export function threadIndexWarning(pending) {
  if (pending !== true) return [];
  return [{
    code: "SERVER_THREAD_INDEX_PENDING",
    message: "投递已按回读内容验证；Coremail 会话索引当时尚未收录这封邮件，可用只读查询稍后复核",
  }];
}

/**
 * Compose the final send status from the verification and attachment gates.
 *
 * The gates are independent by design: the server thread map can lag index
 * propagation beyond the verification retry window, so an accepted message
 * with a retained staging snapshot still materializes its local attachments
 * while the send stays SENT_UNVERIFIED; failures keep the real cause.
 */
export function composeVerifiedStatus({ verification, attachmentMaterialization }) {
  const verificationReady = Boolean(verification?.ok);
  const attachmentReady = attachmentMaterialization?.status === "ready";
  return {
    ok: verificationReady && attachmentReady,
    status: verificationReady && attachmentReady ? "OK" : "SENT_UNVERIFIED",
    attachmentMaterialization,
    failures: [
      ...(verificationReady ? [] : (verification?.failures || [])),
      ...(attachmentReady ? [] : ["attachment_localization_pending"]),
    ],
  };
}

function apiMidAliases(value) {
  const raw = String(value || "").trim();
  if (!raw) return [];
  const withoutPrefix = raw.replace(/^\d+:/, "");
  return [...new Set([raw, withoutPrefix])];
}

function matchApiMid(map, targets) {
  const requested = [...new Set((Array.isArray(targets) ? targets : [targets])
    .map((value) => String(value || "").trim())
    .filter(Boolean))];
  const missing = {
    found: false,
    ambiguous: false,
    mode: null,
    requested,
    matchedApiMid: null,
    candidates: [],
  };
  if (!(map instanceof Map) || requested.length === 0) return missing;

  for (const target of requested) {
    if (map.has(target)) {
      return {
        found: true,
        ambiguous: false,
        mode: "exact",
        requested,
        matchedApiMid: target,
        candidates: [target],
      };
    }
  }

  const bareTargets = new Set(requested.flatMap(apiMidAliases).map((value) => value.replace(/^\d+:/, "")));
  const candidates = [...map.keys()]
    .map((value) => String(value || "").trim())
    .filter((value) => value && bareTargets.has(value.replace(/^\d+:/, "")))
    .sort();
  if (candidates.length === 1) {
    return {
      found: true,
      ambiguous: false,
      mode: "normalized_unique",
      requested,
      matchedApiMid: candidates[0],
      candidates,
    };
  }
  return {
    ...missing,
    ambiguous: candidates.length > 1,
    candidates,
  };
}

/** Validate the durable content and RFC headers returned by readMessage. */
export function validateSentMessage({ message, userHtml, targetMessageId = null, requireQuote = false } = {}) {
  const failures = [];
  if (!message || !normalizeMessageId(message.messageId)) failures.push("message_id_missing");
  if (!hasUserContent(message, userHtml)) failures.push("reply_content_missing");
  const signature = signatureFailure(String(message?.htmlBody || ""), userHtml);
  if (signature) failures.push(signature);

  if (targetMessageId) {
    const target = normalizeMessageId(targetMessageId);
    const inReplyTo = normalizeMessageId(message.inReplyTo);
    if (!target || inReplyTo !== target) failures.push("in_reply_to_mismatch");
    const references = extractMessageIds(message.references);
    if (!target || !references.includes(target)) failures.push("references_missing_target");
  }

  const quoteAnalysis = analyzeReferenceQuotes(message.htmlBody);
  const quoteCount = quoteAnalysis.total;
  if (requireQuote && quoteCount === 0) failures.push("reference_quote_missing");
  if (requireQuote && !quoteAnalysis.balanced) failures.push("reference_quote_malformed");
  if (requireQuote && quoteAnalysis.topLevel > 1) failures.push("reference_quote_duplicate");

  return {
    ok: failures.length === 0,
    failures,
    quoteCount,
    topLevelQuoteCount: quoteAnalysis.topLevel,
    quoteDepth: quoteAnalysis.maxDepth,
    quoteBalanced: quoteAnalysis.balanced,
  };
}

/**
 * Confirm that Coremail exposes both the original and newly sent message in
 * the same server thread.  The detailed API is preferred; the legacy Map
 * contract remains a safe fallback for older callers.
 *
 * Advisory only: the server thread index lags delivery by an unbounded amount,
 * so callers must treat a failure as "index not confirmed yet" rather than as
 * a failed delivery, and must not use an unconfirmed mapping to rewrite local
 * thread identity.
 */
export async function verifyServerThread({
  session,
  targetApiMid,
  sentApiMid,
  fids = [1, 3],
  maxPages = 1,
  limit = 30,
  concurrency = 8,
  signal,
} = {}) {
  if (!session) return { ok: false, failures: ["session_missing"] };

  const baseFids = Array.isArray(fids) && fids.length ? fids : [1, 3];
  const scanFids = baseFids.includes(3) ? [3, ...baseFids.filter((fid) => fid !== 3)] : [...baseFids];
  const targetMidGroups = [
    apiMidAliases(targetApiMid),
    [...new Set((Array.isArray(sentApiMid) ? sentApiMid : [sentApiMid]).flatMap(apiMidAliases))],
  ].filter((group) => group.length > 0);

  const options = { fids: scanFids, maxPages, limit, concurrency, targetMidGroups, ...(signal ? { signal } : {}) };
  try {
    signal?.throwIfAborted();
    let detailed;
    if (typeof session.getThreadMapDetailed === "function") {
      detailed = await session.getThreadMapDetailed(options);
    } else if (typeof session.getThreadMap === "function") {
      const map = await session.getThreadMap(options);
      detailed = { map, details: [] };
    } else {
      return { ok: false, failures: ["thread_api_unavailable"] };
    }
    signal?.throwIfAborted();
    const map = detailed?.map;
    const targetMatch = matchApiMid(map, targetApiMid);
    const sentMatch = matchApiMid(map, sentApiMid);
    const targetFound = targetMatch.found;
    const sentFound = sentMatch.found;
    if (targetMatch.ambiguous || sentMatch.ambiguous) {
      return {
        ok: false,
        failures: ["server_thread_member_ambiguous"],
        targetFound,
        sentFound,
        targetMatch,
        sentMatch,
      };
    }
    if (!targetFound || !sentFound) {
      return {
        ok: false,
        failures: ["server_thread_members_missing"],
        targetFound,
        sentFound,
        targetMatch,
        sentMatch,
      };
    }
    const targetRoot = map.get(targetMatch.matchedApiMid);
    const sentRoot = map.get(sentMatch.matchedApiMid);
    const rootHmid = typeof targetRoot === "string" ? targetRoot : targetRoot?.rootHmid;
    const sentRootHmid = typeof sentRoot === "string" ? sentRoot : sentRoot?.rootHmid;
    if (!rootHmid || rootHmid !== sentRootHmid) {
      return {
        ok: false,
        failures: ["server_thread_root_mismatch"],
        rootHmid,
        sentRootHmid,
        targetFound,
        sentFound,
        targetMatch,
        sentMatch,
      };
    }
    const rootApiMid = (typeof targetRoot === "object" ? targetRoot.rootApiMid : null)
      || (typeof sentRoot === "object" ? sentRoot.rootApiMid : null)
      || null;
    return {
      ok: true,
      rootHmid,
      rootApiMid,
      targetFound,
      sentFound,
      targetMatch,
      sentMatch,
      details: detailed.details || [],
    };
  } catch (error) {
    if (signal?.aborted) return { ok: false, failures: ["server_thread_timeout"] };
    return { ok: false, failures: ["server_thread_read_failed"], error: String(error?.message || error).slice(0, 300) };
  }
}

export async function verifySentDelivery({
  session,
  sendResult,
  userHtml,
  replyTo = null,
  targetMessage = null,
  requireQuote = Boolean(replyTo),
  fids = [1, 3],
  maxAttempts = 3,
  delays = DEFAULT_DELAYS,
  signal,
  threadTimeoutMs,
  sleep = (ms, signal) => delay(ms, undefined, { signal }),
} = {}) {
  const sentIdentity = normalizeSentIdentity(sendResult);
  const sentMid = sentIdentity.readMid;
  const sentServerMid = sentIdentity.serverMid;
  if (!sentMid) {
    return { ok: false, status: "SENT_UNVERIFIED", failures: ["saved_sent_mid_missing"], attempts: 0 };
  }
  const targetMessageId = normalizeMessageId(targetMessage?.messageId);
  if (replyTo && !targetMessageId) {
    return {
      ok: false,
      status: "SENT_UNVERIFIED",
      sentMid,
      sentServerMid,
      failures: ["reply_target_message_id_missing"],
      attempts: 0,
    };
  }

  const startedAt = performance.now();
  const readOptions = signal ? { signal, includeEmlFallback: Boolean(replyTo) } : undefined;
  let attempts = 0;
  let last = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      signal?.throwIfAborted();
      if (attempt > 1) await sleep(delays[attempt - 1] ?? delays[delays.length - 1] ?? 0, signal);
      signal?.throwIfAborted();
      attempts = attempt;
      const message = await session.readMessage(sentMid, readOptions);
      signal?.throwIfAborted();
      const content = validateSentMessage({ message, userHtml, targetMessageId, requireQuote });
      if (!content.ok) {
        last = { sentMid, sentServerMid, attempts: attempt, message, content, failures: content.failures };
        // A visible but incomplete index result may become complete on the
        // second/third read.  Continue read-only attempts; this never calls
        // the delivery endpoint again.
        continue;
      }

      // The Coremail thread index is a lagging cache, not delivery evidence.
      // On 2026-09-16 an accepted, readable, correctly threaded forward was
      // still absent from getThreadMapDetailed more than 40 minutes after the
      // send, while readMessage already returned its In-Reply-To and
      // References headers.  The lookup is therefore performed once (never
      // retried) and never downgrades a header-verified delivery to
      // SENT_UNVERIFIED; an unresolved index is reported as
      // `threadIndexPending` so the caller can surface it and reconcile later.
      const readbackMs = Math.round(performance.now() - startedAt);
      let threadLookupMs = 0;
      let serverThread = { ok: true, checked: false };
      if (replyTo) {
        const threadStartedAt = performance.now();
        const deadline = threadTimeoutMs === undefined ? undefined : AbortSignal.timeout(threadTimeoutMs);
        const threadSignal = signal && deadline ? AbortSignal.any([signal, deadline]) : (deadline ?? signal);
        serverThread = {
          ...(await verifyServerThread({
            session,
            targetApiMid: replyTo,
            sentApiMid: sentIdentity.aliases,
            fids,
            signal: threadSignal,
          })),
          checked: true,
        };
        threadLookupMs = Math.round(performance.now() - threadStartedAt);
      }
      return {
        ok: true,
        status: "OK",
        sentMid,
        sentServerMid,
        attempts: attempt,
        message,
        content,
        serverThread,
        threadIndexPending: Boolean(replyTo) && serverThread.ok !== true,
        readbackMs,
        threadLookupMs,
      };
    } catch (error) {
      if (signal?.aborted) {
        last = { ...last, sentMid, sentServerMid, attempts, failures: ["readback_timeout"] };
        break;
      }
      last = {
        sentMid,
        sentServerMid,
        attempts: attempt,
        failures: ["readback_failed"],
        error: String(error?.message || error).slice(0, 300),
      };
    }
  }
  return {
    ok: false,
    status: "SENT_UNVERIFIED",
    ...(last || { sentMid, sentServerMid, failures: ["readback_failed"] }),
    readbackMs: Math.round(performance.now() - startedAt),
    threadLookupMs: 0,
  };
}

/**
 * Apply the server-authoritative root to local rows already known by api_mid.
 * Capturing the sent row alone is insufficient when its reply target was
 * previously cached with a provisional RFC parent; both rows must converge.
 */
function applyServerThreadToLocalRows(db, { apiMids = [], serverThread = null } = {}) {
  if (!serverThread?.rootHmid || !Array.isArray(apiMids) || !apiMids.length) {
    return { updated: 0, missingApiMids: [], diagnostics: {} };
  }
  const requested = [...new Set(apiMids.flatMap(apiMidAliases))];
  if (!requested.length) return { updated: 0, missingApiMids: [], diagnostics: {} };
  const placeholders = requested.map(() => "?").join(",");
  const rows = db.prepare(`
    SELECT id, api_mid, message_id, thread_id, thread_source, thread_root_api_mid
      FROM emails
     WHERE api_mid IN (${placeholders})
  `).all(...requested);
  const localApiMids = new Set(rows.map((row) => String(row.api_mid || "")));
  const mappings = new Map();
  for (const apiMid of requested) {
    if (localApiMids.has(apiMid)) {
      mappings.set(apiMid, {
        rootHmid: serverThread.rootHmid,
        rootApiMid: serverThread.rootApiMid || null,
      });
    }
  }
  const plan = planServerThreadUpdates(rows, mappings);
  const missingApiMids = requested.filter((apiMid) => !localApiMids.has(apiMid));
  const locked = isPersistentDatabase(db);
  if (locked) acquireMaintenanceLock({ label: "sent thread reconciliation" });
  try {
    const applied = db.transaction(() => applyThreadUpdates(db, plan.updates, {
      now: new Date().toISOString(),
    }))();
    return { ...applied, missingApiMids, diagnostics: plan.diagnostics };
  } finally {
    if (locked) releaseMaintenanceLock();
  }
}

/**
 * Settle the exact inbound row that was replied to.
 *
 * A server-accepted reply makes the original mail read and handled locally:
 * `is_read` is set with `local_read_override=1` so background sync cannot
 * regress it, and `email_triage.state` converges to 'handled' without bumping
 * the version when it is already handled (idempotent).  Only the single row
 * matched by the Coremail api_mid aliases is touched — never the whole thread.
 */
export function markReplyTargetSettled(db, { replyTo } = {}) {
  const requested = [...new Set(apiMidAliases(replyTo))];
  const empty = { emailId: null, readUpdated: 0, triageUpdated: 0, ambiguous: false, relatedPendingCount: 0 };
  if (!db || requested.length === 0) return empty;

  const placeholders = requested.map(() => "?").join(",");
  let rows = db.prepare(`
    SELECT id, is_read
      FROM emails
     WHERE direction = 'inbound' AND api_mid IN (${placeholders})
     ORDER BY id ASC
  `).all(...requested);

  // The stored row can carry the Coremail `N:` msid prefix while the caller
  // supplied a bare mid.  Fall back to comparing the stored suffix so a bare
  // replyTo matches a prefixed api_mid too; the indexed fast path above always
  // wins when it returns rows.
  if (!rows.length) {
    const bareRequested = [...new Set(requested.map((value) => value.replace(/^\d+:/, "")))];
    if (bareRequested.length) {
      const barePlaceholders = bareRequested.map(() => "?").join(",");
      rows = db.prepare(`
        SELECT id, is_read
          FROM emails
         WHERE direction = 'inbound'
           AND instr(api_mid, ':') > 0
           AND substr(api_mid, instr(api_mid, ':') + 1) IN (${barePlaceholders})
         ORDER BY id ASC
      `).all(...bareRequested);
    }
  }
  if (!rows.length) return empty;

  const ambiguous = rows.length > 1;
  if (ambiguous) {
    // Redacted diagnostic: count only — never the api_mid, email id, or subject.
    console.warn(`[send-verification] reply target settle matched ${rows.length} inbound rows; using the lowest id`);
  }
  const emailId = Number(rows[0].id);
  const locked = isPersistentDatabase(db);
  if (locked) acquireMaintenanceLock({ label: "reply target settle" });
  try {
    const settled = db.transaction(() => {
      const readUpdated = db.prepare(`
        UPDATE emails
           SET is_read = 1, local_read_override = 1
         WHERE id = ? AND (is_read = 0 OR COALESCE(local_read_override, 0) = 0)
      `).run(emailId).changes;
      const existing = db.prepare("SELECT state FROM email_triage WHERE email_id = ?").get(emailId);
      let triageUpdated = 0;
      if (!existing) {
        db.prepare(`
          INSERT INTO email_triage (email_id, state, snoozed_until, version, created_at, updated_at)
          VALUES (?, 'handled', NULL, 1, datetime('now'), datetime('now'))
        `).run(emailId);
        triageUpdated = 1;
      } else if (existing.state !== "handled") {
        db.prepare(`
          UPDATE email_triage
             SET state = 'handled', snoozed_until = NULL, version = version + 1, updated_at = datetime('now')
           WHERE email_id = ?
        `).run(emailId);
        triageUpdated = 1;
      }
      return { readUpdated, triageUpdated };
    })();
    const relatedPendingCount = countPendingActions(db, emailId);
    return { emailId, readUpdated: settled.readUpdated, triageUpdated: settled.triageUpdated, ambiguous, relatedPendingCount };
  } finally {
    if (locked) releaseMaintenanceLock();
  }
}

/**
 * Count the reply target's still-pending action items.
 *
 * A settled reply target keeps its actions untouched: "replied" never proves
 * the work is done. The count is returned alongside the settle result so the
 * send receipt can point at the exact leftover work instead of hiding it.
 */
export function countPendingActions(db, emailId) {
  const id = Number(emailId);
  if (!db || !Number.isSafeInteger(id) || id < 1) return 0;
  try {
    const row = db.prepare("SELECT COUNT(*) AS count FROM action_items WHERE email_id = ? AND status = 'pending'").get(id);
    const count = Number(row?.count || 0);
    return Number.isSafeInteger(count) && count >= 0 ? count : 0;
  } catch {
    return 0;
  }
}

/**
 * Settle the replied-to inbound row after a server-accepted send, independently
 * of whether the sent message itself was observable and persisted.  The WebUI
 * data version is bumped only when the settle actually changed local state.
 */
export function settleReplyTargetAfterSend(db, { replyTo } = {}) {
  const settle = markReplyTargetSettled(db, { replyTo });
  if (!db || !replyTo) return settle;
  if (settle.readUpdated || settle.triageUpdated) {
    const locked = isPersistentDatabase(db);
    if (locked) acquireMaintenanceLock({ label: "reply target settle version" });
    try {
      bumpWebuiDataVersion(db);
    } finally {
      if (locked) releaseMaintenanceLock();
    }
  }
  return settle;
}

/** Persist the exact observed sent message; never synthesize a sent row. */
export function persistObservedSentMessage(db, {
  message,
  serverThread = null,
  serverApiMids = [],
  batchId = `send-${Date.now()}`,
  replyTo = null,
  markReplyTarget = false,
} = {}) {
  const messageId = normalizeMessageId(message?.messageId);
  if (!messageId) throw new Error("persistVerifiedSentMessage: message_id missing");
  const record = buildEmailRecord(message, {
    message_id: messageId,
    source: "sent",
    direction: "outbound",
    batchId,
    isRead: 1,
    threadId: serverThread?.rootHmid || undefined,
    threadSource: serverThread?.rootHmid ? "server" : message.threadSource,
    threadRootApiMid: serverThread?.rootApiMid || message.threadRootApiMid,
  });
  const persistence = persistEmailAndSenderExactlyOnce(db, {
    record,
    messageId,
    direction: "outbound",
    level: "P2",
    attachments: message.attachments || [],
  });
  const threadReconciliation = applyServerThreadToLocalRows(db, { apiMids: serverApiMids, serverThread });
  const replyTarget = markReplyTarget && replyTo
    ? markReplyTargetSettled(db, { replyTo })
    : { emailId: null, readUpdated: 0, triageUpdated: 0, ambiguous: false, relatedPendingCount: 0 };
  if (persistence.inserted || persistence.enriched || threadReconciliation.updated
    || replyTarget.readUpdated || replyTarget.triageUpdated) {
    const locked = isPersistentDatabase(db);
    if (locked) acquireMaintenanceLock({ label: "sent data version" });
    try {
      bumpWebuiDataVersion(db);
    } finally {
      if (locked) releaseMaintenanceLock();
    }
  }
  return { ...persistence, threadReconciliation, replyTarget };
}

// Kept as a compatibility alias for callers that only persist after a fully
// verified delivery.  The implementation is intentionally also used for a
// readback-incomplete message so accepted mail is not lost locally.
export const persistVerifiedSentMessage = persistObservedSentMessage;

export async function verifyAndPersistSentMessage({ db, persistOnUnverified = false, ...options } = {}) {
  const verification = await verifySentDelivery(options);
  // Only a confirmed server thread may rewrite local thread identity.  A
  // pending, ambiguous, missing or mismatched mapping keeps the identity that
  // the verified headers already proved.
  const confirmedServerThread = verification.serverThread?.ok === true ? verification.serverThread : null;
  if (!verification.ok) {
    if (!persistOnUnverified || !db || !verification.message) {
      if (options.markReplyTarget === true) {
        settleReplyTargetAfterSend(db, { replyTo: options.replyTo ?? null });
      }
      return verification;
    }
    try {
      const persisted = persistObservedSentMessage(db, {
        message: verification.message,
        serverThread: confirmedServerThread,
        serverApiMids: [options.replyTo, verification.sentServerMid, verification.sentMid, verification.message?.mid],
        replyTo: options.replyTo ?? null,
        markReplyTarget: options.markReplyTarget === true,
      });
      return { ...verification, persisted: true, persistence: persisted };
    } catch (error) {
      return {
        ...verification,
        persisted: false,
        failures: [...(verification.failures || []), "local_persist_failed"],
        persistenceFailure: String(error?.message || error).slice(0, 300),
      };
    }
  }
  if (!db) return { ...verification, persisted: false, persistenceFailure: "db_missing" };
  try {
    const persisted = persistObservedSentMessage(db, {
      message: verification.message,
      serverThread: confirmedServerThread,
      serverApiMids: [options.replyTo, verification.sentServerMid, verification.sentMid, verification.message?.mid],
      replyTo: options.replyTo ?? null,
      markReplyTarget: options.markReplyTarget === true,
    });
    return { ...verification, persisted: true, persistence: persisted };
  } catch (error) {
    return {
      ...verification,
      ok: false,
      status: "SENT_UNVERIFIED",
      failures: ["local_persist_failed"],
      error: String(error?.message || error).slice(0, 300),
    };
  }
}
