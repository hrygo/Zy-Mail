import assert from "node:assert/strict";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { migrationDefinitions } from "../src/db/migrations/definitions.js";
import { runMigrationsUnlocked } from "../src/db/migrations/runner.js";
import { createAuditService } from "../src/workspace/audit.js";
import { createContextService } from "../src/workspace/contexts.js";
import { newPublicId } from "../src/workspace/ids.js";
import { insertKnowledgeEntry } from "./helpers/knowledge-v2-fixtures.js";

const NOW = "2026-09-05T00:00:00.000Z";
const SITUATION_ID = "sit_abcdefghijklmnopqrstuvwxyz";
const KNOWLEDGE_ID = "kn_abcdefghijklmnopqrstuvwxyz";
const KNOWLEDGE_REVISION_ID = "kr_abcdefghijklmnopqrstuvwxyz";

function fixture(t, options = {}) {
  const db = createDatabase(":memory:");
  initSchema(db);
  const audit = createAuditService({ db, clock: () => NOW });
  const service = createContextService({ db, audit, clock: () => NOW, ...options });
  db.prepare(`INSERT INTO emails (message_id, subject, thread_id, direction)
    VALUES ('context-mail-1', '上下文邮件', 'thread-context', 'inbound')`).run();
  db.prepare(`INSERT INTO situations
    (situation_id, version, title, description, priority, status, waiting_on, created_at, updated_at)
    VALUES (?, 2, '待确认事项', 'Situation 摘要', 'P1', 'waiting', '财务负责人', ?, ?)`)
    .run(SITUATION_ID, NOW, NOW);
  db.prepare(`INSERT INTO situation_emails (situation_id, email_id, created_at)
    VALUES (?, (SELECT id FROM emails WHERE message_id = 'context-mail-1'), ?)`)
    .run(SITUATION_ID, NOW);
  db.prepare(`INSERT INTO situation_threads (situation_id, thread_id, created_at)
    VALUES (?, 'thread-context', ?)`)
    .run(SITUATION_ID, NOW);
  // Epoch 2's revision carries the body as a document, not as
  // `body_markdown`/`paragraphs_json`, and every entry names its scope.
  insertKnowledgeEntry(db, {
    entry_id: KNOWLEDGE_ID,
    revision_id: KNOWLEDGE_REVISION_ID,
    title: "分析标题",
    claim: "完整正文不应返回",
    texts: ["敏感知识正文", "敏感段落"],
    sensitivity: "sensitive",
    created_at: NOW,
    updated_at: NOW,
  });
  t.after(() => db.close());
  return { db, service, audit };
}

function createInput(overrides = {}) {
  return {
    request_id: newPublicId("req"),
    actor: "external_agent",
    kind: "project",
    title: "预算项目",
    summary: "等待预算确认",
    ...overrides,
  };
}

function changeInput(overrides = {}) {
  return {
    request_id: newPublicId("req"),
    actor: "local_user",
    expected_version: 1,
    title: "预算项目（二次确认）",
    ...overrides,
  };
}

function linkInput(target, overrides = {}) {
  return {
    request_id: newPublicId("req"),
    actor: "local_user",
    expected_version: 1,
    target,
    ...overrides,
  };
}

test("creates, revises with CAS, and replays Context mutations idempotently", (t) => {
  const { db, service } = fixture(t);
  const created = service.create(createInput());
  assert.match(created.context.context_id, /^ctx_[a-z2-7]{26}$/);
  assert.equal(created.context.version, 1);
  assert.equal(created.context.situation_count, 0);
  assert.equal(created.context.knowledge_count, 0);
  assert.equal(created.event.event_type, "created");
  assert.match(created.audit_event_id, /^evt_[a-z2-7]{26}$/);

  const revisedInput = changeInput({ context_id: created.context.context_id, summary: "更新后的摘要", reason: "补充上下文" });
  const revised = service.revise(revisedInput);
  assert.equal(revised.context.version, 2);
  assert.equal(revised.context.summary, "更新后的摘要");
  assert.equal(revised.event.version, 2);
  assert.deepEqual(service.revise(revisedInput), revised);

  assert.throws(
    () => service.revise({ ...changeInput({ context_id: created.context.context_id }), request_id: newPublicId("req"), expected_version: 1, title: "过期修改" }),
    (error) => error.code === "CONTEXT_VERSION_CONFLICT" && error.details.current_version === 2,
  );
  assert.throws(
    () => service.revise({ ...revisedInput, title: "不同输入" }),
    (error) => error.code === "IDEMPOTENCY_CONFLICT",
  );
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM context_events").get().count, 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM context_audit_events WHERE aggregate_type = 'context'").get().count, 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM workspace_events WHERE aggregate_type = 'context'").get().count, 0);
});

