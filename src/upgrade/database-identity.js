import { statSync } from "node:fs";
import { join } from "node:path";
import { createDatabase } from "../db/driver.js";
import { hashSourceValue, upgradeError } from "./catalog.js";
import { assertManagedPath } from "./input.js";
import { targetSchemaIdentity, v2MigrationState } from "./v2.js";

const conflict = () => upgradeError("UPGRADE_RECOVERY_REQUIRED", "The activated database identity cannot be verified");
const same = (left, right) => hashSourceValue(left) === hashSourceValue(right);
function fileIdentity(path) {
  const stat = statSync(path, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.ino <= 0n) throw conflict();
  return { device: String(stat.dev), inode: String(stat.ino) };
}

/**
 * Bind the actual activated file and schema to one job. Ordinary SQLite writes
 * change its content hash but preserve the file identity. A replacement,
 * symlink or unknown schema requires explicit recovery; it is never a no-op.
 * No row, PRAGMA or application table is modified by this read-only capture.
 */
export function captureUpgradeDatabaseIdentity({ home, dbPath, jobId, targetSchema }) {
  if (dbPath !== join(home, "data", "mail.db") ||
      !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(jobId ?? "") ||
      !targetSchema || !same(targetSchema, targetSchemaIdentity())) throw conflict();
  for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    assertManagedPath(home, path, { regularFile: true });
  }
  const before = fileIdentity(dbPath);
  const db = createDatabase(dbPath, { readonly: true });
  try {
    const state = v2MigrationState(db);
    if (state.status !== "current" || state.epoch !== targetSchema.epoch ||
        state.schema_hash !== targetSchema.schema_hash ||
        state.applied_ids.at(-1) !== targetSchema.migration_head) throw conflict();
  } finally { db.close(); }
  if (!same(before, fileIdentity(dbPath))) throw conflict();
  return { schema_version: 1, job_id: jobId, database_path: dbPath,
    file_identity: before, target_schema: { ...targetSchema } };
}

export function verifyUpgradeDatabaseIdentity({ identity, home, dbPath, jobId, targetSchema }) {
  try {
    const actual = captureUpgradeDatabaseIdentity({ home, dbPath, jobId, targetSchema });
    return { ok: same(identity, actual), code: same(identity, actual) ? "OK" : "UPGRADE_RECOVERY_REQUIRED" };
  } catch {
    return { ok: false, code: "UPGRADE_RECOVERY_REQUIRED" };
  }
}
