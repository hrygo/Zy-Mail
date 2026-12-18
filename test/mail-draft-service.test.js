import assert from "node:assert/strict";
import test from "node:test";

import { buildEmailRecord, prepareUpsertEmail } from "../src/db/index.js";
import { createMailDraftService } from "../src/services/mail-draft-service.js";
import { createObjectStore } from "../src/workspace/object-store.js";
import { createResourceService } from "../src/knowledge/resources.js";
import { createResourceTestDb } from "./helpers/v2-resource-fixtures.js";
import { hashCanonical } from "../src/workspace/canonical.js";
import { newPublicId } from "../src/workspace/ids.js";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE_TIME = Date.parse("2026-09-05T08:00:00.000Z");

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "zy-mail-draft-service-"));
  const db = createResourceTestDb();
  const objectStore = createObjectStore({ root: join(root, "objects"), tmpRoot: join(root, "tmp") });
  const resources = createResourceService({ db, objects: objectStore, root: null });
  let tick = 0;
  const service = createMailDraftService({ db, clock: () => BASE_TIME + tick++ });
  t.after(() => db.close());
  return { db, resources, service };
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

/**
 * Register bytes the way the product does.
 *
 * `createResourceService` replaces the V1 catalog here: the catalog also wrote
 * a source row per attachment, which epoch 2 no longer has, and it stamped
 * `storage_class = 'managed_object'` -- the value that no longer exists and the
 * reason a draft with an attachment could not be saved at all.
 */
async function managedAttachment(resources, bytes = "report") {
  const registered = await resources.registerObject({
    kind: "attachment",
    media_type: "application/pdf",
    input: Buffer.from(bytes),
    sensitivity: "normal",
  });
  return {
    resource: {
      resource_id: registered.resource_id,
      object_hash: registered.object_hash,
      size_bytes: registered.size_bytes,
      // `registerObject` returns the V2 field names. The two aliases keep the
      // assertions below reading the way the API does.
      size: registered.size_bytes,
    },
  };
}

/**
 * Seed the replied-to message, whose subject defines the thread.  The RFC
 * Message-ID doubles as the upsert key, so a second target has to differ there
 * as well as in its api_mid.
 */
function seedThreadTarget(db, {
  apiMid = "1:target-api",
  subject = "关于开展季度专题学习的通知",
  messageId = "<target@example.test>",
} = {}) {
  prepareUpsertEmail(db)(buildEmailRecord({
    mid: apiMid,
    messageId,
    subject,
    from: "Other <other@example.test>",
    fromAddr: "other@example.test",
    fromName: "Other",
    to: ["Me <me@example.test>"],
    cc: [],
    date: "2026-09-07T15:31:56+08:00",
    htmlBody: "<p>Original</p>",
    textBody: "Original",
    threadId: messageId,
    threadSource: "provisional",
    flags: { read: true },
    attachments: [],
  }, {
    message_id: messageId,
    source: "webui",
    direction: "inbound",
    batchId: "target",
  }));
}

test("a reply that retypes the subject is refused instead of silently leaving the thread", async (t) => {
  const { db, service } = await fixture(t);
  seedThreadTarget(db);

  await assert.rejects(
    () => service.createDraft(request({
      subject: "【催办】转发：关于开展季度专题学习的通知",
      mode: "threaded-forward",
      reply_to_api_mid: "1:target-api",
    })),
    (error) => error?.code === "SUBJECT_BREAKS_THREAD"
      && error.status === 400
      && /mode: "new"/.test(error.message)
      && error.details?.target_subject === "关于开展季度专题学习的通知",
  );
  assert.equal(
    db.prepare("SELECT COUNT(*) AS count FROM mail_drafts").get().count,
    0,
    "a refused draft must not be persisted",
  );

  // Keeping the target's subject — with or without the usual prefixes — stays
  // the only way to reply, and it is the default the caller already gets from
  // `query show` / `draft preview`.
  const kept = await service.createDraft(request({
    subject: "转发：关于开展季度专题学习的通知",
    mode: "threaded-forward",
    reply_to_api_mid: "1:target-api",
  }));
  assert.equal(kept.current_revision.subject, "转发：关于开展季度专题学习的通知");

  // A deliberate new conversation is not a reply, so any subject is accepted.
  const fresh = await service.createDraft(request({ subject: "【催办】关于季度专题学习" }));
  assert.equal(fresh.current_revision.mode, "new");
});

