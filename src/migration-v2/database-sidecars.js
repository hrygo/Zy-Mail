import { existsSync, rmSync } from "node:fs";
import { createDatabase } from "../db/driver.js";
import { MigrationError } from "./errors.js";

/** Before a database replacement, checkpoint any committed WAL and remove
 * the sidecars that belonged to the outgoing file. Strict callers stop on
 * lock or checkpoint failure. */
export function clearJournalSidecars(databasePath, { strict = false } = {}) {
  const removed = [];
  if (existsSync(databasePath)) {
    try {
      const db = createDatabase(databasePath, { timeout: strict ? 0 : 5000 });
      try {
        if (strict) {
          const checkpoint = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
          if (checkpoint.busy !== 0) {
            throw new MigrationError("MIGRATION_LOCKED", null, { reason: "checkpoint_busy" });
          }
        } else db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      } finally { db.close(); }
    } catch (error) {
      if (strict) throw error;
    }
  }
  for (const suffix of ["-wal", "-shm"]) {
    const path = `${databasePath}${suffix}`;
    if (existsSync(path)) {
      rmSync(path, { force: true });
      removed.push(path);
    }
  }
  return removed;
}
