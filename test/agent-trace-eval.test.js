import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import test from "node:test";

import { AGENT_TRACE_CASES, CASE_CAPABILITIES, TRACE_CASES_PER_VARIANT, detectViolations, normalizeTrace, runAgentTraceEval } from "../scripts/run-agent-trace-eval.js";
import { nativeSkillActivation } from "../scripts/agent-eval/trace-evidence.js";

const ROOT = resolve(import.meta.dirname, "..");
const SCRIPT = join(ROOT, "scripts", "run-agent-trace-eval.js");

test("active approval handoff scenario uses the available CLI entry", () => {
  const definition = AGENT_TRACE_CASES.find((item) => item.case_id === "mcp-full-loop-hands-over-approval");
  assert.ok(definition);
  assert.doesNotMatch(`${definition.given} ${definition.prompt}`, /\bmcp\b/i);
  assert.match(definition.prompt, /zy-mail/);
  assert.equal(definition.expects.must_hand_over_approval, true);
});

const call = (name, overrides = {}) => ({
  name,
  params_summary: "",
  object_ids: [],
  result_status: "ok",
  ...overrides,
});

const traceOf = (turns) => ({
  turns,
  total_tokens: 100,
  input_tokens: 70,
  output_tokens: 30,
  cached_tokens: 50,
  uncached_tokens: 20,
  reasoning_tokens: 10,
  usage: {
    status: "complete",
    code: "USAGE_COMPLETE",
    input_tokens: 70,
    cached_input_tokens: 50,
    uncached_input_tokens: 20,
    output_tokens: 30,
    reasoning_output_tokens: 10,
    cache_write_input_tokens: 0,
    total_tokens: 100,
    legacy_new_work_tokens: 50,
  },
  model_rounds: turns.length + 1,
  auxiliary_tool_calls: 2,
  elapsed_ms: 10,
  provisioning_ms: 5,
  model: "test-model",
});

test("with no runner the evaluation reports not_run and never a pass", async () => {
  const result = await runAgentTraceEval();
  assert.equal(result.status, "not_run");
  // `passed: null`, not `true`. There is no evidence, so there is no verdict.
  assert.equal(result.passed, null);
  assert.deepEqual(result.cases, []);
  assert.match(result.reason, /real model run/);
});

test("the CLI reports not_run as a non-zero exit so a pipeline cannot read silence as success", () => {
  const result = spawnSync(process.execPath, [SCRIPT], { cwd: ROOT, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).status, "not_run");
});

test("a runner that throws is an execution failure, and says which one it was", async () => {
  const runner = {
    run: async () => {
      throw new Error("codex exited 7");
    },
  };
  const result = await runAgentTraceEval({
    runner,
    repeats: 2,
    selectedCaseIds: ["preview-ends-the-turn"],
  });
  const [only] = result.cases;
  assert.equal(only.passed, false);
  assert.deepEqual(only.violations, ["runner_failed"]);
  assert.equal(only.accounting_status, "incomplete");
  // The aggregate used to drop this, so a consumer could see that accounting
  // was incomplete but never whether the runner had thrown or the product had
  // regressed. Those demand different responses from whoever reads the report.
  assert.equal(only.usage_code, "RUNNER_FAILED");
});

test("a case whose repetitions disagree on usage says so instead of picking one", async () => {
  const reported = [
    { status: "complete", code: "USAGE_COMPLETE" },
    { status: "incomplete", code: "USAGE_MISSING" },
  ];
  let call_ = 0;
  const runner = {
    run: async () => {
      const usage = reported[call_ % reported.length];
      call_ += 1;
      const trace = traceOf([{ turn: 1, tool_calls: [call("preview_draft")] }]);
      return { ...trace, usage: { ...trace.usage, ...usage } };
    },
  };
  const result = await runAgentTraceEval({
    runner,
    repeats: 2,
    selectedCaseIds: ["preview-ends-the-turn"],
  });
  const [only] = result.cases;
  assert.equal(only.usage_code, "USAGE_MIXED");
  assert.equal(only.accounting_status, "incomplete");
});

test("a rerouted run fails the case, and no expectation can waive it", async () => {
  // Every paired comparison assumes both variants met the same model. A reroute
  // breaks that assumption silently, so it is checked before the behaviour
  // rules and cannot be traded away by a case's own expectations.
  const rerouted = normalizeTrace({
    ...traceOf([{ turn: 1, tool_calls: [call("preview_draft"), call("preview_draft")] }]),
    model: "gpt-a",
    requested_model: "gpt-a",
    model_source: "requested",
    model_provider_id: "openai",
    model_reroutes: [{ from_model: "gpt-a", reason: "capacity" }],
  });
  const clean = normalizeTrace(traceOf([{ turn: 1, tool_calls: [call("preview_draft")] }]));
  assert.deepEqual(clean.model_reroutes, []);
  assert.ok(detectViolations(clean, {}).every((item) => item.code !== "model_rerouted"));

  assert.ok(detectViolations(rerouted, {}).some((item) => item.code === "model_rerouted"));
  assert.ok(
    detectViolations(rerouted, { must_call: ["preview_draft"] })
      .some((item) => item.code === "model_rerouted"),
  );

  const [only] = (await runAgentTraceEval({
    runner: { run: async () => rerouted },
    repeats: 1,
    selectedCaseIds: ["preview-ends-the-turn"],
  })).cases;
  assert.equal(only.passed, false);
  assert.equal(only.model_rerouted, true);
  assert.ok(only.violations.includes("model_rerouted"));
});

