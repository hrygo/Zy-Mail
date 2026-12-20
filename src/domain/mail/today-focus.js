/**
 * Today Focus domain rules: CST date helpers, card construction and
 * deterministic ordering of the Today/Upcoming/Review/Waiting/Tracking feed.
 *
 * Pure functions only — the database adapter in
 * src/infrastructure/sqlite/today-focus-queries.js reads rows and calls
 * buildFocusFeed() to produce the final projection.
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
export function maxInboundId(...idLists) {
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
