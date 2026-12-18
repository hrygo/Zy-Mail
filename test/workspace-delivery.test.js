import assert from "node:assert/strict";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { assertContract } from "../src/contracts/index.js";
import { createDeliveryCoordinator } from "../src/services/delivery-coordinator.js";
import { createLegacyMarkdownAdapter } from "../src/services/legacy-markdown-adapter.js";

// The delivery coordinator survives epoch 2 but its bookkeeping does not: the
// per-channel `workspace_jobs` rows became receipt operations in the single
// `workspace_operations` ledger, one parent operation per run with one child
// per channel that was actually attempted. The behavioural promises the old
// suite made still hold, so they are asserted against the ledger that now
// carries them.

const HASH_A = `sha256:${"a".repeat(64)}`;
const HASH_B = `sha256:${"b".repeat(64)}`;

function createFixture(overrides = {}) {
  const db = createDatabase(":memory:");
  initSchema(db);
  const coordinator = createDeliveryCoordinator({
    db,
    clock: () => "2026-08-31T00:00:00.000Z",
    ...overrides,
  });
  return { db, coordinator };
}

function validDelivery(overrides = {}) {
  return {
    run_id: "daily-run-1",
    pipeline: "daily",
    snapshot_hash: HASH_A,
    analysis_hash: HASH_B,
    staged_markdown: false,
    has_action_items: true,
    feishu_enabled: true,
    ...overrides,
  };
}

function receipts(db, deliveryId) {
  return db.prepare(`
    SELECT action, status, effect_state, error_code
    FROM workspace_operations
    WHERE parent_operation_id = ?
    ORDER BY action
  `).all(deliveryId);
}

test("registers one parent operation plus a receipt per attempted channel", (t) => {
  const { db, coordinator } = createFixture();
  t.after(() => db.close());

  const delivery = coordinator.registerAnalysis(validDelivery());

  assert.equal(delivery.markdown.status, "skipped");
  assert.equal(delivery.action_items.status, "pending");
  assert.equal(delivery.feishu.status, "pending");
  assert.equal(delivery.pipeline_status, "registered");
  assert.doesNotThrow(() => assertContract("workspace-delivery-v1", delivery));
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM workspace_operations WHERE kind = 'delivery'").get().count, 4);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM workspace_operations WHERE operation_id = ? AND kind = 'delivery'").get(delivery.delivery_id).count, 1);
  assert.deepEqual(
    receipts(db, delivery.delivery_id).map((row) => row.action),
    ["receipt:action_items", "receipt:direct_report", "receipt:feishu"],
  );
});

test("does not report Feishu success without an external receipt", (t) => {
  const { db, coordinator } = createFixture();
  t.after(() => db.close());

  const delivery = coordinator.registerAnalysis(validDelivery());
  coordinator.confirmReceipt(delivery.delivery_id, "action_items", { status: "confirmed" });
  const result = coordinator.complete(delivery.delivery_id);

  assert.equal(result.action_items.status, "confirmed");
  assert.equal(result.feishu.status, "pending");
  assert.equal(result.pipeline_status, "registered");
});

test("operational execution settles its receipt ledger row and is idempotent after confirmation", (t) => {
  let calls = 0;
  const { db, coordinator } = createFixture({
    runActionItems: () => {
      calls += 1;
      return { status: "confirmed", receipt_id: "local-action-items" };
    },
  });
  t.after(() => db.close());

  const delivery = coordinator.registerAnalysis(validDelivery({ feishu_enabled: false }));
  const first = coordinator.execute(delivery.delivery_id, "action_items");
  assert.equal(first.action_items.status, "confirmed");
  assert.equal(calls, 1);
  const settled = db.prepare(`
    SELECT status, effect_state FROM workspace_operations
    WHERE parent_operation_id = ? AND action = 'receipt:action_items'
  `).get(delivery.delivery_id);
  assert.equal(settled.status, "succeeded");
  assert.equal(settled.effect_state, "applied");

  const replay = coordinator.execute(delivery.delivery_id, "action_items");
  assert.deepEqual(replay, first);
  assert.equal(calls, 1);
});

test("a Feishu handler failure records an unknown result without retrying automatically", (t) => {
  let calls = 0;
  const { db, coordinator } = createFixture({
    runFeishu: () => {
      calls += 1;
      throw new Error("provider connection ended after send");
    },
  });
  t.after(() => db.close());

  const delivery = coordinator.registerAnalysis(validDelivery({ has_action_items: false }));
  const first = coordinator.execute(delivery.delivery_id, "feishu");
  assert.equal(first.feishu.status, "needs_action");
  assert.equal(calls, 1);
  const settled = db.prepare(`
    SELECT status, effect_state, error_code FROM workspace_operations
    WHERE parent_operation_id = ? AND action = 'receipt:feishu'
  `).get(delivery.delivery_id);
  assert.equal(settled.status, "needs_action");
  assert.equal(settled.effect_state, "unknown");
  assert.equal(settled.error_code, "UNKNOWN_EXTERNAL_EFFECT");

  const replay = coordinator.execute(delivery.delivery_id, "feishu");
  assert.deepEqual(replay, first);
  assert.equal(calls, 1);
});

test("re-registering the same analysis is idempotent and does not duplicate ledger rows", (t) => {
  const { db, coordinator } = createFixture();
  t.after(() => db.close());

  const first = coordinator.registerAnalysis(validDelivery());
  const replay = coordinator.registerAnalysis(validDelivery());

  assert.deepEqual(replay, first);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM workspace_operations WHERE kind = 'delivery'").get().count, 4);
  assert.deepEqual(
    receipts(db, first.delivery_id).map((row) => row.action),
    ["receipt:action_items", "receipt:direct_report", "receipt:feishu"],
  );
});

test("invalid analysis hashes fail before a delivery transaction is written", (t) => {
  const { db, coordinator } = createFixture();
  t.after(() => db.close());

  assert.throws(
    () => coordinator.registerAnalysis(validDelivery({ analysis_hash: "not-a-hash" })),
    (error) => error.code === "DELIVERY_INPUT_INVALID",
  );
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM workspace_operations").get().count, 0);
});

test("legacy Markdown adapter reports an empty directory without reading file bodies", (t) => {
  const calls = [];
  const adapter = createLegacyMarkdownAdapter({
    outputDir: "/tmp/zymail-delivery-fixture",
    fsImpl: {
      existsSync: () => true,
      readdirSync: () => [{ name: "README.txt", isFile: () => true }],
    },
  });
  const result = adapter.inspect();
  calls.push(result);
  assert.deepEqual(calls[0], {
    available: false,
    files: [],
    reason_code: "NO_STAGED_MARKDOWN",
    snapshot_available: null,
  });
});
