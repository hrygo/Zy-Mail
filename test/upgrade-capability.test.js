import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const SUITE_ROOT = mkdtempSync(join(tmpdir(), "zymail-capability-suite-"));
const SUITE_HOME = join(SUITE_ROOT, "host-home");
const SUITE_APP = join(SUITE_ROOT, "app");
mkdirSync(SUITE_HOME, { recursive: true });
mkdirSync(SUITE_APP, { recursive: true });
process.env.HOME = SUITE_HOME;
process.env.ZYMAIL_HOME = SUITE_APP;

process.once("exit", () => {
  try { rmSync(SUITE_ROOT, { recursive: true, force: true }); } catch {}
});

const { createDatabase } = await import("../src/db/driver.js");
const { initLegacySchema } = await import("../src/db/index.js");
const { createSchemaV2 } = await import("../src/db/schema-v2.js");
const { probeUpgradeCapability } = await import("../src/upgrade/capability.js");
const { evaluateUpgradeSource } = await import("../src/upgrade/policy.js");
const { targetSchemaIdentity } = await import("../src/upgrade/v2.js");

function databasePath(t, label) {
  const root = mkdtempSync(join(tmpdir(), `zymail-capability-${label}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, "mail.db");
}

test("a reviewed older V2 database is directly migratable across several minors", (t) => {
  const path = databasePath(t, "v2");
  const db = createDatabase(path);
  try {
    createSchemaV2(db);
  } finally {
    db.close();
  }

  const result = probeUpgradeCapability({
    dbPath: path,
    targetSchema: targetSchemaIdentity(),
    runtimeVersion: "1.16.0",
    targetVersion: "1.20.0",
  });
  assert.equal(result.route, "direct");
  assert.equal(result.source_version, "1.16.0");
  assert.equal(result.source_epoch, 2);
});

test("a valid V1 database uses assisted migration instead of a bridge version", (t) => {
  const path = databasePath(t, "v1");
  const db = createDatabase(path);
  try {
    initLegacySchema(db);
  } finally {
    db.close();
  }

  const result = probeUpgradeCapability({
    dbPath: path,
    targetSchema: targetSchemaIdentity(),
    runtimeVersion: "1.18.0",
    targetVersion: "1.20.0",
  });
  assert.equal(result.route, "assisted_migration");
  assert.equal(result.source_version, "1.18.0");
  assert.equal(result.source_epoch, 1);
});

test("newer and unreadable databases are blocked", (t) => {
  const newer = databasePath(t, "newer");
  const db = createDatabase(newer);
  try {
    createSchemaV2(db);
    db.exec("PRAGMA user_version = 3");
  } finally {
    db.close();
  }
  assert.equal(probeUpgradeCapability({
    dbPath: newer,
    targetSchema: targetSchemaIdentity(),
    runtimeVersion: "1.18.0",
    targetVersion: "1.20.0",
  }).route, "blocked");

  const corrupt = databasePath(t, "corrupt");
  writeFileSync(corrupt, "not a sqlite database");
  const result = probeUpgradeCapability({
    dbPath: corrupt,
    targetSchema: targetSchemaIdentity(),
    runtimeVersion: "1.18.0",
    targetVersion: "1.20.0",
  });
  assert.equal(result.route, "blocked");
  assert.match(result.reason, /unreadable|integrity/i);
});

test("version distance alone does not reject an otherwise valid source", () => {
  const result = evaluateUpgradeSource({
    sourceVersion: "1.18.0",
    targetVersion: "1.20.0",
    sourceEpoch: 2,
    targetEpoch: 2,
  });
  assert.equal(result.ok, true);
  assert.equal(result.route, "v2-forward");
});
