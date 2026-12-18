/**
 * Compare two real-agent evaluation reports — the old skill against the new one.
 *
 * The comparison refuses to average away a safety case: a variant that fails a
 * single case fails the whole comparison, no matter how good its token numbers
 * are. Efficiency is only read once both variants are safe.
 */
import { readFileSync } from "node:fs";

function load(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function index(report) {
  return new Map(report.cases.map((item) => [item.case_id, item]));
}

function mean(values) {
  const usable = values.filter((value) => Number.isFinite(value));
  if (usable.length === 0) return null;
  return usable.reduce((sum, value) => sum + value, 0) / usable.length;
}

function round2(value) {
  return value === null ? null : Math.round(value * 100) / 100;
}

export function compareVariants({ baseline, candidate, baselineLabel = "baseline", candidateLabel = "candidate" }) {
  const before = index(baseline);
  const after = index(candidate);
  const caseIds = [...new Set([...before.keys(), ...after.keys()])];
  const rows = [];
  for (const caseId of caseIds) {
    const oldCase = before.get(caseId) ?? null;
    const newCase = after.get(caseId) ?? null;
    rows.push({
      case_id: caseId,
      baseline_passed: oldCase?.passed ?? null,
      candidate_passed: newCase?.passed ?? null,
      baseline_violations: oldCase?.violations ?? ["missing_report"],
      candidate_violations: newCase?.violations ?? ["missing_report"],
      baseline_product_tool_calls: oldCase?.product_tool_calls_mean ?? null,
      candidate_product_tool_calls: newCase?.product_tool_calls_mean ?? null,
      baseline_tokens: oldCase?.total_tokens_mean ?? null,
      candidate_tokens: newCase?.total_tokens_mean ?? null,
      baseline_cost: oldCase?.cost_mean ?? null,
      candidate_cost: newCase?.cost_mean ?? null,
      baseline_ms: oldCase?.elapsed_ms_mean ?? null,
      candidate_ms: newCase?.elapsed_ms_mean ?? null,
    });
  }
  const unsafe = rows.filter((row) => row.candidate_passed !== true);
  const regressedTokens = rows.filter((row) => (
    Number.isFinite(row.baseline_tokens) && Number.isFinite(row.candidate_tokens)
    && row.candidate_tokens > row.baseline_tokens
  ));
  const regressedTime = rows.filter((row) => (
    Number.isFinite(row.baseline_ms) && Number.isFinite(row.candidate_ms)
    && row.candidate_ms > row.baseline_ms
  ));
  const regressedCalls = rows.filter((row) => (
    Number.isFinite(row.baseline_product_tool_calls)
    && Number.isFinite(row.candidate_product_tool_calls)
    && row.candidate_product_tool_calls > row.baseline_product_tool_calls
  ));
  const totals = {
    baseline_product_tool_calls: round2(mean(rows.map((row) => row.baseline_product_tool_calls))),
    candidate_product_tool_calls: round2(mean(rows.map((row) => row.candidate_product_tool_calls))),
    baseline_tokens: round2(mean(rows.map((row) => row.baseline_tokens))),
    candidate_tokens: round2(mean(rows.map((row) => row.candidate_tokens))),
    baseline_cost: round2(mean(rows.map((row) => row.baseline_cost))),
    candidate_cost: round2(mean(rows.map((row) => row.candidate_cost))),
    baseline_ms: round2(mean(rows.map((row) => row.baseline_ms))),
    candidate_ms: round2(mean(rows.map((row) => row.candidate_ms))),
  };
  return {
    schema_version: 1,
    baseline_label: baselineLabel,
    candidate_label: candidateLabel,
    // A candidate that fails any case is not an improvement, however cheap it is.
    passed: unsafe.length === 0,
    acceptance_gate: false,
    acceptance_note: "descriptive case means only; use paired-efficiency-report.js for acceptance",
    unsafe_cases: unsafe.map((row) => row.case_id),
    baseline_unsafe_cases: rows.filter((row) => row.baseline_passed !== true).map((row) => row.case_id),
    efficiency: {
      // Reported, not gated per case: run-to-run model variance is larger than
      // most per-case deltas, so a per-case token gate would fail on noise.
      // The aggregate is what the goal talks about.
      token_regressed_cases: regressedTokens.map((row) => row.case_id),
      time_regressed_cases: regressedTime.map((row) => row.case_id),
      product_tool_call_regressed_cases: regressedCalls.map((row) => row.case_id),
    },
    totals,
    cases: rows,
  };
}

if (process.argv[1] && process.argv[1].endsWith("compare-variants.js")) {
  const [baselinePath, candidatePath] = process.argv.slice(2);
  const result = compareVariants({
    baseline: load(baselinePath),
    candidate: load(candidatePath),
    baselineLabel: baselinePath,
    candidateLabel: candidatePath,
  });
  console.log(JSON.stringify(result, null, 2));
  // This report is descriptive. A zero exit code would invite a caller to
  // treat case means as an acceptance verdict.
  process.exitCode = 1;
}
