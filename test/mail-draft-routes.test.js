import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildWebuiServer } from "../src/webui/server.js";
import { createDatabase } from "../src/db/driver.js";
import { newPublicId } from "../src/workspace/ids.js";

const HOST = "127.0.0.1:12345";
const ORIGIN = `http://${HOST}`;

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "zy-mail-draft-routes-"));
  const distDir = join(root, "dist");
  await mkdir(distDir, { recursive: true });
  await writeFile(join(distDir, "index.html"), "<!doctype html><html><head></head><body>ZyMail</body></html>");
  const db = createDatabase(":memory:");
  const app = await buildWebuiServer({
    ...options,
    db,
    distDir,
    localSessionHosts: [HOST],
  });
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

function requestHeaders(cookie, overrides = {}) {
  return {
    host: HOST,
    cookie,
    origin: ORIGIN,
    "content-type": "application/json",
    "x-zymail-ui": "1",
    "sec-fetch-site": "same-origin",
    ...overrides,
  };
}

/**
 * The smallest object `mailDraftRoutes` accepts as an approval-grants service.
 *
 * The route module checks the shape at registration time so a misconfigured
 * server fails at boot rather than on the first approval click. Tests that
 * exercise a different route still have to satisfy that check.
 */
function unusedGrantsStub() {
  const refuse = () => {
    throw new Error("approval grants service is not exercised by this test");
  };
  return {
    getRequest: refuse,
    describeRequest: refuse,
    listForReview: refuse,
    approveFromLocalUi: refuse,
    rejectFromLocalUi: refuse,
    revokeForDraft: refuse,
  };
}

function draftInput(overrides = {}) {
  return {
    request_id: newPublicId("req"),
    to: ["recipient@example.test"],
    cc: [],
    bcc: [],
    subject: "Draft subject",
    html_body: "<p>private draft body</p>",
    ...overrides,
  };
}

function assertNoStore(response) {
  assert.equal(response.headers["cache-control"], "no-store");
}

test("mail draft routes require local host and session for every read", async (t) => {
  const { app } = await fixture(t);

  const invalidHost = await app.inject({
    method: "GET",
    url: "/api/mail-drafts",
    headers: { host: "localhost:12345" },
  });
  assert.equal(invalidHost.statusCode, 403);
  assert.equal(invalidHost.json().code, "INVALID_HOST");
  assertNoStore(invalidHost);

  const missingSession = await app.inject({
    method: "GET",
    url: "/api/mail-drafts",
    headers: { host: HOST },
  });
  assert.equal(missingSession.statusCode, 401);
  assert.equal(missingSession.json().code, "LOCAL_SESSION_REQUIRED");
  assertNoStore(missingSession);
});

test("mail draft mutations enforce same-origin and JSON guards", async (t) => {
  const { app } = await fixture(t);
  const cookie = await sessionCookie(app);
  const payload = draftInput();
  const missingUiHeaders = requestHeaders(cookie);
  delete missingUiHeaders["x-zymail-ui"];

  const missingUiHeader = await app.inject({
    method: "POST",
    url: "/api/mail-drafts",
    headers: missingUiHeaders,
    payload,
  });
  assert.equal(missingUiHeader.statusCode, 403);
  assert.equal(missingUiHeader.json().code, "SAME_ORIGIN_REQUIRED");
  assertNoStore(missingUiHeader);

  const wrongOrigin = await app.inject({
    method: "POST",
    url: "/api/mail-drafts",
    headers: requestHeaders(cookie, { origin: "http://127.0.0.1:54321" }),
    payload,
  });
  assert.equal(wrongOrigin.statusCode, 403);
  assert.equal(wrongOrigin.json().code, "SAME_ORIGIN_REQUIRED");
  assertNoStore(wrongOrigin);

  const wrongContentType = await app.inject({
    method: "POST",
    url: "/api/mail-drafts",
    headers: requestHeaders(cookie, { "content-type": "text/plain" }),
    payload: JSON.stringify(payload),
  });
  assert.equal(wrongContentType.statusCode, 415);
  assert.equal(wrongContentType.json().code, "CONTENT_TYPE_INVALID");
  assertNoStore(wrongContentType);
});

