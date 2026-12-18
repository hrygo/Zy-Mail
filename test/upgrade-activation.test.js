import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { clearJournalSidecars } from "../src/migration-v2/activate.js";
import { hashSourceValue, loadSourceCatalog } from "../src/upgrade/catalog.js";
import { createUpgradeJournal, readUpgradeJournal } from "../src/upgrade/journal.js";
import { commandFileHash as fileHash, withCandidateJob } from "./helpers/upgrade-command-fixture.js";

const read = path => JSON.parse(readFileSync(path, "utf8"));
// The public snapshot materializes the current reviewed in-window source.
const currentSourceVersion = loadSourceCatalog().releases.at(-1).version;
const currentSource = { sourceVersion: currentSourceVersion, variant: "fresh" };
const withCurrentJob = (callback, options = {}) => withCandidateJob(callback, { ...currentSource, ...options });
const journal = ctx => createUpgradeJournal({ input: ctx.input, policy: ctx.policy });
function ready(result) {
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.payload.status, "ready");
  return result.payload.data;
}
async function prepare(ctx) {
  const log = journal(ctx);
  log.begin("quiesced"); log.complete("quiesced");
  log.begin("backed_up");
  ready(ctx.run("prepare"));
  assert.equal(readUpgradeJournal({ home: ctx.paths.home, jobRoot: ctx.jobRoot }).journal.phase, "verified");
}
function switched(ctx) {
  const log = journal(ctx);
  log.begin("db_switched");
  ready(ctx.run("db-switch"));
  const record = read(join(ctx.jobRoot, "activation.json"));
  log.complete("db_switched", { database_identity: record.database_identity });
  return record;
}
function runtimeSwitched(ctx, { actual = true } = {}) {
  const log = journal(ctx);
  log.begin("runtime_switched");
  if (actual) {
    rmSync(join(ctx.appRoot, "current"), { force: true });
    symlinkSync(ctx.versionDir, join(ctx.appRoot, "current"), "junction");
  }
  log.complete("runtime_switched");
}
function accepted(ctx) {
  const log = journal(ctx);
  log.begin("accepted");
  ready(ctx.run("accept"));
  log.complete("accepted");
}

test("a candidate cannot switch the live DB without a persisted installation intent", async () => {
  await withCurrentJob(async ctx => {
    ready(ctx.run("prepare"));
    const before = fileHash(ctx.paths.db);
    const result = ctx.run("db-switch");
    assert.equal(result.payload.code, "UPGRADE_JOB_CONFLICT");
    assert.equal(fileHash(ctx.paths.db), before);
    assert.equal(existsSync(ctx.paths.activation_marker), false);
  });
});

test("db-switch replaces only the database while the old runtime and both write gates remain closed", async () => {
  await withCurrentJob(async ctx => {
    await prepare(ctx);
    const before = fileHash(ctx.paths.db);
    const record = switched(ctx);
    assert.notEqual(fileHash(ctx.paths.db), before);
    assert.equal(fileHash(ctx.paths.db), fileHash(join(ctx.jobRoot, "candidate.db")));
    assert.equal(read(join(ctx.appRoot, "current", "package.json")).version, currentSourceVersion);
    assert.equal(read(ctx.paths.activation_marker).status, "activated_readonly");
    assert.ok(existsSync(ctx.paths.maintenance_marker));
    const { verifyUpgradeDatabaseIdentity: verifyCandidateIdentity } = await import(
      pathToFileURL(join(ctx.runtimeRoot, "src", "upgrade", "database-identity.js")).href
    );
    assert.equal(verifyCandidateIdentity({ identity: record.database_identity,
      home: ctx.paths.home, dbPath: ctx.paths.db, jobId: basename(ctx.jobRoot),
      targetSchema: ctx.policy.target_schema }).ok, true);
  });
});

test("acceptance checks the actual current runtime rather than trusting journal completion", async () => {
  await withCurrentJob(async ctx => {
    await prepare(ctx); switched(ctx); runtimeSwitched(ctx, { actual: false });
    journal(ctx).begin("accepted");
    const result = ctx.run("accept");
    assert.equal(result.payload.code, "UPGRADE_BUILD_CONFLICT");
    assert.equal(read(ctx.paths.activation_marker).status, "activated_readonly");
    assert.ok(existsSync(ctx.paths.maintenance_marker));
  });
});

