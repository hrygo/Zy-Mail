import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

function isolatedScenario(body) {
  const root = mkdtempSync(join(tmpdir(), "zymail-write-gate-"));
  for (const dir of ["home", "app", "cache"]) mkdirSync(join(root, dir));
  writeFileSync(join(root, "app", "config.toml"), '[credentials]\nmethod="env"\n');
  const script = `
    import assert from "node:assert/strict";
    import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    const { getDb, closeDb, writeMigrationMarker } = await import(${JSON.stringify(new URL("../src/db/index.js", import.meta.url).href)});
    const { paths } = await import(${JSON.stringify(new URL("../src/paths.js", import.meta.url).href)});
    const gate = join(paths.data, "upgrade", "maintenance.json");
    const closeGate = (text = JSON.stringify({phase:"quiesced",parent_pid:2147483647})) => {
      mkdirSync(join(paths.data,"upgrade"),{recursive:true}); writeFileSync(gate,text);
    };
    const original = getDb();
    original.exec("CREATE TABLE gate_test (id INTEGER PRIMARY KEY, value TEXT)");
    original.prepare("INSERT INTO gate_test VALUES(1,'source')").run();
    try { ${body} } finally { closeDb(); }
  `;
  try {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8", env: {
        PATH: process.env.PATH, HOME: join(root, "home"), ZYMAIL_HOME: join(root, "app"),
        npm_config_cache: join(root, "cache"), NODE_ENV: "test",
        ...(process.env.NODE_OPTIONS ? { NODE_OPTIONS: process.env.NODE_OPTIONS } : {}),
        ...(process.env.UPGRADE_TEST_ROOT ? { UPGRADE_TEST_ROOT: process.env.UPGRADE_TEST_ROOT } : {}),
      },
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("a persistent upgrade gate closes new business connections even after the installer dies", () => {
  isolatedScenario(`
    closeDb(); closeGate();
    const db = getDb();
    assert.equal(db.writesBlockedBy,"UPGRADE_MAINTENANCE");
    assert.equal(db.prepare("SELECT count(*) AS n FROM gate_test").get().n,1);
    assert.throws(()=>db.prepare("INSERT INTO gate_test VALUES(2,'blocked')").run(),/readonly|read-only/i);
  `);
});

test("cached connections and already prepared writes observe a gate created after they opened", () => {
  isolatedScenario(`
    const insert = original.prepare("INSERT INTO gate_test VALUES(2,'blocked')");
    const returning = original.prepare("UPDATE gate_test SET value='blocked' RETURNING value");
    closeGate();
    assert.throws(()=>insert.run(),/readonly|read-only/i);
    assert.throws(()=>returning.get(),/readonly|read-only/i);
    assert.throws(()=>returning.all(),/readonly|read-only/i);
    assert.throws(()=>original.exec("DELETE FROM gate_test"),/readonly|read-only/i);
    assert.equal(getDb().writesBlockedBy,"UPGRADE_MAINTENANCE");
    assert.deepEqual(original.prepare("SELECT * FROM gate_test").all().map(row=>({...row})),[{id:1,value:"source"}]);
  `);
});

test("only removing the persisted gate allows an existing writable connection to write again", () => {
  isolatedScenario(`
    const insert=original.prepare("INSERT INTO gate_test VALUES(?,?)");
    closeGate();
    assert.throws(()=>insert.run(2,"blocked"),/readonly|read-only/i);
    rmSync(gate);
    insert.run(2,"resumed");
    assert.equal(getDb().writesBlockedBy,null);
    assert.equal(original.prepare("SELECT count(*) AS n FROM gate_test").get().n,2);
  `);
});

test("a connection opened read-only is replaced after the upgrade gate is removed", () => {
  isolatedScenario(`
    closeDb(); closeGate();
    const restricted=getDb();
    rmSync(gate);
    const open=getDb();
    assert.notEqual(open,restricted);
    open.prepare("INSERT INTO gate_test VALUES(2,'resumed')").run();
  `);
});

test("malformed and dangling upgrade gates cannot reopen business writes", () => {
  isolatedScenario(`
    closeGate("{partial");
    assert.throws(()=>original.prepare("DELETE FROM gate_test").run(),/readonly|read-only/i);
    rmSync(gate); symlinkSync(join(paths.data,"missing-gate"),gate);
    assert.throws(()=>original.prepare("DELETE FROM gate_test").run(),/readonly|read-only/i);
    assert.equal(original.prepare("SELECT count(*) AS n FROM gate_test").get().n,1);
  `);
});

test("a linked upgrade directory cannot hide a persisted gate", () => {
  isolatedScenario(`
    closeGate();
    rmSync(join(paths.data,"upgrade"),{recursive:true});
    symlinkSync(join(paths.data,"missing-upgrade-directory"),join(paths.data,"upgrade"));
    assert.throws(()=>original.prepare("DELETE FROM gate_test").run(),/readonly|read-only/i);
    assert.equal(original.prepare("SELECT count(*) AS n FROM gate_test").get().n,1);
  `);
});

test("ignoring a legacy migration marker cannot bypass a persisted upgrade gate", () => {
  isolatedScenario(`
    closeDb(); closeGate();
    const db=getDb(undefined,{ignoreMigrationMarker:true});
    assert.throws(()=>db.prepare("DELETE FROM gate_test").run(),/readonly|read-only/i);
  `);
});

test("cached writers also observe an activation marker closed after opening", () => {
  isolatedScenario(`
    const insert=original.prepare("INSERT INTO gate_test VALUES(2,'blocked')");
    writeMigrationMarker({status:"activated_readonly"});
    assert.throws(()=>insert.run(),/readonly|read-only/i);
    assert.equal(original.writesBlockedBy,"MIGRATION_MARKER_ACTIVATED_READONLY");
  `);
});

test("business SQL cannot disable query_only while an upgrade gate is present", () => {
  isolatedScenario(`
    closeGate();
    assert.throws(()=>original.exec("PRAGMA query_only=OFF; DELETE FROM gate_test"),/UPGRADE_MAINTENANCE|readonly|read-only/i);
    assert.equal(original.prepare("SELECT count(*) AS n FROM gate_test").get().n,1);
  `);
});
