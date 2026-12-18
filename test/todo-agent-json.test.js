import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { createFakeLarkCli } from "./helpers/cli-fixtures.js";

const CLI = join(process.cwd(), "bin", "zy-mail.js");
const DEFAULT_OUTCOME = "完成（未记录结果）";

const SEED = `
import { join } from "node:path";
import { createDatabase } from "./src/db/driver.js";
import { initSchema } from "./src/db/index.js";
const db = createDatabase(join(process.env.ZYMAIL_HOME, "data", "mail.db"));
initSchema(db);
db.prepare("INSERT INTO emails (message_id, subject, from_addr, date, text_body, direction, thread_id) VALUES ('<todo@test>', '季度材料', 'sender@example.test', '2026-11-09T00:00:00Z', '正文', 'inbound', 't-todo')").run();
const emailId = Number(db.prepare("SELECT id FROM emails WHERE message_id = '<todo@test>'").get().id);
const insert = (description, deadline, priority, status, outcome) => {
  db.prepare("INSERT INTO action_items (email_id, description, deadline, priority, status, outcome, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, datetime('now'), datetime('now'))").run(emailId, description, deadline, priority, status, outcome);
  return Number(db.prepare("SELECT id FROM action_items ORDER BY id DESC LIMIT 1").get().id);
};
const pending = insert("提交申报表", "2026-11-19", "high", "pending", null);
const done = insert("回复确认", "2026-11-12", "normal", "done", "已电话确认");
const other = insert("另一项待办", "2026-11-20", "normal", "pending", null);
db.close();
process.stdout.write(JSON.stringify({ pending, done, other }));
`;

function seed() {
  const home = mkdtempSync(join(tmpdir(), "zymail-todo-json-"));
  mkdirSync(join(home, "data"), { recursive: true });
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", SEED], {
    cwd: process.cwd(),
    env: { ...process.env, HOME: home, ZYMAIL_HOME: home },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return { home, ids: JSON.parse(result.stdout), cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

function run(home, args, extraEnv = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args, "--agent-json"], {
    cwd: process.cwd(),
    env: { ...process.env, HOME: home, ZYMAIL_HOME: home, npm_config_cache: join(home, "npm-cache"), NO_COLOR: "1", ...extraEnv },
    encoding: "utf8",
  });
  let envelope = null;
  try {
    envelope = JSON.parse(result.stdout);
  } catch {
    envelope = null;
  }
  return { status: result.status, envelope, stderr: result.stderr };
}

function linkFeishu(fixture, id, { fail = false } = {}) {
  const marker = join(fixture.home, "feishu-calls");
  writeFileSync(join(fixture.home, "config.toml"), '[user]\nfeishu_open_id = "fixture-user"\n');
  const { fakeBin } = createFakeLarkCli(fixture.home, `
    const { appendFileSync } = require("node:fs");
    appendFileSync(process.env.ZY_TEST_FEISHU_MARKER, process.argv.slice(2).join(" ") + "\\n");
    if (process.env.ZY_TEST_FEISHU_FAIL === "1") process.exit(1);
    console.log("{}");
  `);
  const update = `
    import { createDatabase } from "./src/db/driver.js";
    import { join } from "node:path";
    const db = createDatabase(join(process.env.ZYMAIL_HOME, "data", "mail.db"));
    db.prepare("UPDATE action_items SET feishu_task_id = 'fixture-task' WHERE id = ?").run(Number(process.argv[1]));
    db.close();
  `;
  const seeded = spawnSync(process.execPath, ["--input-type=module", "-e", update, String(id)], {
    cwd: process.cwd(), env: { ...process.env, HOME: fixture.home, ZYMAIL_HOME: fixture.home }, encoding: "utf8",
  });
  assert.equal(seeded.status, 0, seeded.stderr);
  return { marker, env: { PATH: `${fakeBin}${delimiter}${process.env.PATH}`, ZY_TEST_FEISHU_MARKER: marker, ZY_TEST_FEISHU_FAIL: fail ? "1" : "0" } };
}

test("todo list answers with items and their recorded outcome", () => {
  const fixture = seed();
  try {
    const all = run(fixture.home, ["todo", "list", "--status", "all"]);
    assert.equal(all.envelope.status, "ready");
    assert.equal(all.envelope.code, "TODO_LIST_READY");
    assert.equal(all.envelope.data.count, 3);
    const byId = new Map(all.envelope.data.items.map((item) => [item.action_id, item]));
    assert.equal(byId.get(fixture.ids.done).outcome, "已电话确认");
    assert.equal(byId.get(fixture.ids.pending).outcome, null);
    assert.equal(byId.get(fixture.ids.pending).deadline, "2026-11-19");

    const pendingOnly = run(fixture.home, ["todo", "list"]);
    assert.equal(pendingOnly.envelope.data.count, 2);
    assert.equal(pendingOnly.envelope.data.items[0].status, "pending");
  } finally {
    fixture.cleanup();
  }
});

