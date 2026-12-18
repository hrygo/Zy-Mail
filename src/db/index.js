/**
 * SQLite persistent layer for email automation.
 * Tables: emails, classifications, action_items, senders, runs, entities, email_entities, attachments
 */
import Database from "./driver.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { resolve, dirname, join } from "node:path";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { replacePath } from "../install/atomic.js";
import { hasUpgradeGate } from "../install/upgrade-gate.js";
import { paths } from "../paths.js";
import { PRIORITY_RULE_VERSION } from "../services/priority-rule-matcher.js";
import { acquireMaintenanceLock, isPersistentDatabase, releaseMaintenanceLock } from "../services/maintenance-lock.js";
import { compactSqlExpression } from "../services/search-normalize.js";
import { migrationDefinitions } from "./migrations/definitions.js";
import { readMigrationState, runMigrations, runMigrationsUnlocked } from "./migrations/runner.js";
import { assertCurrentSchema } from "./read-only.js";

const DB_PATH = paths.db;

/**
 * The activation marker.
 *
 * Swapping the live database is the one migration step the running application
 * has to cooperate with, and the cooperation has to work across processes: the
 * migration runs in a CLI, the writers include the WebUI and scheduled
 * pipelines. A lock file would be the wrong shape here, because a crashed
 * migration must leave the application *refusing* rather than unlocked -- so the
 * marker is a durable fact, not a lease.
 *
 * The rule is one line: a marker that is not `writes_enabled` means this
 * database is not open for business writes. `getDb` opens a blocked file
 * read-only and its driver rechecks the marker before every statement, so
 * connections already cached when maintenance begins also close for writes.
 * Reads still work while the resumed migration verifies the database.
 */
export const MIGRATION_MARKER_STATUSES = Object.freeze([
  "activating",
  "activated_readonly",
  "accepted",
  "writes_enabled",
  "rollback_pending",
  "failed",
]);

function markerPathOf(explicit) {
  return explicit || paths.migrationMarker;
}

function writeJsonAtomic(path, value) {
  const temporary = `${path}.partial-${process.pid}-${Date.now()}`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  replacePath(temporary, path);
  return path;
}

/**
 * Read the marker, defaulting to the canonical location.
 *
 * A file that exists but does not parse is *not* treated as absent: "nobody
 * wrote a marker" and "somebody wrote one and the write was torn" are different
 * worlds, and only one of them is safe to open for writes.
 */
export function readMigrationMarker({ markerPath = null } = {}) {
  const path = markerPathOf(markerPath);
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  try {
    const parsed = JSON.parse(raw);
    return { marker_path: path, ...parsed };
  } catch {
    return { marker_path: path, status: "failed", reason: "marker_malformed" };
  }
}

export function writeMigrationMarker(marker, { markerPath = null } = {}) {
  const path = markerPathOf(markerPath);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeJsonAtomic(path, { schema_version: 1, ...marker });
  return path;
}

export function clearMigrationMarker({ markerPath = null } = {}) {
  rmSync(markerPathOf(markerPath), { force: true });
}

/** Why business writes are closed right now, or null when they are open. */
export function migrationWriteBlockReason(marker = readMigrationMarker()) {
  if (!marker) return null;
  if (marker.status === "writes_enabled") return null;
  const status = typeof marker.status === "string" && marker.status !== ""
    ? marker.status.toUpperCase()
    : "UNKNOWN";
  return `MIGRATION_MARKER_${status}`;
}

/** Any persisted upgrade gate closes writes, including malformed or dead-owner gates. */
export function upgradeWriteBlockReason() {
  return hasUpgradeGate(paths.data) ? "UPGRADE_MAINTENANCE" : null;
}

/**
 * Canonical subquery to resolve the effective classification level (P0/P1/P2) and details for each email.
 * Manual decisions win. A persisted priority decision supersedes agent rows.
 * Historical rows without that decision retain the original indexed ordering.
 * Intent and confidence come from their original source independently of a
 * priority-only decision, so changing a level cannot move mail into/out of spam.
 * emailIdSelect is optional caller-owned SQL; all filter values are bound parameters.
 */
export function effectiveClassificationsSql(emailIdSelect) {
  const scope = emailIdSelect ? `candidate.email_id IN (${emailIdSelect}) AND` : "";
  return `(
  SELECT priority.email_id, priority.level, semantic.intent, semantic.confidence,
         priority.classified_by, priority.rule_version, priority.reason_code, priority.evidence_json, priority.reasoning
  FROM (
    SELECT id, email_id, level, classified_by, rule_version, reason_code, evidence_json, reasoning,
           ROW_NUMBER() OVER (
             PARTITION BY email_id
             ORDER BY CASE WHEN classified_by = 'user' THEN 0 ELSE 1 END, id DESC
           ) AS rn
    FROM classifications candidate
    WHERE ${scope} (candidate.classified_by IN ('user', 'rule') OR NOT EXISTS (
      SELECT 1 FROM classifications decision
      WHERE decision.email_id = candidate.email_id AND decision.classified_by = 'rule'
        AND decision.rule_version = '${PRIORITY_RULE_VERSION}'
    ))
  ) priority
  LEFT JOIN classifications semantic ON semantic.id = COALESCE((
    SELECT original.id FROM classifications original
    WHERE original.email_id = priority.email_id
      AND (original.classified_by IS NOT 'user' OR original.reason_code IS NOT 'user_override' OR original.intent IS NOT NULL)
    ORDER BY CASE WHEN original.classified_by = 'user' THEN 0 ELSE 1 END, original.id DESC
    LIMIT 1
  ), priority.id)
  WHERE priority.rn = 1
)`;
}

