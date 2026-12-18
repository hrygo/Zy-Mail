import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const testHome = mkdtempSync(join(tmpdir(), "zymail-migration-backup-"));
process.env.HOME = testHome;
process.env.USERPROFILE = testHome;
process.env.LOCALAPPDATA = join(testHome, "local-app-data");
process.env.ZYMAIL_HOME = join(testHome, "zymail");
process.env.XDG_DATA_HOME = join(testHome, "xdg");
test.after(() => rmSync(testHome, { recursive: true, force: true }));

const { createDatabase } = await import("../src/db/driver.js");
const { initSchema } = await import("../src/db/index.js");
const { backupDatabase } = await import("../src/db/migrations/backup.js");

test("WAL-safe database backup includes a versioned manifest and preserves source rows", (t) => {
  const dir = mkdtempSync(join(testHome, "backup-"));
  const dbPath = join(dir, "mail.db");
  const db = createDatabase(dbPath);
  t.after(() => db.close());
  initSchema(db);
  db.pragma("journal_mode = WAL");
  db.prepare(`
    INSERT INTO emails (message_id, subject, from_addr, archived_at, thread_id, direction)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("backup-mid", "Keep this mail", "sender@example.com", "2026-08-27T00:00:00.000Z", "thread-1", "inbound");
  const emailId = db.prepare("SELECT id FROM emails WHERE message_id = ?").get("backup-mid").id;
  db.prepare("UPDATE emails SET text_body = ? WHERE id = ?").run(".".repeat(1_100_000), emailId);
  db.prepare("INSERT INTO attachments (email_id, filename, parsed_path) VALUES (?, ?, ?)")
    .run(emailId, "contract.pdf", "parsed/contract.pdf");
  db.prepare("INSERT INTO action_items (email_id, description) VALUES (?, ?)")
    .run(emailId, "Review contract");
  db.prepare("UPDATE pipeline_cursors SET committed_index = ?, last_run_id = ? WHERE pipeline = 'daily'")
    .run(emailId, "daily-run-1");
  assert.equal(existsSync(`${dbPath}-wal`), true);

  const result = backupDatabase({ dbPath, backupRoot: join(dir, "backups") });
  assert.ok(existsSync(result.path));
  assert.equal(result.manifest.schema_version, 1);
  assert.equal(result.manifest.method, "vacuum_into");
  assert.equal(result.manifest.wal_safe, true);
  const digest = createHash("sha256").update(readFileSync(result.path)).digest("hex");
  assert.equal(result.manifest.sha256, `sha256:${digest}`);
  const manifestOnDisk = JSON.parse(readFileSync(result.manifest.path, "utf8"));
  assert.equal(manifestOnDisk.database_sha256, result.manifest.database_sha256);
  if (process.platform !== "win32") {
    assert.equal(statSync(result.path).mode & 0o777, 0o600);
    assert.equal(statSync(result.manifest.path).mode & 0o777, 0o600);
  }

  const backup = createDatabase(result.path, { readonly: true });
  t.after(() => backup.close());
  assert.equal(backup.prepare("SELECT subject FROM emails WHERE message_id = ?").get("backup-mid").subject, "Keep this mail");
  assert.equal(backup.prepare("SELECT COUNT(*) AS count FROM attachments").get().count, 1);
  assert.equal(backup.prepare("SELECT COUNT(*) AS count FROM action_items").get().count, 1);
  assert.equal(backup.prepare("SELECT last_run_id FROM pipeline_cursors WHERE pipeline = 'daily'").get().last_run_id, "daily-run-1");
});

test("database backup preserves an existing manifest even when its database is absent", (t) => {
  const dir = mkdtempSync(join(testHome, "backup-"));
  const dbPath = join(dir, "mail.db");
  const db = createDatabase(dbPath);
  t.after(() => db.close());
  db.exec("CREATE TABLE fixture (id INTEGER PRIMARY KEY)");
  const targetPath = join(dir, "snapshot.sqlite");
  const manifestPath = `${targetPath}.manifest.json`;
  writeFileSync(manifestPath, "existing");

  assert.throws(() => backupDatabase({ dbPath, targetPath }), { code: "BACKUP_TARGET_EXISTS" });
  assert.equal(readFileSync(manifestPath, "utf8"), "existing");
  assert.equal(existsSync(targetPath), false);
  assert.equal(readdirSync(dir).some((name) => name.includes(".partial-")), false);
});
