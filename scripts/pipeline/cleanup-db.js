#!/usr/bin/env node
/**
 * One-time DB cleanup: remove synthetic-ID duplicate rows.
 * Usage: node scripts/pipeline/cleanup-db.js [--dry-run]
 */
import { getDb, initSchema, closeDb } from "../../src/db/index.js";
import { acquireMaintenanceLock, isPersistentDatabase, releaseMaintenanceLock } from "../../src/services/maintenance-lock.js";

const dryRun = process.argv.includes("--dry-run");

async function main() {
  const db = getDb();
  initSchema(db);

  try {
    const dups = db.prepare(`
      SELECT e1.id as synth_id, e1.message_id as synth_mid,
             e2.id as real_id, e2.message_id as real_mid,
             e1.subject
      FROM emails e1
      JOIN emails e2 ON e1.subject = e2.subject AND e1.from_addr = e2.from_addr
      WHERE e1.message_id LIKE 'synthetic-%'
        AND e2.message_id NOT LIKE 'synthetic-%'
    `).all();

    console.log("Found " + dups.length + " synthetic rows with matching real rows.");
    if (dups.length === 0) { console.log("Nothing to clean."); return; }

    if (dryRun) {
      for (const d of dups.slice(0, 10)) {
        console.log("  [dry-run] Would delete synth id=" + d.synth_id + " keeping real id=" + d.real_id + " | " + d.subject?.slice(0, 50));
      }
      if (dups.length > 10) console.log("  ... and " + (dups.length - 10) + " more");
      return;
    }

    const locked = isPersistentDatabase(db);
    if (locked) acquireMaintenanceLock({ label: "cleanup email rows" });
    try {
      const deleted = db.transaction((rows) => {
        let count = 0;
        for (const r of rows) {
          try {
            db.prepare("DELETE FROM classifications WHERE email_id = ?").run(r.synth_id);
            db.prepare("DELETE FROM attachments WHERE email_id = ?").run(r.synth_id);
            db.prepare("DELETE FROM action_items WHERE email_id = ?").run(r.synth_id);
            db.prepare("DELETE FROM email_entities WHERE email_id = ?").run(r.synth_id);
            db.prepare("DELETE FROM emails WHERE id = ?").run(r.synth_id);
            count++;
          } catch (err) {
            console.log("  Warning: failed to delete synth id=" + r.synth_id + ": " + err.message);
          }
        }
        return count;
      })(dups);

      console.log("Deleted " + deleted + "/" + dups.length + " synthetic rows.");
      const remaining = db.prepare("SELECT COUNT(*) as cnt FROM emails WHERE message_id LIKE 'synthetic-%'").get();
      console.log("Remaining synthetic rows: " + remaining.cnt);
    } finally {
      if (locked) releaseMaintenanceLock();
    }
  } finally {
    closeDb();
  }
}

main().catch(e => { console.error("Fatal:", e); process.exit(1); });
