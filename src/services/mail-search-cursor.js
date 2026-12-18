/**
 * Keyset pagination state for `zy-mail query search`.
 *
 * Why keyset and not OFFSET: OFFSET re-runs the sort from the start on every
 * page, so page 40 costs 40x page 1, and any row inserted at the top shifts
 * the window, so the caller sees one message twice and misses another. Keyset
 * continues from the last row's sort tuple, which is stable, indexable and
 * costs the same on page 40 as on page 1.
 *
 * Why there is a generation counter: a keyset is only stable while its sort
 * keys stay put. Mail sync rewrites subject/date/classification and deletes
 * rows, all of which reshuffle the tuple under the reader's feet. The
 * `agent_query_generation` counter (migration 028) records those changes; a
 * cursor whose generation no longer matches is rejected as CURSOR_STALE rather
 * than continuing against a result set that no longer exists.
 *
 * The cursor is query state, not a capability. It grants no access beyond what
 * the caller could already read, so it carries no signature and no key. Every
 * value is re-validated and re-bound to a parameterized query, which is what
 * makes a tampered cursor a validation error instead of an injection.
 */
import { createHash } from "node:crypto";

export const CURSOR_VERSION = 1;
export const CURSOR_TTL_MS = 10 * 60 * 1000;
const CURSOR_TTL_SECONDS = CURSOR_TTL_MS / 1000;
export const CURSOR_MAX_BYTES = 4096;

export class CursorError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = "CursorError";
    this.code = code;
    this.details = details;
    this.retryable = false;
  }
}

/**
 * Identity of a filter set. Two calls may only share a cursor when they ask for
 * the same thing, otherwise page 2 would silently apply page 1's ranking to a
 * different query. Hashing keeps the raw keyword and sender out of the cursor
 * (it travels in argv and logs) while still binding the two together.
 */
export function filtersFingerprint(filters) {
  const normalized = Object.keys(filters)
    .sort()
    .map((key) => {
      const value = filters[key];
      if (value === undefined || value === null || value === "") return null;
      return [key, typeof value === "boolean" ? String(value) : String(value)];
    })
    .filter(Boolean);
  // 48 bits. The fingerprint only has to distinguish filter sets within one
  // 10-minute paging session, and the cursor itself is capped at 4 KiB; a
  // longer digest would spend context bytes on collision resistance nobody can
  // use.
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex").slice(0, 12);
}

function encodeBase64Url(text) {
  return Buffer.from(text, "utf8").toString("base64url");
}

function decodeBase64Url(text) {
  return Buffer.from(text, "base64url").toString("utf8");
}

/**
 * The payload is deliberately terse. Every byte here is copied into the
 * caller's context on each page, so nothing redundant travels: the row's date
 * is omitted because it can be re-read from the row id with one indexed
 * lookup, the expiry is derived from as_of plus the fixed TTL rather than
 * stored, and the instants are epoch numbers rather than ISO strings.
 *
 * @param {object} state
 * @param {string} state.fingerprint filters identity for this page sequence
 * @param {number} state.generation agent_query_generation value at page 1
 * @param {string} state.asOf ISO instant frozen at page 1
 * @param {object} state.last {score, date, id} of the last row actually returned
 * @param {number} [state.now] injectable clock for tests
 @returns {string} base64url cursor
 */
export function encodeCursor({ fingerprint, generation, asOf, last, now = Date.now() }) {
  if (!fingerprint) throw new CursorError("CURSOR_INVALID", "cursor requires a filter fingerprint");
  if (!Number.isSafeInteger(generation) || generation < 1) {
    throw new CursorError("CURSOR_INVALID", "cursor requires a positive generation");
  }
  if (!last || !Number.isSafeInteger(last.id) || last.id < 1) {
    throw new CursorError("CURSOR_INVALID", "cursor requires the last row id");
  }
  const asOfMs = Date.parse(asOf);
  if (!Number.isFinite(asOfMs)) {
    throw new CursorError("CURSOR_INVALID", "cursor requires a parseable as_of instant");
  }
  const payload = {
    v: CURSOR_VERSION,
    f: fingerprint,
    g: generation,
    a: asOfMs,
    // s is null for the plain (date, id) ordering. Keeping the key present
    // means a ranked cursor can never be replayed against the other ordering.
    s: last.score === null || last.score === undefined ? null : last.score,
    i: last.id,
  };
  const encoded = encodeBase64Url(JSON.stringify(payload));
  if (Buffer.byteLength(encoded, "utf8") > CURSOR_MAX_BYTES) {
    throw new CursorError("CURSOR_INVALID", "cursor exceeds the maximum size");
  }
  return encoded;
}

/**
 * Decode and validate an untrusted cursor.
 *
 * Every field is checked against an exact shape before it can reach SQL, so the
 * worst a hostile cursor can do is be rejected.
 *
 * @param {string} raw
 * @param {object} context
 * @param {string} context.fingerprint fingerprint of the current filter set
 * @param {number} context.generation current agent_query_generation value
 * @param {number} [context.now] injectable clock for tests
 * @returns {{generation: number, asOf: string, last: object, expiresAt: number}}
 */
