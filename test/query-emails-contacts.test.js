import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";

const ROOT = resolve(import.meta.dirname, "..");

function seedHome() {
  const home = mkdtempSync(join(tmpdir(), "zymail-contact-query-"));
  const dbPath = join(home, "data", "mail.db");
  mkdirSync(join(home, "data"), { recursive: true });
  const db = createDatabase(dbPath);
  initSchema(db);
  db.exec(`
    CREATE TABLE oab_contacts (
      email TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      mobile TEXT DEFAULT '',
      duty TEXT DEFAULT '',
      dept TEXT DEFAULT '',
      oab_id TEXT DEFAULT '',
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);
  db.prepare("INSERT INTO oab_contacts (email, name, duty, dept) VALUES (?, ?, ?, ?)")
    .run("contact1@example.invalid", "示例联系人", "处长", "研发/数据平台");
  db.prepare("INSERT INTO oab_contacts (email, name, duty, dept) VALUES (?, ?, ?, ?)")
    .run("contact2@example.invalid", "示例联系人", "经理", "研发/应用组");
  // 30 个同名候选：一个字母/常见姓一次命中几千人时，输出必须有默认上限
  const many = db.prepare("INSERT INTO oab_contacts (email, name) VALUES (?, ?)");
  for (let index = 0; index < 30; index += 1) many.run(`wangyang${index}@example.invalid`, `王样例${index}`);
  db.close();
  return home;
}

function runQuery(home, ...args) {
  const result = spawnSync(process.execPath, [join(ROOT, "scripts/pipeline/query-emails.js"), "contacts", ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, ZYMAIL_HOME: home, NO_COLOR: "1" },
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function runQueryRejected(home, ...args) {
  const result = spawnSync(process.execPath, [join(ROOT, "scripts/pipeline/query-emails.js"), "contacts", ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, ZYMAIL_HOME: home, NO_COLOR: "1" },
  });
  assert.equal(result.status, 1, `expected rejection, got: ${result.stdout}`);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.retryable, false);
  return payload;
}

test("query contacts requires a binding choice for duplicate names", () => {
  const home = seedHome();
  try {
    const result = runQuery(home, "示例联系人");
    assert.equal(result.count, 2);
    assert.equal(result.contacts.length, 2);
    assert.equal(result.ambiguous, true);
    assert.equal(result.binding_required, true);
    assert.equal(result.default_contact, null);
    assert.equal(result.binding, null);
    assert.deepEqual(result.contacts.map((contact) => contact.email), [
      "contact1@example.invalid",
      "contact2@example.invalid",
    ]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("query contacts exposes a saved binding as the default", () => {
  const home = seedHome();
  try {
    const db = createDatabase(join(home, "data", "mail.db"));
    initSchema(db);
    db.prepare("INSERT INTO contact_bindings (normalized_name, display_name, email) VALUES (?, ?, ?)")
      .run("示例联系人", "示例联系人", "contact2@example.invalid");
    db.close();

    const result = runQuery(home, "示例联系人");
    assert.equal(result.ambiguous, false);
    assert.equal(result.binding_required, false);
    assert.equal(result.default_contact.email, "contact2@example.invalid");
    assert.equal(result.binding.email, "contact2@example.invalid");
    assert.equal(result.contacts.length, 2);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("query contacts caps its default output while keeping the full match count", () => {
  const home = seedHome();
  try {
    const capped = runQuery(home, "王样例");
    assert.equal(capped.count, 30);
    assert.equal(capped.returned, 20);
    assert.equal(capped.truncated, true);
    assert.equal(capped.contacts.length, 20);
    assert.match(capped.truncated_hint, /--limit <N> or --all/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("query contacts rejects bad input instead of guessing", () => {
  const home = seedHome();
  try {
    // 越界上限：旧实现静默退回默认 20，现在必须报错，否则调用方以为自己拿到了 0 条或全量
    assert.equal(runQueryRejected(home, "王样例", "--limit", "0").error, "INVALID_ARGUMENT");
    assert.equal(runQueryRejected(home, "王样例", "--limit", "999").error, "INVALID_ARGUMENT");
    assert.equal(runQueryRejected(home, "王样例", "--limit", "abc").error, "INVALID_ARGUMENT");
    // 拼错的标志不再被忽略
    assert.equal(runQueryRejected(home, "王样例", "--limt", "5").error, "INVALID_ARGUMENT");
    // --all 与 --limit 语义冲突，不猜一个执行
    assert.equal(runQueryRejected(home, "王样例", "--all", "--limit", "5").error, "INVALID_ARGUMENT");
    // 缺少查询串
    assert.equal(runQueryRejected(home, "--limit", "5").error, "INVALID_ARGUMENT");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("query contacts lets the caller widen or remove the cap", () => {
  const home = seedHome();
  try {
    const narrowed = runQuery(home, "王样例", "--limit", "5");
    assert.equal(narrowed.count, 30);
    assert.equal(narrowed.returned, 5);
    assert.equal(narrowed.truncated, true);

    const full = runQuery(home, "王样例", "--all");
    assert.equal(full.count, 30);
    assert.equal(full.returned, 30);
    assert.equal(full.truncated, false);
    assert.equal(full.truncated_hint, undefined);

    // 标志写在姓名前面同样成立
    const leading = runQuery(home, "--limit", "3", "王样例");
    assert.equal(leading.query, "王样例");
    assert.equal(leading.returned, 3);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("query contacts caps only the output, not the ambiguity decision", () => {
  const home = seedHome();
  try {
    const result = runQuery(home, "示例联系人", "--limit", "1");
    assert.equal(result.count, 2);
    assert.equal(result.returned, 1);
    assert.equal(result.truncated, true);
    // 截断前先看全量候选：少回一条不能让人误判成"只有一个示例联系人"
    assert.equal(result.ambiguous, true);
    assert.equal(result.binding_required, true);
    assert.equal(result.default_contact, null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("remote contacts report the first page or a distinguishable local fallback", (t) => {
  const home = seedHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const preload = join(home, "fake-oab.mjs");
  const sessionModule = pathToFileURL(join(ROOT, "src", "auth", "api-session.js"));
  writeFileSync(preload, `
    import assert from 'node:assert/strict';
    import { ApiSession, SessionExpiredError } from ${JSON.stringify(sessionModule.href)};
    ApiSession.prototype.init = () => assert.fail("contacts attempted auth recovery");
    ApiSession.prototype.loadPersisted = () => process.env.FIXTURE_OAB !== "missing";
    ApiSession.prototype.searchOAB = async (_query, { limit, readOnly }) => {
      assert.equal(limit, 200);
      assert.equal(readOnly, true);
      if (process.env.FIXTURE_OAB === "rejected") throw new SessionExpiredError("fixture", 401, "synthetic");
      return Array.from({ length: limit }, (_, index) => ({
        name: "示例联系人", email: "found" + index + "@example.invalid",
      }));
    };
  `);
  for (const fixture of ["ready", "missing", "rejected"]) {
    const result = spawnSync(process.execPath, ["--import", preload, join(ROOT, "scripts/pipeline/query-emails.js"),
      "contacts", "示例联系人", "--all", "--remote", "--agent-json"], {
      cwd: ROOT, encoding: "utf8",
      env: { ...process.env, ZYMAIL_HOME: home, FIXTURE_OAB: fixture, NO_COLOR: "1" },
    });
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.code, "QUERY_READY");
    assert.equal(payload.side_effects.local_write, false);
    assert.equal(payload.side_effects.remote_read, fixture !== "missing");
    assert.equal(payload.data.binding_required, true);
    if (fixture === "ready") {
      assert.deepEqual(payload.data.remote, {
        status: "ready", coverage: "first_page", fetched: 200, limit: 200,
        limit_reached: true, continuation_available: false,
      });
      assert.equal(payload.data.returned, 202);
    } else {
      assert.deepEqual(payload.data.remote, { status: "local_fallback", coverage: "none",
        reason: fixture === "missing" ? "session_unavailable" : "session_rejected" });
      assert.equal(payload.data.returned, 2);
    }
  }
});