test("links and unlinks only existing targets, increments version, and derives safe detail", (t) => {
  const { db, service } = fixture(t);
  const created = service.create(createInput({ kind: "topic", title: "预算主题" }));
  const contextId = created.context.context_id;

  const situationLink = service.link({
    context_id: contextId,
    ...linkInput({ type: "situation", id: SITUATION_ID }),
  });
  assert.equal(situationLink.context.version, 2);
  const knowledgeLink = service.link({
    context_id: contextId,
    ...linkInput({ type: "knowledge", id: KNOWLEDGE_ID }, { expected_version: 2 }),
  });
  assert.equal(knowledgeLink.context.version, 3);
  assert.equal(knowledgeLink.event.event_type, "knowledge_linked");

  const detail = service.get({ context_id: contextId });
  assert.equal(detail.context.situation_count, 1);
  assert.equal(detail.context.knowledge_count, 1);
  assert.equal(detail.linked_situations[0].situation_id, SITUATION_ID);
  assert.equal(detail.linked_knowledge[0].entry_id, KNOWLEDGE_ID);
  assert.equal(detail.linked_knowledge[0].sensitivity, "confidential");
  assert.equal(detail.linked_knowledge[0].current_revision.title, "分析标题");
  assert.equal(Object.hasOwn(detail.linked_knowledge[0].current_revision, "body_markdown"), false);
  assert.equal(Object.hasOwn(detail.linked_knowledge[0].current_revision, "claim"), false);
  assert.deepEqual(detail.derived_mail_thread_evidence, {
    email_ids: [1],
    thread_ids: ["thread-context"],
    email_count: 1,
    thread_count: 1,
  });
  assert.equal(detail.timeline.length, 3);
  assert.deepEqual(detail.timeline.map((event) => event.event_type), ["created", "situation_linked", "knowledge_linked"]);

  const unlinked = service.unlink({
    context_id: contextId,
    ...linkInput({ type: "situation", id: SITUATION_ID }, { expected_version: 3 }),
  });
  assert.equal(unlinked.context.version, 4);
  assert.equal(unlinked.event.event_type, "situation_unlinked");
  assert.equal(service.get(contextId).context.situation_count, 0);
  assert.equal(service.timeline({ context_id: contextId, after: knowledgeLink.event.event_id }).length, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM context_events").get().count, 4);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM context_audit_events WHERE aggregate_type = 'context'").get().count, 4);

  assert.throws(
    () => service.link({ context_id: contextId, ...linkInput({ type: "situation", id: newPublicId("sit") }, { expected_version: 4 }) }),
    (error) => error.code === "CONTEXT_TARGET_NOT_FOUND",
  );
  assert.throws(
    () => service.link({ context_id: contextId, ...linkInput({ type: "knowledge", id: KNOWLEDGE_ID }, { expected_version: 4 }) }),
    (error) => error.code === "CONTEXT_TARGET_ALREADY_LINKED",
  );
  assert.throws(
    () => service.unlink({ context_id: contextId, ...linkInput({ type: "knowledge", id: newPublicId("kn") }, { expected_version: 4 }) }),
    (error) => error.code === "CONTEXT_TARGET_LINK_NOT_FOUND",
  );
});

