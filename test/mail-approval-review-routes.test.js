import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildWebuiServer } from "../src/webui/server.js";
import { createDatabase } from "../src/db/driver.js";
import { createMailDraftApprovalService } from "../src/services/mail-draft-approval.js";
import { createMailApprovalGrantsService } from "../src/services/mail-approval-grants.js";
import { newPublicId } from "../src/workspace/ids.js";
import { createMailDraftWorkflow } from "../src/services/mail-draft-workflow.js";

process.env.ZYMAIL_POLICY_TEST = "1";

const HOST = "127.0.0.1:12345";
const ORIGIN = `http://${HOST}`;

/**
 * The approval page is the only place a human can let an agent send, so these
 * tests drive the real services end to end: an agent asks, a person reads the
 * exact revision, and only then does the approval exist.
 */
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "zy-mail-approval-review-"));
  const distDir = join(root, "dist");
  await mkdir(distDir, { recursive: true });
  await writeFile(join(distDir, "index.html"), "<!doctype html><html><head></head><body>ZyMail</body></html>");
  const db = createDatabase(":memory:");
  const approvalService = createMailDraftApprovalService({ db });
  const grants = createMailApprovalGrantsService({ db, approvalService });
  const app = await buildWebuiServer({
    db,
    distDir,
    localSessionHosts: [HOST],
    mailDraftApprovalService: approvalService,
    mailDraftApprovalGrantsService: grants,
  });
  t.after(async () => {
    await app.close();
    db.close();
  });
  return { app, db, grants };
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

async function createDraft(app, cookie, overrides = {}) {
  const response = await app.inject({
    method: "POST",
    url: "/api/mail-drafts",
    headers: requestHeaders(cookie),
    payload: {
      request_id: newPublicId("req"),
      to: ["recipient@example.test"],
      cc: [],
      bcc: [],
      subject: "Agent drafted subject",
      html_body: "<p>Body the human must see.</p>",
      ...overrides,
    },
  });
  assert.equal(response.statusCode, 201, response.body);
  return response.json();
}

function askForApproval(grants, draft, overrides = {}) {
  return grants.previewForApprovalRequest({
    draft_id: draft.draft_id,
    actor: "agent:mcp",
    request_id: newPublicId("req"),
    purpose: "mcp_send",
    ...overrides,
  });
}

