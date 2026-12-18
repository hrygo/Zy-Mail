import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { createMailDraftService } from "../src/services/mail-draft-service.js";
import { createMailDraftApprovalService } from "../src/services/mail-draft-approval.js";
import { createMailApprovalGrantsService } from "../src/services/mail-approval-grants.js";
import { createMailDeliveryAttemptsService } from "../src/services/mail-delivery-attempts.js";
import { createMailDraftDeliveryService } from "../src/services/mail-draft-delivery.js";
import { newPublicId } from "../src/workspace/ids.js";

process.env.ZYMAIL_POLICY_TEST = "1";

const BASE_TIME = Date.parse("2026-09-05T08:00:00.000Z");

function sentVerification() {
  return {
    ok: true,
    status: "OK",
    sentMid: "sent-api-mid",
    sentServerMid: "sent-api-mid",
    attempts: 1,
    message: {
      mid: "sent-api-mid",
      messageId: "<sent@example.test>",
      htmlBody: "<p>Review this private body.</p>",
      attachments: [],
    },
    persisted: true,
    persistence: { emailId: 1 },
  };
}

/**
 * An on-disk database with one independent connection per client.
 *
 * `:memory:` cannot express the thing under test: two callers racing for the
 * same approval have to be two real connections contending for one file, the
 * way two CLI processes or two MCP clients are.
 */
function multiClientFixture(t) {
  const root = mkdtempSync(join(tmpdir(), "zy-mail-delivery-idempotency-"));
  const dbPath = join(root, "mail.db");
  const open = [];

  function client(label, options = {}) {
    const db = createDatabase(dbPath);
    open.push(db);
    const clock = () => new Date(BASE_TIME);
    const approvalService = createMailDraftApprovalService({
      db,
      clock,
      approvalStorePath: join(root, `${label}-approval-tokens.json`),
    });
    const grants = createMailApprovalGrantsService({ db, clock, approvalService });
    const attempts = createMailDeliveryAttemptsService({ db, clock });
    const remoteSends = [];
    const value = {
      label,
      db,
      approvalService,
      grants,
      attempts,
      remoteSends,
      service: createMailDraftDeliveryService({
        db,
        approvalService,
        grantsService: grants,
        attemptsService: attempts,
        sessionFactory: () => ({
          async init() {},
          async sendMail(request) {
            remoteSends.push(request);
            if (options.parkOnSend) await options.parkOnSend.promise;
            return { mid: "sent-api-mid", msid: "1" };
          },
        }),
        verifyAndPersist: async () => sentVerification(),
      }),
    };
    return value;
  }

  const seed = client("seed");
  initSchema(seed.db);

  t.after(() => {
    for (const db of open.reverse()) {
      try {
        db.close();
      } catch {
        // A connection already closed by a failing assertion must not mask it.
      }
    }
    rmSync(root, { recursive: true, force: true });
  });

  return { root, dbPath, client, seed };
}

async function approvedDraft(clientValue) {
  const draftService = createMailDraftService({ db: clientValue.db, clock: () => new Date(BASE_TIME) });
  const draft = await draftService.createDraft({
    request_id: newPublicId("req"),
    actor: "agent:compose",
    to: ["recipient@example.test"],
    cc: [],
    bcc: [],
    subject: "Quarterly review",
    html_body: "<p>Review this private body.</p>",
  });
  const preview = clientValue.grants.previewForApprovalRequest({
    draft_id: draft.draft_id,
    actor: "agent:compose",
    request_id: newPublicId("req"),
  });
  clientValue.grants.approveFromLocalUi({
    request_id: preview.approval_request_id,
    draft_id: draft.draft_id,
    expected_revision_id: draft.revision_id,
    expected_content_hash: preview.content_hash,
    approved_by: "local_user",
  });
  return { draft, preview };
}

function send(clientValue, { requestId, draft, preview }) {
  return clientValue.service.sendAuthorizedDraft({
    request_id: requestId ?? newPublicId("req"),
    draft_id: draft.draft_id,
    actor: "agent:compose",
    approval_request_id: preview.approval_request_id,
    expected_revision_id: draft.revision_id,
  });
}

function eventTypes(db, draftId) {
  return db.prepare("SELECT event_type FROM mail_draft_events WHERE draft_id = ? ORDER BY rowid")
    .all(draftId)
    .map((row) => row.event_type);
}

