import { classify } from "../constants.js";
import { bumpWebuiDataVersion, LEVEL_SUBQUERY } from "../db/index.js";
import { priorityRuleMode, priorityRuleSemanticKey } from "./priority-rule-matcher.js";
import { priorityRuleStore } from "./priority-rule-store.js";

function bumpDataVersionSafe(db) {
  try {
    bumpWebuiDataVersion(db);
  } catch {
    // Minimal test schemas without webui_meta can ignore version bumps.
  }
}

/**
 * Distinct same-level corrections required before a candidate is created.
 * A single correction may be a mood swing; three consistent ones are evidence.
 */
export const WATCHED_SENDER_SUGGESTION_MIN_EVIDENCE = 3;

/**
 * The rule the accept path writes for a suggestion, or undefined when the
 * suggestion type has no rule mapping. This is the single source of truth for
 * which levels each suggestion type can actually realize: watched_sender and
 * keyword accepts always produce P1 watch rules.
 */
export function buildPriorityRuleFromSuggestion(suggestion) {
  if (suggestion?.suggestion_type === "watched_sender") {
    return {
      type: "sender",
      pattern: suggestion.pattern,
      match: "exact",
      level: "P1",
      mode: "watch",
      source: "user",
      enabled: true,
    };
  }
  if (suggestion?.suggestion_type === "keyword") {
    return {
      type: "keyword",
      pattern: suggestion.pattern,
      match: "contains",
      level: "P1",
      mode: "watch",
      source: "user",
      enabled: true,
    };
  }
  return undefined;
}

function findSuggestionRule(rules, rule) {
  const key = priorityRuleSemanticKey(rule);
  return rules.find((candidate) => priorityRuleSemanticKey(candidate) === key);
}

function rulesRealizeSuggestion(rules, rule, suggestion) {
  if (!rule?.enabled || priorityRuleMode(rule) !== "watch" || rule.level !== suggestion.proposed_level) return false;

  const sample = suggestion.suggestion_type === "watched_sender"
    ? { from: suggestion.pattern }
    : { subject: suggestion.pattern };
  const result = classify({
    to: "",
    cc: "",
    from: "",
    subject: "",
    text: "",
    ...sample,
    priorityRules: rules,
  });
  return result === suggestion.proposed_level;
}

/** Test the rule set that the store would publish, including duplicate rules. */
export function isRealizableClassificationSuggestion(suggestion, { rules = [] } = {}) {
  const rule = buildPriorityRuleFromSuggestion(suggestion);
  if (!rule) return false;
  const existing = findSuggestionRule(rules, rule);
  return existing
    ? rulesRealizeSuggestion(rules, existing, suggestion)
    : rulesRealizeSuggestion([...rules, rule], rule, suggestion);
}

/**
 * Current-rule snapshot for the read/accept-time realisability recheck. An
 * injected compatibility store that only exposes `append` cannot provide a
 * snapshot; `undefined` then means "not recheckable here" and callers fall
 * back to their pre-check behavior. The real rule store always resolves
 * (non-strict load degrades instead of throwing).
 */
function resolveRealizabilityRules(store) {
  if (typeof store?.load !== "function") return undefined;
  try {
    return store.load({ materialize: false, strict: false, fresh: true }).rules;
  } catch {
    return undefined;
  }
}

/**
 * Overrides the classification level of an email as a user decision.
 * Writes to classifications (classified_by='user') and appends to classification_feedback.
 * Three or more same-level P1 corrections from one sender suggest a
 * watched_sender rule — the only level that path can realize (ISS-028).
 */
