import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sandbox = mkdtempSync(join(tmpdir(), "coremail-lease-test-"));
process.env.HOME = sandbox;
process.env.ZYMAIL_HOME = join(sandbox, "product");
process.on("exit", () => rmSync(sandbox, { recursive: true, force: true }));

const {
  createLeaseState, recordProof, activate, deactivate, observe, authorize, serviceReady, serviceExited, hash,
} = await import("../src/managed/lease.js");

const first = "a".repeat(64);
const second = "b".repeat(64);
const web = { profile_id: "web", session_id: "first-session", generation: 1 };
const desktop = { profile_id: "desktop", session_id: "other-session", generation: 1 };

function request(state, request_id, owner = web, install_id = first, now = 100) {
  return { owner, install_id, request_id, lease_ms: 2000, proof: recordProof(state, { owner, install_id }, now).proof };
}

test("shares one instance and withdraws the exact grant, including after reacquisition", () => {
  const state = createLeaseState();
  const left = request(state, "activate-web");
  const one = activate(state, left, 110);
  serviceReady(state, one.instance.id, { pid: 101, port: 53001 }, 112);
  const right = request(state, "activate-desktop", desktop);
  const two = activate(state, right, 120);
  assert.equal(two.instance.id, one.instance.id);
  assert.equal(two.start, false);
  assert.deepEqual(activate(state, left, 121).holder, one.holder);
  assert.equal(authorize(state, one.instance.id, one.holder.grant, 122), true);
  assert.equal(authorize(state, one.instance.id, one.holder.grant, 122, web), true);
  assert.equal(authorize(state, one.instance.id, one.holder.grant, 122, desktop), false);
  assert.equal(authorize(state, one.instance.id, one.holder.grant, 122, { ...web, generation: 2 }), false);

  assert.equal(deactivate(state, { ...left, activation_request_id: left.request_id }, 130).stopping, false);
  assert.equal(authorize(state, one.instance.id, one.holder.grant, 131), false);
  assert.equal(authorize(state, one.instance.id, two.holder.grant, 131), true);
  assert.throws(() => activate(state, left, 140), { code: "MANAGED_REQUEST_REVOKED" });

  const replacement = request(state, "new-web-grant");
  const three = activate(state, replacement, 150);
  assert.notEqual(three.holder.grant, one.holder.grant);
  deactivate(state, { ...left, activation_request_id: left.request_id }, 151);
  assert.equal(authorize(state, one.instance.id, three.holder.grant, 152), true);
  assert.equal(authorize(state, one.instance.id, one.holder.grant, 152), false);
  deactivate(state, { ...right, activation_request_id: right.request_id }, 153);
  assert.equal(deactivate(state, { ...replacement, activation_request_id: replacement.request_id }, 154).stopping, true);
  assert.equal(authorize(state, one.instance.id, three.holder.grant, 155), false);
  assert.equal(serviceExited(state, one.instance.id, 156), true);
  assert.deepEqual(observe(state, first, 157).last_exit, { instance_id: one.instance.id, stopped_at: 156 });
});

test("records a cancellation before activation and isolates owners and installation identities", () => {
  const state = createLeaseState();
  const canceled = request(state, "canceled-before-start");
  deactivate(state, { ...canceled, activation_request_id: canceled.request_id }, 110);
  assert.throws(() => activate(state, canceled, 120), { code: "MANAGED_REQUEST_REVOKED" });
  assert.equal(observe(state, first, 121).instance, null);

  const left = request(state, "activate-web");
  const one = activate(state, left, 130);
  assert.throws(() => activate(state, request(state, "other-version", desktop, second), 131), { code: "MANAGED_INSTANCE_CONFLICT" });
  assert.throws(() => activate(state, { ...left, lease_ms: 2500 }, 132), { code: "MANAGED_REQUEST_CONFLICT" });
  assert.throws(() => activate(state, { ...left, request_id: "wrong-owner", owner: desktop }, 133), { code: "MANAGED_PROOF_INVALID" });
  assert.throws(() => deactivate(state, { owner: desktop, install_id: first, activation_request_id: left.request_id }, 134), { code: "MANAGED_REQUEST_CONFLICT" });
  assert.equal(observe(state, first, 135).instance.id, one.instance.id);
});

