import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

const testHome = mkdtempSync(join(tmpdir(), "zymail-priority-history-"));
process.env.HOME = testHome;
process.env.USERPROFILE = testHome;
process.env.LOCALAPPDATA = join(testHome, "local-app-data");
process.env.ZYMAIL_HOME = join(testHome, "zymail");
process.env.XDG_DATA_HOME = join(testHome, "xdg");
mkdirSync(process.env.ZYMAIL_HOME);
writeFileSync(join(process.env.ZYMAIL_HOME, "config.toml"), '[user]\nemail = "owner@example.test"\n');

const { createDatabase } = await import("../src/db/driver.js");
const { getWebuiDataVersion, initSchema } = await import("../src/db/index.js");
const { paths } = await import("../src/paths.js");
const { maintenanceLockPath } = await import("../src/services/maintenance-lock.js");
const { PRIORITY_RULE_VERSION } = await import("../src/services/priority-rule-matcher.js");
const { createPriorityRuleStore } = await import("../src/services/priority-rule-store.js");
const { buildWebuiServer } = await import("../src/webui/server.js");

test.after(() => rmSync(testHome, { recursive: true, force: true }));

const HOST = "127.0.0.1:12345";
const SENDER = "finance@example.test";
const OTHER = "other@example.test";
const RULE = {
  id: "fixed-finance", type: "sender", match: "exact", pattern: SENDER, level: "P0", source: "user", enabled: true,
};
const HEADERS = {
  host: HOST, origin: `http://${HOST}`, "content-type": "application/json",
  "x-zymail-ui": "1", "sec-fetch-site": "same-origin",
};