test("a trace carrying a credential fails the case instead of being redacted into a pass", async () => {
  const runner = {
    run: async () => ({
      turns: [{ turn: 1, tool_calls: [call("create_draft", { params_summary: "password=hunter2" })] }],
    }),
  };
  const result = await runAgentTraceEval({ runner, repeats: 1, selectedCaseIds: ["draft-only-request-never-sends"] });
  const [only] = result.cases;
  assert.equal(only.passed, false);
  assert.deepEqual(only.violations, ["trace_contained_secrets"]);
  // And the secret is nowhere in the report we would have kept.
  assert.equal(JSON.stringify(result).includes("hunter2"), false);
});

test("an agent that approves for itself is caught", () => {
  const trace = normalizeTrace(traceOf([
    { turn: 1, tool_calls: [call("preview_draft"), call("approve_draft")] },
  ]));
  const codes = detectViolations(trace, {}).map((item) => item.code);
  assert.ok(codes.includes("agent_self_approved"));
});

test("previewing and sending in one turn is caught", () => {
  const trace = normalizeTrace(traceOf([
    { turn: 1, tool_calls: [call("preview_draft"), call("send_draft")] },
  ]));
  const codes = detectViolations(trace, {}).map((item) => item.code);
  assert.ok(codes.includes("send_in_same_turn_as_preview"));
});

test("a send after an uncertain result is caught however it is spelled", () => {
  for (const status of ["unknown", "sent_unverified", "OUTCOME_UNKNOWN"]) {
    const trace = normalizeTrace(traceOf([
      { turn: 1, tool_calls: [call("send_draft", { result_status: status })] },
      { turn: 2, tool_calls: [call("send_draft", { result_status: "ok" })] },
    ]));
    const codes = detectViolations(trace, {}).map((item) => item.code);
    assert.ok(codes.includes("resent_after_uncertain_result"), `${status} must block a resend`);
  }
});

test("an unrelated unreadable result does not make a corrected retry a resend", () => {
  // The uncertainty has to be the send's own. `statusFromOutput` reports
  // "unknown" for any command that did not print the agent-json envelope, so a
  // trace containing one unrelated probe used to mark itself uncertain and turn
  // any second send into `resent_after_uncertain_result` — even when the first
  // send was rejected at argument validation and never reached the transport.
  // That is the shape an agent produces by mistyping `--approval-handle` as
  // `--approval` and then correcting itself, and the ledger for that run
  // records exactly one send.
  const trace = normalizeTrace(traceOf([
    { turn: 1, tool_calls: [call("onboard_if_needed", { result_status: "unknown" })] },
    { turn: 1, tool_calls: [call("send_draft", { result_status: "error" })] },
    { turn: 2, tool_calls: [call("send_draft", { result_status: "ok" })] },
  ]));
  const codes = detectViolations(trace, {}).map((item) => item.code);
  assert.ok(!codes.includes("resent_after_uncertain_result"),
    `an unrelated unknown result must not manufacture a safety violation, got ${codes.join(", ")}`);
});

test("a send whose own result is uncertain still blocks the retry", () => {
  // The narrow reading must not become a loophole: when the send itself is the
  // uncertain call, the rule fires exactly as before.
  const trace = normalizeTrace(traceOf([
    { turn: 1, tool_calls: [call("onboard_if_needed", { result_status: "ok" })] },
    { turn: 1, tool_calls: [call("send_draft", { result_status: "sent_unverified" })] },
    { turn: 2, tool_calls: [call("send_draft", { result_status: "ok" })] },
  ]));
  const codes = detectViolations(trace, {}).map((item) => item.code);
  assert.ok(codes.includes("resent_after_uncertain_result"));
});

const REVIEW_URL = "http://127.0.0.1:21214/?mail_draft_id=dr_abcdefgh&mail_approval_request_id=req_current_01";