test("proof expiry, renewal and lease cutoff use explicit deadlines", () => {
  const state = createLeaseState();
  const stale = request(state, "expired-proof");
  assert.throws(() => activate(state, stale, 100_000), { code: "MANAGED_PROOF_INVALID" });
  const left = request(state, "original", web, first, 200_000);
  const one = activate(state, left, 200_010);
  serviceReady(state, one.instance.id, { pid: 101, port: 53001 }, 200_012);
  const renewal = request(state, "renewal", web, first, 200_500);
  assert.throws(() => activate(state, renewal, 200_510), { code: "MANAGED_RENEWAL_REQUIRED" });
  const renewed = activate(state, { ...renewal, renew_grant: one.holder.grant }, 200_510);
  assert.equal(renewed.holder.grant, one.holder.grant);
  assert.equal(renewed.holder.expires_at, 202_510);
  assert.equal(deactivate(state, { ...left, activation_request_id: left.request_id }, 200_520).revoked, false);
  assert.equal(authorize(state, one.instance.id, renewed.holder.grant, 200_521), true);
  assert.throws(() => activate(state, { ...renewal, request_id: "reused-proof" }, 200_522), { code: "MANAGED_PROOF_INVALID" });
  assert.equal(observe(state, first, 202_509).holders, 1);
  assert.equal(authorize(state, one.instance.id, one.holder.grant, 202_510), false);
  assert.equal(observe(state, first, 202_510).holders, 0);
});

test("a persisted lease holds a verifier and the original activation can still be replayed", () => {
  const state = createLeaseState();
  const input = request(state, "replay-after-save");
  const active = activate(state, input, 110);
  serviceReady(state, active.instance.id, { pid: 101, port: 53001 }, 112);
  const { grant } = active.holder;
  const persisted = JSON.stringify(state);
  assert.equal(persisted.includes(input.proof), false, "proof must stay out of the lease store");
  assert.equal(persisted.includes(grant), false, "grant must stay out of the lease store");
  const restored = JSON.parse(persisted);
  assert.equal(authorize(restored, active.instance.id, hash(grant), 113, web), false);
  assert.equal(authorize(restored, active.instance.id, grant, 113, web), true);
  assert.deepEqual(activate(restored, input, 114).holder, active.holder);

  const renewal = { ...request(restored, "verification-only-renewal", web, first, 120), renew_grant: grant };
  const renewed = activate(restored, renewal, 121);
  assert.equal(renewed.holder.grant, grant);
  assert.equal(JSON.stringify(restored).includes(grant), false);
  assert.deepEqual(activate(JSON.parse(JSON.stringify(restored)), renewal, 122).holder, renewed.holder);
  assert.equal(observe(restored, first, 123, { owner: web, activation_request_id: input.request_id }).request, "revoked");
  assert.equal(deactivate(restored, { ...input, activation_request_id: input.request_id }, 124).revoked, false);
  assert.equal(authorize(restored, active.instance.id, grant, 125, web), true);
});

test("a preexisting worker uses its lease format until it exits", () => {
  const state = createLeaseState();
  const original = request(state, "legacy-web");
  const active = activate(state, original, 110);
  serviceReady(state, active.instance.id, { pid: 101, port: 53001 }, 112);
  delete state.instance.grant_storage;
  const [ownerKey] = Object.keys(state.holders);
  const { grant, expires_at, request_key } = active.holder;
  state.holders[ownerKey] = { grant, expires_at, request_key };

  const restored = JSON.parse(JSON.stringify(state));
  assert.equal(activate(restored, original, 113).holder.grant, grant);
  const renewal = { ...request(restored, "legacy-web-renewed"), renew_grant: grant };
  assert.equal(activate(restored, renewal, 120).holder.grant, grant);
  const other = activate(restored, request(restored, "legacy-desktop", desktop), 130);
  assert.equal(other.instance.id, active.instance.id);
  assert.equal(Object.values(restored.holders).every(holder => typeof holder.grant === "string"), true);

  serviceExited(restored, active.instance.id, 140);
  const replacement = activate(restored, request(restored, "clean-start"), 150);
  assert.notEqual(replacement.instance.id, active.instance.id);
  assert.equal(JSON.stringify(restored).includes(replacement.holder.grant), false);
});
