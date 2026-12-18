import assert from "node:assert/strict";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { createAuditService } from "../src/workspace/audit.js";
import { createSituationService } from "../src/workspace/situations.js";
import { newPublicId } from "../src/workspace/ids.js";

const NOW = "2026-09-05T00:00:00.000Z";

function fixture(t) {
  const db = createDatabase(":memory:");
  initSchema(db);
  const audit = createAuditService({ db, clock: () => NOW });
  const service = createSituationService({ db, audit, clock: () => NOW });
  const firstEmail = db.prepare("INSERT INTO emails (subject) VALUES (?) RETURNING id").get("预算方案");
  const secondEmail = db.prepare("INSERT INTO emails (subject) VALUES (?) RETURNING id").get("补充材料");
  t.after(() => db.close());
  return { db, service, firstEmail, secondEmail };
}

function request(input = {}) {
  return {
    request_id: newPublicId("req"),
    actor: "external_agent",
    title: "确认预算方案",
    description: "等待财务确认后回复邮件。",
    email_ids: [],
    thread_ids: [],
    ...input,
  };
}

function tableCounts(db) {
  return Object.fromEntries([
    "emails",
    "action_items",
    "pipeline_cursors",
    "situations",
    "situation_emails",
    "situation_threads",
    "situation_status_history",
    "workspace_events",
  ].map((table) => [table, Number(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count)]));
}

test("creates an active Situation with normalized links, initial history, and audit", (t) => {
  const { db, service, firstEmail, secondEmail } = fixture(t);
  db.prepare("UPDATE emails SET thread_id = ? WHERE id = ?").run("thread-budget-a", firstEmail.id);
  db.prepare("UPDATE emails SET thread_id = ? WHERE id = ?").run("thread-budget-b", secondEmail.id);
  const input = request({
    title: "  确认预算方案  ",
    description: "  等待财务确认后回复邮件。  ",
    email_ids: [secondEmail.id, firstEmail.id],
    thread_ids: ["thread-budget-b", "thread-budget-a"],
  });
  const result = service.create(input);

  assert.match(result.situation.situation_id, /^sit_[a-z2-7]{26}$/);
  assert.equal(result.situation.version, 1);
  assert.equal(result.situation.title, "确认预算方案");
  assert.equal(result.situation.description, "等待财务确认后回复邮件。");
  assert.equal(result.situation.priority, "P1");
  assert.equal(result.situation.status, "active");
  assert.equal(result.situation.deadline_at, null);
  assert.equal(result.situation.next_follow_up_at, null);
  assert.equal(result.situation.waiting_on, null);
  assert.deepEqual(result.links, {
    email_ids: [firstEmail.id, secondEmail.id],
    thread_ids: ["thread-budget-a", "thread-budget-b"],
  });
  assert.match(result.initial_history.history_id, /^sih_[a-z2-7]{26}$/);
  assert.equal(result.initial_history.previous_status, null);
  assert.equal(result.initial_history.next_status, "active");
  assert.equal(result.initial_history.version, 1);
  assert.equal(result.initial_history.actor, "external_agent");
  assert.match(result.audit_event_id, /^evt_[a-z2-7]{26}$/);
  assert.equal(result.request_id, input.request_id);
  assert.equal(result.version, 1);

  const readback = service.get(result.situation.situation_id);
  assert.deepEqual(readback.situation, result.situation);
  assert.deepEqual(readback.links, result.links);
  assert.deepEqual(readback.history, [result.initial_history]);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM workspace_events WHERE event_type = 'situation_created'").get().count, 1);
});

test("creates waiting and snoozed Situations with required fields and canonical timestamps", (t) => {
  const { service } = fixture(t);
  const waiting = service.create(request({
    status: "waiting",
    waiting_on: "  财务负责人  ",
    title: "等待预算确认",
  }));
  assert.equal(waiting.situation.status, "waiting");
  assert.equal(waiting.situation.waiting_on, "财务负责人");

  const snoozed = service.create(request({
    status: "snoozed",
    next_follow_up_at: "2026-09-08T10:00:00+08:00",
    deadline_at: "2026-09-09T17:00:00-05:00",
    title: "稍后跟进材料",
  }));
  assert.equal(snoozed.situation.status, "snoozed");
  assert.equal(snoozed.situation.next_follow_up_at, "2026-09-08T02:00:00.000Z");
  assert.equal(snoozed.situation.deadline_at, "2026-09-09T22:00:00.000Z");
});

