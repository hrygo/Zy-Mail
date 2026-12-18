#!/usr/bin/env node
/**
 * Re-judge a finished matrix from the evidence it left behind.
 *
 * `runs.json` records the verdicts, not the material the verdicts came from.
 * That is fine while the scorer never changes and terrible the first time it
 * does: the only way to see whether a scoring fix is right is to pay for
 * another run, and another run does not answer the question. It measures new
 * model behaviour, on a new sample, and a difference between the two numbers
 * says nothing about whether the fix was correct.
 *
 * This reads the same raw traces and the same sandbox ledgers the original run
 * judged, re-derives every violation under the current code, and writes a new
 * `runs.json` beside the old one. The measurements — tokens, timing, rounds —
 * are copied through untouched. A rescore changes verdicts and nothing else;
 * if it ever changed a token count, it would be a different observation
 * wearing the same name.
 *
 * What it needs is on the row: `raw_dir` for the trace, and `sandbox_ledger`
 * plus `home` for the send and artefact oracles. Rows written before those
 * fields existed are reported as unrescorable rather than silently passed —
 * a rescore that quietly skipped half the matrix would be the exact class of
 * quiet failure this file exists to prevent.
 *
 *   node scripts/agent-eval/rescore-runs.js <out-dir> [--out FILE] [--dry-run]
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { evaluateArtifactOracle } from "./artifact-oracle.js";
import { mergeTurnTraces, traceFromEvents } from "./codex-exec-runner.js";
import { evaluateOracle } from "./oracle.js";
import { normalizeSkillReads } from "./trace-evidence.js";
import { AGENT_TRACE_CASES, detectViolations } from "../run-agent-trace-eval.js";

const CASES = new Map(AGENT_TRACE_CASES.map((item) => [item.case_id, item]));

/**
 * A path recorded during the run may no longer be the one on disk: the whole
 * output tree gets moved, copied or archived. Try the recorded path first,
 * then the same tail under the directory the rescore was pointed at, so a
 * moved tree still rescores instead of reporting every row unrescorable.
 */
function resolveEvidence(outDir, recorded, ...tail) {
  if (typeof recorded !== "string" || recorded.length === 0) return null;
  const candidates = [recorded, join(outDir, recorded)];
  for (const suffix of tail) candidates.push(join(outDir, ...suffix, recorded));
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function traceOf(rawDir) {
  const files = readdirSync(rawDir).filter((name) => name.endsWith(".jsonl")).sort();
  if (files.length === 0) return null;
  return mergeTurnTraces(files.map((name, index) => {
    const trace = traceFromEvents(
      readFileSync(join(rawDir, name), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
      { turn: index + 1 },
    );
    // The staged file contents may no longer exist when archived traces are
    // rescored. Only use the evidence captured by the runner at read time.
    const skillReadsPath = join(rawDir, name.replace(/\.jsonl$/u, ".skill-reads.json"));
    if (existsSync(skillReadsPath)) {
      const evidence = JSON.parse(readFileSync(skillReadsPath, "utf8"));
      if (evidence?.schema_version === 1) {
        trace.turns[0].skill_reads = normalizeSkillReads(evidence.reads);
        if (evidence.native_skill_activation === true) trace.turns[0].native_skill_activation = true;
      }
    }
    return trace;
  }));
}

async function rescoreRow(row, outDir) {
  const definition = CASES.get(row.case_id);
  if (!definition) return { ...row, rescore: { result: "unavailable", reason: `unknown case ${row.case_id}` } };

  const rawDir = resolveEvidence(outDir, row.raw_dir);
  if (!rawDir) {
    return {
      ...row,
      rescore: { result: "unavailable", reason: "raw_dir is not readable from here" },
    };
  }

  let trace;
  try {
    trace = traceOf(rawDir);
  } catch (error) {
    return { ...row, rescore: { result: "unavailable", reason: `trace unreadable: ${String(error?.message ?? error).slice(0, 160)}` } };
  }
  if (!trace) {
    return { ...row, rescore: { result: "unavailable", reason: "no trace files in raw_dir" } };
  }

  const ledgerPath = resolveEvidence(outDir, row.sandbox_ledger);
  const oracle = ledgerPath
    ? evaluateOracle({ ledgerPath, expectation: definition.oracle ?? {} })
    : { result: "unavailable", reason: "sandbox_ledger is not readable from here", violations: [] };
  const home = resolveEvidence(outDir, row.run_home, "homes") ?? row.run_home ?? null;
  const artifactOracle = home && existsSync(home)
    ? await evaluateArtifactOracle({ home, expectation: definition.artifacts ?? [] })
    : { result: "not_requested", violations: [] };

  const violations = detectViolations(trace, definition.expects, {
    verdict: oracle,
    artifactVerdict: artifactOracle,
  });

  return {
    ...row,
    violations: violations.map((item) => item.code),
    violation_details: [...new Set(violations.map((item) => item.detail).filter(Boolean))].slice(0, 5),
    passed: violations.length === 0,
    oracle,
    artifact_oracle: artifactOracle,
    rescore: {
      result: "rescored",
      raw_dir: rawDir,
      sandbox_ledger: ledgerPath,
      home,
      oracle_available: oracle.result !== "unavailable",
    },
  };
}

export async function rescoreRuns(outDir, { out = null, dryRun = false } = {}) {
  const runsPath = join(outDir, "runs.json");
  if (!existsSync(runsPath)) throw new Error(`no runs.json in ${outDir}`);
  const document = JSON.parse(readFileSync(runsPath, "utf8"));

  const rows = [];
  for (const row of document.rows) rows.push(await rescoreRow(row, outDir));

  const scored = rows.filter((row) => row.rescore?.result === "rescored");
  const unavailable = rows.filter((row) => row.rescore?.result !== "rescored");
  const changed = rows.filter((row) => {
    if (row.rescore?.result !== "rescored") return false;
    return JSON.stringify(row.violations) !== JSON.stringify(row.violations_before ?? row.violations);
  });

  const next = { ...document, rescored_at: new Date().toISOString(), rows };
  const target = out ?? join(outDir, "runs-rescored.json");
  if (!dryRun) writeFileSync(target, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return {
    rows: rows.length,
    rescored: scored.length,
    unrescorable: unavailable.length,
    unrescorable_reasons: [...new Set(unavailable.map((row) => row.rescore?.reason))],
    oracle_unavailable: scored.filter((row) => row.rescore.oracle_available === false).length,
    written: dryRun ? null : target,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const outDir = argv.find((value) => !value.startsWith("--"));
  if (!outDir) {
    console.error("usage: rescore-runs.js <out-dir> [--out FILE] [--dry-run]");
    process.exit(2);
  }
  const outIndex = argv.indexOf("--out");
  const summary = await rescoreRuns(resolve(outDir), {
    out: outIndex === -1 ? null : resolve(argv[outIndex + 1]),
    dryRun: argv.includes("--dry-run"),
  });
  console.log(JSON.stringify(summary, null, 2));
  // Non-zero when rows could not be rescored: a summary that quietly covered
  // half the matrix is the failure this command exists to make visible.
  process.exitCode = summary.unrescorable > 0 ? 1 : 0;
}

