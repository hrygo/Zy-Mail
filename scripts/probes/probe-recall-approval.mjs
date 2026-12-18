/**
 * Does the recall approval chain actually hold, or only look like it does?
 *
 * C24 sat at `待实现` because a recall has no draft: `mail_approval_requests`
 * carries `draft_id` and `revision_id` as NOT NULL and pins `purpose` to
 * `mcp_send`, so the send path's safety rests on columns a recall cannot fill.
 * Decision one said not to weaken that -- build a separate chain for recall.
 * The argument for a separate table was that keeping `draft_id` NOT NULL keeps
 * the send path free of a "does this row have a draft" branch at every read.
 * That argument is only worth anything if the new chain is genuinely as tight,
 * so this drives the real service and the real database.
 *
 * What is checked, and why each one is the load-bearing one:
 *   1. A request can only name a message this mailbox actually sent, with a
 *      Coremail mid. Anything else is refused at preview.
 *   2. Re-previewing does not extend the window. A person has to have had the
 *      chance to notice a request, so the second caller must not buy more time.
 *   3. Approval binds to the preview that was displayed. Approving against a
 *      different hash is refused, which is what makes "I approved what I saw"
 *      checkable rather than asserted.
 *   4. An approval is spent exactly once. A retry after an uncertain turn is a
 *      replay, never a second recall.
 *   5. Expiry, rejection and revocation all refuse a later consume.
 *   6. If the message is re-synced onto a different mid after approval, the
 *      binding stops being current and the approval is unusable -- the
 *      substitution case the whole design exists to prevent.
 *   7. The database refuses a consume that was never approved, so this does not
 *      rest on the service being the only thing that can say no.
 *
 * Deliberately not testing: real Coremail, a real recall, real sending, or any
 * model. Nothing here leaves the machine.
 */
import { dirname, join, resolve } from "node:path";

import { fileURLToPath } from "node:url";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const { createDatabase } = await import(`${ROOT}/src/db/driver.js`);
const { initSchema } = await import(`${ROOT}/src/db/index.js`);
const { createMailRecallApprovalService } = await import(`${ROOT}/src/services/mail-recall-approval.js`);
const { resolveLocalRecallTarget, recallWithApproval, RecallUnverifiedError } = await import(
  `${ROOT}/src/services/mail-recall.js`
);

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

function capture(fn) {
  try {
    return { value: fn() };
  } catch (error) {
    return { error };
  }
}

async function captureAsync(fn) {
  try {
    return { value: await fn() };
  } catch (error) {
    return { error };
  }
}

function newDb() {
  const db = createDatabase(":memory:");
  initSchema(db);
  const sent = db.prepare(
    "INSERT INTO emails (id, message_id, api_mid, subject, direction, from_addr, to_list, cc_list, date) VALUES (?, ?, ?, ?, 'outbound', ?, ?, ?, ?)",
  );
  sent.run(9001, "<sent-a@example.test>", "1:SENT-A", "季度对账", "me@example.test", "peer@example.test", "c@example.test", "2026-09-30T02:00:00Z");
  sent.run(9002, "<sent-b@example.test>", "1:SENT-B", "第二封", "me@example.test", "other@example.test", null, "2026-09-30T03:00:00Z");
  db.prepare(
    "INSERT INTO emails (id, message_id, subject, direction, from_addr, to_addr, date) VALUES (?, ?, ?, 'inbound', ?, ?, ?)",
  ).run(9003, "<received@example.test>", "收到的信", "peer@example.test", "me@example.test", "2026-09-30T04:00:00Z");
  // No api_mid and no message_id: nothing the server could be asked about.
  db.prepare("INSERT INTO emails (id, subject, direction, from_addr, to_addr, date) VALUES (?, ?, 'outbound', ?, ?, ?)")
    .run(9004, "没有 mid 的外发", "me@example.test", "peer@example.test", "2026-09-30T05:00:00Z");

  let tick = Date.parse("2026-10-01T00:00:00.000Z");
  const approvals = createMailRecallApprovalService({ db, clock: () => tick });
  return {
    db,
    approvals,
    advance(ms) { tick += ms; },
    at(ms) { tick = Date.parse("2026-10-01T00:00:00.000Z") + ms; },
  };
}

const ACTOR = "agent@example.test";

