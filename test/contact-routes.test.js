import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildWebuiServer } from "../src/webui/server.js";
import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { newPublicId } from "../src/workspace/ids.js";

const HOST = "127.0.0.1:12345";
const ORIGIN = `http://${HOST}`;

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "zy-contact-routes-"));
  const distDir = join(root, "dist");
  await mkdir(distDir, { recursive: true });
  await writeFile(join(distDir, "index.html"), "<!doctype html><html><head></head><body>ZyMail</body></html>");
  const db = createDatabase(":memory:");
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
    .run("contact@example.test", "示例联系人", "经理", "研发/应用组");
  db.prepare("INSERT INTO entities (type, name, email_addr) VALUES ('person', ?, ?)")
    .run("李雷", "lilei@example.test");
  db.prepare("INSERT INTO emails (subject, from_name, from_addr, to_addr, cc_addr) VALUES (?, ?, ?, ?, ?)")
    .run("历史往来", "韩梅梅", "hanmeimei@example.test", "zy@example.test", "");
  const app = await buildWebuiServer({ db, distDir, localSessionHosts: [HOST] });
  t.after(async () => {
    await app.close();
    db.close();
  });
  return { app, db };
}

async function sessionCookie(app) {
  const page = await app.inject({ method: "GET", url: "/", headers: { host: HOST } });
  const nonce = page.body.match(/name="zymail-bootstrap-nonce" content="([A-Za-z0-9_-]+)"/)?.[1];
  assert.ok(nonce);
  const response = await app.inject({
    method: "POST",
    url: "/api/local-session/bootstrap",
    headers: {
      host: HOST,
      origin: ORIGIN,
      "content-type": "application/json",
      "x-zymail-ui": "1",
      "sec-fetch-site": "same-origin",
    },
    payload: { nonce },
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.headers["set-cookie"].split(";", 1)[0];
}

test("contacts search requires the local session and returns merged local candidates", async (t) => {
  const { app } = await fixture(t);
  const missingSession = await app.inject({
    method: "GET",
    url: "/api/contacts?query=%E7%A4%BA%E4%BE%8B%E8%81%94%E7%B3%BB%E4%BA%BA",
    headers: { host: HOST },
  });
  assert.equal(missingSession.statusCode, 401);
  assert.equal(missingSession.json().code, "LOCAL_SESSION_REQUIRED");

  const cookie = await sessionCookie(app);
  const response = await app.inject({
    method: "GET",
    url: "/api/contacts?query=%E7%A4%BA%E4%BE%8B%E8%81%94%E7%B3%BB%E4%BA%BA&limit=20",
    headers: { host: HOST, cookie },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.deepEqual(response.json().candidates[0], {
    name: "示例联系人",
    email: "contact@example.test",
    source: "oab (经理, 应用组)",
    duty: "经理",
    dept: "研发/应用组",
  });
});

test("contacts search validates query shape and bounds results", async (t) => {
  const { app } = await fixture(t);
  const cookie = await sessionCookie(app);
  const unknown = await app.inject({
    method: "GET",
    url: "/api/contacts?query=li&unexpected=x",
    headers: { host: HOST, cookie },
  });
  assert.equal(unknown.statusCode, 400);
  assert.equal(unknown.json().code, "CONTACT_QUERY_INVALID");

  const invalid = await app.inject({
    method: "GET",
    url: `/api/contacts?query=${encodeURIComponent("a\u0000b")}`,
    headers: { host: HOST, cookie },
  });
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.json().code, "CONTACT_QUERY_INVALID");

  const bounded = await app.inject({
    method: "GET",
    url: "/api/contacts?query=example&limit=1",
    headers: { host: HOST, cookie },
  });
  assert.equal(bounded.statusCode, 200, bounded.body);
  assert.equal(bounded.json().candidates.length, 1);
  assert.match(bounded.json().request_id, /^req_/);
});

test("contacts search rejects a non-local host even with a cookie", async (t) => {
  const { app } = await fixture(t);
  const cookie = await sessionCookie(app);
  const response = await app.inject({
    method: "GET",
    url: "/api/contacts?query=alice",
    headers: { host: "localhost:12345", cookie },
  });
  assert.equal(response.statusCode, 403);
  assert.equal(response.json().code, "INVALID_HOST");
});

test("contacts search resolves pinyin initials via HTTP API", async (t) => {
  const { app } = await fixture(t);
  const cookie = await sessionCookie(app);
  const response = await app.inject({
    method: "GET",
    url: "/api/contacts?query=sllxr",
    headers: { host: HOST, cookie },
  });
  assert.equal(response.statusCode, 200, response.body);
  const candidates = response.json().candidates;
  assert.ok(candidates.length > 0);
  assert.equal(candidates[0].name, "示例联系人");
});

test("contacts search prioritizes same-org and sibling-org candidates when userEmail is set", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "zy-contact-routes-org-"));
  const distDir = join(root, "dist");
  await mkdir(distDir, { recursive: true });
  await writeFile(join(distDir, "index.html"), "<!doctype html><html><head></head><body>ZyMail</body></html>");
  const db = createDatabase(":memory:");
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
  const insert = db.prepare("INSERT INTO oab_contacts (email, name, duty, dept) VALUES (?, ?, ?, ?)");
  insert.run("other@example.test", "示例联系人", "经理", "东部分部/综合办公室");
  insert.run("sibling@example.test", "示例联系人", "工程师", "总部/研发中心/应用组");
  insert.run("same@example.test", "示例联系人", "处长", "总部/研发中心/平台组");
  insert.run("me@example.test", "本人", "架构师", "总部/研发中心/平台组");

  const app = await buildWebuiServer({
    db,
    distDir,
    localSessionHosts: [HOST],
    userEmail: "me@example.test",
  });
  t.after(async () => {
    await app.close();
    db.close();
  });

  const cookie = await sessionCookie(app);
  const response = await app.inject({
    method: "GET",
    url: "/api/contacts?query=%E7%A4%BA%E4%BE%8B%E8%81%94%E7%B3%BB%E4%BA%BA&limit=10",
    headers: { host: HOST, cookie },
  });
  assert.equal(response.statusCode, 200, response.body);
  const payload = response.json();
  assert.equal(payload.self_dept, "总部/研发中心/平台组");
  const candidates = payload.candidates;
  assert.deepEqual(candidates.map((candidate) => candidate.email), [
    "same@example.test",
    "sibling@example.test",
    "other@example.test",
  ]);
  assert.equal(candidates[0].dept, "总部/研发中心/平台组");
});