export function overrideClassification(db, { emailId, level, reason = "user_manual_override", actor = "local_user", store = priorityRuleStore }) {
  const id = Number(emailId);
  if (!Number.isSafeInteger(id) || id < 1) {
    const err = new Error("Invalid email ID");
    err.statusCode = 400;
    err.code = "INVALID_ID";
    throw err;
  }
  if (!["P0", "P1", "P2"].includes(level)) {
    const err = new Error(`Invalid classification level: ${level}`);
    err.statusCode = 400;
    err.code = "INVALID_LEVEL";
    throw err;
  }

  const email = db.prepare("SELECT id, from_addr, from_name, subject FROM emails WHERE id = ?").get(id);
  if (!email) {
    const err = new Error("Email not found");
    err.statusCode = 404;
    err.code = "NOT_FOUND";
    throw err;
  }

  const current = db.prepare(`SELECT level, classified_by FROM ${LEVEL_SUBQUERY} c WHERE c.email_id = ?`).get(id);
  const previousLevel = current?.level || null;

  db.transaction(() => {
    // 1. Upsert user classification
    db.prepare(`
      INSERT INTO classifications (email_id, level, classified_by, reasoning, reason_code, created_at)
      VALUES (?, ?, 'user', ?, 'user_override', datetime('now'))
      ON CONFLICT(email_id, classified_by) DO UPDATE
      SET level = excluded.level, reasoning = excluded.reasoning, created_at = excluded.created_at
    `).run(id, level, reason);

    // 2. Insert audit feedback event
    db.prepare(`
      INSERT INTO classification_feedback (email_id, event_type, previous_level, new_level, reason, actor, created_at)
      VALUES (?, 'override', ?, ?, ?, ?, datetime('now'))
    `).run(id, previousLevel, level, reason, actor);

    // 3. Rule feedback heuristic: P0 is decided by To-field + subject semantics
    // and the watched_sender accept path can only realize P1, so only P1
    // corrections feed the suggestion pipeline (ISS-028).
    if (level === "P1" && email.from_addr) {
      const senderOverrides = db.prepare(`
        SELECT COUNT(DISTINCT cf.email_id) as cnt
        FROM classification_feedback cf
        JOIN emails e ON e.id = cf.email_id
        WHERE cf.event_type = 'override' AND cf.new_level = 'P1' AND e.from_addr = ?
      `).get(email.from_addr)?.cnt || 0;

      if (senderOverrides >= WATCHED_SENDER_SUGGESTION_MIN_EVIDENCE) {
        const fingerprint = `watched_sender:${email.from_addr.trim().toLowerCase()}:${level}`;
        const candidate = {
          suggestion_type: "watched_sender",
          pattern: email.from_addr,
          proposed_level: level,
        };
        const currentRules = resolveRealizabilityRules(store);
        if (currentRules && isRealizableClassificationSuggestion(candidate, { rules: currentRules })) {
          // The fingerprint pins the level, so proposed_level can never be
          // frozen to a level the evidence does not support. Status is
          // untouched: a rejected candidate stays rejected, later evidence
          // only refreshes the counts.
          db.prepare(`
            INSERT INTO classification_suggestions (fingerprint, suggestion_type, pattern, proposed_level, evidence_count, status, created_at)
            VALUES (?, 'watched_sender', ?, ?, ?, 'pending', datetime('now'))
            ON CONFLICT(fingerprint) DO UPDATE
            SET evidence_count = excluded.evidence_count, proposed_level = excluded.proposed_level
          `).run(fingerprint, email.from_addr, level, senderOverrides);
        }
      }
    }

    bumpDataVersionSafe(db);
  })();

  return {
    success: true,
    emailId: id,
    previousLevel,
    newLevel: level,
  };
}

/**
 * Resets user override on an email, falling back to rule/agent classification.
 */
export function resetClassification(db, { emailId, actor = "local_user" }) {
  const id = Number(emailId);
  if (!Number.isSafeInteger(id) || id < 1) {
    const err = new Error("Invalid email ID");
    err.statusCode = 400;
    err.code = "INVALID_ID";
    throw err;
  }

  const current = db.prepare(`SELECT level, classified_by FROM ${LEVEL_SUBQUERY} c WHERE c.email_id = ?`).get(id);
  const previousLevel = current?.level || null;

  let fallbackLevel = null;
  db.transaction(() => {
    db.prepare("DELETE FROM classifications WHERE email_id = ? AND classified_by = 'user'").run(id);

    const fallback = db.prepare(`SELECT level FROM ${LEVEL_SUBQUERY} c WHERE c.email_id = ?`).get(id);
    fallbackLevel = fallback?.level || null;

    db.prepare(`
      INSERT INTO classification_feedback (email_id, event_type, previous_level, new_level, reason, actor, created_at)
      VALUES (?, 'reset', ?, ?, 'reset_to_default', ?, datetime('now'))
    `).run(id, previousLevel, fallbackLevel, actor);

    bumpDataVersionSafe(db);
  })();

  return {
    success: true,
    emailId: id,
    resetLevel: fallbackLevel,
  };
}

