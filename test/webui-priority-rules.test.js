import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { createPriorityRuleStore } from "../src/services/priority-rule-store.js";
import { MAX_PRIORITY_RULES } from "../src/services/priority-rule-matcher.js";
import { suggestionErrorResponse } from "../src/webui/routes/mail.js";
import { buildWebuiServer } from "../src/webui/server.js";

const NOW = "2026-08-31T09:00:00.000+08:00";
const VALID_RULE = {
  id: "rule-user-1",
  enabled: true,
  type: "sender",
  pattern: "finance@example.test",
  match: "exact",
  level: "P0",
  source: "user",
};

function createFixtureDist() {
  const distDir = mkdtempSync(join(tmpdir(), "zymail-webui-priority-dist-"));
  writeFileSync(join(distDir, "index.html"), "<!doctype html><title>ZyMail</title>");
  return distDir;
}

function createStoreContext({ senders = [], keywords = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "zymail-webui-priority-store-"));
  const filePath = join(root, "priority-rules.json");
  const store = createPriorityRuleStore({
    pathsValue: { priorityRules: filePath },
    configValue: { watched: { senders, keywords } },
    filePath,
    clock: () => NOW,
    idFactory: () => "generated-rule",
  });
  return { root, filePath, store };
}

function createSnapshot(overrides = {}) {
  return {
    schema_version: 1,
    revision: 3,
    updated_at: NOW,
    rules: [VALID_RULE],
    ...overrides,
  };
}

async function createApp({ store, db = createDatabase(":memory:") }) {
  initSchema(db);
  const app = await buildWebuiServer({
    distDir: createFixtureDist(),
    db,
    backgroundSync: false,
    priorityRuleStore: store,
  });
  return { app, db };
}

function mutationHeaders(overrides = {}) {
  return {
    "x-zymail-ui": "1",
    "content-type": "application/json",
    ...overrides,
  };
}

function closeStoreContext(context) {
  rmSync(context.root, { recursive: true, force: true });
}

test("GET /api/priority-rules loads a strict materialized snapshot and exposes only safe metadata", async (t) => {
  const calls = [];
  const store = {
    load(options) {
      calls.push(options);
      return createSnapshot({
        recovered: true,
        degraded: false,
        filePath: "/Users/private/.zymail/data/priority-rules.json",
        path: "/Users/private/.zymail/data/priority-rules.json",
      });
    },
    replace() {
      throw new Error("replace must not be called by GET");
    },
  };
  const { app, db } = await createApp({ store });
  t.after(async () => {
    await app.close();
    db.close();
  });

  const response = await app.inject({ method: "GET", url: "/api/priority-rules" });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), {
    schema_version: 1,
    revision: 3,
    updated_at: NOW,
    rules: [VALID_RULE],
    recovered_from_backup: true,
  });
  assert.deepEqual(calls, [{ materialize: true, strict: true, fresh: true }]);
  assert.equal(response.body.includes("/Users/private"), false);
});

test("GET /api/priority-rules returns migrated watched rules in store order", async (t) => {
  const context = createStoreContext({
    senders: [" Alice@example.test "],
    keywords: ["Budget review"],
  });
  const { app, db } = await createApp({ store: context.store });
  t.after(async () => {
    await app.close();
    db.close();
    closeStoreContext(context);
  });

  const response = await app.inject({ method: "GET", url: "/api/priority-rules" });
  const body = response.json();

  assert.equal(response.statusCode, 200);
  assert.equal(body.revision, 1);
  assert.deepEqual(body.rules.map(({ type, pattern, match, level, source }) => ({
    type,
    pattern,
    match,
    level,
    source,
  })), [
    { type: "sender", pattern: "Alice@example.test", match: "contains", level: "P1", source: "legacy" },
    { type: "keyword", pattern: "Budget review", match: "contains", level: "P1", source: "legacy" },
  ]);
  assert.equal("filePath" in body, false);
  assert.equal(response.body.includes(context.filePath), false);
});

