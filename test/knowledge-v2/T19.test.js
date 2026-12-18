/**
 * T19 - one ledger behind every promise not to repeat work.
 *
 * Six consumers -- drafts, compose, compose-send, local imports, contexts,
 * situations -- each keyed their promises in `api_idempotency`, a table
 * epoch 2 does not have. The ledger that does exist is
 * `workspace_operations`, and `src/workspace/operation-idempotency.js`
 * answers the three calls those consumers make (`begin` / `complete` /
 * `tombstone`) from it. The delivery coordinator keeps its own run and
 * receipt rows -- those are delivery bookkeeping, not ledger state -- and
 * takes a parent operation as its idempotency namespace.
 *
 * All three scenarios run against the real ledger on a real V2 database. A
 * mock of the operation service would agree with whatever namespace the
 * adapter filed, which is precisely the thing under test.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { createDatabase } from "../../src/db/driver.js";
import { createSchemaV2 } from "../../src/db/schema-v2.js";
import { createOperationService } from "../../src/knowledge/operations.js";
import { createOperationIdempotencyAdapter } from "../../src/workspace/operation-idempotency.js";
import { createMailDraftService } from "../../src/services/mail-draft-service.js";
import { createDeliveryCoordinator } from "../../src/services/delivery-coordinator.js";
import { newPublicId } from "../../src/workspace/ids.js";

process.env.ZYMAIL_POLICY_TEST = "1";

const AT = "2026-10-04T00:00:00.000Z";
const HASH_A = `sha256:${"a".repeat(64)}`;
const HASH_B = `sha256:${"b".repeat(64)}`;

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "zy-t19-"));
  const db = createDatabase(":memory:");
  createSchemaV2(db, { appVersion: "test" });
  // The delivery coordinator files its runs and receipts on the operation
  // ledger now, so the sandbox is the real epoch-2 schema -- no rebuilt V1
  // tables stand in for the ones the epoch deleted.
  return { root, db };
}

function draftRequest(overrides = {}) {
  return {
    request_id: newPublicId("req"),
    actor: "local_user",
    to: ["recipient@example.test"],
    cc: [],
    bcc: [],
    subject: "T19 draft",
    html_body: "<p>body</p>",
    ...overrides,
  };
}

/**
 * The delivery-idempotency suite keeps its meaning when the store behind it
 * changes: an identical create replays, a changed body under the same key is
 * a conflict, and only one draft row ever exists.
 */
describe("T19 draft idempotency keeps its semantics on the ledger", () => {
  it("replays an identical create and refuses a changed body", async (t) => {
    const { db } = sandbox();
    t.after(() => db.close());
    const service = createMailDraftService({ db, clock: () => new Date(AT) });

    const input = draftRequest();
    const first = await service.createDraft(input);
    const replay = await service.createDraft(input);
    assert.deepEqual(replay, first);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM mail_drafts").get().count, 1);

    await assert.rejects(
      () => service.createDraft({ ...input, subject: "Changed subject" }),
      (error) => error.code === "IDEMPOTENCY_CONFLICT" && error.status === 409,
    );
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM mail_drafts").get().count, 1);

    // The promise lives in the ledger now, not in a table epoch 2 dropped.
    const rows = db.prepare("SELECT kind, action, status FROM workspace_operations").all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].kind, "draft_write");
    assert.equal(rows[0].action, "create");
    assert.equal(rows[0].status, "succeeded");
  });
});

/**
 * An unknown notification outcome stops. Retrying a feishu or direct_report
 * callback nobody confirmed is how a second notification goes out, so the
 * coordinator records `needs_action` without a provider receipt and schedules
 * nothing -- and a second `execute` for the same component answers from the
 * receipt rather than calling the provider again.
 */