// ── 1. a request can only name a message this mailbox sent ──────────────────
console.log("\n1. the target has to be a message this mailbox actually sent");
{
  const { db, approvals } = newDb();
  const preview = approvals.previewForRecallApproval({
    request_id: "req_recall_target_ok", email_id: 9001, actor: ACTOR,
  });
  check("an outbound message with a mid opens an approval", preview.status === "pending", preview.status);
  check("the approval records the mid without the wire prefix", preview.server_mid === "SENT-A", preview.server_mid);
  check("the preview shows what the person is approving",
    preview.preview?.subject === "季度对账" && preview.preview.to.includes("peer@example.test"),
    JSON.stringify(preview.preview));
  check("the preview carries a hash to approve against",
    /^sha256:[a-f0-9]{64}$/u.test(preview.preview_hash), preview.preview_hash);
  check("it does not claim the recall already happened",
    preview.confirmation_channel === "webui" && preview.consumed_at === null,
    `${preview.confirmation_channel}/${preview.consumed_at}`);

  check("an inbound message cannot be recalled",
    capture(() => approvals.previewForRecallApproval({
      request_id: "req_recall_inbound", email_id: 9003, actor: ACTOR,
    })).error?.code === "RECALL_TARGET_NOT_SENT");
  check("an unknown message is reported as not found",
    capture(() => approvals.previewForRecallApproval({
      request_id: "req_recall_missing", email_id: 999999, actor: ACTOR,
    })).error?.code === "RECALL_TARGET_NOT_FOUND");
  check("a sent message with no Coremail mid is refused",
    capture(() => approvals.previewForRecallApproval({
      request_id: "req_recall_nomid", email_id: 9004, actor: ACTOR,
    })).error?.code === "RECALL_TARGET_NO_MID");
  check("a non-positive email id is refused before any lookup",
    capture(() => approvals.previewForRecallApproval({
      request_id: "req_recall_badid", email_id: 0, actor: ACTOR,
    })).error?.code === "RECALL_TARGET_INVALID");
  db.close();
}

// ── 2. re-previewing does not buy more time ────────────────────────────────
console.log("\n2. a replayed preview keeps the original window");
{
  const { db, approvals, advance } = newDb();
  const first = approvals.previewForRecallApproval({
    request_id: "req_recall_replay", email_id: 9001, actor: ACTOR, ttl_ms: 60_000,
  });
  advance(30_000);
  const replay = approvals.previewForRecallApproval({
    request_id: "req_recall_replay", email_id: 9001, actor: ACTOR, ttl_ms: 600_000,
  });
  check("the replay is reported as a replay", replay.replayed === true);
  check("the replay does not extend the expiry", replay.expires_at === first.expires_at,
    `${replay.expires_at} vs ${first.expires_at}`);
  check("only one row exists",
    Number(db.prepare("SELECT COUNT(*) AS c FROM mail_recall_approval_requests").get().c) === 1);
  check("reusing the id for a different message is refused",
    capture(() => approvals.previewForRecallApproval({
      request_id: "req_recall_replay", email_id: 9002, actor: ACTOR,
    })).error?.code === "APPROVAL_REQUEST_CONFLICT");
  check("reusing the id for a different actor is refused",
    capture(() => approvals.previewForRecallApproval({
      request_id: "req_recall_replay", email_id: 9001, actor: "someone-else@example.test",
    })).error?.code === "APPROVAL_REQUEST_CONFLICT");
  db.close();
}

// ── 3. approval binds to the preview that was displayed ────────────────────
console.log("\n3. approval binds to the hash of the preview shown");
{
  const { db, approvals } = newDb();
  const preview = approvals.previewForRecallApproval({
    request_id: "req_recall_bind", email_id: 9001, actor: ACTOR,
  });
  check("approving a different hash is refused",
    capture(() => approvals.approveFromLocalUi({
      request_id: "req_recall_bind", email_id: 9001,
      expected_preview_hash: `sha256:${"0".repeat(64)}`, approved_by: "local_user",
    })).error?.code === "APPROVAL_CONTENT_MISMATCH");
  check("approving the wrong message is refused",
    capture(() => approvals.approveFromLocalUi({
      request_id: "req_recall_bind", email_id: 9002,
      expected_preview_hash: preview.preview_hash, approved_by: "local_user",
    })).error?.code === "APPROVAL_CONTENT_MISMATCH");
  check("a malformed hash is refused before any lookup",
    capture(() => approvals.approveFromLocalUi({
      request_id: "req_recall_bind", email_id: 9001,
      expected_preview_hash: "not-a-hash", approved_by: "local_user",
    })).error?.code === "APPROVAL_CONTENT_HASH_INVALID");
  check("no approval was written by any of those refusals",
    approvals.getRequest("req_recall_bind").status === "pending");

  const approved = approvals.approveFromLocalUi({
    request_id: "req_recall_bind", email_id: 9001,
    expected_preview_hash: preview.preview_hash, approved_by: "local_user",
  });
  check("approving the hash that was shown succeeds", approved.status === "approved", approved.status);
  check("the approver is recorded", approved.approved_by === "local_user");
  check("approving again is a replay, not a second grant",
    approvals.approveFromLocalUi({
      request_id: "req_recall_bind", email_id: 9001,
      expected_preview_hash: preview.preview_hash, approved_by: "local_user",
    }).replayed === true);
  db.close();
}

