#!/usr/bin/env node
/**
 * Pipeline orchestrator — Agent-driven architecture.
 *
 * Three phases, Agent sits between mechanical and write:
 *
 *   Phase 1 (Mechanical): local cursor window → data/agent-briefing.json
 *   Phase 2 (Agent):      Agent reads briefing, writes .md to data/obsidian-output/
 *   Phase 3 (Deploy):     Deploy .md files to Obsidian vault + send Feishu
 *
 * The Agent (Codex) does ALL analysis and content generation.
 * This script only handles mechanical I/O and file placement.
 *
 * Usage:
 *   node run-all.js                          # build briefing + deploy if output exists
 *   node run-all.js --fetch                  # explicit sync + local pipeline
 *   node run-all.js --init                   # init mode (pagination, all attachments)
 *   node run-all.js --mechanical             # Phase 1 only, stop for Agent
 *   node run-all.js --deploy                 # Phase 3 only (deploy existing output)
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync, unlinkSync, renameSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "../../src/config.js";
import { isolationExecArgv } from "../../src/cli/exec-argv.js";
import { assertContract, validateAnalysisAgainstBriefing } from "../../src/contracts/index.js";
import { buildActionItems, buildFeishuEnvelope, buildMarkdownArtifact } from "../../src/artifacts/index.js";
import { buildDailyBriefing, loadLocalInboundEmails, loadLocalReplySignals } from "../../src/services/local-briefing.js";
import { paths } from "../../src/paths.js";
import { cstDateFromTimestamp, cstDateStr, previousDate } from "../../src/util.js";
import { getDb, initSchema, closeDb, cleanupZombieRuns } from "../../src/db/index.js";
import { openReadOnlyDb } from "../../src/db/read-only.js";
import { hashBytes } from "../../src/workspace/canonical.js";
import { createDeliveryCoordinator } from "../../src/services/delivery-coordinator.js";
import { archiveBriefingEmails } from "../../src/services/daily-pending.js";
import { buildLegacyDailyReportPayload, resolveWebuiMarkdownForRuntime, upsertDailyReport } from "../../src/services/daily-report-store.js";
import { replacePath } from "../../src/install/atomic.js";
import {
  beginPipelineRun,
  commitPipelineRun,
  failPipelineRun,
  markPipelineRunCompleted,
  readPipelineCursor,
  readPipelineRun,
  recoverStalePipelineRuns,
} from "../../src/services/pipeline-cursor.js";
import {
  recoverCommittedBriefing,
  withCommitStatus,
} from "../../src/services/pipeline-briefing-recovery.js";
import {
  buildPipelineResultData,
  createPipelineAgentResult,
} from "../../src/services/pipeline-agent-result.js";
import {
  readPipelineEvents,
  recordPipelineEvent,
} from "../../src/services/pipeline-telemetry.js";
import { currentDailyArtifactManifest, listRunMarkdown, readArtifactManifest, loadDeclaredAnalysisContext, assertManifestAnalysis } from "../../src/services/pipeline-artifacts.js";
import { deploymentStateForRun } from "../../src/services/deploy-state.js";
import { errorAgentResult, writeAgentResult } from "../../src/cli/agent-result.js";
import {
  hasLegacyDeploymentStarted, legacyDailyNotificationReceipt, notificationRuntimeNow, sanitizeLarkMd,
  sendLegacyDailyNotification,
} from "../../src/services/patrol-notification.js";
import { prepareDailyAgentInputs } from "../../src/services/daily-mechanical.js";
import { assertNoPendingDailyReservation } from "../../src/services/daily-workflow.js";
import { assertLegacyDailyUnowned, legacyDailyDateFromRun, legacyDailyRunId,
  withDailyWorkflowGate, workflowDateFromRun } from "../../src/services/daily-workflow-state.js";

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const args = process.argv.slice(2);

const INIT_MODE = args.includes("--init");
const doFetch = args.includes("--fetch");
const mechanicalOnly = args.includes("--mechanical");
const deployOnly = args.includes("--deploy") || args.includes("--write");
const dateArg = args.find(a => !a.startsWith("--"));
const invalidDate = dateArg && !/^\d{4}-\d{2}-\d{2}$/.test(dateArg);
const today = cstDateStr(notificationRuntimeNow());
const date = dateArg || today;
const AGENT_JSON = process.env.ZYMAIL_AGENT_JSON === "1";
// Opt-in: the daily email-digest Markdown exists only to feed the Obsidian
// vault. With it off, deploy still delivers the Feishu card and action items.
const DAILY_DIGEST_ENABLED = config.dailyDigestEnabled;
const COMMAND_NAME = process.env.ZYMAIL_COMMAND
  || (deployOnly ? "deploy" : mechanicalOnly ? "mechanical" : INIT_MODE ? "init" : "daily");
const pipelineContext = {
  phase: deployOnly ? "deploy" : "mechanical",
  briefing: null,
  run: null,
  steps: [],
  phaseEvents: [],
  telemetryWarnings: [],
};

function log(...values) {
  if (AGENT_JSON) console.error(...values);
  else console.log(...values);
}

function stepErrorMessage(error) {
  return String(error?.stderr || error?.message || error || "step failed")
    .replace(/(^|[\s("'=])(?:\/(?:Users|home|private\/var|var\/folders|tmp|opt|usr\/local)\/|[A-Za-z]:[\\/])[^\s"'`,;)]*/g, "$1[path]")
    .replace(/\s+/g, " ")
    .slice(0, 300);
}

function setStep(name, status, details = {}) {
  const existing = pipelineContext.steps.find((step) => step.name === name);
  if (existing) {
    Object.assign(existing, { status, ...details });
    return existing;
  }
  const step = { name, status, ...details };
  pipelineContext.steps.push(step);
  return step;
}

function rememberPhaseEvent(event) {
  if (!event) return;
  const existing = pipelineContext.phaseEvents.findIndex((item) => item.event_name === event.event_name);
  if (existing >= 0) pipelineContext.phaseEvents[existing] = event;
  else pipelineContext.phaseEvents.push(event);
}

function hydratePhaseEvents(db, runId) {
  if (!runId) return;
  try {
    for (const event of readPipelineEvents(db, runId)) rememberPhaseEvent(event);
  } catch (error) {
    pipelineContext.telemetryWarnings.push({
      code: "PIPELINE_TELEMETRY_READ_FAILED",
      message: stepErrorMessage(error),
    });
    log(`  [telemetry] read failed: ${stepErrorMessage(error)}`);
  }
}

function recordPhaseEvent(db, runId, eventName, metadata = {}) {
  if (!runId) return null;
  try {
    const result = recordPipelineEvent(db, { runId, eventName, ...metadata });
    rememberPhaseEvent(result.event);
    return result.event;
  } catch (error) {
    pipelineContext.telemetryWarnings.push({
      code: "PIPELINE_TELEMETRY_WRITE_FAILED",
      message: `${eventName}: ${stepErrorMessage(error)}`,
    });
    log(`  [telemetry] ${eventName} failed: ${stepErrorMessage(error)}`);
    return null;
  }
}