async function openFixture(t, { persistent = false, rules = [RULE] } = {}) {
  const dir = mkdtempSync(join(testHome, "fixture-"));
  const distDir = join(dir, "dist");
  mkdirSync(distDir);
  writeFileSync(join(distDir, "index.html"), "<!doctype html><html><head><title>Zy-Mail</title></head><body></body></html>");
  const filePath = join(dir, "rules.json");
  const storeOptions = { filePath, configValue: { watched: {} } };
  const store = createPriorityRuleStore(storeOptions);
  const revision = rules.length === 0 ? 1 : store.replace({ revision: 1, rules }).revision;
  const db = createDatabase(persistent ? join(dir, "fixture.db") : ":memory:");
  initSchema(db);
  let app;
  t.after(async () => {
    await app?.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  app = await buildWebuiServer({ distDir, db, strictHost: true, priorityRuleStore: store, backgroundSync: false });
  const page = await app.inject({ method: "GET", url: "/", headers: { host: HOST } });
  const nonce = page.body.match(/name="zymail-bootstrap-nonce" content="([A-Za-z0-9_-]+)"/)?.[1];
  assert.ok(nonce);
  const session = await app.inject({ method: "POST", url: "/api/local-session/bootstrap", headers: HEADERS, payload: { nonce } });
  assert.equal(session.statusCode, 200);
  const headers = { ...HEADERS, cookie: session.headers["set-cookie"].split(";", 1)[0] };
  const send = (action, payload, overrideHeaders = {}) => app.inject({
    method: "POST", url: `/api/priority-rules/history/${action}`,
    headers: { ...headers, ...overrideHeaders }, payload,
  });
  const preview = (sender) => send("preview", { revision, ...(sender === undefined ? {} : { sender }) });
  const apply = (previewToken, sender) => send("apply", {
    revision, preview_token: previewToken, ...(sender === undefined ? {} : { sender }),
  });
  const openTriage = (id) => app.inject({
    method: "PATCH", url: `/api/emails/${id}/triage`, headers, payload: { state: "open", version: 0 },
  });
  return { db, app, send, preview, apply, openTriage, revision, filePath, storeOptions, headers };
}

function addMail(db, id, { sender = SENDER, direction = "inbound", body = "synthetic-private-body", to = "owner@example.test" } = {}) {
  db.prepare(`INSERT INTO emails (id, message_id, from_addr, subject, text_body, direction, to_addr)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, `mid-${id}`, sender, "synthetic-private-subject", body, direction, to);
}

function addClass(db, id, level, classifiedBy = "rule", intent = null, confidence = null) {
  db.prepare(`INSERT INTO classifications (email_id, level, classified_by, intent, confidence) VALUES (?, ?, ?, ?, ?)`)
    .run(id, level, classifiedBy, intent, confidence);
}

const NUM_WRITES = "SELECT total_changes() AS count";

test("history API authenticates, previews read-only, and applies exactly the scoped plan", async (t) => {
  const { db, app, send, preview, apply, revision } = await openFixture(t);
  addMail(db, 1);
  addClass(db, 1, "P2");
  addClass(db, 1, "P1", "agent");
  addMail(db, 2);
  addClass(db, 2, "P2");
  addClass(db, 2, "P1", "user");
  addMail(db, 3);
  addClass(db, 3, "P0", "agent", "spam");
  addMail(db, 4);
  addClass(db, 4, "P0");
  db.prepare("INSERT INTO email_triage (email_id, state) VALUES (2, 'spam')").run();
  db.prepare("INSERT INTO email_triage (email_id, state) VALUES (4, 'spam')").run();
  addMail(db, 5, { direction: "outbound" });
  addMail(db, 6, { sender: OTHER });
  addMail(db, 7);
  addClass(db, 7, "P0");
  db.prepare("INSERT INTO senders (email_addr, total_sent, p0_count, p1_count, p2_count) VALUES (?, 5, 1, 0, 4)").run(SENDER);

  const unauthenticated = await app.inject({
    method: "POST", url: "/api/priority-rules/history/preview", headers: HEADERS, payload: { revision },
  });
  assert.equal(unauthenticated.statusCode, 401);
  assert.equal(unauthenticated.json().code, "LOCAL_SESSION_REQUIRED");
  assert.equal((await send("preview", { revision }, { host: "invalid.example.test" })).statusCode, 403);
  assert.equal((await send("preview", { revision }, { origin: "https://unrelated.example.test" })).statusCode, 403);
  assert.equal((await send("preview", { revision, sender: "Display Name <finance@example.test>" })).json().code, "INPUT_INVALID");
  assert.equal((await send("preview", { revision, limit: 1 })).statusCode, 400);
  assert.equal((await send("apply", { revision })).statusCode, 400);

  const versionBefore = getWebuiDataVersion(db);
  const writesBefore = db.prepare(NUM_WRITES).get().count;
  const proposed = await preview(" Finance@Example.Test ");
  assert.equal(proposed.statusCode, 200, proposed.body);
  const { preview_token: token, ...projection } = proposed.json();
  assert.ok(token);
  assert.equal(proposed.headers["cache-control"], "no-store");
  assert.doesNotMatch(proposed.body, /synthetic-private|example\.test/);
  assert.deepEqual(projection, {
    revision, scanned: 5, changed: 4, reason_only: 1, preserved_manual: 1, unchanged: 0,
    samples: [
      { email_id: 1, from_level: "P1", to_level: "P0" },
      { email_id: 3, from_level: "P0", to_level: "P2" },
      { email_id: 4, from_level: "P0", to_level: "P2" },
      { email_id: 7, from_level: "P0", to_level: "P0" },
    ],
  });
  assert.equal(db.prepare(NUM_WRITES).get().count, writesBefore);
  assert.equal(getWebuiDataVersion(db), versionBefore);
  assert.equal((await apply(token, OTHER)).statusCode, 409);

  // New mail outside the confirmed sender scope does not expand or stale it.
  addMail(db, 8, { sender: OTHER });
  const committed = await apply(token, SENDER);
  assert.equal(committed.statusCode, 200, committed.body);
  assert.deepEqual(committed.json(), { revision, applied: 4, preserved_manual: 1 });
  assert.equal(getWebuiDataVersion(db), versionBefore + 1);
  assert.equal(Number(committed.headers["x-zymail-data-version"]), versionBefore + 1);
  const fixedRows = db.prepare(`SELECT email_id, level, reason_code, rule_version, evidence_json
    FROM classifications WHERE reason_code = 'priority_fixed' ORDER BY email_id`).all();
  assert.deepEqual(fixedRows.map((row) => row.email_id), [1, 7]);
  for (const row of fixedRows) {
    assert.equal(row.level, "P0");
    assert.equal(row.rule_version, PRIORITY_RULE_VERSION);
    assert.equal(JSON.parse(row.evidence_json).rule_id, RULE.id);
  }
  const detail = await app.inject({ method: "GET", url: "/api/emails/1", headers: { host: HOST } });
  assert.equal(detail.statusCode, 200, detail.body);
  assert.equal(detail.json().email.level, "P0");
  for (const id of [2, 3, 4]) {
    const spam = await app.inject({ method: "GET", url: `/api/emails/${id}`, headers: { host: HOST } });
    assert.equal(spam.json().email.triage_state, "spam");
    assert.equal(spam.json().email.level, id === 2 ? "P1" : "P2");
  }
  const sender = db.prepare("SELECT total_sent, p0_count, p1_count, p2_count FROM senders WHERE email_addr = ?").get(SENDER);
  assert.deepEqual({ ...sender }, { total_sent: 5, p0_count: 2, p1_count: 1, p2_count: 2 });
  const writesAfter = db.prepare(NUM_WRITES).get().count;
  assert.deepEqual((await apply(token, SENDER)).json(), committed.json());
  assert.equal(db.prepare(NUM_WRITES).get().count, writesAfter);
  assert.equal((await preview(SENDER)).json().changed, 0);
});

test("history rejects newly arrived candidates, user changes and rules replaced by another store", async (t) => {
  const { db, preview, apply, storeOptions, revision } = await openFixture(t);
  addMail(db, 1);
  let token = (await preview()).json().preview_token;
  addMail(db, 2);
  const arrived = await apply(token);
  assert.equal(arrived.statusCode, 409);
  assert.equal(arrived.json().code, "PRIORITY_RULE_HISTORY_STALE");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM classifications").get().count, 0);

  token = (await preview()).json().preview_token;
  addClass(db, 1, "P1", "user");
  assert.equal((await apply(token)).statusCode, 409);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM classifications WHERE classified_by = 'rule'").get().count, 0);

  token = (await preview()).json().preview_token;
  createPriorityRuleStore(storeOptions).replace({ revision, rules: [{ ...RULE, level: "P2" }] });
  assert.equal((await apply(token)).statusCode, 409);
  assert.equal((await preview()).statusCode, 409);
});

test("history commit and rule publication share the same writer lock", async (t) => {
  const { db, preview, apply, revision, filePath, storeOptions } = await openFixture(t);
  addMail(db, 1);
  addClass(db, 1, "P2");
  const token = (await preview()).json().preview_token;
  const lock = createDatabase(`${filePath}.lock`);
  try {
    lock.exec("BEGIN IMMEDIATE");
    const busy = await apply(token);
    assert.equal(busy.statusCode, 503, busy.body);
    assert.equal(busy.json().code, "PRIORITY_RULE_HISTORY_UNAVAILABLE");
    assert.equal(db.prepare("SELECT level FROM classifications WHERE email_id = 1").get().level, "P2");
  } finally {
    lock.close();
  }

  const peer = createPriorityRuleStore(storeOptions);
  const draft = { revision, rules: [{ ...RULE, level: "P1", mode: "fixed" }] };
  const exec = db.exec;
  let concurrentError;
  try {
    db.exec = (sql) => {
      if (sql === "COMMIT") {
        try { peer.replace(draft); }
        catch (error) { concurrentError = error; }
      }
      return exec(sql);
    };
    const applied = await apply(token);
    assert.equal(applied.statusCode, 200, applied.body);
    assert.equal(applied.json().applied, 1);
    assert.equal(concurrentError?.code, "PRIORITY_RULES_CONFLICT");
  } finally {
    db.exec = exec;
  }
  assert.equal(db.prepare("SELECT level FROM classifications WHERE email_id = 1").get().level, "P0");
  assert.equal(peer.replace(draft).revision, revision + 1);
});

test("history scopes Unicode senders by exact folded mailbox and handles an empty match", async (t) => {
  const address = "équipe@example.test";
  const { db, preview, apply } = await openFixture(t, {
    rules: [{ ...RULE, pattern: address, level: "P2" }],
  });
  addMail(db, 1, { sender: "Équipe@example.test" });
  addMail(db, 2, { sender: " éQUIPE@EXAMPLE.TEST " });
  addMail(db, 3, { sender: "equipe@example.test" });
  addMail(db, 4, { sender: "Équipe@example.test", direction: "outbound" });
  addMail(db, 5, { sender: "bureau-équipe@example.test" });

  const missing = await preview("autre@example.test");
  assert.equal(missing.statusCode, 200, missing.body);
  assert.equal(missing.json().scanned, 0);
  assert.deepEqual(missing.json().samples, []);
  const emptyApply = await apply(missing.json().preview_token, "AUTRE@EXAMPLE.TEST");
  assert.equal(emptyApply.statusCode, 200, emptyApply.body);
  assert.equal(emptyApply.json().applied, 0);

  const scoped = await preview("ÉQUIPE@EXAMPLE.TEST");
  assert.equal(scoped.statusCode, 200, scoped.body);
  assert.equal(scoped.json().scanned, 2);
  assert.deepEqual(scoped.json().samples.map((row) => row.email_id), [1, 2]);
  const committed = await apply(scoped.json().preview_token, address);
  assert.equal(committed.statusCode, 200, committed.body);
  assert.equal(committed.json().applied, 2);
  assert.deepEqual(db.prepare("SELECT email_id FROM classifications ORDER BY email_id").all().map((row) => row.email_id), [1, 2]);
});

test("scoped history preview keeps one SQLite snapshot while mail arrives", async (t) => {
  const { db, preview, apply } = await openFixture(t, { persistent: true });
  db.pragma("journal_mode = WAL");
  addMail(db, 1);
  const concurrent = createDatabase(db.path);
  const prepare = db.prepare;
  try {
    db.prepare = (sql) => {
      // Split the writer exactly between resolving raw addresses and scanning
      // their mail. The new row uses a spelling already selected in step one.
      if (sql.includes("WITH scoped_emails")) {
        db.prepare = prepare;
        addMail(concurrent, 2);
      }
      return prepare(sql);
    };
    const result = await preview(SENDER);
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.json().scanned, 1);
    assert.deepEqual(result.json().samples.map((row) => row.email_id), [1]);
    const stale = await apply(result.json().preview_token, SENDER);
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().code, "PRIORITY_RULE_HISTORY_STALE");
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM classifications").get().count, 0);
  } finally {
    db.prepare = prepare;
    concurrent.close();
  }
});

test("history preview does not materialize missing rules and limits samples independently of counts", async (t) => {
  const { db, send, preview, filePath, revision, storeOptions } = await openFixture(t, { rules: [] });
  const empty = await preview();
  assert.equal(empty.statusCode, 200, empty.body);
  assert.equal(existsSync(filePath), false);
  for (let id = 1; id <= 30; id += 1) addMail(db, id);
  const saved = createPriorityRuleStore(storeOptions).replace({ revision, rules: [RULE] });
  const result = await send("preview", { revision: saved.revision });
  assert.equal(result.statusCode, 200, result.body);
  assert.equal(result.json().scanned, 30);
  assert.equal(result.json().changed, 30);
  assert.equal(result.json().samples.length, 20);
  assert.deepEqual(result.json().samples[0], { email_id: 1, from_level: null, to_level: "P0" });
});

test("history reapplies the system decision after a fixed rule is removed and does not mark fresh spam", async (t) => {
  const { app, db, preview, apply, send, storeOptions, revision } = await openFixture(t, {
    rules: [{ ...RULE, level: "P2" }],
  });
  addMail(db, 1);
  addClass(db, 1, "P0");
  addMail(db, 2, { sender: "marketing@example.net", body: "Click here to unsubscribe" });
  addClass(db, 2, "P0");
  const initial = (await preview()).json();
  assert.deepEqual(initial.samples, [1, 2].map((email_id) => ({ email_id, from_level: "P0", to_level: "P2" })));
  const applied = await apply(initial.preview_token);
  assert.equal(applied.statusCode, 200, applied.body);
  const promoted = await app.inject({ method: "GET", url: "/api/emails/2", headers: { host: HOST } });
  assert.equal(promoted.json().email.level, "P2");
  assert.equal(promoted.json().email.triage_state, null);
  assert.equal(promoted.json().email.intent, null);

  const saved = createPriorityRuleStore(storeOptions).replace({ revision, rules: [] });
  const next = (await send("preview", { revision: saved.revision })).json();
  assert.deepEqual(next.samples, [{ email_id: 1, from_level: "P2", to_level: "P0" }]);
  assert.equal((await send("apply", { revision: saved.revision, preview_token: next.preview_token })).statusCode, 200);
  const restored = await app.inject({ method: "GET", url: "/api/emails/1", headers: { host: HOST } });
  assert.equal(restored.json().email.level, "P0");
  assert.equal(restored.json().email.reason_code, "system_direct");
});

test("history follows effective spam state and keeps existing intent and confidence", async (t) => {
  const { app, db, preview, apply } = await openFixture(t);
  addMail(db, 1);
  addClass(db, 1, "P2", "rule", "spam", 0.45);
  addClass(db, 1, "P1", "agent", "action", 0.75);
  addMail(db, 2);
  addClass(db, 2, "P2", "rule", "inform", 0.3);
  addClass(db, 2, "P0", "agent", "spam", 0.9);
  db.prepare("INSERT INTO email_triage (email_id, state) VALUES (2, 'open')").run();
  addMail(db, 3);
  addClass(db, 3, "P2", "agent", "inform", 0.8);

  const result = (await preview()).json();
  assert.deepEqual(result.samples, [
    { email_id: 1, from_level: "P1", to_level: "P0" },
    { email_id: 2, from_level: "P0", to_level: "P0" },
    { email_id: 3, from_level: "P2", to_level: "P0" },
  ]);
  assert.equal((await apply(result.preview_token)).statusCode, 200);
  const rules = db.prepare(`SELECT email_id, level, intent, confidence FROM classifications
    WHERE classified_by = 'rule' ORDER BY email_id`).all();
  assert.deepEqual(rules.map((row) => ({ ...row })), [
    { email_id: 1, level: "P0", intent: "spam", confidence: 0.45 },
    { email_id: 2, level: "P0", intent: "inform", confidence: 0.3 },
    { email_id: 3, level: "P0", intent: "inform", confidence: 0.8 },
  ]);
  const hiddenSpam = await app.inject({ method: "GET", url: "/api/emails/1", headers: { host: HOST } });
  assert.equal(hiddenSpam.json().email.intent, "action");
  assert.notEqual(hiddenSpam.json().email.triage_state, "spam");
  const open = await app.inject({ method: "GET", url: "/api/emails/2", headers: { host: HOST } });
  assert.equal(open.json().email.triage_state, "open");
});

test("history honors an explicit release of inferred spam without ignoring heuristics for ordinary open mail", async (t) => {
  const sender = "marketing@example.net";
  const { app, db, preview, apply, openTriage } = await openFixture(t, {
    rules: [{ ...RULE, pattern: sender }],
  });
  const body = "Click here to unsubscribe";
  addMail(db, 1, { sender, body });
  addClass(db, 1, "P2", "rule", "spam", 0.7);
  addMail(db, 2, { sender, body });
  addClass(db, 2, "P2");
  db.prepare("UPDATE classifications SET reason_code = 'spam' WHERE email_id = 2").run();
  for (const id of [1, 2]) {
    const response = await openTriage(id);
    assert.equal(response.statusCode, 200, response.body);
  }

  const result = (await preview()).json();
  assert.deepEqual(result.samples, [{ email_id: 1, from_level: "P2", to_level: "P0" }]);
  const committed = await apply(result.preview_token);
  assert.equal(committed.statusCode, 200, committed.body);
  const rescued = await app.inject({ method: "GET", url: "/api/emails/1", headers: { host: HOST } });
  assert.equal(rescued.json().email.triage_state, "open");
  assert.equal(rescued.json().email.level, "P0");
  assert.equal(rescued.json().email.reason_code, "priority_fixed");
  assert.equal(rescued.json().email.intent, "spam");
  assert.equal((await preview()).json().changed, 0);
});

test("history honors single and bulk spam rescues without relying on saved spam intent", async (t) => {
  const sender = "marketing@example.net";
  const { app, db, headers, preview, apply } = await openFixture(t, { rules: [{ ...RULE, pattern: sender }] });
  for (const id of [1, 2, 3]) {
    addMail(db, id, { sender, body: "Click here to unsubscribe" });
    addClass(db, id, "P2");
  }
  const patchTriage = async (url, payload) => {
    const response = await app.inject({ method: "PATCH", url, headers, payload });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  const single = (state, version) => patchTriage("/api/emails/1/triage", { state, version });
  const batch = (state, email_ids) => patchTriage("/api/emails/triage", { state, email_ids });
  const rescueMarkers = () => db.prepare("SELECT restored_from_spam FROM email_triage ORDER BY email_id").all()
    .map((row) => row.restored_from_spam);

  await single("spam", 0);
  const rescued = await single("open", 1);
  assert.equal(rescued.triage.version, 2);
  assert.equal(Object.hasOwn(rescued.triage, "restored_from_spam"), false);
  await single("handled", 2);
  await batch("spam", [2]);
  await batch("open", [2, 3]);
  await batch("handled", [2, 3]);
  assert.deepEqual(rescueMarkers(), [1, 1, 0]);

  const result = (await preview()).json();
  assert.deepEqual(result.samples, [1, 2].map((email_id) => ({ email_id, from_level: "P2", to_level: "P0" })));
  const applied = await apply(result.preview_token);
  assert.equal(applied.statusCode, 200, applied.body);
  for (const id of [1, 2, 3]) {
    const { email } = (await app.inject({ method: "GET", url: `/api/emails/${id}`, headers })).json();
    assert.equal(email.intent, null);
    assert.equal(email.level, id === 3 ? "P2" : "P0");
    assert.equal(email.triage_state, "handled");
  }

  await single("spam", 3);
  await batch("spam", [2]);
  assert.deepEqual(rescueMarkers(), [0, 0, 0]);
  const respam = (await preview()).json();
  assert.deepEqual(respam.samples, [1, 2].map((email_id) => ({ email_id, from_level: "P0", to_level: "P2" })));
});

test("history restores matching watch evidence for legacy mail already at P1", async (t) => {
  const { app, db, preview, apply } = await openFixture(t, {
    rules: [{ ...RULE, level: "P1", mode: "watch" }],
  });
  addMail(db, 1, { to: "other@example.test" });
  addClass(db, 1, "P1");
  const result = (await preview()).json();
  assert.equal(result.reason_only, 1);
  assert.deepEqual(result.samples, [{ email_id: 1, from_level: "P1", to_level: "P1" }]);
  const committed = await apply(result.preview_token);
  assert.equal(committed.statusCode, 200, committed.body);
  const detail = await app.inject({ method: "GET", url: "/api/emails/1", headers: { host: HOST } });
  assert.equal(detail.json().email.reason_code, "priority_watch");
  assert.equal((await preview()).json().changed, 0);
});

test("history reports and refreshes reason-only changes for fixed and watched rules", async (t) => {
  const fixed = { ...RULE, type: "keyword", match: "contains", pattern: "invoice", level: "P2" };
  const watch = { ...fixed, id: "watch-notice", pattern: "notice", level: "P1", mode: "watch" };
  const { app, db, preview, apply, send, storeOptions, revision } = await openFixture(t, { rules: [fixed, watch] });
  addMail(db, 1, { body: "monthly invoice" });
  addMail(db, 2, { body: "team notice", to: "another@example.test" });
  assert.equal((await apply((await preview()).json().preview_token)).statusCode, 200);
  const saved = createPriorityRuleStore(storeOptions).replace({
    revision,
    rules: [{ ...fixed, pattern: "monthly invoice" }, { ...watch, pattern: "team notice" }],
  });
  const result = (await send("preview", { revision: saved.revision })).json();
  assert.equal(result.reason_only, 2);
  assert.deepEqual(result.samples, [
    { email_id: 1, from_level: "P2", to_level: "P2" },
    { email_id: 2, from_level: "P1", to_level: "P1" },
  ]);
  const committed = await send("apply", { revision: saved.revision, preview_token: result.preview_token });
  assert.equal(committed.statusCode, 200, committed.body);
  for (const [id, pattern] of [[1, /monthly invoice/], [2, /team notice/]]) {
    const detail = await app.inject({ method: "GET", url: `/api/emails/${id}`, headers: { host: HOST } });
    assert.match(detail.json().email.reasoning, pattern);
  }
});

test("history apply honors maintenance and rolls back partial failure before retrying", async (t) => {
  const { db, preview, apply } = await openFixture(t, { persistent: true });
  t.after(() => rmSync(paths.migrationBackups, { recursive: true, force: true }));
  db.pragma("journal_mode = WAL");
  addMail(db, 1);
  addMail(db, 2);
  assert.ok(existsSync(`${db.path}-wal`));
  const backupFiles = () => existsSync(paths.migrationBackups) ? readdirSync(paths.migrationBackups).sort() : [];
  assert.deepEqual(backupFiles(), []);
  const lock = maintenanceLockPath();
  mkdirSync(dirname(lock), { recursive: true });
  writeFileSync(lock, "invalid lock");
  t.after(() => rmSync(lock, { force: true }));
  const result = await preview();
  assert.equal(result.statusCode, 200, result.body);
  const token = result.json().preview_token;
  const locked = await apply(token);
  assert.equal(locked.statusCode, 503, locked.body);
  assert.equal(locked.json().code, "PRIORITY_RULE_HISTORY_UNAVAILABLE");
  assert.deepEqual(backupFiles(), []);
  rmSync(lock);

  const versionBefore = getWebuiDataVersion(db);
  db.exec(`CREATE TRIGGER fail_second_history_row BEFORE INSERT ON classifications WHEN NEW.email_id = 2
    BEGIN SELECT RAISE(ABORT, 'synthetic partial failure'); END`);
  const failed = await apply(token);
  assert.equal(failed.statusCode, 500, failed.body);
  assert.doesNotMatch(failed.body, /synthetic partial failure/);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM classifications").get().count, 0);
  assert.equal(getWebuiDataVersion(db), versionBefore);
  assert.equal(existsSync(lock), false);
  assert.deepEqual(backupFiles(), []);

  db.exec("DROP TRIGGER fail_second_history_row");
  const retried = await apply(token);
  assert.equal(retried.statusCode, 200, retried.body);
  assert.equal(retried.json().applied, 2);
  const backups = backupFiles();
  assert.equal(backups.length, 2);
  const backupPath = join(paths.migrationBackups, backups[0]);
  assert.equal(backups[1], `${backups[0]}.manifest.json`);
  assert.equal(JSON.parse(readFileSync(`${backupPath}.manifest.json`, "utf8")).wal_safe, true);
  const saved = createDatabase(backupPath, { readonly: true });
  try {
    assert.equal(saved.prepare("SELECT COUNT(*) AS count FROM emails").get().count, 2);
    assert.equal(saved.prepare("SELECT COUNT(*) AS count FROM classifications").get().count, 0);
  } finally {
    saved.close();
  }
  assert.deepEqual((await apply(token)).json(), retried.json());
  const unchanged = await preview();
  assert.equal(unchanged.json().changed, 0);
  assert.equal((await apply(unchanged.json().preview_token)).json().applied, 0);
  assert.deepEqual(backupFiles(), backups);
});

test("committed history retains the three latest complete snapshots and preserves unrelated files", async (t) => {
  const { db, preview, apply } = await openFixture(t, { persistent: true });
  db.pragma("journal_mode = WAL");
  mkdirSync(paths.migrationBackups, { recursive: true });
  const migrationName = "mail.db.migration-fixture.sqlite";
  const incompleteName = "mail.db.priority-history-27adf737-a1d5-44f3-baca-4e1dbdc597c9.sqlite";
  writeFileSync(join(paths.migrationBackups, migrationName), "unrelated");
  writeFileSync(join(paths.migrationBackups, incompleteName), "incomplete");
  writeFileSync(join(paths.migrationBackups, `${incompleteName}.manifest.json`), "{}");

  const created = [];
  const names = () => readdirSync(paths.migrationBackups);
  for (let id = 1; id <= 5; id += 1) {
    addMail(db, id);
    addClass(db, id, "P2");
    const result = (await preview()).json();
    const applied = await apply(result.preview_token);
    assert.equal(applied.statusCode, 200, applied.body);
    assert.equal(applied.json().applied, 1);
    const newest = names().find((name) => name.startsWith("mail.db.priority-history-")
      && name.endsWith(".sqlite") && name !== incompleteName && !created.includes(name));
    assert.ok(newest);
    created.push(newest);
  }

  assert.deepEqual(names().sort(), [
    migrationName, incompleteName, `${incompleteName}.manifest.json`,
    ...created.slice(-3).flatMap((name) => [name, `${name}.manifest.json`]),
  ].sort());
  const saved = createDatabase(join(paths.migrationBackups, created.at(-1)), { readonly: true });
  try {
    assert.equal(saved.prepare("SELECT level FROM classifications WHERE email_id = 5").get().level, "P2");
  } finally {
    saved.close();
  }
});