test("a reply or forward may omit the subject and inherit the thread's", async (t) => {
  const { db, service } = await fixture(t);
  seedThreadTarget(db);

  const replied = await service.createDraft(request({
    subject: undefined,
    mode: "reply",
    reply_to_api_mid: "1:target-api",
  }));
  assert.equal(replied.current_revision.subject, "Re: 关于开展季度专题学习的通知");

  const forwarded = await service.createDraft(request({
    subject: undefined,
    mode: "threaded-forward",
    reply_to_api_mid: "1:target-api",
  }));
  assert.equal(forwarded.current_revision.subject, "转发：关于开展季度专题学习的通知");

  // A second reply must not stack labels: the target already carries one.
  seedThreadTarget(db, {
    apiMid: "1:labeled-api",
    subject: "Re: 关于开展季度专题学习的通知",
    messageId: "<labeled@example.test>",
  });
  const again = await service.createDraft(request({
    subject: undefined,
    mode: "reply",
    reply_to_api_mid: "1:labeled-api",
  }));
  assert.equal(again.current_revision.subject, "Re: 关于开展季度专题学习的通知");

  // An inherited subject still has to belong to the thread it was taken from.
  assert.equal(
    db.prepare("SELECT COUNT(*) AS count FROM mail_drafts").get().count,
    3,
  );
});

test("an omitted subject that cannot be inherited says which read supplies it", async (t) => {
  const { db, service } = await fixture(t);

  await assert.rejects(
    () => service.createDraft(request({
      subject: undefined,
      mode: "reply",
      reply_to_api_mid: "1:not-synced-locally",
    })),
    (error) => error?.code === "REPLY_SUBJECT_REQUIRED"
      && error.status === 400
      && /zy-mail query show/.test(error.message)
      && error.details?.mode === "reply",
  );
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM mail_drafts").get().count, 0);

  // Reading the target's subject and passing it in is still enough.
  const explicit = await service.createDraft(request({
    subject: "Re: 关于开展季度专题学习的通知",
    mode: "reply",
    reply_to_api_mid: "1:not-synced-locally",
  }));
  assert.equal(explicit.current_revision.subject, "Re: 关于开展季度专题学习的通知");

  // A new conversation has no original subject to inherit, so it stays required.
  await assert.rejects(
    () => service.createDraft(request({ subject: undefined })),
    (error) => error?.code === "DRAFT_SUBJECT_INVALID" && error.status === 400,
  );
});

test("a revision may omit the subject and inherit it too", async (t) => {
  const { db, service } = await fixture(t);
  seedThreadTarget(db);
  const created = await service.createDraft(request({
    subject: undefined,
    mode: "reply",
    reply_to_api_mid: "1:target-api",
  }));

  const revised = await service.appendRevision(created.draft_id, request({
    subject: undefined,
    mode: "reply",
    reply_to_api_mid: "1:target-api",
    expected_revision_id: created.current_revision_id,
    html_body: "<p>Edited body.</p>",
  }));
  assert.equal(revised.current_revision.subject, "Re: 关于开展季度专题学习的通知");
  assert.equal(revised.current_revision.html_body, "<p>Edited body.</p>");
});

