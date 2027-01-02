#!/usr/bin/env node

import { createAgentResult, errorAgentResult, writeAgentResult } from "../../src/cli/agent-result.js";
import { config } from "../../src/config.js";
import { closeDb, getDb, initSchema } from "../../src/db/index.js";
import { openReadOnlyDb, withReadSnapshot } from "../../src/db/read-only.js";
import { isAgentHandoffCaller } from "../../src/domain/agent-handoff/cli-command-policy.js";
import { ArgumentError, parseStrictArgs } from "../../src/operations/args.js";
import { readCommandJson } from '../../src/cli/json-input.js';
import { schemaForSubcommand } from '../../src/cli/command-schemas.js';
import { loadCurrentRunContext, createRuntimeSigner } from '../../src/knowledge/runtime.js';
import { createLocalCliPrincipal } from '../../src/knowledge/policy.js';
import { readLocalDailyContext } from '../../src/services/daily-context-runtime.js';
import { readDailyEvidence } from '../../src/services/daily-evidence-read.js';
import { appendEvidenceReceipt, openEvidenceSession, resolveEvidenceReceipts } from '../../src/services/daily-evidence-session.js';
import {
  claimDeploy, claimStart, claimVerification, openRunSession, readRunSession, recordDeploy, recordSubmit,
  recordVerification, settleSubmit
} from '../../src/services/daily-run-session.js';
import { assembleDailyAnalysis, submitDailyAnalysisWithLocalParse } from '../../src/services/daily-analysis-submission.js';
import { isValidDailyReportDate, readDailyAnalysisInput } from '../../src/services/daily-analysis-read.js';
import { submissionFailureFields } from '../../src/services/daily-submission-failure.js';
import { paths } from '../../src/paths.js';
import { readFileSync } from 'node:fs';
import {
  dailyRunCounts, readPipelineEvents, recordPipelineEvent, summarizeDailyPipelineTimings,
} from "../../src/services/pipeline-telemetry.js";
import { verifyDailyRun } from "../../src/services/daily-verification.js";
import { assertLegacyDailyUnowned, withDailyWorkflowGate } from '../../src/services/daily-workflow-state.js';
import { buildLegacyDailyReportPayload, upsertDailyReport } from '../../src/services/daily-report-store.js';
import { cstDateStr } from '../../src/util.js';

const rawArgs = process.argv.slice(2);
const agentJson = rawArgs.includes("--agent-json") || process.env.ZYMAIL_AGENT_JSON === "1";
const args = rawArgs.filter((value) => value !== "--agent-json");
let readOnlyOpened = false;
let writeStarted = false;
// Set only when the submission reaches its first artifact write. Opening the
// database for writing is a journal touch, not a business write.
let businessWriteStarted = false;

function analysisInputIssues(errors) {
  if (!Array.isArray(errors)) return [];
  const fields = new Set();
  const collect = (schema) => {
    if (!schema || typeof schema !== 'object') return;
    for (const field of Object.keys(schema.properties ?? {})) fields.add(field);
    for (const child of Object.values(schema)) collect(child);
  };
  collect(schemaForSubcommand('pipeline', 'analysis-submit').input_schema);

  const issues = new Map();
  for (const { instancePath, keyword, params } of errors) {
    if (instancePath.length > 200 || instancePath.split('/').slice(1)
      .some(segment => !fields.has(segment) && !/^\d{1,7}$/.test(segment))) continue;
    const missing = keyword === 'required' && fields.has(params.missingProperty) ? params.missingProperty : null;
    const path = missing ? `${instancePath}/${missing}` : instancePath;
    // Schema literals are safe to report. Property names and values supplied by the caller are not.
    const allowed = keyword === 'enum' && params.allowedValues.every(value => typeof value === 'string')
      ? { allowed_values: params.allowedValues } : {};
    issues.set(`${path}:${keyword}`, { path, rule: keyword, ...allowed });
    if (issues.size === 12) break;
  }
  return Array.from(issues.values());
}

