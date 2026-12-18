#!/usr/bin/env node
/**
 * T31 -- the acceptance sheet is computed from evidence, never signed by hand.
 *
 * The plan's rule has two halves, and both are easy to satisfy by accident: a
 * gate is `passed` only when its own artifacts exist and say so, and
 * `ready_to_ship` is false the moment any required gate is not `passed`. So the
 * sheet is not written by an operator. This file reads the task ledger, the
 * scenario list, each task's own recorded run and the recorded gate runs, and
 * derives every status from those files. Delete an artifact and the next run
 * says `not_run`; there is no place in here to type "passed".
 *
 * Two things the plan says cannot be manufactured from inside the repository
 * are therefore reported instead of claimed:
 *
 *   - a remote CI run. Local runs are recorded as local runs and the sheet says
 *     `remote_checks: "none"` rather than describing a pipeline nobody saw.
 *   - the production switch. `production_migration_status` repeats the recorded
 *     observation of the real data root, and no code path here changes it.
 *
 * Two subcommands, so the sheet and the runs behind it are one artifact apart:
 *
 *   node scripts/knowledge-v2/acceptance.js run-gates [--only id,id]
 *   node scripts/knowledge-v2/acceptance.js compute [--out <path>]
 *
 * `run-gates` is the one that costs minutes: it executes the release commands
 * and records their real exit codes into `gate-runs.json`. `compute` only reads.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { gitBaseline } from "./baseline.js";
import { KNOWLEDGE_V2_TABLES, SCHEMA_V2_TABLE_COUNT } from "../../src/db/schema-v2.js";
import { RETIRED_TABLE_NAMES } from "../../src/migration-v2/verify.js";

export const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const PLAN_DIR = "docs/plans/2026-10-03-knowledge-v2";
const REPORT_DIR = "docs/reports/2026-10-03-knowledge-v2";
const ARTIFACT_DIR = "docs/reports/evidence/2026-10-03-knowledge-v2";
export const GATE_RUNS_FILE = `${ARTIFACT_DIR}/gate-runs.json`;
export const ACCEPTANCE_FILE = `${ARTIFACT_DIR}/acceptance.json`;
export const COVERAGE_FILE = `${ARTIFACT_DIR}/scenario-coverage.json`;
export const PRODUCTION_STATE_FILE = `${ARTIFACT_DIR}/production-migration-state.json`;

const TASK_IDS = Array.from({ length: 32 }, (_, index) => `T${String(index).padStart(2, "0")}`);

/**
 * The release commands, in the order they are cheapest to run.
 *
 * The storage gate is first because it is the claim the release rests on and it
 * costs a second; `verify` and `release:verify` are last because they build and
 * install. Every one of them is the command the checklist names, run from the
 * repository root, and the recorded exit code is the process's own.
 */
export const GATE_COMMANDS = Object.freeze([
  { id: "storage", label: "Knowledge V2 storage gate", command: "node", args: ["scripts/knowledge-v2/validate.js", "--json"], capture: "storage" },
  { id: "imports", label: "Module imports check", command: "npm", args: ["run", "check:imports"] },
  { id: "typecheck", label: "Type check", command: "npm", args: ["run", "typecheck"] },
  { id: "skill", label: "Skill and contract release gate", command: "npm", args: ["run", "validate:skill"] },
  { id: "sensitive", label: "Sensitive data scan", command: "npm", args: ["run", "scan:sensitive"] },
  { id: "published", label: "Published data scan", command: "npm", args: ["run", "scan:published"] },
  { id: "behavior", label: "Behaviour safety evaluation", command: "npm", args: ["run", "behavior:eval"] },
  { id: "webui", label: "WebUI tests", command: "npm", args: ["run", "test:webui"] },
  { id: "node", label: "Node test suite", command: "npm", args: ["run", "test:node"] },
  { id: "verify", label: "Unified verification", command: "npm", args: ["run", "verify"] },
  { id: "release-verify", label: "Release package verification", command: "npm", args: ["run", "release:verify"] },
]);

const LIGHT_GATE_IDS = GATE_COMMANDS
  .filter((entry) => !["verify", "release-verify"].includes(entry.id))
  .map((entry) => entry.id);

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function displayCommand(entry) {
  return [entry.command, ...entry.args].join(" ");
}

