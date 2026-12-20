/**
 * Can the recall approval page actually be trusted to record a human decision?
 *
 * The service probe proves the chain holds when it is called correctly. This
 * one drives the HTTP surface, because that is where the guarantees are easiest
 * to lose: a route that forgets the session check, accepts a cross-origin
 * click, or approves without binding to what was displayed would leave the
 * service perfectly correct and the boundary wide open.
 *
 * The four things checked are the ones a browser could get wrong and a service
 * test could never notice:
 *   1. No valid local session, no queue -- not even to read it.
 *   2. A request that is not same-origin cannot record a decision.
 *   3. The approve call must carry the hash of the preview shown.
 *   4. Approving does not also recall. The response has to say so in a field
 *      the page cannot quietly ignore.
 */
import { dirname, join, resolve } from "node:path";

import { fileURLToPath } from "node:url";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const { createDatabase } = await import(`${ROOT}/src/db/driver.js`);
const { initSchema } = await import(`${ROOT}/src/db/index.js`);
const { createMailRecallApprovalService } = await import(`${ROOT}/src/services/mail-recall-approval.js`);
const { mailRecallApprovalRoutes } = await import(`${ROOT}/src/webui/routes/mail-recall-approvals.js`);
const { default: Fastify } = await import("fastify");

let passed = 0;
let failed = 0;

function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` — ${detail}`}`);
  }
}

const HOST = "127.0.0.1:4111";
const db = createDatabase(":memory:");
initSchema(db);
db.prepare(
  "INSERT INTO emails (id, message_id, api_mid, subject, direction, from_addr, to_list, date) VALUES (?, ?, ?, ?, 'outbound', ?, ?, ?)",
).run(9101, "<sent-r@example.test>", "1:SENT-R", "需要撤回的一封", "me@example.test", "peer@example.test", "2026-09-30T02:00:00Z");

const approvals = createMailRecallApprovalService({ db });
const preview = approvals.previewForRecallApproval({
  request_id: "req_route_review", email_id: 9101, actor: "agent@example.test",
});

// A session service that trusts exactly one header value, so the tests below
// are exercising the routes' own checks and not this stub's leniency.
const sessionService = {
  validateHost: (host) => ({ ok: host === HOST }),
  authenticate: (request) => (request.headers["x-local-session"] === "good"
    ? { ok: true, actor: "local_user" }
    : { ok: false, code: "LOCAL_SESSION_REQUIRED" }),
};

const app = Fastify();
await app.register(mailRecallApprovalRoutes, { sessionService, recallApprovalService: approvals });
await app.ready();

const browserHeaders = (extra = {}) => ({
  host: HOST,
  origin: `http://${HOST}`,
  "sec-fetch-site": "same-origin",
  "x-zymail-ui": "1",
  "content-type": "application/json",
  "x-local-session": "good",
  ...extra,
});

const call = (method, url, { headers, payload } = {}) => app.inject({
  method, url, headers, ...(payload === undefined ? {} : { payload }),
});

console.log("\n1. the queue is not readable without a valid local session");
{
  // Host is sent deliberately: without it the request fails the host check and
  // never reaches the session check, which would make these assertions pass
  // for the wrong reason.
  const anonymous = await call("GET", "/api/mail-recall-approvals", { headers: { host: HOST } });
  check("an anonymous read of the queue is refused", anonymous.statusCode === 401, `${anonymous.statusCode}`);
  const anonymousOne = await call("GET", "/api/mail-recall-approvals/req_route_review", { headers: { host: HOST } });
  check("an anonymous read of one request is refused", anonymousOne.statusCode === 401, `${anonymousOne.statusCode}`);
  const noHost = await call("GET", "/api/mail-recall-approvals");
  check("a request with no local host at all is refused before anything else",
    noHost.statusCode === 403, `${noHost.statusCode}`);
  const wrongHost = await call("GET", "/api/mail-recall-approvals", {
    headers: browserHeaders({ host: "evil.example.com" }),
  });
  check("a request for a host that is not a local listener is refused",
    wrongHost.statusCode === 403, `${wrongHost.statusCode}`);
  const authorised = await call("GET", "/api/mail-recall-approvals", { headers: browserHeaders() });
  check("an authorised read lists the pending request",
    authorised.statusCode === 200 && authorised.json().data.length === 1,
    `${authorised.statusCode}/${authorised.json()?.data?.length}`);
  check("the list carries no preview, so scanning it cannot substitute for opening it",
    authorised.json().data[0].preview === undefined);
  const withQuery = await call("GET", "/api/mail-recall-approvals?limit=1", { headers: browserHeaders() });
  check("an unexpected query field is refused rather than ignored",
    withQuery.statusCode === 400, `${withQuery.statusCode}`);
}

console.log("\n2. a decision cannot be recorded from another origin");
{
  const crossOrigin = await call("POST", "/api/mail-recall-approvals/req_route_review/approve", {
    headers: browserHeaders({ origin: "http://evil.example.com" }),
    payload: { expected_preview_hash: preview.preview_hash },
  });
  check("a cross-origin approve is refused", crossOrigin.statusCode === 403, `${crossOrigin.statusCode}`);
  const noUiHeader = await call("POST", "/api/mail-recall-approvals/req_route_review/approve", {
    headers: browserHeaders({ "x-zymail-ui": "0" }),
    payload: { expected_preview_hash: preview.preview_hash },
  });
  check("an approve without the UI marker is refused", noUiHeader.statusCode === 403, `${noUiHeader.statusCode}`);
  const wrongContentType = await call("POST", "/api/mail-recall-approvals/req_route_review/approve", {
    headers: browserHeaders({ "content-type": "text/plain" }),
    payload: { expected_preview_hash: preview.preview_hash },
  });
  check("an approve that is not JSON is refused", wrongContentType.statusCode === 415, `${wrongContentType.statusCode}`);
  const anonymous = await call("POST", "/api/mail-recall-approvals/req_route_review/approve", {
    headers: { host: HOST, origin: `http://${HOST}`, "sec-fetch-site": "same-origin", "x-zymail-ui": "1", "content-type": "application/json" },
    payload: { expected_preview_hash: preview.preview_hash },
  });
  check("a same-origin approve without a session is refused", anonymous.statusCode === 401, `${anonymous.statusCode}`);
  check("none of those attempts recorded a decision",
    approvals.getRequest("req_route_review").status === "pending");
}

