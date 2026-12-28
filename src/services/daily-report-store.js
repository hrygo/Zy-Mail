import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { computeDailyActionAdmissionKey } from "../artifacts/builders.js";
import {
  LEVEL_RANK,
  attentionRank,
  computeReportSignals,
  extractPromotedP2Risks,
  sortDailyActions,
} from "../artifacts/daily-view-model.js";
import { contentDigest } from "../cli/agent-result.js";
import { bumpWebuiDataVersion, LEVEL_SUBQUERY } from "../db/index.js";
import { paths } from "../paths.js";
import { makeDailyWorkflowReport } from "./daily-workflow-report.js";
import { EFFECTIVE_TRIAGE_SQL, THREAD_REPLIED_SQL, TRIAGE_JOIN_SQL } from "./mail-query-sql.js";
import { currentDailyArtifactManifest, listRunMarkdown } from "./pipeline-artifacts.js";

const emptyBackfillCache = new WeakMap();
const SAFE_RUN_ID_RE = /^[A-Za-z0-9._-]+$/;

function bumpDataVersionSafe(db) {
  try {
    bumpWebuiDataVersion(db);
  } catch {
    // Lightweight unit test fixtures may omit webui_meta.
  }
}

export function hasDailyReportsTable(db) {
  if (!db || typeof db.prepare !== "function") return false;
  try {
    return Boolean(
      db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'daily_reports'").get(),
    );
  } catch {
    return false;
  }
}

function normalizeCounts(counts, payload) {
  if (counts && typeof counts === "object") {
    if (Number.isFinite(counts.total)) {
      return {
        total: Number(counts.total || 0),
        p0: Number(counts.p0 ?? counts.P0 ?? 0),
        p1: Number(counts.p1 ?? counts.P1 ?? 0),
        p2: Number(counts.p2 ?? counts.P2 ?? 0),
      };
    }
    if (Number.isFinite(counts.P0) || Number.isFinite(counts.P1) || Number.isFinite(counts.P2)) {
      const p0 = Number(counts.P0 || 0);
      const p1 = Number(counts.P1 || 0);
      const p2 = Number(counts.P2 || 0);
      return { total: p0 + p1 + p2, p0, p1, p2 };
    }
  }
  const priorities = Array.isArray(payload?.priorities) ? payload.priorities : [];
  const otherMessages = Array.isArray(payload?.other_messages) ? payload.other_messages : [];
  const p0 = priorities.filter((item) => item?.level === "P0").length;
  const p1 = priorities.filter((item) => item?.level === "P1").length;
  const p2 = otherMessages.length;
  return { total: p0 + p1 + p2, p0, p1, p2 };
}

