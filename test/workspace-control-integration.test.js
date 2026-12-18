import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runDoctorChecks } from "../src/doctor/index.js";
import { runMigrationPreflight } from "../src/install/migration.js";
import { createDatabase } from "../src/db/driver.js";
import { initLegacySchema, initSchema } from "../src/db/index.js";
import { SUPPORTED_UPGRADE_SOURCES } from "../src/db/migrations/supported-upgrade-sources.js";
import { targetSchemaIdentity } from "../src/upgrade/v2.js";

test("doctor reports the epoch boundary and what to do about a database from the previous epoch", () => {
  let credentialChecks = 0;
  const passwordImpl = () => { credentialChecks += 1; return null; };
  const current = createDatabase(":memory:");
  initSchema(current);
  const legacy = createDatabase(":memory:");
  initLegacySchema(legacy, { appVersion: "1.17.14" });
  try {
    // The `workspace.migration` check used to report capability gates and a
    // durable migration ledger. Epoch 2 replaces it with the epoch question
    // itself, so the assertion moves to the check that carries the answer.
    const report = runDoctorChecks({ workspaceDb: current, browserReadyImpl: () => true, passwordImpl });
    const store = report.checks.find((item) => item.id === "knowledge.store");
    assert.ok(store);
    assert.equal(store.status, "healthy");
    assert.equal(store.details.schema_state, "v2");
    assert.equal(store.details.epoch, 2);
    assert.equal(store.action, null);

    // A database from the previous epoch is not repaired by the runtime; the
    // doctor has to name the offline migration instead.
    const behind = runDoctorChecks({ workspaceDb: legacy, browserReadyImpl: () => true, passwordImpl });
    const behindStore = behind.checks.find((item) => item.id === "knowledge.store");
    assert.equal(behindStore.status, "needs_action");
    assert.equal(behindStore.details.schema_state, "v1");
    assert.equal(behindStore.action, "node scripts/knowledge-v2/migrate.js plan");
    assert.match(behindStore.message, /旧版本结构/);
    assert.equal(credentialChecks, 2, "doctor uses only the injected synthetic credential check");
  } finally {
    current.close();
    legacy.close();
  }
});

test("installer migration preflight returns the shared direct-upgrade summary", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-workspace-control-preflight-"));
  try {
    const result = runMigrationPreflight({
      dbPath: join(root, "data", "mail.db"),
      backupRoot: join(root, "backups"),
      appVersion: "1.6.0",
    });
    assert.equal(result.status, "ready");
    // Assert against the shared matrix rather than a copied literal: the old
    // hard-coded "015-direct-knowledge-foundation" silently rotted as
    // migrations were added, and the case only failed once the schema reached
    // 029. The preflight must plumb the matrix through — that is what these
    // assertions actually check — while the id stays a real migration name and
    // the count stays consistent with the matrix it claims to summarise.
    const summary = result.supported_upgrade_sources;
    assert.equal(summary.current_schema, SUPPORTED_UPGRADE_SOURCES.current_schema);
    assert.equal(summary.current_schema, targetSchemaIdentity().migration_head);
    assert.equal(summary.workspace_schema, SUPPORTED_UPGRADE_SOURCES.workspace_schema);
    assert.equal(
      summary.direct_upgrade_count,
      SUPPORTED_UPGRADE_SOURCES.direct_upgrades.length,
    );
    // The verified window is the previous minor plus the current one, so a
    // previous minor that published a single patch legitimately yields one
    // direct upgrade (1.24.0 shipped exactly 1.23.1). Assert the window is
    // non-empty rather than hard-coding a patch count only some minors meet.
    assert.ok(summary.direct_upgrade_count >= 1, "direct upgrade window must not be empty");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
