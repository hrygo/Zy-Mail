#!/usr/bin/env node
/**
 * normalize-dates.js — one-shot reconciliation of emails.date formats (ISS-010 followup).
 *
 * DB's date column historically mixes UTC `.000Z` (old fetch / EML-era writes) and
 * CST `+08:00` (current writes via normalizeTimestamp). SQL `date >= 'YYYY-MM-DD'`
 * string comparison misses CST-early-morning rows stored as `.000Z` (UTC): a mail
 * at CST 02:00 is stored as UTC 18:00 the previous day, so `date >= today` skips it.
 * See AGENTS.md "已知陷阱 → DB 时间戳格式混用".
 *
 * Current writes already produce +08:00 (api-session readMessage converts at the
 * source), so this only cleans historical rows. Idempotent: only touches rows
 * whose date ends in `.000Z`.
 *
 * Usage:
 *   node scripts/pipeline/normalize-dates.js          # rewrite all .000Z rows
 *   node scripts/pipeline/normalize-dates.js --dry-run # report only
 */
import { getDb, initSchema, closeDb } from "../../src/db/index.js";
import { normalizeTimestamp } from "../../src/util.js";
import { acquireMaintenanceLock, isPersistentDatabase, releaseMaintenanceLock } from "../../src/services/maintenance-lock.js";

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const db = getDb();
  initSchema(db);

  try {
    const rows = db.prepare("SELECT id, date FROM emails WHERE date LIKE '%.000Z'").all();
    console.log("[normalize-dates] " + rows.length + " row(s) with .000Z format" + (dryRun ? " [dry-run]" : ""));
    if (rows.length === 0) {
      console.log("  Nothing to do.");
      return;
    }

    if (dryRun) {
      const sample = rows.slice(0, 3).map(r => r.date + " → " + normalizeTimestamp(r.date));
      console.log("  Sample:"); sample.forEach(s => console.log("    " + s));
      console.log("  [dry-run] Would normalize " + rows.length + " row(s).");
      return;
    }

    const upd = db.prepare("UPDATE emails SET date = ? WHERE id = ? AND date = ?");
    let fixed = 0;
    const locked = isPersistentDatabase(db);
    if (locked) acquireMaintenanceLock({ label: "normalize dates" });
    try {
      db.transaction(() => {
        for (const r of rows) {
          const normalized = normalizeTimestamp(r.date);
          if (normalized && normalized !== r.date) {
            fixed += upd.run(normalized, r.id, r.date).changes;
          }
        }
      })();
    } finally {
      if (locked) releaseMaintenanceLock();
    }
    console.log("  Normalized " + fixed + " row(s) to +08:00.");

    const remaining = db.prepare("SELECT COUNT(*) c FROM emails WHERE date LIKE '%.000Z'").get().c;
    console.log("  Remaining .000Z rows: " + remaining);
  } finally {
    closeDb();
  }
}

main().catch(e => { console.error("Fatal:", e); process.exit(1); });