function parseJsonSafe(raw, fallback) {
  if (!raw || typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function buildActionAdmissionKey(messageId, action) {
  if (!messageId || action?.disposition !== "create" || !action?.responsibility?.kind) return null;
  try {
    return computeDailyActionAdmissionKey({
      messageId,
      description: action.description,
      outcome: action.outcome,
      responsibility: action.responsibility.kind,
    });
  } catch {
    return null;
  }
}

function normalizeActionDescription(value) {
  return String(value ?? "").trim().replace(/\s+/g, " ");
}

function sanitizePublicActionItem(row) {
  if (!row) return null;
  const { feishu_task_id: feishuTaskId, ...rest } = row;
  return {
    ...rest,
    feishu_linked: Boolean(feishuTaskId),
  };
}

function defaultReportTitle(reportDate, batchSeq) {
  return batchSeq > 1 ? `${reportDate} 晨间日报（第 ${batchSeq} 批）` : `${reportDate} 晨间日报`;
}

function sanitizeDeliveryPayload(delivery) {
  if (!delivery || typeof delivery !== "object") return null;
  const clean = {};
  for (const [key, value] of Object.entries(delivery)) {
    if (!value || typeof value !== "object") continue;
    clean[key] = {
      ...(value.status ? { status: String(value.status) } : {}),
      ...(value.reason_code ? { reason_code: String(value.reason_code) } : {}),
      ...(Number.isSafeInteger(value.confirmed) ? { confirmed: value.confirmed } : {}),
      ...(Number.isSafeInteger(value.planned) ? { planned: value.planned } : {}),
      ...(Number.isSafeInteger(value.inserted) ? { inserted: value.inserted } : {}),
      ...(Number.isSafeInteger(value.archived) ? { archived: value.archived } : {}),
    };
  }
  return clean;
}

export function deriveDeliveryStatusFromEffects(effects, slotState = null) {
  if (slotState === "blocked") return "failed";
  if (!effects || typeof effects !== "object") {
    if (slotState === "finished") return "delivered";
    if (slotState === "reconcile") return "failed";
    return "local_ready";
  }
  const values = Object.values(effects).filter((entry) => entry && typeof entry === "object");
  const active = values.filter((entry) => entry.status !== "skipped");
  if (active.length === 0) {
    if (slotState === "finished") return "delivered";
    if (slotState === "reconcile") return "failed";
    return "local_ready";
  }
  const hasConfirmed = active.some((entry) => entry.status === "confirmed");
  const hasFailureOrUnknown = active.some((entry) =>
    ["failed", "blocked", "unknown", "sent_unverified"].includes(entry.status),
  );
  if (active.every((entry) => entry.status === "confirmed")) {
    return slotState === "reconcile" ? "partial" : "delivered";
  }
  if (hasConfirmed) return "partial";
  if (hasFailureOrUnknown || slotState === "reconcile") return "failed";
  return slotState === "finished" ? "delivered" : "local_ready";
}

function chunkArray(items, size = 500) {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function computeSummaryPreview(summary) {
  const clean = String(summary ?? "").trim().replace(/\s+/g, " ");
  if (clean.length <= 160) return clean;
  return `${clean.slice(0, 159)}…`;
}

function extractConnectionEmailIds(conn) {
  if (!conn || typeof conn !== "object") return [];
  const candidates = [conn.mail_indexes, conn.email_ids, conn.mails, conn.emails];
  const ids = [];
  const seen = new Set();
  for (const list of candidates) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const raw = entry && typeof entry === "object"
        ? (entry.mail_index ?? entry.email_id ?? entry.id)
        : entry;
      const id = Number(raw);
      if (Number.isSafeInteger(id) && id > 0 && !seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
  }
  return ids;
}

function firstNonEmptyText(obj, keys) {
  for (const key of keys) {
    const val = obj?.[key];
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed) return trimmed;
    }
  }
  return "";
}

function extractConnectionSummary(conn) {
  if (!conn || typeof conn !== "object") return null;
  const heading = firstNonEmptyText(conn, ["topic", "title", "theme", "label"]);
  const body = firstNonEmptyText(conn, ["description", "summary", "reason", "relation", "note", "detail", "insight"]);
  if (heading && body && heading !== body && !body.startsWith(heading)) {
    return `${heading}：${body}`;
  }
  return body || heading || null;
}

function collectEmailAndActionIds(payloads) {
  const emailIds = new Set();
  const existingActionIds = new Set();
  for (const payload of payloads) {
    const priorities = Array.isArray(payload?.priorities) ? payload.priorities : [];
    const otherMessages = Array.isArray(payload?.other_messages) ? payload.other_messages : [];
    const actions = Array.isArray(payload?.actions) ? payload.actions : [];
    const connections = Array.isArray(payload?.connections) ? payload.connections : [];

    for (const item of [...priorities, ...otherMessages, ...actions]) {
      const id = Number(item?.mail_index);
      if (Number.isSafeInteger(id) && id > 0) emailIds.add(id);
    }
    for (const action of actions) {
      const refId = Number(action?.existing_action?.action_id);
      if (Number.isSafeInteger(refId) && refId > 0) existingActionIds.add(refId);
    }
    for (const conn of connections) {
      for (const id of extractConnectionEmailIds(conn)) {
        emailIds.add(id);
      }
    }
  }
  return { emailIds: [...emailIds], existingActionIds: [...existingActionIds] };
}

function batchLoadProgressContext(db, payloads, { includeEmailDetails = false } = {}) {
  const liveEmailMap = new Map();
  const actionsByEmailId = new Map();
  const actionById = new Map();
  const { emailIds, existingActionIds } = collectEmailAndActionIds(payloads);

  for (const chunk of chunkArray(emailIds)) {
    const placeholders = chunk.map(() => "?").join(", ");
    const emailRows = includeEmailDetails
      ? db.prepare(`
          SELECT
            e.id,
            e.message_id,
            e.subject,
            e.from_name,
            e.from_addr,
            e.date,
            e.thread_id,
            COALESCE(e.is_read, 0) AS is_read,
            COALESCE(e.has_attachment, 0) AS has_attachment,
            c.level,
            (${EFFECTIVE_TRIAGE_SQL}) AS triage_state,
            et.state AS raw_triage_state,
            COALESCE(et.version, 0) AS triage_version,
            CASE
              WHEN e.direction <> 'inbound' THEN 'not_applicable'
              WHEN e.thread_id IS NULL OR TRIM(e.thread_id) = '' THEN 'unknown'
              WHEN (${THREAD_REPLIED_SQL}) THEN 'replied'
              ELSE 'unreplied'
            END AS reply_status,
            (SELECT COUNT(*) FROM action_items ai WHERE ai.email_id = e.id AND ai.status = 'pending') AS pending_action_count
          FROM emails e
          LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
          ${TRIAGE_JOIN_SQL}
          WHERE e.id IN (${placeholders})
        `).all(...chunk)
      : db.prepare(`
          SELECT
            e.id,
            e.message_id,
            (${EFFECTIVE_TRIAGE_SQL}) AS triage_state,
            et.state AS raw_triage_state
          FROM emails e
          LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
          ${TRIAGE_JOIN_SQL}
          WHERE e.id IN (${placeholders})
        `).all(...chunk);

    for (const emailRow of emailRows) {
      liveEmailMap.set(Number(emailRow.id), emailRow);
    }

    const actionRows = db.prepare(`
      SELECT id, email_id, description, deadline, priority, status, version, planned_for, snoozed_until, situation_id, admission_key, outcome, feishu_task_id
      FROM action_items
      WHERE email_id IN (${placeholders})
      ORDER BY id ASC
    `).all(...chunk);
    for (const actionRow of actionRows) {
      const sanitized = sanitizePublicActionItem(actionRow);
      actionById.set(Number(actionRow.id), sanitized);
      if (!actionsByEmailId.has(Number(actionRow.email_id))) {
        actionsByEmailId.set(Number(actionRow.email_id), []);
      }
      actionsByEmailId.get(Number(actionRow.email_id)).push(sanitized);
    }
  }

  if (existingActionIds.length > 0) {
    const missingIds = existingActionIds.filter((id) => !actionById.has(id));
    for (const chunk of chunkArray(missingIds)) {
      const placeholders = chunk.map(() => "?").join(", ");
      const relatedRows = db.prepare(`
        SELECT id, email_id, description, deadline, priority, status, version, planned_for, snoozed_until, situation_id, admission_key, outcome, feishu_task_id
        FROM action_items
        WHERE id IN (${placeholders})
      `).all(...chunk);
      for (const actionRow of relatedRows) {
        actionById.set(Number(actionRow.id), sanitizePublicActionItem(actionRow));
      }
    }
  }

  return { liveEmailMap, actionsByEmailId, actionById };
}

function matchLiveAction(action, liveEmail, actionsByEmailId, actionById) {
  const emailId = Number(action?.mail_index);
  const candidates = actionsByEmailId.get(emailId) || [];
  const disposition = action?.disposition || "create";
  const targetDesc = normalizeActionDescription(action?.description);

  if (disposition === "create") {
    const admissionKey = buildActionAdmissionKey(liveEmail?.message_id, action);
    return (admissionKey && candidates.find((c) => c.admission_key === admissionKey))
      || candidates.find((c) => normalizeActionDescription(c.description) === targetDesc)
      || null;
  }
  if (disposition === "relate") {
    const refId = Number(action?.existing_action?.action_id);
    if (Number.isSafeInteger(refId) && refId > 0) {
      return actionById.get(refId) || null;
    }
    return null;
  }
  if (disposition === "suggest") {
    return candidates.find((c) => normalizeActionDescription(c.description) === targetDesc) || null;
  }
  return null;
}

function computeReportProgressFromMaps(payload, { liveEmailMap, actionsByEmailId, actionById }) {
  const priorities = Array.isArray(payload?.priorities) ? payload.priorities : [];
  const otherMessages = Array.isArray(payload?.other_messages) ? payload.other_messages : [];
  const actions = Array.isArray(payload?.actions) ? payload.actions : [];

  const isEmailEffectivelyHandled = (emailId, live) => {
    const state = live?.triage_state ?? null;
    if (state === "handled" || state === "spam") return true;
    if (live?.raw_triage_state != null) return false;
    const emailActions = actionsByEmailId.get(emailId);
    if (!emailActions || emailActions.length === 0) return false;
    return emailActions.every((item) => item.status === "done" || item.status === "skipped");
  };

  let handledEmails = 0;
  let priorityHandled = 0;
  for (const item of priorities) {
    const emailId = Number(item?.mail_index);
    const live = liveEmailMap.get(emailId);
    if (isEmailEffectivelyHandled(emailId, live)) {
      handledEmails += 1;
      priorityHandled += 1;
    }
  }
  for (const item of otherMessages) {
    const emailId = Number(item?.mail_index);
    const live = liveEmailMap.get(emailId);
    if (isEmailEffectivelyHandled(emailId, live)) {
      handledEmails += 1;
    }
  }

  let createdActions = 0;
  let completedActions = 0;
  let suggestTotal = 0;
  let suggestAdopted = 0;

  for (const action of actions) {
    const emailId = Number(action?.mail_index);
    const liveEmail = liveEmailMap.get(emailId);
    const disposition = action?.disposition || "create";
    const matched = matchLiveAction(action, liveEmail, actionsByEmailId, actionById);

    if (disposition === "create") {
      createdActions += 1;
      if (matched && (matched.status === "done" || matched.status === "skipped")) {
        completedActions += 1;
      }
    } else if (disposition === "suggest") {
      suggestTotal += 1;
      if (matched) suggestAdopted += 1;
    }
  }

  const priorityTotal = priorities.length;
  const totalEmails = priorities.length + otherMessages.length;

  return {
    total_emails: totalEmails,
    handled_emails: handledEmails,
    priority_total: priorityTotal,
    priority_handled: priorityHandled,
    unhandled_priority_count: Math.max(0, priorityTotal - priorityHandled),
    created_actions: createdActions,
    completed_actions: completedActions,
    suggest_total: suggestTotal,
    suggest_adopted: suggestAdopted,
    suggest_pending_count: Math.max(0, suggestTotal - suggestAdopted),
  };
}

/** Persist a daily report and its email index. initialDelivery applies only to new rows. */
export function upsertDailyReport(db, {
  runId,
  reportDate,
  afterRunId = null,
  batchSequence = null,
  sourceKind = "daily_workflow",
  reportVersion = 2,
  report,
  reportHash = null,
  title = null,
  deliveryStatus = null,
  delivery = null,
  markdownRoot = null,
  markdownPath = null,
  replaceMarkdown = false,
  generatedAt = null,
  deliveredAt = null,
  initialDelivery = null,
} = {}) {
  if (!hasDailyReportsTable(db)) return null;
  if (!runId || !reportDate || !report || typeof report !== "object") return null;

  const nowIso = new Date().toISOString();
  const effectiveGeneratedAt = generatedAt || nowIso;
  const payload = {
    run_id: report.run_id || runId,
    report_date: report.report_date || reportDate,
    counts: normalizeCounts(report.counts, report),
    summary: String(report.summary ?? ""),
    priorities: Array.isArray(report.priorities) ? report.priorities : [],
    actions: Array.isArray(report.actions) ? report.actions : [],
    other_messages: Array.isArray(report.other_messages) ? report.other_messages : [],
    connections: Array.isArray(report.connections) ? report.connections : [],
    ...(Array.isArray(report.shard_summaries) ? { shard_summaries: report.shard_summaries } : {}),
  };
  const digest = reportHash || contentDigest(report);
  const cleanDelivery = sanitizeDeliveryPayload(delivery);
  const normalizedVersion = Number(reportVersion || 2);
  const requestedSequence = Number.isSafeInteger(batchSequence) && batchSequence > 0 ? batchSequence : null;

  const existingBefore = db.prepare(`
    SELECT
      report_date, batch_seq, after_run_id, source_kind, report_version, report_hash,
      title, delivery_status, delivery_json, markdown_root, markdown_path, delivered_at
    FROM daily_reports
    WHERE run_id = ?
  `).get(runId);

  if (existingBefore) {
    const mergedStatus = ["delivered", "partial"].includes(existingBefore.delivery_status)
      && deliveryStatus === "local_ready"
      ? existingBefore.delivery_status
      : (deliveryStatus || existingBefore.delivery_status || "local_ready");
    const mergedDeliveryJson = cleanDelivery ? JSON.stringify(cleanDelivery) : (existingBefore.delivery_json ?? null);
    const mergedMarkdownRoot = markdownRoot ?? (replaceMarkdown ? null : existingBefore.markdown_root ?? null);
    const mergedMarkdownPath = markdownPath ?? (replaceMarkdown ? null : existingBefore.markdown_path ?? null);
    const mergedDeliveredAt = deliveredAt ?? existingBefore.delivered_at ?? null;
    const mergedAfterRunId = afterRunId ?? existingBefore.after_run_id ?? null;
    const mergedTitle = title || defaultReportTitle(reportDate, existingBefore.batch_seq);

    if (
      existingBefore.report_date === reportDate
      && (requestedSequence === null || existingBefore.batch_seq === requestedSequence)
      && (existingBefore.after_run_id ?? null) === mergedAfterRunId
      && existingBefore.source_kind === sourceKind
      && Number(existingBefore.report_version) === normalizedVersion
      && existingBefore.report_hash === digest
      && existingBefore.title === mergedTitle
      && existingBefore.delivery_status === mergedStatus
      && (existingBefore.delivery_json ?? null) === mergedDeliveryJson
      && (existingBefore.markdown_root ?? null) === mergedMarkdownRoot
      && (existingBefore.markdown_path ?? null) === mergedMarkdownPath
      && (existingBefore.delivered_at ?? null) === mergedDeliveredAt
    ) {
      return runId;
    }
  }

  db.transaction(() => {
    const existing = db.prepare(
      "SELECT batch_seq, reviewed_at, created_at, delivery_status, delivery_json, markdown_root, markdown_path, delivered_at FROM daily_reports WHERE run_id = ?",
    ).get(runId);

    let batchSeq = requestedSequence ?? existing?.batch_seq;
    if (!Number.isSafeInteger(batchSeq) || batchSeq < 1) {
      if (afterRunId) {
        const pred = db.prepare("SELECT batch_seq FROM daily_reports WHERE run_id = ?").get(afterRunId);
        if (pred && Number.isSafeInteger(pred.batch_seq)) {
          batchSeq = pred.batch_seq + 1;
        }
      }
      if (!Number.isSafeInteger(batchSeq) || batchSeq < 1) {
        const maxRow = db.prepare("SELECT COALESCE(MAX(batch_seq), 0) AS max_seq FROM daily_reports WHERE report_date = ?").get(reportDate);
        batchSeq = Number(maxRow?.max_seq || 0) + 1;
      }
    }

    const effectiveTitle = title || defaultReportTitle(reportDate, batchSeq);
    const insertedDelivery = existing ? null : initialDelivery;
    const effectiveStatus = deliveryStatus || existing?.delivery_status || insertedDelivery?.status || "local_ready";
    const effectiveDelivery = cleanDelivery ?? sanitizeDeliveryPayload(insertedDelivery?.effects);
    const effectiveDeliveryJson = effectiveDelivery ? JSON.stringify(effectiveDelivery) : (existing?.delivery_json ?? null);
    const effectiveMarkdownRoot = markdownRoot ?? (replaceMarkdown ? null : existing?.markdown_root ?? null);
    const effectiveMarkdownPath = markdownPath ?? (replaceMarkdown ? null : existing?.markdown_path ?? null);
    const effectiveDeliveredAt = deliveredAt ?? existing?.delivered_at ?? insertedDelivery?.deliveredAt ?? null;
    const createdAt = existing?.created_at || effectiveGeneratedAt;

    db.prepare(`
      INSERT INTO daily_reports (
        run_id, report_date, batch_seq, after_run_id, source_kind, report_version,
        report_hash, title, summary, counts_json, payload_json,
        delivery_status, delivery_json, markdown_root, markdown_path,
        generated_at, delivered_at, reviewed_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET
        report_date = excluded.report_date,
        batch_seq = excluded.batch_seq,
        after_run_id = COALESCE(excluded.after_run_id, daily_reports.after_run_id),
        source_kind = excluded.source_kind,
        report_version = excluded.report_version,
        report_hash = excluded.report_hash,
        title = excluded.title,
        summary = excluded.summary,
        counts_json = excluded.counts_json,
        payload_json = excluded.payload_json,
        delivery_status = CASE
          WHEN daily_reports.delivery_status IN ('delivered', 'partial') AND excluded.delivery_status = 'local_ready'
            THEN daily_reports.delivery_status
          ELSE excluded.delivery_status
        END,
        delivery_json = COALESCE(excluded.delivery_json, daily_reports.delivery_json),
        markdown_root = excluded.markdown_root,
        markdown_path = excluded.markdown_path,
        delivered_at = COALESCE(excluded.delivered_at, daily_reports.delivered_at),
        updated_at = excluded.updated_at
    `).run(
      runId,
      reportDate,
      batchSeq,
      afterRunId,
      sourceKind,
      normalizedVersion,
      digest,
      effectiveTitle,
      payload.summary,
      JSON.stringify(payload.counts),
      JSON.stringify(payload),
      effectiveStatus,
      effectiveDeliveryJson,
      effectiveMarkdownRoot,
      effectiveMarkdownPath,
      effectiveGeneratedAt,
      effectiveDeliveredAt,
      existing?.reviewed_at ?? null,
      createdAt,
      nowIso,
    );

    db.prepare("DELETE FROM daily_report_emails WHERE run_id = ?").run(runId);

    const indexedItems = [...payload.priorities, ...payload.other_messages];
    const candidateEmailIds = [...new Set(
      indexedItems
        .map((item) => Number(item?.mail_index))
        .filter((id) => Number.isSafeInteger(id) && id > 0),
    )];

    if (candidateEmailIds.length > 0) {
      const existingEmailIds = new Set();
      for (const chunk of chunkArray(candidateEmailIds)) {
        const placeholders = chunk.map(() => "?").join(", ");
        for (const row of db.prepare(`SELECT id FROM emails WHERE id IN (${placeholders})`).all(...chunk)) {
          existingEmailIds.add(Number(row.id));
        }
      }
      const insertEmail = db.prepare(`
        INSERT OR REPLACE INTO daily_report_emails (
          run_id, email_id, level, ordinal, action_state, interpretation, risk, has_evidence_gap
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      indexedItems.forEach((item, ordinal) => {
        const emailId = Number(item?.mail_index);
        if (!existingEmailIds.has(emailId)) return;
        const level = ["P0", "P1", "P2"].includes(item?.level) ? item.level : "P2";
        const hasGap = Array.isArray(item?.evidence_gaps) && item.evidence_gaps.length > 0 ? 1 : 0;
        insertEmail.run(
          runId,
          emailId,
          level,
          ordinal,
          item?.action_state ? String(item.action_state) : null,
          item?.interpretation ? String(item.interpretation) : null,
          item?.risk ? String(item.risk) : null,
          hasGap,
        );
      });
    }

    bumpDataVersionSafe(db);
  })();

  return runId;
}

/** Update delivery state and optional Markdown attachment path for an existing persisted report. */
export function updateDailyReportDelivery(db, {
  runId,
  deliveryStatus,
  delivery = null,
  markdownRoot = null,
  markdownPath = null,
  deliveredAt = new Date().toISOString(),
} = {}) {
  if (!hasDailyReportsTable(db) || !runId) return false;
  const existing = db.prepare(`
    SELECT delivery_status, delivery_json, markdown_root, markdown_path, delivered_at
    FROM daily_reports
    WHERE run_id = ?
  `).get(runId);
  if (!existing) return false;

  const cleanDelivery = sanitizeDeliveryPayload(delivery);
  const nextStatus = deliveryStatus ?? existing.delivery_status;
  const nextDeliveryJson = cleanDelivery ? JSON.stringify(cleanDelivery) : (existing.delivery_json ?? null);
  const nextMarkdownRoot = markdownRoot ?? existing.markdown_root ?? null;
  const nextMarkdownPath = markdownPath ?? existing.markdown_path ?? null;
  const nextDeliveredAt = deliveredAt ?? existing.delivered_at ?? null;

  if (
    existing.delivery_status === nextStatus
    && (existing.delivery_json ?? null) === nextDeliveryJson
    && (existing.markdown_root ?? null) === nextMarkdownRoot
    && (existing.markdown_path ?? null) === nextMarkdownPath
    && (existing.delivered_at ?? null) === nextDeliveredAt
  ) {
    return false;
  }

  const nowIso = new Date().toISOString();
  const res = db.prepare(`
    UPDATE daily_reports
    SET delivery_status = COALESCE(?, delivery_status),
        delivery_json = COALESCE(?, delivery_json),
        markdown_root = COALESCE(?, markdown_root),
        markdown_path = COALESCE(?, markdown_path),
        delivered_at = COALESCE(?, delivered_at),
        updated_at = ?
    WHERE run_id = ?
  `).run(
    deliveryStatus ?? null,
    cleanDelivery ? JSON.stringify(cleanDelivery) : null,
    markdownRoot ?? null,
    markdownPath ?? null,
    deliveredAt ?? null,
    nowIso,
    runId,
  );
  if (res.changes > 0) {
    bumpDataVersionSafe(db);
    return true;
  }
  return false;
}

function projectReportListItemWithContext(row, payload, context) {
  const counts = normalizeCounts(parseJsonSafe(row.counts_json, null), payload);
  const progress = computeReportProgressFromMaps(payload, context);
  return {
    run_id: row.run_id,
    report_date: row.report_date,
    batch_seq: row.batch_seq,
    after_run_id: row.after_run_id ?? null,
    source_kind: row.source_kind,
    title: row.title,
    summary_preview: computeSummaryPreview(row.summary),
    counts,
    delivery_status: row.delivery_status,
    markdown_root: row.markdown_root ?? null,
    markdown_path: row.markdown_path ?? null,
    generated_at: row.generated_at,
    delivered_at: row.delivered_at ?? null,
    reviewed_at: row.reviewed_at ?? null,
    progress,
  };
}

function projectReportListItem(db, row) {
  const payload = parseJsonSafe(row.payload_json, {});
  const context = batchLoadProgressContext(db, [payload]);
  return projectReportListItemWithContext(row, payload, context);
}

/** Mark one report as reviewed (or unreviewed) and bump SSE version. */
export function setDailyReportReviewed(db, runId, reviewed = true, now = new Date().toISOString()) {
  if (!hasDailyReportsTable(db) || !runId) return null;
  const existing = db.prepare("SELECT * FROM daily_reports WHERE run_id = ?").get(runId);
  if (!existing) return null;
  const nextReviewedAt = reviewed ? now : null;
  db.prepare("UPDATE daily_reports SET reviewed_at = ?, updated_at = ? WHERE run_id = ?").run(
    nextReviewedAt,
    now,
    runId,
  );
  bumpDataVersionSafe(db);
  const updated = db.prepare("SELECT * FROM daily_reports WHERE run_id = ?").get(runId);
  return updated ? projectReportListItem(db, updated) : null;
}

function isSafeRunId(runId) {
  return (
    typeof runId === "string"
    && runId.length > 0
    && runId.length <= 160
    && SAFE_RUN_ID_RE.test(runId)
    && !runId.includes("..")
  );
}

function orderBackfillCandidates(entries) {
  const byRunId = new Map(entries.map((entry) => [entry.runId, entry]));
  const depthCache = new Map();
  const computeDepth = (runId, visiting = new Set()) => {
    if (depthCache.has(runId)) return depthCache.get(runId);
    if (visiting.has(runId)) return 0;
    const entry = byRunId.get(runId);
    if (!entry?.afterRunId || !byRunId.has(entry.afterRunId)) {
      depthCache.set(runId, 0);
      return 0;
    }
    visiting.add(runId);
    const depth = computeDepth(entry.afterRunId, visiting) + 1;
    visiting.delete(runId);
    depthCache.set(runId, depth);
    return depth;
  };
  return [...entries].sort((a, b) => {
    if (a.reportDate !== b.reportDate) return a.reportDate.localeCompare(b.reportDate);
    const depthDiff = computeDepth(a.runId) - computeDepth(b.runId);
    if (depthDiff !== 0) return depthDiff;
    if (a.generatedAt !== b.generatedAt) return a.generatedAt.localeCompare(b.generatedAt);
    return a.runId.localeCompare(b.runId);
  });
}

/**
 * Lazily import existing daily-workflow disk reports into `daily_reports` once
 * when the table is empty. Read-only connections skip writing safely, and
 * empty-directory scans are memoized by datesDir signature to avoid polling I/O.
 */
export function backfillDailyReportsIfEmpty(db, { runtime = paths } = {}) {
  if (!hasDailyReportsTable(db) || db.readonly) return 0;
  try {
    const existing = db.prepare("SELECT 1 FROM daily_reports LIMIT 1").get();
    if (existing) {
      emptyBackfillCache.delete(db);
      return 0;
    }
  } catch {
    return 0;
  }

  let dbCache = emptyBackfillCache.get(db);
  if (!dbCache) {
    dbCache = new Map();
    emptyBackfillCache.set(db, dbCache);
  }

  const datesDir = join(runtime.data, "daily-workflow", "dates");
  if (!existsSync(datesDir)) {
    dbCache.set(datesDir, "missing");
    return 0;
  }

  let files;
  let dirMtimeMs = 0;
  try {
    dirMtimeMs = statSync(datesDir).mtimeMs;
    files = readdirSync(datesDir).filter((name) => name.endsWith(".json")).sort();
  } catch {
    return 0;
  }

  const signature = `${dirMtimeMs}:${files.join(",")}`;
  if (dbCache.get(datesDir) === signature) {
    return 0;
  }

  const candidates = [];
  for (const file of files) {
    let slot;
    try {
      slot = JSON.parse(readFileSync(join(datesDir, file), "utf8"));
    } catch {
      continue;
    }
    if (!isSafeRunId(slot?.run_id) || !slot?.report_date || !slot?.report_hash) continue;
    const runFolder = join(runtime.data, "daily-workflow", "runs", slot.run_id);
    const reportPath = join(runFolder, slot.report_version === 2 ? "report-v2.json" : "report.json");
    if (!existsSync(reportPath)) continue;

    let report;
    try {
      report = JSON.parse(readFileSync(reportPath, "utf8"));
    } catch {
      continue;
    }
    if (!report || report.run_id !== slot.run_id || report.report_date !== slot.report_date) continue;
    if (contentDigest(report) !== slot.report_hash) continue;

    const deliveryEffects = slot.delivery?.effects ?? null;
    const deliveryStatus = deriveDeliveryStatusFromEffects(deliveryEffects, slot.state);
    let markdown;
    try {
      const briefing = JSON.parse(readFileSync(join(runFolder, "briefing.json"), "utf8"));
      if (briefing.run_id === slot.run_id && briefing.meta?.date === slot.report_date) {
        markdown = resolveVerifiedDailyWorkflowMarkdown({ ...runtime,
          artifactManifest: join(runFolder, "manifest.json"), obsidianOut: join(runFolder, "markdown"),
        }, briefing, runtime);
      }
    } catch {
      // Reports without an independently verifiable Markdown file remain usable.
    }
    const generatedAt = slot.delivery?.created_at || `${slot.report_date}T08:00:00.000Z`;
    const deliveredAt = slot.state === "finished" ? (slot.delivery?.created_at || generatedAt) : null;

    candidates.push({
      runId: slot.run_id,
      reportDate: slot.report_date,
      afterRunId: slot.after_run_id ?? null,
      sourceKind: "daily_workflow",
      reportVersion: slot.report_version || 2,
      report,
      reportHash: slot.report_hash,
      deliveryStatus,
      delivery: deliveryEffects,
      markdownRoot: markdown?.file_root,
      markdownPath: markdown?.file_path,
      generatedAt,
      deliveredAt,
    });
  }

  const ordered = orderBackfillCandidates(candidates);
  for (const item of ordered) {
    upsertDailyReport(db, item);
  }

  if (ordered.length === 0) {
    dbCache.set(datesDir, signature);
  } else {
    dbCache.delete(datesDir);
  }
  return ordered.length;
}

export function listDailyReports(db, { limit = 20, beforeDate = null, runtime = paths } = {}) {
  if (!hasDailyReportsTable(db)) return { items: [], has_more: false };
  backfillDailyReportsIfEmpty(db, { runtime });

  const safeLimit = Math.max(1, Math.min(50, Number(limit || 20)));
  const rows = beforeDate
    ? db.prepare(`
        SELECT * FROM daily_reports
        WHERE report_date < ?
        ORDER BY report_date DESC, batch_seq DESC, generated_at DESC
        LIMIT ?
      `).all(beforeDate, safeLimit + 1)
    : db.prepare(`
        SELECT * FROM daily_reports
        ORDER BY report_date DESC, batch_seq DESC, generated_at DESC
        LIMIT ?
      `).all(safeLimit + 1);

  const hasMore = rows.length > safeLimit;
  const visible = hasMore ? rows.slice(0, safeLimit) : rows;
  const parsed = visible.map((row) => ({
    row,
    payload: parseJsonSafe(row.payload_json, {}),
  }));
  const context = batchLoadProgressContext(db, parsed.map((entry) => entry.payload));
  return {
    items: parsed.map(({ row, payload }) => projectReportListItemWithContext(row, payload, context)),
    has_more: hasMore,
  };
}

export function getLatestDailyReportSummary(db, { runtime = paths } = {}) {
  if (!hasDailyReportsTable(db)) return null;
  backfillDailyReportsIfEmpty(db, { runtime });

  const row = db.prepare(`
    SELECT * FROM daily_reports
    ORDER BY report_date DESC, batch_seq DESC, generated_at DESC
    LIMIT 1
  `).get();
  if (!row) return null;

  const projected = projectReportListItem(db, row);
  return {
    run_id: projected.run_id,
    report_date: projected.report_date,
    batch_seq: projected.batch_seq,
    title: projected.title,
    date: projected.report_date,
    deployed_at: projected.delivered_at || projected.generated_at,
    generated_at: projected.generated_at,
    status: projected.delivery_status === "delivered" ? "deployed" : projected.delivery_status,
    delivery_status: projected.delivery_status,
    counts: projected.counts,
    reviewed_at: projected.reviewed_at,
    unhandled_priority_count: projected.progress.unhandled_priority_count,
    suggest_action_count: projected.progress.suggest_pending_count,
    has_structured_report: true,
    file_root: projected.markdown_root,
    file_path: projected.markdown_path,
  };
}

export function getHydratedDailyReport(db, runId, { runtime = paths } = {}) {
  if (!hasDailyReportsTable(db) || !runId) return null;
  backfillDailyReportsIfEmpty(db, { runtime });

  const row = runId === "latest"
    ? db.prepare("SELECT * FROM daily_reports ORDER BY report_date DESC, batch_seq DESC, generated_at DESC LIMIT 1").get()
    : db.prepare("SELECT * FROM daily_reports WHERE run_id = ?").get(runId);
  if (!row) return null;

  const payload = parseJsonSafe(row.payload_json, {});
  const counts = normalizeCounts(parseJsonSafe(row.counts_json, null), payload);
  const delivery = parseJsonSafe(row.delivery_json, null);

  const priorities = Array.isArray(payload.priorities) ? payload.priorities : [];
  const otherMessages = Array.isArray(payload.other_messages) ? payload.other_messages : [];
  const actions = Array.isArray(payload.actions) ? payload.actions : [];
  const connections = Array.isArray(payload.connections) ? payload.connections : [];

  const context = batchLoadProgressContext(db, [payload], { includeEmailDetails: true });
  const { liveEmailMap, actionsByEmailId, actionById } = context;

  const buildEmailLive = (emailId) => {
    const live = liveEmailMap.get(Number(emailId));
    if (!live) {
      return {
        exists: false,
        subject: null,
        from_name: null,
        from_addr: null,
        date: null,
        thread_id: null,
        is_read: 1,
        has_attachment: 0,
        level: null,
        triage_state: null,
        triage_version: 0,
        reply_status: "unknown",
        pending_action_count: 0,
      };
    }
    return {
      exists: true,
      subject: live.subject,
      from_name: live.from_name,
      from_addr: live.from_addr,
      date: live.date,
      thread_id: live.thread_id,
      is_read: Number(live.is_read || 0),
      has_attachment: Number(live.has_attachment || 0),
      level: live.level ?? null,
      triage_state: live.triage_state ?? null,
      triage_version: Number(live.triage_version || 0),
      reply_status: live.reply_status || "unknown",
      pending_action_count: Number(live.pending_action_count || 0),
    };
  };

  const hydratedPriorities = priorities
    .map((item) => ({
      ...item,
      email_live: buildEmailLive(item?.mail_index),
    }))
    .sort((left, right) => {
      const levelDiff = (LEVEL_RANK[left?.level] ?? 9) - (LEVEL_RANK[right?.level] ?? 9);
      if (levelDiff !== 0) return levelDiff;
      const attnDiff = attentionRank(left) - attentionRank(right);
      if (attnDiff !== 0) return attnDiff;
      const leftIdx = Number(left?.mail_index);
      const rightIdx = Number(right?.mail_index);
      return (Number.isSafeInteger(leftIdx) ? leftIdx : Number.MAX_SAFE_INTEGER)
        - (Number.isSafeInteger(rightIdx) ? rightIdx : Number.MAX_SAFE_INTEGER);
    });

  const hydratedOtherMessages = otherMessages.map((item) => ({
    ...item,
    level: item?.level || "P2",
    email_live: buildEmailLive(item?.mail_index),
  }));

  const hydratedActions = actions.map((action, index) => {
    const emailId = Number(action?.mail_index);
    const liveEmail = liveEmailMap.get(emailId);
    const disposition = action?.disposition || "create";
    const liveAction = matchLiveAction(action, liveEmail, actionsByEmailId, actionById);
    return {
      ...action,
      index,
      disposition,
      email_live: buildEmailLive(emailId),
      live_action: liveAction,
    };
  });

  const levelByMailIndex = new Map();
  for (const item of [...hydratedPriorities, ...hydratedOtherMessages]) {
    const mailIndex = Number(item?.mail_index);
    if (Number.isSafeInteger(mailIndex) && item?.level) {
      levelByMailIndex.set(mailIndex, item.level);
    }
  }
  const originalByIndex = new Map(hydratedActions.map((action) => [action.index, action]));
  const sortedActions = sortDailyActions(
    hydratedActions.map((action) => ({
      ...action,
      level: levelByMailIndex.get(Number(action?.mail_index)) ?? action.email_live?.level ?? "P2",
    })),
  ).map((sorted) => originalByIndex.get(sorted.index));

  const signals = computeReportSignals({
    messages: [...hydratedPriorities, ...hydratedOtherMessages],
    actions: sortedActions,
  });
  const promotedP2Risks = extractPromotedP2Risks(hydratedOtherMessages);

  const hydratedConnections = connections.map((conn) => {
    const indexes = extractConnectionEmailIds(conn);
    const normalizedDescription = extractConnectionSummary(conn);
    return {
      ...conn,
      ...(normalizedDescription ? { description: normalizedDescription } : {}),
      linked_emails: indexes.map((id) => {
        const live = liveEmailMap.get(id);
        return {
          mail_index: id,
          exists: Boolean(live),
          subject: live?.subject || `邮件 #${id}`,
          triage_state: live?.triage_state ?? null,
        };
      }),
    };
  });

  const progress = computeReportProgressFromMaps(payload, context);

  return {
    run_id: row.run_id,
    report_date: row.report_date,
    batch_seq: row.batch_seq,
    after_run_id: row.after_run_id ?? null,
    source_kind: row.source_kind,
    report_version: row.report_version,
    title: row.title,
    summary: row.summary,
    counts,
    delivery_status: row.delivery_status,
    delivery,
    markdown: row.markdown_root && row.markdown_path
      ? { file_root: row.markdown_root, file_path: row.markdown_path }
      : null,
    generated_at: row.generated_at,
    delivered_at: row.delivered_at ?? null,
    reviewed_at: row.reviewed_at ?? null,
    progress,
    signals,
    promoted_p2_risks: promotedP2Risks,
    priorities: hydratedPriorities,
    actions: sortedActions,
    other_messages: hydratedOtherMessages,
    connections: hydratedConnections,
    ...(Array.isArray(payload.shard_summaries) ? { shard_summaries: payload.shard_summaries } : {}),
  };
}