test("a revision cannot smuggle a thread-breaking subject past the creation check", async (t) => {
  const { db, service } = await fixture(t);
  seedThreadTarget(db);
  const created = await service.createDraft(request({
    subject: "回复：关于开展季度专题学习的通知",
    mode: "reply",
    reply_to_api_mid: "1:target-api",
  }));

  await assert.rejects(
    () => service.appendRevision(created.draft_id, request({
      subject: "【第二轮】关于季度专题学习的通知",
      mode: "reply",
      reply_to_api_mid: "1:target-api",
      expected_revision_id: created.current_revision_id,
    })),
    (error) => error?.code === "SUBJECT_BREAKS_THREAD",
  );
});

test("creates one immutable revision and reads a safe current draft DTO", async (t) => {
  const { db, service } = await fixture(t);
  const created = await service.createDraft(request());

  assert.match(created.draft_id, /^dr_[a-z2-7]{26}$/);
  assert.equal(created.version, 1);
  assert.equal(created.status, "draft");
  assert.equal(created.current_revision.revision_no, 1);
  assert.deepEqual(created.current_revision.to, ["recipient@example.test"]);
  assert.deepEqual(created.current_revision.cc, []);
  assert.deepEqual(created.current_revision.bcc, []);
  assert.equal(created.current_revision.html_body, "<p>Please review the attached report.</p>");
  assert.equal(Object.hasOwn(created.current_revision, "object_key"), false);
  assert.equal(Object.hasOwn(created.current_revision, "path"), false);
  assert.equal(Object.hasOwn(created.current_revision, "token"), false);
  assert.equal(created.current_revision.content_hash, hashCanonical("mail-draft-content", 1, {
    schema_version: 1,
    to: ["recipient@example.test"],
    cc: [],
    bcc: [],
    subject: "Quarterly review",
    html_body: "<p>Please review the attached report.</p>",
    mode: "new",
    reply_to_api_mid: null,
    reply_target_rfc_message_id: null,
    attachments: [],
  }));
  const { request_id: _requestId, revision_id: _revisionId, revision_no: _revisionNo, event_id: _eventId, ...draftDto } = created;
  assert.deepEqual(service.getDraft(created.draft_id), draftDto);
  assert.deepEqual(service.getRevision(created.current_revision.revision_id), created.current_revision);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM mail_draft_revisions").get().count, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM mail_draft_events WHERE event_type = 'created'").get().count, 1);
});

test("replays an identical create and rejects an idempotency body mismatch", async (t) => {
  const { db, service } = await fixture(t);
  const input = request();
  const first = await service.createDraft(input);
  const replay = await service.createDraft(input);
  assert.deepEqual(replay, first);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM mail_drafts").get().count, 1);

  await assert.rejects(
    () => service.createDraft({ ...input, subject: "Changed subject" }),
    (error) => error.code === "IDEMPOTENCY_CONFLICT" && error.status === 409,
  );
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM mail_drafts").get().count, 1);
});

test("appends a revision with CAS and rejects stale revisions without mutating the draft", async (t) => {
  const { db, service } = await fixture(t);
  const first = await service.createDraft(request());
  const revisionInput = request({
    request_id: newPublicId("req"),
    expected_revision_id: first.current_revision.revision_id,
    subject: "Quarterly review — revised",
    html_body: "<p>Updated review request.</p>",
  });
  const second = await service.appendRevision(first.draft_id, revisionInput);
  assert.equal(second.version, 2);
  assert.equal(second.current_revision.revision_no, 2);
  assert.equal(second.current_revision.subject, "Quarterly review — revised");
  assert.notEqual(second.current_revision.revision_id, first.current_revision.revision_id);
  assert.deepEqual(service.getRevision(first.current_revision.revision_id), first.current_revision);

  const before = db.prepare("SELECT version, current_revision_id, status FROM mail_drafts WHERE draft_id = ?").get(first.draft_id);
  await assert.rejects(
    () => service.appendRevision(first.draft_id, {
      ...revisionInput,
      request_id: newPublicId("req"),
      subject: "Stale update",
    }),
    (error) => error.code === "DRAFT_REVISION_CONFLICT"
      && error.status === 409
      && error.details.current_revision_id === second.current_revision.revision_id,
  );
  assert.deepEqual(db.prepare("SELECT version, current_revision_id, status FROM mail_drafts WHERE draft_id = ?").get(first.draft_id), before);
});

