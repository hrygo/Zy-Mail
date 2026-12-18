/**
 * The six durable delivery stages, as the one place an agent-facing outcome is
 * decided.
 *
 * The table below is written out rather than read from the implementation. A
 * test that asserts the code agrees with itself proves nothing; the point is
 * that these six stages mean exactly these six things, on first return and on
 * replay, and that an unreadable one is never guessed at.
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  DELIVERY_STAGES,
  deliveryOutcomeMessage,
  deliveryResultForStage,
  deliveryStageOutcome,
  isDeliveryStage,
} from "../src/services/mail-delivery-result.js";
import { DELIVERY_STAGES as ATTEMPT_STAGES } from "../src/services/mail-delivery-attempts.js";

const TABLE = {
  prepared: { status: "blocked", code: "DELIVERY_PENDING", server_accepted: false, next_action: "READ_SAME_REQUEST" },
  remote_started: { status: "blocked", code: "DELIVERY_OUTCOME_UNKNOWN", server_accepted: null, next_action: "READ_SAME_REQUEST_AND_RECONCILE" },
  unknown: { status: "blocked", code: "DELIVERY_OUTCOME_UNKNOWN", server_accepted: null, next_action: "DO_NOT_RESEND" },
  not_sent: { status: "failed", code: "DELIVERY_NOT_SENT", server_accepted: false, next_action: "HUMAN_DECISION_REQUIRED" },
  accepted: { status: "sent_unverified", code: "SENT_UNVERIFIED", server_accepted: true, next_action: "BOUNDED_VERIFICATION" },
  verified: { status: "ready", code: "DRAFT_SENT_VERIFIED", server_accepted: true, next_action: null },
};

test("there is one stage vocabulary, and the persistence layer reuses it", () => {
  assert.deepEqual([...DELIVERY_STAGES].sort(), Object.keys(TABLE).sort());
  // Two lists that must agree are one list. A stage added to the vocabulary
  // and forgotten in the store would be writable in one layer and rejected by
  // the other.
  assert.deepEqual(ATTEMPT_STAGES, DELIVERY_STAGES);
  assert.ok(Object.isFrozen(DELIVERY_STAGES));
});

test("every stage reports the outcome the contract fixes for it", () => {
  for (const [stage, expected] of Object.entries(TABLE)) {
    const outcome = deliveryStageOutcome(stage);
    assert.equal(outcome.status, expected.status, stage);
    assert.equal(outcome.code, expected.code, stage);
    // The tri-state is the point. `null` must never collapse into a boolean:
    // that collapse is what turns a timeout into a duplicate send.
    assert.equal(outcome.server_accepted, expected.server_accepted, stage);
    assert.equal(outcome.next_action, expected.next_action, stage);
    assert.equal(isDeliveryStage(stage), true, stage);
  }
});

test("an unreadable stage reads as unknown and never as a send", () => {
  for (const bogus of [null, undefined, "", "SENT", "Verified", 42, {}]) {
    assert.equal(isDeliveryStage(bogus), false, JSON.stringify(bogus));
    const outcome = deliveryStageOutcome(bogus);
    assert.equal(outcome.server_accepted, null, JSON.stringify(bogus));
    assert.equal(outcome.next_action, "DO_NOT_RESEND", JSON.stringify(bogus));
  }
  const result = deliveryResultForStage("not-a-stage");
  assert.equal(result.stage, "unknown");
  assert.equal(result.status, "blocked");
  assert.equal(result.server_accepted, null);
});

test("a replay agrees with the first return and touched nothing remotely", () => {
  for (const stage of Object.keys(TABLE)) {
    const first = deliveryResultForStage(stage);
    const replay = deliveryResultForStage(stage, { replayed: true });
    assert.equal(replay.status, first.status, stage);
    assert.equal(replay.code, first.code, stage);
    assert.equal(replay.server_accepted, first.server_accepted, stage);
    assert.equal(replay.next_action, first.next_action, stage);
    assert.equal(first.replayed, false, stage);
    assert.equal(replay.replayed, true, stage);
    // A replay only reads the local record. Claiming a remote write would make
    // a correct recovery indistinguishable from a fresh send.
    assert.deepEqual(replay.side_effects, {
      local_read: true,
      local_write: false,
      remote_read: false,
      remote_write: false,
    }, stage);
  }
  assert.equal(deliveryResultForStage("accepted").side_effects.remote_write, true);
  assert.equal(deliveryStageOutcome("prepared").side_effects.remote_write, false);
  assert.equal(deliveryStageOutcome("not_sent").side_effects.local_write, true);
});

test("no stage is described in words its own code contradicts", () => {
  for (const stage of Object.keys(TABLE)) {
    assert.ok(deliveryOutcomeMessage(stage).length > 0, stage);
  }
  // Two stages, one code, one sentence — otherwise a reader gets two different
  // accounts of the same unknown outcome.
  assert.equal(deliveryOutcomeMessage("remote_started"), deliveryOutcomeMessage("unknown"));
  for (const stage of ["prepared", "not_sent", "remote_started", "unknown"]) {
    assert.doesNotMatch(deliveryOutcomeMessage(stage), /sent and verified/iu, stage);
  }
  assert.equal(deliveryOutcomeMessage("verified"), "Draft sent and verified");
});
