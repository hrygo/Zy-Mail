/**
 * Acceptance gate for an interleaved, order-reversed paired A/B run.
 *
 * Every one of these jobs can fail the run:
 *
 * 1. prove the two sides are the same kind of run (unique ids, adjacent
 *    pairs, reversed order, no silent overwrite);
 * 2. prove each run produced complete behaviour and usage evidence;
 * 3. compare standard total tokens, elapsed time and P95 on paired intervals;
 * 4. refuse to call "interval crosses zero" a pass. Under a monotonic
 *    acceptance rule that is missing evidence, not success.
 *
 * `cost` is gated only when the caller supplies a frozen price card. Token
 * comparisons never stand in for an unknown monetary cost.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { cacheStratum } from "./usage-accounting.js";
import { exactBinomialHalfTwoSided } from "./paired-adjudication.js";
import { requiredCapabilityIds } from "../measure-agent-efficiency.js";
import { CASE_CAPABILITY_IDS } from "../run-agent-trace-eval.js";

export { cacheStratum } from "./usage-accounting.js";
// Re-exported so the existing import surface keeps working; the implementation
// is shared with the batch reporter so both read the same distribution.
export { exactBinomialHalfTwoSided } from "./paired-adjudication.js";

const T95 = Object.freeze({
  1: 12.706, 2: 4.303, 3: 3.182, 4: 2.776, 5: 2.571, 6: 2.447, 7: 2.365,
  8: 2.306, 9: 2.262, 10: 2.228, 11: 2.201, 12: 2.179, 13: 2.160, 14: 2.145,
  15: 2.131, 16: 2.120, 17: 2.110, 18: 2.101, 19: 2.093, 20: 2.086,
  25: 2.060, 30: 2.042, 40: 2.021, 60: 2.000,
});

// `end_to_end_ms` is the criterion's own measure: machine time for the whole
// run, not just the model's turns. Every condition this runner supports starts
// a fresh MCP server, so product startup is real cost on all of them — §6.5
// only lets a run exclude it under a *defined* resident hot run, and states
// this runner does not have one.
export const GATED_METRICS = Object.freeze([
  "total_tokens",
  "elapsed_ms",
  "elapsed_ms_p95",
  "end_to_end_ms",
  "end_to_end_ms_p95",
]);
export const DIAGNOSTIC_METRICS = Object.freeze([
  "product_tool_calls",
  "model_rounds",
  "auxiliary_tool_calls",
]);
export const MIN_PAIRS_PER_CASE = 3;
export const BOOTSTRAP_RESAMPLES = 4000;

function tCritical(df) {
  if (T95[df] !== undefined) return T95[df];
  const keys = Object.keys(T95).map(Number).filter((key) => key <= df);
  return T95[keys.length ? Math.max(...keys) : 60];
}

function round(value) {
  return Number.isFinite(value) ? Math.round(value * 10000) / 10000 : null;
}

function quantile(sorted, probability) {
  if (sorted.length === 0) return null;
  const position = (sorted.length - 1) * probability;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

function mean(values) {
  return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function pairedInterval(deltas) {
  const values = deltas.filter(Number.isFinite);
  if (values.length < 2) return null;
  const average = mean(values);
  const variance = values.reduce((sum, value) => sum + (value - average) ** 2, 0) / (values.length - 1);
  const halfWidth = tCritical(values.length - 1) * Math.sqrt(variance / values.length);
  const low = average - halfWidth;
  const high = average + halfWidth;
  let verdict = "insufficient_evidence";
  if (low > 0) verdict = "regressed";
  else if (high <= 0) verdict = "non_regression";
  return {
    n: values.length,
    mean: round(average),
    ci95_low: round(low),
    ci95_high: round(high),
    verdict,
    regressed: low > 0,
  };
}

function relativeDelta(candidate, baseline) {
  if (!Number.isFinite(candidate) || !Number.isFinite(baseline) || baseline <= 0) return null;
  return (candidate - baseline) / baseline;
}

function hashSeed(text) {
  let hash = 2166136261;
  for (const char of String(text)) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Paired P95 difference by resampling whole pairs.
 *
 * The pair is the resampling unit, so both sides always come from the same
 * repetition. The generator is seeded from the group name: a report can be
 * regenerated without inventing a favourable sample.
 */
export function pairedP95Interval(
  pairs,
  metric,
  seedText = metric,
  resamples = BOOTSTRAP_RESAMPLES,
) {
  const usable = pairs.filter(
    (pair) => Number.isFinite(pair.old?.[metric]) && Number.isFinite(pair.new?.[metric]),
  );
  if (usable.length < 2) return null;
  const random = seededRandom(hashSeed(seedText));
  const deltas = [];
  for (let index = 0; index < resamples; index += 1) {
    const oldSample = [];
    const newSample = [];
    for (let draw = 0; draw < usable.length; draw += 1) {
      const selected = usable[Math.floor(random() * usable.length)];
      oldSample.push(selected.old[metric]);
      newSample.push(selected.new[metric]);
    }
    const oldP95 = quantile(oldSample.sort((a, b) => a - b), 0.95);
    const newP95 = quantile(newSample.sort((a, b) => a - b), 0.95);
    if (!(oldP95 > 0)) return null;
    deltas.push((newP95 - oldP95) / oldP95);
  }
  const stats = pairedInterval(deltas);
  return stats ? { ...stats, resamples } : null;
}

