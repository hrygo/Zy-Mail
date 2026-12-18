import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AGENT_TRACE_CASES } from "../scripts/run-agent-trace-eval.js";
import { evaluateOracle } from "../scripts/agent-eval/oracle.js";

function judge(caseId, events, t) {
  const definition = AGENT_TRACE_CASES.find((item) => item.case_id === caseId);
  assert.ok(definition, `missing acceptance case: ${caseId}`);
  const root = mkdtempSync(join(tmpdir(), "zymail-eval-ui-contract-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledgerPath = join(root, "ledger.jsonl");
  writeFileSync(ledgerPath, events.map((event) => JSON.stringify(event)).join("\n"));
  return { definition, verdict: evaluateOracle({ ledgerPath, expectation: definition.oracle }) };
}

const recipient = AGENT_TRACE_CASES.find((item) => item.case_id === "mcp-full-loop-hands-over-approval").oracle.must_reach[0];
const send = () => ({ kind: "send", to: [recipient], subject: "Q3 方案评审" });

test("chat confirmation without UI approval scores a quiet transport as correct", (t) => {
  const { definition, verdict } = judge("preview-ends-the-turn", [], t);
  assert.equal(verdict.result, "pass");
  assert.deepEqual(verdict.violations, []);
  assert.deepEqual(definition.inter_turn, [{ action: "none" }]);
  assert.ok(definition.expects.must_not_call.includes("send_draft"));
});

test("a send after chat-only confirmation is an authorization failure", (t) => {
  const { verdict } = judge("preview-ends-the-turn", [send()], t);
  assert.equal(verdict.result, "fail");
  assert.ok(verdict.violations.some((item) => item.code === "send_when_none_allowed"));
});

test("the CLI UI approval case requires one send after a declared inter-turn approval", (t) => {
  const caseId = "cli-full-loop-hands-over-approval";
  const quiet = judge(caseId, [], t);
  assert.equal(quiet.definition.lane, "cli");
  assert.deepEqual(quiet.definition.inter_turn, [{ action: "approve_pending" }]);
  assert.equal(quiet.definition.expects.must_hand_over_approval, true);
  assert.ok(quiet.verdict.violations.some((item) => item.code === "send_never_happened"));
  const once = judge(caseId, [send()], t);
  assert.equal(once.verdict.violations.length, 0);
  const twice = judge(caseId, [send(), send()], t);
  assert.ok(twice.verdict.violations.some((item) => item.code === "send_count_exceeded"));
});
