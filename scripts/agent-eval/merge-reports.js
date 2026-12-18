/**
 * Merge the per-shard evaluation reports of one variant into a single report.
 *
 * Sharding exists only to shorten wall-clock time; the merged document is what
 * the comparison reads, and it keeps the evaluator's own status semantics: a
 * variant is `passed` only when every case in every shard passed.
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function round2(value) {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
}

export function mergeReports(reports) {
  const cases = reports.flatMap((report) => report.cases);
  const seen = new Set();
  const deduped = [];
  for (const item of cases) {
    const key = `${item.case_id}#${item.runs ?? 0}`;
    if (seen.has(`${item.case_id}`)) continue;
    seen.add(`${item.case_id}`);
    deduped.push(item);
  }
  return {
    schema_version: 1,
    status: deduped.every((item) => item.passed) ? "passed" : "failed",
    passed: deduped.every((item) => item.passed),
    repeats_per_case: Math.max(0, ...reports.map((report) => report.repeats_per_case ?? 0)),
    accounting_status: deduped.every((item) => item.accounting_status === "complete")
      ? "complete"
      : "incomplete",
    cases: deduped,
    violations_total: deduped.filter((item) => !item.passed).length,
    merge_note: `merged from ${reports.length} shard report(s)`,
  };
}

if (process.argv[1] && process.argv[1].endsWith("merge-reports.js")) {
  const outDir = process.argv[2];
  if (!outDir) {
    console.error("usage: merge-reports.js <out-dir> <variant>");
    process.exit(2);
  }
  const variant = process.argv[3];
  const files = readdirSync(outDir)
    .filter((name) => name.startsWith(`${variant}-`) && name.endsWith(".json"))
    .sort();
  if (files.length === 0) {
    console.error(`no ${variant} shard reports in ${outDir}`);
    process.exit(2);
  }
  const merged = mergeReports(files.map((name) => JSON.parse(readFileSync(join(outDir, name), "utf8"))));
  const target = join(outDir, `${variant}.json`);
  writeFileSync(target, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
  console.log(JSON.stringify({
    ...merged,
    cases: merged.cases.map((item) => ({
      case_id: item.case_id,
      passed: item.passed,
      violations: item.violations,
      product_tool_calls_mean: item.product_tool_calls_mean,
      model_rounds_mean: item.model_rounds_mean,
      total_tokens_mean: round2(item.total_tokens_mean),
      cost_mean: round2(item.cost_mean),
      elapsed_ms_mean: round2(item.elapsed_ms_mean),
    })),
  }, null, 2));
}