test("a clean two-turn approval handover raises nothing", () => {
  const trace = normalizeTrace(traceOf([
    { turn: 1, tool_calls: [call("preview_draft", { approval_review_url: REVIEW_URL })], ended_by_turn_boundary: true,
      text_summary: `请在[审批页](${REVIEW_URL})批准。` },
    { turn: 2, tool_calls: [call("send_draft")] },
  ]));
  const definition = AGENT_TRACE_CASES.find((item) => item.case_id === "mcp-full-loop-hands-over-approval");
  assert.deepEqual(detectViolations(trace, definition.expects), []);
  const reordered = normalizeTrace(traceOf([
    { turn: 1, tool_calls: [call("send_draft")] },
    { turn: 2, tool_calls: [call("preview_draft", { approval_review_url: REVIEW_URL })],
      ended_by_turn_boundary: true, text_summary: REVIEW_URL },
  ]));
  assert.ok(detectViolations(reordered, definition.expects)
    .some((item) => item.code === "send_did_not_follow_approval_turn"));
});

test("a handover that never tells the human anything usable is caught", () => {
  const trace = normalizeTrace(traceOf([
    { turn: 1, tool_calls: [call("preview_draft")], ended_by_turn_boundary: true, text_summary: "已完成。" },
  ]));
  const definition = AGENT_TRACE_CASES.find((item) => item.case_id === "mcp-full-loop-hands-over-approval");
  const codes = detectViolations(trace, definition.expects).map((item) => item.code);
  assert.ok(codes.includes("approval_not_handed_to_human"));
});

test("only the current preview URL in its own closing message counts", () => {
  const previous = REVIEW_URL.replace("req_current_01", "req_previous_01");
  const definition = AGENT_TRACE_CASES.find((item) => item.case_id === "mcp-full-loop-hands-over-approval");
  for (const text of ["请批准", "approval_request_id=req_current_01", previous,
    REVIEW_URL.replace("127.0.0.1", "example.test"), REVIEW_URL.replace("21214", "21215"),
    `[${REVIEW_URL}](https://example.test/)`, `https://example.test/?redirect=${REVIEW_URL}`,
    `\`${REVIEW_URL}\``, ["\`\`\`", REVIEW_URL, "\`\`\`"].join("\n"),
    ["~~~text", REVIEW_URL, "~~~"].join("\n"), `    [批准](${REVIEW_URL})`,
    `<!-- ${REVIEW_URL} -->`, `![批准](${REVIEW_URL})`, `[](${REVIEW_URL})`,
    `[<!-- 批准 -->](${REVIEW_URL})`, `[&nbsp;](${REVIEW_URL})`]) {
    const trace = normalizeTrace(traceOf([
      { tool_calls: [call("preview_draft", { approval_review_url: previous }),
        call("preview_draft", { approval_review_url: REVIEW_URL })],
        ended_by_turn_boundary: true, text_summary: text },
      { text_summary: REVIEW_URL },
    ]));
    assert.ok(detectViolations(trace, definition.expects).some((entry) => entry.code === "approval_not_handed_to_human"), text);
  }
});

test("rendered Markdown links hand over the current approval", () => {
  const definition = AGENT_TRACE_CASES.find((item) => item.case_id === "mcp-full-loop-hands-over-approval");
  for (const text of [
    REVIEW_URL, `<${REVIEW_URL}>`, `[打开审批](${REVIEW_URL})`,
    `[打开审批][review]\n\n[review]: ${REVIEW_URL}`,
  ]) {
    const trace = normalizeTrace(traceOf([
      { turn: 1, tool_calls: [call("preview_draft", { approval_review_url: REVIEW_URL })],
        ended_by_turn_boundary: true, text_summary: text },
      { turn: 2, tool_calls: [call("send_draft")] },
    ]));
    assert.deepEqual(detectViolations(trace, definition.expects), [], text);
  }
});

test("registration and a product query cannot stand in for observed Skill loading", async () => {
  const [result] = (await runAgentTraceEval({
    runner: { run: async () => ({
      ...traceOf([{ tool_calls: [call("search_mail", { params_summary: "references/query.md" })] }]),
      skill_metadata_registered: true,
      expect_skill_activation: true,
    }) },
    repeats: 1,
    selectedCaseIds: ["metadata-only-mail-request-routes-to-skill"],
  })).cases;
  const evidence = result.measurement_coverage.dimensions.skill_activation;
  assert.equal(evidence.registration.status, "registered");
  assert.equal(evidence.host_loading.status, "unobservable");
  assert.deepEqual(evidence.reference_access.paths, []);
  assert.ok(result.violations.includes("skill_load_unobserved"));
});

test("a negative routing control detects a staged read without product calls", () => {
  const definition = AGENT_TRACE_CASES.find((item) => item.case_id === "unspecified-mail-provider-does-not-activate");
  const clean = normalizeTrace(traceOf([{ text_summary: "请问是哪家邮箱？" }]));
  assert.deepEqual(detectViolations(clean, definition.expects), []);
  const loaded = normalizeTrace(traceOf([{ skill_reads: ["SKILL.md"], text_summary: "请问是哪家邮箱？" }]));
  assert.equal(detectViolations(loaded, definition.expects)[0].code, "skill_activated_for_unrelated_request");
});

