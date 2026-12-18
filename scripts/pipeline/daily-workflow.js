import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAgentResult, errorAgentResult, writeAgentResult } from '../../src/cli/agent-result.js';
import { schemaForSubcommand } from '../../src/cli/command-schemas.js';
import { readCommandJsonRequest, validateCommandInput } from '../../src/cli/json-input.js';

const command = 'daily-workflow';
function mayWriteLocal(input) {
  if (!input) return false;
  // Every coordinate call may re-record the packet identity, the slot
  // fingerprint or the mandatory-read cursor, so all of them can write.
  if (input.action === 'coordinate') return true;
  return Boolean(input.action !== 'status'
    && !(input.action === 'read' && ['attachments', 'tasks', 'report'].includes(input.section)));
}

function success(data, input, invokedEffects) {
  const localReport = (input.action === 'read' && input.section === 'report')
    || (input.action === 'finish' && input.mode !== 'configured_delivery'
      && data.verification?.scope === 'report' && data.verification.ok === true)
    || (input.action === 'coordinate' && data.step === 'finished'
      && data.terminal_scope === 'report' && data.verification?.ok === true);
  const sentUnverified = !localReport && data.state === 'reconcile' && data.reason_code === 'FEISHU_READBACK_PENDING';
  const terminal = !localReport && (data.state === 'blocked' || (data.state === 'reconcile' && !sentUnverified));
  return createAgentResult({
    command, status: terminal ? 'blocked' : sentUnverified ? 'sent_unverified' : 'ready',
    code: sentUnverified ? 'DAILY_DELIVERY_SENT_UNVERIFIED'
      : terminal ? data.reason_code || 'DAILY_WORKFLOW_BLOCKED' : 'DAILY_WORKFLOW_READY',
    message: sentUnverified ? 'Feishu accepted delivery; readback is pending'
      : terminal ? 'Daily workflow is blocked' : 'Daily workflow result is ready',
    data, retryable: false, sideEffects: { localRead: true, localWrite: mayWriteLocal(input), ...invokedEffects },
  });
}

function analysisInputIssues(errors, rawInput = null) {
  const isCoordinate = rawInput?.action === 'coordinate';
  const coordinateBranch = isCoordinate
    ? schemaForSubcommand(command, 'request')?.input_schema?.oneOf?.findIndex(
      branch => branch?.properties?.action?.const === 'coordinate',
    ) ?? -1
    : -1;
  const coordinatePrefix = coordinateBranch >= 0 ? `#/oneOf/${coordinateBranch}/` : null;
  const prefixes = isCoordinate
    ? [
      '/operation', '/decision', '/evidence_request', '/knowledge_decisions', '/packet_id',
      '/run_id', '/page_start', '/task_page_start', '/knowledge_offset', '/knowledge_snapshot_id', '/max_bytes',
    ]
    : ['/analysis'];
  if (!isCoordinate && errors.some(({ instancePath, keyword, params }) =>
    instancePath === '/action' && keyword === 'const' && params.allowedValue === 'submit')) return [];
  const stepPayloads = ['decision', 'evidence_request', 'knowledge_decisions'];
  const providedStepPayloads = isCoordinate && rawInput?.operation === 'step'
    ? stepPayloads.filter(key => rawInput[key] !== undefined) : [];
  const ignoredMissing = providedStepPayloads.length === 1
    ? new Set(stepPayloads.filter(key => key !== providedStepPayloads[0])) : null;
  const issues = [];
  const seen = new Set();
  for (const { instancePath, keyword: rule, params, schemaPath = '' } of errors) {
    if (isCoordinate && (!coordinatePrefix || !String(schemaPath).startsWith(coordinatePrefix))) continue;
    if (rule === 'required' && instancePath === '' && ignoredMissing?.has(params.missingProperty)) continue;
    const path = rule === 'required'
      ? `${instancePath}/${params.missingProperty.replaceAll('~', '~0').replaceAll('/', '~1')}`
      : instancePath;
    if (path.length > 256 || !prefixes.some(prefix => path === prefix || path.startsWith(`${prefix}/`))) continue;
    const key = `${path}:${rule}`;
    if (seen.has(key)) continue;
    seen.add(key);
    issues.push({ path, rule, ...(Number.isFinite(params.limit) ? { limit: params.limit } : {}) });
    if (issues.length === 12) break;
  }
  return issues;
}