function resolveSubmittedEvidence(input) {
  try {
    return resolveEvidenceReceipts(input);
  } catch (error) {
    if (error?.code !== 'SOURCE_NOT_AVAILABLE' || error.details?.reason_code !== 'EVIDENCE_SESSION_SIGNATURE_INVALID') {
      throw error;
    }
    throw Object.assign(
      new Error('The evidence_session signature is invalid. Use pipeline evidence-open for the same run and replace evidence_session with the exact evidence_session_ref from its JSON receipt.'),
      { code: 'INVALID_ARGUMENT', details: [{ instancePath: '/evidence_session', keyword: 'signature' }] },
    );
  }
}

function parsePipelineArgs(subcommand) {
  const options = { "--run-id": { type: "string" } };
  if (subcommand === "phase") Object.assign(options, {
    "--event": { type: "string" }, "--occurred-at": { type: "string" },
    "--duration-ms": { type: "integer", min: 0 }, "--input-count": { type: "integer", min: 0 },
    "--attachment-count": { type: "integer", min: 0 }, "--warning-count": { type: "integer", min: 0 },
  });
  if (subcommand === "verify") options["--require-deploy"] = { type: "boolean" };
  const tokens = args.slice(1);
  // parseStrictArgs detects repeated value flags; boolean flags also need
  // explicit duplicate rejection for a deterministic invocation contract.
  const seen = new Set();
  for (const token of tokens) {
    if (!token.startsWith("--") || token === "--") continue;
    const flag = token.split("=", 1)[0];
    if (seen.has(flag)) throw new ArgumentError(`${flag} was provided more than once`, { path: flag });
    seen.add(flag);
  }
  const parsed = parseStrictArgs(tokens, { options, positionals: [] });
  for (const flag of ["--run-id", ...(subcommand === "phase" ? ["--event"] : [])]) {
    if (!parsed.values[flag]) throw new ArgumentError(`${flag} is required`, { path: flag });
  }
  if (parsed.provided.has("--occurred-at") && !parsed.values["--occurred-at"]) {
    throw new ArgumentError("--occurred-at requires a value", { path: "--occurred-at" });
  }
  return parsed.values;
}

// A run-session claim/settle answers with the one stage the caller asked about:
// the phase after the action, how many attempts that stage has spent, and the
// status the store now records for it. Host adapters project this onto their
// own block semantics instead of re-deriving the run's facts.
function runSessionView(stage, result) {
  const attempts = stage === 'submit' ? result.analysis_attempts
    : stage === 'deploy' ? (result.deploy_attempted === true ? 1 : 0)
      : stage === 'verify' ? (result.verification_attempted === true ? 1 : 0) : 0;
  const status = stage === 'submit' ? result.analysis_status
    : stage === 'deploy' ? result.deploy_status
      : stage === 'verify' ? result.verification_status : null;
  return { phase: result.phase, stage, attempts, status };
}

// Matches the read_receipts cap enforced by daily-analysis-submission; the merged
// list (direct receipts plus resolved refs) may not exceed it either.
const MAX_MERGED_READ_RECEIPTS = 64;

function invalidRunSession(message) {
  return Object.assign(new Error(message), { code: 'INVALID_ARGUMENT' });
}

function runSessionEnvelope(code, message, data) {
  return createAgentResult({
    command: 'pipeline', code, message, data,
    sideEffects: { localRead: true, localWrite: true }, retryable: false
  });
}

function claimRunSession(input, principal, signer) {
  const token = input.run_session_token;
  const stage = input.stage;
  if (stage === 'start') return runSessionView(stage, claimStart({ run_session_token: token, principal, signer }));
  if (stage === 'submit') return runSessionView(stage,
    recordSubmit({ run_session_token: token, input_hash: input.input_hash, principal, signer }));
  if (stage === 'deploy') return runSessionView(stage, claimDeploy({ run_session_token: token, principal, signer }));
  if (stage === 'verify') return runSessionView(stage, claimVerification({ run_session_token: token, principal, signer }));
  throw invalidRunSession('run-session claim requires a known stage');
}