function run(command, commandArgs = [], { name = null } = {}) {
  // Several of these children reach the network or send externally
  // (`fetch-unread`, `fetch-sent`, `send-feishu`, `sync-tasks`). `execFileSync`
  // drops the isolation preload exactly like `spawn` does, so without this the
  // process that actually talks to Coremail or Feishu runs unguarded while
  // this orchestrator looks protected.
  const childArgs = command === process.execPath
    ? [...isolationExecArgv(), ...commandArgs]
    : commandArgs;
  const display = [command, ...childArgs].map((value) => JSON.stringify(String(value))).join(" ");
  log(`\n>>> ${display}`);
  const startedAt = Date.now();
  if (name) setStep(name, "running");
  try {
    const output = execFileSync(command, childArgs, {
      encoding: "utf-8",
      cwd: PKG_ROOT,
      stdio: "pipe",
      timeout: 600000,
    });
    if (name) setStep(name, "ready", { duration_ms: Date.now() - startedAt });
    return output;
  } catch (e) {
    if (name) setStep(name, "failed", {
      duration_ms: Date.now() - startedAt,
      error: stepErrorMessage(e),
    });
    console.error(`  Failed: ${stepErrorMessage(e)}`);
    throw e;
  }
}

log(`=== Email Pipeline: ${date} (${INIT_MODE ? "INIT" : "DAILY"}) ===\n`);

function writeJsonAtomic(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temporaryPath, JSON.stringify(value, null, 2) + "\n", "utf8");
    JSON.parse(readFileSync(temporaryPath, "utf8"));
    replacePath(temporaryPath, filePath, { platform: process.platform });
  } catch (error) {
    try { unlinkSync(temporaryPath); } catch { }
    throw error;
  }
}

function clearStaleAgentCard(expectedRunId = null) {
  if (!existsSync(paths.feishuCard)) return;
  let card;
  try { card = JSON.parse(readFileSync(paths.feishuCard, "utf-8")); } catch { return; }
  if (card?.schema_version !== 2 || card.source !== "agent-analysis"
    || (expectedRunId && card.run_id === expectedRunId)) return;
  try {
    unlinkSync(paths.feishuCard);
    log(`  Removed stale Agent Feishu card for run ${card.run_id || "unknown"}`);
  } catch (error) {
    throw new Error(`Cannot remove stale Agent Feishu card: ${error.message}`);
  }
}

function recoverCommittedDailyBriefing(db, snapshotPath) {
  return recoverCommittedBriefing({
    db,
    pipeline: "daily",
    briefingPath: paths.agentBrief,
    reportDate: date,
    acceptsRun: run => !workflowDateFromRun(run.runId),
    dateFromRun: run => legacyDailyDateFromRun(run.runId),
    buildBriefing: (run) => {
      const emails = loadLocalInboundEmails(db, run);
      const sentEmails = loadLocalReplySignals(db, {
        endIndex: run.endIndex,
        sinceDate: previousDate(date),
      });
      return buildDailyBriefing({
        emails,
        sentEmails,
        date,
        run,
      });
    },
    writeBriefing: writeJsonAtomic,
    mirrorBriefings: [snapshotPath],
    log,
  })?.run.runId ?? null;
}

function readJsonIfPresent(filePath) {
  if (!existsSync(filePath)) return null;
  try { return JSON.parse(readFileSync(filePath, "utf-8")); } catch { return null; }
}

function stagedMarkdownFiles(briefing = null) {
  if (briefing?.run_id) {
    if (!DAILY_DIGEST_ENABLED) return [];
    // Legacy output without a manifest is deployable only when its own
    // frontmatter names this run. An existing mismatched manifest never falls
    // back to scanning unrelated files.
    if (!existsSync(paths.artifactManifest)) return listRunMarkdown({
      directory: paths.obsidianOut, runId: briefing.run_id,
    });
    const manifest = currentDailyArtifactManifest(paths.artifactManifest, briefing);
    return manifest ? listRunMarkdown({
      directory: paths.obsidianOut,
      runId: briefing.run_id,
      filenames: manifest.files.markdown,
    }) : [];
  }
  if (!existsSync(paths.obsidianOut)) return [];
  const files = readdirSync(paths.obsidianOut).filter((name) => name.endsWith(".md")).sort();
  if (!existsSync(paths.artifactManifest)) return files;
  try {
    const manifest = readArtifactManifest(paths.artifactManifest);
    const allowed = new Set(manifest.files.markdown);
    return files.filter((name) => allowed.has(name));
  } catch {
    // Invalid or legacy manifests are handled by deploy validation after the
    // immutable briefing snapshot is loaded. Keep the legacy staging check
    // available so unrelated historical output is not silently hidden.
    return files;
  }
}

/**
 * Whether this run already has staged output waiting for `zy-mail deploy`.
 * With the Obsidian digest enabled that is the staged Markdown; with it
 * disabled the artifact manifest is the only durable proof that build-artifacts
 * already ran for the recovered run.
 */
function stagedOutputReady(briefing) {
  const manifest = currentDailyArtifactManifest(paths.artifactManifest, briefing);
  if (!manifest) return false;
  if (briefing.analysis_contract === "agent-analysis-v2") {
    try {
      const analysis = readJsonIfPresent(paths.agentAnalysis);
      const options = loadDeclaredAnalysisContext({ analysis, briefing, runId: briefing.run_id });
      validateAnalysisAgainstBriefing(analysis, briefing, options);
      assertManifestAnalysis(manifest, analysis, options);
      if (JSON.stringify(readJsonIfPresent(paths.actionItems)) !== JSON.stringify(buildActionItems({ briefing, analysis, ...options }))) return false;
      if (!manifest.files.feishu_card || JSON.stringify(readJsonIfPresent(paths.feishuCard)) !== JSON.stringify(buildFeishuEnvelope({ briefing, analysis, ...options }))) return false;
      if (DAILY_DIGEST_ENABLED) {
        const expected = buildMarkdownArtifact({ briefing, analysis, ...options });
        if (manifest.files.markdown.length !== 1 || manifest.files.markdown[0] !== expected.filename
          || readFileSync(resolve(paths.obsidianOut, expected.filename), "utf8") !== expected.markdown) return false;
      }
    } catch { return false; }
  }
  return DAILY_DIGEST_ENABLED
    ? stagedMarkdownFiles(briefing).length === manifest.files.markdown.length
    && manifest.files.markdown.length > 0
    : manifest.files.markdown.length === 0;
}

function currentDeployBriefing(snapshotPath) {
  for (const filePath of [snapshotPath, paths.agentBrief]) {
    const briefing = readJsonIfPresent(filePath);
    if (briefing?.run_id) return briefing;
  }
  return null;
}

function legacyReportDate(briefing, run) {
  return legacyDailyDateFromRun(run?.runId) || briefing?.meta?.date || cstDateFromTimestamp(run?.createdAt) || null;
}

function historicalLocalOnly(briefing, run, db) {
  const runId = run?.runId ?? briefing?.run_id;
  const reportDate = legacyReportDate(briefing, run) || date;
  const explicitDates = [date, reportDate, briefing?.meta?.date];
  if (!legacyDailyDateFromRun(runId)) explicitDates.push(cstDateFromTimestamp(run?.createdAt));
  if (explicitDates.every(candidate => !candidate || candidate === today)) return null;
  rememberPipelineContext({ briefing, run });
  const notification = db && run?.pipeline === "daily" ? legacyDailyNotificationReceipt(db, runId, {
    priorAttempt: run.status === "completed" || hasLegacyDeploymentStarted(db, runId),
  }) : null;
  return pipelineResult({
    status: "blocked",
    code: "DAILY_LEGACY_HISTORICAL_LOCAL_ONLY",
    message: "A historical legacy daily run permits local verification and original notification readback",
    sideEffects: { localRead: true },
    extraData: { report_date: reportDate, ...(notification ? { notification } : {}),
      ...(notification?.message_id ? { notification_next_action: { command: "send-feishu", args: ["--reconcile", runId] } } : {}) },
    nextAction: runId ? { code: "VERIFY_LEGACY_DAILY_LOCAL", command: "pipeline", args: ["verify", "--run-id", runId] } : null,
  });
}