test("CLI UI approval uses the protected review route and shared delivery; concurrent sends happen once", async t => {
  const { app, db, grants } = await fixture(t);
  const cookie = await sessionCookie(app);
  const draft = await createDraft(app, cookie);
  const request = askForApproval(grants, draft, { actor: "agent:cli", purpose: "cli_send" });
  let calls = 0;
  const { delivery } = createMailDraftWorkflow({
    db,
    sessionFactory: () => ({ async init() {}, async sendMail() { calls++; return { mid: "sent-synthetic", messageId: "<sent@example.test>" }; } }),
    verifyAndPersist: async () => ({ ok: true, verified: true, message: { mid: "sent-synthetic", messageId: "<sent@example.test>" }, persistence: { emailId: 1 } }),
  });
  const send = () => delivery.sendAuthorizedDraft({
    draft_id: draft.draft_id, actor: "agent:cli", approval_request_id: request.approval_request_id, request_id: newPublicId("req"),
  });
  await assert.rejects(send(), e => e.code === "DRAFT_DELIVERY_APPROVAL_REQUIRED");
  assert.equal(calls, 0);
  const url = `/api/mail-drafts/${draft.draft_id}/approval-requests/${request.approval_request_id}/approve`;
  const payload = { expected_revision_id: draft.revision_id, expected_content_hash: request.content_hash };
  const forbidden = await app.inject({ method: "POST", url, headers: { host: HOST, origin: ORIGIN }, payload });
  assert.equal(forbidden.statusCode, 401);
  assert.equal(grants.getRequest(request.approval_request_id).status, "pending");
  const approved = await app.inject({ method: "POST", url, headers: requestHeaders(cookie), payload });
  assert.equal(approved.statusCode, 200, approved.body);
  const results = await Promise.allSettled([send(), send()]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(calls, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM mail_delivery_attempts").get().n, 1);
});

test("an unknown CLI send result replays the same attempt without another remote call", async t => {
  const { app, db, grants } = await fixture(t);
  const cookie = await sessionCookie(app);
  const draft = await createDraft(app, cookie);
  const request = askForApproval(grants, draft, { actor: "agent:cli", purpose: "cli_send" });
  const approved = await app.inject({
    method: "POST", url: `/api/mail-drafts/${draft.draft_id}/approval-requests/${request.approval_request_id}/approve`,
    headers: requestHeaders(cookie), payload: { expected_revision_id: draft.revision_id, expected_content_hash: request.content_hash },
  });
  assert.equal(approved.statusCode, 200, approved.body);
  let calls = 0;
  const { delivery } = createMailDraftWorkflow({
    db, sessionFactory: () => ({ async init() {}, async sendMail() { calls++; throw new Error("synthetic lost response"); } }),
  });
  const input = { draft_id: draft.draft_id, actor: "agent:cli", approval_request_id: request.approval_request_id, request_id: newPublicId("req") };
  const first = await delivery.sendAuthorizedDraft(input);
  assert.equal(first.delivery.stage, "unknown");
  const replay = await delivery.sendAuthorizedDraft(input);
  assert.equal(replay.delivery.delivery_id, first.delivery.delivery_id);
  assert.equal(replay.replayed, true);
  assert.equal(calls, 1);
});

test("expired CLI UI approval is not consumed and creates no delivery attempt", async t => {
  const { app, db, grants } = await fixture(t);
  const cookie = await sessionCookie(app);
  const draft = await createDraft(app, cookie);
  const request = askForApproval(grants, draft, { actor: "agent:cli", purpose: "cli_send" });
  const response = await app.inject({
    method: "POST", url: `/api/mail-drafts/${draft.draft_id}/approval-requests/${request.approval_request_id}/approve`,
    headers: requestHeaders(cookie), payload: { expected_revision_id: draft.revision_id, expected_content_hash: request.content_hash },
  });
  assert.equal(response.statusCode, 200, response.body);
  db.prepare("UPDATE mail_approval_requests SET expires_at = '2000-01-01T00:00:00.000Z' WHERE request_id = ?").run(request.approval_request_id);
  let calls = 0;
  const { delivery } = createMailDraftWorkflow({
    db, sessionFactory: () => { calls++; throw new Error("must never open transport"); },
  });
  await assert.rejects(delivery.sendAuthorizedDraft({
    draft_id: draft.draft_id, actor: "agent:cli", approval_request_id: request.approval_request_id, request_id: newPublicId("req"),
  }), e => e.code === "APPROVAL_EXPIRED");
  assert.equal(grants.getRequest(request.approval_request_id).status, "approved");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM mail_delivery_attempts").get().n, 0);
  assert.equal(calls, 0);
});

test("the list carries review metadata but never the content or the policy digest", async (t) => {
  const { app, grants } = await fixture(t);
  const cookie = await sessionCookie(app);
  const draft = await createDraft(app, cookie);
  const request = askForApproval(grants, draft);

  const response = await app.inject({
    method: "GET",
    url: `/api/mail-drafts/${draft.draft_id}/approval-requests`,
    headers: { host: HOST, cookie },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.headers["cache-control"], "no-store");
  const [row] = response.json().data;
  assert.equal(row.approval_request_id, request.approval_request_id);
  assert.equal(row.status, "pending");
  assert.equal(row.actionable, true);
  assert.equal(row.binding_current, true);
  assert.equal(row.expired, false);
  // The list is what the panel loads for every draft awaiting confirmation, so
  // it stays small: no body, no recipients, and never the protected-list digest.
  assert.equal(Object.hasOwn(row, "preview"), false);
  assert.equal(Object.hasOwn(row, "policy_fingerprint"), false);
  assert.equal(response.body.includes("Body the human must see"), false);
});

test("opening a request shows the exact revision being approved", async (t) => {
  const { app, grants } = await fixture(t);
  const cookie = await sessionCookie(app);
  const draft = await createDraft(app, cookie);
  const request = askForApproval(grants, draft);

  const response = await app.inject({
    method: "GET",
    url: `/api/mail-drafts/${draft.draft_id}/approval-requests/${request.approval_request_id}`,
    headers: { host: HOST, cookie },
  });
  assert.equal(response.statusCode, 200, response.body);
  const record = response.json();
  assert.equal(record.revision_id, draft.revision_id);
  assert.equal(record.content_hash, request.content_hash);
  assert.deepEqual(record.preview.to, ["recipient@example.test"]);
  assert.equal(record.preview.subject, "Agent drafted subject");
  assert.equal(record.preview.html, "<p>Body the human must see.</p>");
  assert.equal(record.purpose, "mcp_send");
  assert.equal(record.force_required, false);
  assert.equal(Object.hasOwn(record, "policy_fingerprint"), false);
  assert.equal(Object.hasOwn(record, "approval_token"), false);
});

test("a request cannot be read through a draft it does not belong to", async (t) => {
  const { app, grants } = await fixture(t);
  const cookie = await sessionCookie(app);
  const draft = await createDraft(app, cookie);
  const other = await createDraft(app, cookie, { subject: "Another draft" });
  const request = askForApproval(grants, draft);

  const response = await app.inject({
    method: "GET",
    url: `/api/mail-drafts/${other.draft_id}/approval-requests/${request.approval_request_id}`,
    headers: { host: HOST, cookie },
  });
  assert.equal(response.statusCode, 409);
  assert.equal(response.json().code, "APPROVAL_CONTENT_MISMATCH");
});

test("a revised draft retires the request instead of showing content it no longer covers", async (t) => {
  const { app, grants } = await fixture(t);
  const cookie = await sessionCookie(app);
  const draft = await createDraft(app, cookie);
  const request = askForApproval(grants, draft);

  const revised = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${draft.draft_id}/revisions`,
    headers: requestHeaders(cookie),
    payload: {
      request_id: newPublicId("req"),
      expected_revision_id: draft.revision_id,
      to: ["recipient@example.test"],
      cc: [],
      bcc: [],
      subject: "Agent drafted subject, revised",
      html_body: "<p>Different body.</p>",
    },
  });
  assert.equal(revised.statusCode, 200, revised.body);

  const detail = await app.inject({
    method: "GET",
    url: `/api/mail-drafts/${draft.draft_id}/approval-requests/${request.approval_request_id}`,
    headers: { host: HOST, cookie },
  });
  assert.equal(detail.statusCode, 200, detail.body);
  assert.equal(detail.json().binding_current, false);
  assert.equal(detail.json().actionable, false);
  // Showing the new body next to the old approval would be the substitution
  // this whole design exists to prevent.
  assert.equal(Object.hasOwn(detail.json(), "preview"), false);

  const approve = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${draft.draft_id}/approval-requests/${request.approval_request_id}/approve`,
    headers: requestHeaders(cookie),
    payload: {
      expected_revision_id: draft.revision_id,
      expected_content_hash: request.content_hash,
    },
  });
  assert.equal(approve.statusCode, 409);
  assert.equal(approve.json().code, "APPROVAL_CONTENT_MISMATCH");
});

test("approving grants permission and sends nothing", async (t) => {
  const { app, db, grants } = await fixture(t);
  const cookie = await sessionCookie(app);
  const draft = await createDraft(app, cookie);
  const request = askForApproval(grants, draft);

  const approve = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${draft.draft_id}/approval-requests/${request.approval_request_id}/approve`,
    headers: requestHeaders(cookie),
    payload: {
      expected_revision_id: draft.revision_id,
      expected_content_hash: request.content_hash,
    },
  });
  assert.equal(approve.statusCode, 200, approve.body);
  const approved = approve.json();
  assert.equal(approved.status, "approved");
  assert.equal(approved.sent, false);
  assert.equal(approved.approved_by, "local_user");
  assert.equal(approved.consumed_delivery_id, null);
  assert.equal(grants.getRequest(request.approval_request_id).consumed_delivery_id, null);

  const deliveries = db.prepare("SELECT COUNT(*) AS count FROM mail_delivery_attempts").get();
  assert.equal(deliveries.count, 0);
  const row = db.prepare("SELECT status, sent_api_mid FROM mail_drafts WHERE draft_id = ?").get(draft.draft_id);
  assert.equal(row.status, "awaiting_confirmation");
  assert.equal(row.sent_api_mid, null);
});

test("a page left open cannot approve content it is no longer showing", async (t) => {
  const { app, grants } = await fixture(t);
  const cookie = await sessionCookie(app);
  const draft = await createDraft(app, cookie);
  const request = askForApproval(grants, draft);
  const other = await createDraft(app, cookie, { subject: "Another draft" });
  const otherRequest = askForApproval(grants, other);

  // The tab still shows `other`'s revision while the draft has moved on.
  const approve = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${other.draft_id}/approval-requests/${otherRequest.approval_request_id}/approve`,
    headers: requestHeaders(cookie),
    payload: {
      expected_revision_id: other.current_revision.revision_id,
      expected_content_hash: "sha256:".concat("0".repeat(64)),
    },
  });
  assert.equal(approve.statusCode, 409);
  assert.equal(approve.json().code, "APPROVAL_CONTENT_MISMATCH");
  assert.equal(grants.getRequest(request.approval_request_id).status, "pending");
  assert.equal(grants.getRequest(otherRequest.approval_request_id).status, "pending");
});