test("invalidates approval before appending a revision", async (t) => {
  const { db, service } = await fixture(t);
  const first = await service.createDraft(request());
  db.prepare(`UPDATE mail_drafts
    SET status = 'awaiting_confirmation', approved_revision_id = ?, approved_content_hash = ?,
        approval_expires_at = '2026-09-05T09:00:00.000Z', approval_confirmed_at = '2026-09-05T08:10:00.000Z'
    WHERE draft_id = ?`).run(first.current_revision.revision_id, first.current_revision.content_hash, first.draft_id);

  const second = await service.appendRevision(first.draft_id, request({
    request_id: newPublicId("req"),
    expected_revision_id: first.current_revision.revision_id,
    subject: "Approval must be renewed",
  }));
  const current = db.prepare(`SELECT status, approved_revision_id, approved_content_hash,
      approval_expires_at, approval_confirmed_at FROM mail_drafts WHERE draft_id = ?`).get(first.draft_id);
  assert.equal(current.status, "draft");
  assert.equal(current.approved_revision_id, null);
  assert.equal(current.approved_content_hash, null);
  assert.equal(current.approval_expires_at, null);
  assert.equal(current.approval_confirmed_at, null);
  assert.deepEqual(
    db.prepare("SELECT event_type, revision_id FROM mail_draft_events WHERE draft_id = ? ORDER BY rowid").all(first.draft_id).map((row) => row.event_type),
    ["created", "confirmation_invalidated", "revised"],
  );
  assert.equal(db.prepare("SELECT revision_id FROM mail_draft_events WHERE draft_id = ? AND event_type = 'revised'").get(first.draft_id).revision_id, second.current_revision.revision_id);
});

test("accepts only active managed attachment resources and stores their content hash", async (t) => {
  const { db, resources, service } = await fixture(t);
  const managed = await managedAttachment(resources, "pdf-bytes");
  const created = await service.createDraft(request({ attachments: [managed.resource.resource_id] }));
  assert.deepEqual(created.current_revision.attachments, [{
    resource_id: managed.resource.resource_id,
    filename: managed.resource.resource_id,
    media_type: "application/pdf",
    size: managed.resource.size,
    content_hash: managed.resource.object_hash,
  }]);
  const stored = db.prepare("SELECT resource_id, filename, media_type, size, content_hash FROM mail_draft_revision_attachments WHERE revision_id = ?").get(created.current_revision.revision_id);
  assert.deepEqual({ ...stored }, {
    resource_id: managed.resource.resource_id,
    filename: managed.resource.resource_id,
    media_type: "application/pdf",
    size: managed.resource.size,
    content_hash: managed.resource.object_hash,
  });
  assert.equal(Object.hasOwn(created.current_revision.attachments[0], "object_key"), false);
  assert.equal(Object.hasOwn(created.current_revision.attachments[0], "path"), false);

  await assert.rejects(
    () => service.createDraft(request({ attachments: ["rs_aaaaaaaaaaaaaaaaaaaaaaaaaa"] })),
    (error) => error.code === "DRAFT_ATTACHMENT_NOT_FOUND" && error.status === 404,
  );
  db.prepare("UPDATE workspace_resources SET availability = 'missing' WHERE resource_id = ?").run(managed.resource.resource_id);
  await assert.rejects(
    () => service.createDraft(request({ attachments: [managed.resource.resource_id] })),
    (error) => error.code === "DRAFT_ATTACHMENT_UNAVAILABLE" && error.status === 409,
  );
});

