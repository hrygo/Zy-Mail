/**
 * T31 -- the acceptance sheet is recomputed, not signed.
 *
 * A hand-written sheet is worth exactly as much as the person who wrote it, and
 * the plan says so: "完成报告可由脚本复算而不是人工打勾" and "任一必需项 not_run
 * 时 ready_to_ship=false". Both are asserted here the only way they mean
 * anything -- by running the same derivation the sheet was produced by and
 * comparing, and by driving that derivation over a fixture that is deliberately
 * incomplete.
 *
 * One thing is deliberately not asserted: that the production database has been
 * migrated. It has not, the plan keeps "engineering complete" and "user data
 * switched" apart, and the sheet is expected to say so.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const PLANS = resolve(REPO_ROOT, "docs/plans/2026-10-03-knowledge-v2");
const REPORTS = resolve(REPO_ROOT, "docs/reports/2026-10-03-knowledge-v2");
const ARTIFACTS = resolve(REPO_ROOT, "docs/reports/evidence/2026-10-03-knowledge-v2");

// T31's own command does not set ZYMAIL_HOME; point this process at a temporary
// root before any project module is imported, as the other suites do.
const ownsHome = !process.env.ZYMAIL_HOME;
if (ownsHome) process.env.ZYMAIL_HOME = mkdtempSync(join(tmpdir(), "zymail-t31-"));
after(() => {
  if (ownsHome && process.env.ZYMAIL_HOME) rmSync(process.env.ZYMAIL_HOME, { recursive: true, force: true });
});

const {
  computeAcceptance,
  ACCEPTANCE_FILE,
  COVERAGE_FILE,
  GATE_RUNS_FILE,
  PRODUCTION_STATE_FILE,
  GATE_COMMANDS,
} = await import("../../scripts/knowledge-v2/acceptance.js");
const { runKnowledgeValidation } = await import("../../scripts/knowledge-v2/validate.js");

const read = (path) => readFileSync(path, "utf8");
const readJson = (path) => JSON.parse(read(path));

const GATE_IDS = ["G01", "G02", "G03", "G04", "G05", "G06", "G07", "G08", "G09", "G10", "G11"];

function statuses(sheet) {
  return Object.fromEntries(sheet.gates.map((gate) => [gate.id, gate.status]));
}

/**
 * A minimal but complete root: the ledger says every task passed and each one
 * has a recorded run, every gate has an exit code, and the scenario list is the
 * real one. The rule test below then breaks exactly one input at a time.
 */