test("approval identity comes from the session, never from the request body", async (t) => {
  const { app, grants } = await fixture(t);
  const cookie = await sessionCookie(app);
  const draft = await createDraft(app, cookie);
  const request = askForApproval(grants, draft);

  const forged = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${draft.draft_id}/approval-requests/${request.approval_request_id}/approve`,
    headers: requestHeaders(cookie),
    payload: {
      expected_revision_id: draft.revision_id,
      expected_content_hash: request.content_hash,
      approved_by: "someone-else",
      purpose: "mcp_send",
    },
  });
  assert.equal(forged.statusCode, 400);
  assert.equal(forged.json().code, "DRAFT_INPUT_INVALID");
  assert.equal(grants.getRequest(request.approval_request_id).status, "pending");
});

test("approving requires the same-origin local session guards", async (t) => {
  const { app, grants } = await fixture(t);
  const cookie = await sessionCookie(app);
  const draft = await createDraft(app, cookie);
  const request = askForApproval(grants, draft);
  const url = `/api/mail-drafts/${draft.draft_id}/approval-requests/${request.approval_request_id}/approve`;
  const payload = { expected_revision_id: draft.revision_id, expected_content_hash: request.content_hash };

  const noSession = await app.inject({ method: "POST", url, headers: { host: HOST }, payload });
  assert.equal(noSession.statusCode, 401);
  assert.equal(noSession.json().code, "LOCAL_SESSION_REQUIRED");

  const crossOrigin = await app.inject({
    method: "POST",
    url,
    headers: requestHeaders(cookie, { origin: "http://127.0.0.1:54321" }),
    payload,
  });
  assert.equal(crossOrigin.statusCode, 403);
  assert.equal(crossOrigin.json().code, "SAME_ORIGIN_REQUIRED");
  assert.equal(grants.getRequest(request.approval_request_id).status, "pending");
});

test("rejecting and revoking leave nothing an agent could still send", async (t) => {
  const { app, grants } = await fixture(t);
  const cookie = await sessionCookie(app);
  const draft = await createDraft(app, cookie);
  const rejected = askForApproval(grants, draft);
  const approved = askForApproval(grants, draft, { request_id: newPublicId("req") });

  const rejectResponse = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${draft.draft_id}/approval-requests/${rejected.approval_request_id}/reject`,
    headers: requestHeaders(cookie),
    payload: {},
  });
  assert.equal(rejectResponse.statusCode, 200, rejectResponse.body);
  assert.equal(rejectResponse.json().status, "rejected");

  const approve = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${draft.draft_id}/approval-requests/${approved.approval_request_id}/approve`,
    headers: requestHeaders(cookie),
    payload: {
      expected_revision_id: draft.revision_id,
      expected_content_hash: approved.content_hash,
    },
  });
  assert.equal(approve.statusCode, 200, approve.body);

  const revoke = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${draft.draft_id}/approval-requests/revoke`,
    headers: requestHeaders(cookie),
    payload: { reason: "changed_my_mind" },
  });
  assert.equal(revoke.statusCode, 200, revoke.body);
  assert.equal(revoke.json().revoked, 1);
  assert.equal(grants.getRequest(approved.approval_request_id).status, "revoked");

  const send = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${draft.draft_id}/approval-requests/${approved.approval_request_id}/approve`,
    headers: requestHeaders(cookie),
    payload: {
      expected_revision_id: draft.revision_id,
      expected_content_hash: approved.content_hash,
    },
  });
  assert.equal(send.statusCode, 409);
});