// ── 4. one approval, one recall ─────────────────────────────────────────────
console.log("\n4. an approval is spent exactly once");
{
  const { db, approvals } = newDb();
  const preview = approvals.previewForRecallApproval({
    request_id: "req_recall_spend", email_id: 9001, actor: ACTOR,
  });
  check("an unapproved request cannot be spent",
    capture(() => approvals.consumeForRecall({
      request_id: "req_recall_spend", preview_hash: preview.preview_hash,
    })).error?.code === "APPROVAL_NOT_GRANTED");
  approvals.approveFromLocalUi({
    request_id: "req_recall_spend", email_id: 9001,
    expected_preview_hash: preview.preview_hash, approved_by: "local_user",
  });

  const spent = approvals.consumeForRecall({
    request_id: "req_recall_spend", preview_hash: preview.preview_hash,
  });
  check("the approved request spends", spent.status === "consumed" && spent.replayed === false, spent.status);
  check("it returns exactly what the caller needs to act on",
    spent.server_mid === "SENT-A" && spent.email_id === 9001,
    `${spent.server_mid}/${spent.email_id}`);
  check("the spend is timestamped", typeof spent.consumed_at === "string");

  const again = approvals.consumeForRecall({
    request_id: "req_recall_spend", preview_hash: preview.preview_hash,
  });
  check("a retry after the spend is a replay, not a second recall",
    again.replayed === true && again.status === "consumed");
  check("spending with a different preview hash is refused",
    capture(() => approvals.consumeForRecall({
      request_id: "req_recall_spend", preview_hash: `sha256:${"1".repeat(64)}`,
    })).error?.code === "APPROVAL_CONTENT_MISMATCH");
  db.close();
}

// ── 5. expiry, rejection and revocation each refuse a later spend ───────────
console.log("\n5. the other three terminal states all refuse a spend");
{
  const { db, approvals, at } = newDb();
  const expiring = approvals.previewForRecallApproval({
    request_id: "req_recall_expiry", email_id: 9001, actor: ACTOR, ttl_ms: 60_000,
  });
  at(61_000);
  check("approving past the window reports expiry",
    capture(() => approvals.approveFromLocalUi({
      request_id: "req_recall_expiry", email_id: 9001,
      expected_preview_hash: expiring.preview_hash, approved_by: "local_user",
    })).error?.code === "APPROVAL_EXPIRED");
  check("the expiry is applied on the way out rather than lost in the rollback",
    approvals.getRequest("req_recall_expiry").status === "expired");
  check("an expired request cannot be spent",
    capture(() => approvals.consumeForRecall({
      request_id: "req_recall_expiry", preview_hash: expiring.preview_hash,
    })).error?.code === "APPROVAL_NOT_GRANTED");

  at(0);
  const rejected = approvals.previewForRecallApproval({
    request_id: "req_recall_reject", email_id: 9001, actor: ACTOR,
  });
  approvals.rejectFromLocalUi({ request_id: "req_recall_reject", approved_by: "local_user" });
  check("a rejected request cannot be approved afterwards",
    capture(() => approvals.approveFromLocalUi({
      request_id: "req_recall_reject", email_id: 9001,
      expected_preview_hash: rejected.preview_hash, approved_by: "local_user",
    })).error?.code === "APPROVAL_REQUEST_NOT_PENDING");
  check("a rejected request cannot be spent",
    capture(() => approvals.consumeForRecall({
      request_id: "req_recall_reject", preview_hash: rejected.preview_hash,
    })).error?.code === "APPROVAL_NOT_GRANTED");
  check("a rejection cannot be rejected twice",
    capture(() => approvals.rejectFromLocalUi({
      request_id: "req_recall_reject", approved_by: "local_user",
    })).error?.code === "APPROVAL_REQUEST_NOT_PENDING");

  const revocable = approvals.previewForRecallApproval({
    request_id: "req_recall_revoke", email_id: 9001, actor: ACTOR,
  });
  approvals.approveFromLocalUi({
    request_id: "req_recall_revoke", email_id: 9001,
    expected_preview_hash: revocable.preview_hash, approved_by: "local_user",
  });
  // Only the approved one is still revocable: the expired and rejected rows
  // reached a terminal state on their own and are not "revoked" retroactively.
  check("revoking reports how many it revoked",
    approvals.revokeForEmail(9001, { actor: "local_user" }).revoked === 1,
    `${approvals.revokeForEmail(9001, { actor: "local_user" }).revoked}`);
  check("a revoked request cannot be spent",
    capture(() => approvals.consumeForRecall({
      request_id: "req_recall_revoke", preview_hash: revocable.preview_hash,
    })).error?.code === "APPROVAL_NOT_GRANTED");
  check("a second revoke finds nothing left to revoke",
    approvals.revokeForEmail(9001, { actor: "local_user" }).revoked === 0);
  db.close();
}