test("PUT /api/priority-rules rejects a missing mutation header before touching the store", async (t) => {
  let replaceCalls = 0;
  const store = {
    load: () => createSnapshot(),
    replace: () => {
      replaceCalls += 1;
      throw new Error("replace must not be called");
    },
  };
  const { app, db } = await createApp({ store });
  t.after(async () => {
    await app.close();
    db.close();
  });

  const response = await app.inject({
    method: "PUT",
    url: "/api/priority-rules",
    headers: { "content-type": "application/json" },
    payload: { revision: 3, rules: [VALID_RULE] },
  });

  assert.equal(response.statusCode, 403);
  assert.deepEqual(response.json(), {
    code: "FORBIDDEN",
    message: "Local same-origin request required",
  });
  assert.equal(replaceCalls, 0);
});

test("PUT /api/priority-rules rejects a non-JSON content type before touching the store", async (t) => {
  let replaceCalls = 0;
  const store = {
    load: () => createSnapshot(),
    replace: () => {
      replaceCalls += 1;
      throw new Error("replace must not be called");
    },
  };
  const { app, db } = await createApp({ store });
  t.after(async () => {
    await app.close();
    db.close();
  });

  const response = await app.inject({
    method: "PUT",
    url: "/api/priority-rules",
    headers: { "x-zymail-ui": "1", "content-type": "text/plain" },
    payload: JSON.stringify({ revision: 3, rules: [VALID_RULE] }),
  });

  assert.equal(response.statusCode, 403);
  assert.deepEqual(response.json(), {
    code: "FORBIDDEN",
    message: "JSON request required",
  });
  assert.equal(replaceCalls, 0);
});

// The cross-origin guard runs before the JSON check, so a foreign caller learns nothing about
// which content types this API accepts. The combination is pinned here because neither the
// origin nor the content-type test on its own covers it.
test("PUT /api/priority-rules rejects a foreign origin before inspecting the content type", async (t) => {
  let replaceCalls = 0;
  const store = {
    load: () => createSnapshot(),
    replace: () => {
      replaceCalls += 1;
      throw new Error("replace must not be called");
    },
  };
  const { app, db } = await createApp({ store });
  t.after(async () => {
    await app.close();
    db.close();
  });

  const response = await app.inject({
    method: "PUT",
    url: "/api/priority-rules",
    headers: {
      "x-zymail-ui": "1",
      "content-type": "text/plain",
      origin: "http://127.0.0.1:9999",
    },
    payload: JSON.stringify({ revision: 3, rules: [VALID_RULE] }),
  });

  assert.equal(response.statusCode, 403);
  assert.deepEqual(response.json(), {
    code: "FORBIDDEN",
    message: "Local same-origin request required",
  });
  assert.equal(replaceCalls, 0);
});

test("PUT /api/priority-rules validates the draft, increments revision, and leaves SQLite mail data unchanged", async (t) => {
  const context = createStoreContext();
  const db = createDatabase(":memory:");
  initSchema(db);
  db.prepare(`
    INSERT INTO emails (id, message_id, subject, from_addr, to_addr, date, text_body, direction)
    VALUES (7, '<priority-route-7>', 'Priority route', 'alice@example.test', 'me@example.test', ?, 'body', 'inbound')
  `).run(NOW);
  db.prepare("INSERT INTO classifications (email_id, level, classified_by) VALUES (7, 'P2', 'rule')").run();
  const before = {
    emails: db.prepare("SELECT * FROM emails ORDER BY id").all(),
    classifications: db.prepare("SELECT * FROM classifications ORDER BY id").all(),
  };
  const { app } = await createApp({ store: context.store, db });
  t.after(async () => {
    await app.close();
    db.close();
    closeStoreContext(context);
  });

  const initial = await app.inject({ method: "GET", url: "/api/priority-rules" });
  assert.equal(initial.statusCode, 200);
  const response = await app.inject({
    method: "PUT",
    url: "/api/priority-rules",
    headers: mutationHeaders(),
    payload: { revision: initial.json().revision, rules: [VALID_RULE] },
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), {
    schema_version: 1,
    revision: initial.json().revision + 1,
    updated_at: NOW,
    rules: [{ ...VALID_RULE, mode: "fixed" }],
  });
  assert.deepEqual({
    emails: db.prepare("SELECT * FROM emails ORDER BY id").all(),
    classifications: db.prepare("SELECT * FROM classifications ORDER BY id").all(),
  }, before);
});