function settleRunSession(input, principal, signer) {
  const token = input.run_session_token;
  const stage = input.stage;
  const outcome = input.outcome;
  if (stage === 'submit') {
    if (!['ok', 'rejected', 'failed'].includes(outcome)) {
      throw invalidRunSession('run-session settle for submit only accepts ok, rejected or failed');
    }
    const status = outcome === 'ok' ? 'ready' : outcome === 'rejected' ? 'rejected' : 'failed';
    return runSessionView(stage, settleSubmit({ run_session_token: token, status, principal, signer }));
  }
  if (stage === 'deploy') {
    if (!['ok', 'sent_unverified', 'failed'].includes(outcome)) {
      throw invalidRunSession('run-session settle for deploy only accepts ok, sent_unverified or failed');
    }
    // A failed deploy keeps the degraded `unknown` outcome: the call may have
    // written remotely before it reported. The one-deploy claim still stands.
    // `sent_unverified` means the server accepted the mail but the readback was
    // incomplete; recording it as `ready` would make the guard's projection claim
    // a full success the CLI never saw.
    const status = outcome === 'ok' ? 'ready'
      : outcome === 'sent_unverified' ? 'sent_unverified' : 'unknown';
    return runSessionView(stage, recordDeploy({ run_session_token: token, status, principal, signer }));
  }
    if (stage === 'verify') {
      if (!['ok', 'failed'].includes(outcome)) {
        throw invalidRunSession('run-session settle for verify only accepts ok or failed');
      }
      return runSessionView(stage, recordVerification({
        run_session_token: token,
        status: outcome === 'ok' ? 'ready' : 'failed', principal, signer
      }));
    }
  throw invalidRunSession('run-session settle requires submit, deploy or verify');
}

function resultForPhase(db, values) {
  const runId = values["--run-id"];
  const eventName = values["--event"];
  const recorded = recordPipelineEvent(db, {
    runId,
    eventName,
    occurredAt: values["--occurred-at"] || undefined,
    durationMs: values["--duration-ms"] ?? null,
    inputCount: values["--input-count"] ?? null,
    attachmentCount: values["--attachment-count"] ?? null,
    warningCount: values["--warning-count"] ?? null,
  });
  return createAgentResult({
    command: "pipeline",
    code: recorded.recorded ? "PIPELINE_EVENT_RECORDED" : "PIPELINE_EVENT_ALREADY_RECORDED",
    message: recorded.recorded ? "Pipeline phase event recorded" : "Pipeline phase event was already recorded",
    data: { run_id: runId, recorded: recorded.recorded, event: recorded.event },
    sideEffects: { localRead: true, localWrite: recorded.recorded },
    retryable: false,
  });
}

function resultForTimeline(db, values) {
  const runId = values["--run-id"];
  const run = db.prepare("SELECT run_id, pipeline, status FROM pipeline_runs WHERE run_id = ?").get(runId);
  if (!run) throw new Error(`Pipeline run not found: ${runId}`);
  const events = readPipelineEvents(db, runId);
  return createAgentResult({
    command: "pipeline",
    code: "PIPELINE_TIMELINE_READY",
    message: "Pipeline phase timeline is ready",
    data: {
      run_id: run.run_id, pipeline: run.pipeline, status: run.status, events,
      ...(run.pipeline === 'daily' ? { timings: summarizeDailyPipelineTimings(events) } : {})
    },
    sideEffects: { localRead: true },
    retryable: false,
  });
}

function resultForVerify(db, values) {
  const started = performance.now();
  const runId = values["--run-id"];
  const verification = verifyDailyRun({
    db,
    runId,
    requireDeploy: values["--require-deploy"],
  });
  return createAgentResult({
    command: "pipeline",
    status: verification.ok ? "ready" : "failed",
    code: verification.ok ? "PIPELINE_VERIFICATION_READY" : "PIPELINE_VERIFICATION_FAILED",
    message: verification.ok ? "Daily pipeline verification passed" : "Daily pipeline verification failed",
    data: { ...verification, verification_ms: Math.round(performance.now() - started) },
    sideEffects: { localRead: true },
    retryable: false,
    nextAction: verification.ok ? null : { code: "REVIEW_PIPELINE_VERIFICATION" },
  });
}

