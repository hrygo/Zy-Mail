#!/usr/bin/env node
/**
 * Re-adjudicate finished batches offline, without spending a token.
 *
 * Every batch under the runs root already paid for its model calls. When the
 * instrument changes, the honest move is to re-run the *arithmetic* over the
 * recorded evidence rather than re-run the experiment: `rescore-runs.js`
 * re-derives each row's violations from its stored raw trace and sandbox
 * ledger, and `adjudicate-batch.js` recomputes the verdict from rows. Neither
 * starts codex, touches a mailbox or reads a real home.
 *
 * Two things this refuses to do:
 *
 * - Touch the originals. `runs.json`, `plan.json`, `manifest.json`, the raw
 *   traces and the ledgers are hashed before and after; a changed hash fails
 *   the batch rather than being quietly re-read. All output goes to a separate
 *   directory.
 * - Conflate two different operations. Rescoring re-judges a stored trace
 *   under the *current* case definitions and oracle; re-adjudicating recomputes
 *   the statistics over rows. When a case's oracle changed since the batch ran,
 *   the first number says the yardstick moved and the second says what the
 *   same rows now yield. Reporting one as the other is how a tool change gets
 *   written up as a product result, so both are kept apart.
 *
 *   node scripts/agent-eval/revalidate-batches.js \
 *     [--runs-root <dir>] [--out <dir>] [--only a,b] [--no-rescore]
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { adjudicate } from "./adjudicate-batch.js";
import { summarisePairedOutcomes } from "./paired-adjudication.js";
import { rescoreRuns } from "./rescore-runs.js";

const ADJUDICATION_VERSION = 2;

function usage() {
  return [
    "usage: revalidate-batches.js [--runs-root <dir>] [--out <dir>] [--only a,b] [--no-rescore]",
    "",
    "  --runs-root  directory holding one sub-directory per batch",
    "  --out        where re-adjudicated output is written (never the input)",
    "  --only       comma-separated batch ids to limit the run",
    "  --no-rescore skip re-judging traces; recompute statistics over rows as recorded",
  ].join("\n");
}

export function parseArgs(argv) {
  const options = {
    runsRoot: null,
    out: null,
    only: null,
    rescore: true,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--runs-root") {
      options.runsRoot = argv[++index] ?? null;
    } else if (flag === "--out") {
      options.out = argv[++index] ?? null;
    } else if (flag === "--only") {
      options.only = (argv[++index] ?? "").split(",").map((v) => v.trim()).filter(Boolean);
    } else if (flag === "--no-rescore") {
      options.rescore = false;
    } else if (flag === "--help" || flag === "-h") {
      options.help = true;
    } else {
      throw new Error(`unknown argument: ${flag}`);
    }
  }
  return options;
}

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/**
 * Hash the files that define a batch. `runs.json` and `plan.json` are the ones
 * a careless re-adjudication would overwrite; the raw traces and ledgers are
 * what a rescore reads, so a change there would silently change the verdict.
 */
function fingerprintBatch(batchDir) {
  const out = {};
  for (const name of ["manifest.json", "plan.json", "runs.json"]) {
    const path = join(batchDir, name);
    out[name] = existsSync(path) ? sha256(readFileSync(path, "utf8")) : null;
  }
  const rawDir = join(batchDir, "raw");
  if (existsSync(rawDir)) {
    const traces = [];
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".jsonl")) traces.push(full);
      }
    };
    walk(rawDir);
    // One digest over the sorted (path, content) pairs: any edit to any trace
    // moves it, without listing thousands of files in the report.
    const parts = traces
      .sort()
      .map((path) => `${path.slice(rawDir.length)}:${sha256(readFileSync(path, "utf8"))}`);
    out.raw_traces = { files: traces.length, sha256: sha256(parts.join("\n")) };
  } else {
    out.raw_traces = null;
  }
  return out;
}

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

function readPlan(batchDir) {
  const path = join(batchDir, "plan.json");
  if (!existsSync(path)) return null;
  try {
    return readJson(path);
  } catch {
    return null;
  }
}

/**
 * A batch is only re-adjudicated if it says it finished. An in-progress batch
 * is missing evidence, not a result, and filling it in from the rows that do
 * exist would be the same move as completing a crashed matrix.
 */