test("bounds Context detail collections at the database read and reports exact totals", (t) => {
  const { db, service } = fixture(t);
  const created = service.create(createInput());
  const contextId = created.context.context_id;

  const insertSituation = db.prepare(`INSERT INTO situations
    (situation_id, version, title, description, priority, status, waiting_on, created_at, updated_at)
    VALUES (?, 1, ?, '摘要', 'P2', 'active', NULL, ?, ?)`);
  const insertEmail = db.prepare(`INSERT INTO emails (message_id, subject, thread_id, direction)
    VALUES (?, ?, ?, 'inbound')`);
  const insertSituationLink = db.prepare("INSERT INTO context_situations (context_id, situation_id, created_at) VALUES (?, ?, ?)");
  const insertKnowledgeLink = db.prepare("INSERT INTO context_knowledge (context_id, entry_id, created_at) VALUES (?, ?, ?)");
  const insertSituationEmail = db.prepare("INSERT INTO situation_emails (situation_id, email_id, created_at) VALUES (?, ?, ?)");
  const insertSituationThread = db.prepare("INSERT INTO situation_threads (situation_id, thread_id, created_at) VALUES (?, ?, ?)");

  insertSituationLink.run(contextId, SITUATION_ID, NOW);
  insertKnowledgeLink.run(contextId, KNOWLEDGE_ID, NOW);
  for (let index = 0; index < 2; index += 1) {
    const situationId = `sit_${index + 2}${"a".repeat(25)}`;
    const knowledgeId = `kn_${index + 2}${"a".repeat(25)}`;
    insertSituation.run(situationId, `事项 ${index + 2}`, NOW, NOW);
    insertKnowledgeEntry(db, {
      entry_id: knowledgeId,
      revision_id: `kr_${index + 2}${"a".repeat(25)}`,
      created_at: NOW,
      updated_at: NOW,
    });
    insertSituationLink.run(contextId, situationId, NOW);
    insertKnowledgeLink.run(contextId, knowledgeId, NOW);

    const messageId = `context-mail-detail-${index}`;
    const threadId = `z-context-thread-${index}`;
    insertEmail.run(messageId, `详情邮件 ${index}`, threadId);
    const emailId = db.prepare("SELECT id FROM emails WHERE message_id = ?").get(messageId).id;
    insertSituationEmail.run(situationId, emailId, NOW);
    insertSituationThread.run(situationId, threadId, NOW);
  }

  const insertEvent = db.prepare(`INSERT INTO context_events
    (event_id, context_id, version, event_type, actor, reason, created_at)
    VALUES (?, ?, ?, 'updated', 'agent', NULL, ?)`);
  for (let version = 2; version <= 5; version += 1) {
    insertEvent.run(newPublicId("ce"), contextId, version, NOW);
  }

  const detail = service.get({ context_id: contextId, limit: 1 });
  assert.equal(detail.linked_situations.length, 1);
  assert.equal(detail.linked_knowledge.length, 1);
  assert.equal(detail.timeline.length, 1);
  assert.deepEqual(detail.derived_mail_thread_evidence, {
    email_ids: [1],
    thread_ids: ["thread-context"],
    email_count: 3,
    thread_count: 3,
  });
  assert.deepEqual(detail.detail, {
    schema_version: 1,
    limit: 1,
    linked_situations: { total_count: 3, returned_count: 1, truncated: true },
    linked_knowledge: { total_count: 3, returned_count: 1, truncated: true },
    derived_mail_thread_evidence: {
      email: { total_count: 3, returned_count: 1, truncated: true },
      thread: { total_count: 3, returned_count: 1, truncated: true },
    },
    timeline: { total_count: 5, returned_count: 1, truncated: true },
  });
});

test("rejects unknown fields, invalid IDs, duplicate targets, and keeps reads side-effect free", (t) => {
  const { db, service } = fixture(t);
  const before = {
    contexts: db.prepare("SELECT COUNT(*) AS count FROM office_contexts").get().count,
    events: db.prepare("SELECT COUNT(*) AS count FROM context_events").get().count,
    audit: db.prepare("SELECT COUNT(*) AS count FROM context_audit_events").get().count,
    idempotency: db.prepare("SELECT COUNT(*) AS count FROM workspace_operations").get().count,
    generation: db.prepare("SELECT value FROM webui_meta WHERE key = 'workspace_generation'").get()?.value ?? null,
  };
  assert.throws(() => service.create({ ...createInput(), unknown: true }), (error) => error.code === "CONTEXT_INPUT_INVALID");
  assert.throws(() => service.create({ ...createInput(), title: "x".repeat(201) }), (error) => error.code === "CONTEXT_TITLE_INVALID");
  assert.throws(() => service.create({ ...createInput(), kind: "invalid" }), (error) => error.code === "CONTEXT_KIND_INVALID");
  assert.throws(() => service.get("sit_abcdefghijklmnopqrstuvwxyz"), (error) => error.code === "CONTEXT_ID_INVALID");

  const created = service.create(createInput());
  const afterCreate = {
    contexts: db.prepare("SELECT COUNT(*) AS count FROM office_contexts").get().count,
    events: db.prepare("SELECT COUNT(*) AS count FROM context_events").get().count,
    audit: db.prepare("SELECT COUNT(*) AS count FROM context_audit_events").get().count,
    idempotency: db.prepare("SELECT COUNT(*) AS count FROM workspace_operations").get().count,
    generation: db.prepare("SELECT value FROM webui_meta WHERE key = 'workspace_generation'").get()?.value ?? null,
  };
  const read = service.get(created.context.context_id);
  assert.equal(read.context.context_id, created.context.context_id);
  assert.deepEqual({
    contexts: db.prepare("SELECT COUNT(*) AS count FROM office_contexts").get().count,
    events: db.prepare("SELECT COUNT(*) AS count FROM context_events").get().count,
    audit: db.prepare("SELECT COUNT(*) AS count FROM context_audit_events").get().count,
    idempotency: db.prepare("SELECT COUNT(*) AS count FROM workspace_operations").get().count,
    generation: db.prepare("SELECT value FROM webui_meta WHERE key = 'workspace_generation'").get()?.value ?? null,
  }, afterCreate);
  assert.equal(before.contexts, 0);
});

