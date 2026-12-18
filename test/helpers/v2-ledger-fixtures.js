/**
 * The epoch-2 operation ledger, for tests that build a V1 scratch database.
 *
 * A scratch database used to be a complete stand-in for the application's own
 * database. It is not one any more: since epoch 2, every write service answers
 * its idempotency through `workspace_operations`, and constructing that adapter
 * against a database without the ledger fails loudly with
 * `IDEMPOTENCY_LEDGER_MISSING` -- deliberately, because a silent fallback to a
 * table epoch 2 deleted is how a V1 database would keep working while every
 * claim about the epoch is false.
 *
 * The migration tests below are about the V1 migration *bodies*, so the ledger
 * has to be present without the V2 chain running. The DDL is copied out of the
 * shipping schema rather than retyped: a hand-written copy would drift from
 * `schema-v2.sql` and the tests would then pass against a table the product
 * does not have. This is the same concession, in the opposite direction, as
 * `v2-resource-fixtures.js` adding `api_idempotency` back for the consumers
 * that still need it.
 */
import { createDatabase } from "../../src/db/driver.js";
import { createSchemaV2 } from "../../src/db/schema-v2.js";

/**
 * The ledger proper, plus the event log it points at.
 *
 * `workspace_events` is listed because the operation service's schema needs it
 * to exist for its foreign key to resolve; a V1 chain already has a table by
 * that name with different columns, so the installer keeps whatever is there
 * and says so by skipping it rather than rebuilding a table the test is not
 * about.
 */
const LEDGER_NAMES = ["workspace_operations", "workspace_events"];

/**
 * Create the ledger tables, indexes and triggers on an existing database.
 *
 * Tables come first: the events table references the operations table, and
 * `CREATE INDEX` / `CREATE TRIGGER` on a missing table fails.
 */
export function addOperationLedger(db) {
  const template = createDatabase(":memory:");
  try {
    createSchemaV2(template, { appVersion: "test" });
    const rows = template.prepare(
      `SELECT type, name, tbl_name, sql FROM sqlite_master
        WHERE sql IS NOT NULL
          AND (tbl_name IN (${LEDGER_NAMES.map(() => "?").join(", ")})
               OR name IN (${LEDGER_NAMES.map(() => "?").join(", ")}))
        ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'trigger' THEN 2 ELSE 3 END,
                 name ASC`,
    ).all(...LEDGER_NAMES, ...LEDGER_NAMES);
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?");
    // A V1 chain already creates `workspace_events` with different columns
    // (no `seq`, no `payload_hash`). Its indexes and triggers are written
    // against the V2 shape, so everything belonging to that table is skipped
    // when a table by the name is already there.
    const legacyEventsTable = exists.get("table", "workspace_events") != null;
    for (const row of rows) {
      if (legacyEventsTable && row.tbl_name === "workspace_events") continue;
      if (exists.get(row.type, row.name)) continue;
      db.exec(row.sql);
    }
    return db;
  } finally {
    template.close();
  }
}
