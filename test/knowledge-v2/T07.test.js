/**
 * T07 - one key, one request, one honest answer about what happened.
 *
 * The operation ledger is what an agent leans on when a request times out. Three
 * ways it can betray that trust, and each has a test here.
 *
 * Replay is the first. A key that is handed a different request must report a
 * conflict rather than quietly run the new one -- that was R01, and the fix is
 * only real if the fingerprint covers the whole request.
 *
 * Expiry is the second. An operation whose payload ages out is still the same
 * request key, and deleting the row with the payload would let the same key
 * run a second time. The payload goes; the identity stays.
 *
 * Unknown external effect is the third, and it is the one that costs real mail.
 * A delivery whose outcome nobody knows must stop and ask, never re-send.
 *
 * The events table earns its place by not being a second source of truth: it
 * records what happened, and there is deliberately no way to rebuild current
 * state from it.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";

import { createDatabase } from "../../src/db/driver.js";
import { createSchemaV2 } from "../../src/db/schema-v2.js";
import { createEventService } from "../../src/knowledge/events.js";
import { createOperationService } from "../../src/knowledge/operations.js";

const SCOPE = "scope-primary";
const PRINCIPAL = "principal-local";
const REQUEST_KEY = "req_fixture_001";
const KIND = "knowledge_write";
const ACTION = "write";

function freshDb() {
  const db = createDatabase(":memory:");
  createSchemaV2(db, { appVersion: "test" });
  return db;
}

/** A clock the test moves by hand, so lease expiry is a fact rather than a wait. */
function testClock(start = "2026-10-04T00:00:00.000Z") {
  let moment = new Date(start);
  return {
    now: () => moment,
    advance(ms) {
      moment = new Date(moment.getTime() + ms);
      return moment;
    },
    set(value) {
      moment = new Date(value);
      return moment;
    },
  };
}

function operations(db, clock, options = {}) {
  return createOperationService({ db, clock: clock.now, randomBytes, ...options });
}

const writeRequest = (claim = "原始结论") => ({
  command: "write",
  entry: { title: "标题", claim, document: [{ type: "paragraph", text: "正文" }] },
});

function beginWrite(ops, request = writeRequest(), overrides = {}) {
  return ops.begin({
    scope_id: SCOPE,
    principal_id: PRINCIPAL,
    kind: KIND,
    action: ACTION,
    request_key: REQUEST_KEY,
    request,
    ...overrides,
  });
}

describe("T07 one key carries exactly one request", () => {
  it("replays the recorded result when the same request arrives again", () => {
    const db = freshDb();
    const clock = testClock();
    const ops = operations(db, clock);
    const first = beginWrite(ops);
    const lease = ops.claimLease(first.operation.operation_id);
    ops.succeed(lease.operation_id, lease.lease_token, { result: { revision_id: "rev_fixture_001" } });

    const replay = beginWrite(ops);
    assert.equal(replay.status, "replay");
    assert.equal(replay.operation.operation_id, first.operation.operation_id);
    assert.deepEqual(replay.response, { revision_id: "rev_fixture_001" });
    db.close();
  });

  it("reports a conflict when the same key arrives with a different claim", () => {
    const db = freshDb();
    const clock = testClock();
    const ops = operations(db, clock);
    beginWrite(ops, writeRequest("原始结论"));
    assert.throws(
      () => beginWrite(ops, writeRequest("被改过的结论")),
      (error) => error.code === "IDEMPOTENCY_CONFLICT",
      "a key that was used for different input must not quietly run the new input",
    );
    db.close();
  });

  it("treats an added field as a different request", () => {
    const db = freshDb();
    const clock = testClock();
    const ops = operations(db, clock);
    const request = writeRequest();
    beginWrite(ops, request);
    assert.throws(
      () => beginWrite(ops, { ...request, sensitivity: "restricted" }),
      (error) => error.code === "IDEMPOTENCY_CONFLICT",
      "a field nobody planned for is a semantic change until proven otherwise",
    );
    db.close();
  });

  it("keeps the same request key apart in different scopes and principals", () => {
    const db = freshDb();
    const clock = testClock();
    const ops = operations(db, clock);
    const first = beginWrite(ops);
    const otherScope = beginWrite(ops, writeRequest(), { scope_id: "scope-other" });
    const otherPrincipal = beginWrite(ops, writeRequest(), { principal_id: "principal-other" });
    assert.notEqual(otherScope.operation.operation_id, first.operation.operation_id);
    assert.notEqual(otherPrincipal.operation.operation_id, first.operation.operation_id);
    assert.equal(otherScope.status, "new");
    db.close();
  });

  it("keeps a key that is still running apart from a finished one", () => {
    const db = freshDb();
    const clock = testClock();
    const ops = operations(db, clock);
    const first = beginWrite(ops);
    ops.claimLease(first.operation.operation_id);
    const again = beginWrite(ops);
    assert.equal(again.status, "in_progress");
    assert.equal(again.operation.lease_token !== null, true);
    db.close();
  });

  it("names the operation in the conflict so a caller can look it up", () => {
    const db = freshDb();
    const clock = testClock();
    const ops = operations(db, clock);
    const first = beginWrite(ops);
    try {
      beginWrite(ops, writeRequest("别的结论"));
      assert.fail("expected a conflict");
    } catch (error) {
      assert.equal(error.code, "IDEMPOTENCY_CONFLICT");
      assert.equal(error.details.operation_id, first.operation.operation_id);
    }
    db.close();
  });
});