export function decodeCursor(raw, { fingerprint, generation, now = Date.now() }) {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new CursorError("CURSOR_INVALID", "cursor must be a non-empty string");
  }
  if (Buffer.byteLength(raw, "utf8") > CURSOR_MAX_BYTES) {
    throw new CursorError("CURSOR_INVALID", "cursor exceeds the maximum size");
  }

  let payload;
  try {
    payload = JSON.parse(decodeBase64Url(raw));
  } catch {
    throw new CursorError("CURSOR_INVALID", "cursor is not decodable");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new CursorError("CURSOR_INVALID", "cursor payload must be an object");
  }

  const allowed = new Set(["v", "f", "g", "a", "s", "i"]);
  for (const key of Object.keys(payload)) {
    if (!allowed.has(key)) {
      throw new CursorError("CURSOR_INVALID", `cursor has an unexpected field: ${key}`);
    }
  }
  if (payload.v !== CURSOR_VERSION) {
    throw new CursorError("CURSOR_INVALID", `unsupported cursor version: ${String(payload.v)}`);
  }
  if (payload.f !== fingerprint) {
    throw new CursorError(
      "CURSOR_FILTER_MISMATCH",
      "cursor was issued for a different filter set; restart the query without --cursor",
    );
  }
  if (!Number.isSafeInteger(payload.a) || payload.a < 0) {
    throw new CursorError("CURSOR_INVALID", "cursor has an invalid as_of instant");
  }
  if (!Number.isSafeInteger(payload.i) || payload.i < 1) {
    throw new CursorError("CURSOR_INVALID", "cursor has an invalid last id");
  }
  if (payload.s !== null && !Number.isFinite(payload.s)) {
    throw new CursorError("CURSOR_INVALID", "cursor has an invalid score");
  }
  const expiresAt = (payload.a + CURSOR_TTL_SECONDS * 1000);
  if (expiresAt <= now) {
    throw new CursorError(
      "CURSOR_EXPIRED",
      "cursor expired; restart the query without --cursor",
      { expired_at: new Date(expiresAt).toISOString() },
    );
  }
  if (payload.g !== generation) {
    throw new CursorError(
      "CURSOR_STALE",
      "mailbox changed since this cursor was issued; restart the query without --cursor",
      { cursor_generation: payload.g, current_generation: generation },
    );
  }

  return {
    generation: payload.g,
    asOf: new Date(payload.a).toISOString(),
    // `date` is intentionally absent: the caller re-reads it from `id` inside
    // the same read transaction, which keeps it out of every cursor.
    last: { score: payload.s, id: payload.i },
    expiresAt,
  };
}

/**
 * A cursor for a list whose order is a row's own columns, not a ranking.
 *
 * `query actions` sorts by a tuple it can re-read from the row id (deadline,
 * priority, id), so the cursor only has to carry that id and the filter
 * fingerprint: page two re-reads the tuple inside the same statement, and a row
 * edited between pages cannot make the window skip or repeat.
 *
 * There is no generation check here. `agent_query_generation` tracks mail
 * changes, and an action item's position does not move when an unrelated mail
 * arrives; binding this cursor to it would reject a page for a change that
 * cannot have affected the order.
 */
export function encodeRowCursor({ fingerprint, id, now = Date.now() }) {
  if (!fingerprint) throw new CursorError("CURSOR_INVALID", "cursor requires a filter fingerprint");
  if (!Number.isSafeInteger(id) || id < 1) throw new CursorError("CURSOR_INVALID", "cursor requires a positive row id");
  const encoded = encodeBase64Url(JSON.stringify({ v: CURSOR_VERSION, f: fingerprint, a: now, i: id }));
  if (Buffer.byteLength(encoded, "utf8") > CURSOR_MAX_BYTES) {
    throw new CursorError("CURSOR_INVALID", "cursor exceeds the maximum size");
  }
  return encoded;
}

export function decodeRowCursor(raw, { fingerprint, now = Date.now() } = {}) {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new CursorError("CURSOR_INVALID", "cursor must be a non-empty string");
  }
  if (Buffer.byteLength(raw, "utf8") > CURSOR_MAX_BYTES) {
    throw new CursorError("CURSOR_INVALID", "cursor exceeds the maximum size");
  }
  let payload;
  try {
    payload = JSON.parse(decodeBase64Url(raw));
  } catch {
    throw new CursorError("CURSOR_INVALID", "cursor is not decodable");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new CursorError("CURSOR_INVALID", "cursor payload must be an object");
  }
  for (const key of Object.keys(payload)) {
    if (!["v", "f", "a", "i"].includes(key)) {
      throw new CursorError("CURSOR_INVALID", `cursor has an unexpected field: ${key}`);
    }
  }
  if (payload.v !== CURSOR_VERSION) {
    throw new CursorError("CURSOR_INVALID", `unsupported cursor version: ${String(payload.v)}`);
  }
  if (payload.f !== fingerprint) {
    throw new CursorError(
      "CURSOR_FILTER_MISMATCH",
      "cursor was issued for a different filter set; restart the query without --cursor",
    );
  }
  if (!Number.isSafeInteger(payload.a) || payload.a < 0) {
    throw new CursorError("CURSOR_INVALID", "cursor has an invalid as_of instant");
  }
  if (!Number.isSafeInteger(payload.i) || payload.i < 1) {
    throw new CursorError("CURSOR_INVALID", "cursor has an invalid last id");
  }
  const expiresAt = payload.a + CURSOR_TTL_SECONDS * 1000;
  if (expiresAt <= now) {
    throw new CursorError("CURSOR_EXPIRED", "cursor expired; restart the query without --cursor",
      { expired_at: new Date(expiresAt).toISOString() });
  }
  return { id: payload.i, asOf: new Date(payload.a).toISOString(), expiresAt };
}