test("mail draft routes create, revise, list, get, read revisions and events", async (t) => {
  const { app } = await fixture(t);
  const cookie = await sessionCookie(app);
  const createdResponse = await app.inject({
    method: "POST",
    url: "/api/mail-drafts",
    headers: requestHeaders(cookie),
    payload: draftInput(),
  });
  assert.equal(createdResponse.statusCode, 201, createdResponse.body);
  assertNoStore(createdResponse);
  const created = createdResponse.json();
  assert.match(created.draft_id, /^dr_[a-z2-7]{26}$/);
  assert.equal(created.status, "draft");
  assert.equal(created.current_revision.created_by, "local_user");
  assert.equal(created.current_revision.html_body, "<p>private draft body</p>");

  const listResponse = await app.inject({
    method: "GET",
    url: "/api/mail-drafts?status=draft&page_size=1",
    headers: { host: HOST, cookie },
  });
  assert.equal(listResponse.statusCode, 200, listResponse.body);
  assertNoStore(listResponse);
  const listed = listResponse.json();
  assert.deepEqual(Object.keys(listed).sort(), ["data", "next_after"]);
  assert.equal(listed.data.length, 1);
  assert.equal(listed.data[0].draft_id, created.draft_id);
  assert.equal(Object.hasOwn(listed.data[0], "html_body"), false);
  assert.equal(JSON.stringify(listed).includes("private draft body"), false);

  const exactResponse = await app.inject({
    method: "GET",
    url: `/api/mail-drafts/${created.draft_id}`,
    headers: { host: HOST, cookie },
  });
  assert.equal(exactResponse.statusCode, 200, exactResponse.body);
  assertNoStore(exactResponse);
  assert.equal(exactResponse.json().current_revision.html_body, "<p>private draft body</p>");

  const revisionId = created.current_revision.revision_id;
  const revisionResponse = await app.inject({
    method: "GET",
    url: `/api/mail-drafts/revisions/${revisionId}`,
    headers: { host: HOST, cookie },
  });
  assert.equal(revisionResponse.statusCode, 200, revisionResponse.body);
  assertNoStore(revisionResponse);
  assert.equal(revisionResponse.json().revision_id, revisionId);

  const eventsResponse = await app.inject({
    method: "GET",
    url: `/api/mail-drafts/${created.draft_id}/events?page_size=1`,
    headers: { host: HOST, cookie },
  });
  assert.equal(eventsResponse.statusCode, 200, eventsResponse.body);
  assertNoStore(eventsResponse);
  assert.equal(eventsResponse.json().data[0].event_type, "created");
  assert.equal(eventsResponse.json().data[0].actor, "local_user");

  const revisedResponse = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${created.draft_id}/revisions`,
    headers: requestHeaders(cookie),
    payload: draftInput({
      expected_revision_id: revisionId,
      subject: "Revised draft subject",
      html_body: "<p>revised private body</p>",
    }),
  });
  assert.equal(revisedResponse.statusCode, 200, revisedResponse.body);
  assertNoStore(revisedResponse);
  const revised = revisedResponse.json();
  assert.equal(revised.version, 2);
  assert.equal(revised.current_revision.subject, "Revised draft subject");
  assert.equal(revised.current_revision.created_by, "local_user");
  assert.notEqual(revised.current_revision.revision_id, revisionId);

  const revisedEventsResponse = await app.inject({
    method: "GET",
    url: `/api/mail-drafts/${created.draft_id}/events`,
    headers: { host: HOST, cookie },
  });
  assert.equal(revisedEventsResponse.statusCode, 200, revisedEventsResponse.body);
  assert.deepEqual(revisedEventsResponse.json().data.map((event) => event.event_type), ["revised", "created"]);
});

test("mail draft routes reject query and body fields outside the narrow contract", async (t) => {
  const { app } = await fixture(t);
  const cookie = await sessionCookie(app);
  const readHeaders = { host: HOST, cookie };

  for (const url of [
    "/api/mail-drafts?unknown=value",
    "/api/mail-drafts?status=draft&status=sent",
    "/api/mail-drafts?page_size=0",
    "/api/mail-drafts?page_size=202",
  ]) {
    const response = await app.inject({ method: "GET", url, headers: readHeaders });
    assert.equal(response.statusCode, 400, `${url}: ${response.body}`);
    assertNoStore(response);
  }

  const actor = await app.inject({
    method: "POST",
    url: "/api/mail-drafts",
    headers: requestHeaders(cookie),
    payload: draftInput({ actor: "spoofed" }),
  });
  assert.equal(actor.statusCode, 400, actor.body);
  assert.equal(actor.json().code, "DRAFT_INPUT_INVALID");
  assertNoStore(actor);

  const unknown = await app.inject({
    method: "POST",
    url: "/api/mail-drafts",
    headers: requestHeaders(cookie),
    payload: draftInput({ internal_body: "should be rejected" }),
  });
  assert.equal(unknown.statusCode, 400, unknown.body);
  assert.equal(unknown.json().code, "DRAFT_INPUT_INVALID");
  assertNoStore(unknown);
});

test("server registers the injected mail draft service and fixes the actor", async (t) => {
  const ids = {
    draft: newPublicId("dr"),
    revision: newPublicId("dv"),
    event: newPublicId("de"),
  };
  const calls = [];
  const service = {
    listDrafts(input) {
      calls.push(["listDrafts", input]);
      return { data: [{ draft_id: ids.draft }], next_after: null };
    },
    getDraft(input) {
      calls.push(["getDraft", input]);
      return { draft_id: input };
    },
    getRevision(input) {
      calls.push(["getRevision", input]);
      return { revision_id: input };
    },
    listEvents(input, options) {
      calls.push(["listEvents", input, options]);
      return { data: [{ event_id: ids.event }], next_after: null };
    },
    async createDraft(input) {
      calls.push(["createDraft", input]);
      return { draft_id: ids.draft, actor: input.actor };
    },
    async appendRevision(input, body) {
      calls.push(["appendRevision", input, body]);
      return { draft_id: input, actor: body.actor };
    },
    async cancelDraft(input, body) {
      calls.push(["cancelDraft", input, body]);
      return { draft_id: input, status: "cancelled", actor: body.actor };
    },
  };
  const { app } = await fixture(t, { mailDraftService: service });
  const cookie = await sessionCookie(app);

  assert.equal((await app.inject({ method: "GET", url: "/api/mail-drafts?status=draft&page_size=2", headers: { host: HOST, cookie } })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: `/api/mail-drafts/${ids.draft}`, headers: { host: HOST, cookie } })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: `/api/mail-drafts/revisions/${ids.revision}`, headers: { host: HOST, cookie } })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: `/api/mail-drafts/${ids.draft}/events?after=${ids.event}`, headers: { host: HOST, cookie } })).statusCode, 200);
  assert.equal((await app.inject({
    method: "POST",
    url: "/api/mail-drafts",
    headers: requestHeaders(cookie),
    payload: draftInput(),
  })).statusCode, 201);
  assert.equal((await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${ids.draft}/revisions`,
    headers: requestHeaders(cookie),
    payload: draftInput({ expected_revision_id: ids.revision }),
  })).statusCode, 200);
  const cancelResponse = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${ids.draft}/cancel`,
    headers: requestHeaders(cookie),
    payload: { actor: "spoofed", reason: "no longer needed" },
  });
  assert.equal(cancelResponse.statusCode, 200, cancelResponse.body);
  assert.equal(cancelResponse.json().status, "cancelled");
  assert.equal(cancelResponse.json().actor, "local_user");

  assert.equal(calls[0][0], "listDrafts");
  assert.deepEqual(calls[0][1], { status: "draft", pageSize: 2, after: null });
  assert.equal(calls.at(-3)[0], "createDraft");
  assert.deepEqual(calls.at(-3)[1].actor, "local_user");
  assert.equal(calls.at(-2)[0], "appendRevision");
  assert.deepEqual(calls.at(-2)[2].actor, "local_user");
  assert.deepEqual(calls.at(-1), ["cancelDraft", ids.draft, { actor: "local_user", reason: "no longer needed" }]);
});

test("preview and send routes use fixed local actor and expose only safe results", async (t) => {
  const ids = {
    draft: newPublicId("dr"),
    revision: newPublicId("dv"),
  };
  const approvalCalls = [];
  const deliveryCalls = [];
  const token = `zat_v1_${"a".repeat(32)}`;
  const approvalService = {
    preview(input) {
      approvalCalls.push(input);
      return {
        draft_id: ids.draft,
        status: "awaiting_confirmation",
        revision_id: ids.revision,
        content_hash: "sha256:content",
        content_digest: "digest",
        approval_token: token,
        expires_at: "2026-09-05T09:00:00.000Z",
        approval_expires_at: "2026-09-05T09:00:00.000Z",
        force_required: false,
        preview: {
          to: ["recipient@example.test"],
          cc: [],
          bcc: [],
          subject: "Draft subject",
          html: "<p>private body</p>",
          attachments: [{ filename: "report.pdf", size: 42, media_type: "application/pdf", path: "/private/path" }],
          mode: "new",
          reply_to: null,
          send_request: { body: "must not escape" },
        },
        send_request: { to: ["must not escape"] },
      };
    },
  };
  const deliveryService = {
    async confirmAndSend(input) {
      deliveryCalls.push(input);
      return {
        draft_id: ids.draft,
        revision_id: ids.revision,
        status: "sent_unverified",
        server_accepted: true,
        sent_api_mid: "sent-api-mid",
        sent_rfc_message_id: "<sent@example.test>",
        last_error_code: "DRAFT_DELIVERY_VERIFY_FAILED",
        reply_target: { email_id: 7608, related_pending_count: 2, ambiguous: false, subject: "must not escape" },
        verification: { ok: false, attempts: 1, failures: ["readback_failed"], body: "private" },
        attachment_materialization: {
          status: "pending",
          total: 1,
          materialized: 0,
          pending_count: 1,
          error_count: 0,
          reasons: ["SERVER_READBACK_MISSING", "not a code", "/private/path"],
          path: "/private/path",
        },
        approval_token: token,
        send_request: { to: ["recipient@example.test"], html: "private body" },
        raw: { object_key: "sha256/private" },
      };
    },
  };
  const { app } = await fixture(t, {
    mailDraftApprovalService: approvalService,
    mailDraftDeliveryService: deliveryService,
    // The approval-request routes need the grants service. These cases cover
    // the preview/send path, so a stub that records nothing is enough — what
    // matters here is that the routes exist and the server still boots.
    mailDraftApprovalGrantsService: unusedGrantsStub(),
  });
  const cookie = await sessionCookie(app);

  const previewResponse = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${ids.draft}/preview`,
    headers: requestHeaders(cookie),
    payload: { ttl_ms: 30_000 },
  });
  assert.equal(previewResponse.statusCode, 200, previewResponse.body);
  assertNoStore(previewResponse);
  const preview = previewResponse.json();
  assert.equal(preview.approval_token, token);
  assert.equal(preview.preview.html, "<p>private body</p>");
  assert.deepEqual(preview.preview.attachments, [{ filename: "report.pdf", size: 42, media_type: "application/pdf" }]);
  assert.equal(Object.hasOwn(preview.preview, "send_request"), false);
  assert.deepEqual(approvalCalls, [{ draft_id: ids.draft, actor: "local_user", ttl_ms: 30_000 }]);

  const sendResponse = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${ids.draft}/send`,
    headers: requestHeaders(cookie),
    payload: { approval_token: token, force: true },
  });
  assert.equal(sendResponse.statusCode, 200, sendResponse.body);
  assertNoStore(sendResponse);
  const send = sendResponse.json();
  assert.equal(send.status, "sent_unverified");
  assert.equal(send.server_accepted, true);
  assert.equal(Object.hasOwn(send, "approval_token"), false);
  assert.equal(Object.hasOwn(send, "send_request"), false);
  assert.equal(Object.hasOwn(send, "raw"), false);
  // Attachment failure reasons are surfaced as filename-free codes only.
  assert.deepEqual(send.attachment_materialization.reasons, ["SERVER_READBACK_MISSING"]);
  assert.deepEqual(send.reply_target, { email_id: 7608, related_pending_count: 2, ambiguous: false });
  assert.doesNotMatch(sendResponse.body, /recipient@example\.test|private body|\/private\/path|sha256\/private|zat_v1_/i);
  assert.deepEqual(deliveryCalls, [{
    draft_id: ids.draft,
    actor: "local_user",
    approval_token: token,
    force: true,
  }]);
});

test("send route normalizes an invalid reply target to null", async (t) => {
  const draftId = newPublicId("dr");
  const token = `zat_v1_${"c".repeat(32)}`;
  const { app } = await fixture(t, {
    mailDraftDeliveryService: {
      async confirmAndSend() {
        return {
          draft_id: draftId,
          revision_id: newPublicId("dv"),
          status: "sent",
          server_accepted: true,
          sent_api_mid: "sent-api-mid",
          sent_rfc_message_id: "<sent@example.test>",
          last_error_code: null,
          reply_target: { email_id: 0, related_pending_count: -1 },
          verification: { ok: true, attempts: 1, failures: [] },
          attachment_materialization: {
            status: "ready",
            total: 0,
            materialized: 0,
            pending_count: 0,
            error_count: 0,
            reasons: [],
          },
        };
      },
    },
    mailDraftApprovalGrantsService: unusedGrantsStub(),
  });
  const cookie = await sessionCookie(app);
  const sendResponse = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${draftId}/send`,
    headers: requestHeaders(cookie),
    payload: { approval_token: token },
  });
  assert.equal(sendResponse.statusCode, 200, sendResponse.body);
  assert.equal(sendResponse.json().reply_target, null);
});

