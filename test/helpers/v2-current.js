/**
 * A V2 database exactly as an install of this runtime has it.
 *
 * `createSchemaV2` builds the epoch's baseline only: the increments that later
 * land inside the epoch are applied by `runV2Migrations`. A fixture that stops
 * at the baseline therefore describes a database the runtime has not finished
 * building -- it is missing the columns those increments add, and its ledger
 * ends at the epoch id instead of at `targetSchemaIdentity().migration_head`.
 * Every fixture that stands in for a real install goes through here.
 */
import { createSchemaV2 } from "../../src/db/schema-v2.js";
import { runV2Migrations, v2MigrationState } from "../../src/upgrade/v2.js";

export function createCurrentSchemaV2(db, { appVersion = "test", now = null } = {}) {
  createSchemaV2(db, { appVersion, now });
  runV2Migrations(db, { appVersion, now });
  const state = v2MigrationState(db);
  if (state.status !== "current") {
    throw new Error(`fixture did not reach the migration head: ${state.pending_ids.join(", ")}`);
  }
  return db;
}