test("PUT /api/priority-rules returns 400 for an invalid draft without calling the store", async (t) => {
  let replaceCalls = 0;
  const store = {
    load: () => createSnapshot(),
    replace: () => {
      replaceCalls += 1;
      throw new Error("replace must not be called for invalid input");
    },
  };
  const { app, db } = await createApp({ store });
  t.after(async () => {
    await app.close();
    db.close();
  });

  const response = await app.inject({
    method: "PUT",
    url: "/api/priority-rules",
    headers: mutationHeaders(),
    payload: {
      revision: 3,
      rules: [{ ...VALID_RULE, level: "P9" }],
    },
  });

  assert.equal(response.statusCode, 400);
  assert.deepEqual(response.json(), {
    code: "INVALID_PRIORITY_RULES",
    message: "Priority rules request is invalid",
  });
  assert.equal(replaceCalls, 0);
  assert.equal(response.body.includes("P9"), false);
});

test("PUT /api/priority-rules rejects new sender contains rules before writing", async (t) => {
  let replaceCalls = 0;
  const store = {
    load: () => createSnapshot(),
    replace: () => {
      replaceCalls += 1;
      return createSnapshot();
    },
  };
  const { app, db } = await createApp({ store });
  t.after(async () => {
    await app.close();
    db.close();
  });

  const response = await app.inject({
    method: "PUT",
    url: "/api/priority-rules",
    headers: mutationHeaders(),
    payload: {
      revision: 3,
      rules: [{ ...VALID_RULE, match: "contains", source: "user" }],
    },
  });

  assert.equal(response.statusCode, 400);
  assert.deepEqual(response.json(), {
    code: "INVALID_PRIORITY_RULES",
    message: "Priority rules request is invalid",
  });
  assert.equal(replaceCalls, 0);
});

test("PUT /api/priority-rules rejects forged legacy sender contains rules as invalid input", async (t) => {
  const context = createStoreContext();
  const { app, db } = await createApp({ store: context.store });
  t.after(async () => {
    await app.close();
    db.close();
    closeStoreContext(context);
  });
  const initial = await app.inject({ method: "GET", url: "/api/priority-rules" });

  const response = await app.inject({
    method: "PUT",
    url: "/api/priority-rules",
    headers: mutationHeaders(),
    payload: {
      revision: initial.json().revision,
      rules: [{ ...VALID_RULE, match: "contains", source: "legacy" }],
    },
  });

  assert.equal(response.statusCode, 400);
  assert.deepEqual(response.json(), {
    code: "INVALID_PRIORITY_RULES",
    message: "Priority rules request is invalid",
  });
});

test("PUT /api/priority-rules rejects an oversized rule collection before writing", async (t) => {
  let replaceCalls = 0;
  const store = {
    load: () => createSnapshot(),
    replace: () => {
      replaceCalls += 1;
      throw new Error("replace must not be called for oversized input");
    },
  };
  const { app, db } = await createApp({ store });
  t.after(async () => {
    await app.close();
    db.close();
  });

  const rules = Array.from({ length: MAX_PRIORITY_RULES + 1 }, (_, index) => ({
    ...VALID_RULE,
    id: `oversized-rule-${index}`,
  }));
  const response = await app.inject({
    method: "PUT",
    url: "/api/priority-rules",
    headers: mutationHeaders(),
    payload: { revision: 3, rules },
  });

  assert.equal(response.statusCode, 400);
  assert.deepEqual(response.json(), {
    code: "INVALID_PRIORITY_RULES",
    message: "Priority rules request is invalid",
  });
  assert.equal(replaceCalls, 0);
});

test("PUT /api/priority-rules returns a safe 409 for a stale revision", async (t) => {
  const context = createStoreContext();
  const { app, db } = await createApp({ store: context.store });
  t.after(async () => {
    await app.close();
    db.close();
    closeStoreContext(context);
  });

  const initial = await app.inject({ method: "GET", url: "/api/priority-rules" });
  const firstSave = await app.inject({
    method: "PUT",
    url: "/api/priority-rules",
    headers: mutationHeaders(),
    payload: { revision: initial.json().revision, rules: [VALID_RULE] },
  });
  assert.equal(firstSave.statusCode, 200);

  const stale = await app.inject({
    method: "PUT",
    url: "/api/priority-rules",
    headers: mutationHeaders(),
    payload: { revision: initial.json().revision, rules: [VALID_RULE] },
  });

  assert.equal(stale.statusCode, 409);
  assert.deepEqual(stale.json(), {
    code: "PRIORITY_RULES_CONFLICT",
    message: "Priority rules revision conflict",
  });
  assert.equal(stale.body.includes(context.filePath), false);
  const latest = await app.inject({ method: "GET", url: "/api/priority-rules" });
  assert.equal(latest.json().revision, initial.json().revision + 1);
});

