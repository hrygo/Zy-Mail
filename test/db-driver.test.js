import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const isolatedHome = mkdtempSync(join(tmpdir(), "zymail-db-driver-home-"));
const originalEnv = {
  HOME: process.env.HOME,
  ZYMAIL_HOME: process.env.ZYMAIL_HOME,
  XDG_DATA_HOME: process.env.XDG_DATA_HOME,
};
process.env.HOME = isolatedHome;
process.env.ZYMAIL_HOME = isolatedHome;
process.env.XDG_DATA_HOME = isolatedHome;

const { createDatabase } = await import("../src/db/driver.js");
const { clearMigrationMarker, closeDb, getDb, initSchema, LEVEL_SUBQUERY, writeMigrationMarker } = await import("../src/db/index.js");
const { openReadOnlyDb } = await import("../src/db/read-only.js");
const { getDB: openSyncContactsDb } = await import("../scripts/pipeline/sync-contacts.js");

test.after(() => {
  closeDb();
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(isolatedHome, { recursive: true, force: true });
});

test("named parameters bind by name, in any key order, and reject unknown keys", (t) => {
  const db = createDatabase(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE t (a TEXT, b TEXT, c INTEGER)");
  const sql = "INSERT INTO t (a, b, c) VALUES (@a, @b, @c)";

  // Order in the object is irrelevant; binding is by name, not position.
  db.prepare(sql).run({ c: 3, a: "first", b: "second" });
  assert.deepEqual({ ...db.prepare("SELECT * FROM t").get() }, { a: "first", b: "second", c: 3 });

  // A key the statement never mentions is a mistake worth hearing about,
  // rather than a silently ignored extra.
  assert.throws(() => db.prepare(sql).run({ a: "x", b: "y", c: 1, unused: true }), /Unknown named parameter/u);
});

/**
 * A guard against a trap this driver inherits from `node:sqlite`.
 *
 * Passing a *function* to `run()` does not invoke it. The values are not
 * computed, no error is raised, and every named parameter binds as NULL — a
 * silent write of the wrong data. It cost real time to diagnose once already,
 * because the first symptom appears far from the cause: a BEFORE INSERT
 * trigger deep in a migration fires with empty NEW values and reports a
 * constraint violation about data the caller never passed.
 */
test("passing a function to run() binds NULL rather than calling it", (t) => {
  const db = createDatabase(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE t (a TEXT, b TEXT)");
  const sql = "INSERT INTO t (a, b) VALUES (@a, @b)";
  const value = { a: "first", b: "second" };

  db.prepare(sql).run(() => value);
  assert.deepEqual(
    { ...db.prepare("SELECT * FROM t").get() },
    { a: null, b: null },
    "node:sqlite does not evaluate a function passed to run(); it binds NULL",
  );
});

test("writeBlockReason skips pure SELECT queries and checks each write inside a transaction", (t) => {
  let blocked = null;
  let checks = 0;
  const db = createDatabase(":memory:", {
    writeBlockReason: () => {
      checks += 1;
      return blocked;
    },
  });
  t.after(() => db.close());

  db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT)");
  checks = 0;

  // The transaction and each write see maintenance markers as they appear.
  const insert = db.prepare("INSERT INTO items (val) VALUES (?)");
  db.transaction(() => {
    for (let i = 0; i < 100; i += 1) insert.run(`v${i}`);
  })();
  assert.equal(checks, 101);

  // Pure single-statement SELECT queries trigger zero write-gate checks.
  checks = 0;
  for (let i = 0; i < 100; i += 1) {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM items").get().n, 100);
  }
  assert.equal(checks, 0);

  // Toggling the gate immediately blocks pre-prepared writes and transactions.
  blocked = "UPGRADE_MAINTENANCE";
  assert.throws(() => insert.run("blocked"), /readonly|read-only/i);
  assert.throws(() => db.transaction(() => insert.run("blocked"))(), /readonly|read-only/i);
  assert.throws(() => db.exec("PRAGMA query_only = OFF"), /UPGRADE_MAINTENANCE/i);
  assert.throws(() => db.prepare("EXPLAIN PRAGMA query_only = OFF"), { code: "UPGRADE_MAINTENANCE" });
  assert.equal(db.writesBlockedBy, "UPGRADE_MAINTENANCE");

  // Clearing the gate immediately resumes writes on the same prepared statement.
  blocked = null;
  insert.run("resumed");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM items").get().n, 101);
});

test("a maintenance marker published inside a transaction blocks an already prepared write", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zymail-tx-maintenance-"));
  t.after(() => {
    closeDb();
    clearMigrationMarker();
    rmSync(dir, { recursive: true, force: true });
  });
  const db = getDb(join(dir, "test.db"));
  db.exec("CREATE TABLE items (name TEXT)");
  const insert = db.prepare("INSERT INTO items VALUES (?)");

  assert.throws(() => db.transaction(() => {
    insert.run("rolled back");
    writeMigrationMarker({ status: "activating", phase: "cutover" });
    insert.run("blocked");
  })(), { code: "MIGRATION_MARKER_ACTIVATING", errcode: 8 });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM items").get().n, 0);
});

