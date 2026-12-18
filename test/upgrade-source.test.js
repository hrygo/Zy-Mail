import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { readSchemaState } from "../src/db/schema-v2.js";
import { runMigrations } from "../src/db/migrations/runner.js";
import { createSearchIndexSchema } from "../src/db/index.js";
import { generateSupportedUpgradeSources } from "../src/db/migrations/supported-upgrade-sources.js";
import { loadSourceCatalog } from "../src/upgrade/catalog.js";
import { makeUpgradePolicy } from "../src/upgrade/policy.js";
import { detectUpgradeSource } from "../src/upgrade/source.js";
import { historicalUpgradeRelease, historicalUpgradeSkipReason } from "./helpers/historical-upgrade-release.js";
import { withUpgradeSource } from "./helpers/upgrade-source-fixtures.js";

const skip = historicalUpgradeSkipReason();
let historicalContext;
function historical() {
  if (historicalContext) return historicalContext;
  const { catalog } = historicalUpgradeRelease();
  const target = catalog.profiles.find((row) => row.id === catalog.releases.find((row) => row.version === "1.18.1").profile_id);
  const policy = makeUpgradePolicy({ targetVersion: "1.18.2", catalog,
    targetSchema: { epoch: 2, migration_head: target.migrations.at(-1).id, schema_hash: target.core_schema_hash },
    migrationBundleHash: `sha256:${"a".repeat(64)}` });
  historicalContext = { catalog, policy };
  return historicalContext;
}

function directoryDigest(root) {
  const rows = [];
  function visit(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) visit(p);
      else if (entry.isFile()) rows.push([relative(root, p), createHash("sha256").update(readFileSync(p)).digest("hex")]);
    }
  }
  visit(root);
  return rows;
}
function wrapper(context, version) {
  const p = join(context.jobRoot, "wrapper");
  mkdirSync(p, { recursive: true });
  writeFileSync(join(p, "package.json"), JSON.stringify({ name: "zy-mail", version }));
  return p;
}
function edit(dbPath, sql) {
  const db = createDatabase(dbPath);
  try { db.exec(sql); } finally { db.close(); }
}
async function readonly(context, args, expected) {
  const { policy, catalog } = historical();
  const sourceDirectories = [...new Set([context.home, dirname(context.dbPath)])];
  const before = sourceDirectories.map(directoryDigest);
  const result = await detectUpgradeSource({ dbPath: context.dbPath, policy, catalog, ...args });
  assert.equal(result.route, expected.route);
  if (expected.version) assert.equal(result.version, expected.version);
  assert.deepEqual(sourceDirectories.map(directoryDigest), before, "source DB, sidecars and resources must remain byte-identical");
  return result;
}

test("known V1 sources are read-only and use their native database identity", { skip }, async () => {
  const { catalog, policy } = historical();
  await withUpgradeSource({ catalog, version: "1.17.0" }, async (ctx) => {
    const result = await readonly(ctx, { runtimeDir: ctx.runtimeDir }, { version: "1.17.0", route: "legacy-to-v2" });
    assert.equal(result.epoch, 1);
    assert.ok(result.schema_hash);
    assert.ok(result.runtime.package_sha256);
  });
});

test("version distance does not require archive installation when the source is directly readable", { skip }, async () => {
  const { catalog, policy } = historical();
  const newerPolicy = makeUpgradePolicy({ targetVersion: "1.19.6", catalog,
    targetSchema: policy.target_schema, migrationBundleHash: policy.migration_bundle_hash });
  await withUpgradeSource({ catalog, version: "1.17.14" }, async (ctx) => {
    const input = { dbPath: ctx.dbPath, runtimeDir: ctx.runtimeDir, policy: newerPolicy, catalog };
    const direct = await readonly(ctx, input, { version: "1.17.14", route: "legacy-to-v2" });
    assert.equal(direct.epoch, 1);
    const result = await readonly(ctx, { ...input, archiveOldData: true },
      { version: "1.17.14", route: "archive-and-install" });
    assert.equal(result.epoch, 1);
    await assert.rejects(() => detectUpgradeSource({ ...input, runtimeDir: null, archiveOldData: true }),
      { code: "UPGRADE_SOURCE_UNSUPPORTED" });
  });
});