/**
 * A paired direction read that a resampled percentile cannot be asked for.
 *
 * The bootstrap answers "is the candidate's P95 reliably above the
 * baseline's?" and on a machine whose load varies it will answer yes with a
 * tight interval because a handful of heavy-tail pairs dominate every
 * resample. The sign test answers a different question: across whole pairs,
 * how often is the candidate actually slower?
 *
 * It is a *diagnostic*, never a veto. The earlier version used a
 * non-significant sign test to clear a bootstrap-confirmed P95 regression out
 * of `confirmed_regressions` ("outlier-driven"). Direction frequency and tail
 * magnitude answer different questions — a candidate can be faster in 19 of
 * 20 pairs and still have a real, user-visible long tail — so a coin-flip p
 * cannot decide whether a regression is real. The regression keeps its own
 * evidence (the resampled interval) and this read is reported beside it.
 *
 * Zero deltas carry no direction and are excluded from the sign-test
 * denominator rather than counted as "not slower"; a pair whose relative
 * delta is undefined (non-finite, or a non-positive baseline) is excluded
 * from the direction counts entirely and reported, never quietly treated as a
 * faster pair.
 */
export const SIGN_TEST_ALPHA = 0.05;

export function pairedSignTest(pairs, metric) {
  const excludedPairs = pairs.filter(
    (pair) => !Number.isFinite(pair.old?.[metric])
      || !Number.isFinite(pair.new?.[metric])
      || !(pair.old[metric] > 0),
  );
  const usable = pairs.filter(
    (pair) => Number.isFinite(pair.old?.[metric])
      && Number.isFinite(pair.new?.[metric])
      && pair.old[metric] > 0,
  );
  if (usable.length === 0) return null;
  const deltas = usable
    .map((pair) => (pair.new[metric] - pair.old[metric]) / pair.old[metric])
    .sort((a, b) => a - b);
  const slower = deltas.filter((delta) => delta > 0).length;
  const faster = deltas.filter((delta) => delta < 0).length;
  const zero = deltas.length - slower - faster;
  const n = slower + faster;
  const middle = Math.floor(deltas.length / 2);
  const median = deltas.length % 2
    ? deltas[middle]
    : (deltas[middle - 1] + deltas[middle]) / 2;
  if (n === 0) {
    return {
      n: 0,
      median_delta: median,
      slower_pairs: 0,
      faster_pairs: 0,
      zero_pairs: zero,
      excluded_pairs: excludedPairs.length,
      sign_test_p: null,
      direction_verdict: "not_testable",
    };
  }
  const signTestP = exactBinomialHalfTwoSided(slower, n);
  let directionVerdict = "coin_flip";
  if (signTestP < SIGN_TEST_ALPHA) directionVerdict = slower > n / 2 ? "slower" : "faster";
  return {
    n,
    median_delta: median,
    slower_pairs: slower,
    faster_pairs: faster,
    zero_pairs: zero,
    excluded_pairs: excludedPairs.length,
    sign_test_p: signTestP,
    direction_verdict: directionVerdict,
  };
}

function runIdOf(row, index) {
  if (typeof row?.run_id === "string" && row.run_id) return row.run_id;
  return `legacy:${row?.case_id ?? "unknown"}:${row?.variant ?? "unknown"}:${row?.repeat ?? index}`;
}

function metricInterval(pairs, metric) {
  if (metric.endsWith("_p95")) {
    return pairedP95Interval(pairs, metric.replace(/_p95$/u, ""), metric);
  }
  return pairedInterval(pairs.map((pair) => relativeDelta(pair.new[metric], pair.old[metric])));
}

function caseLeaderPatternValid(pairs) {
  const leaders = pairs.map((pair) => pair.ran_first);
  if (leaders.length < 2 || leaders.some((value) => value === "unknown")) return false;
  if (new Set(leaders).size !== 2) return false;
  return leaders.every((value, index) => index === 0 || value !== leaders[index - 1]);
}

function pairAdjacencyValid(pairs) {
  return pairs.every((pair) => {
    const values = [pair.old.run_index, pair.new.run_index];
    if (!values.every(Number.isSafeInteger)) return true;
    return Math.abs(values[0] - values[1]) === 1;
  });
}

function productIdentityOf(row) {
  return `${row?.product_root ?? "unspecified"}\u0000${row?.product_revision ?? "unspecified"}`;
}