describe("T07 a payload expires, the identity does not", () => {
  it("releases the response payload but keeps the operation replayable against conflict", () => {
    const db = freshDb();
    const clock = testClock();
    const ops = operations(db, clock);
    const first = beginWrite(ops, writeRequest(), { retain_ms: 1000 });
    const lease = ops.claimLease(first.operation.operation_id);
    ops.succeed(lease.operation_id, lease.lease_token, { result: { revision_id: "rev_fixture_001" } });

    clock.advance(5000);
    assert.equal(ops.releasePayloads(), 1);

    const row = ops.get(first.operation.operation_id);
    assert.equal(row.response_json, null, "the payload is gone");
    assert.ok(row.request_hash, "the fingerprint that detects a different request stays");
    assert.equal(row.request_key, REQUEST_KEY);
    assert.equal(row.status, "succeeded");

    assert.throws(
      () => beginWrite(ops, writeRequest("别的结论")),
      (error) => error.code === "IDEMPOTENCY_CONFLICT",
      "releasing a payload must not let the key be reused for different input",
    );
    db.close();
  });

  it("replays a result that is still inside the retain window", () => {
    const db = freshDb();
    const clock = testClock();
    const ops = operations(db, clock);
    const first = beginWrite(ops, writeRequest(), { retain_ms: 3_600_000 });
    const lease = ops.claimLease(first.operation.operation_id);
    ops.succeed(lease.operation_id, lease.lease_token, { result: { revision_id: "rev_fixture_001" } });
    clock.advance(60_000);
    assert.equal(ops.releasePayloads(), 0);
    assert.deepEqual(beginWrite(ops).response, { revision_id: "rev_fixture_001" });
    db.close();
  });

  it("keeps the request itself even after the payload is released", () => {
    const db = freshDb();
    const clock = testClock();
    const ops = operations(db, clock);
    const first = beginWrite(ops, writeRequest(), { retain_ms: 1000 });
    const lease = ops.claimLease(first.operation.operation_id);
    ops.succeed(lease.operation_id, lease.lease_token, { result: { revision_id: "rev_fixture_001" } });
    clock.advance(5000);
    ops.releasePayloads();
    const row = ops.get(first.operation.operation_id);
    assert.ok(JSON.parse(row.request_json).entry, "the audit record of what was asked stays");
    db.close();
  });

  it("never deletes the row, whatever the age", () => {
    const db = freshDb();
    const clock = testClock();
    const ops = operations(db, clock);
    const first = beginWrite(ops, writeRequest(), { retain_ms: 1000 });
    clock.advance(10 * 24 * 60 * 60 * 1000);
    ops.releasePayloads();
    assert.ok(ops.get(first.operation.operation_id), "an operation is a record, not a cache entry");
    db.close();
  });
});

