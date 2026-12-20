/**
 * Action-item domain rules (ISS-025): transition table, optimistic-lock
 * version validation, date validation and the minimal audit projection.
 *
 * Pure rules only — no database or framework imports. The SQLite store in
 * src/infrastructure/sqlite/action-item-store.js applies these rules inside
 * transactions; src/services/action-item-service.js is the legacy facade.
 */

export function actionError(code, message, status = 400) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  error.statusCode = status;
  return error;
}

export const STATUSES = Object.freeze(["pending", "done", "skipped"]);

/** The single authoritative transition table (ISS-025 acceptance rubric). */
export const ACTION_ITEM_TRANSITIONS = Object.freeze({
  pending: Object.freeze(["done", "skipped"]),
  done: Object.freeze(["pending"]),
  skipped: Object.freeze(["pending"]),
});

/** Target status -> audit event_type for an actual state transition. */
export const TRANSITION_EVENT_TYPES = Object.freeze({
  done: "complete",
  skipped: "skip",
  pending: "reopen",
});

export function assertActionItemTransition(from, to) {
  if (!Object.hasOwn(ACTION_ITEM_TRANSITIONS, from) || !ACTION_ITEM_TRANSITIONS[from].includes(to)) {
    throw actionError("INVALID_TRANSITION", `Action item transition ${from} -> ${to} is not allowed`, 400);
  }
}

export function versionConflictError(current) {
  const err = actionError("VERSION_CONFLICT", "数据已被其他页面修改，请刷新后重试", 409);
  // `item` is the raw current row for local callers only; WebUI routes must
  // project it through their public shape before serializing an error response.
  err.details = { current_version: current?.version ?? 0, item: current ?? null };
  return err;
}

export function normalizeRequiredVersion(value) {
  if (value === undefined || value === null || value === "") {
    throw actionError("MISSING_VERSION", "version is required for action item updates", 400);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw actionError("INVALID_VERSION", "version must be a non-negative integer", 400);
  }
  return parsed;
}

/** Minimal audit projection: never leak email or Feishu internal fields into events. */
export function auditSnapshot(item) {
  if (!item) return null;
  return JSON.stringify({
    description: item.description ?? null,
    deadline: item.deadline ?? null,
    priority: item.priority ?? null,
    status: item.status ?? null,
    outcome: item.outcome ?? null,
    version: item.version ?? null,
  });
}

const EXPLICIT_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

export function validatePlannedFor(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw actionError("INVALID_DATE", "planned_for must be a valid YYYY-MM-DD date", 400);
  }
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) {
    throw actionError("INVALID_DATE", "planned_for must be a valid calendar date", 400);
  }
  return value;
}

export function validateSnoozedUntil(value) {
  if (value === null || value === undefined || value === "") return null;
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!EXPLICIT_TIMESTAMP.test(trimmed) || !Number.isFinite(Date.parse(trimmed))) {
    throw actionError("INVALID_TIMESTAMP", "snoozed_until must be an ISO timestamp with explicit timezone offset", 400);
  }
  return trimmed;
}

export function normalizeFilter(value, allowed, fallback) {
  return allowed.has(value) ? value : fallback;
}