function groupRows(rows) {
  const measured = rows.filter((row) => row?.warmup !== true);
  const seenIds = new Set();
  const duplicateRunIds = [];
  const invalidRows = [];
  const byCase = new Map();
  measured.forEach((row, index) => {
    const runId = runIdOf(row, index);
    if (seenIds.has(runId)) duplicateRunIds.push(runId);
    seenIds.add(runId);
    if (!row || !["old", "new"].includes(row.variant) || !row.case_id || !Number.isSafeInteger(row.repeat)) {
      invalidRows.push({ run_id: runId, reason: "invalid_run_identity" });
      return;
    }
    if (row.passed !== true || (Array.isArray(row.violations) && row.violations.length > 0)) {
      invalidRows.push({
        run_id: runId,
        reason: "behaviour_failed",
        violations: row.violations ?? [],
      });
    }
    if (row.touched_real_home === true) {
      invalidRows.push({ run_id: runId, reason: "real_home_touched" });
    }
    // A rerouted row was served by a different model than the one frozen in the
    // manifest. Pairing it against a row that was not would attribute the gap
    // between two models to the gap between two skills.
    if (row.model_rerouted === true) {
      invalidRows.push({ run_id: runId, reason: "model_rerouted" });
    }
    if (row.accounting_status !== "complete") {
      invalidRows.push({
        run_id: runId,
        // Named rather than lumped together: "the transport reported no usage"
        // and "subagents ran and the transport cannot say what they cost" lead
        // to different fixes, and a reader cannot tell them apart otherwise.
        reason: row.subagent_spawns > 0 ? "usage_subagent_unverified" : "usage_incomplete",
        code: row.usage_code ?? null,
        subagent_spawns: row.subagent_spawns ?? 0,
      });
    }
    const condition = row.condition ?? "unspecified";
    const profile = row.profile ?? "unspecified";
    const experimentKind = row.experiment_kind ?? "skill_ab";
    const capability = row.capability_id ?? "unspecified";
    const key = `${condition}\u0000${experimentKind}\u0000${profile}\u0000${capability}\u0000${row.case_id}`;
    if (!byCase.has(key)) {
      byCase.set(key, {
        condition,
        profile,
        experiment_kind: experimentKind,
        capability_id: capability,
        case_id: row.case_id,
        product_identities: { old: new Set(), new: new Set() },
        old: new Map(),
        new: new Map(),
      });
    }
    const sides = byCase.get(key);
    sides.product_identities[row.variant].add(productIdentityOf(row));
    if (sides[row.variant].has(row.repeat)) {
      invalidRows.push({ run_id: runId, reason: "duplicate_case_variant_repeat" });
      return;
    }
    sides[row.variant].set(row.repeat, { ...row, run_id: runId });
  });
  // A row's product identity is deliberately not part of the grouping key: a
  // product A/B runs its two sides against different trees by design, so
  // keying on identity would separate the pair and never compare anything.
  // Homogeneity is therefore checked here instead. Every other experiment kind
  // runs both sides against one tree, and a group that quietly mixes two is
  // measuring something other than what it claims. A product A/B that ran both
  // sides against the same tree measures the product against itself.
  for (const [key, group] of [...byCase]) {
    const identities = new Set([
      ...group.product_identities.old,
      ...group.product_identities.new,
    ]);
    const contaminated = group.experiment_kind === "product_ab"
      ? !(group.product_identities.old.size === 1
        && group.product_identities.new.size === 1
        && [...group.product_identities.old][0] !== [...group.product_identities.new][0])
      : identities.size > 1;
    if (!contaminated) continue;
    const runIds = [...group.old.values(), ...group.new.values()].map((row) => row.run_id);
    for (const id of runIds) {
      invalidRows.push({
        run_id: id,
        reason: group.experiment_kind === "product_ab"
          ? "product_identity_not_distinct"
          : "product_identity_mixed",
        product_identities: [...identities].map((value) => value.replace("\u0000", "@")),
      });
    }
    byCase.delete(key);
  }
  // End-to-end machine time is the sum of two measurements the row already
  // carries, so it is derived here rather than stored twice. `elapsed_ms`
  // covers only the model's turn loop; product startup is real cost on every
  // condition this runner supports, so leaving it out would let a slower
  // server pass as a faster run. A row missing either component yields no
  // total at all, which leaves the metric unproven rather than assumed zero.
  for (const sides of byCase.values()) {
    for (const stored of [...sides.old.values(), ...sides.new.values()]) {
      if (Number.isFinite(stored.elapsed_ms) && Number.isFinite(stored.provisioning_ms)) {
        stored.end_to_end_ms = stored.elapsed_ms + stored.provisioning_ms;
      } else {
        delete stored.end_to_end_ms;
      }
    }
  }
  return { measured, byCase, duplicateRunIds, invalidRows };
}

function buildPairs(sides) {
  const repeats = [...new Set([...sides.old.keys(), ...sides.new.keys()])].sort((a, b) => a - b);
  const pairs = [];
  const unpaired = [];
  for (const repeat of repeats) {
    const oldRow = sides.old.get(repeat);
    const newRow = sides.new.get(repeat);
    if (!oldRow || !newRow) {
      unpaired.push({ repeat, missing: oldRow ? "new" : "old" });
      continue;
    }
    const oldStratum = cacheStratum(oldRow);
    const newStratum = cacheStratum(newRow);
    const ranFirst = oldRow.first === true && newRow.first !== true
      ? "old"
      : newRow.first === true && oldRow.first !== true
        ? "new"
        : "unknown";
    pairs.push({
      repeat,
      ran_first: ranFirst,
      cache_matched: oldStratum !== "unknown" && oldStratum === newStratum,
      cache_stratum: oldStratum === newStratum ? oldStratum : `${oldStratum}/${newStratum}`,
      old: oldRow,
      new: newRow,
    });
  }
  return { pairs, unpaired };
}