test("installed runtime identity is checked against the entry file and returns only identity fields", { skip }, async () => {
  const { catalog, policy } = historical();
  await withUpgradeSource({ catalog, version: "1.17.14" }, async (ctx) => {
    const markerPath = join(ctx.runtimeDir, ".runtime-identity.json");
    const identity = { schema_version: 1, version: "1.17.14", package_sha256: `sha256:${"a".repeat(64)}`,
      entry_sha256: `sha256:${createHash("sha256").update(readFileSync(join(ctx.runtimeDir, "bin/zy-mail.js"))).digest("hex")}`,
      unrelated_secret: "synthetic-unrelated-value" };
    writeFileSync(markerPath, JSON.stringify(identity));
    const result = await readonly(ctx, { runtimeDir: ctx.runtimeDir }, { version: "1.17.14", route: "legacy-to-v2" });
    assert.equal(result.runtime.package_sha256, identity.package_sha256);
    assert.equal(result.runtime.unrelated_secret, undefined);
    writeFileSync(markerPath, JSON.stringify({ ...identity, entry_sha256: `sha256:${"b".repeat(64)}` }));
    await assert.rejects(() => detectUpgradeSource({ dbPath: ctx.dbPath, runtimeDir: ctx.runtimeDir, policy, catalog }),
      { code: "UPGRADE_SOURCE_CONFLICT" });
  });
});

test("missing runtime is resolved from the actual historical ledger, never from the target", { skip }, async () => {
  const { catalog, policy } = historical();
  await withUpgradeSource({ catalog, version: "1.17.14" }, (ctx) =>
    readonly(ctx, {}, { version: "1.17.14", route: "legacy-to-v2" }));
});

test("new wrapper over V1 still resolves the database's source identity", { skip }, async () => {
  const { catalog, policy } = historical();
  await withUpgradeSource({ catalog, version: "1.17.0" }, async (ctx) => {
    const runtimeDir = wrapper(ctx, "1.18.2");
    await readonly(ctx, { runtimeDir }, { version: "1.17.0", route: "legacy-to-v2" });
    const futurePolicy = makeUpgradePolicy({ targetVersion: "1.19.0", catalog, targetSchema: policy.target_schema,
      migrationBundleHash: policy.migration_bundle_hash });
    await readonly(ctx, {
      dbPath: ctx.dbPath, runtimeDir: wrapper(ctx, "1.19.0"), policy: futurePolicy, catalog,
    }, { version: "1.17.0", route: "legacy-to-v2" });
  });
});

test("normal older app_version records do not conflict with a verified later runtime", { skip }, async () => {
  const { catalog, policy } = historical();
  await withUpgradeSource({ catalog, version: "1.17.14" }, async (ctx) => {
    edit(ctx.dbPath, "UPDATE schema_migrations SET app_version='1.15.21'");
    await readonly(ctx, { runtimeDir: ctx.runtimeDir }, { version: "1.17.14", route: "legacy-to-v2" });
  });
});

test("reviewed published legacy checksums are accepted without changing the source ledger", { skip }, async () => {
  const { catalog, policy } = historical();
  await withUpgradeSource({ catalog, version: "1.17.14" }, async (ctx) => {
    edit(ctx.dbPath, "UPDATE schema_migrations SET checksum='sha256:a57fa24f0791dfa22150edeb0933a0b6bab74c85bdd40694501ccdb45dea0116' WHERE id='001-core-schema'");
    await readonly(ctx, { runtimeDir: ctx.runtimeDir }, { version: "1.17.14", route: "legacy-to-v2" });
  });
});

test("candidate-written app_version is excluded from historical source evidence", { skip }, async () => {
  const { catalog, policy } = historical();
  await withUpgradeSource({ catalog, version: "1.17.14" }, async (ctx) => {
    edit(ctx.dbPath, `UPDATE schema_migrations SET app_version='${policy.target_version}'`);
    await readonly(ctx, { runtimeDir: ctx.runtimeDir }, { version: "1.17.14", route: "legacy-to-v2" });
    await assert.rejects(() => detectUpgradeSource({ dbPath: ctx.dbPath, policy, catalog }),
      { code: "UPGRADE_SOURCE_IDENTITY_REQUIRED" });
  });
});