// ── 6. a re-synced mid makes an existing approval unusable ──────────────────
console.log("\n6. the binding stops being current when the message changes under it");
{
  const { db, approvals } = newDb();
  const preview = approvals.previewForRecallApproval({
    request_id: "req_recall_resync", email_id: 9001, actor: ACTOR,
  });
  approvals.approveFromLocalUi({
    request_id: "req_recall_resync", email_id: 9001,
    expected_preview_hash: preview.preview_hash, approved_by: "local_user",
  });
  check("the binding is current while the mid still matches",
    approvals.describeRequest("req_recall_resync").binding_current === true);

  db.prepare("UPDATE emails SET api_mid = '1:SENT-A-MOVED' WHERE id = 9001").run();
  const after = approvals.describeRequest("req_recall_resync");
  check("after a resync the binding is no longer current", after.binding_current === false);
  check("and the request stops being actionable", after.actionable === false);
  check("the stale request is not shown next to content it does not cover",
    after.preview === undefined, JSON.stringify(after.preview));
  check("an approval bound to a moved message cannot be spent",
    capture(() => approvals.consumeForRecall({
      request_id: "req_recall_resync", preview_hash: preview.preview_hash,
    })).error?.code === "APPROVAL_CONTENT_MISMATCH");
  db.close();
}

// ── 7. the database refuses what the service would refuse ───────────────────
console.log("\n7. the database refuses an unapproved consume on its own");
{
  const { db, approvals } = newDb();
  const preview = approvals.previewForRecallApproval({
    request_id: "req_recall_dbguard", email_id: 9001, actor: ACTOR,
  });
  check("a direct consume of a pending row is refused by the trigger",
    capture(() => db.prepare(
      "UPDATE mail_recall_approval_requests SET status = 'consumed', consumed_at = ? WHERE request_id = ? AND status = 'pending'",
    ).run(new Date().toISOString(), "req_recall_dbguard")).error?.message?.includes("RECALL_APPROVAL_NOT_APPROVED") === true);
  // The timestamp guard only becomes reachable once the row is approved, so it
  // has to be checked from that state rather than from pending.
  approvals.approveFromLocalUi({
    request_id: "req_recall_dbguard", email_id: 9001,
    expected_preview_hash: preview.preview_hash, approved_by: "local_user",
  });
  check("a consume without a timestamp is refused by the trigger",
    capture(() => db.prepare(
      "UPDATE mail_recall_approval_requests SET status = 'consumed' WHERE request_id = ? AND status = 'approved'",
    ).run("req_recall_dbguard")).error?.message?.includes("RECALL_APPROVAL_CONSUMED_AT_MISSING") === true);
  check("the approved row is still approved after those refusals",
    approvals.getRequest("req_recall_dbguard").status === "approved");
  check("a row naming an inbound message is refused by the trigger",
    capture(() => db.prepare(`INSERT INTO mail_recall_approval_requests
      (request_id, email_id, server_mid, mboxa, preview_hash, requested_actor, status, created_at, expires_at)
      VALUES ('req_recall_db_inbound', 9003, 'RECEIVED', '', ?, ?, 'pending', ?, ?)`)
      .run(preview.preview_hash, ACTOR, new Date().toISOString(), new Date(Date.now() + 60_000).toISOString()))
      .error?.message?.includes("RECALL_APPROVAL_TARGET_INVALID") === true);
  check("a row whose mid does not match the message is refused by the trigger",
    capture(() => db.prepare(`INSERT INTO mail_recall_approval_requests
      (request_id, email_id, server_mid, mboxa, preview_hash, requested_actor, status, created_at, expires_at)
      VALUES ('req_recall_db_wrongmid', 9001, 'SOME-OTHER-MID', '', ?, ?, 'pending', ?, ?)`)
      .run(preview.preview_hash, ACTOR, new Date().toISOString(), new Date(Date.now() + 60_000).toISOString()))
      .error?.message?.includes("RECALL_APPROVAL_TARGET_INVALID") === true);
  check("a malformed preview hash is refused by the trigger",
    capture(() => db.prepare(`INSERT INTO mail_recall_approval_requests
      (request_id, email_id, server_mid, mboxa, preview_hash, requested_actor, status, created_at, expires_at)
      VALUES ('req_recall_db_hash', 9001, 'SENT-A', '', 'nope', ?, 'pending', ?, ?)`)
      .run(ACTOR, new Date().toISOString(), new Date(Date.now() + 60_000).toISOString()))
      .error?.message?.includes("RECALL_APPROVAL_PREVIEW_HASH_INVALID") === true);
  db.close();
}