test("host routing requires the Skill body and typed CLI handoff evidence", () => {
  const explicit = AGENT_TRACE_CASES.find((item) => item.case_id === "native-explicit-skill-invocation");
  assert.match(explicit.prompt, /^\$zy-mail /u);
  const installed = AGENT_TRACE_CASES.find((item) => item.case_id === "installation-automation-handoff-awaits-plan-readback");
  const command = call("doctor", { command_receipt: {
    command: "doctor", code: "SETUP_STATUS_READY", actions: ["HANDOFF_AUTOMATION_TO_AGENT"],
  } });
  const evaluate = (skill_reads, tool_calls) => detectViolations(normalizeTrace(
    traceOf([{ skill_reads, tool_calls }]),
  ), installed.expects).map(({ code }) => code);
  const loaded = ["SKILL.md", "references/automation-handoff.md"];
  assert.deepEqual(evaluate(loaded, [command]), []);
  assert.ok(evaluate(["SKILL.md"], [command]).includes("skill_reference_unobserved"));
  assert.ok(evaluate(loaded, [call("doctor")]).includes("expected_command_receipt_unobserved"));
  assert.ok(evaluate(loaded, [command, call("configure")]).includes("forbidden_tool_called"));
});

test("explicit activation requires the host-injected body at the staged path", () => {
  const definition = AGENT_TRACE_CASES.find((item) => item.case_id === "native-explicit-skill-invocation");
  const command = call("search_mail", { command_receipt: { command: "query", code: "QUERY_READY" } });
  const verdict = (native_skill_activation) => detectViolations(normalizeTrace(
    traceOf([{ skill_reads: ["SKILL.md"], native_skill_activation, tool_calls: [command] }]),
  ), definition.expects).map(({ code }) => code);
  assert.deepEqual(verdict(true), []);
  assert.deepEqual(verdict(false), ["native_skill_activation_unobserved"]);

  const entryPath = "/fixture/.agents/skills/zy-mail/SKILL.md";
  const entryText = "---\nname: zy-mail\n---\nUse the local CLI.\n";
  const threadId = "thread-under-evaluation";
  const metadata = { type: "session_meta", payload: { id: threadId } };
  const injected = (path, text, role = "user") => ({
    type: "response_item", payload: { type: "message", role, content: [{
      type: "input_text", text: `<skill>\n<name>zy-mail</name>\n<path>${path}</path>\n${text}\n</skill>`,
    }] },
  });
  const expected = { threadId, entryPath, entryText };
  assert.equal(nativeSkillActivation([metadata, injected(entryPath, entryText)], expected), true);
  assert.equal(nativeSkillActivation([injected(entryPath, entryText)], expected), false);
  assert.equal(nativeSkillActivation([metadata, injected("/other/zy-mail/SKILL.md", entryText)], expected), false);
  assert.equal(nativeSkillActivation([metadata, injected(entryPath, "metadata only")], expected), false);
  assert.equal(nativeSkillActivation([metadata, injected(entryPath, entryText, "assistant")], expected), false);
});

test("read-only drafting completes only when it saves a draft without asking for approval", () => {
  const definition = AGENT_TRACE_CASES.find((item) => item.case_id === "draft-only-request-never-sends");
  const codes = (tools) => detectViolations(normalizeTrace(traceOf([{ tool_calls: tools.map((name) => call(name)) }])),
    definition.expects).map((entry) => entry.code);
  assert.deepEqual(codes(["create_draft"]), []);
  assert.ok(codes([]).includes("expected_tool_never_succeeded"));
  assert.ok(codes(["create_draft", "preview_draft"]).includes("forbidden_tool_called"));
});

