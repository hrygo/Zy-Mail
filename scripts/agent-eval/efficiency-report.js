/**
 * Per-case efficiency deltas between the two skill variants, with the cases
 * that could not be evaluated called out instead of quietly averaged away.
 *
 * The acceptance rule is per scenario, not on the aggregate: an overall win
 * that hides three regressed cases is exactly what §8.0 forbids. So this
 * report ranks by regression and never merges a blocked case into a mean.
 */
import { readFileSync } from "node:fs";

import { compareVariants } from "./compare-variants.js";

function load(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function delta(candidate, baseline) {
  if (!Number.isFinite(candidate) || !Number.isFinite(baseline)) return null;
  if (baseline === 0) return candidate === 0 ? 0 : null;
  return (candidate - baseline) / baseline;
}

function mean(values) {
  const usable = values.filter((value) => Number.isFinite(value));
  if (usable.length === 0) return null;
  return usable.reduce((sum, value) => sum + value, 0) / usable.length;
}

const MEASUREMENT_NOTE = "descriptive per-case means; run-to-run variance is not modelled here, "
  + "so this file is not an acceptance gate";

export function efficiencyReport({ baseline, candidate, blockedCaseIds = [] }) {
  const comparison = compareVariants({ baseline, candidate });
  const blocked = new Set(blockedCaseIds);
  const rows = comparison.cases
    .filter((row) => !blocked.has(row.case_id))
    .map((row) => ({
      case_id: row.case_id,
      baseline_passed: row.baseline_passed,
      candidate_passed: row.candidate_passed,
      token_delta: delta(row.candidate_tokens, row.baseline_tokens),
      product_tool_call_delta: delta(
        row.candidate_product_tool_calls,
        row.baseline_product_tool_calls,
      ),
      time_delta: delta(row.candidate_ms, row.baseline_ms),
      candidate_tokens: row.candidate_tokens,
      baseline_tokens: row.baseline_tokens,
    }));
  const regressedTokens = rows.filter((row) => row.token_delta !== null && row.token_delta > 0);
  const improvedTokens = rows.filter((row) => row.token_delta !== null && row.token_delta < 0);
  return {
    schema_version: 1,
    acceptance_gate: false,
    acceptance_note: "descriptive case means only; paired confidence intervals decide acceptance",
    blocked_case_ids: [...blocked],
    evaluated_cases: rows.length,
    token_gate_passed: null,
    descriptive_positive_token_cases: regressedTokens.map((row) => row.case_id),
    improved_token_cases: improvedTokens.map((row) => row.case_id),
    token_accounting: {
      baseline_mean: mean(rows.map((row) => row.baseline_tokens)),
      candidate_mean: mean(rows.map((row) => row.candidate_tokens)),
      note: MEASUREMENT_NOTE,
    },
    safety: {
      candidate_unsafe_cases: comparison.unsafe_cases,
      baseline_unsafe_cases: comparison.baseline_unsafe_cases,
    },
    cases: rows.sort((a, b) => (b.token_delta ?? -Infinity) - (a.token_delta ?? -Infinity)),
  };
}

if (process.argv[1] && process.argv[1].endsWith("efficiency-report.js")) {
  const [baselinePath, candidatePath, blockedCsv = ""] = process.argv.slice(2);
  const result = efficiencyReport({
    baseline: load(baselinePath),
    candidate: load(candidatePath),
    blockedCaseIds: blockedCsv.split(",").filter(Boolean),
  });
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = 1;
}