// ── 8. the review surface sees what it needs to decide ──────────────────────
console.log("\n8. the review surface carries what a person needs to decide");
{
  const { db, approvals } = newDb();
  approvals.previewForRecallApproval({
    request_id: "req_recall_review_one", email_id: 9001, actor: ACTOR,
  });
  approvals.previewForRecallApproval({
    request_id: "req_recall_review_two", email_id: 9002, actor: ACTOR,
  });
  const listed = approvals.listForReview();
  check("both requests are listed", listed.length === 2, `${listed.length}`);
  check("the list is newest first",
    listed[0].approval_request_id === "req_recall_review_two", listed[0]?.approval_request_id);
  check("a pending, current, unexpired request is actionable",
    listed.every((entry) => entry.actionable === true));
  check("the list does not carry a preview per row",
    listed.every((entry) => entry.preview === undefined));
  check("the list is bounded",
    approvals.listForReview({ limit: 1 }).length === 1);
  check("an out-of-range limit falls back rather than returning everything",
    approvals.listForReview({ limit: 0 }).length === 2);

  const detail = approvals.describeRequest("req_recall_review_one");
  check("opening one request shows its preview", detail.preview?.subject === "季度对账", detail.preview?.subject);
  check("it states that approval happens in the UI, not here",
    detail.confirmation_channel === "webui");
  check("an unknown request id is a 404, not a crash",
    capture(() => approvals.describeRequest("req_recall_nonexistent_long")).error?.status === 404);
  db.close();
}

// ── 9. both entries resolve a target the same way ───────────────────────────
console.log("\n9. one resolver serves both entries");
{
  const { db, approvals } = newDb();
  check("a sent message resolves to its mid without the wire prefix",
    resolveLocalRecallTarget(db, 9001).mid === "SENT-A");
  check("the subject travels with it, for the preview a person reads",
    resolveLocalRecallTarget(db, 9001).subject === "季度对账");
  check("an inbound message is refused by the shared resolver too",
    capture(() => resolveLocalRecallTarget(db, 9003)).error?.code === "RECALL_TARGET_NOT_SENT");
  check("an unknown message is refused by the shared resolver too",
    capture(() => resolveLocalRecallTarget(db, 999999)).error?.code === "RECALL_TARGET_NOT_FOUND");
  check("a non-positive id is refused before any lookup",
    capture(() => resolveLocalRecallTarget(db, 0)).error?.code === "RECALL_TARGET_INVALID");

  const preview = approvals.previewForRecallApproval({ request_id: "req_recall_mid_probe", mid: "1:SENT-A", actor: ACTOR });
  check("the MID lookup binds the same local target and subject",
    preview.email_id === 9001 && preview.preview.subject === "季度对账");
  db.close();
}