test("a verified target runtime can accept the active database but does not open writes", async () => {
  await withCurrentJob(async ctx => {
    await prepare(ctx); switched(ctx); runtimeSwitched(ctx); accepted(ctx);
    assert.equal(read(ctx.paths.activation_marker).status, "accepted");
    assert.equal(read(join(ctx.jobRoot, "accepted.json")).acceptance_hash,
      read(join(ctx.jobRoot, "acceptance.json")).acceptance_hash);
    assert.ok(existsSync(ctx.paths.maintenance_marker));
  });
});

test("open-writes requires the separate durable write-intent record before changing either gate", async () => {
  await withCurrentJob(async ctx => {
    await prepare(ctx); switched(ctx); runtimeSwitched(ctx); accepted(ctx);
    const blocked = ctx.run("open-writes");
    assert.equal(blocked.payload.code, "UPGRADE_RECOVERY_REQUIRED");
    assert.equal(read(ctx.paths.activation_marker).status, "accepted");
    assert.ok(existsSync(ctx.paths.maintenance_marker));
    const log = journal(ctx);
    log.begin("write_intent");
    assert.ok(existsSync(join(ctx.jobRoot, "write-intent.json")));
    ready(ctx.run("open-writes"));
    assert.equal(read(ctx.paths.activation_marker).status, "writes_enabled");
    assert.equal(existsSync(ctx.paths.maintenance_marker), false);
    log.complete("write_intent");
  });
});

test("repeating open-writes preserves post-upgrade data when the active file hash changes", async () => {
  await withCurrentJob(async ctx => {
    await prepare(ctx); switched(ctx); runtimeSwitched(ctx); accepted(ctx);
    const log = journal(ctx);
    log.begin("write_intent"); ready(ctx.run("open-writes")); log.complete("write_intent");
    const before = fileHash(ctx.paths.db);
    const db = createDatabase(ctx.paths.db);
    try { db.prepare("UPDATE emails SET subject='post-upgrade fixture' WHERE id=1").run(); }
    finally { db.close(); }
    assert.notEqual(fileHash(ctx.paths.db), before);
    const changed = fileHash(ctx.paths.db);
    const result = ctx.run("open-writes");
    ready(result);
    assert.equal(result.payload.data.already_open, true);
    assert.equal(fileHash(ctx.paths.db), changed);
  });
});

test("a changed candidate cannot be activated using an earlier successful acceptance", async () => {
  await withCurrentJob(async ctx => {
    await prepare(ctx);
    const before = fileHash(ctx.paths.db);
    writeFileSync(join(ctx.jobRoot, "candidate.db"), "private synthetic corrupt candidate");
    journal(ctx).begin("db_switched");
    const result = ctx.run("db-switch");
    assert.equal(result.payload.code, "UPGRADE_CANDIDATE_CONFLICT");
    assert.equal(fileHash(ctx.paths.db), before);
    assert.equal(existsSync(ctx.paths.activation_marker), false);
    assert.doesNotMatch(result.stdout, /private synthetic/);
  });
});

test("an active SQLite writer prevents database replacement before the activation marker is written", async () => {
  await withCurrentJob(async ctx => {
    await prepare(ctx);
    const before = fileHash(ctx.paths.db);
    const writer = createDatabase(ctx.paths.db);
    try {
      writer.exec("BEGIN IMMEDIATE");
      journal(ctx).begin("db_switched");
      const result = ctx.run("db-switch");
      assert.equal(result.payload.code, "UPGRADE_WRITER_ACTIVE");
      assert.equal(fileHash(ctx.paths.db), before);
      assert.equal(existsSync(ctx.paths.activation_marker), false);
      assert.ok(existsSync(ctx.paths.maintenance_marker));
    } finally { writer.exec("ROLLBACK"); writer.close(); }
  });
});