describe("T07 a lease that expired cannot finish the work", () => {
  it("hands a new lease to the next worker", () => {
    const db = freshDb();
    const clock = testClock();
    const ops = operations(db, clock, { leaseTtlMs: 30_000 });
    const first = beginWrite(ops);
    const held = ops.claimLease(first.operation.operation_id);
    assert.throws(
      () => ops.claimLease(first.operation.operation_id),
      (error) => error.code === "IDEMPOTENCY_IN_PROGRESS",
    );
    clock.advance(31_000);
    const taken = ops.claimLease(first.operation.operation_id);
    assert.notEqual(taken.lease_token, held.lease_token);
    assert.equal(taken.attempt, 2, "the retry is counted");
    db.close();
  });

  it("refuses a completion written with an expired lease", () => {
    const db = freshDb();
    const clock = testClock();
    const ops = operations(db, clock, { leaseTtlMs: 30_000 });
    const first = beginWrite(ops);
    const stale = ops.claimLease(first.operation.operation_id);
    clock.advance(31_000);
    const current = ops.claimLease(first.operation.operation_id);

    assert.throws(
      () => ops.succeed(stale.operation_id, stale.lease_token, { result: { revision_id: "rev_stale" } }),
      (error) => error.code === "OPERATION_FENCED",
      "the worker that lost its lease must not be able to report success",
    );
    const row = ops.get(first.operation.operation_id);
    assert.equal(row.status, "running", "the operation is still the current lease holder's");
    assert.equal(row.response_json, null);

    ops.succeed(current.operation_id, current.lease_token, { result: { revision_id: "rev_current" } });
    assert.equal(ops.get(first.operation.operation_id).status, "succeeded");
    db.close();
  });

  it("refuses a failure report written with an expired lease", () => {
    const db = freshDb();
    const clock = testClock();
    const ops = operations(db, clock, { leaseTtlMs: 30_000 });
    const first = beginWrite(ops);
    const stale = ops.claimLease(first.operation.operation_id);
    clock.advance(31_000);
    ops.claimLease(first.operation.operation_id);
    assert.throws(
      () => ops.fail(stale.operation_id, stale.lease_token, { code: "COMMAND_FAILED", message: "x" }),
      (error) => error.code === "OPERATION_FENCED",
    );
    assert.equal(ops.get(first.operation.operation_id).error_code, null);
    db.close();
  });

  it("stops offering work once every attempt is used", () => {
    const db = freshDb();
    const clock = testClock();
    const ops = operations(db, clock, { leaseTtlMs: 1000, maxAttempts: 2 });
    const first = beginWrite(ops);
    const one = ops.claimLease(first.operation.operation_id);
    ops.fail(one.operation_id, one.lease_token, {
      code: "INDEX_UNAVAILABLE", message: "x", retryable: true, next_action: "repair_index", retry_after_ms: 1000,
    });
    clock.advance(2000);
    const two = ops.claimLease(first.operation.operation_id);
    ops.fail(two.operation_id, two.lease_token, {
      code: "INDEX_UNAVAILABLE", message: "x", retryable: true, next_action: "repair_index", retry_after_ms: 1000,
    });
    clock.advance(2000);
    assert.deepEqual(ops.listDue(), [], "a bounded retry stops being offered");
    assert.equal(ops.get(first.operation.operation_id).status, "failed");
    assert.throws(
      () => ops.claimLease(first.operation.operation_id),
      (error) => error.code === "IDEMPOTENCY_IN_PROGRESS",
    );
    db.close();
  });
});