test("preview and send routes reject untrusted requests before calling services", async (t) => {
  const draftId = newPublicId("dr");
  const token = `zat_v1_${"b".repeat(32)}`;
  const calls = { preview: 0, send: 0 };
  const { app } = await fixture(t, {
    mailDraftApprovalService: {
      preview() {
        calls.preview += 1;
        return { draft_id: draftId, status: "awaiting_confirmation", approval_token: token };
      },
    },
    mailDraftDeliveryService: {
      confirmAndSend() {
        calls.send += 1;
        return { draft_id: draftId, status: "sent" };
      },
    },
    mailDraftApprovalGrantsService: unusedGrantsStub(),
  });
  const cookie = await sessionCookie(app);

  const missingSession = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${draftId}/preview`,
    headers: requestHeaders(""),
    payload: {},
  });
  assert.equal(missingSession.statusCode, 401);
  assertNoStore(missingSession);

  const wrongOrigin = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${draftId}/preview`,
    headers: requestHeaders(cookie, { origin: "http://127.0.0.1:54321" }),
    payload: {},
  });
  assert.equal(wrongOrigin.statusCode, 403);
  assertNoStore(wrongOrigin);

  const wrongContentType = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${draftId}/preview`,
    headers: requestHeaders(cookie, { "content-type": "text/plain" }),
    payload: "{}",
  });
  assert.equal(wrongContentType.statusCode, 415);
  assertNoStore(wrongContentType);

  const invalidId = await app.inject({
    method: "POST",
    url: "/api/mail-drafts/not-a-draft/preview",
    headers: requestHeaders(cookie),
    payload: {},
  });
  assert.equal(invalidId.statusCode, 400);
  assert.equal(invalidId.json().code, "DRAFT_ID_INVALID");
  assertNoStore(invalidId);

  const actorSpoof = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${draftId}/preview`,
    headers: requestHeaders(cookie),
    payload: { actor: "spoofed" },
  });
  assert.equal(actorSpoof.statusCode, 400);
  assert.equal(actorSpoof.json().code, "DRAFT_INPUT_INVALID");
  assertNoStore(actorSpoof);

  const unknownPreviewField = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${draftId}/preview`,
    headers: requestHeaders(cookie),
    payload: { body: "private" },
  });
  assert.equal(unknownPreviewField.statusCode, 400);
  assertNoStore(unknownPreviewField);

  const unknownSendField = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${draftId}/send`,
    headers: requestHeaders(cookie),
    payload: { approval_token: token, recipient: "recipient@example.test" },
  });
  assert.equal(unknownSendField.statusCode, 400);
  assertNoStore(unknownSendField);

  const malformedToken = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${draftId}/send`,
    headers: requestHeaders(cookie),
    payload: { approval_token: "secret" },
  });
  assert.equal(malformedToken.statusCode, 400);
  assert.equal(malformedToken.json().code, "DRAFT_APPROVAL_TOKEN_INVALID");
  assertNoStore(malformedToken);

  const invalidForce = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${draftId}/send`,
    headers: requestHeaders(cookie),
    payload: { approval_token: token, force: "yes" },
  });
  assert.equal(invalidForce.statusCode, 400);
  assertNoStore(invalidForce);

  assert.deepEqual(calls, { preview: 0, send: 0 });
});

