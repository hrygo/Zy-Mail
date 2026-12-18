import { createHash } from "node:crypto";
import { LEVEL_SUBQUERY } from "../db/index.js";
import { THREAD_REPLIED_SQL } from "./mail-query-sql.js";

/**
 * Parses CST date string (YYYY-MM-DD) from UTC ISO timestamp.
 */
export function getCstDate(isoString) {
  const date = new Date(isoString);
  if (!Number.isFinite(date.getTime())) return null;
  // Offset by +8 hours for CST (Asia/Shanghai)
  const cst = new Date(date.getTime() + 8 * 3600 * 1000);
  const y = cst.getUTCFullYear();
  const m = String(cst.getUTCMonth() + 1).padStart(2, "0");
  const d = String(cst.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function isValidDateStr(str) {
  if (!str || typeof str !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const [y, m, d] = str.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

export function addCstDays(cstDateStr, days) {
  const [y, m, d] = cstDateStr.split("-").map(Number);
  const shifted = new Date(Date.UTC(y, m - 1, d + days));
  const yy = shifted.getUTCFullYear();
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(shifted.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

const EXPLICIT_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

export function isValidTimestamp(str) {
  if (!str || typeof str !== "string") return false;
  return EXPLICIT_TIMESTAMP.test(str) && Number.isFinite(Date.parse(str));
}

/**
 * Loop-based max over id lists anchored at 0 — `Math.max(...spread)` throws
 * RangeError once the combined arrays exceed V8's argument-count limit
 * (~131k), which huge expanded threads can reach.
 */
function maxInboundId(...idLists) {
  let max = 0;
  for (const ids of idLists) {
    for (const id of ids) {
      if (id > max) max = id;
    }
  }
  return max;
}

const TODAY_REASON_ORDER = {
  overdue: 1,
  due_today: 2,
  follow_up: 3,
  reminder: 3,
  upcoming: 4,
  planned: 5,
};

const REVIEW_REASON_ORDER = {
  invalid_date: 1,
  new_mail: 2,
  direct_mail: 3,
  today_p1: 4,
};

function getPrimaryTodayWeight(reasons) {
  let min = 99;
  for (const r of reasons) {
    if (TODAY_REASON_ORDER[r] && TODAY_REASON_ORDER[r] < min) {
      min = TODAY_REASON_ORDER[r];
    }
  }
  return min;
}

function getPrimaryReviewWeight(reasons) {
  let min = 99;
  for (const r of reasons) {
    if (REVIEW_REASON_ORDER[r] && REVIEW_REASON_ORDER[r] < min) {
      min = REVIEW_REASON_ORDER[r];
    }
  }
  return min;
}

function isHighPriority(card) {
  if (card.situation?.priority === "P0") return true;
  return card.actions.some((a) => a.priority === "high");
}

function normalizeTargetCstDate(raw) {
  if (!raw || typeof raw !== "string") return null;
  if (isValidDateStr(raw)) return raw;
  if (isValidTimestamp(raw)) return getCstDate(raw);
  return String(raw);
}

function getEarliestTargetDate(card) {
  const dates = [];
  const pushDate = (raw) => {
    const normalized = normalizeTargetCstDate(raw);
    if (normalized) dates.push(normalized);
  };
  if (card.situation?.deadline_at) pushDate(card.situation.deadline_at);
  if (card.situation?.next_follow_up_at) pushDate(card.situation.next_follow_up_at);
  for (const a of card.actions) {
    if (a.planned_for) pushDate(a.planned_for);
    if (a.deadline) pushDate(a.deadline);
    if (a.snoozed_until) pushDate(a.snoozed_until);
  }
  if (dates.length === 0) return "9999-99-99";
  return dates.sort()[0];
}

/**
 * Pure function to build FocusFeed from safe projected DTOs.
 */
export function buildFocusFeed({ asOf, timezone = "Asia/Shanghai", actions = [], situations = [], directMails = [], todayP1Mails = [] }) {
  const asOfTime = asOf ? new Date(asOf).getTime() : Date.now();
  const asOfIso = new Date(asOfTime).toISOString();
  const cstToday = getCstDate(asOfIso);
  const cstUpcomingEnd = cstToday ? addCstDays(cstToday, 3) : null;

  // Group pending actions by situation_id
  const pendingActions = actions.filter((a) => a.status === "pending");
  const openSituations = situations.filter((s) => !["completed", "ignored"].includes(s.status));
  const openSituationMap = new Map(openSituations.map((s) => [s.situation_id, s]));

  const situationActionsMap = new Map();
  const orphanActions = [];

  for (const action of pendingActions) {
    if (action.situation_id && openSituationMap.has(action.situation_id)) {
      if (!situationActionsMap.has(action.situation_id)) {
        situationActionsMap.set(action.situation_id, []);
      }
      situationActionsMap.get(action.situation_id).push(action);
    } else {
      orphanActions.push(action);
    }
  }

  const evaluateAction = (action) => {
    const reasons = [];
    let isSnoozed = false;

    // 1. Check snoozed
    if (action.snoozed_until) {
      if (isValidTimestamp(action.snoozed_until)) {
        const snoozeMs = new Date(action.snoozed_until).getTime();
        if (snoozeMs <= asOfTime) {
          reasons.push("reminder");
        } else {
          isSnoozed = true;
          reasons.push("snoozed");
        }
      } else {
        reasons.push("invalid_date");
      }
    }

    // 2. Check planned_for
    if (action.planned_for) {
      if (!isValidDateStr(action.planned_for)) {
        reasons.push("invalid_date");
      } else if (action.planned_for <= cstToday) {
        if (!isSnoozed) reasons.push("planned");
      }
    }

    // 3. Check deadline
    if (action.deadline) {
      if (isValidDateStr(action.deadline)) {
        if (action.deadline < cstToday) {
          if (!isSnoozed) reasons.push("overdue");
        } else if (action.deadline === cstToday) {
          if (!isSnoozed) reasons.push("due_today");
        } else if (cstUpcomingEnd && action.deadline > cstToday && action.deadline <= cstUpcomingEnd) {
          if (!isSnoozed) reasons.push("upcoming");
        }
      } else if (isValidTimestamp(action.deadline)) {
        const dlDate = getCstDate(action.deadline);
        const dlMs = new Date(action.deadline).getTime();
        if (dlMs < asOfTime) {
          if (!isSnoozed) reasons.push("overdue");
        } else if (dlDate === cstToday) {
          if (!isSnoozed) reasons.push("due_today");
        } else if (dlDate && cstUpcomingEnd && dlDate > cstToday && dlDate <= cstUpcomingEnd) {
          if (!isSnoozed) reasons.push("upcoming");
        }
      } else {
        reasons.push("invalid_date");
      }
    }

    return { reasons, isSnoozed };
  };

  const cards = [];

  // Build situation cards
  for (const sit of openSituations) {
    const sitActions = situationActionsMap.get(sit.situation_id) || [];
    const reasons = new Set();

    let sitSnoozed = false;
    if (sit.status === "snoozed") {
      if (sit.next_follow_up_at && isValidTimestamp(sit.next_follow_up_at)) {
        const followMs = new Date(sit.next_follow_up_at).getTime();
        if (followMs <= asOfTime) {
          reasons.add("follow_up");
        } else {
          sitSnoozed = true;
          reasons.add("snoozed");
        }
      } else {
        sitSnoozed = true;
        reasons.add("snoozed");
      }
    }

    if (sit.deadline_at && isValidTimestamp(sit.deadline_at)) {
      const dlDate = getCstDate(sit.deadline_at);
      const dlMs = new Date(sit.deadline_at).getTime();
      if (dlMs < asOfTime) {
        if (!sitSnoozed) reasons.add("overdue");
      } else if (dlDate === cstToday) {
        if (!sitSnoozed) reasons.add("due_today");
      } else if (dlDate && cstUpcomingEnd && dlDate > cstToday && dlDate <= cstUpcomingEnd) {
        if (!sitSnoozed) reasons.add("upcoming");
      }
    }

    if (sit.next_follow_up_at && isValidTimestamp(sit.next_follow_up_at) && sit.status !== "snoozed") {
      const followDate = getCstDate(sit.next_follow_up_at);
      const followMs = new Date(sit.next_follow_up_at).getTime();
      if (followMs <= asOfTime || followDate === cstToday) {
        reasons.add("follow_up");
      }
    }

    // Check new_mail (unreviewed inbound)
    if (Number(sit.latest_inbound_id || 0) > Number(sit.reviewed_inbound_id || 0)) {
      reasons.add("new_mail");
    }

    // Include reasons from child actions
    for (const a of sitActions) {
      const evalA = evaluateAction(a);
      for (const r of evalA.reasons) reasons.add(r);
    }

    // Collect emails and threads
    const allEmailIds = Array.from(new Set([...(sit.email_ids || []), ...sitActions.map((a) => a.email_id)])).sort((a, b) => a - b);
    const allThreadIds = (sit.thread_ids || []).slice().sort();

    const reasonsList = Array.from(reasons);
    let section = "tracking";
    const hasTodayReason = reasonsList.some((r) => ["overdue", "due_today", "follow_up", "reminder", "planned"].includes(r));
    const hasReviewReason = reasonsList.some((r) => ["new_mail", "invalid_date"].includes(r));
    const hasUpcomingReason = reasonsList.includes("upcoming");
    const hasWaitingSignal = Boolean(
      !sitSnoozed && (sit.status === "waiting" || (sit.waiting_on && String(sit.waiting_on).trim() !== "")),
    );

    if (hasTodayReason) {
      section = "today";
    } else if (hasReviewReason) {
      section = "review";
    } else if (hasUpcomingReason) {
      section = "upcoming";
    } else if (hasWaitingSignal) {
      section = "waiting";
      if (!reasonsList.includes("waiting")) {
        reasonsList.push("waiting");
      }
    } else {
      section = "tracking";
      if (!reasonsList.includes("snoozed")) {
        reasonsList.push("tracking");
      }
    }

    cards.push({
      key: `situation:${sit.situation_id}`,
      section,
      title: sit.title,
      reasons: reasonsList,
      situation: sit,
      actions: sitActions,
      email_ids: allEmailIds,
      thread_ids: allThreadIds,
    });
  }

  // Build orphan action cards
  for (const a of orphanActions) {
    const { reasons, isSnoozed } = evaluateAction(a);
    let section = "tracking";
    const hasTodayReason = reasons.some((r) => ["overdue", "due_today", "follow_up", "reminder", "planned"].includes(r));
    const hasReviewReason = reasons.some((r) => ["invalid_date"].includes(r));
    const hasUpcomingReason = reasons.includes("upcoming");

    if (hasTodayReason) {
      section = "today";
    } else if (hasReviewReason) {
      section = "review";
    } else if (hasUpcomingReason) {
      section = "upcoming";
    } else {
      section = "tracking";
      if (!reasons.includes("snoozed")) {
        reasons.push("tracking");
      }
    }

    cards.push({
      key: `action:${a.id}`,
      section,
      title: a.description,
      reasons,
      situation: null,
      actions: [a],
      email_ids: a.email_id ? [a.email_id] : [],
      thread_ids: [],
    });
  }

  // Identify email IDs and reviewed waiting threads already covered in today, review, or waiting cards
  const coveredEmailIds = new Set();
  const coveredWaitingThreads = new Map();
  for (const c of cards) {
    if (c.section === "today" || c.section === "review" || c.section === "waiting") {
      for (const eid of c.email_ids) coveredEmailIds.add(eid);
    }
    if (c.section === "waiting" && c.situation) {
      const reviewedId = Number(c.situation.reviewed_inbound_id || 0);
      for (const tid of c.thread_ids) {
        const prev = coveredWaitingThreads.get(tid) ?? -1;
        if (reviewedId > prev) coveredWaitingThreads.set(tid, reviewedId);
      }
    }
  }

  const isMailCovered = (mail) => {
    if (coveredEmailIds.has(mail.id)) return true;
    if (mail.thread_id && coveredWaitingThreads.has(mail.thread_id)) {
      return mail.id <= coveredWaitingThreads.get(mail.thread_id);
    }
    return false;
  };

  // Build directMail cards (P0)
  for (const mail of directMails) {
    if (isMailCovered(mail)) continue;
    coveredEmailIds.add(mail.id);
    cards.push({
      key: `email:${mail.id}`,
      section: "review",
      title: mail.subject || `邮件 #${mail.id}`,
      reasons: ["direct_mail"],
      situation: null,
      actions: [],
      email_ids: [mail.id],
      thread_ids: mail.thread_id ? [mail.thread_id] : [],
      mail,
    });
  }

  // Build today unread P1 cards (surfaced as lightweight collapsible group in review)
  for (const mail of todayP1Mails) {
    if (isMailCovered(mail)) continue;
    coveredEmailIds.add(mail.id);
    cards.push({
      key: `email:${mail.id}`,
      section: "review",
      title: mail.subject || `邮件 #${mail.id}`,
      reasons: ["today_p1"],
      situation: null,
      actions: [],
      email_ids: [mail.id],
      thread_ids: mail.thread_id ? [mail.thread_id] : [],
      mail,
    });
  }

  // Sort within each section
  const todayCards = cards.filter((c) => c.section === "today");
  const upcomingCards = cards.filter((c) => c.section === "upcoming");
  const reviewCards = cards.filter((c) => c.section === "review");
  const waitingCards = cards.filter((c) => c.section === "waiting");
  const trackingCards = cards.filter((c) => c.section === "tracking");

  todayCards.sort((a, b) => {
    const wA = getPrimaryTodayWeight(a.reasons);
    const wB = getPrimaryTodayWeight(b.reasons);
    if (wA !== wB) return wA - wB;
    const dateA = getEarliestTargetDate(a);
    const dateB = getEarliestTargetDate(b);
    if (dateA !== dateB) return dateA < dateB ? -1 : 1;
    const prioA = isHighPriority(a) ? 0 : 1;
    const prioB = isHighPriority(b) ? 0 : 1;
    if (prioA !== prioB) return prioA - prioB;
    return a.key.localeCompare(b.key);
  });

  upcomingCards.sort((a, b) => {
    const dateA = getEarliestTargetDate(a);
    const dateB = getEarliestTargetDate(b);
    if (dateA !== dateB) return dateA < dateB ? -1 : 1;
    const prioA = isHighPriority(a) ? 0 : 1;
    const prioB = isHighPriority(b) ? 0 : 1;
    if (prioA !== prioB) return prioA - prioB;
    return a.key.localeCompare(b.key);
  });

  const getReviewSortEpoch = (card) => {
    const raw = card.mail?.date || card.situation?.updated_at || null;
    if (!raw) return null;
    const ms = Date.parse(String(raw));
    return Number.isFinite(ms) ? ms : null;
  };

  reviewCards.sort((a, b) => {
    const wA = getPrimaryReviewWeight(a.reasons);
    const wB = getPrimaryReviewWeight(b.reasons);
    if (wA !== wB) return wA - wB;
    const dateA = getEarliestTargetDate(a);
    const dateB = getEarliestTargetDate(b);
    if (dateA !== dateB) return dateA > dateB ? -1 : 1; // newer first
    const epochA = getReviewSortEpoch(a);
    const epochB = getReviewSortEpoch(b);
    if (epochA !== null && epochB !== null && epochA !== epochB) return epochB - epochA;
    if (a.mail?.id && b.mail?.id && a.mail.id !== b.mail.id) {
      return Number(b.mail.id) - Number(a.mail.id);
    }
    return a.key.localeCompare(b.key);
  });

  waitingCards.sort((a, b) => {
    const dateA = getEarliestTargetDate(a);
    const dateB = getEarliestTargetDate(b);
    if (dateA !== dateB) return dateA < dateB ? -1 : 1;
    const prioA = isHighPriority(a) ? 0 : 1;
    const prioB = isHighPriority(b) ? 0 : 1;
    if (prioA !== prioB) return prioA - prioB;
    return a.key.localeCompare(b.key);
  });

  trackingCards.sort((a, b) => {
    const dateA = getEarliestTargetDate(a);
    const dateB = getEarliestTargetDate(b);
    if (dateA !== dateB) return dateA < dateB ? -1 : 1;
    return a.key.localeCompare(b.key);
  });

  return {
    today: todayCards,
    upcoming: upcomingCards,
    review: reviewCards,
    waiting: waitingCards,
    tracking: trackingCards,
  };
}

/**
 * Database adapter for Today Focus read model.
 * Pure read-only query.
 */
export function getTodayFocus(db, options = {}) {
  const asOf = options.asOf || new Date().toISOString();
  const timezone = options.timezone || "Asia/Shanghai";
  const section = options.section || "today";
  const pageSize = Math.max(1, Math.min(50, Number(options.page_size || 20)));
  const offset = Math.max(0, Number(options.offset || 0));

  // 1. Fetch pending actions (excluding actions belonging to spam-triaged emails)
  const actionRows = db.prepare(`
    SELECT
      ai.id, ai.email_id, ai.description, ai.deadline, ai.priority, ai.status,
      ai.situation_id, ai.planned_for, ai.snoozed_until, ai.version
    FROM action_items ai
    LEFT JOIN email_triage et ON et.email_id = ai.email_id
    WHERE ai.status = 'pending'
      AND COALESCE(et.state, '') != 'spam'
    ORDER BY ai.id ASC
  `).all();

  // 2. Fetch open situations and links
  const situationRows = db.prepare(`
    SELECT
      situation_id, version, title, description, priority, status,
      deadline_at, next_follow_up_at, waiting_on, reviewed_inbound_id, created_at, updated_at
    FROM situations
    WHERE status IN ('active', 'waiting', 'snoozed')
    ORDER BY situation_id ASC
  `).all();

  const situationIds = situationRows.map((s) => s.situation_id);
  const linksMap = new Map();
  for (const sitId of situationIds) {
    linksMap.set(sitId, { email_ids: [], thread_ids: [], thread_email_ids: [] });
  }

  if (situationIds.length > 0) {
    const placeholders = situationIds.map(() => "?").join(", ");
    const emailRows = db.prepare(`
      SELECT se.situation_id, se.email_id, e.direction
      FROM situation_emails se
      JOIN emails e ON e.id = se.email_id
      WHERE se.situation_id IN (${placeholders})
    `).all(...situationIds);

    const threadRows = db.prepare(`
      SELECT situation_id, thread_id
      FROM situation_threads
      WHERE situation_id IN (${placeholders})
    `).all(...situationIds);

    for (const row of emailRows) {
      linksMap.get(row.situation_id)?.email_ids.push({ id: row.email_id, direction: row.direction });
    }
    for (const row of threadRows) {
      linksMap.get(row.situation_id)?.thread_ids.push(row.thread_id);
    }

    // ISS-032: expand linked threads into inbound emails at read time (exact
    // canonical thread_id only, never subject/Re:; read-only, so no
    // situation_emails rows are created and repeated queries stay idempotent).
    const allThreadIds = Array.from(new Set(threadRows.map((row) => row.thread_id)));
    if (allThreadIds.length > 0) {
      const threadPlaceholders = allThreadIds.map(() => "?").join(", ");
      const threadEmailRows = db.prepare(`
        SELECT id, thread_id
        FROM emails
        WHERE direction = 'inbound' AND thread_id IN (${threadPlaceholders})
      `).all(...allThreadIds);
      const inboundIdsByThread = new Map();
      for (const row of threadEmailRows) {
        if (!inboundIdsByThread.has(row.thread_id)) inboundIdsByThread.set(row.thread_id, []);
        inboundIdsByThread.get(row.thread_id).push(row.id);
      }
      for (const link of linksMap.values()) {
        for (const threadId of link.thread_ids) {
          const ids = inboundIdsByThread.get(threadId);
          if (!ids) continue;
          // push(...ids) would hit the same spread argument ceiling as Math.max.
          for (const id of ids) link.thread_email_ids.push(id);
        }
      }
    }
  }

  const focusSituations = situationRows.map((s) => {
    const link = linksMap.get(s.situation_id) || { email_ids: [], thread_ids: [], thread_email_ids: [] };
    const inboundEmails = link.email_ids.filter((e) => e.direction === "inbound").map((e) => e.id);
    const latestInboundId = maxInboundId(inboundEmails, link.thread_email_ids);
    return {
      situation_id: s.situation_id,
      version: s.version,
      title: s.title,
      description: s.description,
      priority: s.priority,
      status: s.status,
      deadline_at: s.deadline_at,
      next_follow_up_at: s.next_follow_up_at,
      waiting_on: s.waiting_on,
      reviewed_inbound_id: Number(s.reviewed_inbound_id || 0),
      latest_inbound_id: latestInboundId,
      email_ids: link.email_ids.map((e) => e.id),
      thread_ids: link.thread_ids,
    };
  });

  // 3. Fetch direct P0 open emails (aligned with effective triage rules)
  const asOfTime = new Date(asOf).getTime();
  const asOfEpoch = Math.floor(asOfTime / 1000);
  const cstToday = getCstDate(new Date(asOfTime).toISOString());
  const cstTodayStartEpoch = cstToday ? Math.floor(Date.parse(`${cstToday}T00:00:00+08:00`) / 1000) : asOfEpoch - 86400;
  const cstTodayEndEpoch = cstTodayStartEpoch + 86400;

  const directMails = db.prepare(`
    SELECT
      e.id,
      e.subject,
      e.from_name,
      e.from_addr,
      e.date,
      e.thread_id,
      COALESCE(e.is_read, 0) AS is_read,
      COALESCE(e.has_attachment, 0) AS has_attachment,
      c.level,
      SUBSTR(REPLACE(REPLACE(COALESCE(e.text_body, ''), CHAR(10), ' '), CHAR(13), ' '), 1, 300) AS snippet,
      COALESCE(et.version, 0) AS triage_version,
      'open' AS triage_state,
      CASE
        WHEN e.thread_id IS NULL OR TRIM(e.thread_id) = '' THEN 'unknown'
        WHEN (${THREAD_REPLIED_SQL}) THEN 'replied'
        ELSE 'unreplied'
      END AS reply_status,
      (SELECT COUNT(*) FROM action_items ai WHERE ai.email_id = e.id AND ai.status = 'pending') AS pending_action_count
    FROM emails e
    JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
    LEFT JOIN email_triage et ON et.email_id = e.id
    WHERE e.direction = 'inbound'
      AND c.level = 'P0'
      AND COALESCE(c.intent, '') != 'spam'
      AND (
        (et.state = 'open')
        OR (et.state = 'snoozed' AND et.snoozed_until IS NOT NULL AND CAST(strftime('%s', et.snoozed_until) AS INTEGER) <= ?)
        OR (
          et.state IS NULL
          AND CAST(strftime('%s', e.date) AS INTEGER) >= ? - 604800
          AND NOT (
            (${THREAD_REPLIED_SQL})
            AND NOT EXISTS (SELECT 1 FROM action_items ai WHERE ai.email_id = e.id AND ai.status = 'pending')
          )
        )
      )
    ORDER BY COALESCE(CAST(strftime('%s', e.date) AS INTEGER), 0) DESC, e.date DESC, e.id DESC
  `).all(asOfEpoch, asOfEpoch);

  // 3b. Fetch today's unread unreplied P1 emails for collapsible review group
  const todayP1Mails = db.prepare(`
    SELECT
      e.id,
      e.subject,
      e.from_name,
      e.from_addr,
      e.date,
      e.thread_id,
      COALESCE(e.is_read, 0) AS is_read,
      COALESCE(e.has_attachment, 0) AS has_attachment,
      c.level,
      SUBSTR(REPLACE(REPLACE(COALESCE(e.text_body, ''), CHAR(10), ' '), CHAR(13), ' '), 1, 300) AS snippet,
      COALESCE(et.version, 0) AS triage_version,
      'open' AS triage_state,
      'unreplied' AS reply_status,
      (SELECT COUNT(*) FROM action_items ai WHERE ai.email_id = e.id AND ai.status = 'pending') AS pending_action_count
    FROM emails e
    JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
    LEFT JOIN email_triage et ON et.email_id = e.id
    WHERE e.direction = 'inbound'
      AND c.level = 'P1'
      AND COALESCE(c.intent, '') != 'spam'
      AND COALESCE(e.is_read, 0) = 0
      AND CAST(strftime('%s', e.date) AS INTEGER) >= ?
      AND CAST(strftime('%s', e.date) AS INTEGER) < ?
      AND (
        et.state IS NULL
        OR et.state = 'open'
        OR (et.state = 'snoozed' AND et.snoozed_until IS NOT NULL AND CAST(strftime('%s', et.snoozed_until) AS INTEGER) <= ?)
      )
      AND NOT (${THREAD_REPLIED_SQL})
    ORDER BY COALESCE(CAST(strftime('%s', e.date) AS INTEGER), 0) DESC, e.date DESC, e.id DESC
  `).all(cstTodayStartEpoch, cstTodayEndEpoch, asOfEpoch);

  // 4. Build feed
  const feed = buildFocusFeed({
    asOf,
    timezone,
    actions: actionRows,
    situations: focusSituations,
    directMails,
    todayP1Mails,
  });

  const selectedCards = feed[section] || [];
  const total = selectedCards.length;
  const items = selectedCards.slice(offset, offset + pageSize);
  const actionCount = items.reduce((acc, card) => acc + (card.actions?.length || 0), 0);
  const nextOffset = offset + items.length < total ? offset + items.length : null;

  // Batch-attach email_summaries for the visible page (zero N+1)
  const pageEmailIds = Array.from(new Set(items.flatMap((c) => c.email_ids || [])));
  if (pageEmailIds.length > 0) {
    const emailPlaceholders = pageEmailIds.map(() => "?").join(", ");
    const summaryRows = db.prepare(`
      SELECT
        e.id,
        e.subject,
        e.from_name,
        e.from_addr,
        e.date,
        COALESCE(e.is_read, 0) AS is_read,
        COALESCE(e.has_attachment, 0) AS has_attachment,
        c.level,
        CASE
          WHEN e.direction = 'outbound' THEN 'not_applicable'
          WHEN e.thread_id IS NULL OR TRIM(e.thread_id) = '' THEN 'unknown'
          WHEN (${THREAD_REPLIED_SQL}) THEN 'replied'
          ELSE 'unreplied'
        END AS reply_status,
        (SELECT COUNT(*) FROM action_items ai WHERE ai.email_id = e.id AND ai.status = 'pending') AS pending_action_count
      FROM emails e
      LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
      WHERE e.id IN (${emailPlaceholders})
    `).all(...pageEmailIds);
    const summaryById = new Map(summaryRows.map((row) => [row.id, row]));
    for (const item of items) {
      if (!item.email_ids || item.email_ids.length === 0) continue;
      const summaries = item.email_ids.map((id) => summaryById.get(id)).filter(Boolean);
      if (summaries.length > 0) {
        item.email_summaries = summaries;
      }
    }
  }

  // Snapshot version derived deterministically from content
  const snapshotHash = createHash("sha256")
    .update(JSON.stringify(selectedCards.map((c) => c.key)))
    .digest("hex")
    .slice(0, 16);

  if (options.snapshot_version && options.snapshot_version !== snapshotHash) {
    const error = new Error("Focus snapshot has changed; please reload");
    error.code = "TODAY_SNAPSHOT_CHANGED";
    error.status = 409;
    error.statusCode = 409;
    throw error;
  }

  const countPendingActions = (cardList) =>
    cardList.reduce((acc, c) => acc + (c.actions ? c.actions.filter((a) => a.status === "pending").length : 0), 0);

  return {
    schema_version: 1,
    as_of: asOf,
    timezone,
    snapshot_version: snapshotHash,
    section,
    items,
    total,
    action_count: actionCount,
    next_offset: nextOffset,
    counts: {
      today: {
        work_count: feed.today.length,
        action_count: countPendingActions(feed.today),
      },
      upcoming: {
        work_count: feed.upcoming.length,
        action_count: countPendingActions(feed.upcoming),
      },
      review: {
        work_count: feed.review.length,
        action_count: countPendingActions(feed.review),
      },
      waiting: {
        work_count: feed.waiting.length,
        action_count: countPendingActions(feed.waiting),
      },
      tracking: {
        work_count: feed.tracking.length,
        action_count: countPendingActions(feed.tracking),
      },
    },
  };
}

/**
 * Find recent outbound threads from the last 7 days where we sent or replied,
 * no newer inbound reply has arrived yet, and no open situation already tracks them.
 * Strictly read-only.
 */
export function getWaitingCandidates(db, { asOf, limit = 20 } = {}) {
  const asOfTime = asOf ? new Date(asOf).getTime() : Date.now();
  const safeMs = Number.isFinite(asOfTime) ? asOfTime : Date.now();
  const asOfEpoch = Math.floor(safeMs / 1000);
  const cappedLimit = Math.max(1, Math.min(50, Number(limit || 20)));

  const rows = db.prepare(`
    SELECT
      e.id AS email_id,
      e.thread_id,
      COALESCE(e.subject, '') AS subject,
      COALESCE(e.to_addr, '') AS to_addr,
      e.date,
      SUBSTR(REPLACE(REPLACE(COALESCE(e.text_body, ''), CHAR(10), ' '), CHAR(13), ' '), 1, 200) AS snippet
    FROM emails e
    WHERE e.direction = 'outbound'
      AND e.thread_id IS NOT NULL
      AND TRIM(e.thread_id) != ''
      AND CAST(strftime('%s', e.date) AS INTEGER) >= ? - 604800
      AND NOT EXISTS (
        SELECT 1 FROM emails newer_out
         WHERE newer_out.thread_id = e.thread_id
           AND newer_out.direction = 'outbound'
           AND (
             (strftime('%s', newer_out.date) IS NOT NULL AND strftime('%s', e.date) IS NOT NULL AND (
               CAST(strftime('%s', newer_out.date) AS INTEGER) > CAST(strftime('%s', e.date) AS INTEGER)
               OR (CAST(strftime('%s', newer_out.date) AS INTEGER) = CAST(strftime('%s', e.date) AS INTEGER) AND newer_out.id > e.id)
             ))
             OR ((strftime('%s', newer_out.date) IS NULL OR strftime('%s', e.date) IS NULL) AND (
               newer_out.date > e.date OR (newer_out.date = e.date AND newer_out.id > e.id)
             ))
           )
      )
      AND NOT EXISTS (
        SELECT 1 FROM emails reply
         WHERE reply.thread_id = e.thread_id
           AND reply.direction = 'inbound'
           AND (
             (strftime('%s', reply.date) IS NOT NULL AND strftime('%s', e.date) IS NOT NULL AND CAST(strftime('%s', reply.date) AS INTEGER) > CAST(strftime('%s', e.date) AS INTEGER))
             OR ((strftime('%s', reply.date) IS NULL OR strftime('%s', e.date) IS NULL) AND reply.date > e.date)
           )
      )
      AND NOT EXISTS (
        SELECT 1 FROM situation_threads st
        JOIN situations s ON s.situation_id = st.situation_id
         WHERE st.thread_id = e.thread_id
           AND s.status IN ('active', 'waiting', 'snoozed')
      )
      AND NOT EXISTS (
        SELECT 1 FROM situation_emails se
        JOIN situations s ON s.situation_id = se.situation_id
         WHERE se.email_id = e.id
           AND s.status IN ('active', 'waiting', 'snoozed')
      )
    ORDER BY COALESCE(CAST(strftime('%s', e.date) AS INTEGER), 0) DESC, e.date DESC, e.id DESC
    LIMIT ?
  `).all(asOfEpoch, cappedLimit);

  return {
    items: rows.map((row) => ({
      email_id: Number(row.email_id),
      thread_id: String(row.thread_id),
      subject: String(row.subject || ""),
      to_addr: String(row.to_addr || ""),
      date: String(row.date || ""),
      snippet: String(row.snippet || ""),
    })),
  };
}

/**
 * Find the highest-priority open Situation matching the given email IDs or thread IDs,
 * matching via thread links first and falling back to email links.
 * Strictly read-only.
 */
export function findOpenSituationMatch(db, { emailIds = [], threadIds = [] } = {}) {
  const cleanEmailIds = Array.from(
    new Set(
      (Array.isArray(emailIds) ? emailIds : [])
        .map((id) => Number(id))
        .filter((id) => Number.isSafeInteger(id) && id > 0),
    ),
  );
  const cleanThreadIds = Array.from(
    new Set(
      (Array.isArray(threadIds) ? threadIds : [])
        .map((id) => (typeof id === "string" ? id.trim() : ""))
        .filter(Boolean),
    ),
  );

  if (cleanEmailIds.length === 0 && cleanThreadIds.length === 0) {
    return { situation: null };
  }

  let matched = null;
  if (cleanThreadIds.length > 0) {
    const placeholders = cleanThreadIds.map(() => "?").join(", ");
    matched = db.prepare(`
      SELECT DISTINCT s.situation_id, s.version, s.title, s.status, s.waiting_on, s.next_follow_up_at,
             s.reviewed_inbound_id, s.updated_at
        FROM situations s
        JOIN situation_threads st ON st.situation_id = s.situation_id
       WHERE s.status IN ('active', 'waiting', 'snoozed')
         AND st.thread_id IN (${placeholders})
       ORDER BY s.updated_at DESC, s.situation_id DESC
       LIMIT 1
    `).get(...cleanThreadIds);
  }

  if (!matched && cleanEmailIds.length > 0) {
    const placeholders = cleanEmailIds.map(() => "?").join(", ");
    matched = db.prepare(`
      SELECT DISTINCT s.situation_id, s.version, s.title, s.status, s.waiting_on, s.next_follow_up_at,
             s.reviewed_inbound_id, s.updated_at
        FROM situations s
        JOIN situation_emails se ON se.situation_id = s.situation_id
       WHERE s.status IN ('active', 'waiting', 'snoozed')
         AND se.email_id IN (${placeholders})
       ORDER BY s.updated_at DESC, s.situation_id DESC
       LIMIT 1
    `).get(...cleanEmailIds);
  }

  if (!matched) {
    return { situation: null };
  }

  const linkedEmailIds = db
    .prepare("SELECT email_id FROM situation_emails WHERE situation_id = ? ORDER BY email_id ASC")
    .all(matched.situation_id)
    .map((r) => Number(r.email_id));
  const linkedThreadIds = db
    .prepare("SELECT thread_id FROM situation_threads WHERE situation_id = ? ORDER BY thread_id ASC")
    .all(matched.situation_id)
    .map((r) => String(r.thread_id));

  let latestInboundId = 0;
  if (linkedEmailIds.length > 0 || linkedThreadIds.length > 0) {
    const clauses = [];
    const params = [];
    if (linkedEmailIds.length > 0) {
      clauses.push(`id IN (${linkedEmailIds.map(() => "?").join(", ")})`);
      params.push(...linkedEmailIds);
    }
    if (linkedThreadIds.length > 0) {
      clauses.push(`thread_id IN (${linkedThreadIds.map(() => "?").join(", ")})`);
      params.push(...linkedThreadIds);
    }
    const maxRow = db
      .prepare(`SELECT COALESCE(MAX(id), 0) AS max_id FROM emails WHERE direction = 'inbound' AND (${clauses.join(" OR ")})`)
      .get(...params);
    latestInboundId = Number(maxRow?.max_id || 0);
  }

  return {
    situation: {
      situation_id: matched.situation_id,
      version: Number(matched.version || 0),
      title: String(matched.title || ""),
      status: String(matched.status || "active"),
      waiting_on: matched.waiting_on ?? null,
      next_follow_up_at: matched.next_follow_up_at ?? null,
      reviewed_inbound_id: Number(matched.reviewed_inbound_id || 0),
      latest_inbound_id: latestInboundId,
      email_ids: linkedEmailIds,
      thread_ids: linkedThreadIds,
    },
  };
}