test("contacts search omits self_dept when userEmail is unmatched in OAB", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "zy-contact-routes-no-self-"));
  const distDir = join(root, "dist");
  await mkdir(distDir, { recursive: true });
  await writeFile(join(distDir, "index.html"), "<!doctype html><html><head></head><body>ZyMail</body></html>");
  const db = createDatabase(":memory:");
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
    .run("contact@example.test", "示例联系人", "经理", "总部/应用组");

  const app = await buildWebuiServer({
    db,
    distDir,
    localSessionHosts: [HOST],
    userEmail: "unknown@example.test",
  });
  t.after(async () => {
    await app.close();
    db.close();
  });

  const cookie = await sessionCookie(app);
  const response = await app.inject({
    method: "GET",
    url: "/api/contacts?query=%E7%A4%BA%E4%BE%8B%E8%81%94%E7%B3%BB%E4%BA%BA&limit=10",
    headers: { host: HOST, cookie },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal("self_dept" in response.json(), false);
  assert.equal("frequent_emails" in response.json(), false);
  assert.equal("bound_emails" in response.json(), false);
});

test("contacts search applies Strategy A ranking and returns frequent_emails and bound_emails when non-empty", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "zy-contact-routes-strategy-a-"));
  const distDir = join(root, "dist");
  await mkdir(distDir, { recursive: true });
  await writeFile(join(distDir, "index.html"), "<!doctype html><html><head></head><body>ZyMail</body></html>");
  const db = createDatabase(":memory:");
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
  const insert = db.prepare("INSERT INTO oab_contacts (email, name, duty, dept) VALUES (?, ?, ?, ?)");
  insert.run("me@example.test", "本人", "架构师", "总部/研发中心/平台组");
  insert.run("same@example.test", "示例联系人", "工程师", "总部/研发中心/平台组");
  insert.run("freq@example.test", "示例联系人", "经理", "东部分部/综合办公室");
  insert.run("bound@example.test", "示例联系人", "主管", "总部/财务部/预算组");

  const nowIso = new Date().toISOString();
  db.prepare(`
    INSERT INTO emails (message_id, direction, from_addr, to_addr, date, subject)
    VALUES (?, 'outbound', ?, ?, ?, ?)
  `).run("<m1@example.test>", "me@example.test", "示例联系人 <freq@example.test>", nowIso, "Daily sync");

  db.prepare(`
    INSERT INTO contact_bindings (normalized_name, display_name, email, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
  `).run("示例联系人", "示例联系人", "bound@example.test", nowIso, nowIso);

  const app = await buildWebuiServer({
    db,
    distDir,
    localSessionHosts: [HOST],
    userEmail: "me@example.test",
  });
  t.after(async () => {
    await app.close();
    db.close();
  });

  const cookie = await sessionCookie(app);
  const response = await app.inject({
    method: "GET",
    url: "/api/contacts?query=%E7%A4%BA%E4%BE%8B%E8%81%94%E7%B3%BB%E4%BA%BA&limit=10",
    headers: { host: HOST, cookie },
  });
  assert.equal(response.statusCode, 200, response.body);
  const payload = response.json();
  assert.deepEqual(payload.candidates.map((candidate) => candidate.email), [
    "bound@example.test",
    "freq@example.test",
    "same@example.test",
  ]);
  assert.deepEqual(payload.bound_emails, ["bound@example.test"]);
  assert.deepEqual(payload.frequent_emails, ["freq@example.test"]);
  assert.deepEqual(Object.keys(payload.candidates[0]).sort(), ["dept", "duty", "email", "name", "source"]);
});