console.log("\n3. the approve click has to name the preview it is approving");
{
  const missing = await call("POST", "/api/mail-recall-approvals/req_route_review/approve", {
    headers: browserHeaders(), payload: {},
  });
  check("approving without the hash is refused", missing.statusCode === 400, `${missing.statusCode}`);
  const wrong = await call("POST", "/api/mail-recall-approvals/req_route_review/approve", {
    headers: browserHeaders(), payload: { expected_preview_hash: `sha256:${"0".repeat(64)}` },
  });
  check("approving against a different preview is refused", wrong.statusCode === 409, `${wrong.statusCode}`);
  const impersonation = await call("POST", "/api/mail-recall-approvals/req_route_review/approve", {
    headers: browserHeaders(),
    payload: { expected_preview_hash: preview.preview_hash, approved_by: "someone_else" },
  });
  check("a client cannot attribute the approval to someone else",
    impersonation.statusCode === 400, `${impersonation.statusCode}`);
  check("and the request is still pending after all of that",
    approvals.getRequest("req_route_review").status === "pending");
}

console.log("\n4. approving grants permission and does not withdraw anything");
{
  const approved = await call("POST", "/api/mail-recall-approvals/req_route_review/approve", {
    headers: browserHeaders(), payload: { expected_preview_hash: preview.preview_hash },
  });
  check("approving succeeds", approved.statusCode === 200, `${approved.statusCode}`);
  const body = approved.json();
  check("the request is approved", body.status === "approved", body.status);
  check("the approver comes from the session, not the body", body.approved_by === "local_user", body.approved_by);
  check("the response states plainly that nothing was withdrawn",
    body.recalled === false && /return to the original chat.*continue/i.test(body.next_action || ""), JSON.stringify(body.next_action));
  check("the recall itself did not happen",
    approvals.getRequest("req_route_review").consumed_at === null);

  const second = await call("POST", "/api/mail-recall-approvals/req_route_review/approve", {
    headers: browserHeaders(), payload: { expected_preview_hash: preview.preview_hash },
  });
  check("approving again is accepted as a replay rather than a second grant",
    second.statusCode === 200 && second.json().status === "approved", `${second.statusCode}`);

  const rejected = await call("POST", "/api/mail-recall-approvals/req_route_review/reject", {
    headers: browserHeaders(), payload: {},
  });
  check("an approved request can no longer be rejected", rejected.statusCode === 409, `${rejected.statusCode}`);
  const unknown = await call("GET", "/api/mail-recall-approvals/req_route_nonexistent", { headers: browserHeaders() });
  check("an unknown approval id is a 404", unknown.statusCode === 404, `${unknown.statusCode}`);
}

console.log("\n5. revoking is a literal segment, not a parseable id");
{
  const revoked = await call("POST", "/api/mail-recall-approvals/revoke", {
    headers: browserHeaders(), payload: { email_id: 9101, reason: "sent by mistake" },
  });
  check("revoking the message's approvals succeeds", revoked.statusCode === 200, `${revoked.statusCode}`);
  check("it reports how many it revoked", revoked.json().revoked === 1, `${revoked.json().revoked}`);
  const missingTarget = await call("POST", "/api/mail-recall-approvals/revoke", {
    headers: browserHeaders(), payload: {},
  });
  check("revoking without naming a message is refused", missingTarget.statusCode === 400, `${missingTarget.statusCode}`);
}

await app.close();
console.log("\n6. the draft approval route validates ids the same way");
{
  // Found while writing the recall routes: `zymail_preview_draft` publishes the
  // wide idempotency-key shape and the grants service accepts it, but the draft
  // route validated with the minted-id pattern instead. An agent that followed
  // its own tool schema produced an approval the human could not open, so
  // nobody could grant it. Asserted at the source because the existing test for
  // that route mints its ids, which satisfy both patterns and never saw it.
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(`${ROOT}/src/adapters/sidecar/routes/mail-drafts.js`, "utf8");
  const validation = readFileSync(`${ROOT}/src/application/draft/draft-request-validation.js`, "utf8");
  check("the draft route delegates to the application validation",
    source.includes("parseApprovalRequestId"));
  check("the draft route validates approval ids as idempotency keys",
    validation.includes('isIdempotencyKey(value, "req")'));
  check("the draft route no longer validates them as minted public ids",
    !validation.includes('isPublicId(value, "req")'));
  // The two shapes genuinely disagree, or none of the above matters.
  const ids = await import(`${ROOT}/src/workspace/ids.js`);
  const wide = "req_550e8400-e29b-41d4-a716-446655440000";
  check("an id in the shape the tool schema advertises is a valid idempotency key",
    ids.isIdempotencyKey(wide, "req") === true);
  check("and it is not a valid minted public id, which is what the two disagreed about",
    ids.isPublicId(wide, "req") === false);
}
db.close();
console.log(`\n${passed}/${passed + failed} passing`);
if (failed > 0) process.exitCode = 1;