async function main() {
  const subcommand = args[0];
  if (!subcommand || !["phase", "timeline", "verify", 'analysis-read', 'context-read', 'evidence-read', 'evidence-open', 'analysis-submit', 'run-session'].includes(subcommand)) {
    throw new Error("usage: zy-mail pipeline <phase|timeline|verify> --run-id <id> [options]");
  }
  const values = ["phase", "timeline", "verify"].includes(subcommand) ? parsePipelineArgs(subcommand) : null;
  const readOnly = ["timeline", "verify", "analysis-read", "context-read", "evidence-read"].includes(subcommand);
  const jsonCommand = ['analysis-read', 'context-read', 'evidence-read', 'evidence-open', 'analysis-submit', 'run-session'].includes(subcommand);
  const input = jsonCommand ? await readCommandJson('pipeline', subcommand, args.slice(1),
    { rejectDuplicateKeys: ['analysis-read', 'analysis-submit', 'run-session', 'evidence-open'].includes(subcommand) }) : null;
  if (isAgentHandoffCaller() && input && typeof input === "object" && input.evidence_session) {
    throw Object.assign(
      new Error("evidence_session is forbidden under desktop-agent-handoff"),
      { code: "EVIDENCE_SESSION_FORBIDDEN" },
    );
  }
  if ((subcommand === 'analysis-read' || subcommand === 'evidence-open') && !isValidDailyReportDate(input.report_date)) {
    throw Object.assign(new TypeError('Invalid report date'), { code: 'INVALID_ARGUMENT' });
  }
  const execute = () => executePipelineCommand({ subcommand, values, readOnly, jsonCommand, input });
  if (subcommand !== 'analysis-submit') return execute();
  return withDailyWorkflowGate(() => {
    assertLegacyDailyUnowned();
    return execute();
  });
}