test("strict activation keeps committed WAL frames when an active reader prevents checkpointing", async () => {
  await withCurrentJob(async ctx => {
    const writer = createDatabase(ctx.paths.db);
    let reader;
    try {
      writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
      reader = createDatabase(ctx.paths.db, { readonly: true });
      reader.exec("BEGIN");
      const original = reader.prepare("SELECT subject FROM emails WHERE id=1").get().subject;
      writer.prepare("UPDATE emails SET subject=? WHERE id=1").run(`${original} committed WAL fixture`);
      const wal = `${ctx.paths.db}-wal`;
      const before = fileHash(wal);
      assert.throws(() => clearJournalSidecars(ctx.paths.db, { strict: true }),
        error => error.code === "MIGRATION_LOCKED" || [5, 6].includes(error.errcode));
      assert.equal(fileHash(wal), before);
      assert.equal(reader.prepare("SELECT subject FROM emails WHERE id=1").get().subject, original);
      assert.equal(writer.prepare("SELECT subject FROM emails WHERE id=1").get().subject,
        `${original} committed WAL fixture`);
    } finally { reader?.exec("ROLLBACK"); reader?.close(); writer.close(); }
  });
});

test("a self-consistent journal with the wrong verified acceptance cannot authorize a database swap", async () => {
  await withCurrentJob(async ctx => {
    await prepare(ctx);
    const before = fileHash(ctx.paths.db);
    journal(ctx).begin("db_switched");
    const path = join(ctx.jobRoot, "journal.json");
    const { checksum, ...body } = read(path);
    body.history.find(event => event.kind === "complete" && event.phase === "verified")
      .evidence.acceptance_hash = `sha256:${"0".repeat(64)}`;
    writeFileSync(path, JSON.stringify({ ...body, checksum: hashSourceValue(body) }));
    assert.ok(readUpgradeJournal({ home: ctx.paths.home, jobRoot: ctx.jobRoot }).journal);
    const result = ctx.run("db-switch");
    assert.equal(result.payload.code, "UPGRADE_JOB_CONFLICT");
    assert.equal(fileHash(ctx.paths.db), before);
    assert.equal(existsSync(ctx.paths.activation_marker), false);
  });
});

test("a fresh installation runs all candidate phases without an old database or runtime", async () => {
  await withCurrentJob(async ctx => {
    assert.equal(existsSync(ctx.paths.db), false);
    await prepare(ctx); switched(ctx); runtimeSwitched(ctx); accepted(ctx);
    const log = journal(ctx);
    log.begin("write_intent"); ready(ctx.run("open-writes")); log.complete("write_intent");
    assert.equal(read(ctx.paths.activation_marker).status, "writes_enabled");
    assert.equal(existsSync(ctx.paths.maintenance_marker), false);
  }, { fresh: true });
});

test("a healthy V2 source is closed and accepted without replacing its database file", async () => {
  await withCurrentJob(async ctx => {
    await prepare(ctx);
    assert.equal(read(join(ctx.jobRoot, "prepared.json")).needs_swap, false);
    const before = statSync(ctx.paths.db).ino;
    switched(ctx);
    assert.equal(statSync(ctx.paths.db).ino, before);
    runtimeSwitched(ctx); accepted(ctx);
    const log = journal(ctx);
    log.begin("write_intent"); ready(ctx.run("open-writes"));
    assert.equal(statSync(ctx.paths.db).ino, before);
  }, {
    prepareSource: async ({ dbPath, runtimeDir, candidateRuntimeDir }) => {
      // Seeded native fixtures have unbuilt derived terms and may retain the
      // optional retired FTS. Model a user who already maintained these using
      // the released index builder; target code never builds this baseline.
      const db = createDatabase(dbPath);
      try {
        for (const row of db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all()) {
          if (/^(knowledge|evidence)_fts_(ai|ad|au|insert|update|delete)$/.test(row.name)) {
            db.exec(`DROP TRIGGER "${row.name}"`);
          }
        }
        for (const name of ["knowledge_fts", "evidence_fts"]) db.exec(`DROP TABLE IF EXISTS "${name}"`);
        const { buildKnowledgeIndex } = await import(pathToFileURL(join(runtimeDir, "src/migration-v2/index.js")));
        buildKnowledgeIndex({ db });
        // This case is about a source that owes nothing but a file swap: it
        // already carries the candidate epoch's increments, so activation must
        // leave the inode alone.
        const { runV2Migrations } = await import(pathToFileURL(join(candidateRuntimeDir, "src/upgrade/v2.js")).href);
        runV2Migrations(db, { appVersion: currentSourceVersion });
      } finally { db.close(); }
    },
  });
});
