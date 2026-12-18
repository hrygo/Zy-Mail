#!/usr/bin/env node
/**
 * Local SQLite patrol.
 *
 * Open or restore a local cursor window and write a versioned briefing.
 * A separate finish invocation validates the completed analysis and seals the
 * window. Mailbox ingestion is performed by WebUI or explicit sync commands.
 */
import { dirname, resolve } from "node:path";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {
  createAgentResult,
  errorAgentResult,
  writeAgentResult,
} from "../../src/cli/agent-result.js";
import { buildPatrolBriefing, loadLocalInboundEmails } from "../../src/services/local-briefing.js";
import {
  beginPipelineRun,
  commitPipelineRun,
  failPipelineRun,
  markPipelineRunCompleted,
  readPipelineCursor,
  readPipelineRun,
  readStagingPipelineRun,
} from "../../src/services/pipeline-cursor.js";
import {
  readPipelineBriefingSnapshot,
  recoverCommittedBriefing,
  withCommitStatus,
} from "../../src/services/pipeline-briefing-recovery.js";
import { closeDb, getDb, initSchema } from "../../src/db/index.js";
import { createDatabase } from "../../src/db/driver.js";
import { cstDateFromTimestamp, cstDateStr, getCstDate } from "../../src/util.js";
import { paths } from "../../src/paths.js";
import { assertContract, validateAnalysisAgainstBriefing } from "../../src/contracts/index.js";
import { replacePath } from "../../src/install/atomic.js";
import { parseStrictArgs } from "../../src/operations/args.js";
import { notificationRuntimeNow, patrolNotificationReceipt } from "../../src/services/patrol-notification.js";

const BRIEFING_FILE = paths.patrolBrief;
const OPTIONS = {
  "--finish": { maxLength: 200 },
  "--analysis": {},
};
const AGENT_JSON = process.argv.includes("--agent-json") || process.env.ZYMAIL_AGENT_JSON === "1";
const PATROL_PATH_REFS = Object.freeze({
  root: "ZYMAIL_HOME",
  briefing: "data/patrol-briefing.json",
});

function log(...values) {
  if (AGENT_JSON) console.error(...values);
  else console.log(...values);
}

function briefingCounts(briefing) {
  const emails = Array.isArray(briefing?.emails) ? briefing.emails : [];
  const source = briefing?.level_counts || {};
  return {
    total: emails.length,
    p0: Number.isInteger(source.P0) ? source.P0 : emails.filter((email) => email.level === "P0").length,
    p1: Number.isInteger(source.P1) ? source.P1 : emails.filter((email) => email.level === "P1").length,
    p2: Number.isInteger(source.P2) ? source.P2 : emails.filter((email) => email.level === "P2").length,
  };
}

function runCursor(run, briefing = null) {
  if (briefing?.cursor) return { ...briefing.cursor };
  if (!run) return null;
  return {
    start_exclusive: run.startIndex,
    end_inclusive: run.endIndex,
    committed: run.status === "ready" || run.status === "completed",
  };
}

function resultData({ run = null, briefing = null, phase = "unknown", guard = null, runDate = null } = {}) {
  const hasArtifact = Boolean(briefing || run);
  const data = {
    pipeline: "patrol",
    phase,
    run_id: briefing?.run_id || run?.runId || null,
    cursor: runCursor(run, briefing),
    counts: briefingCounts(briefing),
    paths: hasArtifact ? { briefing: BRIEFING_FILE } : {},
    path_refs: hasArtifact ? { ...PATROL_PATH_REFS } : { root: PATROL_PATH_REFS.root },
  };
  if (guard) data.guard = guard;
  if (runDate) data.run_date = runDate;
  return data;
}

function patrolError(code, message) {
  return Object.assign(new Error(message), { code });
}

function acquirePatrolGate() {
  // The gate owns no business state and SQLite releases its process lock
  // automatically, even if interrupted before a staged briefing is written.
  mkdirSync(paths.data, { recursive: true, mode: 0o700 });
  const file = resolve(paths.data, "patrol-gate.db");
  closeSync(openSync(file, "a", 0o600));
  const gate = createDatabase(file);
  try {
    gate.exec("BEGIN IMMEDIATE");
    return gate;
  } catch (error) {
    gate.close();
    if ((error.errcode & 255) === 5 || /locked/i.test(error.message)) {
      throw patrolError("PATROL_IN_PROGRESS", "Another patrol operation is running");
    }
    throw error;
  }
}

function readAnalysis(path) {
  if (!path) throw patrolError("PATROL_ANALYSIS_REQUIRED", "Finishing a nonempty patrol run requires --analysis");
  let analysis;
  try {
    analysis = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    throw patrolError("PATROL_ANALYSIS_INVALID", "Patrol analysis must be a readable JSON file");
  }
  assertContract("agent-analysis-v1", analysis);
  return analysis;
}

