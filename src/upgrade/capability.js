import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";

import { createDatabase } from "../db/driver.js";
import { inspectSourceSchema, upgradeError } from "./catalog.js";
import { v2MigrationState } from "./v2.js";

function integrityValue(value) {
  return typeof value === "object" ? value?.integrity_check : value;
}

function result(route, fields = {}) {
  return Object.freeze({
    route,
    source_epoch: fields.source_epoch ?? null,
    source_version: fields.source_version ?? null,
    source_migration_head: fields.source_migration_head ?? null,
    reason: fields.reason ?? null,
    schema_hash: fields.schema_hash ?? null,
  });
}

/**
 * Decide whether the target runtime can read and evolve the source database.
 *
 * The version number is deliberately absent from this decision. A reviewed
 * target V2 chain can migrate any readable V2 prefix it can validate, while a
 * legacy or unknown non-corrupt schema needs an offline conversion instead of
 * a bridge release. Only evidence that the target must not touch the source --
 * a newer schema, unreadable SQLite file or failed integrity check -- blocks.
 */
export function probeUpgradeCapability({
  dbPath,
  targetSchema,
  runtimeVersion = null,
  targetVersion = null,
} = {}) {
  if (typeof dbPath !== "string" || dbPath === "" || dbPath.startsWith(":")) {
    return result("blocked", { source_version: runtimeVersion, reason: "database_path_invalid" });
  }
  if (!targetSchema || !Number.isSafeInteger(targetSchema.epoch) || targetSchema.epoch < 1) {
    throw upgradeError("UPGRADE_SOURCE_CONFLICT", "Capability probing needs an explicit target schema");
  }
  const path = resolve(dbPath);
  if (!existsSync(path) || !statSync(path).isFile()) {
    return result("direct", {
      source_epoch: 0,
      source_version: runtimeVersion,
      reason: "fresh_database",
    });
  }

  let db;
  try {
    db = createDatabase(path, { readonly: true });
    db.exec("PRAGMA query_only = ON");
    const integrity = integrityValue(db.prepare("PRAGMA integrity_check").get());
    if (integrity !== "ok") {
      return result("blocked", {
        source_version: runtimeVersion,
        reason: `database_integrity_failed:${String(integrity).slice(0, 80)}`,
      });
    }
    const actual = inspectSourceSchema(db);
    if (actual.user_version > targetSchema.epoch || actual.epoch > targetSchema.epoch) {
      return result("blocked", {
        source_epoch: actual.epoch,
        source_version: runtimeVersion,
        source_migration_head: actual.migrations.at(-1)?.id ?? null,
        reason: "schema_newer",
        schema_hash: actual.core_schema_hash,
      });
    }
    const common = {
      source_epoch: actual.epoch,
      source_version: runtimeVersion,
      source_migration_head: actual.migrations.at(-1)?.id ?? null,
      schema_hash: actual.core_schema_hash,
    };
    if (actual.epoch === 0 && actual.tables.length === 0) {
      return result("direct", { ...common, reason: "empty_database" });
    }
    if (actual.epoch === 2) {
      const state = v2MigrationState(db);
      const retiredIndexesOnly = state.code && state.problems?.length > 0 &&
        state.problems.every((problem) => problem === "retired knowledge indexes remain");
      return result(state.code && !retiredIndexesOnly ? "assisted_migration" : "direct", {
        ...common,
        reason: state.code && !retiredIndexesOnly ? state.code
          : retiredIndexesOnly ? "retired_indexes_cleanup" : "reviewed_v2_schema",
      });
    }
    return result("assisted_migration", {
      ...common,
      reason: actual.epoch === 1 ? "legacy_schema" : "unknown_schema",
    });
  } catch (error) {
    return result("blocked", {
      source_version: runtimeVersion,
      reason: `database_unreadable:${error?.code ?? "sqlite_error"}`,
    });
  } finally {
    try { db?.close(); } catch { /* the probe result is already fixed */ }
  }
}