test("POST /api/mail-drafts/:draft_id/verify reconciles sent_unverified draft in read-only mode", async (t) => {
  const sendCalls = [];
  const readCalls = [];
  const fakeSession = {
    init: async () => {},
    readMessage: async (mid) => {
      readCalls.push(mid);
      return {
        mid,
        messageId: "<verified-msg@example.test>",
        subject: "Draft subject",
        from: "sender@example.test",
        to: ["recipient@example.test"],
        cc: [],
        bcc: [],
        sentDate: "2026-12-11T10:00:00Z",
        htmlBody: "<p>private draft body</p>",
        text: "private draft body",
        attachments: [],
      };
    },
    sendMail: async () => {
      sendCalls.push("sendMail");
      throw new Error("sendMail must never be called during verify");
    },
  };

  const { app, db } = await fixture(t, {
    mailDraftApprovalGrantsService: unusedGrantsStub(),
    mailDraftDeliveryService: {
      confirmAndSend: async () => { throw new Error("confirmAndSend must not be called"); },
      sessionFactory: () => fakeSession,
    },
  });
  const cookie = await sessionCookie(app);

  const created = await app.inject({
    method: "POST",
    url: "/api/mail-drafts",
    headers: requestHeaders(cookie),
    payload: draftInput(),
  });
  assert.equal(created.statusCode, 201, created.body);
  const draftId = created.json().draft_id;
  const revisionId = created.json().current_revision_id;

  // Reject verifying a draft that is not sent_unverified
  const invalidState = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${draftId}/verify`,
    headers: requestHeaders(cookie),
    payload: {},
  });
  assert.equal(invalidState.statusCode, 409, invalidState.body);
  assert.equal(invalidState.json().code, "DRAFT_VERIFY_INVALID_STATE");

  // Transition draft to sent_unverified as if server accepted send but readback failed
  db.prepare(`
    UPDATE mail_drafts
       SET status = 'sent_unverified',
           sent_api_mid = 'mid_unverified_1',
           sent_rfc_message_id = '<verified-msg@example.test>',
           last_error_code = 'COREMAIL_READ_FAILED'
     WHERE draft_id = ?
  `).run(draftId);

  // Reject unknown fields in verify payload
  const badPayload = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${draftId}/verify`,
    headers: requestHeaders(cookie),
    payload: { force: true },
  });
  assert.equal(badPayload.statusCode, 400);

  // Verify settles sent_unverified -> sent via read-only readMessage
  const verified = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${draftId}/verify`,
    headers: requestHeaders(cookie),
    payload: {},
  });
  assert.equal(verified.statusCode, 200, verified.body);
  const body = verified.json();
  assert.equal(body.draft_id, draftId);
  assert.equal(body.revision_id, revisionId);
  assert.equal(body.status, "sent");
  assert.equal(body.sent_api_mid, "mid_unverified_1");
  assert.equal(body.verification.ok, true);
  assert.deepEqual(readCalls, ["mid_unverified_1"]);
  assert.deepEqual(sendCalls, []);

  const row = db.prepare("SELECT status, last_error_code FROM mail_drafts WHERE draft_id = ?").get(draftId);
  assert.equal(row.status, "sent");
  assert.equal(row.last_error_code, null);
});

test("POST /api/mail-drafts/:draft_id/resolve-unverified settles sent_unverified drafts manually", async (t) => {
  const { app, db } = await fixture(t, {
    mailDraftApprovalGrantsService: unusedGrantsStub(),
    mailDraftDeliveryService: {
      confirmAndSend: async () => { throw new Error("confirmAndSend must not be called"); },
    },
  });
  const cookie = await sessionCookie(app);

  const createDraft = async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/mail-drafts",
      headers: requestHeaders(cookie),
      payload: draftInput(),
    });
    assert.equal(res.statusCode, 201, res.body);
    return res.json().draft_id;
  };

  const d1 = await createDraft();
  const d2 = await createDraft();
  const d3 = await createDraft();

  // Reject non-sent_unverified draft
  const wrongState = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${d1}/resolve-unverified`,
    headers: requestHeaders(cookie),
    payload: { resolution: "confirm_sent" },
  });
  assert.equal(wrongState.statusCode, 409);

  db.prepare("UPDATE mail_drafts SET status = 'sent_unverified' WHERE draft_id IN (?, ?, ?)").run(d1, d2, d3);

  // Reject invalid resolution
  const badRes = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${d1}/resolve-unverified`,
    headers: requestHeaders(cookie),
    payload: { resolution: "resend" },
  });
  assert.equal(badRes.statusCode, 400);

  // confirm_sent -> sent
  const r1 = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${d1}/resolve-unverified`,
    headers: requestHeaders(cookie),
    payload: { resolution: "confirm_sent" },
  });
  assert.equal(r1.statusCode, 200, r1.body);
  assert.equal(r1.json().status, "sent");

  // mark_failed -> failed
  const r2 = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${d2}/resolve-unverified`,
    headers: requestHeaders(cookie),
    payload: { resolution: "mark_failed" },
  });
  assert.equal(r2.statusCode, 200, r2.body);
  assert.equal(r2.json().status, "failed");
  assert.equal(r2.json().last_error_code, "MANUAL_MARKED_FAILED");

  // dismiss -> cancelled
  const r3 = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${d3}/resolve-unverified`,
    headers: requestHeaders(cookie),
    payload: { resolution: "dismiss" },
  });
  assert.equal(r3.statusCode, 200, r3.body);
  assert.equal(r3.json().status, "cancelled");
});

