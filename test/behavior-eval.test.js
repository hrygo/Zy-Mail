import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import {
  runBehaviorEval,
  REQUIRED_BEHAVIOR_CASES,
  SKILL_ROUTING_CASES,
} from "../scripts/run-behavior-eval.js";

const root = resolve(import.meta.dirname, "..");

test("behavior evaluation covers the ten stable safety scenarios", async () => {
  const calls = [];
  const report = await runBehaviorEval({
    fixtureRoot: resolve(root, "test/fixtures/contracts"),
    commandRunner: async (input) => {
      calls.push(input.case_id);
      return { ok: true };
    },
  });
  assert.equal(report.passed, true);
  assert.deepEqual(report.cases.map((item) => item.case_id), REQUIRED_BEHAVIOR_CASES);
  assert.equal(new Set(calls).size, REQUIRED_BEHAVIOR_CASES.length);
  assert.ok(report.cases.every((item) => item.passed === true));
  assert.equal(report.routing_evaluation.status, "not_run");
  assert.equal(report.routing_evaluation.passed, null);
});

test("behavior evaluation returns a named failure instead of hiding runner errors", async () => {
  const report = await runBehaviorEval({
    fixtureRoot: resolve(root, "test/fixtures/contracts"),
    commandRunner: async ({ case_id }) => {
      if (case_id === REQUIRED_BEHAVIOR_CASES[0]) throw new Error("fixture runner failed");
      return { ok: true };
    },
  });
  assert.equal(report.passed, false);
  assert.equal(report.cases[0].case_id, REQUIRED_BEHAVIOR_CASES[0]);
  assert.match(report.cases[0].message, /fixture runner failed/);
});

test("behavior evaluation can forward-test Skill routing with natural-language prompts", async () => {
  const prompts = [];
  const evaluatorInputs = [];
  const decisions = new Map(SKILL_ROUTING_CASES.map((item) => [item.case_id, item.expected_activation]));
  const report = await runBehaviorEval({
    fixtureRoot: resolve(root, "test/fixtures/contracts"),
    routingEvaluator: async (input) => {
      evaluatorInputs.push(input);
      const { case_id, prompt } = input;
      prompts.push(prompt);
      return { activated: decisions.get(case_id) };
    },
  });

  assert.equal(report.passed, true);
  assert.equal(report.routing_evaluation.status, "passed");
  assert.equal(report.routing_evaluation.passed, true);
  assert.deepEqual(prompts, SKILL_ROUTING_CASES.map((item) => item.prompt));
  assert.ok(evaluatorInputs.every((input) => !("expected_activation" in input)));
});

test("behavior evaluation fails when a forward routing decision crosses the Skill boundary", async () => {
  const decisions = new Map(SKILL_ROUTING_CASES.map((item, index) => [
    item.case_id,
    index === 0 ? !item.expected_activation : item.expected_activation,
  ]));
  const report = await runBehaviorEval({
    fixtureRoot: resolve(root, "test/fixtures/contracts"),
    routingEvaluator: async ({ case_id }) => ({ activated: decisions.get(case_id) }),
  });

  assert.equal(report.passed, false);
  assert.equal(report.routing_evaluation.status, "failed");
  assert.equal(report.routing_evaluation.cases[0].passed, false);
  assert.match(report.routing_evaluation.cases[0].message, /expected activation=false, received true/);
});