export const LEVEL_SUBQUERY = effectiveClassificationsSql();

let _db = null;
let _path = null;
let _openedReadonly = false;
let _ignoreMigrationMarker = false;

export const SEARCH_INDEX_VERSION = "4";
export const SEARCH_INDEX_STATUSES = Object.freeze([
  "missing",
  "building",
  "ready",
  "failed",
  "disabled",
  "degraded",
]);

const SEARCH_INDEX_COLUMNS = [
  "sender",
  "subject",
  "body",
  "attachment_names",
  "attachment_summaries",
];
const SEARCH_INDEX_COLUMN_SQL = SEARCH_INDEX_COLUMNS.join(", ");
const SEARCH_INDEX_META_KEYS = Object.freeze({
  version: "search_index_version",
  status: "search_index_status",
  startedAt: "search_index_started_at",
  completedAt: "search_index_completed_at",
  lastError: "search_index_last_error",
});

function searchDocumentSelect(whereSql = "") {
  return `
    SELECT
      e.id,
      ${compactSqlExpression("TRIM(COALESCE(e.from_name, '') || ' ' || COALESCE(e.from_addr, ''))")} AS sender,
      ${compactSqlExpression("COALESCE(e.subject, '')")} AS subject,
      ${compactSqlExpression("COALESCE(e.text_body, '')")} AS body,
      ${compactSqlExpression(`COALESCE((
        SELECT group_concat(value, CHAR(31))
        FROM (
          SELECT NULLIF(TRIM(a.filename), '') AS value
          FROM attachments a
          WHERE a.email_id = e.id AND NULLIF(TRIM(a.filename), '') IS NOT NULL
          ORDER BY a.id
        )
      ), '')`)} AS attachment_names,
      ${compactSqlExpression(`COALESCE((
        SELECT group_concat(value, CHAR(31))
        FROM (
          SELECT NULLIF(TRIM(a.content_summary), '') AS value
          FROM attachments a
          WHERE a.email_id = e.id AND NULLIF(TRIM(a.content_summary), '') IS NOT NULL
          ORDER BY a.id
        )
      ), '')`)} AS attachment_summaries
    FROM emails e
    ${whereSql}
  `;
}

export function getDb(path, options = {}) {
  const p = path || DB_PATH;
  const persistent = !String(p).startsWith(":");
  const ignoreMigrationMarker = options.ignoreMigrationMarker === true;
  const requireCurrentSchema = options.requireCurrentSchema === true;
  const readBlockReason = () => persistent
    ? upgradeWriteBlockReason() ?? (ignoreMigrationMarker ? null : migrationWriteBlockReason())
    : null;
  const blockReason = readBlockReason();
  if (_db) {
    if (_path === p && _ignoreMigrationMarker === ignoreMigrationMarker &&
        !(_openedReadonly && !blockReason)) {
      if (requireCurrentSchema) assertCurrentSchema(_db);
      return _db;
    }
    closeDb();
  }
  mkdirSync(dirname(p), { recursive: true });
  // A marker that is not `writes_enabled` closes this database for business
  // writes; SQLite enforces it by opening read-only, so a call site that forgot
  // to check something cannot write anyway. In-memory databases have no marker
  // story and are never restricted. The driver also observes markers appearing
  // after this connection or any of its statements was cached.
  const db = new Database(p, {
    readonly: Boolean(blockReason),
    ...(persistent ? { writeBlockReason: readBlockReason } : {}),
  });
  try {
    if (requireCurrentSchema) assertCurrentSchema(db);
    if (!blockReason) {
      const mode = db.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode;
      if (String(mode || "").toLowerCase() === "wal") {
        db.pragma("synchronous = NORMAL");
      }
    }
    db.pragma("foreign_keys = ON");
    db.pragma("temp_store = MEMORY");
    db.pragma("cache_size = -16000");
  } catch (error) {
    try { db.close(); } catch {}
    throw error;
  }
  _db = db;
  _path = p;
  _openedReadonly = Boolean(blockReason);
  _ignoreMigrationMarker = ignoreMigrationMarker;
  if (!persistent) _db.writesBlockedBy = null;
  return _db;
}

export function initSchema(db, options = {}) {
  return runMigrations(db, options);
}

/**
 * Build the V1 shape on purpose.
 *
 * A real installation is born as epoch 2, and a real V1 database is refused
 * rather than repaired, so no runtime path calls this. It exists for the
 * offline migration's fixtures and for probes that have to reproduce an
 * installation which predates the cutover -- the source side of the migration
 * is the one place a genuine V1 database still has to be constructible.
 *
 * It is deliberately not another `initSchema` mode: a caller that reaches for
 * this has to say "legacy" in the function name it calls.
 */