/** Return the newest persisted daily-report insight for a given email ID, or null. */
export function getLatestEmailDailyInsight(db, emailId) {
  if (!hasDailyReportsTable(db)) return null;
  const id = Number(emailId);
  if (!Number.isSafeInteger(id) || id < 1) return null;
  const row = db.prepare(`
    SELECT
      dre.run_id,
      dr.report_date,
      dr.title,
      dre.level,
      dre.action_state,
      dre.interpretation,
      dre.risk,
      dre.has_evidence_gap
    FROM daily_report_emails dre
    JOIN daily_reports dr ON dr.run_id = dre.run_id
    WHERE dre.email_id = ?
    ORDER BY dr.report_date DESC, dr.batch_seq DESC, dr.generated_at DESC
    LIMIT 1
  `).get(id);
  if (!row) return null;
  return {
    run_id: row.run_id,
    report_date: row.report_date,
    title: row.title,
    level: row.level,
    action_state: row.action_state ?? null,
    interpretation: row.interpretation ?? null,
    risk: row.risk ?? null,
    has_evidence_gap: Boolean(row.has_evidence_gap),
  };
}

/** Build normalized v2 report payload from legacy pipeline briefing + analysis outputs. */
export function buildLegacyDailyReportPayload(briefing, analysis, { runId, reportDate } = {}) {
  if (!runId || !reportDate || !analysis || !Array.isArray(briefing?.emails)) return null;
  const indexByMsgId = new Map(
    briefing.emails.map((email) => [email.message_id, email.mail_index]),
  );
  const levelByMsgId = new Map(
    briefing.emails.map((email) => [email.message_id, email.level]),
  );
  const normalizedAnalysis = {
    summary: analysis.summary || "",
    messages: (analysis.messages || []).map((msg) => ({
      ...msg,
      mail_index: msg.mail_index ?? indexByMsgId.get(msg.message_id),
      level: msg.level ?? levelByMsgId.get(msg.message_id) ?? "P2",
    })),
    actions: analysis.actions || [],
    connections: analysis.connections || [],
    ...(analysis.shard_summaries ? { shard_summaries: analysis.shard_summaries } : {}),
  };
  const counts = {
    total: briefing.emails.length,
    p0: briefing.emails.filter((email) => email.level === "P0").length,
    p1: briefing.emails.filter((email) => email.level === "P1").length,
    p2: briefing.emails.filter((email) => email.level === "P2").length,
  };
  return makeDailyWorkflowReport({
    run_id: runId,
    report_date: reportDate,
    counts,
  }, normalizedAnalysis);
}