test("contacts zero-query recommendations and context co-occurrence ranking & validation work over HTTP", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "zy-contact-routes-zero-co-"));
  const distDir = join(root, "dist");
  await mkdir(distDir, { recursive: true });
  await writeFile(join(distDir, "index.html"), "<!doctype html><html><head></head><body>ZyMail</body></html>");
  const db = createDatabase(":memory:");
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
  const insertOab = db.prepare("INSERT INTO oab_contacts (email, name, duty, dept) VALUES (?, ?, ?, ?)");
  insertOab.run("me@example.test", "本人", "架构师", "总部/研发中心/平台组");
  insertOab.run("alice@example.test", "爱丽丝", "架构师", "总部/研发中心/平台组");
  insertOab.run("bob_freq@example.test", "鲍勃", "经理", "总部/研发中心/平台组");
  insertOab.run("wang_freq@example.test", "示例联系人", "专员", "总部/研发中心/平台组");
  insertOab.run("wang_co@example.test", "示例联系人", "主管", "东部分部/综合办公室");

  const nowIso = new Date().toISOString();
  const app = await buildWebuiServer({
    db,
    distDir,
    localSessionHosts: [HOST],
    userEmail: "me@example.test",
  });
  t.after(async () => {
    await app.close();
    db.close();
  });

  const cookie = await sessionCookie(app);

  // 1. Empty outbound history -> zero-query returns empty candidates safely
  const emptyZero = await app.inject({
    method: "GET",
    url: "/api/contacts?limit=8",
    headers: { host: HOST, cookie },
  });
  assert.equal(emptyZero.statusCode, 200, emptyZero.body);
  assert.deepEqual(emptyZero.json().candidates, []);
  assert.equal(emptyZero.json().total, 0);

  // Seed history: bob_freq & wang_freq are globally very frequent (without alice), while wang_co co-occurred with alice
  const insertMail = db.prepare(`
    INSERT INTO emails (message_id, direction, from_addr, to_addr, date, subject)
    VALUES (?, 'outbound', ?, ?, ?, ?)
  `);
  insertMail.run("<f1@x>", "me@example.test", "鲍勃 <bob_freq@example.test>", nowIso, "Freq 1");
  insertMail.run("<f2@x>", "me@example.test", "鲍勃 <bob_freq@example.test>", nowIso, "Freq 2");
  insertMail.run("<f3@x>", "me@example.test", "示例联系人 <wang_freq@example.test>", nowIso, "Wang freq 1");
  insertMail.run("<f4@x>", "me@example.test", "示例联系人 <wang_freq@example.test>", nowIso, "Wang freq 2");
  insertMail.run("<co1@x>", "me@example.test", "爱丽丝 <alice@example.test>, 示例联系人 <wang_co@example.test>", nowIso, "Co-op 1");
  insertMail.run("<co2@x>", "me@example.test", "爱丽丝 <alice@example.test>, 示例联系人 <wang_co@example.test>", nowIso, "Co-op 2");

  // 2. Zero-query without context -> global frequent contacts
  const zeroRecs = await app.inject({
    method: "GET",
    url: "/api/contacts?limit=8",
    headers: { host: HOST, cookie },
  });
  assert.equal(zeroRecs.statusCode, 200, zeroRecs.body);
  const zeroPayload = zeroRecs.json();
  assert.ok(zeroPayload.candidates.length >= 4);
  assert.equal("cooccurring_emails" in zeroPayload, false);
  assert.ok(zeroPayload.frequent_emails.includes("bob_freq@example.test"));

  // 3. Zero-query with context=alice@example.test -> excludes alice, places wang_co first with cooccurring_emails
  const zeroWithCtx = await app.inject({
    method: "GET",
    url: "/api/contacts?limit=8&context=alice%40example.test",
    headers: { host: HOST, cookie },
  });
  assert.equal(zeroWithCtx.statusCode, 200, zeroWithCtx.body);
  const ctxPayload = zeroWithCtx.json();
  assert.equal(ctxPayload.candidates.some((c) => c.email === "alice@example.test"), false);
  assert.equal(ctxPayload.candidates[0].email, "wang_co@example.test");
  assert.deepEqual(ctxPayload.cooccurring_emails, ["wang_co@example.test"]);

  // 4. Typed query with context=alice@example.test -> wang_co ranks ahead of wang_freq
  const typedWithCtx = await app.inject({
    method: "GET",
    url: "/api/contacts?query=%E7%A4%BA%E4%BE%8B%E8%81%94%E7%B3%BB%E4%BA%BA&limit=10&context=alice%40example.test",
    headers: { host: HOST, cookie },
  });
  assert.equal(typedWithCtx.statusCode, 200, typedWithCtx.body);
  const typedPayload = typedWithCtx.json();
  assert.deepEqual(typedPayload.candidates.map((c) => c.email), ["wang_co@example.test", "wang_freq@example.test"]);
  assert.deepEqual(typedPayload.cooccurring_emails, ["wang_co@example.test"]);

  // 5. Validation errors for malformed or oversized context parameter
  const badEmailCtx = await app.inject({
    method: "GET",
    url: "/api/contacts?limit=8&context=not-an-email",
    headers: { host: HOST, cookie },
  });
  assert.equal(badEmailCtx.statusCode, 400);
  assert.equal(badEmailCtx.json().code, "CONTACT_QUERY_INVALID");

  const dupCtx = await app.inject({
    method: "GET",
    url: "/api/contacts?limit=8&context=duplicate-context-a@example.invalid&context=duplicate-context-b@example.invalid",
    headers: { host: HOST, cookie },
  });
  assert.equal(dupCtx.statusCode, 400);
  assert.equal(dupCtx.json().code, "CONTACT_QUERY_INVALID");

  const tooMany = Array.from({ length: 21 }, (_, idx) => `p${idx}@example.test`).join(",");
  const overCtx = await app.inject({
    method: "GET",
    url: `/api/contacts?limit=8&context=${encodeURIComponent(tooMany)}`,
    headers: { host: HOST, cookie },
  });
  assert.equal(overCtx.statusCode, 400);
  assert.equal(overCtx.json().code, "CONTACT_QUERY_INVALID");
});