test("the current package can reinstall before its own release is added to the historical catalog", { skip }, async () => {
  const { catalog, policy } = historical();
  await withUpgradeSource({ catalog, version: "1.18.1" }, async (ctx) => {
    const runtimeDir = wrapper(ctx, policy.target_version);
    edit(ctx.dbPath, `UPDATE schema_migrations SET app_version='${policy.target_version}'`);
    const packageHash = `sha256:${createHash("sha256").update(readFileSync(join(runtimeDir, "package.json"))).digest("hex")}`;
    await readonly(ctx, { runtimeDir, targetBuild: { package_sha256: packageHash } },
      { version: policy.target_version, route: "reinstall" });
  });
});

test("the compiled V2 prefix can identify current-package repair beyond historical profiles", { skip }, async () => {
  const { catalog, policy } = historical();
  await withUpgradeSource({ catalog, version: "1.18.1" }, async (ctx) => {
    const historical = structuredClone(catalog);
    for (const profile of historical.profiles.filter((row) => row.epoch === 2)) {
      profile.core_schema_hash = `sha256:${"f".repeat(64)}`;
    }
    const currentPolicy = makeUpgradePolicy({ targetVersion: policy.target_version, catalog: historical,
      targetSchema: policy.target_schema, migrationBundleHash: policy.migration_bundle_hash });
    const runtimeDir = wrapper(ctx, currentPolicy.target_version);
    const packageHash = `sha256:${createHash("sha256").update(readFileSync(join(runtimeDir, "package.json"))).digest("hex")}`;
    const result = await readonly(ctx, { runtimeDir, catalog: historical, policy: currentPolicy,
      targetBuild: { package_sha256: packageHash } }, { version: currentPolicy.target_version, route: "reinstall" });
    assert.equal(result.profile_id, "compiled-v2-prefix");
  });
});

test("already-migrated 1.17 data moves forward without importing a backup", { skip }, async () => {
  const { catalog, policy } = historical();
  await withUpgradeSource({ catalog, version: "1.17.0", variant: "migrated" }, (ctx) =>
    readonly(ctx, { runtimeDir: ctx.runtimeDir }, { version: "1.17.0", route: "v2-forward" }));
});

test("same-version same-package only reinstalls when the actual database is current", { skip }, async () => {
  const { catalog, policy } = historical();
  await withUpgradeSource({ catalog, version: "1.18.1" }, async (ctx) => {
    const localPolicy = makeUpgradePolicy({ targetVersion: "1.18.1", catalog, targetSchema: policy.target_schema,
      migrationBundleHash: policy.migration_bundle_hash });
    const packageHash = `sha256:${createHash("sha256").update(readFileSync(join(ctx.runtimeDir, "package.json"))).digest("hex")}`;
    const source = await detectUpgradeSource({ dbPath: ctx.dbPath, runtimeDir: ctx.runtimeDir,
      policy: localPolicy, catalog, targetBuild: { package_sha256: packageHash } });
    assert.equal(source.route, "reinstall");
    await assert.rejects(() => detectUpgradeSource({ dbPath: ctx.dbPath, runtimeDir: ctx.runtimeDir,
      policy: localPolicy, catalog, targetBuild: { package_sha256: `sha256:${"b".repeat(64)}` } }),
    { code: "UPGRADE_BUILD_CONFLICT" });
  });
});

test("an npm install prefix resolves the product manifest beneath its wrapper", { skip }, async () => {
  const { catalog, policy } = historical();
  await withUpgradeSource({ catalog, version: "1.17.0" }, async (ctx) => {
    // A staged version directory is an npm install prefix: the top-level
    // package.json is the installer-generated wrapper without a version.
    // Inspection must read node_modules/zymail/package.json instead of
    // mistaking the wrapper for the runtime identity (reinstall would
    // otherwise fail with UPGRADE_SOURCE_UNSUPPORTED).
    const staged = join(ctx.jobRoot, "staged-1.18.2");
    mkdirSync(join(staged, "node_modules", "zymail"), { recursive: true });
    writeFileSync(join(staged, "package.json"),
      JSON.stringify({ dependencies: { zymail: "file:./nowhere.tgz" } }));
    writeFileSync(join(staged, "node_modules", "zymail", "package.json"),
      JSON.stringify({ name: "zymail", version: policy.target_version }));
    // 1.17.0 data under the target wrapper still resolves the old route
    // from the database, proving the wrapper version was read correctly
    // (a wrapper mistaken for the runtime would fail version parsing).
    const result = await readonly(ctx, { runtimeDir: staged },
      { version: "1.17.0", route: "legacy-to-v2" });
    assert.equal(result.runtime.version, policy.target_version);
  });
});

