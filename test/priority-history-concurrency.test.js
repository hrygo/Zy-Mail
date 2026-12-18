import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { isolatedEnvironment } from "../scripts/lib/task-runner.js";

const root = mkdtempSync(join(tmpdir(), "zymail-priority-concurrency-"));
Object.assign(process.env, isolatedEnvironment(root, process.env));
writeFileSync(join(process.env.ZYMAIL_HOME, "config.toml"), '[user]\nemail = "owner@example.test"\n');
test.after(() => rmSync(root, { recursive: true, force: true }));

const { clearMigrationMarker, closeDb, getDb, getWebuiDataVersion, initSchema, writeMigrationMarker } = await import("../src/db/index.js");
const { readMaintenanceLock } = await import("../src/services/maintenance-lock.js");
const { createPriorityRuleHistoryService } = await import("../src/services/priority-rule-history.js");
const { buildWebuiServer } = await import("../src/webui/server.js");

test("a file-backed history apply yields to HTTP reads while waiting for another SQLite writer", async (t) => {
  const db = getDb(join(root, "workbench.db"));
  initSchema(db);
  const distDir = join(root, "dist");
  mkdirSync(distDir);
  writeFileSync(join(distDir, "index.html"), "<html></html>");
  const app = await buildWebuiServer({ db, distDir, backgroundSync: false });
  t.after(async () => { await app.close(); closeDb(); });

  db.prepare("INSERT INTO emails (message_id, direction, from_addr, subject) VALUES (?, 'inbound', ?, ?)")
    .run("history-fixture", "alerts@intranet", "fixture");
  const request = (action, payload) => app.inject({
    method: "POST", url: `/api/priority-rules/history/${action}`,
    headers: { "x-zymail-ui": "1", "content-type": "application/json" }, payload,
  });
  const input = { revision: 1, sender: "alerts@intranet" };
  let confirmed;
  writeMigrationMarker({ status: "activating" });
  try {
    const preview = await request("preview", input);
    assert.equal(preview.statusCode, 200, preview.body);
    assert.equal(preview.json().changed, 1);
    confirmed = { ...input, preview_token: preview.json().preview_token };
    assert.equal((await request("apply", confirmed)).statusCode, 503);
  } finally {
    clearMigrationMarker();
  }
  const before = getWebuiDataVersion(db);
  db.exec("BEGIN IMMEDIATE");
  const applying = request("apply", confirmed).then((response) => response);
  try {
    const deadline = Date.now() + 3500;
    while (!readMaintenanceLock() && Date.now() < deadline) await delay(10);
    const owner = readMaintenanceLock()?.pid;
    assert.ok(owner && owner !== process.pid, "the background process must own the maintenance lock");
    const concurrent = await app.inject({ method: "GET", url: "/api/priority-rules" });
    assert.equal(concurrent.statusCode, 200);
    assert.equal(concurrent.json().revision, 1);
    assert.equal((await request("apply", confirmed)).statusCode, 503);
  } finally {
    db.exec("ROLLBACK");
  }
  const result = await applying;
  assert.equal(result.statusCode, 200, result.body);
  assert.equal(result.json().applied, 1);
  assert.equal(result.headers["x-zymail-data-version-before"], String(before));
  assert.equal(result.headers["x-zymail-data-version"], String(before + 1));
  const replay = await request("apply", confirmed);
  assert.deepEqual(replay.json(), result.json());
  assert.equal(replay.headers["x-zymail-data-version"], undefined);
  assert.equal(getWebuiDataVersion(db), before + 1);
});

test("a full preview cache keeps every valid confirmation and receipt until expiry", (t) => {
  const db = getDb(":memory:");
  t.after(closeDb);
  initSchema(db);
  db.prepare("INSERT INTO emails (message_id, direction, subject) VALUES (?, 'inbound', ?)").run("cache-fixture", "fixture");
  const history = createPriorityRuleHistoryService(db);
  const input = { revision: 1 };
  const first = history.preview(input);
  const applied = history.apply({ ...input, previewToken: first.preview_token });
  const waiting = history.preview(input);
  for (let i = 2; i < 64; i++) history.preview(input);
  assert.throws(() => history.preview(input), { code: "PRIORITY_RULE_HISTORY_UNAVAILABLE" });
  assert.deepEqual(history.apply({ ...input, previewToken: first.preview_token }), applied);
  assert.equal(history.apply({ ...input, previewToken: waiting.preview_token }).applied, 0);

  const afterExpiry = Date.now() + 16 * 60_000;
  t.mock.method(Date, "now", () => afterExpiry);
  assert.throws(() => history.apply({ ...input, previewToken: first.preview_token }), { code: "PRIORITY_RULE_HISTORY_STALE" });
  assert.equal(history.preview(input).changed, 0);
});

test("unread fetch acknowledges only locally committed messages and retries a skipped capture", async () => {
  const { fetchUnread } = await import("../scripts/pipeline/fetch-unread.js");
  let db = getDb();
  initSchema(db);
  db.exec(`CREATE TEMP TRIGGER temporarily_unavailable BEFORE INSERT ON emails
    WHEN NEW.api_mid = 'retry-mid' BEGIN SELECT RAISE(ABORT, 'capture unavailable'); END`);
  const unread = new Set(["first-mid", "retry-mid"]);
  const marked = [];
  const session = {
    init() {},
    getInboxFids: () => ({ fids: [1], folders: [{ id: 1, name: "inbox" }] }),
    getFolderStats: () => ({ var: { 1: { unreadMessageCount: unread.size } } }),
    scanInboxPages: (_opts, visit) => visit([...unread].map((id) => ({ id, flags: { read: false } }))),
    readMessage: async (mid) => ({
      mid, messageId: mid, from: "notify@example.test", fromAddr: "notify@example.test",
      date: new Date().toISOString(), subject: "fixture", to: ["owner@example.test"], cc: [],
      attachments: [], textBody: "", htmlBody: "",
    }),
    updateMessageInfos(mids) {
      marked.push([...mids]);
      for (const mid of mids) unread.delete(mid);
    },
  };
  try {
    await fetchUnread({ session });
    db = getDb();
    assert.deepEqual(marked, [["first-mid"]]);
    assert.equal(db.prepare("SELECT count(*) AS n FROM emails WHERE is_read=1").get().n, 1);
    await fetchUnread({ session });
    db = getDb();
    assert.deepEqual(marked, [["first-mid"], ["retry-mid"]]);
    assert.equal(db.prepare("SELECT count(*) AS n FROM emails WHERE is_read=1").get().n, 2);
  } finally {
    closeDb();
  }
});