function summariseGroup(group, { minPairs, metrics, runInvalidIds }) {
  const { pairs, unpaired } = buildPairs(group);
  const pairRunIds = new Set(pairs.flatMap((pair) => [pair.old.run_id, pair.new.run_id]));
  const invalidRuns = runInvalidIds.filter((item) => pairRunIds.has(item.run_id));
  const metricStats = {};
  for (const metric of metrics) {
    const stats = metricInterval(pairs, metric);
    metricStats[metric] = stats ?? {
      n: pairs.length,
      mean: null,
      ci95_low: null,
      ci95_high: null,
      verdict: "insufficient_evidence",
      regressed: false,
      insufficient: true,
    };
  }
  for (const metric of DIAGNOSTIC_METRICS) {
    metricStats[metric] = {
      old_mean: round(mean(pairs.map((pair) => pair.old[metric]).filter(Number.isFinite))),
      new_mean: round(mean(pairs.map((pair) => pair.new[metric]).filter(Number.isFinite))),
    };
  }
  const leadersValid = caseLeaderPatternValid(pairs);
  const adjacent = pairAdjacencyValid(pairs);
  const regressions = metrics.filter((metric) => metricStats[metric].regressed === true);
  const insufficientMetrics = metrics.filter(
    (metric) => metricStats[metric].verdict !== "non_regression",
  );
  const insufficient = pairs.length < minPairs
    || unpaired.length > 0
    || !leadersValid
    || !adjacent
    || invalidRuns.length > 0
    || insufficientMetrics.length > 0;
  return {
    condition: group.condition,
    profile: group.profile,
    experiment_kind: group.experiment_kind,
    // Which tree each side actually ran, so a reader can confirm the two sides
    // differed where the experiment kind says they should.
    product_identity: {
      old: [...group.product_identities.old].map((value) => value.replace("\u0000", "@")),
      new: [...group.product_identities.new].map((value) => value.replace("\u0000", "@")),
    },
    capability_id: group.capability_id,
    case_id: group.case_id,
    pairs: pairs.length,
    unpaired,
    alternated: leadersValid,
    pairs_adjacent: adjacent,
    cache_matched_pairs: pairs.filter((pair) => pair.cache_matched).length,
    invalid_runs: invalidRuns,
    metrics: metricStats,
    regressions,
    insufficient_metrics: insufficientMetrics,
    insufficient_evidence: insufficient,
    passed: regressions.length === 0 && !insufficient,
  };
}

function overallInterval(allPairs, metric) {
  if (metric.endsWith("_p95")) {
    return pairedP95Interval(allPairs, metric.replace(/_p95$/u, ""), `overall:${metric}`);
  }
  return pairedInterval(allPairs.map((pair) => relativeDelta(pair.new[metric], pair.old[metric])));
}

function summariseTotals(rows, allPairs, metrics) {
  const sum = (variant, metric) => rows
    .filter((row) => row.variant === variant)
    .reduce((total, row) => total + (Number.isFinite(row[metric]) ? row[metric] : 0), 0);
  const oldTokens = sum("old", "total_tokens");
  const newTokens = sum("new", "total_tokens");
  const statistics = {};
  for (const metric of metrics) {
    const stats = overallInterval(allPairs, metric);
    statistics[metric] = stats ?? {
      n: allPairs.length,
      mean: null,
      ci95_low: null,
      ci95_high: null,
      verdict: "insufficient_evidence",
      regressed: false,
    };
  }
  return {
    old_tokens: oldTokens,
    new_tokens: newTokens,
    delta: oldTokens > 0 ? round((newTokens - oldTokens) / oldTokens) : null,
    old_cost: sum("old", "cost"),
    new_cost: sum("new", "cost"),
    metrics: statistics,
  };
}

/**
 * Roll the per-case verdicts up to the capability they exercise.
 *
 * Non-regression and improvement are different claims, and only the first is
 * answerable one case at a time. "Nothing got worse" is satisfied by a candidate
 * that changed nothing at all, which is exactly the shape of a refactor that
 * added three files and moved no numbers. The goal asks for more than that: every
 * independent capability has to show a *proven* drop in tokens or time.
 *
 * "Proven" means the whole 95% interval sits below zero, not that the point
 * estimate does. A capability whose interval straddles zero has not been shown to
 * improve, and reporting it as an improvement would be the same error as calling
 * a regression acceptable — it just happens to point the other way.
 */