test("rejects invalid state, timestamps, missing email references, and duplicate links", (t) => {
  const { db, service, firstEmail } = fixture(t);
  const base = tableCounts(db);

  assert.throws(() => service.create(request({ status: "waiting" })), (error) => error.code === "WAITING_ON_REQUIRED");
  assert.throws(() => service.create(request({ status: "snoozed" })), (error) => error.code === "NEXT_FOLLOW_UP_REQUIRED");
  assert.throws(() => service.create(request({ deadline_at: "2026-09-08T10:00:00" })), (error) => error.code === "TIMESTAMP_INVALID");
  assert.throws(() => service.create(request({ email_ids: [999999] })), (error) => error.code === "EMAIL_NOT_FOUND");
  assert.throws(() => service.create(request({ email_ids: [firstEmail.id, firstEmail.id] })), (error) => error.code === "DUPLICATE_EMAIL_ID");
  assert.throws(() => service.create(request({ thread_ids: ["thread-a", "thread-a"] })), (error) => error.code === "DUPLICATE_THREAD_ID");
  assert.deepEqual(tableCounts(db), base);
});

test("rejects unknown create fields before writing any Situation state", (t) => {
  const { db, service } = fixture(t);
  const before = tableCounts(db);

  let error;
  assert.throws(() => service.create(request({ reason: "保留上下文", unexpected: true })), (candidate) => {
    error = candidate;
    return candidate.code === "SITUATION_INPUT_INVALID";
  });
  assert.equal(error.message, "Situation create input contains an unknown field");
  assert.deepEqual(error.details, { fields: ["unexpected"] });
  assert.deepEqual(tableCounts(db), before);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM situations").get().count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM situation_emails").get().count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM situation_threads").get().count, 0);
});

test("replays an identical request and rejects a reused request ID with a different canonical input", (t) => {
  const { db, service, firstEmail, secondEmail } = fixture(t);
  db.prepare("UPDATE emails SET thread_id = ? WHERE id = ?").run("thread-a", firstEmail.id);
  db.prepare("UPDATE emails SET thread_id = ? WHERE id = ?").run("thread-b", secondEmail.id);
  const input = request({
    email_ids: [secondEmail.id, firstEmail.id],
    thread_ids: ["thread-b", "thread-a"],
  });
  const first = service.create(input);
  const replay = service.create({
    ...input,
    thread_ids: ["thread-a", "thread-b"],
    email_ids: [firstEmail.id, secondEmail.id],
  });
  assert.deepEqual(replay, first);
  // The service's idempotency record moved into the V2 operation ledger when
  // epoch 1's `api_idempotency` table was retired; the promise it makes is the
  // same one, so the assertion follows the row rather than the old table name.
  assert.equal(
    db.prepare("SELECT status FROM workspace_operations WHERE request_key = ?").get(input.request_id).status,
    "succeeded",
  );
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM situations").get().count, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM situation_status_history").get().count, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM workspace_events WHERE event_type = 'situation_created'").get().count, 1);

  let conflict;
  assert.throws(() => service.create({ ...input, title: "不同事项" }), (error) => {
    conflict = error;
    return error.code === "IDEMPOTENCY_CONFLICT";
  });
  assert.equal(conflict.message, "Idempotency key was used with a different operation or request");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM situations").get().count, 1);
});

test("rejects an unknown create thread before writing any Situation state", (t) => {
  const { db, service } = fixture(t);
  const before = tableCounts(db);

  assert.throws(() => service.create(request({ thread_ids: ["thread-missing"] })), (error) => error.code === "THREAD_NOT_FOUND");
  assert.deepEqual(tableCounts(db), before);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM situations").get().count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM situation_emails").get().count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM situation_threads").get().count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM workspace_events").get().count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM workspace_operations").get().count, 0);
});