test("two clients racing one approval produce exactly one delivery", async (t) => {
  const fx = multiClientFixture(t);
  const { draft, preview } = await approvedDraft(fx.seed);
  const a = fx.client("a");
  const b = fx.client("b");

  const settled = await Promise.allSettled([send(a, { draft, preview }), send(b, { draft, preview })]);

  assert.equal(a.remoteSends.length + b.remoteSends.length, 1, "exactly one remote send");
  assert.equal(
    fx.seed.db.prepare("SELECT COUNT(*) AS c FROM mail_delivery_attempts").get().c,
    1,
    "exactly one durable delivery attempt",
  );
  assert.equal(
    fx.seed.db.prepare("SELECT status FROM mail_drafts WHERE draft_id = ?").get(draft.draft_id).status,
    "sent",
  );
  assert.equal(fx.seed.grants.getRequest(preview.approval_request_id).status, "consumed");

  const events = eventTypes(fx.seed.db, draft.draft_id);
  assert.equal(events.filter((type) => type === "sending").length, 1, `one sending event: ${events}`);
  assert.equal(events.filter((type) => type === "sent").length, 1, `one sent event: ${events}`);

  // The loser must be refused with a code the agent can act on. A raw
  // SQLITE_BUSY or an unclassified store error would push it to invent a new
  // request_id, which is how one approval becomes two deliveries.
  const refused = settled.filter((outcome) => outcome.status === "rejected");
  assert.equal(refused.length, 1, `one refusal expected, got ${refused.length}`);
  assert.match(refused[0].reason?.code ?? "", /^DRAFT_DELIVERY_/u);

  const fulfilled = settled.filter((outcome) => outcome.status === "fulfilled");
  assert.equal(fulfilled.length, 1);
  assert.equal(fulfilled[0].value.status, "sent");
});

test("a concurrent replay of one request_id resolves to the same delivery", async (t) => {
  const fx = multiClientFixture(t);
  const { draft, preview } = await approvedDraft(fx.seed);
  const a = fx.client("a");
  const b = fx.client("b");
  const requestId = newPublicId("req");

  const settled = await Promise.allSettled([
    send(a, { requestId, draft, preview }),
    send(b, { requestId, draft, preview }),
  ]);

  assert.equal(a.remoteSends.length + b.remoteSends.length, 1, "exactly one remote send");
  // Neither caller may raise. A retry that errored would push the agent to try
  // a different request_id, which is the duplicate this whole path prevents.
  const fulfilled = settled.filter((outcome) => outcome.status === "fulfilled");
  assert.equal(fulfilled.length, 2, `both callers resolve: ${settled.map((o) => o.status).join(",")}`);

  const replays = fulfilled.filter((outcome) => outcome.value.replayed === true);
  const fresh = fulfilled.filter((outcome) => outcome.value.replayed !== true);
  assert.equal(replays.length, 1);
  assert.equal(fresh.length, 1);
  assert.equal(replays[0].value.delivery.delivery_id, fresh[0].value.delivery.delivery_id);
});

test("a retry after the send settled answers from the record, with no extra lookup", async (t) => {
  const fx = multiClientFixture(t);
  const { draft, preview } = await approvedDraft(fx.seed);
  const a = fx.client("a");
  const b = fx.client("b");
  const requestId = newPublicId("req");

  const first = await send(a, { requestId, draft, preview });
  assert.equal(first.status, "sent");
  assert.equal(a.remoteSends.length, 1);

  const retry = await send(b, { requestId, draft, preview });

  assert.equal(retry.replayed, true);
  assert.equal(b.remoteSends.length, 0, "a replay never reaches the transport");
  assert.equal(a.remoteSends.length + b.remoteSends.length, 1);
  assert.equal(
    fx.seed.db.prepare("SELECT COUNT(*) AS c FROM mail_delivery_attempts").get().c,
    1,
    "a retry does not mint a second delivery",
  );

  // Everything the MCP envelope reads has to be here. When the replay dropped
  // these, the agent had to spend a second tool call to learn which message it
  // had just sent — the round trip this contract exists to remove.
  assert.equal(retry.delivery.stage, "verified");
  assert.equal(retry.delivery.server_api_mid, "sent-api-mid");
  assert.equal(retry.delivery.server_rfc_message_id, "<sent@example.test>");
  assert.equal(retry.delivery.verification?.ok, true);
  assert.equal(retry.verification?.ok, true);
});

test("a caller arriving mid-delivery is refused, not served", async (t) => {
  let release;
  const parked = { promise: new Promise((resolve) => { release = resolve; }) };
  const fx = multiClientFixture(t);
  // The seed client needs the parked transport too, so re-create it with one.
  const a = fx.client("a", { parkOnSend: parked });
  const { draft, preview } = await approvedDraft(fx.seed);
  const b = fx.client("b");

  const inflight = send(a, { draft, preview });
  // Let the first caller get past its synchronous claim and into the transport.
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(a.remoteSends.length, 1, "the first caller is parked inside the transport");
  assert.equal(
    fx.seed.db.prepare("SELECT status FROM mail_drafts WHERE draft_id = ?").get(draft.draft_id).status,
    "sending",
  );

  const [second] = await Promise.allSettled([send(b, { draft, preview })]);

  assert.equal(second.status, "rejected", "the second caller must be refused, not served");
  assert.match(second.reason?.code ?? "", /^DRAFT_DELIVERY_/u);
  assert.equal(b.remoteSends.length, 0, "the second client never reaches the transport");

  release();
  const settled = await inflight;
  assert.equal(settled.status, "sent");
  assert.equal(a.remoteSends.length + b.remoteSends.length, 1);
});