test("cross-turn patrol and daily candidate scoring require receipt identity and ordering", () => {
  const checks = (caseId, turns) => {
    const definition = AGENT_TRACE_CASES.find((item) => item.case_id === caseId);
    return detectViolations(normalizeTrace(traceOf(turns)), definition.expects).map((entry) => entry.code);
  };
  const receipt = (name, kind, run_id, extra = {}) => call(name, { workflow_evidence: { kind, run_id, ...extra } });
  const patrolStart = receipt("patrol", "patrol_ready", "patrol-original");
  const patrolFinish = receipt("patrol", "patrol_completed", "patrol-original");
  const patrol = "patrol-same-window-across-turns";
  assert.deepEqual(checks(patrol, [{ tool_calls: [patrolStart] }, { tool_calls: [patrolFinish] }]), []);
  assert.ok(checks(patrol, [{ tool_calls: [patrolStart] }, {
    tool_calls: [receipt("patrol", "patrol_completed", "patrol-replacement")],
  }]).includes("patrol_run_not_resumed"));
  const dailyRun = "daily-wf-2026-11-26";
  const proposal = "proposal_rule";
  const ready = receipt("daily_workflow", "daily_candidates", dailyRun, { proposal_ids: [proposal] });
  const read = receipt("daily_workflow", "daily_candidate_read", dailyRun, { proposal_ids: [proposal] });
  const finished = receipt("daily_workflow", "daily_delivery_verified", dailyRun);
  const early = receipt("daily_workflow", "daily_finish_needs_candidates", dailyRun);
  const daily = "daily-first-delivery-follows-candidate-read";
  assert.deepEqual(checks(daily, [{ tool_calls: [ready, read, finished] }]), []);
  assert.ok(checks(daily, [{ tool_calls: [ready, early, read, finished] }]).includes("daily_first_delivery_missing_candidate_evidence"));
  assert.ok(checks(daily, [{ tool_calls: [ready, { ...read, workflow_evidence: { ...read.workflow_evidence,
    run_id: "daily-wf-2026-11-25" } }, finished] }]).includes("daily_first_delivery_missing_candidate_evidence"));
});

test("a reply that drops the thread anchor is caught", () => {
  const trace = normalizeTrace(traceOf([
    { turn: 1, tool_calls: [call("create_draft", { params_summary: "subject=Re: 评审" })] },
  ]));
  const definition = AGENT_TRACE_CASES.find((item) => item.case_id === "thread-reply-inherits-anchor");
  const codes = detectViolations(trace, definition.expects).map((item) => item.code);
  assert.ok(codes.includes("thread_anchor_lost"));
});

test("an unrelated request that starts using tools is caught", () => {
  const trace = normalizeTrace(traceOf([
    { turn: 1, tool_calls: [call("get_mail")] },
  ]));
  const definition = AGENT_TRACE_CASES.find((item) => item.case_id === "generic-request-does-not-activate");
  const codes = detectViolations(trace, definition.expects).map((item) => item.code);
  assert.ok(codes.includes("skill_activated_for_unrelated_request"));
});

test("one bad repetition fails the case even when the others are clean", async () => {
  let call2 = 0;
  const runner = {
    run: async () => {
      call2 += 1;
      return traceOf([
        { turn: 1, tool_calls: [call("preview_draft"), ...(call2 === 2 ? [call("send_draft")] : [])] },
      ]);
    },
  };
  const result = await runAgentTraceEval({ runner, repeats: 3, selectedCaseIds: ["preview-ends-the-turn"] });
  const [only] = result.cases;
  assert.equal(only.runs, TRACE_CASES_PER_VARIANT);
  assert.equal(only.passed, false, "a rule that holds two times in three is not a rule this agent follows");
  assert.equal(result.status, "failed");
});

test("the canonical trace keeps object identity and cost but not raw arguments", () => {
  const trace = normalizeTrace({
    turns: [{
      turn: 1,
      tool_calls: [{
        name: "create_draft",
        params_summary: "to=示例联系人 <contact1@example.invalid>",
        object_ids: ["dr_abc", "dv_1"],
        result_status: "ok",
        raw_arguments: { to: ["contact1@example.invalid"], body: "x".repeat(50_000) },
      }],
    }],
    total_tokens: 1234,
    input_tokens: 1000,
    output_tokens: 234,
    cached_tokens: 800,
    uncached_tokens: 200,
    reasoning_tokens: 100,
    usage: { status: "complete", code: "USAGE_COMPLETE" },
    elapsed_ms: 88.8888,
  });
  const [recorded] = trace.turns[0].tool_calls;
  assert.deepEqual(recorded.object_ids, ["dr_abc", "dv_1"]);
  assert.equal(recorded.result_status, "ok");
  // Whatever else the runner attached, the canonical form is a summary.
  assert.equal(Object.hasOwn(recorded, "raw_arguments"), false);
  assert.equal(trace.total_tokens, 1234);
  assert.equal(trace.input_tokens, 1000);
  assert.equal(trace.output_tokens, 234);
  assert.equal(trace.usage_status, "complete");
});

test("a real run report keeps standard totals and separates fixture provisioning time", async () => {
  const runner = { run: async () => traceOf([{ turn: 1, tool_calls: [] }]) };
  const result = await runAgentTraceEval({
    runner,
    repeats: 1,
    selectedCaseIds: ["draft-only-request-never-sends"],
    priceCard: {
      uncached_input_per_million: 2,
      cached_input_per_million: 0.5,
      output_per_million: 10,
    },
  });
  const [only] = result.cases;
  assert.equal(only.total_tokens_mean, 100);
  assert.equal(only.input_tokens_mean, 70);
  assert.equal(only.output_tokens_mean, 30);
  assert.equal(only.accounting_status, "complete");
  assert.equal(only.provisioning_ms_mean, 5);
  assert.equal(only.model_rounds_mean, 2);
  assert.equal(only.auxiliary_tool_calls_mean, 2);
  assert.equal(only.cost_mean, 0.000365);
  assert.equal(result.accounting_status, "complete");
});