export function initLegacySchema(db, options = {}) {
  return runMigrationsUnlocked(db, { ...options, definitions: migrationDefinitions() });
}

/**
 * Read-only readiness check that never takes the maintenance lock, so
 * read-only CLI commands do not race a live WebUI owner.
 */
export function ensureReadable(db, options = {}) {
  const path = db?.path || options.dbPath || DB_PATH;
  if (!path || String(path).startsWith(":") || options.allowInMemory) return true;
  const state = readMigrationState({ dbPath: path });
  if (state.status === "current") return true;
  if (options.allowPending) return state;
  throw new Error(`[db] schema not ready for read (status=${state.status}); run 'zy-mail migrate --repair' first`);
}

export function isFtsAvailable(db) {
  try {
    db.prepare("SELECT rowid FROM emails_fts LIMIT 1").get();
    return true;
  } catch {
    return false;
  }
}

/** Probe the actual SQLite build without creating a persistent application table. */
export function probeSearchIndexSupport(db) {
  let compileOptions = [];
  try {
    compileOptions = db.prepare("PRAGMA compile_options").all()
      .flatMap((row) => Object.values(row).map(String));
  } catch {
    // Some SQLite builds do not expose compile_options; the in-memory probe is authoritative.
  }
  if (compileOptions.length > 0 && !compileOptions.some((option) => /^ENABLE_FTS5(?:=1)?$/i.test(option))) {
    return { supported: false, reason: "fts5-disabled" };
  }

  try {
    db.exec("CREATE VIRTUAL TABLE temp.zymail_fts_probe USING fts5(value, tokenize='trigram')");
    db.exec("DROP TABLE temp.zymail_fts_probe");
    return { supported: true, reason: null };
  } catch (error) {
    try { db.exec("DROP TABLE IF EXISTS temp.zymail_fts_probe"); } catch {}
    return { supported: false, reason: "fts5-trigram-unavailable", error: String(error?.message || error).slice(0, 240) };
  }
}

function searchIndexTableSql(db) {
  return db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'emails_fts'"
  ).get()?.sql || "";
}