function preflightLegacyDeploy(snapshotPath) {
  const briefing = currentDeployBriefing(snapshotPath) ?? readJsonIfPresent(snapshotPath);
  if (!briefing?.run_id || !existsSync(paths.db)) return historicalLocalOnly(briefing);
  const db = openReadOnlyDb();
  try {
    return historicalLocalOnly(briefing, readPipelineRun(db, briefing.run_id), db);
  } finally { db.close(); }
}

function deployFeishuCard(db, run, briefing, card, priorAttempt) {
  let payload = card;
  if (card?.schema_version === 2 && card.source === "agent-analysis") {
    if (card.pipeline !== "daily" || card.run_id !== run.runId)
      throw new Error("Agent Feishu card run_id does not match the staged daily briefing");
    payload = card.card;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Feishu card payload must be an object");
  sanitizeLarkMd(payload);
  return sendLegacyDailyNotification(db, {
    runId: run.runId, reportDate: legacyReportDate(briefing, run), priorAttempt, card: payload,
  });
}

function notificationOutcome(receipt, runId, completedCode, message = "Daily deployment completed") {
  if (receipt?.state === "sent_unverified" && receipt.message_id) return {
    status: "sent_unverified", code: "DEPLOY_SENT_UNVERIFIED",
    message: "Local deployment completed; Feishu accepted the original notification",
    nextAction: { code: "VERIFY_FEISHU_DELIVERY", command: "send-feishu", args: ["--reconcile", runId] },
  };
  if (["unknown", "unconfirmable", "sent_unverified"].includes(receipt?.state)) return {
    status: "sent_unverified", code: "DEPLOY_NOTIFICATION_UNCONFIRMABLE",
    message: "Local deployment completed; the original Feishu notification has no readable provider receipt",
  };
  return { code: completedCode, message };
}

function currentCompletedArtifactsReady({ briefing, analysis, run, manifest } = {}) {
  if (!briefing?.run_id || !analysis?.run_id || !run || run.status !== "completed" || !manifest) return false;
  try {
    const options = loadDeclaredAnalysisContext({ analysis, briefing, runId: briefing.run_id });
    validateAnalysisAgainstBriefing(analysis, briefing, options);
    assertManifestAnalysis(manifest, analysis, options);
    if (manifest.run_id !== briefing.run_id || manifest.pipeline !== briefing.pipeline
      || JSON.stringify(manifest.cursor) !== JSON.stringify(briefing.cursor)
      || JSON.stringify(manifest.counts) !== JSON.stringify(analysis.counts)) return false;

    const actionItems = readJsonIfPresent(paths.actionItems);
    if (!actionItems || JSON.stringify(actionItems) !== JSON.stringify(buildActionItems({ briefing, analysis, ...options }))) return false;

    const expectedMarkdown = manifest.files?.markdown || [];
    if (DAILY_DIGEST_ENABLED && briefing.emails.length > 0 && expectedMarkdown.length === 0) return false;
    if (listRunMarkdown({
      directory: paths.obsidianOut,
      runId: briefing.run_id,
      filenames: expectedMarkdown,
    }).length > 0) return false;
    if (expectedMarkdown.some((filename) => !listRunMarkdown({
      directory: paths.obsidianArchive,
      runId: briefing.run_id,
      filenames: [filename],
    }).includes(filename))) return false;

    if (manifest.files.feishu_card) {
      const card = readJsonIfPresent(paths.feishuCard);
      if (!card) return false;
      assertContract("feishu-envelope-v2", card);
      if (card.run_id !== briefing.run_id || card.pipeline !== briefing.pipeline) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function prepareAgentInputs(briefing) {
  return prepareDailyAgentInputs({ db: getDb(), briefing, accountNamespace: config.credentials.account });
}

function rememberPipelineContext({ briefing = null, run = null, phase = null } = {}) {
  if (briefing) pipelineContext.briefing = briefing;
  if (run) pipelineContext.run = run;
  if (phase) pipelineContext.phase = phase;
}

function pipelineSideEffects() {
  const feishuEnabled = deployOnly && config.has("feishu");
  return {
    localRead: true,
    localWrite: true,
    remoteRead: doFetch || feishuEnabled,
    remoteWrite: doFetch || feishuEnabled,
    externalNotification: feishuEnabled,
  };
}

function pipelineResult({
  status = "ready",
  code,
  message,
  phase = pipelineContext.phase,
  nextAction = null,
  extraData = {},
  sideEffects = pipelineSideEffects(),
} = {}) {
  return createPipelineAgentResult({
    command: COMMAND_NAME,
    status,
    code,
    message,
    phase,
    run: pipelineContext.run,
    briefing: pipelineContext.briefing,
    steps: pipelineContext.steps,
    sideEffects,
    nextAction,
    warnings: pipelineContext.telemetryWarnings,
    extraData: { date, ...extraData, phase_events: pipelineContext.phaseEvents },
  });
}

function runShadowDeliveryWithoutMarkdown(db, snapshotPath) {
  if (!existsSync(paths.agentAnalysis) || !existsSync(snapshotPath)) return null;

  let analysis;
  let snapshot;
  try {
    analysis = JSON.parse(readFileSync(paths.agentAnalysis, "utf8"));
    snapshot = JSON.parse(readFileSync(snapshotPath, "utf8"));
  } catch {
    return null;
  }
  if (!analysis || !snapshot || analysis.run_id !== snapshot.run_id
    || analysis.pipeline !== "daily"
    || !analysis.run_id) return null;
  const run = readPipelineRun(db, analysis.run_id);
  if (!run || run.pipeline !== "daily" || !["ready", "completed"].includes(run.status)) return null;

  let actionItems = null;
  if (existsSync(paths.actionItems)) {
    try { actionItems = JSON.parse(readFileSync(paths.actionItems, "utf8")); } catch { }
  }
  const hasActionItems = Array.isArray(actionItems) && actionItems.length > 0;
  const hasFeishuCard = config.has("feishu") && existsSync(paths.feishuCard);
  const priorAttempt = hasLegacyDeploymentStarted(db, run.runId);
  let notification = legacyDailyNotificationReceipt(db, run.runId, { priorAttempt });
  const coordinator = createDeliveryCoordinator({
    db,
    runActionItems: () => {
      run(process.execPath, [resolve(PKG_ROOT, "scripts/pipeline/upsert-action-items.js")], { name: "action_items" });
      return { status: "confirmed" };
    },
    runFeishu: () => {
      const card = JSON.parse(readFileSync(paths.feishuCard, "utf8"));
      notification = deployFeishuCard(db, run, snapshot, card, priorAttempt);
      setStep("feishu_send", notification.state);
      return notification.state === "skipped_not_configured" ? { status: "skipped" }
        : { status: "sent_unverified", reason_code: notification.message_id ? "FEISHU_READBACK_PENDING" : "PROVIDER_READBACK_UNAVAILABLE" };
    },
    runDirectReport: () => ({ status: "confirmed" }),
  });
  const delivery = coordinator.registerAnalysis({
    run_id: analysis.run_id,
    pipeline: analysis.pipeline,
    snapshot_hash: hashBytes("delivery-snapshot", 1, readFileSync(snapshotPath)),
    analysis_hash: hashBytes("delivery-analysis", 1, readFileSync(paths.agentAnalysis)),
    staged_markdown: false,
    has_action_items: hasActionItems,
    feishu_enabled: hasFeishuCard,
  });
  if (hasActionItems) coordinator.execute(delivery.delivery_id, "action_items");
  if (hasFeishuCard) coordinator.execute(delivery.delivery_id, "feishu");
  coordinator.execute(delivery.delivery_id, "direct_report");
  const completed = coordinator.complete(delivery.delivery_id);
  if (completed.pipeline_status === "completed" && run.status === "ready") markPipelineRunCompleted(db, run.runId);
  return { ...completed, notification };
}

function pipelineErrorResult(error) {
  const retryableError = new Error(error?.message || String(error || "pipeline failed"));
  retryableError.retryable = error?.retryable === true;
  return errorAgentResult({
    command: COMMAND_NAME,
    error: retryableError,
    data: buildPipelineResultData({
      phase: pipelineContext.phase,
      run: pipelineContext.run,
      briefing: pipelineContext.briefing,
      steps: pipelineContext.steps,
      extraData: { date },
    }),
    sideEffects: pipelineSideEffects(),
    nextAction: {
      code: pipelineContext.phase === "deploy" ? "REVIEW_DEPLOY_FAILURE" : "REVIEW_DAILY_FAILURE",
      path_refs: { root: "ZYMAIL_HOME", briefing: "data/agent-briefing.json", output_dir: "data/obsidian-output" },
    },
  });
}

async function main() {
  if (invalidDate) {
    if (AGENT_JSON) return pipelineResult({
      status: "failed",
      code: "INVALID_PIPELINE_DATE",
      message: "Invalid pipeline date; expected YYYY-MM-DD",
    });
    console.error("Invalid pipeline date; expected YYYY-MM-DD");
    process.exitCode = 1;
    return null;
  }
  const snapshotPath = resolve(paths.obsidianOut, ".briefing-snapshot.json");
  if (deployOnly) {
    const historical = preflightLegacyDeploy(snapshotPath);
    if (historical) {
      log(historical.message);
      if (!AGENT_JSON) process.exitCode = 2;
      return historical;
    }
  }
  const db = getDb();
  try {
    initSchema(db);
    assertNoPendingDailyReservation(db, today, config.credentials.account ?? '');
  } catch (error) {
    closeDb();
    throw error;
  }
  const zombieCount = cleanupZombieRuns(db);
  if (zombieCount > 0) log(`  Cleaned ${zombieCount} zombie run(s)`);
  const staleCount = recoverStalePipelineRuns(db, {
    pipeline: 'daily',
    olderThanMs: 60 * 60 * 1000,
    now: new Date().toISOString(),
  });
  if (staleCount > 0) log(`  Recovered ${staleCount} stale pipeline run(s)`);

  let currentPipelineRun = null;
  try {
    // ═══ PHASE 1: MECHANICAL ═══
    if (!deployOnly) {
      const snapshotPath = resolve(paths.obsidianOut, ".briefing-snapshot.json");
      if (!existsSync(paths.obsidianOut)) mkdirSync(paths.obsidianOut, { recursive: true });
      const briefingRecovered = recoverCommittedDailyBriefing(db, snapshotPath);
      if (briefingRecovered) {
        rememberPipelineContext({
          run: readPipelineRun(db, briefingRecovered),
          briefing: readJsonIfPresent(paths.agentBrief),
        });
        await prepareAgentInputs(pipelineContext.briefing);
        hydratePhaseEvents(db, briefingRecovered);
        recordPhaseEvent(db, briefingRecovered, "briefing_ready", {
          inputCount: pipelineContext.run?.inputCount,
        });
      }

      if (doFetch) {
        if (briefingRecovered) {
          log(`  Committed daily run ${briefingRecovered} already exists for today; skipping remote fetch.`);
        } else {
          log("=== Phase 1: Fetch + Extract ===");
          const outputId = "daily-" + Date.now() + "-" + process.pid;
          const fetchedEmailsPath = resolve(paths.data, "unread-" + outputId + ".json");
          run(process.execPath, [
            resolve(PKG_ROOT, "scripts/pipeline/fetch-unread.js"),
            "--output-id",
            outputId,
            ...(INIT_MODE ? ["--init"] : []),
          ]);

          // Sync sent folder — peer-grade data source alongside inbox.
          // Sent never enters briefing emails[]; it only backs replied_by_me
          // matching so already-replied P0 mail is not re-flagged as urgent.
          // Idempotent upsert (ON CONFLICT message_id) + client-side dedup.
          const SENT_WINDOW = 3; // days — covers daily window + weekend lag
          run(process.execPath, [
            resolve(PKG_ROOT, "scripts/pipeline/fetch-sent.js"),
            "--days",
            String(SENT_WINDOW),
          ]);

          // Skip extract only when nothing was fetched (backfill-only run produces []).
          // API mode (_api_source=readMessage) must NOT skip: extract-attachments.js's
          // API branch (processApiAttachments) is the only place that downloads
          // attachment binaries via downloadAttachment — fetch-unread.js only
          // pre-writes metadata. Skipping here left attachments metadata-only
          // (parsed_path NULL): WebUI showed "not extracted" with no download button.
          let skipExtract = false;
          if (existsSync(fetchedEmailsPath)) {
            try {
              const sample = JSON.parse(readFileSync(fetchedEmailsPath, "utf-8"));
              skipExtract = sample.length === 0;
            } catch (e) { console.warn("[fs] read unread file failed:", e.message); }
          } else {
            skipExtract = true; // No unread file at all
          }
          if (skipExtract) {
            log("  Skipping extract-attachments (API mode or no new emails)");
          } else {
            run(process.execPath, [
              resolve(PKG_ROOT, "scripts/pipeline/extract-attachments.js"),
              ...(INIT_MODE ? ["--init"] : []),
              outputId,
            ]);
          }
        }
      }

      let attAnalysis = [];
      if (doFetch && !briefingRecovered && existsSync(paths.attAnalysis)) {
        try { attAnalysis = JSON.parse(readFileSync(paths.attAnalysis, "utf-8")); }
        catch (e) { console.warn("[fs] read att-analysis failed:", e.message); }
      }

      clearStaleAgentCard(briefingRecovered);
      const hasStagedOutput = stagedOutputReady(pipelineContext.briefing);
      if (hasStagedOutput) {
        log("\n═══ Agent output is already staged ═══");
        log("No new daily cursor run was started. Deploy the staged output first:");
        log("  zy-mail deploy");
        if (!pipelineContext.briefing) {
          rememberPipelineContext({ briefing: readJsonIfPresent(snapshotPath) });
        }
        if (!briefingRecovered) {
          await prepareAgentInputs(pipelineContext.briefing);
        }
        setStep("mechanical", "ready");
        return pipelineResult({
          code: "DAILY_OUTPUT_STAGED",
          message: DAILY_DIGEST_ENABLED
            ? "Daily Markdown output is staged for deployment"
            : "Daily artifacts are staged for deployment (Obsidian digest disabled)",
          nextAction: {
            code: "DEPLOY_STAGED_OUTPUT",
            briefing_path: paths.agentBrief,
            output_dir: paths.obsidianOut,
          },
        });
      }
      if (briefingRecovered) {
        log("\n═══ Phase 1 briefing is ready ═══");
        log("Agent: Read this run with zy-mail pipeline analysis-read --input <request.json> --agent-json; consume every page before analysis.");
        setStep("mechanical", "ready");
        return pipelineResult({
          code: "DAILY_BRIEFING_READY",
          message: "Daily briefing is ready for Agent analysis",
          nextAction: {
            code: "ANALYZE_BRIEFING",
            briefing_path: paths.agentBrief,
            output_dir: paths.obsidianOut,
          },
        });
      }

      // A card is a transient output for one daily run. Once there is no
      // staged Markdown left to deploy, an old Agent card must not be reused
      // as the card for the next local cursor window.
      clearStaleAgentCard();
      currentPipelineRun = beginPipelineRun(db, "daily", { runId: legacyDailyRunId(date), now: new Date().toISOString() });
      rememberPipelineContext({ run: currentPipelineRun });
      recordPhaseEvent(db, currentPipelineRun.runId, "daily_started", {
        inputCount: currentPipelineRun.inputCount,
      });
      try {
        const allEmails = loadLocalInboundEmails(db, currentPipelineRun);
        log(
          `Local daily window: ${allEmails.length} inbound email(s) `
          + `(start_index=${currentPipelineRun.startIndex}, end_index=${currentPipelineRun.endIndex})`
        );
        const yesterdayCST = previousDate(date);
        const sentEmails = loadLocalReplySignals(db, {
          endIndex: currentPipelineRun.endIndex,
          sinceDate: yesterdayCST,
        });
        if (sentEmails.length > 0) {
          log(`  + Sent emails for replied-match: ${sentEmails.length}`);
        }

        const generatedAt = new Date().toISOString();
        const stagedBriefing = buildDailyBriefing({
          emails: allEmails,
          attAnalysis,
          sentEmails,
          date,
          run: currentPipelineRun,
          generatedAt,
        });
        const briefingPath = paths.agentBrief;
        writeJsonAtomic(briefingPath, stagedBriefing);
        currentPipelineRun = commitPipelineRun(db, currentPipelineRun, {
          briefingPath,
          now: new Date().toISOString(),
        });
        const briefing = withCommitStatus(stagedBriefing, true);
        assertContract("briefing-v2", briefing);
        writeJsonAtomic(briefingPath, briefing);
        writeJsonAtomic(snapshotPath, briefing);
        rememberPipelineContext({ run: currentPipelineRun, briefing });
        await prepareAgentInputs(briefing);
        recordPhaseEvent(db, currentPipelineRun.runId, "briefing_ready", {
          inputCount: briefing.emails.length,
          attachmentCount: briefing.emails.reduce((total, email) => total + (email.attachments?.length || 0), 0),
          warningCount: Array.isArray(briefing.warnings) ? briefing.warnings.length : 0,
        });
        setStep("mechanical", "ready");

        log(
          `\n  → agent-briefing.json (${briefing.emails.length} local window email(s), `
          + `${briefing.dates.length} dates, ${briefing.threads.length} threads, `
          + `run_id=${briefing.run_id})`
        );

        // Persist effective classifications for future local consumers.
        try {
          const classifyStmt = db.prepare(`
            INSERT INTO classifications (email_id, level, classified_by)
            VALUES ((SELECT id FROM emails WHERE message_id = ? LIMIT 1), ?, 'rule')
            ON CONFLICT DO NOTHING
          `);
          db.transaction((rows) => {
            for (const r of rows) {
              try { classifyStmt.run(...r); } catch (e) { console.warn("[db] classify upsert failed:", e.message); }
            }
          })(briefing.emails.filter(e => e.message_id).map(e => [e.message_id, e.level]));
        } catch (e) { console.warn("[db] classification persist failed:", e.message); }
      } catch (error) {
        if (currentPipelineRun?.status === "staging") {
          try { currentPipelineRun = failPipelineRun(db, currentPipelineRun.runId, error); } catch (failError) {
            console.error("[db] daily run failure update failed:", failError.message);
          }
        }
        throw error;
      }

      if (mechanicalOnly) {
        log("\n═══ Phase 1 complete ═══");
        log("Agent: Read this run with zy-mail pipeline analysis-read --input <request.json> --agent-json; consume every page before analysis.");
        if (DAILY_DIGEST_ENABLED) log(`       Write .md digests to ${paths.obsidianOut}`);
        else log("       Obsidian digest disabled: skip .md, run zy-mail deploy directly");
        log("       Then: npm run deploy [--init]");
        return pipelineResult({
          code: "DAILY_BRIEFING_READY",
          message: "Daily briefing is ready for Agent analysis",
          nextAction: {
            code: "ANALYZE_BRIEFING",
            briefing_path: paths.agentBrief,
            output_dir: paths.obsidianOut,
          },
        });
      }

      // If no Agent output exists, stop for Agent
      const outputDir = paths.obsidianOut;
      const hasOutput = stagedOutputReady(readJsonIfPresent(paths.agentBrief));

      if (!hasOutput) {
        log("\n═══ No Agent output found ═══");
        log(`Phase 1 (briefing) is ready at ${paths.agentBrief} (ZYMAIL_HOME/data/agent-briefing.json)`);
        log("The Agent (Codex) should now:");
        log("  1. Read the run using zy-mail pipeline analysis-read --input <request.json> --agent-json");
        log(`  2. Analyze all emails once, then submit ${pipelineContext.briefing?.analysis_contract || 'agent-analysis-v1'}`);
        if (DAILY_DIGEST_ENABLED) log(`  3. Build deterministic artifacts and .md files in ${paths.obsidianOut}`);
        else log("  3. Obsidian digest disabled: skip .md output entirely");
        log("  4. Then: npm run deploy [--init]");
        return pipelineResult({
          code: "DAILY_BRIEFING_READY",
          message: "Daily briefing is ready for Agent analysis",
          nextAction: {
            code: "ANALYZE_BRIEFING",
            briefing_path: paths.agentBrief,
            output_dir: paths.obsidianOut,
          },
        });
      }
    }

    // ═══ PHASE 3: DEPLOY ═══
    pipelineContext.phase = "deploy";
    log("\n=== Phase 3: Deploy ===");

    const outputDir = paths.obsidianOut;
    const initArgs = INIT_MODE ? ["--init"] : [];

    // Resolve the current immutable run before consulting the legacy date-keyed
    // deploy state. A same-day entry belongs to one exact run, not to the date.
    const currentBriefing = currentDeployBriefing(snapshotPath);
    const currentAnalysis = readJsonIfPresent(paths.agentAnalysis);
    const currentRun = currentBriefing?.run_id ? readPipelineRun(db, currentBriefing.run_id) : null;
    const historical = historicalLocalOnly(currentBriefing, currentRun, db);
    if (historical) {
      log(historical.message);
      if (!AGENT_JSON) process.exitCode = 2;
      return historical;
    }
    const deployStatePath = paths.deployState;
    let deployState = {};
    try { deployState = JSON.parse(readFileSync(paths.deployState, "utf-8")); } catch { }
    let currentManifest = null;
    try { currentManifest = readArtifactManifest(paths.artifactManifest); } catch { }
    const stateDecision = deploymentStateForRun({
      state: deployState,
      date,
      runId: currentBriefing?.run_id,
      pipelineRunStatus: currentRun?.status,
      artifactReady: currentCompletedArtifactsReady({
        briefing: currentBriefing,
        analysis: currentAnalysis,
        run: currentRun,
        manifest: currentManifest,
      }),
    });
    if (stateDecision.decision === "already_done") {
      log(`  Already deployed for ${date} (run ${currentBriefing.run_id}). Skipping Phase 3.`);
      setStep("deploy_state", "ready", { reason: stateDecision.reason, run_id: currentBriefing.run_id });
      rememberPipelineContext({ briefing: currentBriefing, run: currentRun });
      const notification = legacyDailyNotificationReceipt(db, currentRun.runId, {
        priorAttempt: currentRun.status === "completed" && !deployState[date].notification,
      });
      const historicalReceipt = deployState[date].notification && notification.state === "not_attempted"
        ? deployState[date].notification : notification;
      return pipelineResult({
        ...notificationOutcome(historicalReceipt, currentRun.runId, "DEPLOY_ALREADY_DONE", `Daily deployment is already complete for ${date}`),
        phase: "complete", sideEffects: { localRead: true },
        extraData: { report_date: date, notification: historicalReceipt },
      });
    }
    if (stateDecision.decision === "stale") {
      log(`  Ignoring stale deployment state for ${date}: ${stateDecision.reason}`);
      setStep("deploy_state", "stale", { reason: stateDecision.reason });
    }

    // Recheck read-time-only attachment observations before any new delivery.
    // Completed historical runs continue to use their sealed evidence above.
    if (currentBriefing?.analysis_contract === "agent-analysis-v2" && currentAnalysis) {
      loadDeclaredAnalysisContext({
        analysis: currentAnalysis, briefing: currentBriefing,
        runId: currentBriefing.run_id, verifyLocalSources: true
      });
    }
    let stagedMds = stagedMarkdownFiles(currentBriefing);
    const missingRequiredMarkdown = DAILY_DIGEST_ENABLED && stagedMds.length === 0;
    const needsArtifactBuild = missingRequiredMarkdown
      || !existsSync(paths.artifactManifest)
      || (currentBriefing?.analysis_contract === "agent-analysis-v2" && !stagedOutputReady(currentBriefing));
    if (needsArtifactBuild && existsSync(paths.agentAnalysis)) {
      run(process.execPath, [resolve(PKG_ROOT, "scripts/pipeline/build-artifacts.js")], { name: "build_artifacts" });
      stagedMds = stagedMarkdownFiles(currentBriefing);
    }
    if (stagedMds.length === 0) {
      // With the Obsidian digest disabled there is no Markdown by design: a
      // validated analysis plus its artifact manifest is enough to deploy, so
      // the regular deploy below owns it. Otherwise a missing digest is an
      // anomaly and stays with the shadow delivery path.
      const deployableWithoutMarkdown = !DAILY_DIGEST_ENABLED
        && existsSync(paths.agentAnalysis)
        && (currentBriefing?.emails?.length || 0) > 0;
      if (deployableWithoutMarkdown) {
        log("  Obsidian digest disabled — deploying Feishu card and action items without Markdown.");
      } else {
        const shadowDelivery = runShadowDeliveryWithoutMarkdown(db, snapshotPath);
        if (shadowDelivery) {
          rememberPipelineContext({ run: readPipelineRun(db, shadowDelivery.run_id) });
          setStep("delivery_coordinator", shadowDelivery.status === "needs_action" ? "needs_action" : "ready", {
            delivery_id: shadowDelivery.delivery_id,
            pipeline_status: shadowDelivery.pipeline_status,
            reason: "shadow_without_markdown",
          });
          if (["failed", "needs_action"].includes(shadowDelivery.pipeline_status)) {
            throw new Error("Operational delivery failed without staged Markdown");
          }
          return pipelineResult({
            phase: "complete",
            ...notificationOutcome(shadowDelivery.notification, shadowDelivery.run_id, "DEPLOY_COMPLETED_NO_MARKDOWN",
              "Operational delivery completed without staged Markdown"),
            sideEffects: { ...pipelineSideEffects(), remoteRead: false, remoteWrite: shadowDelivery.notification.submitted === true,
              externalNotification: shadowDelivery.notification.submitted === true },
            extraData: { report_date: date, notification: shadowDelivery.notification },
          });
        }
        setStep("deploy", "skipped", { reason: "no_staged_markdown" });
        return pipelineResult({
          phase: "deploy",
          code: "DEPLOY_NO_OUTPUT",
          message: "No staged Markdown output is available for deployment",
          nextAction: { code: "ANALYZE_BRIEFING", briefing_path: paths.agentBrief, output_dir: paths.obsidianOut },
        });
      }
    }
    if (!existsSync(snapshotPath)) {
      throw new Error("Deploy requires .briefing-snapshot.json; staged output was preserved");
    }

    let deployedBriefing = null;
    let deployedRun = null;
    try {
      deployedBriefing = JSON.parse(readFileSync(snapshotPath, "utf-8"));
    } catch (e) {
      throw new Error(`Invalid .briefing-snapshot.json; staged output was preserved: ${e.message}`);
    }
    if (!Array.isArray(deployedBriefing?.emails)) {
      throw new Error("Invalid .briefing-snapshot.json: emails must be an array; staged output was preserved");
    }
    if (deployedBriefing.schema_version === 2 && !deployedBriefing.run_id) {
      throw new Error("Schema version 2 briefing snapshot requires run_id; staged output was preserved");
    }
    if (deployedBriefing.run_id) {
      deployedRun = readPipelineRun(db, deployedBriefing.run_id);
      if (!deployedRun || deployedRun.pipeline !== "daily") {
        throw new Error("Briefing snapshot run_id is not a daily pipeline run; staged output was preserved");
      }
      if (!["ready", "completed"].includes(deployedRun.status)) {
        throw new Error(`Briefing snapshot run is not ready for deploy (${deployedRun.status}); staged output was preserved`);
      }
      if (deployedBriefing.schema_version === 2) {
        if (deployedBriefing.source !== "local-db"
          || deployedBriefing.cursor?.committed !== true
          || deployedBriefing.cursor.start_exclusive !== deployedRun.startIndex
          || deployedBriefing.cursor.end_inclusive !== deployedRun.endIndex) {
          throw new Error("Briefing snapshot cursor metadata does not match its pipeline run; staged output was preserved");
        }
      }
    }
    let artifactManifest = null;
    if (existsSync(paths.artifactManifest)) {
      try {
        artifactManifest = readArtifactManifest(paths.artifactManifest);
      } catch (error) {
        throw new Error(`Invalid artifact manifest; staged output was preserved: ${error.message}`);
      }
      if (!deployedBriefing.run_id || artifactManifest.run_id !== deployedBriefing.run_id) {
        throw new Error("Artifact manifest run_id does not match the staged daily briefing; staged output was preserved");
      }
      if (artifactManifest.pipeline !== deployedBriefing.pipeline) {
        throw new Error("Artifact manifest pipeline does not match the staged daily briefing; staged output was preserved");
      }
      const missingMarkdown = artifactManifest.files.markdown
        .filter((filename) => !existsSync(resolve(outputDir, filename)));
      if (deployedBriefing.emails.length > 0 && missingMarkdown.length > 0) {
        throw new Error(`Artifact manifest Markdown is missing: ${missingMarkdown.join(", ")}; staged output was preserved`);
      }
      stagedMds = artifactManifest.files.markdown
        .filter((filename) => existsSync(resolve(outputDir, filename)));
    }
    if (deployedBriefing.analysis_contract === "agent-analysis-v2" && !stagedOutputReady(deployedBriefing)) {
      throw new Error("Staged artifacts do not match the submitted analysis v2; deployment was not started");
    }
    rememberPipelineContext({ briefing: deployedBriefing, run: deployedRun });
    const priorAttempt = Boolean(deployedRun
      && (deployedRun.status === "completed" || hasLegacyDeploymentStarted(db, deployedRun.runId)));
    let notification = deployedRun ? legacyDailyNotificationReceipt(db, deployedRun.runId, { priorAttempt })
      : { state: "not_attempted" };
    if (deployedRun?.runId) {
      hydratePhaseEvents(db, deployedRun.runId);
      recordPhaseEvent(db, deployedRun.runId, "deploy_started", {
        inputCount: deployedBriefing.emails.length,
        attachmentCount: deployedBriefing.emails.reduce((total, email) => total + (email.attachments?.length || 0), 0),
      });
    }
    const messageIds = deployedBriefing.emails.map((email) => email.message_id).filter(Boolean);

    if (!config.has("obsidian")) {
      log("  Obsidian not configured — skipping vault deploy.");
      setStep("obsidian", "skipped", { reason: "not_configured" });
    } else if (!DAILY_DIGEST_ENABLED) {
      log("  Obsidian daily digest disabled — no Vault write for this run.");
      setStep("obsidian", "skipped", { reason: "daily_digest_disabled" });
    } else {
      run(process.execPath, [
        resolve(PKG_ROOT, "scripts/pipeline/obsidian-writer.js"),
        "--from-dir",
        outputDir,
        ...(artifactManifest ? ["--manifest", paths.artifactManifest] : []),
        ...initArgs,
      ], { name: "obsidian" });
    }

    // Upsert action items from Agent output.
    const actionFile = paths.actionItems;
    if (!existsSync(actionFile)) {
      log("  Warning: action-items.json not found. Action items pipeline skipped.");
      setStep("action_items", "skipped", { reason: "missing" });
    } else {
      let aiContent;
      try {
        aiContent = JSON.parse(readFileSync(actionFile, "utf-8"));
      } catch (e) {
        setStep("action_items", "failed", { error: stepErrorMessage(e) });
        throw new Error(`Invalid action-items.json; staged output was preserved: ${e.message}`);
      }
      if (!Array.isArray(aiContent)) {
        setStep("action_items", "failed", { error: "action-items.json must be an array" });
        throw new Error("Invalid action-items.json: expected an array; staged output was preserved");
      }
      const malformed = aiContent.filter((entry) => !entry?.message_id || !Array.isArray(entry.items));
      if (malformed.length > 0) {
        setStep("action_items", "failed", { error: `${malformed.length} malformed action item entr${malformed.length === 1 ? "y" : "ies"}` });
        throw new Error("Invalid action-items.json entries; staged output was preserved");
      }
      if (aiContent.length === 0) {
        log("  Warning: action-items.json is empty. No action items extracted.");
        setStep("action_items", "skipped", { reason: "empty" });
      } else {
        log(`  Action items: ${aiContent.length} entries with ${aiContent.reduce((sum, entry) => sum + entry.items.length, 0)} total items.`);
        run(process.execPath, [resolve(PKG_ROOT, "scripts/pipeline/upsert-action-items.js")], { name: "action_items" });
      }
    }

    // Feishu operations (tasks sync + card notification).
    if (deployedRun && config.has("feishu") && !priorAttempt) {
      try {
        run(process.execPath, [resolve(PKG_ROOT, "scripts/pipeline/sync-tasks.js")], { name: "feishu_tasks" });
        if (!config.feishu.taskCreationEnabled) {
          setStep("feishu_tasks", "ready", {
            task_creation: "disabled_by_config",
            completion_sync: "enabled",
          });
        }
      } catch (e) {
        setStep("feishu_tasks", "failed", { error: stepErrorMessage(e) });
        log(`  Warning: feishu_tasks failed (${e.message}); continuing to Feishu card and local archive.`);
      }
      run(process.execPath, [
        resolve(PKG_ROOT, "scripts/pipeline/feishu-card.js"),
        ...initArgs,
        "--date",
        date,
        ...(artifactManifest ? ["--manifest", paths.artifactManifest] : []),
      ], { name: "feishu_card" });

      const cardFile = paths.feishuCard;
      if (!existsSync(cardFile)) {
        setStep("feishu_card", "failed", { error: "feishu-card.json was not generated" });
        throw new Error("Feishu card output is missing; staged output was preserved");
      }
      let card;
      try {
        card = JSON.parse(readFileSync(cardFile, "utf-8"));
      } catch (e) {
        setStep("feishu_card", "failed", { error: stepErrorMessage(e) });
        throw new Error(`Feishu card JSON is invalid; staged output was preserved: ${e.message}`);
      }
      if (card?.schema_version === 2 && card.source === "agent-analysis"
        && (!deployedBriefing.run_id || card.run_id !== deployedBriefing.run_id)) {
        setStep("feishu_card", "failed", { error: "run_id mismatch" });
        throw new Error("Agent Feishu card run_id does not match the staged daily briefing");
      }
      notification = deployFeishuCard(db, deployedRun, deployedBriefing, card, priorAttempt);
      setStep("feishu_send", notification.state === "skipped_not_configured" ? "skipped" : notification.state);
    } else {
      const reason = priorAttempt ? "prior_deploy_attempt" : !deployedRun ? "missing_run_identity" : "not_configured";
      setStep("feishu_tasks", "skipped", { reason });
      setStep("feishu_card", "skipped", { reason });
      setStep("feishu_send", "skipped", { reason, notification_state: notification.state });
    }

    // ═══ Cleanup: archive ALL .md from obsidian-output after deploy ═══
    // Move every .md (daily + period digests) to obsidian-archive/ to prevent
    // stale files from polluting future feishu-card.js scans.
    // Non-atomic by nature (per-file rename), but we track failures and refuse
    // to record deploy-state on a partial move so a re-run can recover instead
    // of skipping deploy and leaving residue behind.
    const cleanupDir = paths.obsidianOut;
    const archiveDir = paths.obsidianArchive;
    let archiveFailures = 0;
    if (existsSync(cleanupDir)) {
      if (!existsSync(archiveDir)) mkdirSync(archiveDir, { recursive: true });
      const allMds = readdirSync(cleanupDir)
        .filter((name) => name.endsWith(".md"))
        .filter((name) => !artifactManifest || artifactManifest.files.markdown.includes(name));
      if (allMds.length > 0) {
        for (const filename of allMds) {
          try {
            renameSync(resolve(cleanupDir, filename), resolve(archiveDir, filename));
          } catch (e) {
            archiveFailures++;
            console.warn(`[fs] archive failed for ${filename}:`, e.message);
          }
        }
        const moved = allMds.length - archiveFailures;
        log(`\n  Archived: ${moved}/${allMds.length} .md files → obsidian-archive/`);
      }
    }

    if (archiveFailures > 0) {
      setStep("markdown_archive", "failed", { error: `${archiveFailures} Markdown archive move(s) failed` });
      throw new Error(`${archiveFailures} Markdown archive move(s) failed; staged output and snapshot were preserved`);
    }
    setStep("markdown_archive", "ready");

    let archiveResult;
    try {
      archiveResult = archiveBriefingEmails(db, messageIds);
      if (archiveResult.changes > 0) {
        log(`  Archived: ${archiveResult.changes} briefing emails marked as archived_at=${archiveResult.archivedAt}`);
      }
      setStep("mail_archive", "ready", { count: archiveResult.changes });
    } catch (error) {
      setStep("mail_archive", "failed", { error: stepErrorMessage(error) });
      throw error;
    }

    // Write deploy-state before marking the DB run complete. If the final DB
    // update fails, restore the previous file state so neither side reports a
    // false completed deployment.
    const hadPreviousDeployState = Object.prototype.hasOwnProperty.call(deployState, date);
    const previousDeployState = deployState[date];
    const completedAt = new Date().toISOString();
    deployState[date] = {
      status: "done",
      completed_at: completedAt,
      notification: { state: notification.state },
      ...(deployedRun?.runId || deployedBriefing.run_id ? { run_id: deployedRun?.runId || deployedBriefing.run_id } : {}),
    };
    try {
      writeJsonAtomic(deployStatePath, deployState);
      setStep("deploy_state", "ready");
    } catch (error) {
      setStep("deploy_state", "failed", { error: stepErrorMessage(error) });
      throw error;
    }

    if (deployedRun?.status === "ready") {
      try {
        markPipelineRunCompleted(db, deployedRun.runId);
        setStep("pipeline_run", "ready");
        log(`  Pipeline run completed: ${deployedRun.runId}`);
      } catch (error) {
        if (hadPreviousDeployState) deployState[date] = previousDeployState;
        else delete deployState[date];
        try { writeJsonAtomic(deployStatePath, deployState); } catch (rollbackError) {
          setStep("deploy_state", "failed", { error: `rollback failed: ${stepErrorMessage(rollbackError)}` });
        }
        setStep("pipeline_run", "failed", { error: stepErrorMessage(error) });
        throw new Error(`Pipeline run completion failed; deploy-state rolled back: ${error.message}`);
      }
    } else {
      setStep("pipeline_run", "skipped", { reason: "no_ready_run" });
    }

    if (deployedRun?.runId) recordPhaseEvent(db, deployedRun.runId, "deploy_completed");

    try {
      const legacyAnalysis = currentAnalysis || readJsonIfPresent(paths.agentAnalysis);
      const persistRunId = deployedRun?.runId || deployedBriefing?.run_id;
      if (persistRunId && legacyAnalysis && Array.isArray(deployedBriefing?.emails)) {
        const report = buildLegacyDailyReportPayload(deployedBriefing, legacyAnalysis, {
          runId: persistRunId,
          reportDate: date,
        });
        const mdFilename = artifactManifest?.files?.markdown?.[0] || stagedMds?.[0] || null;
        const mdLoc = resolveWebuiMarkdownForRuntime(paths, mdFilename);
        if (report) {
          upsertDailyReport(db, {
            runId: persistRunId,
            reportDate: date,
            sourceKind: "legacy_pipeline",
            reportVersion: legacyAnalysis.schema_version === 2 ? 2 : 1,
            report,
            deliveryStatus: "delivered",
            delivery: { notification: { status: notification.state } },
            markdownRoot: mdLoc.file_root,
            markdownPath: mdLoc.file_path,
            generatedAt: deployedBriefing.generated_at || completedAt,
            deliveredAt: completedAt,
          });
        }
      }
    } catch (persistError) {
      console.warn("[db] legacy daily report persist skipped:", persistError?.message || persistError);
    }

    // Snapshot cleanup is non-critical after the durable completion markers;
    // a failed unlink leaves the snapshot available for manual inspection.
    if (existsSync(snapshotPath)) {
      try { unlinkSync(snapshotPath); }
      catch (error) { console.warn("[fs] briefing snapshot cleanup failed:", error.message); }
    }

    // Clean stale downloads (keep only latest batch).
    const downloadsDir = paths.downloads;
    if (existsSync(downloadsDir)) {
      const zips = readdirSync(downloadsDir).filter((name) => name.endsWith(".zip")).sort();
      if (zips.length > 2) {
        for (const zip of zips.slice(0, -2)) {
          try { unlinkSync(resolve(downloadsDir, zip)); } catch (e) { console.warn("[fs] unlink failed:", e.message); }
        }
        log(`  Cleaned: ${zips.length - 2} old zip files from downloads/`);
      }
    }

    log("\n=== Pipeline Complete ===");
    const { submitted, ...publicNotification } = notification;
    return pipelineResult({
      ...notificationOutcome(notification, deployedRun?.runId, "DEPLOY_COMPLETED"),
      phase: "complete",
      sideEffects: { ...pipelineSideEffects(), remoteRead: Boolean(deployedRun && config.has("feishu") && !priorAttempt),
        remoteWrite: Boolean(deployedRun && config.has("feishu") && !priorAttempt), externalNotification: submitted === true },
      extraData: { archived_email_count: archiveResult.changes, report_date: date, notification: publicNotification },
    });
  } finally {
    // Mark any still-running batch as completed (handles crash during Phase 1)
    try {
      const currentBatch = db.prepare("SELECT id FROM runs WHERE status = 'running' ORDER BY id DESC LIMIT 1").get();
      if (currentBatch) {
        db.prepare("UPDATE runs SET finished_at = ?, status = 'completed' WHERE id = ? AND status = 'running'")
          .run(new Date().toISOString(), currentBatch.id);
      }
    } catch (e) { console.warn("[db] run status update failed:", e.message); }
    closeDb();
  }
}

function pipelineExitCode(result) {
  if (result?.status === "needs_user_action") return 10;
  if (result?.status === "blocked") return 2;
  return result?.status === "failed" ? 1 : 0;
}

const execute = invalidDate ? main() : withDailyWorkflowGate(() => {
  assertLegacyDailyUnowned(date);
  return main();
});
execute.then((result) => {
  if (AGENT_JSON && result) writeAgentResult(result, { exitCode: pipelineExitCode(result) });
}).catch((error) => {
  if (AGENT_JSON) {
    const workflowGuard = ['DAILY_WORKFLOW_OWNED', 'IDEMPOTENCY_IN_PROGRESS', 'DAILY_RESERVED_BATCH_PENDING'].includes(error?.code);
    writeAgentResult(workflowGuard
      ? errorAgentResult({ command: COMMAND_NAME, error, data: error.details })
      : pipelineErrorResult(error), { exitCode: 1 });
  } else {
    console.error("Fatal:", error);
    process.exitCode = 1;
  }
});