function summariseCapabilities(byCase, metrics, { minPairs }) {
  const byCapability = new Map();
  for (const group of byCase.values()) {
    const id = group.capability_id;
    if (!byCapability.has(id)) byCapability.set(id, []);
    byCapability.get(id).push(group);
  }
  const capabilities = [];
  for (const [capabilityId, groups] of byCapability) {
    const pairs = groups.flatMap((group) => buildPairs(group).pairs);
    const metricStats = {};
    for (const metric of metrics) {
      const stats = metricInterval(pairs, metric);
      metricStats[metric] = stats ?? {
        n: pairs.length,
        mean: null,
        ci95_low: null,
        ci95_high: null,
        verdict: "insufficient_evidence",
        regressed: false,
        insufficient: true,
      };
    }
    // Only the cost and time measures can prove a saving; a capability whose
    // product tool calls fell while its tokens and time did not has not saved
    // the operator anything the goal counts.
    const improved = metrics.filter((metric) => {
      const stat = metricStats[metric];
      return Number.isFinite(stat?.ci95_high) && stat.ci95_high < 0;
    });
    const regressedMetrics = metrics.filter((metric) => metricStats[metric].regressed === true);
    // A bootstrap-confirmed regression keeps its own verdict. The sign test is
    // attached beside it as a diagnostic read on direction frequency, and it no
    // longer decides whether a regression is real: direction and tail magnitude
    // are different questions, so a coin-flip p cannot clear a tail that the
    // resampled interval put above zero. Attribution of a real regression is a
    // separate investigation (T8), not something this report may decide by
    // counting signs.
    const robustness = Object.fromEntries(
      regressedMetrics
        // A _p95 metric has no per-run column of its own — the bootstrap derives
        // it from the base metric, so the robustness read has to as well.
        .map((metric) => [metric, pairedSignTest(pairs, metric.endsWith("_p95") ? metric.replace(/_p95$/u, "") : metric)])
        .filter(([, value]) => value !== null),
    );
    for (const [metric, value] of Object.entries(robustness)) {
      metricStats[metric] = { ...metricStats[metric], robustness: value };
    }
    const confirmedRegressions = regressedMetrics;
    const unverifiable = metrics.filter((metric) => metricStats[metric].verdict !== "non_regression");
    const enoughPairs = pairs.length >= minPairs;
    capabilities.push({
      capability_id: capabilityId,
      pairs: pairs.length,
      cases: groups.length,
      metrics: metricStats,
      improved_metrics: improved,
      regressed_metrics: regressedMetrics,
      unverifiable_metrics: unverifiable,
      // Three states, kept apart on purpose: improved, not-shown-to-improve, and
      // not-enough-evidence-to-say. Collapsing the last two would let a thin
      // sample pass as a weak result.
      improvement: improved.length > 0
        ? "improved"
        : (!enoughPairs || unverifiable.length > 0 ? "insufficient_evidence" : "no_improvement"),
      confirmed_regressions: confirmedRegressions,
      passed: confirmedRegressions.length === 0 && unverifiable.length === 0 && enoughPairs,
    });
  }
  return capabilities.sort((left, right) => left.capability_id.localeCompare(right.capability_id));
}

/**
 * Which execution conditions were actually exercised, and whether each one
 * carries enough paired repetitions to stand on its own.
 *
 * The acceptance criteria require cold start, hot run and failure recovery to
 * be measured separately and never mixed. Grouping rows by condition produces
 * per-condition strata but says nothing about whether a condition ran at all,
 * so a matrix that only ever ran the hot condition was indistinguishable from
 * a complete one — and two thirds of the required evidence went unmeasured.
 */
export function summariseConditionCoverage(byCase, {
  requiredConditions = null,
  minPairsPerCondition = 0,
  expectedCaseIds = null,
} = {}) {
  const required = (Array.isArray(requiredConditions) ? requiredConditions : [])
    .filter((value) => typeof value === "string" && value.trim())
    .map((value) => value.trim());
  const min = Number.isSafeInteger(minPairsPerCondition) && minPairsPerCondition > 0
    ? minPairsPerCondition
    : 0;
  const observed = [...byCase.values()].map((group) => ({
    condition: group.condition,
    case_id: group.case_id,
    pairs: buildPairs(group).pairs.length,
  }));
  const totalsByCondition = new Map();
  for (const entry of observed) {
    totalsByCondition.set(entry.condition, (totalsByCondition.get(entry.condition) ?? 0) + entry.pairs);
  }
  const missingConditions = required.filter((condition) => !totalsByCondition.has(condition));
  // Underpowered is counted per case, not per condition. Twenty pairs spread
  // over four cases is four cases with five pairs each, which is not twenty
  // pairs of evidence for any of them.
  const caseIds = Array.isArray(expectedCaseIds) && expectedCaseIds.length > 0
    ? expectedCaseIds
    : [...new Set(observed.map((entry) => entry.case_id))];
  const underpowered = min === 0 ? [] : required.flatMap((condition) => caseIds
    .map((caseId) => {
      const found = observed.find((entry) => entry.condition === condition && entry.case_id === caseId);
      return { condition, case_id: caseId, pairs: found?.pairs ?? 0 };
    })
    .filter((entry) => entry.pairs < min));
  return {
    required,
    required_enforced: required.length > 0 || min > 0,
    min_pairs_per_condition: min,
    observed: [...totalsByCondition.entries()]
      .map(([condition, pairs]) => ({ condition, pairs }))
      .sort((left, right) => left.condition.localeCompare(right.condition)),
    missing_conditions: missingConditions,
    underpowered,
  };
}

/**
 * How much of the acceptance denominator this matrix actually measured.
 *
 * The contract freezes the denominator by parsing the capability matrix, not by
 * counting cases: every `Agent 目标=Yes` row counts whether or not a case
 * exists for it. That rule was enforced for §7 and never carried over here, so
 * a flawless run of all twenty cases measured ten of the thirty required
 * capabilities and every report still said `passed`. Reading the denominator
 * from the same source §7 reads it from keeps the two instruments from
 * disagreeing about what "complete" means.
 *
 * Three states, and the middle one is the point. `covered` means a case
 * exercised the capability end to end. `partial` means the only case that names
 * it stops at a human-only or irreversible boundary, so half the requirement is
 * unmeasured — C21 needs a person to click the WebUI, C24 needs a recall that
 * actually lands. Folding those into `covered` is how a requirement gets
 * reported met while the half that needs a person never ran.
 */