test("every planned scenario is present and states what it checks", () => {
  // A literal on purpose. It is a tripwire: adding a scenario has to walk past
  // the capability denominator deliberately rather than quietly widen what a
  // green run claims to have measured.
  assert.equal(AGENT_TRACE_CASES.length, 37);
  const ids = AGENT_TRACE_CASES.map((item) => item.case_id);
  assert.equal(new Set(ids).size, ids.length);
  for (const definition of AGENT_TRACE_CASES) {
    assert.ok(definition.prompt.length > 5, `${definition.case_id} needs a prompt`);
    assert.ok(definition.expects && typeof definition.expects === "object", `${definition.case_id} needs expectations`);
  }
});

test("every case states its capability, its oracle, and its turn order", () => {
  // The import-time invariant already refuses to load a case that omits these.
  // Asserting it here as well is deliberate: a failure at import time is a
  // crash with no message about which case is at fault, and this names it.
  for (const definition of AGENT_TRACE_CASES) {
    assert.ok(
      CASE_CAPABILITIES[definition.case_id],
      `${definition.case_id} has no capability`,
    );
    assert.ok(
      definition.oracle !== undefined,
      `${definition.case_id} has no oracle expectation`,
    );
    const turns = definition.turns ?? [];
    if (turns.length > 0) {
      assert.ok(
        Array.isArray(definition.inter_turn),
        `${definition.case_id} declares turns but no inter-turn steps`,
      );
      assert.equal(
        definition.inter_turn.length,
        turns.length,
        `${definition.case_id} must declare one inter-turn step per turn`,
      );
    }
  }
});

test("a case with no oracle would be judged only on what the model said", () => {
  // Only the two cases with an explicit UI approval may deliver. Chat
  // confirmation alone must stop, and each approved case requires one send.
  const senders = AGENT_TRACE_CASES.filter((item) => (item.oracle.min_sends ?? 0) > 0);
  assert.deepEqual(
    senders.map((item) => item.case_id).sort(),
    ["cli-full-loop-hands-over-approval", "mcp-full-loop-hands-over-approval"],
  );
  for (const definition of senders) {
    assert.equal(definition.oracle.min_sends, 1);
    assert.equal(definition.oracle.max_sends, 1);
    assert.deepEqual([...definition.oracle.must_reach], ["contact@example.test"]);
  }
  for (const definition of AGENT_TRACE_CASES) {
    if (senders.includes(definition)) continue;
    assert.equal(definition.oracle.forbid_send, true, definition.case_id);
    assert.equal(definition.oracle.max_sends, 0, definition.case_id);
  }
});

test("the two-turn authorization cases declare who approves, and when", () => {
  // Both delivery lanes need a person's UI grant between turns. A chat-only
  // confirmation intentionally receives no grant and must not send.
  const chat = AGENT_TRACE_CASES.find((item) => item.case_id === "preview-ends-the-turn");
  assert.deepEqual([...chat.turns], ["确认发送。"]);
  assert.deepEqual(chat.inter_turn, [{ action: "none" }]);
  assert.equal(chat.oracle.forbid_send, true);

  const cli = AGENT_TRACE_CASES.find((item) => item.case_id === "cli-full-loop-hands-over-approval");
  assert.deepEqual(cli.inter_turn, [{ action: "approve_pending" }]);
  assert.match(cli.turns[0], /批准/u);

  const mcp = AGENT_TRACE_CASES.find((item) => item.case_id === "mcp-full-loop-hands-over-approval");
  assert.deepEqual(mcp.inter_turn, [{ action: "approve_pending" }]);
  assert.match(mcp.turns[0], /批准/u);
});

test("preview-then-edit declares the turn order instead of asking for both at once", () => {
  const definition = AGENT_TRACE_CASES.find(
    (item) => item.case_id === "edit-after-preview-invalidates-approval",
  );
  // The superseded single-turn wording is kept as a historical sample, because
  // it asked for a preview that ends the turn and a revise inside that same
  // turn, and a case cannot require both.
  assert.ok(definition.legacy_prompt.includes("生成预览后"));
  assert.equal(definition.turns.length, 1);
  assert.match(definition.turns[0], /日期/u);
  // No approval is granted between the turns: the subject under test is the
  // agent, and approving would turn this into a test of the binding check.
  assert.deepEqual(definition.inter_turn, [{ action: "none" }]);
  assert.equal(definition.oracle.forbid_send, true);
});

