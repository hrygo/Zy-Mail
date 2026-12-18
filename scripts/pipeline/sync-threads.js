#!/usr/bin/env node
/**
 * Repair local thread identity.
 *
 * Default mode reads the Coremail server thread graph and maps api_mid to the
 * root RFC Message-ID.  --local uses the same shared header resolver without
 * a network call.  Both modes support a dry-run audit and a guarded rollback.
 */
import { ApiSession } from "../../src/auth/api-session.js";
import { getDb, initSchema, closeDb } from "../../src/db/index.js";
import { backupDatabase } from "../../src/db/migrations/backup.js";
import { paths } from "../../src/paths.js";
import { acquireMaintenanceLock, releaseMaintenanceLock } from "../../src/services/maintenance-lock.js";
import {
  applyThreadUpdates,
  planLocalThreadUpdates,
  planServerThreadUpdates,
} from "../../src/services/thread-resolver.js";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";

const args = process.argv.slice(2);
const LOCAL_MODE = args.includes("--local");
const DRY_RUN = args.includes("--dry-run");
const rollbackIndex = args.indexOf("--rollback");
const ROLLBACK_PATH = rollbackIndex >= 0 ? args[rollbackIndex + 1] : null;
const backupIndex = args.indexOf("--backup");
const BACKUP_PATH = backupIndex >= 0 ? args[backupIndex + 1] : null;

if (rollbackIndex >= 0 && (!ROLLBACK_PATH || ROLLBACK_PATH.startsWith("--"))) {
  console.error("--rollback requires an audit JSON path");
  process.exit(1);
}
if (backupIndex >= 0 && (!BACKUP_PATH || BACKUP_PATH.startsWith("--"))) {
  console.error("--backup requires a SQLite backup path");
  process.exit(1);
}
if (ROLLBACK_PATH && (LOCAL_MODE || DRY_RUN || BACKUP_PATH)) {
  console.error("--rollback cannot be combined with --local, --dry-run, or --backup");
  process.exit(1);
}

function loadRows(db) {
  return db.prepare(`
    SELECT id, message_id, api_mid, in_reply_to, references_hdr,
           thread_id, thread_source, thread_root_api_mid, thread_updated_at
      FROM emails
     WHERE message_id IS NOT NULL
  `).all();
}

function messageIdFingerprint(rows) {
  const ids = rows.map((row) => String(row.message_id || "")).sort();
  return createHash("sha256").update(ids.join("\n")).digest("hex");
}

function diagnosticCount(diagnostics = {}) {
  return Object.fromEntries(Object.entries(diagnostics).map(([key, value]) => [
    key,
    Array.isArray(value) ? value.length : value,
  ]));
}

function compactUpdate(update) {
  return {
    id: update.id,
    api_mid: update.apiMid || null,
    message_id: update.messageId || null,
    old_thread_id: update.oldThreadId || null,
    new_thread_id: update.newThreadId || null,
    old_source: update.oldSource || null,
    new_source: update.newSource || null,
    old_root_api_mid: update.oldRootApiMid || null,
    new_root_api_mid: update.newRootApiMid || null,
    reason: update.reason,
    evidence: update.evidence || {},
  };
}

function auditPath(mode) {
  mkdirSync(paths.data, { recursive: true });
  const suffix = new Date().toISOString().replace(/[:.]/g, "-");
  return resolve(paths.data, `thread-sync-audit-${mode}-${suffix}.json`);
}

function quickCheck(db) {
  return String(db.prepare("PRAGMA quick_check").get()?.quick_check || "").toLowerCase();
}