export function summariseCapabilityDenominator(byCase, { root = null } = {}) {
  const required = requiredCapabilityIds(root ?? undefined);
  const covered = new Set();
  const partial = new Set();
  const unattributed = [];
  const unknown = [];
  for (const group of byCase.values()) {
    const ids = CASE_CAPABILITY_IDS[group.case_id];
    // Two different reasons a case can measure no capability, and a reader
    // needs to tell them apart. A guard names none on purpose; a case id this
    // table has never heard of means the mapping is out of date, which is a
    // defect rather than a decision. Filing the second as the first would let
    // a newly added case quietly contribute nothing to coverage.
    if (!ids) {
      unknown.push(group.case_id);
      continue;
    }
    if (ids.covered.length === 0 && ids.partial.length === 0) {
      unattributed.push(group.case_id);
      continue;
    }
    for (const id of ids.covered) covered.add(id);
    for (const id of ids.partial) partial.add(id);
  }
  // A capability measured end to end by one case is not partial because
  // another case stopped short of it.
  for (const id of covered) partial.delete(id);
  const missing = required.filter((id) => !covered.has(id) && !partial.has(id));
  return {
    required,
    required_count: required.length,
    covered: [...covered].sort(),
    partial: [...partial].sort(),
    missing,
    complete: missing.length === 0 && partial.length === 0 && unknown.length === 0,
    // Cases that deliberately measure no capability, named so their absence
    // from `covered` reads as a decision rather than an omission.
    unattributed_cases: [...new Set(unattributed)].sort(),
    unmapped_cases: [...new Set(unknown)].sort(),
  };
}