export function isSearchIndexSchemaCurrent(db) {
  const sql = searchIndexTableSql(db);
  if (!/using\s+fts5/i.test(sql) || !/tokenize\s*=\s*['"]trigram['"]/i.test(sql)) return false;
  if (/content\s*=/i.test(sql)) return false;
  try {
    const columns = db.prepare("PRAGMA table_info(emails_fts)").all().map((row) => row.name);
    return columns.length === SEARCH_INDEX_COLUMNS.length
      && columns.every((column, index) => column === SEARCH_INDEX_COLUMNS[index]);
  } catch {
    return false;
  }
}

/**
 * Create the managed email-level FTS documents and synchronization triggers.
 * This is deliberately separate from initSchema: creation can be expensive or
 * unavailable on a particular SQLite build, and the caller owns lifecycle state.
 */
export function createSearchIndexSchema(db) {
  try {
    const insertNewEmailSearchDocument = searchDocumentSelect("WHERE e.id = new.id");
    const insertOldAttachmentEmailSearchDocument = searchDocumentSelect("WHERE e.id = old.email_id");
    const insertNewAttachmentEmailSearchDocument = searchDocumentSelect("WHERE e.id = new.email_id");

    db.transaction(() => {
      db.exec(`
        DROP TRIGGER IF EXISTS emails_ai;
        DROP TRIGGER IF EXISTS emails_ad;
        DROP TRIGGER IF EXISTS emails_au;
        DROP TRIGGER IF EXISTS emails_fts_ai;
        DROP TRIGGER IF EXISTS emails_fts_ad;
        DROP TRIGGER IF EXISTS emails_fts_au;
        DROP TRIGGER IF EXISTS attachments_fts_ai;
        DROP TRIGGER IF EXISTS attachments_fts_ad;
        DROP TRIGGER IF EXISTS attachments_fts_au;
        DROP TABLE IF EXISTS emails_fts;

        CREATE VIRTUAL TABLE emails_fts USING fts5(
          ${SEARCH_INDEX_COLUMN_SQL},
          tokenize='trigram'
        );

        CREATE TRIGGER emails_fts_ai AFTER INSERT ON emails BEGIN
          INSERT INTO emails_fts(rowid, ${SEARCH_INDEX_COLUMN_SQL})
          ${insertNewEmailSearchDocument};
        END;

        CREATE TRIGGER emails_fts_ad AFTER DELETE ON emails BEGIN
          DELETE FROM emails_fts WHERE rowid = old.id;
        END;

        CREATE TRIGGER emails_fts_au
        AFTER UPDATE OF from_name, from_addr, subject, text_body ON emails
        BEGIN
          DELETE FROM emails_fts WHERE rowid = old.id;
          INSERT INTO emails_fts(rowid, ${SEARCH_INDEX_COLUMN_SQL})
          ${insertNewEmailSearchDocument};
        END;

        CREATE TRIGGER attachments_fts_ai AFTER INSERT ON attachments BEGIN
          DELETE FROM emails_fts WHERE rowid = new.email_id;
          INSERT INTO emails_fts(rowid, ${SEARCH_INDEX_COLUMN_SQL})
          ${insertNewAttachmentEmailSearchDocument};
        END;

        CREATE TRIGGER attachments_fts_ad AFTER DELETE ON attachments BEGIN
          DELETE FROM emails_fts WHERE rowid = old.email_id;
          INSERT INTO emails_fts(rowid, ${SEARCH_INDEX_COLUMN_SQL})
          ${insertOldAttachmentEmailSearchDocument};
        END;

        CREATE TRIGGER attachments_fts_au
        AFTER UPDATE OF email_id, filename, content_summary ON attachments
        BEGIN
          DELETE FROM emails_fts WHERE rowid = old.email_id;
          INSERT INTO emails_fts(rowid, ${SEARCH_INDEX_COLUMN_SQL})
          ${insertOldAttachmentEmailSearchDocument};
          DELETE FROM emails_fts WHERE rowid = new.email_id;
          INSERT INTO emails_fts(rowid, ${SEARCH_INDEX_COLUMN_SQL})
          ${insertNewAttachmentEmailSearchDocument};
        END;
      `);
    })();
    return true;
  } catch {
    return false;
  }
}

/** Remove only the derived search index; the emails source table is untouched. */
export function dropSearchIndexSchema(db) {
  db.transaction(() => {
    db.exec(`
      DROP TRIGGER IF EXISTS emails_ai;
      DROP TRIGGER IF EXISTS emails_ad;
      DROP TRIGGER IF EXISTS emails_au;
      DROP TRIGGER IF EXISTS emails_fts_ai;
      DROP TRIGGER IF EXISTS emails_fts_ad;
      DROP TRIGGER IF EXISTS emails_fts_au;
      DROP TRIGGER IF EXISTS attachments_fts_ai;
      DROP TRIGGER IF EXISTS attachments_fts_ad;
      DROP TRIGGER IF EXISTS attachments_fts_au;
      DROP TABLE IF EXISTS emails_fts;
    `);
  })();
  return true;
}

export function rebuildEmailsFts(db) {
  try {
    if (!isSearchIndexSchemaCurrent(db)) return false;
    db.exec("DELETE FROM emails_fts");
    db.exec(`
      INSERT INTO emails_fts(rowid, ${SEARCH_INDEX_COLUMN_SQL})
      ${searchDocumentSelect()}
    `);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate the derived index without changing the source of truth. The rowid
 * checks catch the silent partial-index failure that a simple table query misses.
 */
export function checkSearchIndexIntegrity(db) {
  const result = { ok: false, sourceCount: null, indexCount: null, reason: null };
  if (!isFtsAvailable(db)) {
    result.reason = "fts-unavailable";
    return result;
  }
  if (!isSearchIndexSchemaCurrent(db)) {
    result.reason = "legacy-schema";
    return result;
  }

  try {
    result.sourceCount = Number(db.prepare("SELECT COUNT(*) AS count FROM emails").get().count);
    result.indexCount = Number(db.prepare("SELECT COUNT(*) AS count FROM emails_fts").get().count);
    if (result.sourceCount !== result.indexCount) {
      result.reason = "row-count-mismatch";
      return result;
    }

    const missing = db.prepare(`
      SELECT e.id
      FROM emails e
      LEFT JOIN emails_fts f ON f.rowid = e.id
      WHERE f.rowid IS NULL
      LIMIT 1
    `).get();
    if (missing) {
      result.reason = "source-row-missing";
      return result;
    }

    const orphan = db.prepare(`
      SELECT f.rowid
      FROM emails_fts f
      LEFT JOIN emails e ON e.id = f.rowid
      WHERE e.id IS NULL
      LIMIT 1
    `).get();
    if (orphan) {
      result.reason = "orphan-index-row";
      return result;
    }

    db.prepare("INSERT INTO emails_fts(emails_fts, rank) VALUES ('integrity-check', 1)").run();
    result.ok = true;
    return result;
  } catch (error) {
    result.reason = "integrity-check-failed";
    result.error = String(error?.message || error).slice(0, 240);
    return result;
  }
}

function searchMeta(db) {
  const rows = db.prepare(`
    SELECT key, value
    FROM webui_meta
    WHERE key IN (?, ?, ?, ?, ?)
  `).all(
    SEARCH_INDEX_META_KEYS.version,
    SEARCH_INDEX_META_KEYS.status,
    SEARCH_INDEX_META_KEYS.startedAt,
    SEARCH_INDEX_META_KEYS.completedAt,
    SEARCH_INDEX_META_KEYS.lastError,
  );
  return Object.fromEntries(rows.map((row) => [row.key, row.value]));
}

function writeSearchMeta(db, key, value) {
  db.prepare(`
    INSERT INTO webui_meta (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(key, value ?? "", new Date().toISOString());
}

/** Persist a lifecycle state for the derived search index. */
export function setSearchIndexStatus(db, status, { startedAt, completedAt, lastError = null } = {}) {
  if (!SEARCH_INDEX_STATUSES.includes(status)) throw new Error(`Invalid search index status: ${status}`);
  const existing = searchMeta(db);
  const now = new Date().toISOString();
  db.transaction(() => {
    writeSearchMeta(db, SEARCH_INDEX_META_KEYS.version, SEARCH_INDEX_VERSION);
    writeSearchMeta(db, SEARCH_INDEX_META_KEYS.status, status);
    writeSearchMeta(db, SEARCH_INDEX_META_KEYS.startedAt, startedAt ?? existing[SEARCH_INDEX_META_KEYS.startedAt] ?? "");
    writeSearchMeta(
      db,
      SEARCH_INDEX_META_KEYS.completedAt,
      completedAt ?? (status === "ready" ? now : existing[SEARCH_INDEX_META_KEYS.completedAt] ?? ""),
    );
    writeSearchMeta(
      db,
      SEARCH_INDEX_META_KEYS.lastError,
      lastError ?? (["ready", "disabled"].includes(status) ? "" : existing[SEARCH_INDEX_META_KEYS.lastError] ?? ""),
    );
  })();
  return getSearchIndexStatus(db);
}

export function getSearchIndexStatus(db, { verify = false, probe = false } = {}) {
  const meta = searchMeta(db);
  const storedStatus = meta[SEARCH_INDEX_META_KEYS.status] || "missing";
  const ftsAvailable = isFtsAvailable(db);
  const schemaReady = ftsAvailable && isSearchIndexSchemaCurrent(db);
  let status = storedStatus;
  let integrity = null;
  const support = probe ? probeSearchIndexSupport(db) : null;
  if (support?.supported === false && storedStatus !== "disabled") status = "degraded";
  if (!ftsAvailable && !["disabled", "failed", "degraded"].includes(status)) status = "missing";
  if (ftsAvailable && !schemaReady && storedStatus === "ready") status = "failed";
  if (verify && schemaReady) {
    integrity = checkSearchIndexIntegrity(db);
    if (!integrity.ok && status === "ready") status = "failed";
  }
  const ready = status === "ready"
    && meta[SEARCH_INDEX_META_KEYS.version] === SEARCH_INDEX_VERSION
    && schemaReady
    && (!verify || integrity?.ok === true);
  return {
    version: meta[SEARCH_INDEX_META_KEYS.version] || null,
    status,
    storedStatus,
    ready,
    ftsAvailable,
    schemaReady,
    startedAt: meta[SEARCH_INDEX_META_KEYS.startedAt] || null,
    completedAt: meta[SEARCH_INDEX_META_KEYS.completedAt] || null,
    lastError: meta[SEARCH_INDEX_META_KEYS.lastError] || null,
    integrity,
    support,
  };
}

export function isSearchIndexReady(db) {
  return getSearchIndexStatus(db).ready;
}

const dataVersionTrackerStore = new AsyncLocalStorage();

/**
 * Bind a per-request data_version bump tracker into AsyncLocalStorage so the HTTP
 * layer knows the exact (firstBefore, lastAfter, bumps) written by this request
 * without a TOCTOU gap against concurrent CLI/sync processes or async routes.
 */
export function enterDataVersionTracking(tracker, next) {
  return dataVersionTrackerStore.run(tracker, next);
}

export function getWebuiDataVersion(db) {
  return Number.parseInt(db.prepare("SELECT value FROM webui_meta WHERE key = 'data_version'").get()?.value || "0", 10) || 0;
}
export function bumpWebuiDataVersion(db) {
  // Atomic single-statement increment: safe under concurrent WAL writers and
  // works on fresh epoch-2 schemas where the row is not pre-seeded.
  const row = db.prepare(`
    INSERT INTO webui_meta (key, value, updated_at)
    VALUES ('data_version', '1', ?)
    ON CONFLICT(key) DO UPDATE SET
      value = CAST(COALESCE(NULLIF(webui_meta.value, ''), '0') AS INTEGER) + 1,
      updated_at = excluded.updated_at
    RETURNING value
  `).get(new Date().toISOString());
  const next = Number.parseInt(row?.value || "0", 10) || 0;
  trackWebuiDataVersionBump(next);
  return next;
}

// Also used when the request's transaction committed on the history process.
export function trackWebuiDataVersionBump(next) {
  const tracker = dataVersionTrackerStore.getStore();
  if (tracker && next > 0) {
    if (tracker.firstBefore === null) tracker.firstBefore = next - 1;
    tracker.lastAfter = next;
    tracker.bumps += 1;
  }
}
export function getWebuiSyncState(db) {
  const states = {};
  for (const row of db.prepare("SELECT * FROM webui_sync_state ORDER BY kind").all()) states[row.kind] = row;
  return states;
}

/**
 * Record verified remote Coremail session health in `webui_sync_state` (`kind = 'session'`).
 * Safe no-op when the database is read-only or `webui_sync_state` is absent.
 */
export function recordVerifiedSessionState(db, { attemptedAt = new Date().toISOString(), nextRunAt = null } = {}) {
  if (!db || db.writesBlockedBy) return false;
  try {
    const result = db.prepare(`
      INSERT INTO webui_sync_state (
        kind, last_attempt_at, last_success_at, next_run_at,
        consecutive_failures, last_error, last_inserted_count, updated_at
      ) VALUES ('session', ?, ?, ?, 0, NULL, 0, ?)
      ON CONFLICT(kind) DO UPDATE SET
        last_attempt_at = excluded.last_attempt_at,
        last_success_at = excluded.last_success_at,
        next_run_at = COALESCE(excluded.next_run_at, webui_sync_state.next_run_at),
        consecutive_failures = 0,
        last_error = NULL,
        updated_at = excluded.updated_at
      WHERE julianday(excluded.last_attempt_at) >= COALESCE(julianday(webui_sync_state.last_attempt_at), 0)
    `).run(attemptedAt, attemptedAt, nextRunAt, attemptedAt);
    return result.changes > 0;
  } catch {
    return false;
  }
}

/** Clean up zombie runs - call from pipeline startup, NOT from initSchema. */
export function cleanupZombieRuns(db) {
  const result = db.prepare(`
    UPDATE runs SET status = 'abandoned', finished_at = datetime('now')
    WHERE status = 'running' AND started_at < datetime('now', '-1 hour')
  `).run();
  return result.changes;
}

// Canonical column order for emails upsert. Keep in sync with prepareUpsertEmail.
const EMAIL_COLUMNS = [
  "message_id", "api_mid", "subject", "from_addr", "from_name",
  "to_addr", "cc_addr", "date", "text_body", "batch_id",
  "in_reply_to", "references_hdr", "thread_id", "thread_source",
  "thread_root_api_mid", "thread_updated_at", "source",
  "html_body", "to_list", "cc_list", "is_read", "has_attachment",
  "fetched_via", "direction",
];
// local_read_override is intentionally absent: capture/upsert records may
// carry server flags, but only the local WebUI read-state service owns it.

/**
 * Build a 24-field email record (object form) from a readMessage-style `msg`.
 * Single source of truth for the record shape consumed by prepareUpsertEmail —
 * every pipeline builds through here so a field can't be silently dropped (ISS-010).
 *
 * message_id/source/direction/batchId are site-specific and required. isRead /
 * date / hasAttachment default from msg but accept overrides to preserve each
 * pipeline's existing behavior (fetch/patrol normalize date; backfill/sent pass
 * msg.date through; sent hardcodes isRead=1).
 *
 * @param {object} msg - readMessage response (fromAddr/fromName/to[]/cc[]/textBody/...)
 * @param {object} opts
 * @param {string} opts.message_id - required (caller handles syntheticId/hmid fallback)
 * @param {string} opts.source - 'fetch' | 'patrol' | 'backfill' | 'sent'
 * @param {string} opts.direction - 'inbound' | 'outbound'
 * @param {string} opts.batchId
 * @param {number} [opts.isRead] - default msg.flags?.read ? 1 : 0
 * @param {string} [opts.date] - default msg.date
 * @param {number} [opts.hasAttachment] - default msg.attachments?.length > 0 ? 1 : 0
 * @returns {object} record keyed by EMAIL_COLUMNS
 */
export function buildEmailRecord(msg, opts) {
  const { message_id, source, direction, batchId } = opts;
  const threadSource = opts.threadSource ?? msg.threadSource ?? null;
  const threadRootApiMid = opts.threadRootApiMid ?? msg.threadRootApiMid ?? null;
  return {
    message_id,
    api_mid: msg.mid,
    subject: msg.subject,
    from_addr: msg.fromAddr,
    from_name: msg.fromName,
    to_addr: (msg.to || []).join(", "),
    cc_addr: (msg.cc || []).join(", "),
    date: opts.date !== undefined ? opts.date : msg.date,
    text_body: msg.textBody,
    batch_id: batchId,
    in_reply_to: msg.inReplyTo,
    references_hdr: msg.references,
    thread_id: opts.threadId ?? msg.threadId,
    thread_source: threadSource,
    thread_root_api_mid: threadRootApiMid,
    thread_updated_at: opts.threadUpdatedAt ?? null,
    source,
    html_body: msg.htmlBody,
    to_list: JSON.stringify(msg.to || []),
    cc_list: JSON.stringify(msg.cc || []),
    is_read: opts.isRead !== undefined ? opts.isRead : (msg.flags?.read ? 1 : 0),
    has_attachment: opts.hasAttachment !== undefined ? opts.hasAttachment : ((msg.attachments || []).length > 0 ? 1 : 0),
    fetched_via: "api",
    direction,
  };
}

/**
 * Prepared upsert factory for emails — shared by fetch/patrol/backfill/sent.
 *
 * ON CONFLICT(message_id) policy:
 *   - is_read: local user intent wins once local_read_override=1. Otherwise
 *     it is MONOTONIC (ratchet): once a row is read, a stale-false recapture
 *     cannot regress it. This closes both the WebUI local-state race and the
 *     ISS-010 server-snapshot drift window. A new row still ingests its
 *     server-provided unread flag, and the explicit sync-read-state command
 *     writes through its dedicated UPDATE path.
 *   - has_attachment: MONOTONIC (ratchet). Once a row is flagged
 *     has-attachment, a re-capture with a stale-false snapshot can never
 *     regress it.
 *   - text_body/html_body/to_list/cc_list/api_mid/fetched_via: backfill only when local is empty.
 *   - batch_id: overwrite with latest.
 *   - source: preserve first-seen value.
 *   - direction: preserve first-seen, UNLESS opts.forceDirection is set
 *     ('inbound'|'outbound') — then overwrite on every conflict. fetch-sent
 *     uses forceDirection:'outbound' so a sent copy that shares a message_id
 *     with a prior inbound capture is corrected to outbound (restores the
 *     pre-ISS-010 site semantic).
 *
 * Returns a function(record) that maps the record object to column order and runs the statement.
 * Object form is intentional — positional params are exactly the kind of
 * drift that caused ISS-010.
 *
 * @param {Database} db - node:sqlite wrapper from src/db/driver.js
 * @param {object} [opts]
 * @param {('inbound'|'outbound')} [opts.forceDirection] - overwrite direction on conflict
 * @returns {(record: object) => void}
 */
export function prepareUpsertEmail(db, opts = {}) {
  const forceDirection = opts.forceDirection;
  const directionClause = forceDirection === "outbound" || forceDirection === "inbound"
    ? `direction = '${forceDirection}'`
    : `direction = COALESCE(direction, excluded.direction)`;
  const cols = EMAIL_COLUMNS.join(", ");
  const placeholders = EMAIL_COLUMNS.map(() => "?").join(", ");
  const stmt = db.prepare(`
    INSERT INTO emails (${cols}) VALUES (${placeholders})
    ON CONFLICT(message_id) DO UPDATE SET
      batch_id = excluded.batch_id,
      text_body = COALESCE(NULLIF(excluded.text_body, ''), emails.text_body),
      html_body = COALESCE(NULLIF(excluded.html_body, ''), emails.html_body),
      to_list = COALESCE(NULLIF(excluded.to_list, ''), emails.to_list),
      cc_list = COALESCE(NULLIF(excluded.cc_list, ''), emails.cc_list),
      api_mid = COALESCE(NULLIF(excluded.api_mid, ''), emails.api_mid),
      is_read = CASE
        WHEN COALESCE(emails.local_read_override, 0) = 1 THEN emails.is_read
        WHEN emails.is_read = 1 OR excluded.is_read = 1 THEN 1
        ELSE 0
      END,
      has_attachment = CASE WHEN emails.has_attachment = 1 OR excluded.has_attachment = 1 THEN 1 ELSE 0 END,
      fetched_via = COALESCE(NULLIF(excluded.fetched_via, ''), emails.fetched_via),
      in_reply_to = COALESCE(NULLIF(excluded.in_reply_to, ''), emails.in_reply_to),
      references_hdr = COALESCE(NULLIF(excluded.references_hdr, ''), emails.references_hdr),
      thread_id = CASE
        WHEN excluded.thread_source = 'server' AND NULLIF(excluded.thread_id, '') IS NOT NULL THEN excluded.thread_id
        WHEN emails.thread_source = 'server' THEN emails.thread_id
        WHEN NULLIF(emails.thread_id, '') IS NULL THEN excluded.thread_id
        WHEN excluded.thread_source = 'header' AND COALESCE(emails.thread_source, '') = 'provisional' AND NULLIF(excluded.thread_id, '') IS NOT NULL THEN excluded.thread_id
        ELSE emails.thread_id
      END,
      thread_source = CASE
        WHEN excluded.thread_source = 'server' THEN 'server'
        WHEN emails.thread_source = 'server' THEN 'server'
        WHEN NULLIF(excluded.thread_source, '') IS NULL THEN emails.thread_source
        WHEN NULLIF(emails.thread_source, '') IS NULL THEN excluded.thread_source
        WHEN excluded.thread_source = 'header' AND emails.thread_source = 'provisional' THEN 'header'
        ELSE emails.thread_source
      END,
      thread_root_api_mid = CASE
        WHEN excluded.thread_source = 'server' AND NULLIF(excluded.thread_root_api_mid, '') IS NOT NULL THEN excluded.thread_root_api_mid
        WHEN emails.thread_source = 'server' THEN emails.thread_root_api_mid
        WHEN NULLIF(emails.thread_root_api_mid, '') IS NULL THEN excluded.thread_root_api_mid
        ELSE emails.thread_root_api_mid
      END,
      thread_updated_at = CASE
        WHEN NULLIF(excluded.thread_updated_at, '') IS NOT NULL THEN excluded.thread_updated_at
        ELSE emails.thread_updated_at
      END,
      ${directionClause}
  `);
  return (record) => stmt.run(...EMAIL_COLUMNS.map(c => {
    const v = record[c];
    return v === undefined ? null : v;
  }));
}

/**
 * Mirror a server-side mark-read into DB for a batch of messages.
 *
 * fetch marks messages read AFTER the initial INSERT (it captures flags.read
 * pre-mark), so it can't go through prepareUpsertEmail's ON CONFLICT — this is
 * the dedicated second path, kept in the db module so all is_read writes are
 * grep-able here. Batched IN(...) in chunks of 500, idempotent, and never
 * overwrites an explicit local WebUI decision.
 *
 * @param {Database} db - node:sqlite wrapper from src/db/driver.js
 * @param {string[]} messageIds - message_id values to mark read
 * @returns {number} rows updated
 */
export function markEmailsRead(db, messageIds) {
  if (!messageIds || messageIds.length === 0) return 0;
  const locked = isPersistentDatabase(db);
  if (locked) acquireMaintenanceLock({ label: "mark emails read" });
  let updated = 0;
  try {
    const CHUNK = 500;
    db.transaction(() => {
      for (let i = 0; i < messageIds.length; i += CHUNK) {
        const chunk = messageIds.slice(i, i + CHUNK);
        const ph = chunk.map(() => "?").join(",");
        updated += db.prepare("UPDATE emails SET is_read = 1 WHERE message_id IN (" + ph + ") AND is_read = 0 AND COALESCE(local_read_override, 0) = 0")
          .run(...chunk).changes;
      }
      if (updated > 0) {
        try { bumpWebuiDataVersion(db); } catch {}
      }
    })();
    return updated;
  } finally {
    if (locked) releaseMaintenanceLock();
  }
}

/**
 * Same as markEmailsRead but wrapped in transactionWithRetry for callers that
 * run concurrently with patrol/fetch (SQLITE_BUSY). The update is idempotent
 * (WHERE is_read=0 and no local override), so retrying the whole batch on a
 * busy-rollback is safe.
 *
 * `updated` is reset to 0 inside the transaction and re-accumulated each
 * attempt on purpose: a SQLITE_BUSY may fire after some chunks already
 * committed in the prior attempt. Because each chunk's UPDATE is guarded by
 * `WHERE is_read=0 AND no local override`, already-applied chunks contribute 0 changes on the
 * retry, so recomputing from scratch yields the correct delta without
 * double-counting the in-flight chunks.
 */
export function markEmailsReadWithRetry(db, messageIds) {
  if (!messageIds || messageIds.length === 0) return 0;
  const locked = isPersistentDatabase(db);
  if (locked) acquireMaintenanceLock({ label: "mark emails read with retry" });
  let updated = 0;
  try {
    const CHUNK = 500;
    transactionWithRetry(db, () => {
      updated = 0;
      for (let i = 0; i < messageIds.length; i += CHUNK) {
        const chunk = messageIds.slice(i, i + CHUNK);
        const ph = chunk.map(() => "?").join(",");
        updated += db.prepare("UPDATE emails SET is_read = 1 WHERE message_id IN (" + ph + ") AND is_read = 0 AND COALESCE(local_read_override, 0) = 0")
          .run(...chunk).changes;
      }
      if (updated > 0) {
        try { bumpWebuiDataVersion(db); } catch {}
      }
    });
    return updated;
  } finally {
    if (locked) releaseMaintenanceLock();
  }
}

/** Prepared statement factory for sender upsert — shared by patrol/fetch/backfill. */
export function prepareUpsertSender(db) {
  return db.prepare(`
    INSERT INTO senders (email_addr, name, last_seen, total_sent) VALUES (?, ?, ?, 1)
    ON CONFLICT (email_addr) DO UPDATE SET
      total_sent = total_sent + 1,
      last_seen = excluded.last_seen,
      name = COALESCE(NULLIF(excluded.name, ''), name)
  `);
}

/** Increment sender priority counters (p0/p1/p2) by email level. */
export function prepareIncrementSenderPriority(db) {
  return db.prepare(`
    UPDATE senders SET
      p0_count = p0_count + ?,
      p1_count = p1_count + ?,
      p2_count = p2_count + ?
    WHERE email_addr = ?
  `);
}

/**
 * Run a transaction with retry on SQLITE_BUSY.
 * Use this for write-heavy operations that may conflict with concurrent pipeline runs.
 * @param {Database} db - node:sqlite wrapper from src/db/driver.js
 * @param {() => T} fn - Synchronous transaction body (must not be async)
 * @param {number} [maxRetries=3] - Max retry attempts
 * @returns {T} Result of fn()
 */
export function transactionWithRetry(db, fn, maxRetries = 3) {
  let lastErr;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return db.transaction(fn)();
    } catch (e) {
      if (e.code === "SQLITE_BUSY" && attempt < maxRetries) {
        const delay = 200 * Math.pow(2, attempt); // 200ms, 400ms, 800ms
        console.log(`[db] SQLITE_BUSY, retry ${attempt + 1}/${maxRetries} in ${delay}ms...`);
        // Synchronous sleep without busy-waiting (better-sqlite3 is synchronous)
        const sab = new SharedArrayBuffer(4);
        Atomics.wait(new Int32Array(sab), 0, 0, delay);
        lastErr = e;
      } else {
        throw e;
      }
    }
  }
  throw lastErr;
}

export function closeDb() {
  if (_db) {
    _db.close();
    _db = null;
    _path = null;
  }
}