describe("T07 an unknown external effect stops and asks", () => {
  function startDelivery(ops) {
    return ops.begin({
      scope_id: SCOPE,
      principal_id: PRINCIPAL,
      kind: "delivery",
      action: "send",
      request_key: "req_delivery_001",
      request: { command: "send", draft_id: "dr_fixture_001", to: ["someone@example.com"] },
    });
  }

  it("forces needs_action and offers reconciliation, not another attempt", () => {
    const db = freshDb();
    const clock = testClock();
    const ops = operations(db, clock);
    const started = startDelivery(ops);
    const lease = ops.claimLease(started.operation.operation_id);
    ops.fail(lease.operation_id, lease.lease_token, {
      code: "UNKNOWN_EXTERNAL_EFFECT",
      message: "投递超时，结果未知",
      retryable: false,
      next_action: "reconcile_effect",
      effect_state: "unknown",
    });

    const row = ops.get(started.operation.operation_id);
    assert.equal(row.status, "needs_action");
    assert.equal(row.effect_state, "unknown");
    assert.equal(row.next_run_at, null, "an unknown effect is never scheduled for a retry");
    assert.deepEqual(ops.listDue(), [], "and it is never handed to a worker again");

    const result = ops.operationResult(started.operation.operation_id);
    assert.equal(result.status, "needs_action");
    assert.equal(result.error.next_action, "reconcile_effect");
    assert.equal(result.error.retryable, false);
    db.close();
  });

  it("refuses to start the work again while the effect is unknown", () => {
    const db = freshDb();
    const clock = testClock();
    const ops = operations(db, clock);
    const started = startDelivery(ops);
    const lease = ops.claimLease(started.operation.operation_id);
    ops.fail(lease.operation_id, lease.lease_token, {
      code: "UNKNOWN_EXTERNAL_EFFECT", message: "x", retryable: false, next_action: "reconcile_effect", effect_state: "unknown",
    });
    assert.throws(
      () => ops.claimLease(started.operation.operation_id),
      (error) => error.code === "UNKNOWN_EXTERNAL_EFFECT",
      "re-sending is exactly what an unknown outcome must not cause",
    );
    db.close();
  });

  it("reports the same unknown outcome to a replaying caller", () => {
    const db = freshDb();
    const clock = testClock();
    const ops = operations(db, clock);
    const started = startDelivery(ops);
    const lease = ops.claimLease(started.operation.operation_id);
    ops.fail(lease.operation_id, lease.lease_token, {
      code: "UNKNOWN_EXTERNAL_EFFECT", message: "x", retryable: false, next_action: "reconcile_effect", effect_state: "unknown",
    });
    const replay = startDelivery(ops);
    assert.equal(replay.status, "existing");
    assert.equal(replay.operation.status, "needs_action");
    assert.equal(replay.operation.effect_state, "unknown");
    db.close();
  });

  it("still schedules a retry for an ordinary failure", () => {
    const db = freshDb();
    const clock = testClock();
    const ops = operations(db, clock, { leaseTtlMs: 1000 });
    const started = startDelivery(ops);
    const lease = ops.claimLease(started.operation.operation_id);
    ops.fail(lease.operation_id, lease.lease_token, {
      code: "OBJECT_NOT_AVAILABLE", message: "x", retryable: true, next_action: "retry_same_request", retry_after_ms: 5000,
    });
    assert.deepEqual(ops.listDue(), [], "not yet due");
    clock.advance(5000);
    assert.equal(ops.listDue().length, 1, "and due once the wait has passed");
    db.close();
  });

  it("refuses an effect_state the schema does not allow", () => {
    const db = freshDb();
    const clock = testClock();
    const ops = operations(db, clock);
    const started = startDelivery(ops);
    const lease = ops.claimLease(started.operation.operation_id);
    assert.throws(
      () => ops.fail(lease.operation_id, lease.lease_token, {
        code: "COMMAND_FAILED", message: "x", retryable: false, next_action: "none", effect_state: "probably",
      }),
      (error) => error.code === "INVALID_ARGUMENT",
    );
    db.close();
  });
});