test("enforces strict input and recipient/mode semantics", async (t) => {
  const { service } = await fixture(t);
  await assert.rejects(() => service.createDraft(request({ unknown: true })), (error) => error.code === "DRAFT_INPUT_INVALID");
  await assert.rejects(() => service.createDraft(request({ to: [] })), (error) => error.code === "DRAFT_RECIPIENTS_INVALID");
  await assert.rejects(() => service.createDraft(request({ html_body: "   " })), (error) => error.code === "DRAFT_BODY_INVALID");
  await assert.rejects(() => service.createDraft(request({ mode: "new", reply_to_api_mid: "api-mid" })), (error) => error.code === "DRAFT_REPLY_TARGET_INVALID");
  await assert.rejects(() => service.createDraft(request({ mode: "reply" })), (error) => error.code === "DRAFT_REPLY_TARGET_REQUIRED");
  const reply = await service.createDraft(request({ mode: "reply", reply_to_api_mid: "api-mid" }));
  assert.equal(reply.current_revision.mode, "reply");
});

test("normalizes display-name recipients to bare email addresses", async (t) => {
  const { service } = await fixture(t);
  const created = await service.createDraft(request({
    to: ["收件人甲 <recipient1@example.test>"],
    cc: ["收件人乙 <recipient2@example.test>"],
    bcc: ["收件人丙 <recipient3@example.test>"],
  }));
  assert.deepEqual(created.current_revision.to, ["recipient1@example.test"]);
  assert.deepEqual(created.current_revision.cc, ["recipient2@example.test"]);
  assert.deepEqual(created.current_revision.bcc, ["recipient3@example.test"]);
});

test("rejects recipients that cannot be reduced to a bare email", async (t) => {
  const { service } = await fixture(t);
  await assert.rejects(
    () => service.createDraft(request({ to: ["收件人甲 recipient1@example.test"] })),
    (error) => error.code === "DRAFT_RECIPIENTS_INVALID",
  );
});

test("paginates drafts and events with bounded cursors", async (t) => {
  const { service } = await fixture(t);
  const first = await service.createDraft(request({ subject: "First" }));
  const second = await service.createDraft(request({ subject: "Second" }));
  const third = await service.createDraft(request({ subject: "Third" }));

  const page = service.listDrafts({ pageSize: 2 });
  assert.equal(page.data.length, 2);
  assert.equal(page.next_after, page.data.at(-1).draft_id);
  const remainder = service.listDrafts({ pageSize: 2, after: page.next_after });
  assert.deepEqual(remainder.data.map((draft) => draft.draft_id), [first.draft_id, second.draft_id, third.draft_id].sort().slice(2));
  assert.equal(remainder.next_after, null);
  assert.deepEqual(service.listDrafts({ status: "draft", pageSize: 201 }).data.map((draft) => draft.draft_id).sort(), [first.draft_id, second.draft_id, third.draft_id].sort());

  const events = service.listEvents(first.draft_id, { pageSize: 1 });
  assert.equal(events.data.length, 1);
  assert.equal(events.data[0].event_type, "created");
  assert.equal(events.next_after, null);
  assert.throws(() => service.listDrafts({ pageSize: 0 }), (error) => error.code === "DRAFT_PAGE_SIZE_INVALID");
  assert.throws(() => service.listEvents(first.draft_id, { pageSize: 202 }), (error) => error.code === "DRAFT_PAGE_SIZE_INVALID");
  assert.throws(() => service.listDrafts({ after: "not-a-draft" }), (error) => error.code === "DRAFT_CURSOR_INVALID");
  assert.throws(() => service.listEvents(first.draft_id, { after: "not-an-event" }), (error) => error.code === "DRAFT_CURSOR_INVALID");
});