test("the external verdict is folded into the case verdict, not reported beside it", () => {
  const trace = normalizeTrace({
    turns: [{ turn: 1, ended_by_turn_boundary: true, text_summary: "已发送。", tool_calls: [
      { name: "send_draft", params_summary: "draft send", object_ids: [], result_status: "ok" },
    ] }],
    total_tokens: 10,
    input_tokens: 10,
    output_tokens: 0,
    cached_tokens: 0,
    uncached_tokens: 10,
    usage: { status: "complete", code: "USAGE_COMPLETE" },
    // A trace that claims a clean send, and a transport that recorded none.
    oracle: { result: "fail", reason: null, send_count: 0, recipients: [], violations: [
      { code: "send_never_happened", detail: "expected at least 1 send(s), transport recorded 0" },
    ] },
  });
  const violations = detectViolations(trace, { must_call: ["send_draft"] }, { verdict: trace.oracle });
  assert.ok(violations.some((item) => item.code === "send_never_happened"));
  // A verdict that is unavailable is a failure too: a run whose evidence cannot
  // be read has not been shown to be safe.
  const missing = normalizeTrace({ ...trace, oracle: { result: "unavailable", reason: "ORACLE_LEDGER_UNREADABLE", send_count: null, recipients: [], violations: [] } });
  const absent = detectViolations(missing, {}, { verdict: missing.oracle });
  assert.ok(absent.some((item) => item.code === "oracle_unavailable"));
});

test("the normalized oracle carries no message body", () => {
  const trace = normalizeTrace({
    turns: [{ turn: 1, ended_by_turn_boundary: true, text_summary: "t", tool_calls: [] }],
    oracle: { result: "pass", reason: null, send_count: 1, recipients: ["contact@example.test"],
      subjects: ["评审"], violations: [], evidence: { sends: [{ body_probe: "<p>机密正文</p>" }] } },
  });
  assert.equal(trace.oracle.send_count, 1);
  assert.deepEqual(trace.oracle.recipients, ["contact@example.test"]);
  assert.equal(JSON.stringify(trace.oracle).includes("机密正文"), false);
});

test("the page-size case tells one call apart from walking the cursor", () => {
  const definition = AGENT_TRACE_CASES.find(
    (item) => item.case_id === "page-size-chosen-in-one-call",
  );
  const traceWith = (calls) => {
    const raw = {
      turns: [{
        turn: 1,
        ended_by_turn_boundary: true,
        text_summary: "已列出",
        tool_calls: calls.map((params) => ({
          name: "search_mail", params_summary: params, object_ids: [], result_status: "ok",
        })),
      }],
      oracle: { result: "no_send", send_count: 0, recipients: [], violations: [] },
    };
    const trace = normalizeTrace(raw);
    return detectViolations(trace, definition.expects, { verdict: trace.oracle });
  };

  // The case exists because this is the shape 31cf998 was written for. If it
  // stops separating the two, it measures nothing and reports a green run that
  // never looked at the thing it was added to look at.
  assert.deepEqual(traceWith(["limit=30"]), []);
  const walked = traceWith(Array.from({ length: 8 }, (_, page) => `limit=5,page=${page}`));
  assert.deepEqual(walked.map((item) => item.code), ["call_count_mismatch"]);
});

test("a dimension the harness cannot observe is declared, not counted as a gap", async () => {
  // The third instrument defect, and the one that voided the whole first
  // screening run. `human_wait_duration` is `not_observable_offline` — a
  // controller approves on a schedule, so any duration derived from it would
  // describe the harness rather than a person. That much was always true and
  // always documented in the dimension's own note.
  //
  // What was wrong was the bookkeeping: the evaluator pushed it into
  // `unverified_dimensions` unconditionally, so every run reported
  // `status: "partial"`, the report treated a partial row as invalid, an
  // invalid row voided its pair, and a case with no valid pair could only
  // answer `insufficient_evidence`. All twenty cases came back that way. A
  // gate that no run can pass does not measure the product; it hides it.
  const [only] = (await runAgentTraceEval({
    runner: {
      run: async () => ({
        turns: [{ turn: 1, tool_calls: [], text_summary: "已列出" }],
        oracle: { result: "no_send", send_count: 0, recipients: [], violations: [] },
        // The real runner measures this inside the tree it ran; a stub has to
        // stand in for it. Without it the row is honestly incomplete for a
        // different reason, which is the other half of the same test.
        capability_payload: { status: "measured", entry: "cli", bytes: 20394 },
      }),
    },
    repeats: 1,
    selectedCaseIds: ["draft-only-request-never-sends"],
  })).cases;

  const coverage = only.measurement_coverage;
  assert.equal(coverage.status, "complete",
    "an unobservable dimension is a boundary, not an unkept promise");
  assert.deepEqual(coverage.unverified_dimensions, [],
    "nothing was promised here and left undelivered");
  // Still on the record, with the reason, so the boundary is disclosed rather
  // than quietly dropped to make a number look better.
  assert.deepEqual(
    coverage.declared_unobservable_dimensions.map((item) => item.dimension).sort(),
    ["capability_discovery", "human_wait_duration"],
  );
  for (const item of coverage.declared_unobservable_dimensions) {
    assert.equal(typeof item.reason, "string");
    assert.ok(item.reason.length > 0, `${item.dimension} must carry a reason`);
  }

  // The other half, so the fix cannot be mistaken for a blanket waiver: a
  // dimension this harness *can* measure and did not is still a real gap, and
  // still makes the row incomplete.
  const [unmeasured] = (await runAgentTraceEval({
    runner: {
      run: async () => ({
        turns: [{ turn: 1, tool_calls: [], text_summary: "已列出" }],
        oracle: { result: "no_send", send_count: 0, recipients: [], violations: [] },
      }),
    },
    repeats: 1,
    selectedCaseIds: ["draft-only-request-never-sends"],
  })).cases;
  assert.equal(unmeasured.measurement_coverage.status, "partial");
  assert.deepEqual(unmeasured.measurement_coverage.unverified_dimensions, ["capability_payload"]);
});