export function listClassificationSuggestions(db, { status = "pending", store = priorityRuleStore } = {}) {
  const rows = db.prepare(`
    SELECT id, fingerprint, suggestion_type, pattern, proposed_level, evidence_count, status, created_at, decided_at
    FROM classification_suggestions
    WHERE status = ?
    ORDER BY evidence_count DESC, created_at DESC
  `).all(status);

  if (status !== "pending") return rows;

  // Pending rows the accept path can no longer realize — legacy rows created
  // before the level-aware ISS-028 pipeline (old `watched_sender:<addr>`
  // fingerprint, possibly proposed_level 'P0') or rows shadowed by later rule
  // edits — must not surface as actionable. Accept remains the authoritative
  // fail-closed gate that transitions them to 'rejected'.
  const currentRules = resolveRealizabilityRules(store);
  if (!currentRules) return rows;
  return rows.filter((row) => isRealizableClassificationSuggestion(row, { rules: currentRules }));
}

export function appendPriorityRuleFromSuggestion(suggestion, { store = priorityRuleStore, validateRules } = {}) {
  const rule = buildPriorityRuleFromSuggestion(suggestion);
  if (!rule) return undefined;
  return store.append(rule, { validateRules });
}

function unrealizableSuggestion() {
  return Object.assign(new Error("Suggestion can no longer be realized at its proposed level"), {
    statusCode: 409,
    code: "SUGGESTION_NOT_REALIZABLE",
  });
}

export function acceptClassificationSuggestion(
  db,
  id,
  { configAppender, store = priorityRuleStore } = {},
) {
  const suggestionId = Number(id);
  const suggestion = db.prepare("SELECT * FROM classification_suggestions WHERE id = ?").get(suggestionId);
  if (!suggestion) {
    const err = new Error("Suggestion not found");
    err.statusCode = 404;
    err.code = "NOT_FOUND";
    throw err;
  }

  try {
    const currentRules = resolveRealizabilityRules(store);
    if (currentRules && !isRealizableClassificationSuggestion(suggestion, { rules: currentRules })) {
      throw unrealizableSuggestion();
    }

    if (typeof configAppender === "function") {
      if (suggestion.suggestion_type === "watched_sender") {
        configAppender({ sender: suggestion.pattern });
      } else if (suggestion.suggestion_type === "keyword") {
        configAppender({ keyword: suggestion.pattern });
      }
    } else {
      appendPriorityRuleFromSuggestion(suggestion, {
        store,
        validateRules(rules) {
          const rule = findSuggestionRule(rules, buildPriorityRuleFromSuggestion(suggestion));
          if (!rulesRealizeSuggestion(rules, rule, suggestion)) throw unrealizableSuggestion();
        },
      });
    }
  } catch (error) {
    if (error?.code !== "SUGGESTION_NOT_REALIZABLE") throw error;
    db.prepare(`
      UPDATE classification_suggestions
      SET status = 'rejected', decided_at = datetime('now')
      WHERE id = ?
    `).run(suggestionId);
    throw error;
  }

  db.prepare(`
    UPDATE classification_suggestions
    SET status = 'accepted', decided_at = datetime('now')
    WHERE id = ?
  `).run(suggestionId);

  return { success: true, id: suggestionId, status: "accepted" };
}

export function rejectClassificationSuggestion(db, id) {
  const suggestionId = Number(id);
  const suggestion = db.prepare("SELECT * FROM classification_suggestions WHERE id = ?").get(suggestionId);
  if (!suggestion) {
    const err = new Error("Suggestion not found");
    err.statusCode = 404;
    err.code = "NOT_FOUND";
    throw err;
  }

  db.prepare(`
    UPDATE classification_suggestions
    SET status = 'rejected', decided_at = datetime('now')
    WHERE id = ?
  `).run(suggestionId);

  return { success: true, id: suggestionId, status: "rejected" };
}