test("unknown identity, checksum, structure, runtime mismatch and future epoch fail without writes", { skip }, async () => {
  const { catalog, policy } = historical();
  const cases = [
    ["UPDATE schema_migrations SET app_version='unknown'", {}, "UPGRADE_SOURCE_IDENTITY_REQUIRED"],
    ["UPDATE schema_migrations SET checksum='sha256:invalid' WHERE rowid=1", {}, "UPGRADE_SOURCE_CONFLICT"],
    ["ALTER TABLE emails ADD COLUMN unexpected TEXT", {}, "UPGRADE_SOURCE_CONFLICT"],
    ["UPDATE schema_migrations SET app_version='1.18.1'", { runtime: true }, "UPGRADE_SOURCE_CONFLICT"],
    ["PRAGMA user_version=3", {}, "UPGRADE_SCHEMA_NEWER"],
    ["PRAGMA user_version=2", {}, "UPGRADE_SOURCE_CONFLICT"],
    ["PRAGMA user_version=1", {}, "UPGRADE_SOURCE_CONFLICT"],
  ];
  for (const [sql, options, code] of cases) {
    await withUpgradeSource({ catalog, version: "1.17.0" }, async (ctx) => {
      edit(ctx.dbPath, sql);
      const before = directoryDigest(ctx.home);
      await assert.rejects(() => detectUpgradeSource({ dbPath: ctx.dbPath, policy, catalog,
        ...(options.runtime ? { runtimeDir: ctx.runtimeDir } : {}) }), { code });
      assert.deepEqual(directoryDigest(ctx.home), before);
    });
  }
});

test("marker identity is cross-checked and a damaged marker cannot be ignored", { skip }, async () => {
  const { catalog, policy } = historical();
  await withUpgradeSource({ catalog, version: "1.17.0" }, async (ctx) => {
    const markerPath = join(ctx.home, "upgrade-marker.json");
    writeFileSync(markerPath, JSON.stringify({ runtime: { version: "1.18.1" } }));
    await assert.rejects(() => detectUpgradeSource({ dbPath: ctx.dbPath, runtimeDir: ctx.runtimeDir,
      markerPath, policy, catalog }), { code: "UPGRADE_SOURCE_CONFLICT" });
    writeFileSync(markerPath, "{damaged");
    await assert.rejects(() => detectUpgradeSource({ dbPath: ctx.dbPath, markerPath, policy, catalog }),
      { code: "UPGRADE_RECOVERY_REQUIRED" });
  });
});

test("a lawful optional mail index is separate from the reviewed business schema", { skip }, async () => {
  const { catalog, policy } = historical();
  await withUpgradeSource({ catalog, version: "1.18.1" }, async (ctx) => {
    const db = createDatabase(ctx.dbPath);
    try { createSearchIndexSchema(db); } finally { db.close(); }
    await readonly(ctx, { runtimeDir: ctx.runtimeDir }, { version: "1.18.1", route: "v2-forward" });
  });
});

test("same-build V2 with retired knowledge indexes still needs candidate cleanup", { skip }, async () => {
  const { catalog, policy } = historical();
  await withUpgradeSource({ catalog, version: "1.18.1" }, async (ctx) => {
    edit(ctx.dbPath, "CREATE VIRTUAL TABLE knowledge_fts USING fts5(body)");
    const localPolicy = makeUpgradePolicy({ targetVersion: "1.18.1", catalog,
      targetSchema: policy.target_schema, migrationBundleHash: policy.migration_bundle_hash });
    const packageHash = `sha256:${createHash("sha256").update(readFileSync(join(ctx.runtimeDir, "package.json"))).digest("hex")}`;
    await readonly(ctx, { runtimeDir: ctx.runtimeDir, policy: localPolicy,
      targetBuild: { package_sha256: packageHash } }, { version: "1.18.1", route: "v2-forward" });
  });
});