async function executePipelineCommand({ subcommand, values, readOnly, jsonCommand, input }) {
    // `state`, `claim` and `settle` operate solely on the run-session file and
    // its signed token, so they must not open, initialize or migrate the mailbox.
    if (subcommand === 'run-session' && input.action !== 'open') {
      if (input.action === 'state') {
        return createAgentResult({
          command: 'pipeline', code: 'PIPELINE_RUN_SESSION_READY', message: 'Run session state is ready',
          data: readRunSession({
            run_id: input.run_id, run_session_token: input.run_session_token || null,
            principal: createLocalCliPrincipal(), signer: input.run_session_token ? createRuntimeSigner() : null
          }),
          sideEffects: { localRead: true }, retryable: false
        });
      }
      const principal = createLocalCliPrincipal();
      const signer = createRuntimeSigner();
      writeStarted = true;
      if (input.action === 'claim') {
        return runSessionEnvelope('PIPELINE_RUN_SESSION_CLAIMED', 'Daily run session is claimed',
          { run_session: claimRunSession(input, principal, signer) });
      }
      if (input.action === 'settle') {
        return runSessionEnvelope('PIPELINE_RUN_SESSION_SETTLED', 'Daily run session is settled',
          { run_session: settleRunSession(input, principal, signer) });
      }
      throw invalidRunSession('run-session action must be open, claim, settle or state');
    }
    // getDb() can persist journal state before the domain operation runs.
    // Once that attempt begins a failure must conservatively report a write.
    if (!readOnly) writeStarted = true;
    const db = readOnly ? openReadOnlyDb(paths.db) : getDb();
    if (readOnly) readOnlyOpened = true;
    try {
      if (jsonCommand) {
        const principal = createLocalCliPrincipal(), signer = createRuntimeSigner();
        if (subcommand === 'analysis-read') return withReadSnapshot(db, () => {
          const started = performance.now();
          let runContext;
          try { runContext = loadCurrentRunContext(db, input.run_id, config.credentials.account); }
          catch (error) {
            if (error instanceof SyntaxError || error instanceof TypeError || ['ENOENT', 'EISDIR'].includes(error?.code)) {
              throw Object.assign(new Error('Daily briefing is unavailable or invalid'), { code: 'ANALYSIS_INPUT_MISMATCH' });
            }
            throw error;
          }
          const envelope = (data, elapsedMs) => createAgentResult({
            command: 'pipeline', code: 'PIPELINE_ANALYSIS_INPUT_READY', message: 'Daily analysis input page is ready',
            data: input.section === 'handoff' ? { ...data, read_ms: elapsedMs } : data,
            sideEffects: { localRead: true }, retryable: false
          });
          const data = readDailyAnalysisInput({
            db, input, principal, signer, runContext, runtimePaths: paths,
            measure: value => Buffer.byteLength(`${JSON.stringify(envelope(value, Number.MAX_SAFE_INTEGER))}\n`, 'utf8')
          });
          return envelope(data, Math.round(performance.now() - started));
        });
        if (subcommand === 'run-session') {
          const runContext = loadCurrentRunContext(db, input.run_id, config.credentials.account);
          return runSessionEnvelope('PIPELINE_RUN_SESSION_OPENED', 'Daily run session is open',
            openRunSession({ run_id: input.run_id, report_date: input.report_date, briefing: runContext.briefing, principal, signer }));
        }
        const runContext = loadCurrentRunContext(db, input.run_id, config.credentials.account);
        if (subcommand === 'evidence-open') {
          const started = performance.now();
          const session = openEvidenceSession({
            run_id: input.run_id, report_date: input.report_date,
            briefing: runContext.briefing, principal, signer
          });
          // The phase event is observation, not a prerequisite: a journal problem
          // must not invalidate a session the analysis still needs.
          let analysisStartedRecorded = false;
          try {
            analysisStartedRecorded = recordPipelineEvent(db, {
              runId: input.run_id, eventName: 'analysis_started',
              ...dailyRunCounts({ briefing: runContext.briefing }),
            }).recorded;
          } catch { analysisStartedRecorded = false; }
          return createAgentResult({
            command: 'pipeline', code: 'PIPELINE_EVIDENCE_SESSION_READY',
            message: 'Daily evidence session is ready',
            data: { ...session, analysis_started_recorded: analysisStartedRecorded, open_ms: Math.round(performance.now() - started) },
            sideEffects: { localRead: true, localWrite: true }, retryable: false
          });
        }
        if (subcommand === 'analysis-submit') {
          const started = performance.now();
          const read = path => JSON.parse(readFileSync(path, 'utf8'));
          const { semantic, evidence_session, receipt_refs, read_receipts: directReceipts = [], ...request } = input;
          const read_receipts = [...directReceipts];
          // Session handles resolve to the exact signed tokens; a stale, foreign
          // or missing handle fails before any analysis or evidence write.
          if (evidence_session && receipt_refs?.length) read_receipts.push(...resolveSubmittedEvidence({
            evidence_session, receipt_refs, briefing: runContext.briefing, principal, signer
          }));
          // The schema caps each field at 64, so a legal request can still merge to 128.
          // Reject that here as a repairable input error instead of letting the
          // submission path report SOURCE_NOT_AVAILABLE and strand the run.
          if (read_receipts.length > MAX_MERGED_READ_RECEIPTS) {
            throw Object.assign(
              new Error(`read_receipts 合并 receipt_refs 后共 ${read_receipts.length} 条，超过 ${MAX_MERGED_READ_RECEIPTS} 条上限`),
              {
                code: 'INVALID_ARGUMENT',
                details: [{ instancePath: '/read_receipts', keyword: 'maxItems', params: { limit: MAX_MERGED_READ_RECEIPTS } }]
              });
          }
          const context = read(paths.analysisContext);
          const pack = read(paths.analysisInput);
          const analysis = semantic ? assembleDailyAnalysis({ briefing: runContext.briefing, context, semantic }) : request.analysis;
          const data = await submitDailyAnalysisWithLocalParse({
            db, ...request, read_receipts, analysis, principal, signer, runContext, context,
            pages: read(paths.analysisContextPages), pack,
            onWriteStart: () => { businessWriteStarted = true; }
          });
          try {
            recordPipelineEvent(db, { runId: input.run_id, eventName: 'analysis_completed',
              ...dailyRunCounts({ briefing: runContext.briefing, pack }) });
          } catch { }
          if (!data.replayed) {
            try {
              const reportDate = runContext.briefing?.meta?.date || cstDateStr();
              const report = buildLegacyDailyReportPayload(runContext.briefing, analysis, {
                runId: input.run_id,
                reportDate,
              });
              if (report) {
                upsertDailyReport(db, {
                  runId: input.run_id,
                  reportDate,
                  sourceKind: 'legacy_pipeline',
                  reportVersion: analysis?.schema_version === 2 ? 2 : 1,
                  report,
                  deliveryStatus: 'local_ready',
                  generatedAt: runContext.briefing?.generated_at || new Date().toISOString(),
                });
              }
            } catch (persistError) {
              console.warn('[pipeline] daily_reports persist skipped:', persistError?.message || persistError);
            }
          }
          return createAgentResult({
            command: 'pipeline', code: 'PIPELINE_ANALYSIS_ACCEPTED', message: 'Analysis submitted',
            data: { ...data, submit_ms: Math.round(performance.now() - started) },
            sideEffects: { localRead: true, localWrite: !data.replayed }, retryable: false
          });
        }
        if (subcommand === 'evidence-read') {
          const read = readDailyEvidence({ db, input, principal, signer, runContext });
          if (!input.evidence_session || !read.read_receipt)
            return createAgentResult({
              command: 'pipeline', code: 'PIPELINE_CONTEXT_READY', message: 'Run context loaded', data: read,
              sideEffects: { localRead: true }, retryable: false
            });
          const { receipt_ref } = appendEvidenceReceipt({
            evidence_session: input.evidence_session,
            signed_receipt: read.read_receipt, briefing: runContext.briefing, principal, signer
          });
          const { read_receipt: omitted, ...data } = read;
          return createAgentResult({
            command: 'pipeline', code: 'PIPELINE_CONTEXT_READY', message: 'Run context loaded',
            data: { ...data, receipt_ref }, sideEffects: { localRead: true, localWrite: true }, retryable: false
          });
        }
        const data = readLocalDailyContext({ input, principal, signer, briefing: runContext.briefing, db });
        return createAgentResult({
          command: 'pipeline', code: 'PIPELINE_CONTEXT_READY', message: 'Run context loaded', data,
          sideEffects: { localRead: true }, retryable: false
        });
      }
      if (subcommand === "phase") {
        initSchema(db);
        return resultForPhase(db, values);
      }
      if (subcommand === "timeline") return resultForTimeline(db, values);
      return resultForVerify(db, values);
    } finally {
      if (readOnly) db.close();
      else closeDb();
    }
  }

  function exitCodeForResult(result) {
    if (result?.status === "needs_user_action") return 10;
    if (result?.status === "blocked") return 2;
    return result?.status === "failed" ? 1 : 0;
  }

  try {
    const result = await main();
    if (agentJson || args[0] === 'analysis-read') writeAgentResult(result, { exitCode: exitCodeForResult(result) });
    else console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    const reasonCode = error?.code === 'SOURCE_NOT_AVAILABLE' ? error.details?.reason_code : null;
    const submission = args[0] === 'analysis-submit'
      ? submissionFailureFields({
        businessWriteStarted, code: error?.code,
        issues: !businessWriteStarted && error?.code === 'INVALID_ARGUMENT' ? analysisInputIssues(error.details) : []
      })
      : null;
    const result = errorAgentResult({
      command: "pipeline", error,
      sideEffects: { localRead: readOnlyOpened, localWrite: writeStarted },
      ...(submission ? {
        data: { ...submission, ...(reasonCode ? { reason_code: reasonCode } : {}) },
        ...(submission.retryable_repair ? { nextAction: { code: 'FIX_ANALYSIS_INPUT' } } : {}),
      } : reasonCode ? { data: { reason_code: reasonCode } } : {}),
    });
    if (writeStarted) result.retryable = false;
    if (agentJson) writeAgentResult(result, { exitCode: 1 });
    else {
      console.error(result.message);
      process.exitCode = 1;
    }
  }