function agentExitCode(result) {
  if (result?.status === "blocked") return 2;
  if (result?.status === "failed") return 1;
  if (result?.status === "needs_user_action") return 10;
  return 0;
}

function writeJsonAtomic(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temporaryPath, JSON.stringify(value, null, 2) + "\n", "utf8");
    JSON.parse(readFileSync(temporaryPath, "utf8"));
    replacePath(temporaryPath, filePath, { platform: process.platform });
  } catch (error) {
    try { unlinkSync(temporaryPath); } catch {}
    throw error;
  }
}

function recoverCommittedPatrolBriefing(db) {
  return recoverCommittedBriefing({
    db,
    pipeline: "patrol",
    briefingPath: BRIEFING_FILE,
    buildBriefing: (run) => ({
      ...buildPatrolBriefing({ emails: loadLocalInboundEmails(db, run), run, generatedAt: run.createdAt }),
      snapshot_origin: "rebuilt",
    }),
    writeBriefing: writeJsonAtomic,
    log,
  });
}

function finishPatrol(db, runId, analysisPath, now) {
  const run = readPipelineRun(db, runId);
  if (run?.pipeline !== "patrol") throw patrolError("PATROL_RUN_NOT_FOUND", "Patrol run was not found");

  const alreadyCompleted = run.status === "completed";
  if (!alreadyCompleted) {
    const cursor = readPipelineCursor(db, "patrol");
    if (run.status !== "ready" || cursor.last_run_id !== runId) {
      throw patrolError("PATROL_RUN_NOT_READY", "Only the current committed patrol run can be completed");
    }
    if (run.inputCount > 0 || analysisPath) {
      const analysis = readAnalysis(analysisPath);
      const briefing = readPipelineBriefingSnapshot(BRIEFING_FILE, run);
      if (!briefing?.cursor.committed) {
        throw patrolError("PATROL_BRIEFING_UNAVAILABLE", "Restore the original patrol briefing before completing this run");
      }
      validateAnalysisAgainstBriefing(analysis, briefing);
    }
    markPipelineRunCompleted(db, runId, { now });
  }

  if (!AGENT_JSON) {
    log("Patrol run completed:", runId);
    return null;
  }
  return createAgentResult({
    command: "patrol",
    code: "PATROL_COMPLETED",
    message: "Patrol window completed",
    data: {
      pipeline: "patrol",
      phase: "completed",
      run_id: runId,
      run_date: cstDateFromTimestamp(run.createdAt),
      cursor: runCursor(run),
      counts: { total: run.inputCount },
      notification: patrolNotificationReceipt(db, runId),
    },
    sideEffects: { localRead: true, localWrite: !alreadyCompleted },
    retryable: false,
  });
}

function patrolHandoffData({ db, run, briefing, guard, now }) {
  const runDate = cstDateFromTimestamp(run.createdAt);
  return {
    ...resultData({ run, briefing, phase: "briefing", guard, runDate }),
    recovered_prior_day: runDate < cstDateStr(now),
    notification: patrolNotificationReceipt(db, run.runId),
  };
}

function nextPatrolAction(briefing) {
  return briefing.emails.length > 0
    ? { code: "ANALYZE_PATROL_BRIEFING" }
    : { code: "FINISH_PATROL", args: { run_id: briefing.run_id } };
}