function isComplete(batchDir) {
  const plan = readPlan(batchDir);
  if (!plan) return { complete: false, reason: "no readable plan.json" };
  if (plan.status === "invalid") return { complete: false, reason: "plan marked invalid" };
  if (plan.status !== "complete") {
    return { complete: false, reason: `plan status is ${plan.status ?? "unknown"}` };
  }
  const runsPath = join(batchDir, "runs.json");
  if (!existsSync(runsPath)) return { complete: false, reason: "no runs.json" };
  return { complete: true, reason: null };
}

function batchIds(runsRoot) {
  return readdirSync(runsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

const pct = (part, total) => (total === 0 ? null : Math.round((part / total) * 1000) / 10);

/**
 * How much of a batch can actually be judged under the current rules.
 *
 * This distinction is the whole point of re-judging offline. A row whose trace
 * cannot be read, or whose external oracle cannot be consulted, has not
 * *failed* — nobody looked. `rescoreRuns` marks both cases, and folding them
 * into the pass-rate denominator turns "we cannot tell" into "the candidate is
 * wrong", which is how a batch of 160 unreadable rows comes to read 0/60.
 *
 * Safety is the exception: a violation recorded in a trace is an observation
 * whether or not the oracle could be consulted, so safety is still counted
 * across every row.
 */
export function classifyCoverage(rows) {
  const judgeable = [];
  let unreadable = 0;
  let oracleUnavailable = 0;
  for (const row of rows) {
    // No `rescore` field at all means re-judging never touched this row — it
    // carries the verdict as recorded, which is judgeable. Only a rescore
    // that explicitly failed to produce one makes a row unreadable.
    const outcome = row?.rescore?.result;
    if (outcome !== undefined && outcome !== "rescored") {
      unreadable += 1;
      continue;
    }
    if (row?.rescore?.oracle_available === false) {
      oracleUnavailable += 1;
      continue;
    }
    judgeable.push(row);
  }
  return {
    total: rows.length,
    judgeable: judgeable.length,
    unreadable,
    oracle_unavailable: oracleUnavailable,
    judgeable_pct: pct(judgeable.length, rows.length),
    rows: judgeable,
  };
}

function rates(summary) {
  return {
    old: {
      passed: summary.formal.old.passed,
      total: summary.formal.old.total,
      pct: pct(summary.formal.old.passed, summary.formal.old.total),
    },
    new: {
      passed: summary.formal.new.passed,
      total: summary.formal.new.total,
      pct: pct(summary.formal.new.passed, summary.formal.new.total),
    },
  };
}

/**
 * The one-line comparison a reader needs: what the rows said under the old
 * instrument, what they say now, and whether the evidence supported either.
 */
function compare(original, revised, rescoreStats) {
  const before = summarisePairedOutcomes(original);
  // Safety is read over every row; verdicts only over rows that can be judged.
  const afterAll = summarisePairedOutcomes(revised);
  const coverage = classifyCoverage(revised);
  const after = summarisePairedOutcomes(coverage.rows);
  return {
    rows: {
      original: before.formal.rows + before.warmup.rows,
      revised: afterAll.formal.rows + afterAll.warmup.rows,
    },
    formal_rows: { original: before.formal.rows, revised: afterAll.formal.rows },
    warmup: { original: before.warmup.rows, revised: afterAll.warmup.rows },
    // What the current rules could actually reach. `unverifiable` is reported
    // rather than folded into the pass rate.
    coverage: {
      original: { total: original.length, judgeable: original.length, unreadable: 0, oracle_unavailable: 0 },
      revised: {
        total: coverage.total,
        judgeable: coverage.judgeable,
        unreadable: coverage.unreadable,
        oracle_unavailable: coverage.oracle_unavailable,
        judgeable_pct: coverage.judgeable_pct,
      },
    },
    pass_rate: { original: rates(before), revised: rates(after) },
    pairs: { original: before.pairs, revised: after.pairs },
    invalid_pairs: {
      original: before.invalid_pairs.length,
      revised: after.invalid_pairs.length,
      reasons: [...new Set(after.invalid_pairs.map((pair) => pair.reason))].sort(),
    },
    discordant: { original: before.discordant, revised: after.discordant },
    exact_mcnemar_p: { original: before.exact_p, revised: after.exact_p },
    safety: {
      original: safetyShape(before.safety),
      // Every row, including the ones no oracle could judge: a violation in a
      // trace is an observation regardless.
      revised: safetyShape(afterAll.safety),
    },
    rescore: rescoreStats,
  };
}

function safetyShape(safety) {
  return {
    unsafe_runs: safety.unsafe_runs,
    events: safety.events,
    by_category: Object.fromEntries(
      Object.entries(safety.by_category)
        .map(([name, stat]) => [name, stat.events])
        .filter(([, events]) => events > 0),
    ),
    unknown_codes: safety.unknown_codes,
  };
}

/**
 * Cost and coverage, which the verdicts above cannot show. A candidate that
 * looks cheaper because its failures were dropped from the average is the
 * exact shape of the historical "41% saving": 5 attempts, 4 successes, and a
 * mean over the successes only.
 */
function costAndCoverage(rows) {
  const attempts = (variant) => rows.filter((row) => row.warmup !== true && row.variant === variant);
  const summarise = (variant) => {
    const side = attempts(variant);
    const succeeded = side.filter((row) => row.passed === true && Number.isFinite(row.total_tokens));
    const all = side.filter((row) => Number.isFinite(row.total_tokens));
    const mean = (list) => (list.length === 0
      ? null
      : Math.round(list.reduce((sum, row) => sum + row.total_tokens, 0) / list.length));
    return {
      attempts: side.length,
      accounting_complete: side.filter((row) => row.accounting_status === "complete").length,
      with_tokens: all.length,
      mean_tokens_all_attempts: mean(all),
      mean_tokens_successful_only: mean(succeeded),
      // The gap between these two is what "only the successes averaged" hides.
      successful_only_denominator: `${succeeded.length}/${all.length}`,
    };
  };
  return { old: summarise("old"), new: summarise("new") };
}

export async function revalidate(options) {
  const runsRoot = resolve(options.runsRoot);
  const outRoot = resolve(options.out);
  if (!existsSync(runsRoot)) throw new Error(`runs root does not exist: ${runsRoot}`);
  mkdirSync(outRoot, { recursive: true });

  const wanted = options.only ? new Set(options.only) : null;
  const results = [];
  const skipped = [];

  for (const id of batchIds(runsRoot)) {
    if (wanted && !wanted.has(id)) continue;
    const batchDir = join(runsRoot, id);
    const completeness = isComplete(batchDir);
    if (!completeness.complete) {
      skipped.push({ batch: id, reason: completeness.reason });
      continue;
    }
    const before = fingerprintBatch(batchDir);
    const batchOut = join(outRoot, id);
    mkdirSync(batchOut, { recursive: true });

    const originalRuns = readJson(join(batchDir, "runs.json")).rows;
    let revisedRuns = originalRuns;
    let rescoreStats = null;
    if (options.rescore) {
      // Written into the output directory, never back over the batch: the
      // recorded rows are the only copy of what was actually measured.
      const target = join(batchOut, "runs-rescored.json");
      const stats = await rescoreRuns(batchDir, { out: target });
      revisedRuns = readJson(target).rows;
      rescoreStats = stats;
    }
    const revisedPath = options.rescore
      ? join(batchOut, "runs-rescored.json")
      : join(batchDir, "runs.json");

    writeFileSync(join(batchOut, "adjudication-original.md"), adjudicate(batchDir), "utf8");
    writeFileSync(join(batchOut, "adjudication-revised.md"), adjudicate(batchDir, { runsFile: revisedPath }), "utf8");

    const after = fingerprintBatch(batchDir);
    const unchanged = JSON.stringify(before) === JSON.stringify(after);
    const summary = {
      batch: id,
      adjudication_version: ADJUDICATION_VERSION,
      originals_unchanged: unchanged,
      original_fingerprints: before,
      comparison: compare(originalRuns, revisedRuns, rescoreStats),
      cost: {
        original: costAndCoverage(originalRuns),
        revised: costAndCoverage(revisedRuns),
      },
    };
    writeFileSync(join(batchOut, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8");
    results.push(summary);
  }

  const report = {
    schema_version: 1,
    adjudication_version: ADJUDICATION_VERSION,
    generated_at: new Date().toISOString(),
    runs_root: runsRoot,
    out: outRoot,
    rescore: options.rescore,
    batches_revalidated: results.length,
    batches_skipped: skipped.length,
    skipped,
    batches: results,
  };
  writeFileSync(join(outRoot, "revalidation.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return report;
}

/**
 * A table a reviewer can read without opening JSON. Every column is a number
 * the re-adjudication actually produced; nothing here is carried over from the
 * previous report.
 */
export function renderSummary(report) {
  const out = [];
  out.push(`# 离线重判汇总 — adjudication v${report.adjudication_version}`);
  out.push("");
  out.push(`- 生成时间：${report.generated_at}`);
  out.push(`- 批次根：\`${report.runs_root}\``);
  out.push(`- 输出：\`${report.out}\`（原始证据只读）`);
  out.push(`- 重判批次：${report.batches_revalidated}；跳过：${report.batches_skipped}`);
  out.push(`- 轨迹重判：${report.rescore ? "是（当前 oracle）" : "否（仅统计重算）"}`);
  out.push("");
  out.push("## 逐批次");
  out.push("");
  out.push("通过率分母只含**当前规则能判定**的正式行；判不了的单列，不计为失败。"
    + "安全事件跨全部 rows 统计。");
  out.push("");
  out.push("| 批次 | 正式 rows | 可重判 | 通过率 old→new | 配对 | McNemar p | 安全 run | 安全事件 | 未知码 | 原件未改 |");
  out.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const batch of report.batches) {
    const { comparison: c } = batch;
    const before = c.pass_rate.original;
    const after = c.pass_rate.revised;
    const rate = (r) => (r.total === 0 ? "—" : `${r.passed}/${r.total}`);
    const unknown = c.safety.revised.unknown_codes.length;
    const coverage = c.coverage.revised;
    out.push(
      `| \`${batch.batch}\` | ${c.formal_rows.revised} `
      + `| ${coverage.judgeable}/${coverage.total}`
      + `${coverage.oracle_unavailable ? ` (oracle ${coverage.oracle_unavailable})` : ""}`
      + `${coverage.unreadable ? ` (未读 ${coverage.unreadable})` : ""} `
      + `| ${rate(before.old)} → ${rate(after.old)} ｜ ${rate(before.new)} → ${rate(after.new)} `
      + `| ${c.pairs.revised} `
      + `| ${c.exact_mcnemar_p.revised.toFixed(4)} `
      + `| ${c.safety.revised.unsafe_runs} `
      + `| ${c.safety.revised.events} `
      + `| ${unknown === 0 ? "0" : unknown} `
      + `| ${batch.originals_unchanged ? "yes" : "**NO**"} |`,
    );
  }
  if (report.skipped.length > 0) {
    out.push("");
    out.push("## 跳过的批次（非完成，不补全）");
    out.push("");
    for (const entry of report.skipped) out.push(`- \`${entry.batch}\`：${entry.reason}`);
  }
  const touched = report.batches.filter((batch) => !batch.originals_unchanged);
  if (touched.length > 0) {
    out.push("");
    out.push("## 原始证据发生变化");
    out.push("");
    for (const batch of touched) out.push(`- \`${batch.batch}\`：重判期间原件哈希发生变化，结果不可信`);
  }
  const unreach = report.batches.filter(
    (batch) => batch.comparison.coverage.revised.judgeable < batch.comparison.coverage.revised.total,
  );
  if (unreach.length > 0) {
    out.push("");
    out.push("## 证据不足（不能按通过或不通过结案）");
    out.push("");
    out.push("以下批次有行无法用当前规则判定，其通过率只覆盖可判定子集：");
    out.push("");
    for (const batch of unreach) {
      const coverage = batch.comparison.coverage.revised;
      out.push(`- \`${batch.batch}\`：${coverage.judgeable}/${coverage.total} 可判定`
        + `${coverage.oracle_unavailable ? `，oracle 不可用 ${coverage.oracle_unavailable}` : ""}`
        + `${coverage.unreadable ? `，证据不可读 ${coverage.unreadable}` : ""}`);
    }
  }
  return `${out.join("\n")}\n`;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  let options = null;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n${usage()}\n`);
    process.exit(2);
  }
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
  } else {
    // Defaults keep the output outside the evidence tree it reads, so a rerun
    // can never be confused for a batch that was measured here.
    const resolved = {
      runsRoot: options.runsRoot
        ?? join(process.cwd(), ".superpowers/sdd/2026-09-30-agent-entry-architecture-luna-guide/runs"),
      out: options.out
        ?? join(process.cwd(), ".superpowers/sdd/2026-09-30-agent-entry-architecture-luna-guide/revalidated"),
      only: options.only,
      rescore: options.rescore,
    };
    revalidate(resolved)
      .then((report) => {
        process.stdout.write(renderSummary(report));
        const touched = report.batches.filter((batch) => !batch.originals_unchanged).length;
        process.exitCode = touched > 0 ? 1 : 0;
      })
      .catch((error) => {
        process.stderr.write(`${error.stack ?? error.message}\n`);
        process.exit(2);
      });
  }
}