test("todo list never initializes a missing mailbox", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-todo-empty-"));
  try {
    const result = run(home, ["todo", "list"]);
    assert.equal(result.status, 1);
    assert.equal(result.envelope.code, "DB_NOT_INITIALIZED");
    assert.equal(result.envelope.side_effects.local_write, false);
    assert.equal(existsSync(join(home, "data", "mail.db")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("todo done parses outcome before the ID without changing another action", () => {
  const fixture = seed();
  try {
    const result = run(fixture.home, ["todo", "done", "--outcome", `${fixture.ids.other}件已处理`, String(fixture.ids.pending)]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.envelope.data.item.action_id, fixture.ids.pending);
    const after = run(fixture.home, ["todo", "list", "--status", "all"]);
    const items = new Map(after.envelope.data.items.map((item) => [item.action_id, item]));
    assert.equal(items.get(fixture.ids.pending).status, "done");
    assert.equal(items.get(fixture.ids.other).status, "pending");
  } finally {
    fixture.cleanup();
  }
});

test("todo rejects a non-integer ID instead of truncating it", () => {
  const fixture = seed();
  try {
    const result = run(fixture.home, ["todo", "done", `${fixture.ids.pending}abc`]);
    assert.equal(result.status, 1);
    assert.equal(result.envelope.code, "INVALID_ARGUMENT");
    const after = run(fixture.home, ["todo", "list"]);
    assert.equal(after.envelope.data.items.find((item) => item.action_id === fixture.ids.pending).status, "pending");
  } finally {
    fixture.cleanup();
  }
});

test("todo done closes a linked Feishu task once and never invents a repeated result", () => {
  const fixture = seed();
  try {
    const fake = linkFeishu(fixture, fixture.ids.pending);
    const first = run(fixture.home, ["todo", "done", String(fixture.ids.pending)], fake.env);
    assert.equal(first.envelope.data.feishu, "completed");
    assert.equal(first.envelope.side_effects.remote_write, true);
    const second = run(fixture.home, ["todo", "done", String(fixture.ids.pending)], fake.env);
    assert.equal(second.envelope.data.feishu, "not_attempted");
    assert.equal(second.envelope.side_effects.remote_write, false);
    assert.equal(readFileSync(fake.marker, "utf8").trim().split("\n").length, 1);
  } finally {
    fixture.cleanup();
  }
});

test("todo done reports an external failure and does not claim success on repeat", () => {
  const fixture = seed();
  try {
    const fake = linkFeishu(fixture, fixture.ids.pending, { fail: true });
    const first = run(fixture.home, ["todo", "done", String(fixture.ids.pending)], fake.env);
    assert.equal(first.envelope.data.feishu, "failed");
    assert.ok(first.envelope.warnings.length > 0);
    assert.equal(first.envelope.side_effects.remote_write, true);
    const second = run(fixture.home, ["todo", "done", String(fixture.ids.pending)], fake.env);
    assert.equal(second.envelope.data.feishu, "not_attempted");
    assert.equal(readFileSync(fake.marker, "utf8").trim().split("\n").length, 1);
  } finally {
    fixture.cleanup();
  }
});

test("a linked task with Feishu disabled is not reported as an attempted failure", () => {
  const fixture = seed();
  try {
    const fake = linkFeishu(fixture, fixture.ids.pending);
    writeFileSync(join(fixture.home, "config.toml"), "");
    const result = run(fixture.home, ["todo", "done", String(fixture.ids.pending)], fake.env);
    assert.equal(result.envelope.data.feishu, "not_attempted");
    assert.equal(result.envelope.side_effects.remote_write, false);
    assert.ok(result.envelope.warnings.length > 0);
    assert.equal(existsSync(fake.marker), false);
  } finally {
    fixture.cleanup();
  }
});

test("todo skip also closes its linked Feishu task", () => {
  const fixture = seed();
  try {
    const fake = linkFeishu(fixture, fixture.ids.pending);
    const result = run(fixture.home, ["todo", "skip", String(fixture.ids.pending)], fake.env);
    assert.equal(result.envelope.data.item.status, "skipped");
    assert.equal(result.envelope.data.feishu, "completed");
    assert.equal(result.envelope.side_effects.remote_write, true);
    assert.equal(readFileSync(fake.marker, "utf8").trim().split("\n").length, 1);
  } finally {
    fixture.cleanup();
  }
});

test("todo done records the outcome the caller stated", () => {
  const fixture = seed();
  try {
    const { envelope } = run(fixture.home, [
      "todo", "done", String(fixture.ids.pending), "--outcome", "已报送并回执",
    ]);
    assert.equal(envelope.status, "ready");
    assert.equal(envelope.code, "TODO_DONE");
    assert.equal(envelope.data.item.status, "done");
    assert.equal(envelope.data.item.outcome, "已报送并回执");
    assert.equal(envelope.side_effects.local_write, true);

    const after = run(fixture.home, ["todo", "list", "--status", "done"]);
    const stored = after.envelope.data.items.find((item) => item.action_id === fixture.ids.pending);
    assert.equal(stored.outcome, "已报送并回执");
  } finally {
    fixture.cleanup();
  }
});

test("todo done without --outcome says so instead of storing an empty string", () => {
  const fixture = seed();
  try {
    const { envelope } = run(fixture.home, ["todo", "done", String(fixture.ids.pending)]);
    assert.equal(envelope.status, "ready");
    assert.equal(envelope.data.item.outcome, DEFAULT_OUTCOME);
  } finally {
    fixture.cleanup();
  }
});

test("skip keeps the outcome untouched", () => {
  const fixture = seed();
  try {
    const skipped = run(fixture.home, ["todo", "skip", String(fixture.ids.pending)]);
    assert.equal(skipped.envelope.status, "ready");
    assert.equal(skipped.envelope.data.item.status, "skipped");
    assert.equal(skipped.envelope.data.item.outcome, null);

  } finally {
    fixture.cleanup();
  }
});

test("todo unclosed filters handled sources and optionally requires a reply", () => {
  const fixture = seed();
  try {
    const prepare = `
      import { createDatabase } from './src/db/driver.js';
      import { join } from 'node:path';
      const db = createDatabase(join(process.env.ZYMAIL_HOME, 'data', 'mail.db'));
      const emailId = db.prepare("SELECT email_id FROM action_items WHERE id = ?").get(Number(process.argv[1])).email_id;
      db.prepare("INSERT INTO email_triage (email_id, state, version) VALUES (?, 'handled', 1)").run(emailId);
      db.prepare("INSERT INTO emails (message_id, subject, from_addr, date, direction, thread_id) VALUES ('<reply@test>', 'reply', 'me@example.test', '2026-11-10', 'outbound', 't-todo')").run();
      db.prepare("INSERT INTO emails (message_id, subject, from_addr, date, direction, thread_id) VALUES ('<silent@test>', 'handled without reply', 'a@example.test', '2026-11-10', 'inbound', 't-silent')").run();
      const silent = db.prepare("SELECT id FROM emails WHERE message_id = '<silent@test>'").get().id;
      db.prepare("INSERT INTO email_triage (email_id, state, version) VALUES (?, 'handled', 1)").run(silent);
      db.prepare("INSERT INTO action_items (email_id, description, status) VALUES (?, 'silent pending', 'pending')").run(silent);
      db.prepare("INSERT INTO emails (message_id, subject, from_addr, date, direction, thread_id) VALUES ('<open@test>', 'open', 'a@example.test', '2026-11-10', 'inbound', 't-open')").run();
      const open = db.prepare("SELECT id FROM emails WHERE message_id = '<open@test>'").get().id;
      db.prepare("INSERT INTO action_items (email_id, description, status) VALUES (?, 'open pending', 'pending')").run(open);
      db.close();
    `;
    const prepared = spawnSync(process.execPath, ["--input-type=module", "-e", prepare, String(fixture.ids.pending)], {
      cwd: process.cwd(), env: { ...process.env, HOME: fixture.home, ZYMAIL_HOME: fixture.home }, encoding: "utf8",
    });
    assert.equal(prepared.status, 0, prepared.stderr);
    const before = readFileSync(join(fixture.home, "data", "mail.db"));
    const handled = run(fixture.home, ["todo", "unclosed"]);
    assert.equal(handled.envelope.code, "TODO_UNCLOSED_READY");
    assert.equal(handled.envelope.data.count, 3);
    assert.equal(handled.envelope.data.items.some((item) => item.description === "silent pending"), true);
    const replied = run(fixture.home, ["todo", "unclosed", "--replied-only"]);
    assert.equal(replied.envelope.data.count, 2);
    assert.deepEqual(new Set(replied.envelope.data.items.map((item) => item.action_id)), new Set([fixture.ids.pending, fixture.ids.other]));
    assert.equal(replied.envelope.side_effects.local_read, true);
    assert.equal(replied.envelope.side_effects.local_write, false);
    assert.equal(replied.envelope.side_effects.remote_read, false);
    assert.equal(replied.envelope.side_effects.remote_write, false);
    for (const args of [["--unexpected"], ["1"], ["--replied-only=maybe"]]) {
      const invalid = run(fixture.home, ["todo", "unclosed", ...args]);
      assert.equal(invalid.envelope.code, "INVALID_ARGUMENT");
      assert.equal(invalid.envelope.side_effects.local_read, false);
    }
    const falseFlag = run(fixture.home, ["todo", "unclosed", "--replied-only=false"]);
    assert.equal(falseFlag.envelope.data.count, 3);
    assert.deepEqual(readFileSync(join(fixture.home, "data", "mail.db")), before);
  } finally {
    fixture.cleanup();
  }
});

test("todo unclosed does not initialize a missing mailbox", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-todo-unclosed-empty-"));
  try {
    const result = run(home, ["todo", "unclosed"]);
    assert.equal(result.envelope.code, "DB_NOT_INITIALIZED");
    assert.equal(result.envelope.side_effects.local_write, false);
    assert.equal(existsSync(join(home, "data", "mail.db")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

function prepareBulk(fixture) {
  const setup = `
    import { createDatabase } from './src/db/driver.js';
    import { join } from 'node:path';
    const db = createDatabase(join(process.env.ZYMAIL_HOME, 'data', 'mail.db'));
    const id = db.prepare('SELECT email_id FROM action_items WHERE id=?').get(Number(process.argv[1])).email_id;
    db.prepare("INSERT INTO email_triage (email_id,state,version) VALUES (?,'handled',1)").run(id);
    db.prepare("INSERT INTO emails (message_id,subject,from_addr,date,direction,thread_id) VALUES ('<bulk-reply@test>','reply','me@example.test','2020-01-01','outbound','t-todo')").run();
    db.prepare("INSERT INTO emails (message_id,subject,from_addr,date,direction,thread_id) VALUES ('<bulk-silent@test>','silent','a@example.test','2020-01-01','inbound','t-silent')").run();
    const silent=db.prepare("SELECT id FROM emails WHERE message_id='<bulk-silent@test>'").get().id;
    db.prepare("INSERT INTO email_triage (email_id,state,version) VALUES (?,'handled',1)").run(silent);
    db.prepare("INSERT INTO action_items (email_id,description,status,deadline) VALUES (?,'silent task','pending','2999-01-01')").run(silent);
    db.prepare("UPDATE action_items SET deadline='2000-01-01' WHERE id=?").run(Number(process.argv[1]));
    db.prepare("UPDATE action_items SET deadline='2999-01-01' WHERE id=?").run(Number(process.argv[2]));
    db.close(); process.stdout.write(JSON.stringify({emailId:id,silent}));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', setup, String(fixture.ids.pending), String(fixture.ids.other)], {
    cwd: process.cwd(), env: { ...process.env, HOME: fixture.home, ZYMAIL_HOME: fixture.home }, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('bulk todo arguments fail before any database is created', () => {
  const home = mkdtempSync(join(tmpdir(), 'zymail-todo-bulk-empty-'));
  try {
    for (const args of [
      ['close-replied'], ['close-replied', '1'], ['close-replied', '1', '--done', '--skip'],
      ['close-replied', '1', '--done=false'], ['close-replied', '1x', '--done'],
      ['close-replied', '1', '--done', '--done'], ['clear', '--unknown'], ['clear', '1'],
    ]) {
      const result = run(home, ['todo', ...args]);
      assert.equal(result.envelope.code, 'INVALID_ARGUMENT', JSON.stringify(args));
      assert.equal(result.envelope.side_effects.local_write, false);
      assert.equal(existsSync(join(home, 'data', 'mail.db')), false);
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('close-replied closes only pending items of one answered source without remote calls', () => {
  const fixture = seed();
  try {
    const { emailId, silent } = prepareBulk(fixture);
    const fake = linkFeishu(fixture, fixture.ids.pending);
    const refused = run(fixture.home, ['todo', 'close-replied', String(silent), '--done'], fake.env);
    assert.equal(refused.envelope.code, 'SOURCE_NOT_REPLIED');
    assert.equal(refused.envelope.side_effects.local_write, false);
    const missing = run(fixture.home, ['todo', 'close-replied', '999999', '--done'], fake.env);
    assert.equal(missing.envelope.code, 'NOT_FOUND');
    const result = run(fixture.home, ['todo', 'close-replied', String(emailId), '--done'], fake.env);
    assert.equal(result.envelope.code, 'TODO_CLOSE_REPLIED_READY');
    assert.deepEqual(new Set(result.envelope.data.action_ids), new Set([fixture.ids.pending, fixture.ids.other]));
    assert.equal(result.envelope.data.count, 2);
    assert.equal(result.envelope.side_effects.local_write, true, JSON.stringify(result.envelope));
    assert.equal(result.envelope.side_effects.remote_write, false);
    assert.ok(result.envelope.warnings.length);
    assert.equal(existsSync(fake.marker), false);
    const all = run(fixture.home, ['todo', 'list', '--status', 'all']);
    assert.equal(all.envelope.data.items.find(item => item.description === 'silent task').status, 'pending');
    assert.equal(all.envelope.data.items.find(item => item.action_id === fixture.ids.done).outcome, '已电话确认');
    const repeat = run(fixture.home, ['todo', 'close-replied', String(emailId), '--done'], fake.env);
    assert.equal(repeat.envelope.data.count, 0);
    assert.equal(repeat.envelope.side_effects.local_write, false);
  } finally { fixture.cleanup(); }
});

test('clear skips only expired pending items, without syncing linked tasks', () => {
  const fixture = seed();
  try {
    prepareBulk(fixture);
    const fake = linkFeishu(fixture, fixture.ids.pending);
    const result = run(fixture.home, ['todo', 'clear'], fake.env);
    assert.equal(result.envelope.code, 'TODO_CLEAR_READY');
    assert.deepEqual(result.envelope.data.action_ids, [fixture.ids.pending]);
    assert.equal(result.envelope.side_effects.local_write, true);
    assert.equal(result.envelope.side_effects.remote_write, false);
    assert.ok(result.envelope.warnings.length);
    assert.equal(existsSync(fake.marker), false);
    const all = run(fixture.home, ['todo', 'list', '--status', 'all']);
    assert.equal(all.envelope.data.items.find(item => item.action_id === fixture.ids.pending).status, 'skipped');
    assert.equal(all.envelope.data.items.find(item => item.action_id === fixture.ids.other).status, 'pending');
    const repeat = run(fixture.home, ['todo', 'clear'], fake.env);
    assert.equal(repeat.envelope.data.count, 0);
    assert.equal(repeat.envelope.side_effects.local_write, false);
  } finally { fixture.cleanup(); }
});

test('bulk close rolls back all items and reports possible writes when a transition fails', () => {
  const fixture = seed();
  try {
    const { emailId } = prepareBulk(fixture);
    const trigger = `import { createDatabase } from './src/db/driver.js'; import { join } from 'node:path';
      const db=createDatabase(join(process.env.ZYMAIL_HOME,'data','mail.db'));
      db.prepare('UPDATE action_items SET version = -1 WHERE id = ?').run(${fixture.ids.other}); db.close();`;
    const seeded = spawnSync(process.execPath, ['--input-type=module', '-e', trigger], {
      cwd: process.cwd(), env: { ...process.env, HOME: fixture.home, ZYMAIL_HOME: fixture.home }, encoding: 'utf8',
    });
    assert.equal(seeded.status, 0, seeded.stderr);
    const result = run(fixture.home, ['todo', 'close-replied', String(emailId), '--skip']);
    assert.equal(result.envelope.status, 'failed');
    assert.equal(result.envelope.side_effects.local_write, true, JSON.stringify(result.envelope));
    assert.equal(result.envelope.side_effects.remote_write, false);
    assert.equal(result.envelope.retryable, false);
    const all = run(fixture.home, ['todo', 'list', '--status', 'all']);
    for (const id of [fixture.ids.pending, fixture.ids.other]) {
      assert.equal(all.envelope.data.items.find(item => item.action_id === id).status, 'pending');
    }
  } finally { fixture.cleanup(); }
});

test('close-replied can skip the selected source without touching other sources', () => {
  const fixture = seed();
  try {
    const { emailId } = prepareBulk(fixture);
    const result = run(fixture.home, ['todo', 'close-replied', String(emailId), '--skip']);
    assert.equal(result.envelope.data.status, 'skipped');
    assert.equal(result.envelope.data.count, 2);
    const all = run(fixture.home, ['todo', 'list', '--status', 'all']);
    assert.equal(all.envelope.data.items.find(item => item.action_id === fixture.ids.pending).status, 'skipped');
    assert.equal(all.envelope.data.items.find(item => item.description === 'silent task').status, 'pending');
  } finally { fixture.cleanup(); }
});
