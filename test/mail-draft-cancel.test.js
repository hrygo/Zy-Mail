import assert from "node:assert/strict";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { createMailDraftService } from "../src/services/mail-draft-service.js";
import { newPublicId } from "../src/workspace/ids.js";

const BASE_TIME = Date.parse("2026-09-05T08:00:00.000Z");

async function fixture(t) {
  const db = createDatabase(":memory:");
  initSchema(db);
  let tick = 0;
  const service = createMailDraftService({ db, clock: () => BASE_TIME + tick++ });
  t.after(() => db.close());
  return { db, service };
}

function request(overrides = {}) {
  return {
    request_id: newPublicId("req"),
    actor: "local_user",
    to: ["recipient@example.test"],
    cc: [],
    bcc: [],
    subject: "Quarterly review",
    html_body: "<p>Please review the attached report.</p>",
    ...overrides,
  };
}

test("cancel soft-deletes a draft, bumps the version, and appends one cancelled event", async (t) => {
  const { db, service } = await fixture(t);
  const created = await service.createDraft(request());
  const cancelled = service.cancelDraft(created.draft_id, { actor: "local_user", reason: "no longer needed" });

  assert.equal(cancelled.draft_id, created.draft_id);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.version, created.version + 1);
  assert.equal(cancelled.current_revision_id, created.current_revision_id);
  assert.notEqual(cancelled.updated_at, created.updated_at);
  assert.deepEqual(service.getDraft(created.draft_id), cancelled);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM mail_draft_revisions").get().count, 1);

  const events = service.listEvents(created.draft_id);
  assert.deepEqual(events.data.map((event) => event.event_type), ["cancelled", "created"]);
  assert.equal(events.data[0].actor, "local_user");
  assert.equal(events.data[0].revision_id, created.current_revision.revision_id);
  assert.deepEqual(events.data[0].payload, { reason: "no longer needed" });
  assert.equal(events.data[0].created_at, cancelled.updated_at);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS count FROM mail_draft_events WHERE draft_id = ? AND event_type = 'cancelled'").get(created.draft_id).count,
    1,
  );
});

test("cancel is idempotent when the draft is already cancelled", async (t) => {
  const { db, service } = await fixture(t);
  const created = await service.createDraft(request());
  const first = service.cancelDraft(created.draft_id, { actor: "local_user", reason: "first" });
  const replay = service.cancelDraft(created.draft_id, { actor: "another_actor" });

  assert.deepEqual(replay, first);
  assert.equal(replay.version, first.version);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS count FROM mail_draft_events WHERE draft_id = ? AND event_type = 'cancelled'").get(created.draft_id).count,
    1,
  );
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM mail_draft_events WHERE draft_id = ?").get(created.draft_id).count, 2);
});

test("cancel rejects a draft that is sending", async (t) => {
  const { db, service } = await fixture(t);
  const created = await service.createDraft(request());
  db.prepare("UPDATE mail_drafts SET status = 'sending' WHERE draft_id = ?").run(created.draft_id);

  assert.throws(
    () => service.cancelDraft(created.draft_id, { actor: "local_user" }),
    (error) => error.code === "DRAFT_NOT_CANCELLABLE" && error.status === 409 && error.details.status === "sending",
  );
  assert.equal(service.getDraft(created.draft_id).status, "sending");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM mail_draft_events WHERE draft_id = ?").get(created.draft_id).count, 1);
});

test("cancel applies to other editable statuses", async (t) => {
  const { db, service } = await fixture(t);
  for (const status of ["awaiting_confirmation", "failed"]) {
    const created = await service.createDraft(request({ subject: `Cancel from ${status}` }));
    db.prepare("UPDATE mail_drafts SET status = ? WHERE draft_id = ?").run(status, created.draft_id);
    const cancelled = service.cancelDraft(created.draft_id, { actor: "local_user" });
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.version, created.version + 1);
  }
});

test("cancel rejects unknown or malformed draft ids", async (t) => {
  const { service } = await fixture(t);
  const unknownId = newPublicId("dr");
  assert.throws(
    () => service.cancelDraft(unknownId, { actor: "local_user" }),
    (error) => error.code === "DRAFT_NOT_FOUND" && error.status === 404,
  );
  assert.throws(
    () => service.cancelDraft("not-a-draft", { actor: "local_user" }),
    (error) => error.code === "DRAFT_ID_INVALID" && error.status === 400,
  );
});

test("cancel surfaces an optimistic conflict when the draft version changed", async (t) => {
  const { db, service } = await fixture(t);
  const created = await service.createDraft(request());
  const prepare = db.prepare;
  db.prepare = (sql) => {
    const statement = prepare(sql);
    if (typeof sql === "string" && sql.includes("SET status = 'cancelled'")) {
      return {
        run(...args) {
          prepare("UPDATE mail_drafts SET version = version + 1 WHERE draft_id = ?").run(args[1]);
          return statement.run(...args);
        },
      };
    }
    return statement;
  };

  assert.throws(
    () => service.cancelDraft(created.draft_id, { actor: "local_user" }),
    (error) => error.code === "DRAFT_CONFLICT" && error.status === 409,
  );
  const row = db.prepare("SELECT status, version FROM mail_drafts WHERE draft_id = ?").get(created.draft_id);
  assert.deepEqual({ ...row }, { status: "draft", version: created.version });
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM mail_draft_events WHERE draft_id = ?").get(created.draft_id).count, 1);
});

test("cancel validates the actor and reason fields", async (t) => {
  const { service } = await fixture(t);
  const created = await service.createDraft(request());

  for (const actor of ["", "   ", "x".repeat(129), 42, undefined, "bad\u0000actor"]) {
    assert.throws(
      () => service.cancelDraft(created.draft_id, { actor }),
      (error) => error.code === "DRAFT_ACTOR_INVALID" && error.status === 400,
    );
  }
  assert.throws(
    () => service.cancelDraft(created.draft_id, { actor: "local_user", reason: "x".repeat(201) }),
    (error) => error.code === "DRAFT_REASON_INVALID" && error.status === 400,
  );
  assert.throws(
    () => service.cancelDraft(created.draft_id, { actor: "local_user", reason: "bad\u0000reason" }),
    (error) => error.code === "DRAFT_REASON_INVALID" && error.status === 400,
  );
  assert.throws(
    () => service.cancelDraft(created.draft_id, null),
    (error) => error.code === "DRAFT_INPUT_INVALID" && error.status === 400,
  );

  const cancelled = service.cancelDraft(created.draft_id, { actor: "  local_user  ", reason: "  trimmed  " });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(service.listEvents(created.draft_id).data[0].payload.reason, "trimmed");
});
