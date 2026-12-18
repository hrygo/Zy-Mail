/**
 * Read-only database access for Agent-facing operations.
 *
 * `getDb()` is the writable entry point: it mkdir's the data directory, opens
 * read-write, turns on WAL and — through `initSchema` — runs migrations. None
 * of that belongs to a command whose entire job is to *read* the mailbox, and
 * all of it is observable: a read-only CLI call would create a database file,
 * bump schema_migrations, or block behind the WebUI maintenance lock.
 *
 * This module is the read-only counterpart. It never creates anything:
 *   - missing file  → DB_NOT_INITIALIZED  (a human must run sync/migrate)
 *   - pending schema → DB_SCHEMA_NOT_READY (a human must run migrate)
 * Both are deliberately *not* auto-repaired. An Agent that repairs its own
 * schema on a read turns a cache miss into a write, which is exactly the class
 * of surprise this boundary exists to prevent.
 */
import { existsSync } from "node:fs";
import Database from "./driver.js";
import { paths } from "../paths.js";
import { migrationStateFrom } from "./migrations/runner.js";

export class ReadOnlyDbError extends Error {
  constructor(message, { code, details = null, retryable = false, migrationCode, schemaEpoch } = {}) {
    super(message);
    this.name = "ReadOnlyDbError";
    this.code = code;
    this.details = details;
    this.retryable = retryable;
    this.migrationCode = migrationCode;
    this.schemaEpoch = schemaEpoch;
  }
}

/**
 * A pending-migration list is unbounded and grows with every release, so it is
 * reported as a count plus a short prefix. The full list is one
 * `zy-mail migrate --status` away; echoing all of it into every Agent response
 * is pure context cost.
 */
function summarizePending(pendingIds) {
  const list = Array.isArray(pendingIds) ? pendingIds : [];
  return { pending_count: list.length, pending_sample: list.slice(0, 3) };
}

/** Check the migration ledger and schema on the connection that will serve the command. */
export function assertCurrentSchema(db) {
  let state;
  try {
    state = migrationStateFrom(db);
  } catch {
    state = { status: "unavailable", pending_ids: [] };
  }
  if (state.status === "current") return;

  const missingSchema = state.status === "not_initialized";
  const hint = missingSchema
    ? "run 'zy-mail doctor --json' to diagnose setup"
    : "run 'zy-mail migrate --dry-run' to inspect migration requirements";
  throw new ReadOnlyDbError(
    `mailbox schema is not ready for read (status=${state.status}); ${hint}`,
    {
      code: missingSchema ? "DB_NOT_INITIALIZED" : "DB_SCHEMA_NOT_READY",
      details: { migration_status: state.status, ...summarizePending(state.pending_ids) },
      migrationCode: state.code,
      schemaEpoch: state.epoch,
    },
  );
}

/**
 * Open the mailbox for reading without any write side effect.
 *
 * @param {string} [dbPath]
 * @param {{ allowPending?: boolean }} [options]
 * @returns {object} node:sqlite wrapper opened with `readOnly: true`
 * @throws {ReadOnlyDbError} DB_NOT_INITIALIZED / DB_SCHEMA_NOT_READY
 */
export function openReadOnlyDb(dbPath = paths.db, options = {}) {
  const target = dbPath || paths.db;
  if (!target || String(target).startsWith(":")) {
    return new Database(target);
  }
  if (!existsSync(target)) {
    throw new ReadOnlyDbError(
      "mailbox database is not initialized; run 'zy-mail doctor --json' to diagnose setup",
      // No filesystem path in the payload: this error text reaches Agent output
      // which must not echo local absolute paths.
      { code: "DB_NOT_INITIALIZED" },
    );
  }

  // One connection, not two. The migration state is read through the handle
  // opened below rather than through a second short-lived one: this function
  // runs once per CLI process, and opening SQLite twice showed up as a real
  // per-invocation cost in the end-to-end measurements.
  let db;
  try {
    db = new Database(target, { readonly: true });
  } catch (error) {
    throw new ReadOnlyDbError(`cannot open mailbox read-only: ${String(error?.message || error).slice(0, 200)}`, {
      code: "DB_OPEN_FAILED",
      // A locked/corrupt file may succeed on a later attempt, so this one is the
      // only read-only open failure an Agent is allowed to retry.
      retryable: true,
    });
  }

  try {
    if (!options.allowPending) assertCurrentSchema(db);
    // No journal_mode pragma here: it is a write. SQLite may still touch WAL/SHM
    // sidecar files as a side effect of reading a WAL database — that is file
    // plumbing, not a business-table mutation, and the boundary tests assert on
    // schema_migrations and business tables instead.
    db.pragma("temp_store = MEMORY");
    db.pragma("cache_size = -16000");
  } catch (error) {
    try {
      db.close();
    } catch {
      // The handle is being discarded either way.
    }
    throw error;
  }
  return db;
}

/**
 * Run `fn` inside a deferred read transaction so a paginated query sees one
 * consistent snapshot of the mailbox for its whole duration.
 *
 * node:sqlite is synchronous, so `fn` must be too. Read transactions never
 * need the BUSY retry loop that writes do — a read only fails to upgrade when a
 * writer is mid-transaction, and node:sqlite's busy timeout already covers it.
 */
export function withReadSnapshot(db, fn) {
  db.exec("BEGIN DEFERRED");
  try {
    const result = fn();
    if (result && typeof result.then === "function") {
      throw new TypeError("[db] read snapshot body must be synchronous — node:sqlite is sync");
    }
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* surface the original failure */ }
    throw error;
  }
}