test("lists bounded draft summaries without copying the full body", async (t) => {
  const { service } = await fixture(t);
  const longBody = `<p>${"正文内容".repeat(200_000)}</p>`;
  const created = await service.createDraft(request({
    subject: "Summary only",
    html_body: longBody,
    mode: "reply",
    reply_to_api_mid: "api-mid-summary",
  }));

  const listed = service.listDrafts({ pageSize: 1 });
  assert.equal(listed.data.length, 1);
  const summary = listed.data[0];
  assert.equal(summary.draft_id, created.draft_id);
  assert.equal(summary.version, 1);
  assert.equal(summary.status, "draft");
  assert.equal(summary.current_revision_id, created.current_revision.revision_id);
  assert.equal(summary.subject, "Summary only");
  assert.deepEqual(summary.to, ["recipient@example.test"]);
  assert.equal(summary.mode, "reply");
  assert.equal(summary.attachment_count, 0);
  assert.equal(Object.hasOwn(summary, "html_body"), false);
  assert.equal(Object.hasOwn(summary, "attachments"), false);
  assert.equal(Object.hasOwn(summary, "object_key"), false);
  assert.equal(Object.hasOwn(summary, "path"), false);
  assert.equal(JSON.stringify(summary).includes(longBody), false);
  assert.equal(service.getDraft(created.draft_id).current_revision.html_body, longBody);
  assert.equal(service.getRevision(created.current_revision.revision_id).html_body, longBody);
});

test("attachment errors name the accepted forms, flag local paths, and keep 404/409/400", async (t) => {
  const { db, resources, service } = await fixture(t);
  const missing = "rs_aaaaaaaaaaaaaaaaaaaaaaaaaa";
  await assert.rejects(
    () => service.createDraft(request({ attachments: [missing] })),
    (error) => {
      assert.equal(error.code, "DRAFT_ATTACHMENT_NOT_FOUND");
      assert.equal(error.status, 404);
      assert.match(error.message, /email_attachment/);
      assert.match(error.message, /rs_</);
      assert.match(error.message, /compose screen/);
      return true;
    },
  );

  const managed = await managedAttachment(resources, "unavailable-bytes");
  db.prepare("UPDATE workspace_resources SET availability = 'missing' WHERE resource_id = ?").run(managed.resource.resource_id);
  await assert.rejects(
    () => service.createDraft(request({ attachments: [managed.resource.resource_id] })),
    (error) => {
      assert.equal(error.code, "DRAFT_ATTACHMENT_UNAVAILABLE");
      assert.equal(error.status, 409);
      assert.match(error.message, /email_attachment/);
      assert.match(error.message, /compose screen/);
      return true;
    },
  );

  await assert.rejects(
    () => service.createDraft(request({ attachments: ["/tmp/report.pdf"] })),
    (error) => {
      assert.equal(error.code, "DRAFT_ATTACHMENT_ID_INVALID");
      assert.equal(error.status, 400);
      assert.match(error.message, /local filesystem path/);
      assert.match(error.message, /email_attachment/);
      assert.match(error.message, /compose screen/);
      return true;
    },
  );

  await assert.rejects(
    () => service.createDraft(request({ attachments: ["C:\\Users\\me\\report.docx"] })),
    (error) => {
      assert.equal(error.code, "DRAFT_ATTACHMENT_ID_INVALID");
      assert.match(error.message, /local filesystem path/);
      return true;
    },
  );
});

test("does not allow edits to terminal or sending drafts", async (t) => {
  const { db, service } = await fixture(t);
  const created = await service.createDraft(request());
  for (const status of ["sending", "sent", "sent_unverified", "cancelled"]) {
    db.prepare("UPDATE mail_drafts SET status = ? WHERE draft_id = ?").run(status, created.draft_id);
    await assert.rejects(
      () => service.appendRevision(created.draft_id, request({ request_id: newPublicId("req"), expected_revision_id: created.current_revision.revision_id })),
      (error) => error.code === "DRAFT_NOT_EDITABLE" && error.status === 409,
    );
  }
});