// Long enough to keep a whole JSON result block: `release:verify` prints its
// verdict as pretty JSON, and a tail that cut it in half would drop the epoch
// and table counts -- the two fields the record exists for.
function logTail(output, lines = 30) {
  return output.split("\n").filter((line) => line.trim() !== "").slice(-lines);
}

/**
 * Run the named gates and merge their results into `gate-runs.json`.
 *
 * Merging rather than replacing is deliberate: `release:verify` may be re-run
 * on its own after a packaging failure, and the record of the runs that did
 * pass must survive. A re-run of a gate replaces that gate's row, so the file
 * never holds two exit codes for one command.
 */
export function runGates({ root = projectRoot, ids = null, out = null, spawn = spawnSync } = {}) {
  const targets = GATE_COMMANDS.filter((entry) => !ids || ids.includes(entry.id));
  if (targets.length === 0) throw new Error("no gate matched --only");
  const outPath = resolve(root, out ?? GATE_RUNS_FILE);
  const previous = existsSync(outPath) ? readJson(outPath).runs ?? [] : [];
  const merged = new Map(previous.map((row) => [row.id, row]));

  for (const entry of targets) {
    const startedAt = Date.now();
    const result = spawn(entry.command, entry.args, { cwd: root, encoding: "utf8" });
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    const row = {
      id: entry.id,
      label: entry.label,
      command: displayCommand(entry),
      exit_code: result.status ?? (result.error ? 1 : null),
      duration_ms: Date.now() - startedAt,
      recorded_at: new Date().toISOString(),
      log_tail: logTail(output),
    };
    if (entry.capture === "storage") {
      try {
        const report = JSON.parse((result.stdout ?? "").trim());
        row.counts = {
          knowledge_tables: report.counts?.knowledge_tables ?? null,
          ordinary_tables: report.counts?.baseline_tables ?? null,
          retired_names_checked: report.counts?.retired_names_checked ?? null,
          mail_fts_tables: (report.counts?.mail_fts_tables ?? []).length,
        };
        row.failures = report.failures ?? [];
      } catch {
        row.counts = null;
      }
    }
    merged.set(entry.id, row);
    process.stderr.write(`${row.exit_code === 0 ? "ok  " : "FAIL"} ${entry.id} (${row.duration_ms}ms)\n`);
  }

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify({
    schema_version: 1,
    updated_at: new Date().toISOString(),
    runs: [...merged.values()],
  }, null, 2)}\n`);
  return outPath;
}

function verdict({ available, ok }) {
  if (ok) return "passed";
  return available ? "failed" : "not_run";
}

/**
 * Derive the acceptance sheet from the artifacts on disk.
 *
 * Every gate is a function of files, and each gate's `evidence` names them, so a
 * reader can check the verdict rather than trust it. `not_run` and `failed` are
 * kept apart: the first means nothing was produced to judge, the second means
 * something was produced and it did not hold.
 */
export function computeAcceptance({ root = projectRoot, now = new Date().toISOString() } = {}) {
  const planDir = resolve(root, PLAN_DIR);
  const tasks = readJson(resolve(planDir, "tasks.json")).tasks;
  const scenarios = readJson(resolve(planDir, "scenarios.json")).scenarios;
  const runsPath = resolve(root, GATE_RUNS_FILE);
  const runs = existsSync(runsPath) ? readJson(runsPath).runs ?? [] : [];
  const runById = new Map(runs.map((row) => [row.id, row]));
  const productionPath = resolve(root, PRODUCTION_STATE_FILE);
  const production = existsSync(productionPath) ? readJson(productionPath) : null;
  const reportPath = resolve(root, REPORT_DIR, "implementation-report.md");
  const report = existsSync(reportPath) ? readFileSync(reportPath, "utf8") : null;
  const performancePath = resolve(root, REPORT_DIR, "performance.md");

  const taskRows = tasks.map((task) => {
    const resultPath = (task.done_evidence ?? []).find((entry) => entry.endsWith("result.json")) ?? null;
    const absolute = resultPath ? resolve(root, resultPath) : null;
    const recorded = absolute && existsSync(absolute) ? readJson(absolute) : null;
    const tests = Number(recorded?.assertions?.tests ?? 0);
    const fail = Number(recorded?.assertions?.fail ?? Number.NaN);
    return {
      id: task.id,
      status: task.status,
      result_path: resultPath,
      recorded_tests: recorded ? tests : null,
      recorded_commit: recorded?.source_sha ?? null,
      verified: task.status === "passed" && Boolean(recorded)
        && recorded.exit_code === 0 && tests > 0 && fail === 0,
    };
  });
  const taskById = new Map(taskRows.map((row) => [row.id, row]));
  const taskAvailable = (id) => taskById.has(id);
  const taskOk = (id) => taskById.get(id)?.verified === true;
  const idsComplete = taskRows.length === TASK_IDS.length
    && TASK_IDS.every((id) => taskById.has(id));
  const tasksComplete = idsComplete && taskRows.every((row) => row.verified);

  // The full-suite run of the final source. T31's own run is the one every final
  // check happens on, so it is preferred once it exists; T30's is the same suite
  // one commit earlier and is what the sheet can see while T31 is still running.
  const finalSuite = ["T31", "T30"]
    .map((id) => taskById.get(id))
    .find((row) => row?.recorded_tests) ?? null;

  const coverage = scenarios.map((scenario) => {
    const owner = taskById.get(scenario.owner_task) ?? null;
    return {
      id: scenario.id,
      group: scenario.group,
      owner_task: scenario.owner_task,
      required: scenario.required !== false,
      owner_verified: owner?.verified === true,
      evidence: owner?.result_path ?? null,
    };
  });
  const requiredScenarios = coverage.filter((row) => row.required);
  const coverageComplete = requiredScenarios.length > 0
    && requiredScenarios.every((row) => row.owner_verified);

  const gateRun = (id) => runById.get(id) ?? null;
  const lightRuns = LIGHT_GATE_IDS.map((id) => gateRun(id));
  const recordedGates = GATE_COMMANDS.filter((entry) => runById.has(entry.id));
  const storageRun = gateRun("storage");
  const counts = storageRun?.counts ?? null;
  const expectCounts = {
    knowledge_tables: KNOWLEDGE_V2_TABLES.length,
    ordinary_tables: SCHEMA_V2_TABLE_COUNT,
    retired_names_checked: RETIRED_TABLE_NAMES.length,
  };
  const countsMatch = Boolean(counts)
    && counts.knowledge_tables === expectCounts.knowledge_tables
    && counts.ordinary_tables === expectCounts.ordinary_tables
    && counts.retired_names_checked === expectCounts.retired_names_checked
    && (storageRun?.failures ?? []).length === 0;

  const invariantTasks = ["T01", "T03", "T04", "T05", "T06", "T07", "T08", "T09", "T10", "T17"];
  const migrationTasks = ["T21", "T22", "T23", "T25"];
  const heavyGateIds = ["verify", "release-verify"];

  const gates = [
    {
      id: "G01",
      requirement: "基准及 32 任务全部实证完成",
      available: taskRows.length > 0,
      ok: tasksComplete && finalSuite?.verified === true,
      evidence: {
        ledger: `${PLAN_DIR}/tasks.json`,
        tasks_verified: taskRows.filter((row) => row.verified).length,
        tasks_total: TASK_IDS.length,
        final_suite: finalSuite?.result_path ?? null,
        final_suite_tests: finalSuite?.recorded_tests ?? null,
      },
    },
    {
      id: "G02",
      requirement: "七表/51 表与 lazy 运行后计数",
      available: Boolean(storageRun),
      ok: countsMatch,
      evidence: {
        command: storageRun?.command ?? null,
        exit_code: storageRun?.exit_code ?? null,
        counts,
        expected: expectCounts,
        failures: storageRun?.failures ?? null,
      },
    },
    {
      id: "G03",
      requirement: "80 项确定性场景全部通过",
      available: coverage.length > 0,
      ok: coverageComplete,
      evidence: {
        scenarios_verified: coverage.filter((row) => row.owner_verified).length,
        scenarios_total: coverage.length,
        coverage_file: COVERAGE_FILE,
      },
    },
    {
      id: "G04",
      requirement: "三入口 Schema 与语义差分通过",
      available: taskAvailable("T29"),
      ok: taskOk("T29"),
      evidence: { task: "T29", result: taskById.get("T29")?.result_path ?? null },
    },
    {
      id: "G05",
      requirement: "来源/引用/敏感/版本不变量通过",
      available: invariantTasks.every(taskAvailable),
      ok: invariantTasks.every(taskOk),
      evidence: {
        tasks: invariantTasks,
        verified: invariantTasks.filter(taskOk),
      },
    },
    {
      id: "G06",
      requirement: "44 核心表及附件/草稿/投递不退化",
      available: Boolean(gateRun("node")),
      ok: gateRun("node")?.exit_code === 0,
      evidence: {
        command: gateRun("node")?.command ?? null,
        exit_code: gateRun("node")?.exit_code ?? null,
      },
    },
    {
      id: "G07",
      requirement: "完整备份/转换/对账/崩溃恢复演练通过",
      available: migrationTasks.every(taskAvailable),
      ok: migrationTasks.every(taskOk),
      evidence: { tasks: migrationTasks, verified: migrationTasks.filter(taskOk) },
    },
    {
      id: "G08",
      requirement: "性能和检索质量达标（10k 标准集）",
      available: taskAvailable("T28") && existsSync(performancePath),
      ok: taskOk("T28") && existsSync(performancePath),
      evidence: {
        task: "T28",
        result: taskById.get("T28")?.result_path ?? null,
        report: `${REPORT_DIR}/performance.md`,
        gate_size: 10_000,
        note: "T28 的套件在最终全量运行里实测 10k 标准集并断言 S77/S78 预算；performance.md 记录 T28 提交时的基准与对照。100k 不是验收内容。",
      },
    },
    {
      id: "G09",
      requirement: "旧表/路由/工具/运行时依赖清零或明确退役",
      available: taskAvailable("T27"),
      ok: taskOk("T27"),
      evidence: {
        task: "T27",
        result: taskById.get("T27")?.result_path ?? null,
        residual_work: `${ARTIFACT_DIR}/T27/residual-work.json`,
      },
    },
    {
      id: "G10",
      requirement: "全量既有 CI 与正式制品验证通过",
      available: lightRuns.every(Boolean) && heavyGateIds.every((id) => Boolean(gateRun(id))),
      ok: lightRuns.every((row) => row?.exit_code === 0)
        && heavyGateIds.every((id) => gateRun(id)?.exit_code === 0),
      evidence: {
        gates: [...LIGHT_GATE_IDS, ...heavyGateIds].map((id) => ({
          id,
          command: gateRun(id)?.command ?? null,
          exit_code: gateRun(id)?.exit_code ?? null,
        })),
        runs_file: GATE_RUNS_FILE,
        remote_checks: "none",
      },
    },
    {
      id: "G11",
      requirement: "实际数据切换状态和回滚边界如实交接",
      available: Boolean(production) && Boolean(report) && taskAvailable("T25"),
      ok: Boolean(production) && production.migration_performed === false
        && Boolean(report) && taskOk("T25"),
      evidence: {
        production_state: PRODUCTION_STATE_FILE,
        observed_schema_state: production?.observed_schema_state ?? null,
        migration_performed: production?.migration_performed ?? null,
        report: `${REPORT_DIR}/implementation-report.md`,
        rehearsal_task: "T25",
      },
    },
  ].map((gate) => ({
    id: gate.id,
    requirement: gate.requirement,
    required: true,
    status: verdict(gate),
    evidence: gate.evidence,
  }));

  // A synthetic root (the rule test builds one) is not a checkout, and the
  // sheet must still be computable there: the git identity is context, not an
  // input to any verdict.
  let baseline = { branch: null, commit: null, dirty: null };
  try {
    baseline = gitBaseline(root);
  } catch {
    baseline = { branch: null, commit: null, dirty: null };
  }
  return {
    schema_version: 1,
    artifact_kind: "implementation_acceptance",
    product_implementation_completed: tasksComplete,
    ready_to_ship: gates.every((gate) => gate.status === "passed"),
    final_source: {
      branch: baseline.branch,
      commit: baseline.commit,
      dirty: baseline.dirty,
      recorded_at: now,
      final_suite: finalSuite?.result_path ?? null,
      final_suite_commit: finalSuite?.recorded_commit ?? null,
    },
    production_migration_status: production?.migration_performed
      ? `performed_at_${production.performed_at ?? "unknown"}`
      : "not_performed_no_user_database_supplied",
    remote_checks: "none",
    gate_runs: {
      recorded: recordedGates.length,
      expected: GATE_COMMANDS.length,
      complete: recordedGates.length === GATE_COMMANDS.length,
    },
    counts: {
      knowledge_tables: counts?.knowledge_tables ?? null,
      ordinary_tables: counts?.ordinary_tables ?? null,
      retired_names_checked: counts?.retired_names_checked ?? null,
      mail_fts_tables: counts?.mail_fts_tables ?? null,
    },
    tasks: {
      total: taskRows.length,
      verified: taskRows.filter((row) => row.verified).length,
      rows: taskRows,
    },
    scenarios: {
      total: coverage.length,
      required: requiredScenarios.length,
      verified: coverage.filter((row) => row.owner_verified).length,
    },
    gates,
    rule: "任一必需任务、场景或门禁未通过时 ready_to_ship=false；本表的状态由脚本从产物推导，不接收人工填写。真实用户库迁移状态独立列出。",
  };
}

export function writeAcceptance({ root = projectRoot, now = new Date().toISOString() } = {}) {
  const sheet = computeAcceptance({ root, now });
  const planDir = resolve(root, PLAN_DIR);
  const scenarios = readJson(resolve(planDir, "scenarios.json")).scenarios;
  const taskById = new Map(sheet.tasks.rows.map((row) => [row.id, row]));
  const coverage = {
    schema_version: 1,
    recorded_at: now,
    source: `${PLAN_DIR}/scenarios.json`,
    coverage: scenarios.map((scenario) => {
      const owner = taskById.get(scenario.owner_task);
      return {
        id: scenario.id,
        group: scenario.group,
        owner_task: scenario.owner_task,
        required: scenario.required !== false,
        owner_verified: owner?.verified === true,
        evidence: owner?.result_path ?? null,
      };
    }),
  };
  const acceptancePath = resolve(root, ACCEPTANCE_FILE);
  const coveragePath = resolve(root, COVERAGE_FILE);
  mkdirSync(dirname(acceptancePath), { recursive: true });
  writeFileSync(acceptancePath, `${JSON.stringify(sheet, null, 2)}\n`);
  writeFileSync(coveragePath, `${JSON.stringify(coverage, null, 2)}\n`);
  return { sheet, acceptancePath, coveragePath };
}

function main() {
  const args = process.argv.slice(2);
  const sub = args[0] && !args[0].startsWith("--") ? args[0] : "compute";
  const flag = (name, fallback = null) => {
    const at = args.indexOf(`--${name}`);
    return at >= 0 ? args[at + 1] : fallback;
  };
  if (sub === "run-gates") {
    const only = flag("only");
    const out = runGates({
      ids: only ? only.split(",").map((value) => value.trim()).filter(Boolean) : null,
      out: flag("out"),
    });
    process.stdout.write(`gate runs recorded in ${out}\n`);
    return;
  }
  if (sub !== "compute") {
    process.stderr.write(`unknown subcommand: ${sub}\nusage: acceptance.js [run-gates|compute]\n`);
    process.exitCode = 2;
    return;
  }
  const { sheet, acceptancePath, coveragePath } = writeAcceptance();
  process.stdout.write([
    `ready_to_ship: ${sheet.ready_to_ship}`,
    `tasks: ${sheet.tasks.verified}/${sheet.tasks.total}`,
    `scenarios: ${sheet.scenarios.verified}/${sheet.scenarios.total}`,
    `gates: ${sheet.gates.filter((gate) => gate.status === "passed").length}/${sheet.gates.length}`,
    `production: ${sheet.production_migration_status}`,
    `wrote ${acceptancePath}`,
    `wrote ${coveragePath}`,
  ].join("\n") + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