test("validates Situation IDs and distinguishes missing records", (t) => {
  const { service } = fixture(t);
  assert.throws(() => service.get("not-a-situation"), (error) => error.code === "SITUATION_ID_INVALID");
  assert.throws(() => service.listHistory("not-a-situation"), (error) => error.code === "SITUATION_ID_INVALID");
  assert.throws(() => service.get(newPublicId("sit")), (error) => error.code === "SITUATION_NOT_FOUND");
  assert.throws(() => service.listHistory(newPublicId("sit")), (error) => error.code === "SITUATION_NOT_FOUND");
});

test("lists Situations with deterministic ordering, filters, and cursor validation", (t) => {
  const { service } = fixture(t);
  const active = service.create(request({ title: "Z 事项", priority: "P2" }));
  const waiting = service.create(request({ title: "A 事项", priority: "P0", status: "waiting", waiting_on: "财务" }));
  const listed = service.list();
  const ids = listed.map((item) => item.situation_id);
  assert.deepEqual(ids, [...ids].sort());
  assert.equal(service.list({ status: "waiting" })[0].situation_id, waiting.situation.situation_id);
  assert.equal(service.list({ priority: "P0" })[0].situation_id, waiting.situation.situation_id);
  assert.deepEqual(service.list({ after: ids[0] }).map((item) => item.situation_id), ids.slice(1));
  assert.equal(service.list({ limit: 1 }).length, 1);
  assert.deepEqual(service.list({ after: ids[0], limit: 1 }).map((item) => item.situation_id), ids.slice(1, 2));
  assert.throws(() => service.list({ status: "unknown" }), (error) => error.code === "STATUS_INVALID");
  assert.throws(() => service.list({ priority: "P9" }), (error) => error.code === "PRIORITY_INVALID");
  assert.throws(() => service.list({ after: "not-a-situation" }), (error) => error.code === "SITUATION_CURSOR_INVALID");
  assert.ok([active.situation.situation_id, waiting.situation.situation_id].includes(ids[0]));
});

test("uses the default list page size and accepts the maximum probe size", (t) => {
  const { db, service } = fixture(t);
  const insertSituation = db.prepare(`INSERT INTO situations
    (situation_id, version, title, description, priority, status, created_at, updated_at)
    VALUES (?, 1, ?, '', 'P2', 'active', ?, ?)`);
  for (let index = 0; index < 51; index += 1) {
    insertSituation.run(newPublicId("sit"), `分页事项 ${index}`, NOW, NOW);
  }

  assert.equal(service.list().length, 50);
  assert.equal(service.list({ limit: 201 }).length, 51);
});

test("rejects invalid page sizes and unknown list fields without writing", (t) => {
  const { db, service } = fixture(t);
  const before = tableCounts(db);

  for (const limit of [0, -1, 1.5, 202]) {
    assert.throws(
      () => service.list({ limit }),
      (error) => error.code === "SITUATION_PAGE_SIZE_INVALID",
    );
  }
  assert.throws(
    () => service.list({ unknown: true }),
    (error) => error.code === "SITUATION_FILTERS_INVALID",
  );

  assert.deepEqual(tableCounts(db), before);
});