async function main() {
  const { values } = parseStrictArgs(process.argv.slice(2).filter(value => value !== "--agent-json"), { options: OPTIONS });
  const runId = values["--finish"];
  const analysisPath = values["--analysis"];
  if ((runId !== undefined && !/^[A-Za-z0-9_-]{1,200}$/.test(runId))
    || (analysisPath !== undefined && (!runId || !analysisPath.trim() || analysisPath === "-"))) {
    throw patrolError("INVALID_ARGUMENT", "--finish requires a patrol run ID and --analysis requires a file path with --finish");
  }

  const now = notificationRuntimeNow();
  const cstDate = getCstDate(now);
  const cstHour = cstDate.getUTCHours();
  const cstMinute = cstDate.getUTCMinutes();
  const cstDay = cstDate.getUTCDay();
  const isWorkday = cstDay >= 1 && cstDay <= 5;
  const guard = {
    allowed: isWorkday && cstHour >= 9 && cstHour <= 21,
    timezone: "Asia/Shanghai",
    day: cstDay,
    hour: cstHour,
    minute: cstMinute,
    window: { weekdays: [1, 2, 3, 4, 5], start_hour: 9, end_hour: 21 },
  };
  if (!runId && !guard.allowed) {
    log(
      "Outside patrol window (CST day=" + cstDay + " hour=" + cstHour + ":"
      + String(cstMinute).padStart(2, "0") + "). Exiting."
    );
    return AGENT_JSON ? createAgentResult({
      command: "patrol",
      code: "PATROL_SKIPPED_OUTSIDE_WINDOW",
      message: "Patrol window guard did not allow execution",
      data: resultData({ phase: "guard", guard }),
      sideEffects: { localRead: true },
      retryable: false,
    }) : null;
  }

  const gate = acquirePatrolGate();
  let run = null;
  let db;
  try {
    db = getDb();
    initSchema(db);
    if (runId) return finishPatrol(db, runId, analysisPath, now.toISOString());

    const restored = recoverCommittedPatrolBriefing(db);
    if (restored) {
      const { run: recoveredRun, briefing } = restored;
      const rebuilt = briefing.snapshot_origin === "rebuilt";
      return AGENT_JSON ? createAgentResult({
        command: "patrol",
        code: rebuilt ? "PATROL_BRIEFING_REBUILT" : "PATROL_BRIEFING_RESTORED",
        message: rebuilt ? "Committed patrol briefing rebuilt from the original window" : "Committed patrol briefing restored",
        data: patrolHandoffData({ db, run: recoveredRun, briefing, guard, now }),
        nextAction: nextPatrolAction(briefing),
        sideEffects: { localRead: true, localWrite: true },
        retryable: false,
      }) : null;
    }

    // The process lock serializes patrol writers. An existing staging row
    // belongs to an interrupted invocation and retains the original boundary.
    const staging = readStagingPipelineRun(db, "patrol");
    const generatedAt = staging?.createdAt || now.toISOString();
    run = staging || beginPipelineRun(db, "patrol", { now: generatedAt });
    const staged = readPipelineBriefingSnapshot(BRIEFING_FILE, run) || buildPatrolBriefing({
      emails: loadLocalInboundEmails(db, run), run, generatedAt,
    });
    if (staged.emails.length !== run.inputCount) {
      throw patrolError("PATROL_WINDOW_MISMATCH", "The staged briefing no longer matches the patrol window");
    }

    // The first write makes a durable run artifact even when the DB commit
    // fails. A caller only treats committed=true as consumable output.
    writeJsonAtomic(BRIEFING_FILE, withCommitStatus(staged, false));
    run = commitPipelineRun(db, run, {
      briefingPath: BRIEFING_FILE,
      now: new Date(now.getTime() + 1).toISOString(),
    });
    const committed = withCommitStatus(staged, true);
    assertContract("briefing-v2", committed);
    writeJsonAtomic(BRIEFING_FILE, committed);

    log(
      `Patrol briefing ready: ${BRIEFING_FILE} `
      + `(run_id=${run.runId}, start_index=${run.startIndex}, `
      + `end_index=${run.endIndex}, new_count=${staged.new_count})`
    );
    return AGENT_JSON ? createAgentResult({
      command: "patrol",
      code: "PATROL_BRIEFING_READY",
      message: "Patrol briefing is ready for Agent analysis",
      data: patrolHandoffData({ db, run, briefing: committed, guard, now }),
      nextAction: nextPatrolAction(committed),
      sideEffects: { localRead: true, localWrite: true },
      retryable: false,
    }) : null;
  } catch (error) {
    if (AGENT_JSON && error.code === "PIPELINE_WINDOW_MISMATCH" && error.run) {
      return errorAgentResult({
        command: "patrol",
        error: patrolError("PATROL_WINDOW_MISMATCH", error.message),
        status: "blocked",
        data: {
          ...resultData({ phase: "blocked", guard }),
          run_id: error.run.runId,
          cursor: runCursor(error.run),
          counts: { total: error.run.inputCount },
        },
        sideEffects: { localRead: true },
      });
    }
    if (run?.status === "staging") {
      try { failPipelineRun(db, run.runId, error); } catch (failError) {
        console.error("Failed to record patrol run failure:", failError.message);
      }
    }
    if (AGENT_JSON) {
      return errorAgentResult({
        command: "patrol",
        error,
        data: resultData({ run, phase: "failed", guard }),
        sideEffects: { localRead: true, localWrite: Boolean(run) },
      });
    }
    console.error("Patrol failed:", error.message || String(error));
    process.exitCode = 1;
  } finally {
    try { closeDb(); } finally { gate.close(); }
  }
}

try {
  const result = await main();
  if (AGENT_JSON && result) writeAgentResult(result, { exitCode: agentExitCode(result) });
} catch (error) {
  if (AGENT_JSON) writeAgentResult(errorAgentResult({ command: "patrol", error, sideEffects: { localRead: true } }), { exitCode: 1 });
  else {
    console.error("Fatal:", error.message || String(error));
    closeDb();
    process.exitCode = 1;
  }
}
