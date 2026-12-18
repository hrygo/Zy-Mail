/**
 * better-sqlite3-compatible wrapper over Node's built-in node:sqlite.
 *
 * Why this exists: better-sqlite3 ships prebuilt binaries only for Node LTS
 * lines (20/22); odd-numbered releases (25/26) lag forever and fall back to a
 * source build that fails on machines without a toolchain. node:sqlite ships
 * inside Node itself, so every supported Node version (≥22.16.0) gets a matching binary
 * for free — zero native compilation across versions.
 *
 * This adapter bridges the two better-sqlite3 APIs node:sqlite lacks natively:
 *   - pragma(str)         → exec("PRAGMA " + str)
 *   - transaction(fn)     → SAVEPOINT-based wrapper (see below)
 *
 * exec / prepare / close and the StatementSync methods (run / get / all) are
 * API-identical between the two libraries and are forwarded as-is.
 *
 * `export default createDatabase` so call sites keep the
 * `import Database from "./driver.js"; new Database(path)` shape unchanged.
 */
import { DatabaseSync } from "node:sqlite";

let _spCounter = 0;

function stripLeadingSqlComments(sql) {
  let text = String(sql || "");
  while (true) {
    text = text.replace(/^\s+/, "");
    if (text.startsWith("--")) {
      const nl = text.indexOf("\n");
      text = nl === -1 ? "" : text.slice(nl + 1);
      continue;
    }
    if (text.startsWith("/*")) {
      const end = text.indexOf("*/");
      text = end === -1 ? "" : text.slice(end + 2);
      continue;
    }
    return text;
  }
}

/**
 * SELECT and ordinary EXPLAIN queries do not write to SQLite. EXPLAIN PRAGMA
 * can still change connection settings during preparation.
 * Multi-statement SQL (containing `;`) is conservatively treated as non-readonly.
 */
function isReadOnlySql(sql) {
  if (typeof sql !== "string" || sql.includes(";")) return false;
  const head = stripLeadingSqlComments(sql);
  return /^SELECT\b/i.test(head) || (/^EXPLAIN\b/i.test(head) && !PRAGMA_RE.test(head));
}

const PRAGMA_RE = /\bpragma\b/i;
const QUERY_ONLY_PRAGMA_RE = /\bpragma\b[\s\S]*\bquery_only\b/i;
const SQLITE_READONLY = 8;

export function createDatabase(path, opts = {}) {
  const raw = new DatabaseSync(path, {
    // better-sqlite3 uses `readonly` (lowercase); node:sqlite uses `readOnly`.
    readOnly: !!opts.readonly,
    enableForeignKeyConstraints: true,
    // node:sqlite defaults timeout to 0; give BUSY a sane window. The app-level
    // transactionWithRetry() remains the second line of defense.
    timeout: opts.timeout ?? 5000,
    allowBareNamedParameters: true,
  });
  // The additive capture migration uses this connection capability to fence
  // old knowledge writers that bypass the migration readiness entry point.
  raw.function('zymail_capture_contract_v1',{deterministic:true},()=>1);

  // Only business connections supply this callback. Offline candidate and
  // maintenance connections keep their existing SQLite behavior.
  const blockReason = typeof opts.writeBlockReason === "function" ? opts.writeBlockReason : null;
  let queryOnly = null;
  function refreshWriteAccess(sql = "") {
    const reason = blockReason?.();
    const blocked = Boolean(reason);
    if (queryOnly !== blocked) {
      raw.exec(`PRAGMA query_only = ${blocked ? "ON" : "OFF"}`);
      queryOnly = blocked;
    }
    // The only caller-controlled SQL that can turn off SQLite's enforcement.
    // Check again when a prepared statement executes, not only when prepared.
    if (blocked && QUERY_ONLY_PRAGMA_RE.test(sql)) {
      throw Object.assign(new Error(`${reason}: database is read-only during maintenance`), { code: reason });
    }
    return reason;
  }
  function withWriteAccess(sql, operation) {
    const reason = refreshWriteAccess(sql);
    try {
      return operation();
    } catch (error) {
      // Keep SQLite's diagnostics and add the active maintenance reason.
      if (reason && error?.code === "ERR_SQLITE_ERROR" && (error.errcode & 0xff) === SQLITE_READONLY) {
        error.code = reason;
      }
      throw error;
    }
  }
  function execute(sql) {
    if (!blockReason || isReadOnlySql(sql)) return raw.exec(sql);
    return withWriteAccess(sql, () => raw.exec(sql));
  }
  const database = {
    // Exposed for process-level coordination.  In-memory test databases do
    // not share a file and therefore must not contend on the user mailbox's
    // maintenance lock when Node runs test files in parallel.
    path,
    exec: execute,
    prepare(sql) {
      if (!blockReason || isReadOnlySql(sql)) return raw.prepare(sql);
      const statement = PRAGMA_RE.test(sql)
        ? withWriteAccess(sql, () => raw.prepare(sql))
        : raw.prepare(sql);
      return new Proxy(statement, {
        get(target, key) {
          const value = Reflect.get(target, key, target);
          if (typeof value !== "function") return value;
          return (...args) => {
            const result = withWriteAccess(sql, () => value.apply(target, args));
            if (key === "iterate") {
              // SQLite steps a statement lazily after creating its iterator.
              const next = result.next.bind(result);
              Object.defineProperty(result, "next", {
                configurable: true,
                writable: true,
                value: () => withWriteAccess(sql, next),
              });
            }
            return result;
          };
        },
      });
    },
    close: () => raw.close(),

    /**
     * better-sqlite3 accepts strings like "journal_mode = WAL". Our codebase
     * only uses write pragmas and ignores the return value, so routing via
     * exec() is sufficient. Object form kept defensive (unused today).
     */
    pragma(str) {
      if (typeof str === "string") {
        execute("PRAGMA " + str);
        return;
      }
      for (const [k, v] of Object.entries(str)) execute("PRAGMA " + k + " = " + v);
    },

    /**
     * better-sqlite3-compatible transaction(fn). Returns a callable that runs
     * fn inside a transaction (SAVEPOINT-based, so nesting + correct rollback
     * come for free). The body MUST be synchronous — node:sqlite (like
     * better-sqlite3) runs statements synchronously, and an async body would
     * let RELEASE fire before the awaited work lands, silently breaking the
     * transactional boundary. We detect a thenable result and throw, matching
     * better-sqlite3's behavior.
     *
     * Layering: src/db/index.js#transactionWithRetry wraps this for BUSY retry.
     * Retry owns the loop; this owns the savepoint lifecycle. Don't add retry
     * or timeout logic in both layers or they will interleave confusingly.
     */
    transaction(fn) {
      return (...args) => {
        if (blockReason) refreshWriteAccess();
        const name = "sp" + (++_spCounter);
        raw.exec("SAVEPOINT " + name);
        try {
          const result = fn(...args);
          if (result && typeof result.then === "function") {
            throw new TypeError("[db] transaction body must be synchronous — node:sqlite is sync; an async body would release the savepoint before its work completes.");
          }
          raw.exec("RELEASE SAVEPOINT " + name);
          return result;
        } catch (err) {
          try {
            raw.exec("ROLLBACK TO SAVEPOINT " + name);
            raw.exec("RELEASE SAVEPOINT " + name);
          } catch { /* surface the original error, not the rollback failure */ }
          throw err;
        }
      };
    },
  };
  if (blockReason) Object.defineProperty(database, "writesBlockedBy", { get: blockReason, enumerable: true });
  return database;
}

export default createDatabase;
