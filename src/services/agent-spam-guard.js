/**
 * Shared spam-isolation guard for Agent Handoff Sidecar routes, PermissionPolicy
 * attachment reverse-authorization, and CLI/workspace read paths.
 *
 * Uses `nonSpamEmailSqlPredicate` from `src/infrastructure/sqlite/mail-query-sql.js`
 * as the single SQL source of truth.
 */
import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { nonSpamEmailSqlPredicate } from "../infrastructure/sqlite/mail-query-sql.js";
import { toPortableAttachmentPath, toStoredAttachmentPath } from "./attachment-path.js";
import { paths } from "../paths.js";
import { WorkspaceError } from "../domain/errors.js";

export { nonSpamEmailSqlPredicate };

const VALID_SOURCE_KINDS = new Set([
  "email",
  "all_attachments",
  "attachment",
  "thread",
  "daily_schedule",
]);

function isPositiveSafeInt(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function invalidRequestError(message, details = undefined) {
  return new WorkspaceError("INVALID_AGENT_REQUEST", message, {
    status: 400,
    retryable: false,
    ...(details !== undefined ? { details } : {}),
  });
}

function sourceNotFoundError(message, details = undefined) {
  return new WorkspaceError("AGENT_SOURCE_NOT_FOUND", message, {
    status: 404,
    retryable: false,
    ...(details !== undefined ? { details } : {}),
  });
}

export function createSpamBlockedError(
  message = "Spam emails are blocked from agent access",
  details = undefined,
) {
  return new WorkspaceError("SPAM_BLOCKED", message, {
    status: 403,
    retryable: false,
    ...(details !== undefined ? { details } : {}),
  });
}

function escapeLike(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

/**
 * Returns true if `emailId` exists in `emails` AND its effective triage state
 * is `'spam'`. Non-existent IDs return `false` (existence is checked separately).
 */
export function isEmailSpam(db, emailId) {
  const id = Number(emailId);
  if (!db || typeof db.prepare !== "function" || !Number.isSafeInteger(id) || id < 1) {
    return false;
  }
  const row = db.prepare(`
    SELECT 1 AS is_spam
    FROM emails e
    WHERE e.id = ?
      AND NOT (${nonSpamEmailSqlPredicate("e")})
    LIMIT 1
  `).get(id);
  return Boolean(row);
}

/**
 * Whole-thread fail-closed spam check: returns true if ANY email belonging to
 * `threadId` has effective triage state `'spam'`.
 */
export function isThreadSpam(db, threadId) {
  if (!db || typeof db.prepare !== "function" || typeof threadId !== "string") {
    return false;
  }
  const normalized = threadId.trim();
  if (!normalized) return false;
  const row = db.prepare(`
    SELECT 1 AS has_spam
    FROM emails e
    WHERE e.thread_id = ?
      AND NOT (${nonSpamEmailSqlPredicate("e")})
    LIMIT 1
  `).get(normalized);
  return Boolean(row);
}

export function assertEmailNotSpam(db, emailId) {
  if (isEmailSpam(db, emailId)) {
    throw createSpamBlockedError("Email is classified as spam and blocked from agent access", {
      email_id: Number(emailId),
    });
  }
}

export function assertThreadNotSpam(db, threadId) {
  if (isThreadSpam(db, threadId)) {
    throw createSpamBlockedError("Thread contains spam email and is blocked from agent access", {
      thread_id: String(threadId).trim(),
    });
  }
}

function validateCreateSource(db, { sourceKind, meta }) {
  if (typeof sourceKind !== "string" || !VALID_SOURCE_KINDS.has(sourceKind)) {
    throw invalidRequestError("Unsupported sourceKind");
  }
  if (meta !== undefined && meta !== null && (typeof meta !== "object" || Array.isArray(meta))) {
    throw invalidRequestError("meta must be an object");
  }
  const safeMeta = meta ?? {};

  if (sourceKind === "email" || sourceKind === "all_attachments") {
    if (!isPositiveSafeInt(safeMeta.emailId)) {
      throw invalidRequestError(`${sourceKind} requires a positive integer meta.emailId`);
    }
    const row = db.prepare("SELECT id FROM emails WHERE id = ?").get(safeMeta.emailId);
    if (!row) {
      throw sourceNotFoundError(`Email ${safeMeta.emailId} not found`, { email_id: safeMeta.emailId });
    }
    assertEmailNotSpam(db, row.id);
    return {
      emailId: Number(row.id),
      threadId: null,
      attachmentId: null,
      emailIds: [],
    };
  }

  if (sourceKind === "attachment") {
    if (!isPositiveSafeInt(safeMeta.attachmentId)) {
      throw invalidRequestError("attachment requires a positive integer meta.attachmentId");
    }
    if (safeMeta.emailId !== undefined && safeMeta.emailId !== null && !isPositiveSafeInt(safeMeta.emailId)) {
      throw invalidRequestError("meta.emailId must be a positive integer when provided");
    }
    const att = db.prepare("SELECT id, email_id FROM attachments WHERE id = ?").get(safeMeta.attachmentId);
    if (!att) {
      throw sourceNotFoundError(`Attachment ${safeMeta.attachmentId} not found`, {
        attachment_id: safeMeta.attachmentId,
      });
    }
    const parentEmailId = Number(att.email_id);
    if (safeMeta.emailId !== undefined && safeMeta.emailId !== null && safeMeta.emailId !== parentEmailId) {
      throw invalidRequestError("meta.emailId does not match attachment parent email");
    }
    const emailRow = db.prepare("SELECT id FROM emails WHERE id = ?").get(parentEmailId);
    if (!emailRow) {
      throw sourceNotFoundError(`Attachment parent email ${parentEmailId} not found`, {
        email_id: parentEmailId,
      });
    }
    assertEmailNotSpam(db, parentEmailId);
    return {
      emailId: parentEmailId,
      threadId: null,
      attachmentId: Number(att.id),
      emailIds: [],
    };
  }

  if (sourceKind === "thread") {
    const hasEmailId = safeMeta.emailId !== undefined && safeMeta.emailId !== null;
    if (hasEmailId && !isPositiveSafeInt(safeMeta.emailId)) {
      throw invalidRequestError("meta.emailId must be a positive integer when provided");
    }

    let normalizedThreadId = null;
    if (safeMeta.threadId !== undefined && safeMeta.threadId !== null) {
      if (typeof safeMeta.threadId !== "string") {
        throw invalidRequestError("meta.threadId must be a non-empty string when provided");
      }
      const trimmed = safeMeta.threadId.trim();
      if (trimmed === "") {
        if (!hasEmailId || safeMeta.threadId.length > 0) {
          throw invalidRequestError("meta.threadId must be a non-empty string");
        }
      } else {
        normalizedThreadId = trimmed;
      }
    }

    if (!hasEmailId && normalizedThreadId === null) {
      throw invalidRequestError("thread requires at least one of meta.threadId or meta.emailId");
    }

    let resolvedEmailId = null;
    let resolvedThreadId = normalizedThreadId;

    if (hasEmailId) {
      const emailRow = db.prepare("SELECT id, thread_id FROM emails WHERE id = ?").get(safeMeta.emailId);
      if (!emailRow) {
        throw sourceNotFoundError(`Email ${safeMeta.emailId} not found`, { email_id: safeMeta.emailId });
      }
      assertEmailNotSpam(db, emailRow.id);
      const rowThreadId = typeof emailRow.thread_id === "string" && emailRow.thread_id.trim() !== ""
        ? emailRow.thread_id.trim()
        : null;
      if (normalizedThreadId !== null && rowThreadId !== normalizedThreadId) {
        throw invalidRequestError("meta.emailId does not belong to meta.threadId");
      }
      resolvedEmailId = Number(emailRow.id);
      if (resolvedThreadId === null && rowThreadId !== null) {
        assertThreadNotSpam(db, rowThreadId);
        resolvedThreadId = rowThreadId;
      }
    }

    if (normalizedThreadId !== null) {
      const countRow = db.prepare("SELECT COUNT(*) AS cnt FROM emails WHERE thread_id = ?").get(normalizedThreadId);
      if (!countRow || Number(countRow.cnt) === 0) {
        throw sourceNotFoundError(`Thread ${normalizedThreadId} not found`, { thread_id: normalizedThreadId });
      }
      assertThreadNotSpam(db, normalizedThreadId);
      resolvedThreadId = normalizedThreadId;
    }

    return {
      emailId: resolvedEmailId,
      threadId: resolvedThreadId,
      attachmentId: null,
      emailIds: [],
    };
  }

  // daily_schedule
  let rawEmailIds = [];
  if (safeMeta.emailIds !== undefined && safeMeta.emailIds !== null) {
    if (!Array.isArray(safeMeta.emailIds)) {
      throw invalidRequestError("meta.emailIds must be an array of positive integers");
    }
    for (const item of safeMeta.emailIds) {
      if (!isPositiveSafeInt(item)) {
        throw invalidRequestError("meta.emailIds must contain only positive integers");
      }
    }
    rawEmailIds = safeMeta.emailIds;
  }

  const emailIds = [...new Set(rawEmailIds)].sort((a, b) => a - b);
  for (const id of emailIds) {
    const row = db.prepare("SELECT id FROM emails WHERE id = ?").get(id);
    if (!row) {
      throw sourceNotFoundError(`Email ${id} not found`, { email_id: id });
    }
    assertEmailNotSpam(db, id);
  }

  return {
    emailId: null,
    threadId: null,
    attachmentId: null,
    emailIds,
  };
}

function validateContinueSource(db, { run }) {
  if (!run || typeof run !== "object") {
    throw invalidRequestError("Persisted run record is required for continue check");
  }

  const emailId = run.email_id ?? run.emailId ?? null;
  if (emailId !== null && emailId !== undefined) {
    assertEmailNotSpam(db, emailId);
  }

  const sourceKind = run.source_kind ?? run.sourceKind ?? null;
  if (sourceKind === "thread" && emailId !== null && emailId !== undefined) {
    const emailRow = db.prepare("SELECT thread_id FROM emails WHERE id = ?").get(emailId);
    if (typeof emailRow?.thread_id === "string" && emailRow.thread_id.trim() !== "") {
      assertThreadNotSpam(db, emailRow.thread_id);
    }
  }

  const hasEmailIdsJson = Object.hasOwn(run, "email_ids_json") || Object.hasOwn(run, "emailIdsJson");
  const rawEmailIdsJson = run.email_ids_json ?? run.emailIdsJson;
  if (hasEmailIdsJson && rawEmailIdsJson !== null && rawEmailIdsJson !== undefined && rawEmailIdsJson !== "") {
    let parsed;
    try {
      parsed = typeof rawEmailIdsJson === "string" ? JSON.parse(rawEmailIdsJson) : rawEmailIdsJson;
    } catch {
      throw createSpamBlockedError("Invalid persisted email_ids_json; continuation blocked (fail-closed)");
    }
    if (!Array.isArray(parsed)) {
      throw createSpamBlockedError("Persisted email_ids_json is not an array; continuation blocked (fail-closed)");
    }
    for (const item of parsed) {
      if (!isPositiveSafeInt(item)) {
        throw createSpamBlockedError("Persisted email_ids_json contains invalid email id; continuation blocked (fail-closed)");
      }
      assertEmailNotSpam(db, item);
    }
  } else if (Array.isArray(run.emailIds)) {
    for (const item of run.emailIds) {
      if (!isPositiveSafeInt(item)) {
        throw createSpamBlockedError("Persisted emailIds contains invalid email id; continuation blocked (fail-closed)");
      }
      assertEmailNotSpam(db, item);
    }
  }

  const threadId = run.thread_id ?? run.threadId ?? null;
  if (typeof threadId === "string" && threadId.trim() !== "") {
    assertThreadNotSpam(db, threadId);
  }

  const attachmentId = run.attachment_id ?? run.attachmentId ?? null;
  if (attachmentId !== null && attachmentId !== undefined) {
    const att = db.prepare("SELECT email_id FROM attachments WHERE id = ?").get(attachmentId);
    if (att && att.email_id !== null && att.email_id !== undefined) {
      assertEmailNotSpam(db, att.email_id);
    }
  }

  return { ok: true };
}

/**
 * Dual-mode (`create` | `continue`) source validation and spam guard for
 * Sidecar Agent Runs (`POST /api/agent-runs` and `POST /api/agent-runs/:runId/messages`).
 */
export function assertAgentRunSourceAllowed(db, { mode = "create", sourceKind, meta, run } = {}) {
  if (!db || typeof db.prepare !== "function") {
    throw new TypeError("assertAgentRunSourceAllowed requires a database handle");
  }
  if (mode === "create") {
    return validateCreateSource(db, { sourceKind, meta });
  }
  if (mode === "continue") {
    return validateContinueSource(db, { run });
  }
  throw invalidRequestError(`Unsupported guard mode: ${String(mode)}`);
}

/**
 * Fail-closed reverse authorization for L1 read-only file access inside
 * `attachmentRoot`.
 *
 * Returns true ONLY when:
 * 1. `targetPath` resolves via `realpathSync` to an existing regular file
 *    strictly inside `realpathSync(attachmentRoot)`;
 * 2. Its portable relative path matches >= 1 `attachments` row in SQLite; and
 * 3. EVERY matched `attachments.email_id` exists in `emails` AND is NOT spam.
 */
export function isStoredAttachmentPathAllowed(
  db,
  targetPath,
  { attachmentRoot = paths.attachments } = {},
) {
  if (!db || typeof db.prepare !== "function" || typeof targetPath !== "string" || !targetPath.trim() || !attachmentRoot) {
    return false;
  }

  let realRoot;
  let realTarget;
  let targetStat;
  try {
    realRoot = realpathSync(attachmentRoot);
    realTarget = realpathSync(targetPath);
    targetStat = statSync(realTarget, { bigint: true });
    if (!targetStat.isFile()) return false;
  } catch {
    return false;
  }

  const portableRelPath = toStoredAttachmentPath(realTarget, { root: realRoot });
  if (!portableRelPath) return false;

  const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
  const targetLower = portableRelPath.toLowerCase();
  const suffixPattern = `%/${escapeLike(targetLower)}`;
  const candidates = db.prepare(`
    SELECT a.id, a.email_id, a.parsed_path
    FROM attachments a
    WHERE a.parsed_path IS NOT NULL
      AND TRIM(a.parsed_path) <> ''
      AND (
        LOWER(REPLACE(a.parsed_path, '\\', '/')) = ?
        OR LOWER(REPLACE(a.parsed_path, '\\', '/')) LIKE ? ESCAPE '\\'
      )
  `).all(targetLower, suffixPattern);

  const matched = candidates.filter((row) => {
    const normalized = toPortableAttachmentPath(row.parsed_path, { root: realRoot });
    if (normalized === null) return false;
    const pathMatches = caseInsensitive
      ? normalized.toLowerCase() === targetLower
      : normalized === portableRelPath;
    if (!pathMatches) return false;
    try {
      const candidatePath = resolve(realRoot, ...normalized.split("/"));
      const candidateReal = realpathSync(candidatePath);
      const candidateStat = statSync(candidateReal, { bigint: true });
      if (!candidateStat.isFile()) return false;
      return candidateStat.dev === targetStat.dev && candidateStat.ino === targetStat.ino;
    } catch {
      return false;
    }
  });

  if (matched.length === 0) return false;

  const emailIds = [];
  const seen = new Set();
  for (const row of matched) {
    const emailId = Number(row.email_id);
    if (!Number.isSafeInteger(emailId) || emailId < 1) return false;
    if (!seen.has(emailId)) {
      seen.add(emailId);
      emailIds.push(emailId);
    }
  }

  const placeholders = emailIds.map(() => "?").join(",");
  const row = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM emails e
    WHERE e.id IN (${placeholders})
      AND ${nonSpamEmailSqlPredicate("e")}
  `).get(...emailIds);

  return Number(row?.cnt || 0) === emailIds.length;
}