describe("T19 an unknown notification outcome never retries itself", () => {
  it("records needs_action once and answers the second execute from the receipt", async (t) => {
    const { db } = sandbox();
    t.after(() => db.close());
    let calls = 0;
    const operations = createOperationService({ db, clock: () => new Date(AT) });
    const coordinator = createDeliveryCoordinator({
      db,
      clock: () => AT,
      operationService: operations,
      runFeishu: () => { calls += 1; throw new Error("provider hung up"); },
    });

    const delivery = coordinator.registerAnalysis({
      run_id: "t19-run-1",
      pipeline: "daily",
      snapshot_hash: HASH_A,
      analysis_hash: HASH_B,
      staged_markdown: false,
      has_action_items: false,
      feishu_enabled: true,
    });
    const first = coordinator.execute(delivery.delivery_id, "feishu");
    assert.equal(first.feishu.status, "needs_action");
    assert.equal(first.feishu.reason_code, "PROVIDER_RECEIPT_MISSING");
    assert.equal(calls, 1);
    // The run itself is one ledger row. Its receipts are `delivery` rows too --
    // they carry `receipt:<kind>` in `action` and link back through
    // `parent_operation_id` -- so the run is the row whose action names the
    // pipeline.
    const parents = db.prepare(
      "SELECT status, effect_state FROM workspace_operations WHERE kind = 'delivery' AND action LIKE 'delivery:%'",
    ).all();
    assert.equal(parents.length, 1);
    // An unknown provider outcome is never recorded as delivered: settling the
    // run leaves the ledger `needs_action` with an `unknown` effect, which is
    // what stops a later run from calling the provider a second time.
    assert.equal(coordinator.complete(delivery.delivery_id).status, "needs_action");
    const settled = db.prepare(
      "SELECT status, effect_state FROM workspace_operations WHERE operation_id = ?",
    ).get(delivery.delivery_id);
    assert.equal(settled.status, "needs_action");
    assert.equal(settled.effect_state, "unknown");

    const second = coordinator.execute(delivery.delivery_id, "feishu");
    assert.equal(second.feishu.status, "needs_action");
    assert.equal(calls, 1);
  });
});

/**
 * Two consumers may mint the same request string. The ledger namespaces by
 * consumer family, so a draft key and a compose key never share a receipt --
 * and the same string under the same family with different input is still a
 * conflict.
 */
describe("T19 one request string in two families never shares a receipt", () => {
  it("files the same key under draft_write and compose_write independently", async (t) => {
    const { db } = sandbox();
    t.after(() => db.close());
    const first = createOperationIdempotencyAdapter({ db, clock: () => new Date(AT) });
    const second = createOperationIdempotencyAdapter({ db, clock: () => new Date(AT) });

    const key = "req_shared_001";
    const draft = first.begin({ operationId: `mail-draft:create:${key}`, operation: "mail_draft_create", request: { n: 1 } });
    assert.equal(draft.status, "new");
    const compose = second.begin({ operationId: `hcs:create:${key}`, operation: "human-compose.create", request: { n: 1 } });
    assert.equal(compose.status, "new");
    first.complete(`mail-draft:create:${key}`, { response: { draft_id: "dr_1" }, resultId: "dr_1", resultType: "mail_draft" });
    second.complete(`hcs:create:${key}`, { response: { session_id: "hc_1" }, resultId: "hc_1", resultType: "compose" });

    const replayDraft = first.begin({ operationId: `mail-draft:create:${key}`, operation: "mail_draft_create", request: { n: 1 } });
    assert.equal(replayDraft.status, "replay");
    assert.deepEqual(replayDraft.response, { draft_id: "dr_1" });
    const replayCompose = second.begin({ operationId: `hcs:create:${key}`, operation: "human-compose.create", request: { n: 1 } });
    assert.equal(replayCompose.status, "replay");
    assert.deepEqual(replayCompose.response, { session_id: "hc_1" });

    const kinds = db.prepare("SELECT DISTINCT kind FROM workspace_operations ORDER BY kind").all().map((row) => row.kind);
    assert.deepEqual(kinds, ["compose_write", "draft_write"]);
  });
});