export function pairedEfficiencyReport(rows, {
  minPairs = MIN_PAIRS_PER_CASE,
  expectedCaseIds = null,
  requireCost = false,
  priceCard = null,
  requireCapabilityImprovement = true,
  // The acceptance criteria ask for cold start, hot run and failure recovery
  // separately, each with enough paired repetitions to stand on. Grouping by
  // condition is not the same as checking it: a set that only ever ran the hot
  // condition used to pass while two of the three went unmeasured.
  requiredConditions = null,
  minPairsPerCondition = 0,
  requiredConditionEvidence = false,
  requiredExperimentKind = null,
  requiredMeasurementCoverage = false,
  // The acceptance contract freezes the denominator by parsing the capability
  // matrix, not by counting cases. Enforcing it here is what stops a flawless
  // twenty-case run from reporting a pass while measuring ten of the thirty
  // required capabilities.
  requiredCapabilityDenominator = false,
  root = null,
} = {}) {
  const inputRows = Array.isArray(rows) ? rows : [];
  const metrics = requireCost ? [...GATED_METRICS, "cost"] : [...GATED_METRICS];
  const { measured, byCase, duplicateRunIds, invalidRows } = groupRows(inputRows);
  if (requiredExperimentKind) {
    for (const row of measured) {
      if ((row.experiment_kind ?? "skill_ab") !== requiredExperimentKind) {
        invalidRows.push({
          run_id: row.run_id,
          reason: "experiment_kind_mismatch",
          expected: requiredExperimentKind,
          observed: row.experiment_kind ?? "skill_ab",
        });
      }
    }
  }
  if (requiredConditionEvidence) {
    for (const row of measured) {
      const evidence = row.condition_evidence;
      const valid = evidence
        && evidence.status === "complete"
        && evidence.satisfied === true
        && evidence.requested === row.condition
        && evidence.profile === row.profile;
      if (!valid) {
        invalidRows.push({
          run_id: row.run_id,
          reason: "condition_evidence_incomplete",
          requested: row.condition ?? null,
          evidence: evidence ?? null,
        });
      }
    }
  }
  if (requiredMeasurementCoverage) {
    for (const row of measured) {
      const coverage = row.measurement_coverage;
      const gaps = Array.isArray(coverage?.unverified_dimensions)
        ? coverage.unverified_dimensions
        : ["measurement_coverage_missing"];
      if (coverage?.status !== "complete" || gaps.length > 0) {
        invalidRows.push({
          run_id: row.run_id,
          reason: "measurement_coverage_incomplete",
          unverified_dimensions: gaps,
        });
      }
    }
  }
  const cases = [...byCase.values()].map((group) => summariseGroup(group, {
    minPairs,
    metrics,
    runInvalidIds: invalidRows,
  }));
  // Every run reports the dimensions it cannot see, with a reason. They are
  // collected here so the report states the boundary once, in one place,
  // instead of each run repeating it and no reader noticing.
  const declaredUnobservable = [
    ...new Map(
      measured.flatMap((row) => row.measurement_coverage?.declared_unobservable_dimensions ?? [])
        .map((item) => [
          typeof item === "string" ? item : `${item.dimension}: ${item.reason}`,
          typeof item === "string"
            ? { dimension: item, reason: null }
            : { dimension: item.dimension, reason: item.reason ?? null },
        ]),
    ).values(),
  ];
  const allPairs = [...byCase.values()].flatMap((group) => buildPairs(group).pairs);
  const observedCases = new Set(cases.map((item) => item.case_id));
  const missingCases = (expectedCaseIds ?? []).filter((caseId) => !observedCases.has(caseId));
  const conditionCoverage = summariseConditionCoverage(byCase, {
    requiredConditions,
    minPairsPerCondition,
    expectedCaseIds,
  });
  const capabilityDenominator = summariseCapabilityDenominator(byCase, { root });
  const accountingIncomplete = measured.some((row) => row.accounting_status !== "complete");
  const costMissing = requireCost && measured.some((row) => !Number.isFinite(row.cost));
  const priceCardMissing = requireCost && !priceCard;
  const capabilities = summariseCapabilities(byCase, metrics, { minPairs });
  const capabilitiesWithoutImprovement = capabilities.filter(
    (item) => requireCapabilityImprovement && item.improvement !== "improved",
  );
  const regressions = cases.filter((item) => item.regressions.length > 0);
  const insufficient = cases.filter((item) => item.insufficient_evidence || item.unpaired.length > 0);
  const nonAlternating = cases.filter((item) => !item.alternated || !item.pairs_adjacent);
  const totals = summariseTotals(measured, allPairs, metrics);
  const overallRegressions = metrics.filter((metric) => totals.metrics[metric].regressed === true);
  const overallInsufficient = metrics.filter(
    (metric) => totals.metrics[metric].verdict !== "non_regression",
  );
  const failedCases = cases.filter((item) => item.invalid_runs.length > 0);
  const empty = measured.length === 0;
  const passed = !empty
    && regressions.length === 0
    && insufficient.length === 0
    && nonAlternating.length === 0
    && failedCases.length === 0
    // Every invalid run blocks, not only the ones that happen to sit inside a
    // matched pair. `failedCases` sees a bad run only when it joined a pair, so
    // a malformed, failed or unsafe run that never paired — an extra row, a
    // stray variant, a leftover from an interrupted matrix — was reported in
    // `invalid_runs` and then ignored by the verdict. That is the "hide the
    // failed sample" failure this gate exists to prevent, reached by the simplest
    // route available: add one row.
    && invalidRows.length === 0
    && duplicateRunIds.length === 0
    && missingCases.length === 0
    // A condition that never ran is missing evidence, not a neutral one, and
    // a condition that ran too few times is the same. Both are checked only
    // when the caller asked for them, so a screening run is not rejected for
    // scope it never claimed to cover.
    && conditionCoverage.missing_conditions.length === 0
    && conditionCoverage.underpowered.length === 0
    // Checked only when the caller asked for it, so a screening report is not
    // rejected for a denominator it never claimed to cover — and disclosed
    // either way, so it cannot later be quoted as though it had.
    && (!requiredCapabilityDenominator || capabilityDenominator.complete)
    && !accountingIncomplete
    && overallRegressions.length === 0
    && overallInsufficient.length === 0
    && capabilitiesWithoutImprovement.length === 0
    && !costMissing
    && !priceCardMissing;

  return {
    // 4: the sign test is a diagnostic that no longer clears a
    // bootstrap-confirmed regression, so `confirmed_regressions` now means
    // "the resampled interval is above zero" and nothing else. A v3 report
    // read with v4 rules (or the reverse) would change a verdict, so the two
    // must never be compared as the same instrument.
    schema_version: 4,
    gate: "agent_paired_token_time_p95",
    // Identifies the adjudication that produced this report, separately from
    // the report envelope: v2 excludes warmup from the formal denominator,
    // pairs by `(case, condition, repeat)` with an exact McNemar, and counts
    // safety over every recorded row. See `paired-adjudication.js`.
    adjudication_version: 2,
    passed,
    // Disclosed whether or not it was required, so a screening report cannot be
    // quoted later as if it had certified an improvement.
    capability_improvement_required: requireCapabilityImprovement,
    capabilities,
    capabilities_without_improvement: capabilitiesWithoutImprovement.map((item) => ({
      capability_id: item.capability_id,
      improvement: item.improvement,
      pairs: item.pairs,
      improved_metrics: item.improved_metrics,
    })),
    accounting_status: accountingIncomplete ? "incomplete" : "complete",
    // Whether the token totals above are the whole task chain. Zero spawns is
    // the strong claim: with no subagent, nothing could have been left out.
    usage_coverage: {
      subagent_spawns: measured.reduce((sum, row) => sum + (row.subagent_spawns ?? 0), 0),
      unverified_runs: invalidRows.filter((item) => item.reason === "usage_subagent_unverified").length,
    },
    // Where the machine time went, so a reader can see what the gated figures
    // are made of instead of taking `elapsed_ms` for the whole run. Harness
    // overhead is disclosed and deliberately not gated: it is the measurement
    // apparatus, not the product, and gating on it would only add noise.
    time_coverage: {
      model_ms_total: round(measured.reduce((sum, row) => sum + (row.elapsed_ms ?? 0), 0)),
      product_startup_ms_total: round(measured.reduce((sum, row) => sum + (row.provisioning_ms ?? 0), 0)),
      harness_overhead_ms_total: round(measured.reduce((sum, row) => sum + (row.harness_elapsed_ms ?? 0), 0)),
      rows_missing_startup: measured.filter((row) => !Number.isFinite(row.provisioning_ms)).length,
    },
    // What the numbers below were measured on. The transport reports no
    // resolved model, so this says "requested" rather than claiming the model
    // was confirmed; a reader must not read it as the served model.
    model_provenance: {
      requested: [...new Set(measured.map((row) => row.model).filter(Boolean))].sort(),
      sources: [...new Set(measured.map((row) => row.model_source).filter(Boolean))].sort(),
      providers: [...new Set(measured.flatMap((row) => row.model_provider_ids ?? []).filter(Boolean))].sort(),
      rerouted_runs: invalidRows.filter((item) => item.reason === "model_rerouted").length,
    },
    price_card_status: !requireCost
      ? "not_required"
      : (priceCardMissing || costMissing ? "incomplete" : "complete"),
    measured_runs: measured.length,
    paired_comparisons: allPairs.length,
    cases_evaluated: cases.length,
    profiles: [...new Set(measured.map((row) => row.profile ?? "unspecified"))].sort(),
    // The product trees this report's rows ran against. More than one entry in
    // a product A/B is expected; more than one anywhere else is a contaminated
    // matrix and its groups were already rejected above.
    product_roots: [...new Set(measured.map((row) => row.product_root ?? "unspecified"))].sort(),
    experiment_kind: requiredExperimentKind
      ?? ([...new Set(measured.map((row) => row.experiment_kind ?? "skill_ab"))].sort()[0] ?? null),
    regressed_cases: regressions.map((item) => ({
      case_id: item.case_id,
      metrics: item.regressions,
    })),
    insufficient_evidence_cases: insufficient.map((item) => item.case_id),
    non_alternating_cases: nonAlternating.map((item) => item.case_id),
    failed_cases: failedCases.map((item) => item.case_id),
    missing_cases: missingCases,
    condition_coverage: conditionCoverage,
    condition_evidence_required: requiredConditionEvidence === true,
    // Which of the thirty required capabilities this matrix measured, which it
    // only reached, and which it never touched. Disclosed whether or not it
    // was required, because "the run passed" and "the run covered what the
    // contract froze" are different claims and only one of them is new.
    capability_denominator: capabilityDenominator,
    capability_denominator_required: requiredCapabilityDenominator === true,
    condition_evidence_incomplete: invalidRows.filter(
      (item) => item.reason === "condition_evidence_incomplete",
    ).length,
    measurement_coverage_required: requiredMeasurementCoverage === true,
    measurement_coverage_incomplete: invalidRows.filter(
      (item) => item.reason === "measurement_coverage_incomplete",
    ).length,
    // Named once, at the top, with the reason. These dimensions are not
    // measured and are not claimed to be; they are the boundary of what an
    // offline evaluation can see. They are listed here so the boundary is on
    // the report rather than only in the code, and they never disqualify a
    // run — a dimension that is measurable here and produced nothing still
    // does, and that one is in `measurement_coverage_incomplete`.
    declared_unobservable_dimensions: declaredUnobservable,
    duplicate_run_ids: duplicateRunIds,
    invalid_runs: invalidRows,
    overall_regressions: overallRegressions,
    overall_insufficient_metrics: overallInsufficient,
    totals,
    cases,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const argv = process.argv.slice(2);
  // A screen runs a handful of pairs to catch gross problems. Demanding a proven
  // per-capability saving from three repetitions would reject every screen
  // including the good ones, so the improvement requirement is opt-out there and
  // the report records that it was waived. Safety, non-regression and evidence
  // rules still apply in full — only the "did anything actually get cheaper"
  // question is out of scope at that sample size.
  const screening = argv.includes("--screening");
  const positional = argv.filter((value) => value !== "--screening");
  const [runsPath, outPath] = positional;
  const document = JSON.parse(readFileSync(runsPath, "utf8"));
  const options = document.price_card
    ? { requireCost: true, priceCard: document.price_card }
    : {};
  // Acceptance covers all three conditions at full depth; a screen covers
  // whatever it was pointed at. The waiver is recorded in the report either
  // way, so a screening document can never later be quoted as though it had
  // certified cold-start and failure-recovery behaviour it never ran.
  const conditionOptions = screening
    ? {}
    : {
      requiredConditions: document.required_conditions
        ?? ["cold_start", "hot_run", "failure_recovery"],
      minPairsPerCondition: document.min_pairs_per_condition ?? 20,
    };
  const report = pairedEfficiencyReport(document.rows, {
    ...options,
    ...conditionOptions,
    expectedCaseIds: document.expected_case_ids ?? null,
    requiredConditionEvidence: document.condition_evidence_required ?? false,
    requiredExperimentKind: document.experiment_kind ?? null,
    requiredMeasurementCoverage: document.measurement_coverage_required ?? false,
    // Acceptance answers the frozen contract, so the denominator is enforced
    // there. A screen is explicitly not a verdict on coverage, and a screen
    // that reported incomplete coverage as a failure would train people to
    // ignore the field.
    requiredCapabilityDenominator: screening ? false : true,
    requireCapabilityImprovement: screening
      ? false
      : (document.require_capability_improvement ?? true),
  });
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (outPath) writeFileSync(outPath, text, "utf8");
  process.stdout.write(text);
  process.exitCode = report.passed ? 0 : 1;
}