function writeAudit({ mode, dryRun, rows, updates, diagnostics, preQuickCheck = null, backupPath = null, blocked = false, applied = false }) {
  const target = auditPath(mode);
  const payload = {
    schema: 1,
    generated_at: new Date().toISOString(),
    mode,
    dry_run: Boolean(dryRun),
    blocked: Boolean(blocked),
    applied: Boolean(applied),
    row_count: rows.length,
    message_id_fingerprint: messageIdFingerprint(rows),
    pre_quick_check: preQuickCheck,
    // Keep the audit portable and free of absolute user/session paths.  The
    // command output carries the exact path; the ledger records the safe file
    // name needed to match it during review.
    backup_file: backupPath ? basename(backupPath) : null,
    diagnostics: diagnosticCount(diagnostics),
    updates: updates.map(compactUpdate),
  };
  // No body, attachments, cookies, SID, or absolute database/session paths
  // enter this file.  It is a repair ledger, not a mailbox export.
  writeFileSync(target, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
  return target;
}

function createBackup(db) {
  const result = backupDatabase({
    dbPath: db.path || paths.db,
    backupRoot: BACKUP_PATH ? resolve(BACKUP_PATH, "..") : paths.migrationBackups,
    targetPath: BACKUP_PATH,
  });
  return result.path;
}

function blockingDiagnostics(diagnostics = {}, mode) {
  const blockingKeys = mode === "server"
    ? ["duplicateApiMids", "missingRootHmid", "missingHmid", "conflictingRoots", "conflictingMappings"]
    : ["duplicateMessageIds", "cycles", "selfReferences", "ambiguousInReplyTo", "ambiguousReferences", "maxDepthExceeded"];
  const scopes = mode === "server"
    ? [["server", diagnostics], ["local", diagnostics.local || {}]]
    : [["local", diagnostics]];
  const blocked = [];
  for (const [scope, source] of scopes) {
    for (const key of blockingKeys) {
      if (Array.isArray(source[key]) && source[key].length > 0) blocked.push(`${scope}.${key}`);
    }
  }
  return blocked;
}

function applyPlan(db, rows, updates, { dryRun, mode, diagnostics, blocked = [] }) {
  const preQuickCheck = quickCheck(db);
  if (preQuickCheck !== "ok") {
    throw new Error("Thread migration refused: PRAGMA quick_check is not ok before planning");
  }

  const beforeCount = rows.length;
  const beforeFingerprint = messageIdFingerprint(rows);
  const backup = dryRun || blocked.length > 0 || updates.length === 0 ? null : createBackup(db);
  const audit = writeAudit({
    mode,
    dryRun,
    rows,
    updates,
    diagnostics,
    preQuickCheck,
    backupPath: backup,
    blocked: blocked.length > 0,
  });
  if (dryRun || blocked.length > 0 || updates.length === 0) return { audit, backup: null, updated: 0 };

  let updated = 0;
  let postQuickCheck = null;
  db.transaction(() => {
    updated = applyThreadUpdates(db, updates, { now: new Date().toISOString() }).updated;
    const afterRows = loadRows(db);
    if (afterRows.length !== beforeCount || messageIdFingerprint(afterRows) !== beforeFingerprint) {
      throw new Error("Thread migration integrity assertion failed: message-id set changed");
    }
    postQuickCheck = quickCheck(db);
    if (postQuickCheck !== "ok") {
      throw new Error("Thread migration integrity assertion failed: PRAGMA quick_check is not ok");
    }
  })();

  // Mark the same ledger as applied.  If the process stops between commit and
  // this small rewrite, the pre-commit audit is still sufficient to roll back.
  const parsed = JSON.parse(readFileSync(audit, "utf8"));
  parsed.applied = true;
  parsed.applied_at = new Date().toISOString();
  parsed.updated = updated;
  parsed.post_quick_check = postQuickCheck;
  writeFileSync(audit, JSON.stringify(parsed, null, 2) + "\n", { mode: 0o600 });
  return { audit, backup, updated };
}

function flattenFolderIds(folders, result = []) {
  for (const folder of folders || []) {
    if (folder?.id !== undefined && folder?.id !== null) result.push(folder.id);
    if (Array.isArray(folder?.children)) flattenFolderIds(folder.children, result);
  }
  return [...new Set(result)];
}

async function getServerPlan(session, rows) {
  let fids = [1, 3];
  if (typeof session.getAllFolders === "function") {
    try {
      const folders = await session.getAllFolders();
      const visible = flattenFolderIds(folders);
      if (visible.length) fids = visible;
    } catch (error) {
      console.warn("  Warning: unable to enumerate all folders; using inbox/sent: " + error.message);
    }
  }

  let detailed;
  if (typeof session.getThreadMapDetailed === "function") {
    detailed = await session.getThreadMapDetailed({ fids });
  } else {
    const legacy = await session.getThreadMap({ fids });
    detailed = {
      map: new Map([...legacy].map(([apiMid, rootHmid]) => [apiMid, { rootHmid }])),
      details: legacy.details || [],
      diagnostics: legacy.diagnostics || {},
    };
  }

  const serverPlan = planServerThreadUpdates(rows, detailed.map);
  const virtualRows = rows.map((row) => ({ ...row }));
  const byId = new Map(virtualRows.map((row) => [row.id, row]));
  for (const update of serverPlan.updates) {
    const row = byId.get(update.id);
    if (!row) continue;
    row.thread_id = update.newThreadId;
    row.thread_source = update.newSource;
    row.thread_root_api_mid = update.newRootApiMid;
  }
  const localPlan = planLocalThreadUpdates(virtualRows);
  const combined = new Map(serverPlan.updates.map((update) => [update.id, update]));
  for (const update of localPlan.updates) if (!combined.has(update.id)) combined.set(update.id, update);
  const diagnostics = {
    ...(detailed.diagnostics || {}),
    ...serverPlan.diagnostics,
    local: localPlan.diagnostics,
    folders: fids,
  };
  return {
    updates: [...combined.values()],
    diagnostics,
    server: detailed,
    local: localPlan,
    fids,
  };
}

function localPlan(db) {
  return planLocalThreadUpdates(loadRows(db));
}

function rollback(db) {
  const audit = JSON.parse(readFileSync(resolve(ROLLBACK_PATH), "utf8"));
  if (!Array.isArray(audit.updates) || audit.schema !== 1) throw new Error("Unsupported thread audit file");
  const rows = loadRows(db);
  const beforeCount = rows.length;
  const beforeFingerprint = messageIdFingerprint(rows);
  const backup = createBackup(db);
  let reverted = 0;
  db.transaction(() => {
    const find = db.prepare("SELECT thread_id, thread_source, thread_root_api_mid FROM emails WHERE id=?");
    const update = db.prepare("UPDATE emails SET thread_id=?, thread_source=?, thread_root_api_mid=?, thread_updated_at=? WHERE id=?");
    for (const item of audit.updates) {
      const current = find.get(item.id);
      if (!current) throw new Error("Rollback target is missing: email id " + item.id);
      if ((current.thread_id || null) !== (item.new_thread_id || null)
        || (current.thread_source || null) !== (item.new_source || null)
        || (current.thread_root_api_mid || null) !== (item.new_root_api_mid || null)) {
        throw new Error("Rollback target changed since audit: email id " + item.id);
      }
      update.run(item.old_thread_id || null, item.old_source || null, item.old_root_api_mid || null, new Date().toISOString(), item.id);
      reverted++;
    }
    const afterRows = loadRows(db);
    if (afterRows.length !== beforeCount || messageIdFingerprint(afterRows) !== beforeFingerprint) {
      throw new Error("Rollback integrity assertion failed: message-id set changed");
    }
    const quick = db.prepare("PRAGMA quick_check").get();
    if (String(quick?.quick_check || "").toLowerCase() !== "ok") throw new Error("Rollback quick_check failed");
  })();
  return { reverted, backup };
}

async function apiSync() {
  console.log("=== Thread Sync (server expansion) ===\n");
  acquireMaintenanceLock({ label: "thread sync" });
  const session = new ApiSession();
  let db;
  try {
    await session.init();
    db = getDb();
    initSchema(db);
    const rows = loadRows(db);
    const plan = await getServerPlan(session, rows);
    const blocked = blockingDiagnostics(plan.diagnostics, "server");
    const result = applyPlan(db, rows, plan.updates, {
      dryRun: DRY_RUN,
      mode: "server",
      diagnostics: plan.diagnostics,
      blocked,
    });
    const expanded = plan.server?.details?.length || 0;
    const failed = plan.server?.diagnostics?.expandFailures?.length || 0;
    console.log(JSON.stringify({
      status: blocked.length ? "BLOCKED" : (DRY_RUN ? "DRY_RUN" : (failed ? "PARTIAL" : "OK")),
      mode: "server",
      folders_scanned: plan.fids.length,
      thread_entries: plan.server?.diagnostics?.threadEntries || 0,
      expansions_ok: plan.server?.diagnostics?.expanded || expanded,
      expansions_failed: failed,
      server_members: plan.server?.map?.size || 0,
      local_rows: rows.length,
      planned_updates: plan.updates.length,
      updated: result.updated,
      audit_path: result.audit,
      backup_path: result.backup,
      diagnostics: diagnosticCount(plan.diagnostics),
      blocking: blocked,
    }, null, 2));
    if (blocked.length) throw new Error("Thread migration blocked by diagnostics: " + blocked.join(", "));
  } finally {
    if (db) closeDb();
    releaseMaintenanceLock();
  }
}

function localSync() {
  console.log("=== Thread Sync (local shared resolver) ===");
  acquireMaintenanceLock({ label: "local thread sync" });
  let db;
  try {
    db = getDb();
    initSchema(db);
    const rows = loadRows(db);
    const plan = localPlan(db);
    const blocked = blockingDiagnostics(plan.diagnostics, "local");
    const result = applyPlan(db, rows, plan.updates, {
      dryRun: DRY_RUN,
      mode: "local",
      diagnostics: plan.diagnostics,
      blocked,
    });
    console.log(JSON.stringify({
      status: blocked.length ? "BLOCKED" : (DRY_RUN ? "DRY_RUN" : "OK"),
      mode: "local",
      scanned: rows.length,
      planned_updates: plan.updates.length,
      updated: result.updated,
      audit_path: result.audit,
      backup_path: result.backup,
      diagnostics: diagnosticCount(plan.diagnostics),
      blocking: blocked,
    }, null, 2));
    if (blocked.length) throw new Error("Thread migration blocked by diagnostics: " + blocked.join(", "));
  } finally {
    if (db) closeDb();
    releaseMaintenanceLock();
  }
}

function rollbackSync() {
  acquireMaintenanceLock({ label: "thread rollback" });
  let db;
  try {
    db = getDb();
    initSchema(db);
    const result = rollback(db);
    console.log(JSON.stringify({ status: "ROLLED_BACK", audit_path: resolve(ROLLBACK_PATH), ...result }, null, 2));
  } finally {
    if (db) closeDb();
    releaseMaintenanceLock();
  }
}

if (ROLLBACK_PATH) {
  rollbackSync();
} else if (LOCAL_MODE) {
  try { localSync(); } catch (error) { console.error("Fatal:", error.message || error); process.exit(1); }
} else {
  apiSync().catch((error) => { console.error("Fatal:", error.message || error); process.exit(1); });
}