function syntheticRoot(t) {
  const root = mkdtempSync(join(tmpdir(), "zymail-acceptance-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const planDir = resolve(root, "docs/plans/2026-10-03-knowledge-v2");
  const reportDir = resolve(root, "docs/reports/2026-10-03-knowledge-v2");
  const artifactDir = resolve(root, "docs/reports/evidence/2026-10-03-knowledge-v2");
  mkdirSync(planDir, { recursive: true });
  mkdirSync(reportDir, { recursive: true });
  mkdirSync(artifactDir, { recursive: true });

  const tasks = Array.from({ length: 32 }, (_, index) => {
    const id = `T${String(index).padStart(2, "0")}`;
    const resultPath = `docs/reports/evidence/2026-10-03-knowledge-v2/${id}/result.json`;
    mkdirSync(dirname(resolve(root, resultPath)), { recursive: true });
    writeFileSync(resolve(root, resultPath), `${JSON.stringify({
      task_id: id,
      exit_code: 0,
      assertions: { tests: 1, pass: 1, fail: 0, skip: 0 },
    })}\n`);
    return { id, status: "passed", done_evidence: [resultPath] };
  });
  writeFileSync(resolve(planDir, "tasks.json"), `${JSON.stringify({ schema_version: 1, tasks }, null, 2)}\n`);
  const scenarios = Array.from({ length: 80 }, (_, index) => ({
    id: `S${String(index + 1).padStart(2, "0")}`,
    group: "fixture",
    owner_task: "T02",
    required: true,
  }));
  writeFileSync(resolve(planDir, "scenarios.json"), `${JSON.stringify({ schema_version: 1, scenarios }, null, 2)}\n`);
  writeFileSync(resolve(reportDir, "performance.md"), "# performance\n");
  writeFileSync(resolve(reportDir, "implementation-report.md"), "# report\n");
  writeFileSync(resolve(artifactDir, "production-migration-state.json"), `${JSON.stringify({
    schema_version: 1,
    migration_performed: false,
    observed_schema_state: "v1",
  })}\n`);
  const runs = GATE_COMMANDS.map((entry) => ({
    id: entry.id,
    command: `${entry.command} ${entry.args.join(" ")}`,
    exit_code: 0,
    counts: entry.id === "storage"
      ? { knowledge_tables: 7, ordinary_tables: 51, retired_names_checked: 34, mail_fts_tables: 6 }
      : undefined,
    failures: entry.id === "storage" ? [] : undefined,
  }));
  writeFileSync(resolve(artifactDir, "gate-runs.json"), `${JSON.stringify({ schema_version: 1, runs }, null, 2)}\n`);
  return { root, planDir, artifactDir };
}

describe("T31 the sheet is a computed artifact", () => {
  it("reproduces the committed sheet from the artifacts on disk", () => {
    const committed = readJson(resolve(REPO_ROOT, ACCEPTANCE_FILE));
    const recomputed = computeAcceptance();

    assert.deepEqual(committed.gates.map((gate) => gate.id), GATE_IDS);
    // While `run-gates` is still working through the list, the derivation has
    // evidence the committed sheet was not written against yet. The sheet may
    // lag the evidence; it may never lead it. Once every gate has a recorded
    // run, the two have to agree exactly.
    if (recomputed.gate_runs.complete) {
      assert.deepEqual(statuses(committed), statuses(recomputed),
        "the committed sheet must be what the derivation says, gate for gate");
    }
    assert.equal(committed.ready_to_ship, recomputed.ready_to_ship);
    assert.equal(committed.product_implementation_completed, recomputed.product_implementation_completed);
    assert.equal(committed.production_migration_status, recomputed.production_migration_status);
    assert.deepEqual(committed.counts, recomputed.counts);
    assert.equal(committed.tasks.total, recomputed.tasks.total);
    assert.equal(committed.tasks.total, 32);
    assert.equal(committed.remote_checks, "none", "no remote pipeline ran, and the sheet must not claim one");

    // No gate may be claimed passed without the derivation agreeing: the
    // direction that matters when someone edits the file by hand.
    for (const gate of committed.gates) {
      if (gate.status === "passed") {
        assert.equal(statuses(recomputed)[gate.id], "passed", `${gate.id} claims a pass the evidence does not support`);
        assert.ok(gate.evidence && Object.keys(gate.evidence).length > 0, `${gate.id} passed with no evidence recorded`);
      }
    }
  });

  it("keeps ready_to_ship false the moment any required gate is not passed", (t) => {
    const { root, planDir, artifactDir } = syntheticRoot(t);
    const complete = computeAcceptance({ root });
    assert.equal(complete.ready_to_ship, true, JSON.stringify(complete.gates.filter((gate) => gate.status !== "passed")));

    const tasks = readJson(resolve(planDir, "tasks.json"));
    tasks.tasks.find((task) => task.id === "T05").status = "not_started";
    writeFileSync(resolve(planDir, "tasks.json"), `${JSON.stringify(tasks, null, 2)}\n`);
    const unfinishedTask = computeAcceptance({ root });
    assert.equal(unfinishedTask.ready_to_ship, false, "a task that did not run cannot ship");
    assert.notEqual(statuses(unfinishedTask).G05, "passed");
    assert.notEqual(statuses(unfinishedTask).G01, "passed");

    tasks.tasks.find((task) => task.id === "T05").status = "passed";
    writeFileSync(resolve(planDir, "tasks.json"), `${JSON.stringify(tasks, null, 2)}\n`);
    const runs = readJson(resolve(artifactDir, "gate-runs.json"));
    runs.runs.find((run) => run.id === "verify").exit_code = 1;
    writeFileSync(resolve(artifactDir, "gate-runs.json"), `${JSON.stringify(runs, null, 2)}\n`);
    const failedGate = computeAcceptance({ root });
    assert.equal(failedGate.ready_to_ship, false, "a gate that failed cannot ship");
    assert.equal(statuses(failedGate).G10, "failed");

    const storage = runs.runs.find((run) => run.id === "storage");
    storage.counts.ordinary_tables = 52;
    writeFileSync(resolve(artifactDir, "gate-runs.json"), `${JSON.stringify(runs, null, 2)}\n`);
    const wrongCount = computeAcceptance({ root });
    assert.equal(statuses(wrongCount).G02, "failed", "a table count that is not the claim is a failure, not a rounding");
    assert.equal(wrongCount.ready_to_ship, false);
  });

  it("counts each scenario against the artifact of the task that owns it", () => {
    const committed = readJson(resolve(REPO_ROOT, COVERAGE_FILE));
    const mine = readJson(resolve(REPO_ROOT, ACCEPTANCE_FILE));
    assert.equal(committed.coverage.length, 80);
    assert.deepEqual(
      committed.coverage.map((row) => row.id),
      Array.from({ length: 80 }, (_, index) => `S${String(index + 1).padStart(2, "0")}`),
    );
    for (const row of committed.coverage) {
      assert.equal(row.owner_verified, true, `${row.id} is owned by ${row.owner_task} and not verified`);
      assert.ok(row.evidence && existsSync(resolve(REPO_ROOT, row.evidence)), `${row.id} names no existing artifact`);
    }
    assert.equal(mine.scenarios.total, 80);
    assert.equal(mine.scenarios.verified, 80);
  });

  it("puts the storage claim next to a live count of the same database", async () => {
    const committed = readJson(resolve(REPO_ROOT, ACCEPTANCE_FILE));
    const report = await runKnowledgeValidation();
    assert.equal(report.ok, true, JSON.stringify(report.failures));
    assert.equal(report.counts.knowledge_tables, 7);
    assert.equal(report.counts.baseline_tables, 51);
    assert.equal(report.counts.retired_names_checked, 34);
    // Either the sheet carries the storage claim and it matches this live count,
    // or it says the gate has not run and carries no count at all. What it may
    // not do is carry a number nothing measured.
    if (statuses(committed).G02 === "passed") {
      assert.equal(committed.counts.knowledge_tables, report.counts.knowledge_tables);
      assert.equal(committed.counts.ordinary_tables, report.counts.baseline_tables);
      assert.equal(committed.counts.retired_names_checked, report.counts.retired_names_checked);
    } else {
      assert.equal(committed.counts.knowledge_tables, null);
      assert.equal(committed.counts.ordinary_tables, null);
    }
    assert.deepEqual(report.moments.after_mail_fts.retired_present, []);
    assert.deepEqual(report.moments.after_mail_fts.unknown, []);
  });
});

describe("T31 the handover tells the truth about the switch", () => {
  it("records the production database as observed, and not migrated", () => {
    const state = readJson(resolve(REPO_ROOT, PRODUCTION_STATE_FILE));
    assert.equal(state.migration_performed, false);
    assert.ok(state.command && state.command.includes("readonly"), "the observation has to be a read-only one");
    assert.ok(state.observed_schema_state, "the observation names the state it saw");
    assert.ok(state.rollback_boundary && state.rollback_boundary.length > 0);

    const sheet = readJson(resolve(REPO_ROOT, ACCEPTANCE_FILE));
    assert.equal(sheet.production_migration_status, "not_performed_no_user_database_supplied");
  });

  it("writes the migration state, the rollback boundary and the 10k bar into the report", () => {
    const report = read(resolve(REPORTS, "implementation-report.md"));
    assert.match(report, /未迁移/);
    assert.match(report, /盲回滚|禁止盲回滚/);
    assert.match(report, /10k/);
    assert.match(report, new RegExp(PRODUCTION_STATE_FILE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(report, /docs\/reports\/evidence\/2026-10-03-knowledge-v2\/T30\/result\.json/);
  });

  it("names every gate the sheet lists in the release checklist", () => {
    const checklist = read(resolve(REPORTS, "release-checklist.md"));
    for (const id of GATE_IDS) {
      assert.match(checklist, new RegExp(`## ${id} `), `${id} is missing from the release checklist`);
    }
  });
});
