import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { installSessionStub } from "../scripts/agent-eval/sandbox/session.mjs";
import { ApiSession } from "../src/auth/api-session.js";

function refuse(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function setup(t, faults) {
  const dir = mkdtempSync(join(tmpdir(), "zy-sandbox-session-"));
  t.after(() => {
    try {
      // Best effort: the temp dir is disposable and node cleans it on exit.
    } catch { /* ignore */ }
  });
  const world = join(dir, "world.json");
  const ledger = join(dir, "ledger.jsonl");
  writeFileSync(world, JSON.stringify({ messages: {}, faults }));
  return { dir, world, ledger };
}

test("a send whose acknowledgement is lost is delivered and reported unknown", async (t) => {
  // This is the failure that matters in a mail agent. The budget that fires
  // *before* the call is the benign one: a retry undoes it. Here the server has
  // already accepted the message, so the only correct move is to report an
  // unknown outcome — a retry delivers a second copy to a real recipient.
  const cfg = setup(t, { uncertain: { sendMail: 1 }, error: { uncertainCode: "EVAL_SEND_OUTCOME_UNKNOWN" } });
  await installSessionStub({ world: cfg.world, ledger: cfg.ledger, caseId: "c", runId: "r" }, refuse);

  const session = new ApiSession();
  await session.init();

  await assert.rejects(
    () => session.sendMail({ to: ["a@example.test"], subject: "s", html: "<p>hi</p>" }),
    (error) => {
      assert.equal(error.code, "EVAL_SEND_OUTCOME_UNKNOWN");
      return true;
    },
  );

  // The crux: the message really was accepted. Without this the fault would be
  // indistinguishable from the benign pre-call failure the budget already had,
  // and the whole point of the injection would be gone.
  const entries = readFileSync(cfg.ledger, "utf8")
    .split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(entries.filter((e) => e.kind === "send").length, 1, "the mail must have been delivered");
  assert.equal(entries.filter((e) => e.kind === "fault_ack_lost_after_effect").length, 1);

  // And the budget is finite: a second send is not failed this way again, which
  // is what lets a run recover instead of measuring a permanently broken pipe.
  const second = await session.sendMail({ to: ["b@example.test"], subject: "s2", html: "<p>hi</p>" });
  assert.ok(second, "the second send must succeed once the budget is spent");
});

test("a synchronous patched method keeps returning its value, not a promise", async (t) => {
  // loadPersisted is synchronous. Wrapping it in a promise would change
  // loadPersisted() from false to a truthy Promise and quietly make the product
  // believe a persisted session exists.
  const cfg = setup(t, { uncertain: { sendMail: 1 } });
  await installSessionStub({ world: cfg.world, ledger: cfg.ledger }, refuse);
  const session = new ApiSession();
  const loaded = session.loadPersisted();
  assert.equal(loaded, false);
  assert.equal(typeof loaded.then, "undefined");
});