/** Resolve file_root/file_path only when the target directory matches the WebUI global markdown roots. */
export function resolveWebuiMarkdownLocation(targetDir, filename, globalPaths = paths) {
  if (!targetDir || !filename) return { file_root: null, file_path: null };
  const name = basename(String(filename));
  const resolvedTarget = resolve(targetDir);
  const archiveDir = globalPaths?.obsidianArchive ? resolve(globalPaths.obsidianArchive) : null;
  const outDir = globalPaths?.obsidianOut ? resolve(globalPaths.obsidianOut) : null;
  if (archiveDir && resolvedTarget === archiveDir && existsSync(join(archiveDir, name))) {
    return { file_root: "obsidian-archive", file_path: name };
  }
  if (outDir && resolvedTarget === outDir && existsSync(join(outDir, name))) {
    return { file_root: "obsidian-output", file_path: name };
  }
  return { file_root: null, file_path: null };
}

/** Check archive first and fall back to obsidianOut only if inside global WebUI markdown roots. */
export function resolveWebuiMarkdownForRuntime(runtime, filename, globalPaths = paths) {
  if (!runtime || !filename) return { file_root: null, file_path: null };
  if (runtime.obsidianArchive) {
    const archived = resolveWebuiMarkdownLocation(runtime.obsidianArchive, filename, globalPaths);
    if (archived.file_path) return archived;
  }
  if (runtime.obsidianOut) {
    const drafted = resolveWebuiMarkdownLocation(runtime.obsidianOut, filename, globalPaths);
    if (drafted.file_path) return drafted;
  }
  return { file_root: null, file_path: null };
}

