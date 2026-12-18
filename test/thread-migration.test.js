import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import test from "node:test";

function parseJsonOutput(stdout) {
  const start = stdout.indexOf("{");
  assert.ok(start >= 0, "command should emit a JSON result");
  return JSON.parse(stdout.slice(start));
}

function seed(home) {
  mkdirSync(join(home, "data"), { recursive: true });
  const dbPath = join(home, "data", "mail.db");
  const db = createDatabase(dbPath);
  initSchema(db);
  const insert = db.prepare(`
    INSERT INTO emails (message_id, api_mid, subject, date, in_reply_to, thread_id, thread_source)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  insert.run("<a@test>", "api-a", "Topic", "2026-08-12T09:00:00+08:00", null, "<a@test>", "header");
  insert.run("<b@test>", "api-b", "Re: Topic", "2026-08-12T09:01:00+08:00", "<a@test>", "<a@test>", "header");
  insert.run("<c@test>", "api-c", "Re: Re: Topic", "2026-08-12T09:02:00+08:00", "<b@test>", "<b@test>", "header");
  db.close();
}

function run(home, args) {
  return spawnSync(process.execPath, ["scripts/pipeline/sync-threads.js", ...args], {
    cwd: process.cwd(),
    env: { ...process.env, ZYMAIL_HOME: home },
    encoding: "utf8",
  });
}

test("thread migration dry-run is zero-write, then apply is idempotent and rollbackable", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-thread-migration-"));
  try {
    seed(home);
    const dry = run(home, ["--local", "--dry-run"]);
    assert.equal(dry.status, 0, dry.stderr);
    const dryResult = parseJsonOutput(dry.stdout);
    assert.equal(dryResult.status, "DRY_RUN");
    assert.equal(dryResult.planned_updates, 3);
    const dryAudit = JSON.parse(readFileSync(dryResult.audit_path, "utf8"));
    assert.equal(dryAudit.updates.length, 3);
    assert.equal(dryAudit.pre_quick_check, "ok");
    assert.equal(dryAudit.backup_file, null);
    assert.doesNotMatch(JSON.stringify(dryAudit), /body|attachment|cookie|sid|\/Users\//i);

    const dbPath = join(home, "data", "mail.db");
    let db = createDatabase(dbPath);
    assert.deepEqual(db.prepare("SELECT id,thread_id FROM emails ORDER BY id").all().map((row) => ({ ...row })), [
      { id: 1, thread_id: "<a@test>" },
      { id: 2, thread_id: "<a@test>" },
      { id: 3, thread_id: "<b@test>" },
    ]);
    db.close();

    const backup = join(home, "data", "before-thread-sync.sqlite");
    const applied = run(home, ["--local", "--backup", backup]);
    assert.equal(applied.status, 0, applied.stderr);
    const appliedResult = parseJsonOutput(applied.stdout);
    assert.equal(appliedResult.status, "OK");
    assert.equal(appliedResult.updated, 3);
    assert.ok(readFileSync(backup).length > 0);
    const appliedAudit = JSON.parse(readFileSync(appliedResult.audit_path, "utf8"));
    assert.equal(appliedAudit.pre_quick_check, "ok");
    assert.equal(appliedAudit.post_quick_check, "ok");
    assert.equal(appliedAudit.backup_file, "before-thread-sync.sqlite");

    db = createDatabase(dbPath);
    assert.deepEqual(db.prepare("SELECT id,thread_id,thread_source FROM emails ORDER BY id").all().map((row) => ({ ...row })), [
      { id: 1, thread_id: "<a@test>", thread_source: "header" },
      { id: 2, thread_id: "<a@test>", thread_source: "header" },
      { id: 3, thread_id: "<a@test>", thread_source: "header" },
    ]);
    db.close();

    const secondDry = run(home, ["--local", "--dry-run"]);
    assert.equal(secondDry.status, 0, secondDry.stderr);
    assert.equal(parseJsonOutput(secondDry.stdout).planned_updates, 0);

    const rolledBack = run(home, ["--rollback", appliedResult.audit_path]);
    assert.equal(rolledBack.status, 0, rolledBack.stderr);
    db = createDatabase(dbPath);
    assert.equal(db.prepare("SELECT thread_id FROM emails WHERE id=3").get().thread_id, "<b@test>");
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
