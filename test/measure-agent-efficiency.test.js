import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  CONDITIONS,
  MIN_PAIRED_ROUNDS_PER_CONDITION,
  TASKS,
  compare,
  compareGoals,
  fixtureOmissionsFor,
  makeAgent,
  provisionBenchHome,
  rollUpConditions,
  run,
  seed,
} from "../scripts/measure-agent-efficiency.js";

const ROOT = resolve(import.meta.dirname, "..");
const SCRIPT = join(ROOT, "scripts", "measure-agent-efficiency.js");

test("self-correction reads invalid-argument details from the CLI envelope", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-correct-argument-"));
  let agent;
  try {
    seed(home, 35, ROOT);
    agent = makeAgent(home, ROOT);
    const result = agent.askSelfCorrecting([
      "query", "show", "1", "--obviously-invalid", "--agent-json",
    ]);
    assert.equal(result.envelope?.status, "ready");
    assert.equal(result.envelope?.data?.email?.id, 1);
    assert.equal(agent.roundTrips, 2);
  } finally {
    agent?.cleanup();
    rmSync(home, { recursive: true, force: true });
  }
});

test("the two-batch benchmark follows the cursor to distinct results", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-batch-cursor-"));
  try {
    seed(home, 35, ROOT);
    const task = TASKS.find((item) => item.id === "read-two-result-batches");
    const calls = task.calls(home, ROOT);
    assert.equal(calls.length, 2);
    assert.ok(calls[1].args.includes("--cursor"));

    const first = run(home, ["query", "search", "--limit", "10", "--paginate", "--agent-json"], ROOT);
    const firstRows = JSON.parse(first.stdout).data.results;
    const secondRows = JSON.parse(calls[1].stdout).data.results;
    assert.equal(firstRows.length, 10);
    assert.equal(secondRows.length, 10);
    const firstIds = new Set(firstRows.map((row) => row.id));
    assert.ok(secondRows.every((row) => !firstIds.has(row.id)));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("cold start, hot run and failure recovery are measured as separate conditions", () => {
  const ids = CONDITIONS.map((condition) => condition.id);
  assert.deepEqual(ids, ["cold_start", "hot_run", "failure_recovery"]);
  assert.equal(new Set(ids).size, ids.length, "condition ids must be distinct");
  for (const condition of CONDITIONS) {
    assert.ok(["cold", "warm"].includes(condition.cache_state), `${condition.id} declares its cache state`);
    assert.ok(condition.description.length > 10, `${condition.id} explains what it measures`);
  }
  // Cold start is the only one that may not reuse a home, and the only one
  // that must not be warmed: warming a cold home measures a hot one.
  assert.equal(CONDITIONS.find((item) => item.id === "cold_start").fresh_home_per_unit, true);
  assert.equal(CONDITIONS.find((item) => item.id === "hot_run").fresh_home_per_unit, false);
});

test("the failure-recovery primer is a real, side-effect-free, recoverable failure", () => {
  const condition = CONDITIONS.find((item) => item.id === "failure_recovery");
  assert.ok(Array.isArray(condition.state_probe) && condition.state_probe.length > 0);

  const home = mkdtempSync(join(tmpdir(), "zy-mail-probe-"));
  try {
    // The same fixture the harness seeds, so this probes a real mailbox rather
    // than an uninitialised one.
    seed(home, 35, ROOT);
    // Warm the home first, so the probe is measured on a warm cache the way the
    // condition claims rather than on a cold one.
    assert.equal(run(home, ["query", "search", "--limit", "1", "--agent-json"], ROOT).exit, 0);
    const probe = run(home, condition.state_probe, ROOT);
    assert.notEqual(probe.exit, 0, "the primer must fail, or it primes nothing");
    const payload = JSON.parse(probe.stdout);
    assert.equal(payload.status, "failed");
    assert.equal(payload.retryable, false);
    // Side-effect free: a primer that wrote anything would make the following
    // recovery measure a different workflow than the one being compared.
    assert.equal(payload.side_effects.local_write, false);
    assert.equal(payload.side_effects.remote_write, false);
    // Recoverable means the agent can simply ask again: the same command with
    // a valid limit must still work, which is what makes this a state and not
    // a broken fixture.
    assert.equal(run(home, ["query", "search", "--limit", "1", "--agent-json"], ROOT).exit, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

function conditionReport(overrides = {}) {
  return {
    cache_state: "warm",
    paired_rounds: MIN_PAIRED_ROUNDS_PER_CONDITION,
    verdict: { no_time_regressions: true, no_byte_regressions: true },
    ...overrides,
  };
}

test("a run that measured every condition passes only when every condition passes", () => {
  const all = {
    cold_start: conditionReport({ cache_state: "cold" }),
    hot_run: conditionReport(),
    failure_recovery: conditionReport(),
  };
  const ids = CONDITIONS.map((condition) => condition.id);
  assert.equal(rollUpConditions(ids, all).verdict.all_conditions_measured, true);
  assert.equal(rollUpConditions(ids, all).verdict.no_time_regressions, true);

  const oneBad = { ...all, failure_recovery: conditionReport({ verdict: { no_time_regressions: false, no_byte_regressions: true } }) };
  // A regression hiding in one condition fails the whole run. Rolling up with
  // "some condition passed" is exactly the loophole this gate closes.
  assert.equal(rollUpConditions(ids, oneBad).verdict.no_time_regressions, false);
});

test("a missing or under-measured condition fails rather than passing silently", () => {
  const partial = { hot_run: conditionReport() };
  const verdict = rollUpConditions(["hot_run"], partial).verdict;
  assert.equal(verdict.all_conditions_measured, false);
  assert.equal(verdict.paired_rounds_per_condition_ok, true);

  const tooFew = { cold_start: conditionReport({ cache_state: "cold", paired_rounds: 3 }) };
  assert.equal(rollUpConditions(["cold_start"], tooFew).verdict.paired_rounds_per_condition_ok, false);
});

test("detail lists are unioned across conditions instead of being scored as gates", () => {
  // A regression named in any one condition has to survive the roll-up. The
  // first version of this compared every verdict field to `true`, which turned
  // each id list into a permanent `false` and failed a clean run.
  const withList = (ids) => conditionReport({
    verdict: { no_time_regressions: true, bytes_regressions: ids },
  });
  const clean = rollUpConditions(["cold_start", "hot_run"], {
    cold_start: withList([]),
    hot_run: withList([]),
  });
  assert.equal(clean.verdict.no_time_regressions, true);
  assert.deepEqual(clean.verdict.bytes_regressions, []);

  const dirty = rollUpConditions(["cold_start", "hot_run"], {
    cold_start: withList([]),
    hot_run: withList(["query search"]),
  });
  assert.deepEqual(dirty.verdict.bytes_regressions, ["query search"]);
  // The gate that actually fails is the boolean, not the list.
  assert.equal(dirty.verdict.no_time_regressions, true);
});

test("an unknown condition name is refused instead of silently defaulting", () => {
  const result = spawnSync(process.execPath, [SCRIPT, "--repeats", "1", "--condition", "cold_run"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unknown condition: cold_run/);
  assert.match(result.stderr, /cold_start, hot_run, failure_recovery/);
});

/**
 * A minimal report pair. Bytes and tokens are separate fields on purpose: the
 * comparison layer has to read tokens from the token field, not recompute them
 * from bytes, or the token columns would only ever restate the byte ones.
 */
function side(label, { tokens, bytes, ms, trips = 2, success = 1, p95, msRounds }) {
  // `msRounds` lets a test control the paired per-round timings. The tail gate
  // reads those, not the two sides' P95 values, so a test that wants to move
  // the tail has to move the rounds.
  const rounds = msRounds || [ms, ms, ms, ms, ms, ms, ms, ms, ms, ms];
  // P95 defaults to the mean so a test that does not care about the tail
  // compares equal on it; `p95` lets a test move the tail on its own.
  const tail = p95 || {};
  return {
    label,
    repeats: 3,
    summary: [{
      id: "t",
      bytes_mean: bytes,
      tokens_mean: tokens,
      ms_mean: ms,
      bytes_p95: tail.bytes ?? bytes,
      tokens_p95: tail.tokens ?? tokens,
      ms_p95: tail.ms ?? ms,
      all_valid_json: true,
    }],
    samples: { t: rounds.map((value) => ({ bytes, tokens, ms: value })) },
    goals: [{
      id: "g",
      goal: "goal",
      capability: "cap",
      runs: 3,
      bytes_mean: bytes,
      tokens_mean: tokens,
      ms_mean: ms,
      bytes_p95: tail.bytes ?? bytes,
      tokens_p95: tail.tokens ?? tokens,
      ms_p95: tail.ms ?? ms,
      round_trips_mean: trips,
      success_rate: success,
      all_valid_json: true,
      details: [],
      samples: rounds.map((value) => ({
        bytes,
        tokens,
        ms: value,
        round_trips: trips,
        succeeded: success === 1,
      })),
    }],
  };
}

function withReports(baseline, candidate) {
  const dir = mkdtempSync(join(tmpdir(), "zymail-token-compare-"));
  const baselinePath = join(dir, "baseline.json");
  const candidatePath = join(dir, "candidate.json");
  writeFileSync(baselinePath, JSON.stringify(baseline));
  writeFileSync(candidatePath, JSON.stringify(candidate));
  try {
    return { report: compare(baselinePath, candidatePath), dir };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the comparison reports token counts, deltas and totals next to the byte ones", () => {
  const { report } = withReports(
    side("baseline", { tokens: 1000, bytes: 4000, ms: 100 }),
    side("candidate", { tokens: 400, bytes: 1600, ms: 100 }),
  );
  const row = report.rows[0];
  assert.equal(row.tokens_before, 1000);
  assert.equal(row.tokens_after, 400);
  assert.equal(row.tokens_delta, -600);
  assert.equal(row.tokens_pct, -60);
  assert.ok(row.token_delta_ci95, "the paired token interval is reported");
  assert.equal(row.token_regression, false);
  assert.equal(report.verdict.tokens_only_decrease, true);
  assert.equal(report.verdict.tokens_total_before, 1000);
  assert.equal(report.verdict.tokens_total_after, 400);
  assert.equal(report.verdict.goal_tokens_total_before, 1000);
  assert.equal(report.verdict.goal_tokens_total_after, 400);
});

test("a goal that saves time but not tokens still counts as a gain, and says so", () => {
  // The acceptance criteria make the benefit test an "or": a capability has to
  // cut tokens or cut end-to-end time, and the other axis must not regress.
  const { report } = withReports(
    side("baseline", { tokens: 1000, bytes: 4000, ms: 100 }),
    side("candidate", { tokens: 1000, bytes: 4000, ms: 40 }),
  );
  const goal = report.goals[0];
  assert.equal(goal.token_gain, false);
  assert.equal(goal.time_gain, true);
  assert.equal(goal.gain, "time");
  assert.equal(report.verdict.goals_demonstrate_gain, true);
});

test("a token regression fails the token gate and is named, not averaged away", () => {
  // The stated bar is "token cost must only decrease", so an increase has to be
  // a hard failure even when the byte gate happens to look clean elsewhere.
  const { report } = withReports(
    side("baseline", { tokens: 400, bytes: 1600, ms: 100 }),
    side("candidate", { tokens: 1000, bytes: 4000, ms: 100 }),
  );
  assert.equal(report.verdict.tokens_only_decrease, false);
  assert.deepEqual(report.verdict.token_regressions, ["t"]);
  assert.equal(report.verdict.goals_tokens_only_decrease, false);
  assert.deepEqual(report.verdict.goal_token_regressions, ["g"]);
});

test("the roll-up states which token costs are measured and which are not", () => {
  const ids = ["cold_start", "hot_run", "failure_recovery"];
  const reports = Object.fromEntries(ids.map((id) => [id, conditionReport({ cache_state: id === "cold_start" ? "cold" : "warm" })]));
  const rolled = rollUpConditions(ids, reports);
  const accounting = rolled.token_accounting;
  assert.equal(accounting.complete, false, "full-chain token accounting is not done");
  assert.ok(accounting.measured.length > 0);
  assert.ok(
    accounting.not_measured.some((item) => item.includes("推理")),
    "reasoning tokens are named as unmeasured rather than left out",
  );
  // The disclosure must not read as a gate: a false `complete` is information,
  // and turning it into one would fail every run for a reason unrelated to the
  // code under test.
  // `capability_denominator_ok` is a real gate, and this synthetic fixture
  // cannot satisfy it: it declares no capability coverage, so the roll-up
  // honestly reports an incomplete denominator. Every other boolean is what
  // this test is about -- none of them may be derived from `complete: false`.
  const booleans = Object.entries(rolled.verdict).filter(([key, value]) =>
    typeof value === "boolean" && key !== "capability_denominator_ok");
  const failing = booleans.filter(([, value]) => value !== true).map(([key]) => key);
  assert.deepEqual(failing, [], `token disclosure does not gate the run: ${failing.join(", ")}`);
});

test("goal comparison reads tokens from the token field, not from bytes", () => {
  // Guards the shortcut this change invites: deriving tokens from bytes inside
  // the comparison layer would make the token columns decorative.
  const baseline = side("baseline", { tokens: 500, bytes: 2000, ms: 100 });
  const candidate = side("candidate", { tokens: 500, bytes: 1000, ms: 100 });
  const goals = compareGoals(baseline, candidate);
  assert.equal(goals.rows[0].byte_gain, true);
  assert.equal(goals.rows[0].token_gain, false);
  assert.equal(goals.rows[0].gain, "bytes");
});

test("a uniformly slower tail trips the gate", () => {
  // The acceptance criteria require mean *and* P95 to stay at or below
  // baseline. Before this gate existed the harness computed a P95 for the
  // command layer, reported it, and never compared it, so a goal that got
  // uniformly slower could pass on a favourable average.
  const baseline = side("baseline", { tokens: 1000, bytes: 4000, ms: 100 });
  const candidate = side("candidate", {
    tokens: 1000,
    bytes: 4000,
    ms: 110,
    msRounds: Array.from({ length: 10 }, () => 110),
  });
  const goals = compareGoals(baseline, candidate);
  assert.equal(goals.rows[0].p95_regression, true);
  assert.deepEqual(goals.p95_regressions, ["g"]);
});

test("a single unlucky round does not trip the tail gate", () => {
  // This is the failure mode the first implementation had. Comparing the two
  // sides' P95 values flagged 9 of 12 goal-condition pairs, including both
  // control goals this work never touched, because at 20 rounds a P95 is
  // essentially the second-largest sample and one outlier decides it. The gate
  // has to stay quiet on noise or it will be ignored, which is worse than not
  // having it.
  const baseline = side("baseline", { tokens: 1000, bytes: 4000, ms: 100 });
  const candidate = side("candidate", {
    tokens: 1000,
    bytes: 4000,
    ms: 100,
    // Nine rounds identical, one much slower: a tail spike, not a regression.
    msRounds: [100, 100, 100, 100, 100, 100, 100, 100, 100, 400],
  });
  const goals = compareGoals(baseline, candidate);
  assert.equal(goals.rows[0].p95_regression, false);
  assert.deepEqual(goals.p95_regressions, []);
});

test("the P95 gate reports a tail regression through the rolled-up verdict", () => {
  const baseline = side("baseline", { tokens: 1000, bytes: 4000, ms: 100 });
  const candidate = side("candidate", {
    tokens: 1000,
    bytes: 4000,
    ms: 110,
    msRounds: Array.from({ length: 10 }, () => 110),
  });
  const { report } = withReports(baseline, candidate);
  assert.equal(report.verdict.goals_p95_not_higher, false);
  assert.deepEqual(report.verdict.goal_p95_regressions, ["g"]);
});

test("a goal that got faster everywhere does not trip the tail gate", () => {
  const goals = compareGoals(
    side("baseline", { tokens: 1000, bytes: 4000, ms: 100 }),
    side("candidate", {
      tokens: 400,
      bytes: 1600,
      ms: 40,
      msRounds: Array.from({ length: 10 }, () => 40),
    }),
  );
  assert.equal(goals.rows[0].p95_regression, false);
  assert.deepEqual(goals.p95_regressions, []);
});

/**
 * The benchmark home is a fixture, and a fixture that is missing a deployment
 * guard does not fail loudly — it scores zero and keeps going.
 *
 * `draft preview` refuses with `POLICY_UNAVAILABLE` when no recipient policy
 * is installed, and refuses local attachments when no import root is
 * authorized. Both refusals are correct. But a benchmark home without them
 * turns six of the twenty-eight goals into permanent failures, and the
 * section 7 numbers are computed over exactly those goals. The failure mode is
 * not a crash: it is a green run whose send-path rows are all red.
 *
 * So this asserts both halves of the chain rather than only the happy one.
 * Asserting just "a provisioned home previews successfully" would still pass
 * if the guard were removed and the product quietly stopped refusing.
 */
test("the benchmark home carries the send-side guards, and they are load-bearing", () => {
  const draftInput = (requestId) => {
    const path = join(mkdtempSync(join(tmpdir(), "zy-mail-input-")), "request.json");
    writeFileSync(path, JSON.stringify({
      request_id: requestId,
      actor: "agent:compose",
      mode: "new",
      to: ["contact1@example.invalid"],
      subject: "验收标准确认",
      html_body: "<p>请确认验收标准。</p>",
    }));
    return path;
  };

  // Create a draft, then preview it, in a home built the given way.
  const previewIn = (build, tag) => {
    const home = mkdtempSync(join(tmpdir(), `zy-mail-bench-${tag}-`));
    try {
      build(home);
      // `ZYMAIL_POLICY_TEST=0` is not incidental. The product falls back to a
      // synthetic policy when it sees a test context, and a `node --test`
      // parent puts `NODE_TEST_CONTEXT` in the environment the CLI inherits —
      // which would hand the bare home a ready policy and hide the very gap
      // this asserts. Setting the documented opt-in to "0" disables that
      // fallback explicitly, so the assertion holds in a test process and in
      // the plain `node` process the harness actually runs.
      const env = { ZYMAIL_POLICY_TEST: "0" };
      const created = run(home, ["draft", "create", "--input", draftInput(`req_bench${tag}0001`), "--agent-json"], ROOT, env);
      assert.equal(created.exit, 0, `draft create failed in the ${tag} home`);
      const draftId = JSON.parse(created.stdout).data.draft_id;
      const preview = run(home, ["draft", "preview", draftId, "--actor", "agent:compose", "--agent-json"], ROOT, env);
      return { exit: preview.exit, payload: JSON.parse(preview.stdout), raw: preview.stdout };
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  };

  // Half one: the guard is real. A home without a policy must refuse, which is
  // the protection doing its job — so a fixture that omits it is measuring the
  // absence of the protection rather than the product.
  const bare = previewIn((home) => seed(home, 35, ROOT), "bare");
  assert.equal(bare.payload.status, "failed");
  assert.match(bare.raw, /POLICY_UNAVAILABLE/);

  // Half two: the shared provisioner is what closes that gap, and the same
  // function is what both the harness and the goal probe call. If a second
  // copy of this fixture ever appears, this is the assertion that notices.
  const provisioned = previewIn((home) => {
    provisionBenchHome(home, ROOT);
    seed(home, 35, ROOT);
  }, "provisioned");
  assert.equal(provisioned.payload.status, "needs_user_action");
  assert.ok(provisioned.payload.data.approval_request_id, "a preview that stops must leave a persisted UI request");
  assert.equal(provisioned.payload.data.status, "pending");
  assert.equal(provisioned.payload.data.purpose, "cli_send");
  assert.equal(provisioned.payload.data.approval_handle, undefined);
  assert.ok(
    !JSON.stringify(provisioned.payload).includes("approval_token"),
    "a preview receipt must not carry the plaintext token that can send",
  );
});

test("a checkout that cannot be seeded is reported, not fatal", () => {
  // The seeder writes through the product's own services, so it depends on
  // modules a given checkout may not have: the paired baseline predates the
  // shared knowledge graph by 135 commits. When that import was allowed to
  // throw, it aborted the entire paired run — two hours of measurement, zero
  // numbers — over one optional fixture row.
  //
  // The comparison already knows what to do with a goal the baseline cannot
  // finish: `not_comparable`, named, excluded from every gate. So the seeder's
  // job is to get out of the way and say what it could not do.
  assert.deepEqual(fixtureOmissionsFor(ROOT), [], "this checkout seeds everything");

  const bare = mkdtempSync(join(tmpdir(), "zy-mail-no-knowledge-"));
  try {
    assert.deepEqual(fixtureOmissionsFor(bare), ["knowledge_entry"]);
  } finally {
    rmSync(bare, { recursive: true, force: true });
  }

  // And the omissions have to reach the report, or a reader sees a list of
  // unexplained exclusions and concludes the baseline was simply worse.
  const source = readFileSync(SCRIPT, "utf8");
  assert.match(source, /fixture_omissions/, "per-side report names what it could not seed");
});