export function resolveVerifiedDailyWorkflowMarkdown(runtime, briefing, globalPaths = paths) {
  const manifest = currentDailyArtifactManifest(runtime.artifactManifest, briefing);
  if (manifest?.files.markdown.length) {
    for (const directory of [runtime.obsidianArchive, runtime.obsidianOut]) {
      const [filename] = listRunMarkdown({ directory, runId: briefing.run_id, filenames: manifest.files.markdown });
      const file = resolveWebuiMarkdownLocation(directory, filename, globalPaths);
      if (file.file_path) return file;
    }
  }
  return { file_root: null, file_path: null };
}

/** Keep an already indexed file only when its own run marker still matches. */
export function resolveIndexedDailyWorkflowMarkdown(db, runId) {
  if (!hasDailyReportsTable(db)) return null;
  const indexed = db.prepare('SELECT markdown_root, markdown_path FROM daily_reports WHERE run_id=?').get(runId);
  const directory = indexed?.markdown_root === 'obsidian-archive' ? paths.obsidianArchive
    : indexed?.markdown_root === 'obsidian-output' ? paths.obsidianOut : null;
  if (!directory || !indexed.markdown_path) return null;
  const [filename] = listRunMarkdown({ directory, runId, filenames: [indexed.markdown_path] });
  return resolveWebuiMarkdownLocation(directory, filename);
}