test("arbitrary tables cannot masquerade as optional derived indexes", { skip }, async () => {
  const { catalog, policy } = historical();
  for (const name of ["knowledge_fts_custom", "evidence_fts", "emails_fts_data"]) {
    await withUpgradeSource({ catalog, version: "1.17.0" }, async (ctx) => {
      edit(ctx.dbPath, `CREATE TABLE ${name} (id INTEGER)`);
      await assert.rejects(() => detectUpgradeSource({ dbPath: ctx.dbPath, runtimeDir: ctx.runtimeDir, policy, catalog }),
        { code: "UPGRADE_SOURCE_CONFLICT" });
    });
  }
});

test("runtime package conflicts are rejected even when the database is absent", { skip }, async () => {
  const { catalog, policy } = historical();
  await withUpgradeSource({ catalog, version: "1.18.1" }, async (ctx) => {
    const localPolicy = makeUpgradePolicy({ targetVersion: "1.18.1", catalog, targetSchema: policy.target_schema,
      migrationBundleHash: policy.migration_bundle_hash });
    await assert.rejects(() => detectUpgradeSource({ dbPath: join(ctx.home, "absent.db"), runtimeDir: ctx.runtimeDir,
      policy: localPolicy, catalog, targetBuild: { package_sha256: `sha256:${"b".repeat(64)}` } }),
    { code: "UPGRADE_BUILD_CONFLICT" });
  });
});

test("version distance is not rejected but a target older than the active runtime is", { skip }, async () => {
  const { catalog, policy } = historical();
  await withUpgradeSource({ catalog, version: "1.17.0" }, async (ctx) => {
    await readonly(ctx, { runtimeDir: ctx.runtimeDir, policy, catalog },
      { version: "1.17.0", route: "legacy-to-v2" });
    await assert.rejects(() => detectUpgradeSource({ dbPath: join(ctx.home, "absent.db"),
      runtimeDir: wrapper(ctx, "1.19.0"), policy, catalog }), { code: "UPGRADE_TARGET_OLDER" });
    await assert.rejects(() => detectUpgradeSource({ dbPath: ctx.dbPath,
      runtimeDir: wrapper(ctx, "1.19.0"), policy, catalog }), { code: "UPGRADE_TARGET_OLDER" });
  });
});

test("an unfinished maintenance marker requires recovery before another upgrade", { skip }, async () => {
  const { catalog, policy } = historical();
  await withUpgradeSource({ catalog, version: "1.17.0" }, async (ctx) => {
    const markerPath = join(ctx.home, "migration-marker.json");
    writeFileSync(markerPath, JSON.stringify({ status: "activating", database_path: ctx.dbPath }));
    await assert.rejects(() => detectUpgradeSource({ dbPath: ctx.dbPath, runtimeDir: ctx.runtimeDir, markerPath, policy, catalog }),
      { code: "UPGRADE_RECOVERY_REQUIRED" });
  });
});

test("unknown nonempty databases and future epochs cannot be initialized by runtime", async () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-unknown-db-"));
  try {
    for (const future of [false, true]) {
      const db = createDatabase(join(root, future ? "future.db" : "stranger.db"));
      try {
        db.exec("CREATE TABLE another_application (id INTEGER PRIMARY KEY)");
        if (future) db.exec("PRAGMA user_version=3");
        assert.equal(readSchemaState(db).state, future ? "future" : "unknown");
        assert.throws(() => runMigrations(db), { code: future ? "UPGRADE_SCHEMA_NEWER" : "UPGRADE_SOURCE_CONFLICT" });
        assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='knowledge_entries'").get().n, 0);
      } finally { db.close(); }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("only a missing or genuinely empty database is fresh; detection never creates a missing file", async () => {
  const catalog = loadSourceCatalog();
  const policy = generateSupportedUpgradeSources();
  const root = mkdtempSync(join(tmpdir(), "zymail-empty-source-"));
  try {
    const absent = join(root, "absent.db");
    assert.equal((await detectUpgradeSource({ dbPath: absent, policy, catalog })).route, "fresh");
    assert.equal(existsSync(absent), false);
    const path = join(root, "empty.db");
    createDatabase(path).close();
    const before = directoryDigest(root);
    assert.equal((await detectUpgradeSource({ dbPath: path, policy, catalog })).route, "fresh");
    assert.deepEqual(directoryDigest(root), before);
    edit(path, "CREATE TABLE strangers (id INTEGER)");
    await assert.rejects(() => detectUpgradeSource({ dbPath: path, policy, catalog }), { code: "UPGRADE_SOURCE_CONFLICT" });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