test("priority-rule store failures return fixed safe 500 responses without path leakage", async (t) => {
  const store = {
    load: () => createSnapshot(),
    replace: () => {
      const error = new Error("read /Users/private/.zymail/data/priority-rules.json");
      error.code = "PRIORITY_RULES_INVALID";
      throw error;
    },
  };
  const { app, db } = await createApp({ store });
  t.after(async () => {
    await app.close();
    db.close();
  });

  const response = await app.inject({
    method: "PUT",
    url: "/api/priority-rules",
    headers: mutationHeaders(),
    payload: { revision: 3, rules: [VALID_RULE] },
  });

  assert.equal(response.statusCode, 500);
  assert.deepEqual(response.json(), {
    code: "PRIORITY_RULES_INVALID",
    message: "Priority rules are unavailable",
  });
  assert.equal(response.body.includes("/Users/private"), false);
});

test("unexpected priority-rule store failures use a stable safe 500 response", async (t) => {
  const store = {
    load: () => createSnapshot(),
    replace: () => {
      throw new Error("unexpected /private/path/priority-rules.json failure");
    },
  };
  const { app, db } = await createApp({ store });
  t.after(async () => {
    await app.close();
    db.close();
  });

  const response = await app.inject({
    method: "PUT",
    url: "/api/priority-rules",
    headers: mutationHeaders(),
    payload: { revision: 3, rules: [VALID_RULE] },
  });

  assert.equal(response.statusCode, 500);
  assert.deepEqual(response.json(), {
    code: "PRIORITY_RULES_ERROR",
    message: "Unable to update priority rules",
  });
  assert.equal(response.body.includes("/private/path"), false);
});

test("suggestion acceptance sanitizes priority-rule write failures and keeps the suggestion pending", async (t) => {
  const store = {
    load: () => createSnapshot(),
    append: () => {
      throw new Error("write /Users/private/.zymail/data/priority-rules.json: EACCES");
    },
  };
  const db = createDatabase(":memory:");
  initSchema(db);
  const suggestionId = db.prepare(`
    INSERT INTO classification_suggestions
      (fingerprint, suggestion_type, pattern, proposed_level, status)
    VALUES (?, 'watched_sender', ?, 'P1', 'pending')
  `).run("watched_sender:private@example.test", "private@example.test").lastInsertRowid;
  const { app } = await createApp({ store, db });
  t.after(async () => {
    await app.close();
    db.close();
  });

  const response = await app.inject({
    method: "POST",
    url: `/api/classification-suggestions/${suggestionId}/accept`,
    headers: mutationHeaders(),
    payload: {},
  });

  assert.equal(response.statusCode, 500);
  assert.deepEqual(response.json(), {
    code: "SUGGESTION_ERROR",
    message: "采纳规则失败，请稍后重试。",
  });
  assert.equal(response.body.includes("/Users/private"), false);
  assert.equal(
    db.prepare("SELECT status FROM classification_suggestions WHERE id = ?").get(suggestionId).status,
    "pending",
  );
});

test("suggestion error responses keep stable client errors but hide server details", () => {
  const notFound = new Error("Suggestion not found");
  notFound.statusCode = 404;
  notFound.code = "NOT_FOUND";
  assert.deepEqual(suggestionErrorResponse(notFound), {
    statusCode: 404,
    body: { code: "NOT_FOUND", message: "Suggestion not found" },
  });

  const internal = new Error("write /Users/private/.zymail/data/priority-rules.json: EACCES");
  internal.code = "EACCES";
  assert.deepEqual(suggestionErrorResponse(internal), {
    statusCode: 500,
    body: {
      code: "SUGGESTION_ERROR",
      message: "采纳规则失败，请稍后重试。",
    },
  });
});