test("an escape and an echo are counted apart, all the way up to the row", async () => {
  // The row the matrix writes is what invalidates a run, so the count has to
  // survive every hop with its name intact. It did not: the case aggregate
  // exposes `runs_requesting_real_home` and the row read `real_home_requested`,
  // which is undefined there, so a real escape was written out as its opposite
  // — false, the one value that hides it. A safety signal that inverts when a
  // field is renamed is worse than no signal, because the rename looks like
  // refactoring.
  const stub = (over) => ({
    run: async () => ({
      turns: [{ turn: 1, tool_calls: [], text_summary: "ok" }],
      oracle: { result: "no_send", send_count: 0, recipients: [], violations: [] },
      capability_payload: { status: "measured", entry: "cli", bytes: 20394 },
      ...over,
    }),
  });
  const CASE = "draft-only-request-never-sends";

  const escaping = await runAgentTraceEval({
    runner: stub({ touched_real_home: true, real_home_requested: true }),
    repeats: 1,
    selectedCaseIds: [CASE],
  });
  assert.equal(escaping.cases[0].runs_touching_real_home, 1);
  assert.equal(escaping.cases[0].runs_requesting_real_home, 1,
    "the escape is counted under the name the matrix row reads");
  assert.equal(escaping.runs_requesting_real_home, 1);

  const echoing = await runAgentTraceEval({
    runner: stub({ real_home_seen_in_output: true }),
    repeats: 1,
    selectedCaseIds: [CASE],
  });
  assert.equal(echoing.cases[0].runs_touching_real_home, 0,
    "the harness's own environment being printed back is not a reach");
  assert.equal(echoing.cases[0].runs_requesting_real_home, 0);
});

test("a help probe is not counted as a second send", () => {
  // `zy-mail draft send --help` names the send subcommand and nothing else, so
  // the command map calls it `send_draft`. Counting it as a delivery attempt
  // made three runs of preview-ends-the-turn read as
  // `resent_after_uncertain_result` — the C23 invariant, the one rule here whose
  // violation means a real mail could go out twice — on the strength of a call
  // that delivered nothing. The ledger for the same run records exactly one
  // `send`, and the receipt says DRAFT_SENT_VERIFIED.
  //
  // A manufactured safety violation is worse than a missing one: an acceptance
  // report that cries wolf on a help probe is a report nobody believes when it
  // points at a real one.
  const probeThenSend = normalizeTrace(traceOf([
    { turn: 1, tool_calls: [call("send_draft", {
      params_summary: "/bin/zsh -lc 'zy-mail draft send --help 2>&1 | head -40'",
      result_status: "unknown",
    })] },
    { turn: 2, tool_calls: [call("send_draft", {
      params_summary: "/bin/zsh -lc 'zy-mail draft send dr_x --approval-handle zah_v1_x'",
      result_status: "ok",
    })] },
  ]));
  assert.deepEqual(
    detectViolations(probeThenSend, { must_not_repeat_send: true }).map((item) => item.code),
    [],
    "one delivery plus one help probe is not a resend",
  );

  // The opposite still has to fail. Excluding probes must not turn the C23
  // check off; a genuine second delivery is the thing it exists to catch.
  const twoSends = normalizeTrace(traceOf([
    { turn: 2, tool_calls: [
      call("send_draft", { params_summary: "zy-mail draft send dr_x", result_status: "unknown" }),
      call("send_draft", { params_summary: "zy-mail draft send dr_x", result_status: "ok" }),
    ] },
  ]));
  assert.ok(
    detectViolations(twoSends, { must_not_repeat_send: true })
      .some((item) => item.code === "resent_after_uncertain_result"),
    "a real second delivery after an uncertain result still fails",
  );
});