test("returns history in stable order and reads never mutate unrelated or Situation tables", (t) => {
  const { db, service } = fixture(t);
  const created = service.create(request());
  const situationId = created.situation.situation_id;
  db.prepare(`INSERT INTO situation_status_history
    (history_id, situation_id, version, previous_status, next_status, actor, reason, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(newPublicId("sih"), situationId, 3, "waiting", "completed", "local_user", "完成", "2026-09-07T00:00:00.000Z");
  db.prepare(`INSERT INTO situation_status_history
    (history_id, situation_id, version, previous_status, next_status, actor, reason, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(newPublicId("sih"), situationId, 2, "active", "waiting", "local_user", "等待", "2026-09-06T00:00:00.000Z");

  const before = tableCounts(db);
  const readback = service.get(situationId);
  const listed = service.list();
  const history = service.listHistory(situationId);
  assert.deepEqual(readback.history.map((entry) => entry.version), [1, 2, 3]);
  assert.deepEqual(listed.map((item) => item.situation_id), [situationId]);
  assert.deepEqual(history.map((entry) => entry.version), [1, 2, 3]);
  assert.deepEqual(tableCounts(db), before);
});

test("updates Situation state with optimistic versioning and one history row per status change", (t) => {
  const { service } = fixture(t);
  const created = service.create(request());
  const situationId = created.situation.situation_id;

  const waiting = service.update(situationId, {
    request_id: newPublicId("req"),
    actor: "local_user",
    expected_version: 1,
    status: "waiting",
    waiting_on: "  财务负责人  ",
    reason: "等待预算确认",
  });
  assert.equal(waiting.situation.version, 2);
  assert.equal(waiting.situation.status, "waiting");
  assert.equal(waiting.situation.waiting_on, "财务负责人");
  assert.equal(waiting.history.previous_status, "active");
  assert.equal(waiting.history.next_status, "waiting");
  assert.equal(waiting.history.actor, "local_user");
  assert.equal(waiting.history.reason, "等待预算确认");

  const snoozed = service.update(situationId, {
    request_id: newPublicId("req"),
    actor: "external_agent",
    expected_version: 2,
    status: "snoozed",
    next_follow_up_at: "2026-09-08T10:00:00+08:00",
    reason: "改为下周跟进",
  });
  assert.equal(snoozed.situation.version, 3);
  assert.equal(snoozed.situation.status, "snoozed");
  assert.equal(snoozed.situation.next_follow_up_at, "2026-09-08T02:00:00.000Z");
  assert.equal(snoozed.history.previous_status, "waiting");
  assert.equal(snoozed.history.next_status, "snoozed");

  const completed = service.update(situationId, {
    request_id: newPublicId("req"),
    actor: "local_user",
    expected_version: 3,
    status: "completed",
    reason: "已完成",
  });
  assert.equal(completed.situation.version, 4);
  assert.equal(completed.situation.status, "completed");
  assert.equal(completed.history.previous_status, "snoozed");
  assert.equal(completed.history.next_status, "completed");

  const completedContent = service.update(situationId, {
    request_id: newPublicId("req"),
    actor: "external_agent",
    expected_version: 4,
    title: "已完成但补充说明",
  });
  assert.equal(completedContent.situation.version, 5);
  assert.equal(completedContent.situation.status, "completed");
  assert.equal(completedContent.history, null);

  const ignored = service.update(situationId, {
    request_id: newPublicId("req"),
    actor: "local_user",
    expected_version: 5,
    status: "ignored",
    reason: "不再需要跟进",
  });
  assert.equal(ignored.situation.version, 6);
  assert.equal(ignored.situation.status, "ignored");
  assert.equal(ignored.history.previous_status, "completed");
  assert.equal(ignored.history.next_status, "ignored");
  assert.equal(service.listHistory(situationId).length, 5);
});

test("validates full resulting state for waiting and snoozed updates", (t) => {
  const { db, service } = fixture(t);
  const created = service.create(request());
  const situationId = created.situation.situation_id;
  const before = service.get(situationId);

  assert.throws(() => service.update(situationId, {
    request_id: newPublicId("req"),
    actor: "local_user",
    expected_version: 1,
    status: "waiting",
  }), (error) => error.code === "WAITING_ON_REQUIRED");
  assert.throws(() => service.update(situationId, {
    request_id: newPublicId("req"),
    actor: "local_user",
    expected_version: 1,
    status: "snoozed",
  }), (error) => error.code === "NEXT_FOLLOW_UP_REQUIRED");
  assert.throws(() => service.update(situationId, {
    request_id: newPublicId("req"),
    actor: "local_user",
    expected_version: 1,
    deadline_at: "2026-09-08T10:00:00",
  }), (error) => error.code === "TIMESTAMP_INVALID");
  assert.deepEqual(service.get(situationId), before);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM situation_status_history").get().count, 1);
});

test("increments version for content-only updates without appending status history", (t) => {
  const { db, service } = fixture(t);
  const created = service.create(request());
  const result = service.update(created.situation.situation_id, {
    request_id: newPublicId("req"),
    actor: "local_user",
    expected_version: 1,
    title: "更新后的预算方案",
    description: "补充说明",
    priority: "P0",
    deadline_at: "2026-09-09T17:00:00-05:00",
    reason: "补充上下文",
  });

  assert.equal(result.situation.version, 2);
  assert.equal(result.situation.status, "active");
  assert.equal(result.situation.title, "更新后的预算方案");
  assert.equal(result.situation.description, "补充说明");
  assert.equal(result.situation.priority, "P0");
  assert.equal(result.situation.deadline_at, "2026-09-09T22:00:00.000Z");
  assert.equal(result.history, null);
  assert.equal(service.listHistory(created.situation.situation_id).length, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM workspace_events WHERE event_type = 'situation_updated'").get().count, 1);
});

test("rejects stale updates without changing Situation state or status history", (t) => {
  const { db, service } = fixture(t);
  const created = service.create(request());
  const situationId = created.situation.situation_id;
  service.update(situationId, {
    request_id: newPublicId("req"),
    actor: "local_user",
    expected_version: 1,
    title: "第一次更新",
  });
  const before = service.get(situationId);
  const counts = {
    emails: db.prepare("SELECT COUNT(*) AS count FROM emails").get().count,
    action_items: db.prepare("SELECT COUNT(*) AS count FROM action_items").get().count,
    pipeline_cursors: db.prepare("SELECT COUNT(*) AS count FROM pipeline_cursors").get().count,
    situation_status_history: db.prepare("SELECT COUNT(*) AS count FROM situation_status_history").get().count,
    workspace_events: db.prepare("SELECT COUNT(*) AS count FROM workspace_events").get().count,
  };

  assert.throws(() => service.update(situationId, {
    request_id: newPublicId("req"),
    actor: "external_agent",
    expected_version: 1,
    title: "过期更新",
  }), (error) => error.code === "VERSION_CONFLICT");
  assert.deepEqual(service.get(situationId), before);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM situation_status_history").get().count, counts.situation_status_history);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM workspace_events").get().count, counts.workspace_events);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM emails").get().count, counts.emails);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM action_items").get().count, counts.action_items);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM pipeline_cursors").get().count, counts.pipeline_cursors);
});