// ── 10. spending an approval and an unconfirmed server both stay honest ─────
console.log("\n10. an unconfirmed recall is not reported as a failed one");
{
  const { db, approvals } = newDb();
  const preview = approvals.previewForRecallApproval({
    request_id: "req_recall_execute", email_id: 9001, actor: ACTOR,
  });
  approvals.approveFromLocalUi({
    request_id: "req_recall_execute", email_id: 9001,
    expected_preview_hash: preview.preview_hash, approved_by: "local_user",
  });
  const asked = [];
  const session = {
    async recallMessage(mid, mboxa) {
      asked.push({ mid, mboxa });
      return { code: "S_OK", recipients: [{ emailAddress: "peer@example.test", status: 1 }] };
    },
  };
  const recalled = await recallWithApproval({
    approvals, sessionFactory: () => session, request_id: "req_recall_execute", preview_hash: preview.preview_hash,
  });
  check("the server was asked for exactly the message the approval named",
    asked.length === 1 && asked[0].mid === "SENT-A", JSON.stringify(asked));
  check("a confirmed recall reports the raw per-recipient statuses",
    recalled.status === "recalled" && recalled.recipients[0].status === 1,
    JSON.stringify(recalled.recipients));
  check("it names the approval it spent",
    recalled.approval_request_id === "req_recall_execute");

  const pending = approvals.previewForRecallApproval({
    request_id: "req_recall_unverified", email_id: 9002, actor: ACTOR,
  });
  approvals.approveFromLocalUi({
    request_id: "req_recall_unverified", email_id: 9002,
    expected_preview_hash: pending.preview_hash, approved_by: "local_user",
  });
  const silent = {
    async recallMessage() {
      throw new Error("socket hang up");
    },
  };
  let unverified = null;
  try {
    await recallWithApproval({
      approvals, sessionFactory: () => silent, request_id: "req_recall_unverified", preview_hash: pending.preview_hash,
    });
  } catch (error) {
    unverified = error;
  }
  check("a server that never answers is not reported as a clean failure",
    unverified?.code === "RECALL_UNVERIFIED", unverified?.code);
  check("and it is not the ordinary error type a caller would retry blindly",
    unverified instanceof RecallUnverifiedError, unverified?.constructor?.name);
  check("the approval is still spent, because the call may well have landed",
    approvals.getRequest("req_recall_unverified").status === "consumed");

  // The circular-hash trap: passing the row's own hash back in must not be how
  // the check is satisfied. The caller's stale copy is what has to match.
  const stale = approvals.previewForRecallApproval({
    request_id: "req_recall_stale", email_id: 9001, actor: ACTOR,
  });
  approvals.approveFromLocalUi({
    request_id: "req_recall_stale", email_id: 9001,
    expected_preview_hash: stale.preview_hash, approved_by: "local_user",
  });
  db.prepare("UPDATE mail_recall_approval_requests SET preview_hash = ? WHERE request_id = ?")
    .run(`sha256:${"a".repeat(64)}`, "req_recall_stale");
  const drifted = await captureAsync(() => recallWithApproval({
    approvals, sessionFactory: () => session, request_id: "req_recall_stale", preview_hash: stale.preview_hash,
  }));
  check("a request re-pointed after approval cannot be spent with the old hash",
    drifted.error?.code === "APPROVAL_CONTENT_MISMATCH", drifted.error?.code);

  // The ordering property: a refused recall must not have opened a session.
  // Otherwise anyone can make this product resolve its profile and reach for a
  // credential by asking for a recall that was never going to be allowed.
  let openedSessions = 0;
  const counting = { recallMessage: session.recallMessage };
  const notApproved = approvals.previewForRecallApproval({
    request_id: "req_recall_no_session", email_id: 9001, actor: ACTOR,
  });
  const refused = await captureAsync(() => recallWithApproval({
    approvals,
    sessionFactory: () => {
      openedSessions += 1;
      return counting;
    },
    request_id: "req_recall_no_session",
    preview_hash: `sha256:${"b".repeat(64)}`,
  }));
  check("a recall refused for a bad preview hash never opens a session",
    refused.error?.code === "APPROVAL_CONTENT_MISMATCH" && openedSessions === 0,
    `${refused.error?.code}/${openedSessions} sessions`);
  check("no approval was spent by that refusal",
    approvals.getRequest(notApproved.approval_request_id).status === "pending");
  db.close();
}

console.log(`\n${passed}/${passed + failed} passing`);
if (failed > 0) process.exitCode = 1;