function failureData(error, input, rawInput = null) {
  if (!input && Array.isArray(error.details)) {
    const issues = analysisInputIssues(error.details, rawInput);
    if (issues.length) {
      const nextAction = rawInput?.action === 'coordinate' && rawInput.run_id
        ? (rawInput.packet_id
          ? { action: 'coordinate', args: { operation: 'step', run_id: rawInput.run_id, packet_id: rawInput.packet_id } }
          : { action: 'coordinate', args: { operation: 'resume', run_id: rawInput.run_id } })
        : undefined;
      return {
        failure_stage: 'input',
        business_write_started: false,
        validation_issues: issues,
        ...(nextAction ? { next_action: nextAction } : {}),
      };
    }
  }
  const data = error.details && !Array.isArray(error.details) ? error.details : {};
  if (input?.action === 'submit' && !Object.hasOwn(data, 'next_action')) {
    return { ...data, next_action: { action: 'status', args: { run_id: input.run_id } } };
  }
  return data;
}

function dailyResultBytes(result) {
  return Buffer.byteLength(`${JSON.stringify(result)}\n`);
}

function fitDailyErrorResult(result, input, rawInput = null) {
  const budgetInput = input ?? (rawInput?.action === 'coordinate'
    && Number.isSafeInteger(rawInput.max_bytes)
    && rawInput.max_bytes >= 1024 && rawInput.max_bytes <= 65536
    ? { action: 'coordinate', max_bytes: rawInput.max_bytes } : null);
  const limit = budgetInput?.action === 'coordinate' && Number.isSafeInteger(budgetInput.max_bytes)
    ? budgetInput.max_bytes : null;
  if (!limit || dailyResultBytes(result) <= limit) return result;
  const data = result.data && typeof result.data === 'object' ? result.data : {};
  const compactData = Object.fromEntries([
    'failure_stage', 'reason_code', 'retryable_repair', 'next_action', 'run_id', 'state',
    'max_bytes_limit', 'recovery',
  ].filter(key => Object.hasOwn(data, key)).map(key => [key, data[key]]));
  if (Array.isArray(data.validation_issues))
    compactData.validation_issues = data.validation_issues.slice(0, 3);
  const candidates = [
    { ...result, message: String(result.code).slice(0, 80), warnings: [], data },
    { ...result, message: String(result.code).slice(0, 80), warnings: [], data: compactData },
    { ...result, message: String(result.code).slice(0, 80), warnings: [],
      data: Object.hasOwn(compactData, 'next_action') ? { next_action: compactData.next_action } : {} },
    { ...result, message: 'Request failed', warnings: [], data: {} },
  ];
  return candidates.find(candidate => dailyResultBytes(candidate) <= limit) ?? candidates.at(-1);
}

export async function runDailyWorkflowCommand(argv, { delegate } = {}) {
  let input;
  let rawInput = null;
  const invokedEffects = {};
  try {
    const request = await readCommandJsonRequest(argv, { rejectDuplicateKeys: 'all' });
    rawInput = request.input ?? null;
    const { action, section } = request.input ?? {};
    // Status and report reads bypass the workflow gate. Other requests keep
    // the child boundary so the parent can report interrupted writes safely.
    if (delegate && action !== 'status' && !(action === 'read' && section === 'report')) {
      return delegate(request.raw);
    }
    input = validateCommandInput(command, 'request', request.input);
    const measure = data => Buffer.byteLength(`${JSON.stringify(success(data, input, invokedEffects))}\n`);
    const observe = effects => Object.assign(invokedEffects, effects);
    // The coordinated entry composes the same service methods; it is a second
    // request shape on one command, not a second command.
    const data = input.action === 'coordinate'
      ? await (await import('../../src/services/daily-workflow-coordinator.js')).coordinateDailyWorkflow(input, { measure, observe })
      : await (await import('../../src/services/daily-workflow.js')).runDailyWorkflow(input, { measure, observe });
    const result = success(data, input, invokedEffects);
    return writeAgentResult(result, { exitCode: result.status === 'blocked' ? 2 : 0 });
  } catch (error) {
    if (!input && error instanceof TypeError && !error.code) error.code = 'INVALID_ARGUMENT';
    const result = fitDailyErrorResult(errorAgentResult({
      command, error, data: failureData(error, input, rawInput),
      sideEffects: { localRead: Boolean(input), localWrite: mayWriteLocal(input), ...invokedEffects },
    }), input, rawInput);
    return writeAgentResult(result, { exitCode: 1 });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runDailyWorkflowCommand(process.argv.slice(2));
}
