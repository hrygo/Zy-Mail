import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { paths } from "../../paths.js";
import { createDatabase } from "../driver.js";
import { migrationDefinitions } from "./definitions.js";
import { runMigrations } from "./runner.js";

function isMemoryDatabase(dbPath) {
  return String(dbPath || "").startsWith(":");
}

function emptyDryRunReport(appVersion) {
  const definitions = migrationDefinitions();
  return {
    schema_version: 1,
    app_version: String(appVersion),
    dry_run: true,
    status: "not_initialized",
    candidates: definitions.map((definition) => ({ id: definition.id, estimated_rows: 0 })),
    pending_ids: definitions.map((definition) => definition.id),
    repair_ids: [],
    legacy_checksum_ids: [],
    applied_ids: [],
    repaired_ids: [],
    verification: [],
    backup_path: null,
    backup_manifest: null,
    side_effects: [],
  };
}

/**
 * Open the user's local database, run the ordered migrations, and close the
 * handle. `runMigrations` owns the cross-process maintenance lock and the
 * WAL-safe backup, so every caller shares the same safety boundary.
 */
export function runDatabaseMigrations({
  dbPath = paths.db,
  backupRoot = paths.migrationBackups,
  appVersion = "unknown",
  dryRun = false,
  now = null,
  definitions = undefined,
} = {}) {
  if (!dbPath) throw Object.assign(new Error("A SQLite database path is required"), { code: "MIGRATION_DATABASE_PATH_REQUIRED" });
  if (dryRun && !isMemoryDatabase(dbPath) && !existsSync(dbPath)) return emptyDryRunReport(appVersion);
  if (!dryRun && !isMemoryDatabase(dbPath)) mkdirSync(dirname(dbPath), { recursive: true });

  const db = createDatabase(dbPath, { readonly: dryRun });
  try {
    return runMigrations(db, {
      appVersion,
      dryRun,
      backupRoot,
      now,
      ...(definitions ? { definitions } : {}),
    });
  } finally {
    db.close();
  }
}
