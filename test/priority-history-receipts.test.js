import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isolatedEnvironment } from "../scripts/lib/task-runner.js";

const root = mkdtempSync(join(tmpdir(), "zymail-priority-receipts-"));
Object.assign(process.env, isolatedEnvironment(root, process.env));
writeFileSync(join(process.env.ZYMAIL_HOME, "config.toml"), '[user]\nemail = "owner@example.test"\n');
test.after(() => rmSync(root, { recursive: true, force: true }));

const { createDatabase } = await import("../src/db/driver.js");
const { getWebuiDataVersion, initSchema } = await import("../src/db/index.js");
const { paths } = await import("../src/paths.js");
const { createPriorityRuleHistoryService } = await import("../src/services/priority-rule-history.js");

const sender = "finance@example.test";
const input = { revision: 1, sender };

function fixture(t, name) {
  const db = createDatabase(join(root, `${name}.db`));
  db.pragma("journal_mode = WAL");
  initSchema(db);
  t.after(() => {
    db.close();
    rmSync(paths.migrationBackups, { recursive: true, force: true });
  });
  return db;
}

function addMail(db, id) {
  db.prepare(`INSERT INTO emails (id, message_id, from_addr, subject, to_addr, direction)
    VALUES (?, ?, ?, 'Fixture', 'owner@example.test', 'inbound')`).run(id, `mail-${id}`, sender);
  db.prepare("INSERT INTO classifications (email_id, level, classified_by) VALUES (?, 'P2', 'rule')").run(id);
}

function confirm(history) {
  const preview = history.preview(input);
  return { ...input, previewToken: preview.preview_token };
}

function databaseBackups() {
  return existsSync(paths.migrationBackups)
    ? readdirSync(paths.migrationBackups).filter((name) => name.endsWith(".sqlite"))
    : [];
}

test("a committed receipt survives service replacement and retains scope and expiry", (t) => {
  const db = fixture(t, "receipts");
  addMail(db, 1);
  const before = getWebuiDataVersion(db);
  const history = createPriorityRuleHistoryService(db);
  const confirmed = confirm(history);
  const receipt = history.apply(confirmed);
  assert.deepEqual(receipt, { revision: 1, applied: 1, preserved_manual: 0 });
  const pending = confirm(history);

  const reopened = createDatabase(db.path);
  t.after(() => reopened.close());
  const replacement = createPriorityRuleHistoryService(reopened);
  assert.deepEqual(replacement.apply(confirmed), receipt);
  assert.equal(getWebuiDataVersion(reopened), before + 1);
  assert.equal(reopened.prepare("SELECT total_changes() AS n").get().n, 0);
  assert.equal(databaseBackups().length, 1);
  assert.throws(() => replacement.apply({ ...confirmed, sender: undefined }), { code: "PRIORITY_RULE_HISTORY_STALE" });
  assert.throws(() => replacement.apply({ ...confirmed, revision: 2 }), { code: "PRIORITY_RULE_HISTORY_STALE" });
  assert.throws(() => replacement.apply(pending), { code: "PRIORITY_RULE_HISTORY_STALE" });

  const unchanged = confirm(replacement);
  assert.equal(replacement.apply(unchanged).applied, 0);
  assert.equal(reopened.prepare("SELECT total_changes() AS n").get().n, 0);
  const afterExpiry = Date.now() + 16 * 60_000;
  t.mock.method(Date, "now", () => afterExpiry);
  assert.throws(() => replacement.apply(confirmed), { code: "PRIORITY_RULE_HISTORY_STALE" });
});

test("preserve three committed healthy snapshots across an interrupted apply and same-size corruption", (t) => {
  const db = fixture(t, "rotation");
  const history = createPriorityRuleHistoryService(db);
  function newBackup(previous) {
    const added = databaseBackups().filter((name) => !previous.includes(name));
    assert.equal(added.length, 1);
    return added[0];
  }
  let firstConfirmation;
  function applyAndFindBackup(id) {
    addMail(db, id);
    const previous = databaseBackups();
    const confirmed = confirm(history);
    firstConfirmation ??= confirmed;
    assert.equal(history.apply(confirmed).applied, 1);
    return newBackup(previous);
  }
  const healthy = [1, 2].map(applyAndFindBackup);
  const corrupt = applyAndFindBackup(3);
  const path = join(paths.migrationBackups, corrupt);
  const content = readFileSync(path);
  content[0] ^= 1;
  writeFileSync(path, content);

  addMail(db, 4);
  const previous = databaseBackups();
  const dbUrl = new URL("../src/db/driver.js", import.meta.url).href;
  const historyUrl = new URL("../src/services/priority-rule-history.js", import.meta.url).href;
  const child = `
    import { createDatabase } from ${JSON.stringify(dbUrl)};
    import { createPriorityRuleHistoryService } from ${JSON.stringify(historyUrl)};
    const db = createDatabase(process.argv[1]);
    const exec = db.exec;
    db.exec = (sql) => { if (sql === "COMMIT") process.exit(86); return exec(sql); };
    const history = createPriorityRuleHistoryService(db);
    const input = JSON.parse(process.argv[2]);
    const preview = history.preview(input);
    history.apply({ ...input, previewToken: preview.preview_token });
  `;
  assert.throws(() => execFileSync(process.execPath, [
    "--input-type=module", "-e", child, db.path, JSON.stringify(input),
  ], { stdio: "pipe", timeout: 10000 }), { status: 86 });
  const orphan = newBackup(previous);
  assert.equal(db.prepare("SELECT level FROM classifications WHERE email_id = 4").get().level, "P2");
  assert.equal(db.prepare("SELECT count(*) AS n FROM priority_rule_history_receipts").get().n, 3);

  const beforeRetry = databaseBackups();
  assert.equal(history.apply(confirm(history)).applied, 1);
  const current = newBackup(beforeRetry);
  assert.deepEqual(databaseBackups().sort(), [...healthy, corrupt, orphan, current].sort());

  const fifth = applyAndFindBackup(5);
  assert.equal(existsSync(join(paths.migrationBackups, healthy[0])), false);
  assert.equal(createPriorityRuleHistoryService(db).apply(firstConfirmation).applied, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM priority_rule_history_receipts WHERE backup_name IS NULL").get().n, 1);

  const afterExpiry = Date.now() + 16 * 60_000;
  t.mock.method(Date, "now", () => afterExpiry);
  const sixth = applyAndFindBackup(6);
  assert.deepEqual(databaseBackups().sort(), [corrupt, orphan, current, fifth, sixth].sort());
  const linked = db.prepare("SELECT backup_name FROM priority_rule_history_receipts ORDER BY rowid").all();
  assert.deepEqual(linked.map(({ backup_name }) => backup_name), [corrupt, current, fifth, sixth]);
});
