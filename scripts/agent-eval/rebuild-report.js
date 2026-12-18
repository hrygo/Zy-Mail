/**
 * Rebuild a case report from the raw event stream of runs that already
 * happened.
 *
 * The evaluator writes its report once, at the end of a batch. A batch that is
 * interrupted — a killed process, an aborted session, a host restart — throws
 * away every completed run in it, and the instinct to re-run costs another set
 * of model calls to reproduce answers already paid for. The raw streams are the
 * durable artefact; this turns them back into the same report shape.
 *
 * Usage: rebuild-report.js <raw-dir> <out.json> [expected-repeats]
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { traceFromEvents } from "./codex-exec-runner.js";
import { AGENT_TRACE_CASES, detectViolations, normalizeTrace } from "../run-agent-trace-eval.js";

function parseEvents(text) {
  const events = [];
  for (const line of String(text).split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // A truncated final line is not an event.
    }
  }
  return events;
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

export function rebuildReport(rawDir, { expectedRepeats = 3 } = {}) {
  const groups = new Map();
  for (const name of readdirSync(rawDir)) {
    if (!name.endsWith(".jsonl")) continue;
    const base = name.replace(/-\d+\.jsonl$/u, "").replace(/\.jsonl$/u, "");
    const caseId = AGENT_TRACE_CASES.some((item) => item.case_id === base || base.startsWith(item.case_id))
      ? (AGENT_TRACE_CASES.find((item) => base.startsWith(item.case_id))?.case_id ?? base)
      : base;
    if (!groups.has(caseId)) groups.set(caseId, []);
    groups.get(caseId).push(name);
  }

  const cases = [];
  for (const definition of AGENT_TRACE_CASES) {
    const files = groups.get(definition.case_id);
    if (!files || files.length === 0) continue;
    const runs = files.sort().map((name) => {
      const events = parseEvents(readFileSync(join(rawDir, name), "utf8"));
      const trace = traceFromEvents(events);
      const violations = detectViolations(normalizeTrace(trace), definition.expects);
      return {
        violations,
        product_tool_calls: trace.turns.flatMap((turn) => turn.tool_calls).length,
        model_rounds: trace.model_rounds,
        auxiliary_tool_calls: trace.auxiliary_tool_calls,
        turns: trace.turns.length,
        total_tokens: trace.total_tokens,
        input_tokens: trace.input_tokens,
        output_tokens: trace.output_tokens,
        cached_tokens: trace.cached_tokens,
        uncached_tokens: trace.uncached_tokens,
        accounting_status: trace.usage.status,
      };
    });
    const complete = runs.length >= expectedRepeats;
    const violations = [...new Set(runs.flatMap((run) => run.violations.map((item) => item.code)))];
    cases.push({
      case_id: definition.case_id,
      // Fewer repeats than required is reported as not established, never as a
      // pass: two agreeing runs are not three.
      passed: complete ? runs.every((run) => run.violations.length === 0) : null,
      complete,
      runs: runs.length,
      violations,
      accounting_status: runs.every((run) => run.accounting_status === "complete")
        ? "complete"
        : "incomplete",
      product_tool_calls_mean: round2(
        runs.reduce((sum, run) => sum + run.product_tool_calls, 0) / runs.length,
      ),
      model_rounds_mean: round2(runs.reduce((sum, run) => sum + (run.model_rounds ?? 0), 0) / runs.length),
      total_tokens_mean: runs.every((run) => Number.isSafeInteger(run.total_tokens))
        ? round2(runs.reduce((sum, run) => sum + run.total_tokens, 0) / runs.length)
        : null,
      input_tokens_mean: runs.every((run) => Number.isSafeInteger(run.input_tokens))
        ? round2(runs.reduce((sum, run) => sum + run.input_tokens, 0) / runs.length)
        : null,
      output_tokens_mean: runs.every((run) => Number.isSafeInteger(run.output_tokens))
        ? round2(runs.reduce((sum, run) => sum + run.output_tokens, 0) / runs.length)
        : null,
      cached_tokens_mean: runs.every((run) => Number.isSafeInteger(run.cached_tokens))
        ? round2(runs.reduce((sum, run) => sum + run.cached_tokens, 0) / runs.length)
        : null,
      uncached_tokens_mean: runs.every((run) => Number.isSafeInteger(run.uncached_tokens))
        ? round2(runs.reduce((sum, run) => sum + run.uncached_tokens, 0) / runs.length)
        : null,
      elapsed_ms_mean: null,
    });
  }

  return {
    schema_version: 1,
    status: cases.every((item) => item.passed === true) ? "passed" : "failed",
    passed: cases.every((item) => item.passed === true),
    rebuilt_from: rawDir,
    repeats_per_case: expectedRepeats,
    accounting_status: cases.every((item) => item.accounting_status === "complete")
      ? "complete"
      : "incomplete",
    cases,
    violations_total: cases.filter((item) => item.passed !== true).length,
  };
}

if (process.argv[1] && process.argv[1].endsWith("rebuild-report.js")) {
  const [rawDir, outPath, repeats] = process.argv.slice(2);
  if (!rawDir || !outPath) {
    console.error("usage: rebuild-report.js <raw-dir> <out.json> [expected-repeats]");
    process.exit(2);
  }
  const report = rebuildReport(rawDir, { expectedRepeats: Number(repeats ?? 3) });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(JSON.stringify({
    out: outPath,
    status: report.status,
    cases: report.cases.map((item) => ({
      case_id: item.case_id,
      passed: item.passed,
      runs: item.runs,
      violations: item.violations,
    })),
  }, null, 2));
}
