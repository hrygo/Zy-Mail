/**
 * T09 - the write path, where the seven reproduced problems either die or do not.
 *
 * Everything up to here built a piece: a hash, an authorization, a source
 * version, an index, an operation ledger. This is where an actual `write`
 * command goes through, and where the four closed problems have to hold under
 * a real command rather than in isolation:
 *
 * R01 -- the same request id carrying a rewritten conclusion must conflict, not
 *        replay the first answer.
 * R02 -- a patch that mentions one field must not erase the others.
 * R03 -- the sensitivity an entry ends up with is the maximum of what the
 *        caller asked for, what the entry already was, and what its sources
 *        are, and it must be decided once at write time so every entry point
 *        later reads the same answer.
 * R05 -- after a revise, the words of the old revision must stop matching.
 *
 * The batch rules matter as much as the single-command ones. Ten items, each
 * its own transaction with its own request id, because an agent that sends ten
 * writes and gets one failure must be able to retry the nine that worked
 * without repeating them -- and must be able to tell which is which from the
 * receipt alone.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";

import { createDatabase } from "../../src/db/driver.js";
import { createSchemaV2 } from "../../src/db/schema-v2.js";
import { createPrincipal } from "../../src/knowledge/policy.js";
import { createWriteService } from "../../src/knowledge/write.js";

const SCOPE = "personal";
const ACCOUNT = "acct-alpha";

function freshDb() {
  const db = createDatabase(":memory:");
  createSchemaV2(db, { appVersion: "test" });
  return db;
}

const writer = (overrides = {}) => createPrincipal({
  principal_id: "agent-writer",
  kind: "agent",
  scopes: [SCOPE],
  capabilities: ["knowledge_read", "knowledge_write"],
  clearance: "sensitive",
  ...overrides,
});

function service(db, options = {}) {
  return createWriteService({
    db,
    randomBytes,
    clock: () => new Date("2026-10-04T00:00:00.000Z"),
    ...options,
  });
}

const documentOf = (...texts) => ({
  schema_version: 1,
  blocks: texts.map((text, index) => ({
    id: `bk_${index + 1}`,
    kind: "paragraph",
    text,
    citation_ids: [],
  })),
});

let requestCounter = 0;
const nextRequestId = () => `req_fixture${String(++requestCounter).padStart(4, "0")}`;

const createCommand = (overrides = {}) => ({
  request_id: nextRequestId(),
  scope_id: SCOPE,
  action: "create",
  title: "部署窗口",
  claim: "发布只在工作日进行",
  document: documentOf("发布流程说明"),
  citations: [],
  kind: "rule",
  sensitivity: "normal",
  capture_context: { mode: "explicit_agent" },
  ...overrides,
});

const reviseCommand = (entryId, expectedRevisionId, patch, overrides = {}) => ({
  request_id: nextRequestId(),
  scope_id: SCOPE,
  action: "revise",
  entry_id: entryId,
  expected_revision_id: expectedRevisionId,
  patch,
  ...overrides,
});

const citation = (id, apiMid = "fixture-mail-001") => ({
  id,
  excerpt: "批准规则原文",
  source_ref: { source_kind: "email", locator: { account_key: ACCOUNT, api_mid: apiMid } },
});

describe("T09 a create writes an entry, a revision and a head together", () => {
  it("reports what it created and leaves the three in step", () => {
    const db = freshDb();
    const writes = service(db);
    const result = writes.execute({ principal: writer(), commands: [createCommand()] });
    assert.equal(result.schema_version, 2);
    assert.equal(result.results.length, 1);

    const item = result.results[0];
    assert.equal(item.outcome, "created");
    assert.ok(item.entry_id);
    assert.ok(item.revision_id);
    assert.equal(item.version, 1);
    assert.equal(item.index_state, "current");

    const entry = db.prepare("SELECT current_revision_id, version, sensitivity FROM knowledge_entries WHERE entry_id = ?").get(item.entry_id);
    assert.equal(entry.current_revision_id, item.revision_id);
    assert.equal(entry.version, 1);
    assert.equal(entry.sensitivity, "normal");
    assert.equal(
      db.prepare("SELECT COUNT(*) AS total FROM knowledge_revisions WHERE entry_id = ?").get(item.entry_id).total,
      1,
    );
    db.close();
  });

  it("indexes the terms and records the event in the same commit", () => {
    const db = freshDb();
    const writes = service(db);
    const item = writes.execute({ principal: writer(), commands: [createCommand({ claim: "只在工作日发布" })] }).results[0];
    const indexed = db.prepare("SELECT COUNT(*) AS total FROM knowledge_terms WHERE entry_id = ?").get(item.entry_id).total;
    assert.ok(indexed > 0, "a written entry is searchable immediately");
    const events = db.prepare("SELECT event_type FROM workspace_events WHERE aggregate_id = ?").all(item.entry_id);
    assert.equal(events.length, 1);
    db.close();
  });

  it("refuses a principal without the write capability", () => {
    const db = freshDb();
    const writes = service(db);
    const result = writes.execute({
      principal: writer({ capabilities: ["knowledge_read"] }),
      commands: [createCommand()],
    });
    assert.equal(result.results[0].outcome, "failed");
    assert.equal(result.results[0].error.code, "CAPABILITY_DENIED");
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM knowledge_entries").get().total, 0);
    db.close();
  });

  it("reports no_change when the same identity already holds this knowledge", () => {
    const db = freshDb();
    const writes = service(db);
    const first = writes.execute({
      principal: writer(),
      commands: [createCommand({ identity_key: "deploy-window" })],
    }).results[0];
    const second = writes.execute({
      principal: writer(),
      commands: [createCommand({ identity_key: "deploy-window", title: "换个标题" })],
    }).results[0];

    assert.equal(second.outcome, "no_change");
    assert.equal(second.entry_id, first.entry_id, "the existing entry is the answer, not a second one");
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM knowledge_entries").get().total, 1);
    assert.ok(second.warnings.length > 0, "a caller must be told why nothing was written");
    db.close();
  });

  it("reports no_change when the same content is already current", () => {
    const db = freshDb();
    const writes = service(db);
    writes.execute({ principal: writer(), commands: [createCommand()] });
    const again = writes.execute({ principal: writer(), commands: [createCommand()] }).results[0];
    assert.equal(again.outcome, "no_change");
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM knowledge_entries").get().total, 1);
    db.close();
  });

  it("raises the entry to the sensitivity of the most restricted source it cites", () => {
    const db = freshDb();
    const writes = service(db, { resolveLocal: () => ({ canonical: { api_mid: "fixture-mail-001" }, sensitivity: "restricted" }) });
    const item = writes.execute({
      principal: writer({ clearance: "restricted" }),
      commands: [createCommand({ citations: [citation("ci_1")] })],
    }).results[0];
    assert.equal(item.outcome, "created");
    assert.equal(
      db.prepare("SELECT sensitivity FROM knowledge_entries WHERE entry_id = ?").get(item.entry_id).sensitivity,
      "restricted",
      "the entry is exactly as sensitive as the most sensitive thing it rests on",
    );
    db.close();
  });

  it("refuses a write into a scope the principal does not hold", () => {
    const db = freshDb();
    const writes = service(db);
    const result = writes.execute({
      principal: writer({ scopes: ["other-scope"] }),
      commands: [createCommand()],
    });
    assert.equal(result.results[0].outcome, "failed");
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM knowledge_entries").get().total, 0);
    db.close();
  });
});

describe("T09 a revise keeps everything the patch did not mention", () => {
  it("changes one field and leaves the rest exactly as they were", () => {
    const db = freshDb();
    const writes = service(db);
    const first = writes.execute({ principal: writer(), commands: [createCommand()] }).results[0];
    const revised = writes.execute({
      principal: writer(),
      commands: [reviseCommand(first.entry_id, first.revision_id, { claim: "改写后的结论" })],
    }).results[0];

    assert.equal(revised.outcome, "revised");
    assert.notEqual(revised.revision_id, first.revision_id);
    assert.deepEqual(revised.changed_fields, ["claim"]);

    const row = db.prepare("SELECT title, claim, document_json FROM knowledge_revisions WHERE revision_id = ?").get(revised.revision_id);
    assert.equal(row.title, "部署窗口", "a patch about the claim must not become a patch about the title");
    assert.equal(row.claim, "改写后的结论");
    assert.equal(
      JSON.parse(row.document_json).blocks[0].text,
      "发布流程说明",
      "the paragraphs survive an edit that never mentioned them",
    );
    db.close();
  });

  it("clears a nullable field only when the patch says null", () => {
    const db = freshDb();
    const writes = service(db);
    const first = writes.execute({
      principal: writer(),
      commands: [createCommand({ review_due_at: "2026-12-01T00:00:00.000Z" })],
    }).results[0];
    const kept = writes.execute({
      principal: writer(),
      commands: [reviseCommand(first.entry_id, first.revision_id, { claim: "只改结论" })],
    }).results[0];
    assert.equal(
      JSON.parse(db.prepare("SELECT state_json FROM knowledge_revisions WHERE revision_id = ?").get(kept.revision_id).state_json).review_due_at,
      "2026-12-01T00:00:00.000Z",
      "omitting a field keeps it",
    );

    const cleared = writes.execute({
      principal: writer(),
      commands: [reviseCommand(first.entry_id, kept.revision_id, { review_due_at: null })],
    }).results[0];
    assert.deepEqual(cleared.changed_fields, ["review_due_at"]);
    assert.equal(
      JSON.parse(db.prepare("SELECT state_json FROM knowledge_revisions WHERE revision_id = ?").get(cleared.revision_id).state_json).review_due_at,
      null,
      "an explicit null is a request to clear, which is not the same as leaving it alone",
    );
    db.close();
  });

  it("empties a list when the patch says an empty list", () => {
    const db = freshDb();
    const writes = service(db);
    const first = writes.execute({
      principal: writer(),
      commands: [createCommand({ tags: ["流程", "发布"] })],
    }).results[0];
    const emptied = writes.execute({
      principal: writer(),
      commands: [reviseCommand(first.entry_id, first.revision_id, { tags: [] })],
    }).results[0];
    assert.deepEqual(emptied.changed_fields, ["tags"]);
    assert.deepEqual(
      JSON.parse(db.prepare("SELECT state_json FROM knowledge_revisions WHERE revision_id = ?").get(emptied.revision_id).state_json).tags,
      [],
    );
    db.close();
  });

  it("returns no_change when the patch lands on the state already stored", () => {
    const db = freshDb();
    const writes = service(db);
    const first = writes.execute({ principal: writer(), commands: [createCommand()] }).results[0];
    const same = writes.execute({
      principal: writer(),
      commands: [reviseCommand(first.entry_id, first.revision_id, { claim: "发布只在工作日进行" })],
    }).results[0];
    assert.equal(same.outcome, "no_change");
    assert.deepEqual(same.changed_fields, []);
    assert.equal(
      db.prepare("SELECT COUNT(*) AS total FROM knowledge_revisions WHERE entry_id = ?").get(first.entry_id).total,
      1,
      "a no-op must not leave an identical revision behind",
    );
    db.close();
  });

  it("never lowers a sensitivity that is already higher", () => {
    const db = freshDb();
    const writes = service(db);
    const first = writes.execute({
      principal: writer({ clearance: "restricted" }),
      commands: [createCommand({ sensitivity: "restricted" })],
    }).results[0];
    const attempt = writes.execute({
      principal: writer({ clearance: "restricted" }),
      commands: [reviseCommand(first.entry_id, first.revision_id, { sensitivity: "normal", claim: "新的说法" })],
    }).results[0];

    assert.equal(attempt.outcome, "revised");
    assert.equal(
      db.prepare("SELECT sensitivity FROM knowledge_entries WHERE entry_id = ?").get(first.entry_id).sensitivity,
      "restricted",
      "asking for less sensitivity is not a way to get it",
    );
    db.close();
  });

  it("stops matching the words of the revision it replaced", () => {
    const db = freshDb();
    const writes = service(db);
    const first = writes.execute({
      principal: writer(),
      commands: [createCommand({ claim: "旧措辞需要保留" })],
    }).results[0];
    assert.ok(db.prepare("SELECT 1 AS hit FROM knowledge_terms WHERE entry_id = ? AND token = ?").get(first.entry_id, "旧措"));

    writes.execute({
      principal: writer(),
      commands: [reviseCommand(first.entry_id, first.revision_id, { claim: "整段改写" })],
    });
    assert.equal(
      db.prepare("SELECT 1 AS hit FROM knowledge_terms WHERE entry_id = ? AND token = ?").get(first.entry_id, "旧措"),
      undefined,
      "the deleted conclusion must stop answering to its own wording",
    );
    db.close();
  });
});

describe("T09 two writers cannot both win", () => {
  it("refuses a revise built on a revision that is no longer current", () => {
    const db = freshDb();
    const writes = service(db);
    const first = writes.execute({ principal: writer(), commands: [createCommand()] }).results[0];
    const second = writes.execute({
      principal: writer(),
      commands: [reviseCommand(first.entry_id, first.revision_id, { claim: "先到的那次改写" })],
    }).results[0];

    const late = writes.execute({
      principal: writer(),
      commands: [reviseCommand(first.entry_id, first.revision_id, { claim: "后到的那次改写" })],
    }).results[0];

    assert.equal(late.outcome, "failed");
    assert.equal(late.error.code, "REVISION_CONFLICT");
    assert.equal(late.error.next_action, "read_current_and_rebase");
    assert.equal(late.error.details.current_revision_id, second.revision_id);
    assert.equal(
      db.prepare("SELECT claim FROM knowledge_revisions WHERE revision_id = ?").get(second.revision_id).claim,
      "先到的那次改写",
      "the writer that arrived second must not overwrite the first",
    );
    db.close();
  });

  it("lets exactly one of two writers holding the same revision through", () => {
    const db = freshDb();
    const writes = service(db);
    const first = writes.execute({ principal: writer(), commands: [createCommand()] }).results[0];
    const base = first.revision_id;

    const one = writes.execute({
      principal: writer({ principal_id: "agent-one" }),
      commands: [reviseCommand(first.entry_id, base, { claim: "甲的版本" })],
    }).results[0];
    const two = writes.execute({
      principal: writer({ principal_id: "agent-two" }),
      commands: [reviseCommand(first.entry_id, base, { claim: "乙的版本" })],
    }).results[0];

    assert.equal(one.outcome, "revised");
    assert.equal(two.outcome, "failed");
    assert.equal(
      db.prepare("SELECT COUNT(*) AS total FROM knowledge_revisions WHERE entry_id = ?").get(first.entry_id).total,
      2,
      "one create and one winning revise, and no third revision from the loser",
    );
    db.close();
  });
});

describe("T09 a request id answers for one request and one request only", () => {
  it("conflicts when the same id arrives carrying a rewritten conclusion", () => {
    const db = freshDb();
    const writes = service(db);
    const command = createCommand();
    const first = writes.execute({ principal: writer(), commands: [command] }).results[0];
    const reused = writes.execute({
      principal: writer(),
      commands: [{ ...command, claim: "同一个 id 换了个结论" }],
    }).results[0];

    assert.equal(first.outcome, "created");
    assert.equal(reused.outcome, "failed");
    assert.equal(reused.error.code, "IDEMPOTENCY_CONFLICT");
    assert.equal(reused.error.details.operation_id, first.operation_id);
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM knowledge_entries").get().total, 1);
    assert.equal(
      db.prepare("SELECT claim FROM knowledge_revisions WHERE revision_id = ?").get(first.revision_id).claim,
      "发布只在工作日进行",
      "the first answer stands; the second request does not overwrite it",
    );
    db.close();
  });

  it("replays the stored receipt when the same request arrives again", () => {
    const db = freshDb();
    const writes = service(db);
    const command = createCommand();
    const first = writes.execute({ principal: writer(), commands: [command] }).results[0];
    const again = writes.execute({ principal: writer(), commands: [command] }).results[0];

    assert.equal(again.outcome, "replayed");
    assert.equal(again.entry_id, first.entry_id);
    assert.equal(again.revision_id, first.revision_id);
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM knowledge_entries").get().total, 1);
    db.close();
  });

  it("survives a crash after the commit but before the receipt was read", () => {
    const db = freshDb();
    const writes = service(db);
    const command = createCommand();
    // The first call commits and its receipt is lost the way a dropped
    // connection loses it. The caller knows only that it sent the request.
    writes.execute({ principal: writer(), commands: [command] });

    const retried = writes.execute({ principal: writer(), commands: [command] }).results[0];
    assert.equal(retried.outcome, "replayed", "a retry after an unknown outcome must not write a second entry");
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM knowledge_entries").get().total, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM knowledge_revisions").get().total, 1);
    db.close();
  });

  it("leaves nothing behind when the write itself failed", () => {
    const db = freshDb();
    const writes = service(db);
    const command = createCommand();
    const principal = writer({ capabilities: ["knowledge_read"] });
    const failed = writes.execute({ principal, commands: [command] }).results[0];
    assert.equal(failed.outcome, "failed");

    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM knowledge_entries").get().total, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM knowledge_revisions").get().total, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM knowledge_terms").get().total, 0);
    const operation = db.prepare("SELECT status, error_code FROM workspace_operations WHERE request_key = ?").get(command.request_id);
    assert.equal(operation.status, "failed", "the reason is recorded even though the write left nothing");
    assert.equal(operation.error_code, "CAPABILITY_DENIED");
    db.close();
  });
});

describe("T09 a batch is ten items, each its own transaction", () => {
  const many = (count) => Array.from({ length: count }, (unused, index) => createCommand({
    title: `条目 ${index + 1}`,
    claim: `第 ${index + 1} 条结论`,
    identity_key: `identity-${index + 1}`,
  }));

  it("writes ten commands in one call", () => {
    const db = freshDb();
    const result = service(db).execute({ principal: writer(), commands: many(10) });
    assert.equal(result.results.length, 10);
    assert.ok(result.results.every((item) => item.outcome === "created"));
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM knowledge_entries").get().total, 10);
    db.close();
  });

  it("refuses an eleventh command", () => {
    const db = freshDb();
    const result = service(db).execute({ principal: writer(), commands: many(11) });
    assert.equal(result.results.length, 1);
    assert.equal(result.results[0].outcome, "failed");
    assert.equal(result.results[0].error.code, "INVALID_ARGUMENT");
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM knowledge_entries").get().total, 0, "nothing is written when the batch itself is refused");
    db.close();
  });

  it("keeps the successes when one command in the batch fails", () => {
    const db = freshDb();
    const writes = service(db);
    const seed = writes.execute({ principal: writer(), commands: [createCommand()] }).results[0];
    const result = writes.execute({
      principal: writer(),
      commands: [
        createCommand({ title: "成功一", claim: "一", identity_key: "one" }),
        reviseCommand(seed.entry_id, "kr_wrong_revision", { claim: "这一条会失败" }),
        createCommand({ title: "成功二", claim: "二", identity_key: "two" }),
      ],
    });

    assert.deepEqual(result.results.map((item) => item.outcome), ["created", "failed", "created"]);
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM knowledge_entries").get().total, 3);
    db.close();
  });

  it("retries one item without repeating the nine that worked", () => {
    const db = freshDb();
    const writes = service(db);
    const batch = many(2);
    const first = writes.execute({
      principal: writer(),
      commands: [batch[0], reviseCommand("ke_nope", "kr_nope", { claim: "x" }), batch[1]],
    });
    assert.deepEqual(first.results.map((item) => item.outcome), ["created", "failed", "created"]);

    const second = writes.execute({ principal: writer(), commands: [batch[0], batch[1]] });
    assert.deepEqual(second.results.map((item) => item.outcome), ["replayed", "replayed"]);
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM knowledge_entries").get().total, 2);
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM knowledge_revisions").get().total, 2);
    db.close();
  });

  it("answers each item under its own request id", () => {
    const db = freshDb();
    const commands = many(2);
    const result = service(db).execute({ principal: writer(), commands });
    assert.deepEqual(result.results.map((item) => item.request_id), [commands[0].request_id, commands[1].request_id]);
    db.close();
  });
});

describe("T09 the receipt claims only what actually happened", () => {
  it("reports a purely local write", () => {
    const db = freshDb();
    const result = service(db).execute({ principal: writer(), commands: [createCommand()] });
    assert.deepEqual(result.side_effects, {
      local_read: true,
      local_write: true,
      remote_read: false,
      remote_write: false,
      external_notification: false,
    });
    db.close();
  });

  it("tells a failed item what to do next", () => {
    const db = freshDb();
    const writes = service(db);
    const seed = writes.execute({ principal: writer(), commands: [createCommand()] }).results[0];
    const result = writes.execute({
      principal: writer(),
      commands: [reviseCommand(seed.entry_id, "kr_stale", { claim: "x" })],
    });
    const failed = result.results[0];
    assert.equal(failed.outcome, "failed");
    assert.equal(failed.error.code, "REVISION_CONFLICT");
    assert.equal(failed.error.next_action, "read_current_and_rebase");
    assert.equal(failed.error.retryable, false);
    assert.ok(failed.operation_id, "a failed item still names the operation that recorded why");
    db.close();
  });

  it("never puts a message from the request into an error", () => {
    const db = freshDb();
    const secret = "内部机密正文片段";
    const result = service(db).execute({
      principal: writer({ capabilities: ["knowledge_read"] }),
      commands: [createCommand({ claim: secret })],
    });
    assert.equal(JSON.stringify(result).includes(secret), false);
    db.close();
  });
});