test("a prepared writing iterator checks the maintenance fence before it steps", (t) => {
  let blocked = null;
  const db = createDatabase(":memory:", { writeBlockReason: () => blocked });
  t.after(() => db.close());
  db.exec("CREATE TABLE items (name TEXT)");
  const insert = db.prepare("INSERT INTO items VALUES (?) RETURNING name");
  const rows = insert.iterate("blocked");

  blocked = "UPGRADE_MAINTENANCE";
  try {
    assert.throws(() => rows.next(), { code: "UPGRADE_MAINTENANCE", errcode: 8 });
  } finally {
    rows.return();
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM items").get().n, 0);
});

test("getDb, openReadOnlyDb, and sync-contacts getDB configure recommended WAL performance PRAGMAs", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zymail-pragma-"));
  const dbPath = join(dir, "test.db");
  let ro = null;
  let contactsDb = null;
  t.after(() => {
    try { ro?.close(); } catch {}
    try { contactsDb?.close(); } catch {}
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  });

  const rw = getDb(dbPath, { ignoreMigrationMarker: true });
  initSchema(rw);
  assert.equal(String(rw.prepare("PRAGMA journal_mode").get().journal_mode).toLowerCase(), "wal");
  assert.equal(rw.prepare("PRAGMA synchronous").get().synchronous, 1);
  assert.equal(rw.prepare("PRAGMA temp_store").get().temp_store, 2);
  assert.equal(rw.prepare("PRAGMA cache_size").get().cache_size, -16000);

  ro = openReadOnlyDb(dbPath);
  assert.equal(ro.prepare("PRAGMA temp_store").get().temp_store, 2);
  assert.equal(ro.prepare("PRAGMA cache_size").get().cache_size, -16000);

  contactsDb = openSyncContactsDb(dbPath);
  assert.equal(String(contactsDb.prepare("PRAGMA journal_mode").get().journal_mode).toLowerCase(), "wal");
  assert.equal(contactsDb.prepare("PRAGMA synchronous").get().synchronous, 1);
  assert.equal(contactsDb.prepare("PRAGMA temp_store").get().temp_store, 2);
  assert.equal(contactsDb.prepare("PRAGMA cache_size").get().cache_size, -16000);
});

test("getDb does not force synchronous = NORMAL on non-WAL :memory: databases", (t) => {
  t.after(() => closeDb());
  const mem = getDb(":memory:");
  assert.notEqual(String(mem.prepare("PRAGMA journal_mode").get().journal_mode).toLowerCase(), "wal");
  assert.notEqual(mem.prepare("PRAGMA synchronous").get().synchronous, 1);
  assert.equal(mem.prepare("PRAGMA temp_store").get().temp_store, 2);
  assert.equal(mem.prepare("PRAGMA cache_size").get().cache_size, -16000);
});

test("getDb applies read-safe PRAGMAs when maintenance marker blocks business writes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zymail-pragma-blocked-"));
  const dbPath = join(dir, "blocked.db");
  t.after(() => {
    closeDb();
    clearMigrationMarker();
    rmSync(dir, { recursive: true, force: true });
  });

  // First initialize schema cleanly while writes are open.
  const rw = getDb(dbPath);
  initSchema(rw);
  closeDb();

  // Write an active migration marker in isolated ZYMAIL_HOME.
  writeMigrationMarker({ status: "activating", phase: "cutover" });

  // Reopening under maintenance block must succeed readonly without write-lock errors,
  // apply temp_store/cache_size, and reject business writes.
  const blocked = getDb(dbPath);
  assert.equal(blocked.prepare("PRAGMA temp_store").get().temp_store, 2);
  assert.equal(blocked.prepare("PRAGMA cache_size").get().cache_size, -16000);
  assert.throws(
    () => blocked.prepare("INSERT INTO webui_meta (key, value) VALUES (?, ?)").run("blocked", "1"),
    (err) => err?.code === "MIGRATION_MARKER_ACTIVATING" || /read-?only|MIGRATION_MARKER/i.test(err?.message || ""),
  );
});

test("LEVEL_SUBQUERY uses idx_classifications_effective without temp B-tree sorting", (t) => {
  const db = createDatabase(":memory:");
  t.after(() => db.close());
  initSchema(db);
  const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT e.id, c.level FROM emails e LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id ORDER BY e.date DESC LIMIT 50`).all();
  const details = plan.map((row) => String(row.detail || ""));
  assert.ok(details.some((line) => line.includes("idx_classifications_effective")), details.join("\n"));
  assert.equal(details.some((line) => /USE TEMP B-TREE/i.test(line)), false, details.join("\n"));
});
