import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test, { after } from "node:test";

// The run-scoped path regression resolves default ZYMAIL_HOME paths, so every
// imported module must bind to an isolated home before loading.
const homeRoot = mkdtempSync(join(tmpdir(), "zymail-daily-verification-home-"));
const originalEnv = {
  HOME: process.env.HOME,
  ZYMAIL_HOME: process.env.ZYMAIL_HOME,
  XDG_DATA_HOME: process.env.XDG_DATA_HOME,
};
Object.assign(process.env, { HOME: homeRoot, ZYMAIL_HOME: homeRoot, XDG_DATA_HOME: homeRoot });
after(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(homeRoot, { recursive: true, force: true });
});

const { buildArtifacts } = await import("../scripts/pipeline/build-artifacts.js");
const { createTestDb, insertEmail } = await import("./helpers/pipeline-fixtures.js");
const { buildAnalysisScaffold, buildDailyAnalysisPack } = await import("../src/services/daily-analysis-pack.js");
const { recordPipelineEvent } = await import("../src/services/pipeline-telemetry.js");
const { verifyDailyRun } = await import("../src/services/daily-verification.js");
const { dailyWorkflowRunPaths } = await import("../src/services/daily-workflow-state.js");
const { paths } = await import("../src/paths.js");

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

test("daily verification passes only when one run owns complete deployed artifacts", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-daily-verification-"));
  const db = createTestDb();
  try {
    const emailIndex = insertEmail(db, { message_id: "verification-mail-1", subject: "Verification" });
    const runId = "daily-verification-1";
    db.prepare(`INSERT INTO pipeline_runs
      (run_id, pipeline, start_index, end_index, input_count, status, created_at, completed_at)
      VALUES (?, 'daily', 0, ?, 1, 'completed', ?, ?)`)
      .run(runId, emailIndex, "2026-08-27T08:00:00+08:00", "2026-08-27T08:01:00+08:00");
    for (const eventName of ["daily_started", "briefing_ready", "analysis_started", "analysis_completed", "artifacts_built", "deploy_started", "deploy_completed"]) {
      recordPipelineEvent(db, { runId, eventName, inputCount: 1 });
    }

    const data = join(root, "data");
    const output = join(data, "obsidian-output");
    const archive = join(data, "obsidian-archive");
    mkdirSync(output, { recursive: true });
    mkdirSync(archive, { recursive: true });
    const briefing = {
      schema_version: 2,
      pipeline: "daily",
      source: "local-db",
      run_id: runId,
      cursor: { start_exclusive: 0, end_inclusive: emailIndex, committed: true },
      generated_at: "2026-08-27T08:00:00+08:00",
      new_count: 1,
      meta: { date: "2026-08-27", total: 1 },
      emails: [{ mail_index: emailIndex, message_id: "verification-mail-1", level: "P1", subject: "Verification", from: "sender@example.com", date: "2026-08-27", text: "body" }],
    };
    const analysis = {
      schema_version: 1,
      pipeline: "daily",
      run_id: runId,
      counts: { total: 1, p0: 0, p1: 1, p2: 0 },
      summary: "Verification summary",
      messages: [{ message_id: "verification-mail-1", facts: ["A message exists."], interpretation: "Review it.", action_state: "optional" }],
      connections: [],
      actions: [],
    };
    const briefingPath = join(data, "agent-briefing.json");
    const analysisPath = join(data, "agent-analysis.json");
    const analysisInput = join(data, "agent-analysis-input.json");
    const analysisScaffold = join(data, "agent-analysis-scaffold.json");
    const actionItems = join(data, "action-items.json");
    const feishuCard = join(data, "feishu-card.json");
    const manifest = join(data, "agent-artifact-manifest.json");
    const deployState = join(data, "deploy-state.json");
    writeJson(briefingPath, briefing);
    writeJson(analysisPath, analysis);
    writeJson(analysisInput, buildDailyAnalysisPack(briefing));
    writeJson(analysisScaffold, buildAnalysisScaffold(briefing));
    buildArtifacts({ briefingPath, analysisPath, outputDir: output, feishuPath: feishuCard, actionItemsPath: actionItems, artifactManifestPath: manifest });
    const markdownName = JSON.parse(readFileSync(manifest, "utf8")).files.markdown[0];
    renameSync(join(output, markdownName), join(archive, markdownName));
    writeJson(deployState, { "2026-08-27": { status: "done", run_id: runId } });

    const runtimePaths = {
      agentBrief: briefingPath,
      agentAnalysis: analysisPath,
      analysisInput,
      analysisScaffold,
      artifactManifest: manifest,
      actionItems,
      feishuCard,
      deployState,
      obsidianOut: output,
      obsidianArchive: archive,
    };
    const passed = verifyDailyRun({ db, runId, runtimePaths, requireDeploy: true });
    assert.equal(passed.ok, true, JSON.stringify(passed.checks));
    for (const item of passed.checks) {
      if (item.status === "ready") {
        assert.equal(item.message, undefined, `passing check ${item.name} must not include a failure message`);
      }
    }
    assert.equal(passed.artifacts.archived_markdown.length, 1);
    const archived = verifyDailyRun({ db, runId, runtimePaths });
    assert.equal(archived.ok, true, JSON.stringify(archived.checks));
    assert.deepEqual(archived.artifacts.staged_markdown, []);
    assert.deepEqual(archived.artifacts.archived_markdown, [markdownName]);

    writeJson(briefingPath, { ...briefing, run_id: "another-run" });
    const mismatchedBriefing = verifyDailyRun({ db, runId, runtimePaths });
    assert.equal(mismatchedBriefing.ok, false);
    assert.equal(mismatchedBriefing.run_id, runId);
    assert.equal(mismatchedBriefing.checks.at(-1).name, "briefing_identity");
    for (const field of ["cursor", "counts", "artifacts"]) {
      assert.equal(Object.hasOwn(mismatchedBriefing, field), false);
    }
    writeJson(briefingPath, briefing);

    // A missing manifest is an ordinary state, not a fault in the verifier: the
    // manifest is optional until artifacts are built, and the reader signals it
    // by returning null. The reason reported for it still has to name the
    // artifact — dereferencing the null reported "cannot read properties of
    // null", which tells the caller nothing about what is missing.
    unlinkSync(manifest);
    const missingManifest = verifyDailyRun({ db, runId, runtimePaths, requireDeploy: true });
    const missingManifestCheck = missingManifest.checks.find((item) => item.name === "artifact_manifest");
    assert.equal(missingManifest.ok, false);
    assert.equal(missingManifestCheck.status, "failed");
    assert.match(missingManifestCheck.message, /artifact manifest is missing/);
    assert.doesNotMatch(missingManifestCheck.message, /Cannot read properties/);
    buildArtifacts({ briefingPath, analysisPath, outputDir: output, feishuPath: feishuCard, actionItemsPath: actionItems, artifactManifestPath: manifest });

    const currentManifest = JSON.parse(readFileSync(manifest, "utf8"));
    writeJson(manifest, { ...currentManifest, run_id: "old-run" });
    const staleManifest = verifyDailyRun({ db, runId, runtimePaths, requireDeploy: true });
    assert.equal(staleManifest.ok, false);
    assert.equal(staleManifest.checks.find((item) => item.name === "artifact_manifest").status, "failed");
    writeJson(manifest, currentManifest);

    unlinkSync(feishuCard);
    const missingFeishu = verifyDailyRun({ db, runId, runtimePaths, requireDeploy: true });
    assert.equal(missingFeishu.ok, false);
    assert.equal(missingFeishu.checks.find((item) => item.name === "feishu_artifact").status, "failed");
    buildArtifacts({ briefingPath, analysisPath, outputDir: output, feishuPath: feishuCard, actionItemsPath: actionItems, artifactManifestPath: manifest });
    const rebuiltMarkdownName = JSON.parse(readFileSync(manifest, "utf8")).files.markdown[0];
    renameSync(join(output, rebuiltMarkdownName), join(archive, rebuiltMarkdownName));

    const originalMessage = analysis.messages[0];
    analysis.messages = [];
    writeJson(analysisPath, analysis);
    const failed = verifyDailyRun({ db, runId, runtimePaths, requireDeploy: true });
    assert.equal(failed.ok, false);
    assert.equal(failed.checks.find((item) => item.name === "analysis_contract_and_coverage").status, "failed");

    analysis.messages = [{
      ...originalMessage,
      action_state: "proposed",
    }];
    writeJson(analysisPath, analysis);
    const invalidEnum = verifyDailyRun({ db, runId, runtimePaths, requireDeploy: true });
    const analysisCheck = invalidEnum.checks.find((item) => item.name === "analysis_contract_and_coverage");
    assert.equal(invalidEnum.ok, false);
    assert.match(analysisCheck.message, /messages\/0\/action_state/);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("daily verification resolves run-scoped files for daily-wf runs and default files for legacy runs", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-daily-verification-paths-"));
  const db = createTestDb();
  try {
    const seedRun = ({ runId, emailIndex, runtime, date }) => {
      db.prepare(`INSERT INTO pipeline_runs
        (run_id, pipeline, start_index, end_index, input_count, status, created_at, completed_at)
        VALUES (?, 'daily', 0, ?, 1, 'completed', ?, ?)`)
        .run(runId, emailIndex, "2026-08-27T08:00:00+08:00", "2026-08-27T08:01:00+08:00");
      for (const eventName of ["daily_started", "briefing_ready", "analysis_started", "analysis_completed", "artifacts_built", "deploy_started", "deploy_completed"]) {
        recordPipelineEvent(db, { runId, eventName, inputCount: 1 });
      }
      mkdirSync(runtime.obsidianOut, { recursive: true });
      mkdirSync(runtime.obsidianArchive, { recursive: true });
      const briefing = {
        schema_version: 2,
        pipeline: "daily",
        source: "local-db",
        run_id: runId,
        cursor: { start_exclusive: 0, end_inclusive: emailIndex, committed: true },
        generated_at: "2026-08-27T08:00:00+08:00",
        new_count: 1,
        meta: { date, total: 1 },
        emails: [{ mail_index: emailIndex, message_id: `verification-mail-${emailIndex}`, level: "P1", subject: "Run-scoped verification", from: "sender@example.com", date, text: "body" }],
      };
      const analysis = {
        schema_version: 1,
        pipeline: "daily",
        run_id: runId,
        counts: { total: 1, p0: 0, p1: 1, p2: 0 },
        summary: "Run-scoped verification summary",
        messages: [{ message_id: `verification-mail-${emailIndex}`, facts: ["A message exists."], interpretation: "Review it.", action_state: "optional" }],
        connections: [],
        actions: [],
      };
      writeJson(runtime.agentBrief, briefing);
      writeJson(runtime.agentAnalysis, analysis);
      writeJson(runtime.analysisInput, buildDailyAnalysisPack(briefing));
      writeJson(runtime.analysisScaffold, buildAnalysisScaffold(briefing));
      buildArtifacts({
        briefingPath: runtime.agentBrief,
        analysisPath: runtime.agentAnalysis,
        outputDir: runtime.obsidianOut,
        feishuPath: runtime.feishuCard,
        actionItemsPath: runtime.actionItems,
        artifactManifestPath: runtime.artifactManifest,
      });
      const manifest = JSON.parse(readFileSync(runtime.artifactManifest, "utf8"));
      for (const markdownName of manifest.files.markdown) {
        renameSync(join(runtime.obsidianOut, markdownName), join(runtime.obsidianArchive, markdownName));
      }
      writeJson(runtime.deployState, { [date]: { status: "done", run_id: runId } });
    };

    const firstEmail = insertEmail(db, { message_id: "verification-run-mail-1", subject: "Run verification" });
    const runId = "daily-wf-2026-08-27-00000000-0000-4000-8000-000000000001";
    seedRun({ runId, emailIndex: firstEmail, runtime: dailyWorkflowRunPaths(runId), date: "2026-08-27" });
    const runScoped = verifyDailyRun({ db, runId, requireDeploy: true });
    assert.equal(runScoped.ok, true, JSON.stringify(runScoped.checks));
    assert.equal(runScoped.artifacts.archived_markdown.length, 1);

    const secondEmail = insertEmail(db, { message_id: "verification-legacy-mail-1", subject: "Legacy verification" });
    const legacyRunId = "daily-legacy-2026-08-27-old";
    seedRun({ runId: legacyRunId, emailIndex: secondEmail, runtime: paths, date: "2026-08-27" });
    const legacy = verifyDailyRun({ db, runId: legacyRunId, requireDeploy: true });
    assert.equal(legacy.ok, true, JSON.stringify(legacy.checks));
    assert.equal(legacy.artifacts.archived_markdown.length, 1);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