test("keeps Context audit in its own table while global audit listing merges stable pages", (t) => {
  const { db, service, audit } = fixture(t);
  const created = service.create(createInput());
  const legacy = audit.record({
    eventType: "resource_pinned",
    aggregateType: "resource",
    aggregateId: "rs_abcdefghijklmnopqrstuvwxyz",
    payload: { version: 1 },
    actor: "local_user",
  });

  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM context_audit_events").get().count, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM workspace_events").get().count, 1);
  const firstPage = audit.list({ limit: 1 });
  assert.equal(firstPage.length, 1);
  const secondPage = audit.list({
    limit: 1,
    after: { created_at: firstPage[0].created_at, event_id: firstPage[0].event_id },
  });
  assert.equal(secondPage.length, 1);
  assert.deepEqual(
    new Set([firstPage[0].event_id, secondPage[0].event_id]),
    new Set([legacy.event_id, created.audit_event_id]),
  );
  assert.equal([firstPage[0], secondPage[0]].find((row) => row.event_id === created.audit_event_id)?.aggregate_type, "context");
  assert.deepEqual(audit.list({ aggregateType: "context", aggregateId: created.context.context_id }).map((row) => row.event_id), [created.audit_event_id]);
});

test("keeps ordinary audit reads available before the Context migration", (t) => {
  const db = createDatabase(":memory:");
  const definitions = migrationDefinitions();
  // A database that predates the Context tables is only buildable through the
  // legacy chain now: epoch 2 creates every table at once, and `initSchema`
  // would answer from the epoch marker instead of from these definitions.
  runMigrationsUnlocked(db, { definitions: definitions.filter((d) => d.id < "017-office-contexts") });
  t.after(() => db.close());
  const audit = createAuditService({ db, clock: () => NOW });
  const recorded = audit.record({
    eventType: "resource_pinned",
    aggregateType: "resource",
    aggregateId: "rs_abcdefghijklmnopqrstuvwxyz",
    payload: { version: 1 },
    actor: "local_user",
  });

  assert.deepEqual(audit.list({ limit: 10 }).map((event) => event.event_id), [recorded.event_id]);
  assert.throws(
    () => audit.list({ aggregateType: "context", limit: 10 }),
    (error) => error.code === "AUDIT_CONTEXT_STORAGE_UNAVAILABLE",
  );
});

test("lists contexts across whitespace variants in both query directions", (t) => {
  const { service } = fixture(t);
  const spaced = service.create(createInput({ title: "AI 网关", summary: "带空格标题" }));
  const compact = service.create(createInput({ title: "AI网关", summary: "无空格标题" }));
  const expected = [spaced.context.context_id, compact.context.context_id].sort();

  for (const query of ["AI网关", "AI 网关"]) {
    const ids = service.list({ query }).map((row) => row.context_id).sort();
    assert.deepEqual(ids, expected, `query=${query}`);
  }
});

test("rolls back Context, event, and audit writes when audit persistence fails", (t) => {
  const db = createDatabase(":memory:");
  initSchema(db);
  const audit = { record() { throw new Error("audit unavailable"); } };
  const service = createContextService({ db, audit, clock: () => NOW });
  t.after(() => db.close());

  assert.throws(() => service.create(createInput()), /audit unavailable/);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM office_contexts").get().count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM context_events").get().count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM context_audit_events").get().count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM workspace_events").get().count, 0);
});