describe("T07 events are a record of what happened, not a second source of truth", () => {
  function events(db, clock) {
    return createEventService({ db, clock: clock.now, randomBytes });
  }

  it("appends in order and hands back a monotonic sequence", () => {
    const db = freshDb();
    const clock = testClock();
    const log = events(db, clock);
    const first = log.append({
      aggregate_type: "entry", aggregate_id: "kn_fixture_001", event_type: "revision_written", actor: "tester", payload: { revision_id: "rev_1" },
    });
    const second = log.append({
      aggregate_type: "entry", aggregate_id: "kn_fixture_001", event_type: "revision_written", actor: "tester", payload: { revision_id: "rev_2" },
    });
    assert.ok(second.seq > first.seq);
    assert.equal(log.latestSeq({ aggregate_type: "entry", aggregate_id: "kn_fixture_001" }), second.seq);
    db.close();
  });

  it("hashes the payload so a reader can tell one record from another", () => {
    const db = freshDb();
    const clock = testClock();
    const log = events(db, clock);
    const base = { aggregate_type: "entry", aggregate_id: "kn_fixture_001", event_type: "revision_written", actor: "tester" };
    const first = log.append({ ...base, payload: { revision_id: "rev_1" } });
    const same = log.append({ ...base, payload: { revision_id: "rev_1" } });
    const other = log.append({ ...base, payload: { revision_id: "rev_2" } });
    assert.equal(first.payload_hash, same.payload_hash, "the same facts hash the same");
    assert.notEqual(first.payload_hash, other.payload_hash);
    db.close();
  });

  it("reads one aggregate's history after a sequence", () => {
    const db = freshDb();
    const clock = testClock();
    const log = events(db, clock);
    for (const revision of ["rev_1", "rev_2", "rev_3"]) {
      log.append({
        aggregate_type: "entry", aggregate_id: "kn_fixture_001", event_type: "revision_written", actor: "tester", payload: { revision_id: revision },
      });
    }
    log.append({
      aggregate_type: "entry", aggregate_id: "kn_other_001", event_type: "revision_written", actor: "tester", payload: { revision_id: "rev_9" },
    });
    const all = log.list({ aggregate_type: "entry", aggregate_id: "kn_fixture_001" });
    assert.equal(all.length, 3);
    assert.equal(all[0].payload_json.revision_id, "rev_1");
    const after = log.list({ aggregate_type: "entry", aggregate_id: "kn_fixture_001", after_seq: all[0].seq });
    assert.deepEqual(after.map((row) => row.payload_json.revision_id), ["rev_2", "rev_3"]);
    db.close();
  });

  it("ties an event to the operation that caused it", () => {
    const db = freshDb();
    const clock = testClock();
    const ops = operations(db, clock);
    const started = beginWrite(ops);
    const lease = ops.claimLease(started.operation.operation_id);
    ops.succeed(lease.operation_id, lease.lease_token, { result: { revision_id: "rev_fixture_001" } });
    const log = events(db, clock);
    const recorded = log.append({
      aggregate_type: "entry",
      aggregate_id: "kn_fixture_001",
      event_type: "revision_written",
      operation_id: lease.operation_id,
      actor: "tester",
      payload: { revision_id: "rev_fixture_001" },
    });
    const listed = log.list({ aggregate_type: "entry", aggregate_id: "kn_fixture_001" });
    assert.equal(listed[0].operation_id, lease.operation_id);
    assert.equal(recorded.operation_id, lease.operation_id);
    db.close();
  });

  it("refuses to let a caller choose where the event sits in history", () => {
    const db = freshDb();
    const clock = testClock();
    const log = events(db, clock);
    assert.throws(
      () => log.append({
        aggregate_type: "entry", aggregate_id: "kn_fixture_001", event_type: "revision_written", actor: "tester", payload: {}, seq: 1,
      }),
      (error) => error.code === "INVALID_ARGUMENT",
      "an event that can be filed anywhere is an event that can be forged",
    );
    db.close();
  });

  it("offers no way to rebuild current state from the log", () => {
    const db = freshDb();
    const clock = testClock();
    const log = events(db, clock);
    assert.deepEqual(
      Object.keys(log).sort(),
      ["append", "latestSeq", "list", "projectionChanges"],
      "projection notifications do not add a way to replay events into current state",
    );
    db.close();
  });
});