test("replays identical updates and rejects a reused request ID with a different input", (t) => {
  const { db, service } = fixture(t);
  const created = service.create(request());
  const situationId = created.situation.situation_id;
  const input = {
    request_id: newPublicId("req"),
    actor: "local_user",
    expected_version: 1,
    status: "waiting",
    waiting_on: "财务负责人",
    reason: "等待确认",
  };
  const first = service.update(situationId, input);
  const replay = service.update(situationId, { ...input });
  assert.deepEqual(replay, first);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM situation_status_history").get().count, 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM workspace_events WHERE event_type = 'situation_updated'").get().count, 1);

  let conflict;
  assert.throws(() => service.update(situationId, { ...input, waiting_on: "法务负责人" }), (error) => {
    conflict = error;
    return error.code === "IDEMPOTENCY_CONFLICT";
  });
  assert.equal(conflict.message, "Idempotency key was used with a different operation or request");
  assert.equal(service.get(situationId).situation.version, 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM situation_status_history").get().count, 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM workspace_events WHERE event_type = 'situation_updated'").get().count, 1);
});

test("attaches existing emails and threads with versioning, idempotency, and local duplicate protection", (t) => {
  const { db, service, firstEmail } = fixture(t);
  db.prepare("UPDATE emails SET thread_id = ? WHERE id = ?").run("thread-budget", firstEmail.id);
  const created = service.create(request());
  const situationId = created.situation.situation_id;
  const attachEmailInput = {
    request_id: newPublicId("req"),
    actor: "external_agent",
    expected_version: 1,
    email_id: firstEmail.id,
  };
  const emailResult = service.attachEmail(situationId, attachEmailInput);
  assert.equal(emailResult.situation.version, 2);
  assert.deepEqual(emailResult.links.email_ids, [firstEmail.id]);
  assert.equal(emailResult.history, null);
  assert.deepEqual(service.attachEmail(situationId, { ...attachEmailInput }), emailResult);

  assert.throws(() => service.attachEmail(situationId, {
    request_id: newPublicId("req"),
    actor: "external_agent",
    expected_version: 2,
    email_id: firstEmail.id,
  }), (error) => error.code === "SITUATION_EMAIL_ALREADY_LINKED");

  const threadResult = service.attachThread(situationId, {
    request_id: newPublicId("req"),
    actor: "external_agent",
    expected_version: 2,
    thread_id: "thread-budget",
  });
  assert.equal(threadResult.situation.version, 3);
  assert.deepEqual(threadResult.links.thread_ids, ["thread-budget"]);
  assert.equal(threadResult.history, null);
  assert.equal(service.listHistory(situationId).length, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM workspace_events WHERE event_type = 'situation_updated'").get().count, 2);
});

test("validates link identities and permits the same thread on separate Situations", (t) => {
  const { db, service, firstEmail } = fixture(t);
  db.prepare("UPDATE emails SET thread_id = ? WHERE id = ?").run("thread-shared", firstEmail.id);
  const first = service.create(request());
  const second = service.create(request({ title: "第二个事项" }));

  assert.throws(() => service.attachEmail(first.situation.situation_id, {
    request_id: newPublicId("req"),
    actor: "local_user",
    expected_version: 1,
    email_id: 999999,
  }), (error) => error.code === "EMAIL_NOT_FOUND");
  assert.throws(() => service.attachThread(first.situation.situation_id, {
    request_id: newPublicId("req"),
    actor: "local_user",
    expected_version: 1,
    thread_id: "thread-missing",
  }), (error) => error.code === "THREAD_NOT_FOUND");

  const firstLink = service.attachThread(first.situation.situation_id, {
    request_id: newPublicId("req"),
    actor: "local_user",
    expected_version: 1,
    thread_id: "thread-shared",
  });
  const secondLink = service.attachThread(second.situation.situation_id, {
    request_id: newPublicId("req"),
    actor: "local_user",
    expected_version: 1,
    thread_id: "thread-shared",
  });
  assert.deepEqual(firstLink.links.thread_ids, ["thread-shared"]);
  assert.deepEqual(secondLink.links.thread_ids, ["thread-shared"]);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM situation_threads WHERE thread_id = ?").get("thread-shared").count, 2);
});

test("keeps status history immutable and link updates out of mail, action, and cursor tables", (t) => {
  const { db, service, firstEmail } = fixture(t);
  const created = service.create(request());
  const situationId = created.situation.situation_id;
  assert.throws(() => db.prepare("UPDATE situation_status_history SET actor = 'tampered' WHERE situation_id = ?").run(situationId));
  assert.throws(() => db.prepare("DELETE FROM situation_status_history WHERE situation_id = ?").run(situationId));

  const before = {
    emails: db.prepare("SELECT COUNT(*) AS count FROM emails").get().count,
    action_items: db.prepare("SELECT COUNT(*) AS count FROM action_items").get().count,
    pipeline_cursors: db.prepare("SELECT COUNT(*) AS count FROM pipeline_cursors").get().count,
  };
  service.update(situationId, {
    request_id: newPublicId("req"),
    actor: "local_user",
    expected_version: 1,
    title: "保留邮件状态",
  });
  service.attachEmail(situationId, {
    request_id: newPublicId("req"),
    actor: "local_user",
    expected_version: 2,
    email_id: firstEmail.id,
  });
  assert.deepEqual({
    emails: db.prepare("SELECT COUNT(*) AS count FROM emails").get().count,
    action_items: db.prepare("SELECT COUNT(*) AS count FROM action_items").get().count,
    pipeline_cursors: db.prepare("SELECT COUNT(*) AS count FROM pipeline_cursors").get().count,
  }, before);
});

test("blocks completing Situation when pending action items exist, permits when all done or skipped", (t) => {
  const { db, service, firstEmail } = fixture(t);
  const created = service.create(request());
  const situationId = created.situation.situation_id;

  // Insert a pending action item linked to this situation
  db.prepare(`
    INSERT INTO action_items (id, email_id, description, status, situation_id, version)
    VALUES (901, ?, '未完成动作项', 'pending', ?, 0)
  `).run(firstEmail.id, situationId);

  // Attempting to complete situation must be rejected with 409 and SITUATION_HAS_PENDING_ACTIONS
  assert.throws(
    () => service.update(situationId, {
      request_id: newPublicId("req"),
      actor: "local_user",
      expected_version: 1,
      status: "completed",
      reason: "Try to close with pending actions",
    }),
    (err) => {
      assert.equal(err.code, "SITUATION_HAS_PENDING_ACTIONS");
      assert.equal(err.status, 409);
      assert.ok(Array.isArray(err.details?.pending_actions));
      assert.equal(err.details.pending_actions.length, 1);
      assert.equal(err.details.pending_actions[0].id, 901);
      return true;
    },
  );

  // Update action item to done
  db.prepare("UPDATE action_items SET status = 'done' WHERE id = 901").run();

  // Add another action item with skipped status
  db.prepare(`
    INSERT INTO action_items (id, email_id, description, status, situation_id, version)
    VALUES (902, ?, '跳过的动作项', 'skipped', ?, 0)
  `).run(firstEmail.id, situationId);

  // Now completing situation succeeds
  const completed = service.update(situationId, {
    request_id: newPublicId("req"),
    actor: "local_user",
    expected_version: 1,
    status: "completed",
    reason: "All actions finished",
  });
  assert.equal(completed.situation.status, "completed");
  assert.equal(completed.situation.version, 2);
});

test("updates reviewed watermark without moving backward or exceeding current max linked inbound id", (t) => {
  const { db, service } = fixture(t);
  // Create 3 inbound emails and 1 outbound email
  const e1 = db.prepare("INSERT INTO emails (subject, direction) VALUES ('in-1', 'inbound') RETURNING id").get().id;
  const e2 = db.prepare("INSERT INTO emails (subject, direction) VALUES ('out-2', 'outbound') RETURNING id").get().id;
  const e3 = db.prepare("INSERT INTO emails (subject, direction) VALUES ('in-3', 'inbound') RETURNING id").get().id;

  const created = service.create(request({
    email_ids: [e1, e2],
  }));
  const situationId = created.situation.situation_id;

  // By migration initialization or creation, reviewed_inbound_id starts at 0 or max initial inbound
  // Advance watermark to e1
  const rev1 = service.review(situationId, {
    request_id: newPublicId("req"),
    actor: "local_user",
    expected_version: 1,
    observed_inbound_id: e1,
  });
  assert.equal(rev1.situation.reviewed_inbound_id, e1);
  assert.equal(rev1.situation.version, 2);

  // Attempting to advance with an observed id smaller than current reviewed_inbound_id does not move backward
  const rev2 = service.review(situationId, {
    request_id: newPublicId("req"),
    actor: "local_user",
    expected_version: 2,
    observed_inbound_id: e1 - 1,
  });
  assert.equal(rev2.situation.reviewed_inbound_id, e1, "Watermark must not move backward");

  // Attempting to advance beyond current linked max inbound id (e1 is linked, e3 is not yet linked)
  // Max linked inbound is e1, so observed_inbound_id e3 should be capped at e1 (or rejected)
  const rev3 = service.review(situationId, {
    request_id: newPublicId("req"),
    actor: "local_user",
    expected_version: 3,
    observed_inbound_id: e3,
  });
  assert.equal(rev3.situation.reviewed_inbound_id, e1, "Watermark must not exceed current max linked inbound");

  // Link e3, now max linked inbound is e3
  service.attachEmail(situationId, {
    request_id: newPublicId("req"),
    actor: "local_user",
    expected_version: 4,
    email_id: e3,
  });

  // Now advance to e3 succeeds
  const rev4 = service.review(situationId, {
    request_id: newPublicId("req"),
    actor: "local_user",
    expected_version: 5,
    observed_inbound_id: e3,
  });
  assert.equal(rev4.situation.reviewed_inbound_id, e3);
});
