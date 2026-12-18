#!/usr/bin/env node
/**
 * Maintain the derived SQLite FTS5 search index.
 *
 * Usage:
 *   zy-mail search-index status [--verify] [--json]
 *   zy-mail search-index rebuild [--background] [--json]
 *   zy-mail search-index disable [--json]
 */
import { closeDb, createSearchIndexSchema, dropSearchIndexSchema, getDb, getSearchIndexStatus, initSchema, rebuildEmailsFts, checkSearchIndexIntegrity, probeSearchIndexSupport, setSearchIndexStatus } from "../../src/db/index.js";
import { acquireSearchIndexLock, releaseSearchIndexLock } from "../../src/services/search-index-lock.js";
import { isPersistentDatabase } from "../../src/services/maintenance-lock.js";
import { openReadOnlyDb } from "../../src/db/read-only.js";
import { createAgentResult, errorAgentResult, writeAgentResult } from "../../src/cli/agent-result.js";

const rawArgs = process.argv.slice(2);
const agentJson = process.env.ZYMAIL_AGENT_JSON === "1" || rawArgs.includes("--agent-json");
const args = rawArgs.filter((arg) => arg !== "--agent-json");
const command = args[0] || "status";
const json = args.includes("--json");
const effects = { localRead: false, localWrite: false };

function safeError(error) {
  return String(error?.message || error || "Unknown search index error")
    .replace(/(password|token|cookie|sid)\s*[=:]\s*[^\s,;]+/gi, "$1=[redacted]")
    .slice(0, 240);
}

function printResult(result, message = "") {
  if (agentJson) {
    writeAgentResult(createAgentResult({
      command: "search-index",
      code: `SEARCH_INDEX_${command.toUpperCase()}_READY`,
      message,
      data: result,
      sideEffects: effects,
      retryable: false,
    }), { exitCode: 0 });
    return;
  }
  if (json) {
    console.log(JSON.stringify(result));
    return;
  }
  if (message) console.log(message);
  console.log(`  status: ${result.status}`);
  console.log(`  ready: ${result.ready ? "yes" : "no"}`);
  if (result.ftsAvailable !== undefined) console.log(`  fts: ${result.ftsAvailable ? "available" : "unavailable"}`);
  if (result.integrity) {
    console.log(`  integrity: ${result.integrity.ok ? "ok" : result.integrity.reason || "failed"}`);
  }
  if (result.lastError) console.log(`  last error: ${result.lastError}`);
}

function showHelp() {
  console.log(`Usage:
  zy-mail search-index status [--verify] [--json]
  zy-mail search-index rebuild [--background] [--json]
  zy-mail search-index disable [--json]`);
}

function assertKnownOptions() {
  const allowed = command === "status"
    ? new Set(["--verify", "--json"])
    : command === "rebuild"
      ? new Set(["--background", "--json"])
      : command === "disable"
        ? new Set(["--json"])
        : new Set(["--json"]);
  const unknown = args.slice(1).filter((arg) => !allowed.has(arg));
  if (unknown.length) throw Object.assign(new Error(`Unknown search-index option: ${unknown[0]}`), { code: "INVALID_ARGUMENT" });
}

function rebuild(db) {
  const startedAt = new Date().toISOString();
  setSearchIndexStatus(db, "building", { startedAt, completedAt: "", lastError: "" });
  try {
    db.transaction(() => {
      if (!createSearchIndexSchema(db)) throw new Error("SQLite FTS5 trigram is unavailable");
      if (!rebuildEmailsFts(db)) throw new Error("Failed to rebuild the FTS5 index");
      const integrity = checkSearchIndexIntegrity(db);
      if (!integrity.ok) throw new Error(`Search index integrity check failed: ${integrity.reason || "unknown"}`);
    })();
    setSearchIndexStatus(db, "ready", { startedAt, completedAt: new Date().toISOString(), lastError: "" });
    return getSearchIndexStatus(db, { verify: true });
  } catch (error) {
    const support = probeSearchIndexSupport(db);
    setSearchIndexStatus(db, support.supported ? "failed" : "degraded", { startedAt, lastError: safeError(error) });
    throw error;
  }
}

async function main() {
  if (args.includes("--help") || args.includes("-h")) {
    showHelp();
    return;
  }
  assertKnownOptions();
  if (!["status", "rebuild", "disable"].includes(command)) {
    throw Object.assign(new Error(`Unknown search-index command: ${command}`), { code: "INVALID_ARGUMENT" });
  }

  // A normal status never creates or migrates the mailbox. Verify uses the
  // existing writable FTS integrity-check command, after read-only preflight.
  if (command === "status") {
    const readDb = openReadOnlyDb();
    effects.localRead = true;
    if (!args.includes("--verify")) {
      try { printResult(getSearchIndexStatus(readDb), "Search index status"); }
      finally { readDb.close(); }
      return;
    }
    readDb.close();
  }

  // Opening the business connection may create files or set WAL even if a
  // subsequent operation fails. Verification also issues the FTS5 INSERT
  // integrity-check command and creates a temporary FTS probe table.
  effects.localWrite = true;
  const db = getDb();
  effects.localRead = true;
  let locked = false;
  try {
    if (command !== "status") initSchema(db);
    if (command === "status") {
      const result = getSearchIndexStatus(db, { verify: args.includes("--verify"), probe: args.includes("--verify") });
      printResult(result, "Search index status");
      return;
    }

    if (isPersistentDatabase(db)) {
      acquireSearchIndexLock({ label: command });
      locked = true;
    }

    if (command === "rebuild") {
      const result = rebuild(db);
      printResult(result, "Search index rebuilt");
      return;
    }

    dropSearchIndexSchema(db);
    const result = setSearchIndexStatus(db, "disabled", { lastError: "" });
    printResult(result, "Search index disabled; LIKE fallback remains active");
  } finally {
    if (locked) releaseSearchIndexLock();
    closeDb();
  }
}

main().catch((error) => {
  if (agentJson) {
    if (command === "status" && (error?.details?.migration_status || error?.code === "DB_OPEN_FAILED")) {
      effects.localRead = true;
    }
    const code = /^[A-Z][A-Z0-9_]+$/.test(String(error?.code || "")) ? error.code : "SEARCH_INDEX_FAILED";
    const reported = Object.assign(new Error(safeError(error)), { code, retryable: Boolean(error?.retryable) });
    writeAgentResult(errorAgentResult({ command: "search-index", error: reported, sideEffects: effects }), { exitCode: 1 });
  } else if (json) console.log(JSON.stringify({ status: "failed", ready: false, error: safeError(error) }));
  else console.error(`Search index error: ${safeError(error)}`);
  process.exitCode = 1;
});