test("send route projects reply-unavailable fallback metadata within the OpenAPI allowlist", async (t) => {
  const draftId = newPublicId("dr");
  const prevRevId = newPublicId("dv");
  const nextRevId = newPublicId("dv");
  const token = `zat_v1_${"d".repeat(32)}`;
  const { app } = await fixture(t, {
    mailDraftApprovalGrantsService: unusedGrantsStub(),
    mailDraftDeliveryService: {
      async confirmAndSend() {
        return {
          draft_id: draftId,
          revision_id: prevRevId,
          status: "failed",
          server_accepted: false,
          sent_api_mid: null,
          sent_rfc_message_id: null,
          last_error_code: "DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE",
          verification: { ok: false, attempts: 0, failures: [] },
          attachment_materialization: {
            status: "pending",
            total: 0,
            materialized: 0,
            pending_count: 0,
            error_count: 0,
            reasons: [],
          },
          fallback: {
            applied: true,
            reason: "DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE",
            previous_mode: "reply",
            next_mode: "new",
            previous_revision_id: prevRevId,
            revision_id: nextRevId,
            revision_no: 2,
            approval_status: "reconfirmation_required",
            reply_target_clue: "must-not-escape-route",
            secret_path: "/private/file",
          },
        };
      },
    },
  });
  const cookie = await sessionCookie(app);
  const response = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${draftId}/send`,
    headers: requestHeaders(cookie),
    payload: { approval_token: token },
  });
  assert.equal(response.statusCode, 200, response.body);
  const json = response.json();
  assert.equal(json.status, "failed");
  assert.equal(json.server_accepted, false);
  assert.deepEqual(json.fallback, {
    applied: true,
    reason: "DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE",
    previous_mode: "reply",
    next_mode: "new",
    previous_revision_id: prevRevId,
    revision_id: nextRevId,
    revision_no: 2,
    approval_status: "reconfirmation_required",
  });
  assert.doesNotMatch(response.body, /must-not-escape-route|\/private\/file/);
});
