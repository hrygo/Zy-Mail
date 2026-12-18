#!/usr/bin/env node
/**
 * Isolated, local benchmark for the daily-workflow CLI contract.
 *
 * The semantic requests below are scripted from synthetic gold markers. This
 * measures the CLI's preservation and verification of known inputs; it does
 * not measure an Agent or model's semantic quality.
 *
 * Run against any checkout (including a baseline that does not contain this
 * script):
 *   node scripts/agent-eval/daily-workflow-benchmark.js --root /absolute/repo
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const SCRIPT_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const SCHEMA_VERSION = 1;
const BODY_READ_CHARS = 2400;
const TEST_NOW = "2026-11-26T10:00:00+08:00";
const DUE_DATE = "2099-12-31";
const CASES = Object.freeze([
  Object.freeze({ case_id: "empty-0", levels: [], long_body: false }),
  Object.freeze({
    case_id: "mixed-15",
    levels: ["P0", "P1", "P1", "P2", "P1", "P0", "P2", "P1", "P1", "P2", "P1", "P2", "P1", "P2", "P1"],
    long_body: false,
  }),
  Object.freeze({
    case_id: "mixed-25",
    levels: ["P0", "P1", "P2", "P1", "P1", "P2", "P0", "P1", "P2", "P1", "P1", "P2", "P1", "P0", "P2", "P1", "P1", "P2", "P1", "P1", "P2", "P1", "P1", "P2", "P1"],
    long_body: false,
  }),
  Object.freeze({
    case_id: "priority-tail-25-sharded",
    levels: [...Array(7).fill("P0"), ...Array(16).fill("P1"), "P0", "P2"],
    long_body: true,
    late_urgent_index: 23,
  }),
]);

function parseArgs(args) {
  let root = SCRIPT_ROOT;
  let rootSeen = false;
  let strict = false;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--strict") {
      if (strict) throw new Error("--strict may be provided only once");
      strict = true;
      continue;
    }
    if (args[index] === "--root") {
      if (rootSeen) throw new Error("--root may be provided only once");
      const value = args[index + 1];
      if (!value || value.startsWith("--")) throw new Error("--root requires an absolute repository path");
      if (resolve(value) !== value) throw new Error("--root must be absolute");
      root = value;
      rootSeen = true;
      index += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${args[index]}`);
  }
  return { root, strict };
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function expectedCounts(rows) {
  return {
    total: rows.length,
    p0: rows.filter((row) => row.level === "P0").length,
    p1: rows.filter((row) => row.level === "P1").length,
    p2: rows.filter((row) => row.level === "P2").length,
  };
}

function makeRows(definition) {
  return definition.levels.map((level, index) => {
    const ordinal = String(index + 1).padStart(2, "0");
    const key = `${definition.case_id.toUpperCase().replaceAll(/[^A-Z0-9]+/g, "_")}_${ordinal}`;
    const ownerKnown = index % 4 !== 2;
    const hasAction = level !== "P2" && index % 3 !== 1;
    const hasDeadline = hasAction && index % 4 === 0;
    const unknownKind = !ownerKnown ? "owner"
      : hasAction && !hasDeadline && index % 7 === 5 ? "deadline" : null;
    const fact = `GOLD_FACT_${key}`;
    const owner = ownerKnown ? `GOLD_OWNER_${key}_ME` : `GOLD_OWNER_${key}_UNKNOWN`;
    const deadline = hasDeadline ? DUE_DATE : `GOLD_DEADLINE_${key}_UNKNOWN`;
    const lateUrgent = index === definition.late_urgent_index;
    const lateUrgentMarker = lateUrgent ? `GOLD_LATE_URGENT_${key}` : null;
    const markers = [fact, owner, deadline, ...(unknownKind ? [`GOLD_UNKNOWN_${unknownKind.toUpperCase()}_${key}`] : []),
      ...(lateUrgentMarker ? [lateUrgentMarker] : [])];
    const markerText = markers.join(" | ");
    const body = definition.long_body
      ? `${markerText} | ${"x".repeat(Math.max(0, BODY_READ_CHARS - markerText.length - 3))}`
      : `${markerText} | 合成日报材料 ${ordinal}`;
    return {
      ordinal,
      key,
      level,
      subject: `合成日报 ${definition.case_id} ${ordinal}`,
      message_id: `daily-benchmark-${definition.case_id}-${ordinal}@example.invalid`,
      body,
      fact,
      owner,
      owner_known: ownerKnown,
      deadline: hasDeadline ? DUE_DATE : null,
      deadline_marker: deadline,
      unknown_marker: unknownKind ? `GOLD_UNKNOWN_${unknownKind.toUpperCase()}_${key}` : null,
      late_urgent: lateUrgent,
      late_urgent_marker: lateUrgentMarker,
      has_action: hasAction,
      action_disposition: !hasAction ? null : ownerKnown ? "create" : "suggest",
      task_marker: hasAction ? `GOLD_TASK_${key}` : null,
      text_chars: Array.from(body).length,
    };
  });
}

function fixtureDigest() {
  return sha256(JSON.stringify(CASES.map((definition) => ({
    ...definition,
    rows: makeRows(definition),
  }))));
}

function jsonResponse(result) {
  try {
    return JSON.parse(result.stdout);
  } catch {
    return null;
  }
}

function recordCall(metrics, action, cliPath, root, env, input) {
  const started = process.hrtime.bigint();
  const result = spawnSync(process.execPath, [cliPath, "daily-workflow", "--input", "-", "--agent-json"], {
    cwd: root,
    env,
    encoding: "utf8",
    input: JSON.stringify(input),
    timeout: 30_000,
  });
  const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
  const response = jsonResponse(result);
  const call = {
    action,
    exit_code: result.status ?? null,
    duration_ms: Number(durationMs.toFixed(3)),
    stdout_bytes: Buffer.byteLength(result.stdout ?? "", "utf8"),
    parsed_json: response !== null,
    code: response?.code ?? null,
  };
  metrics.calls.push(call);
  if (result.error || result.status !== 0 || !response) {
    call.error = String(result.error?.message ?? `${response?.code ?? "CLI_RESULT_UNAVAILABLE"}: ${response?.message ?? ""}`).slice(0, 320);
    if (response?.data !== undefined) call.error_details = response.data;
  }
  if (response) {
    assert.equal(response.command, "daily-workflow", "unexpected CLI command in envelope");
    assert.equal(response.side_effects?.remote_read, false, "benchmark must not read remote services");
    assert.equal(response.side_effects?.remote_write, false, "benchmark must not write remote services");
  }
  return { response, call };
}

function marksOfRow(row) {
  return [row.fact, row.owner, row.deadline_marker, row.unknown_marker, row.late_urgent_marker].filter(Boolean);
}

function semanticFor(mails, rowsByIndex, shardCount) {
  const rows = mails.map((mail) => {
    const gold = rowsByIndex.get(mail.mail_index);
    assert.ok(gold, `mail ${mail.mail_index} was not seeded by the benchmark`);
    return { mail, gold };
  });
  const summary = rows.flatMap(({ gold }) => marksOfRow(gold)).join("; ");
  const messages = rows.map(({ mail, gold }) => ({
    mail_index: mail.mail_index,
    facts: marksOfRow(gold),
    interpretation: gold.late_urgent ? `GOLD_LATE_URGENT ${gold.key}` : `GOLD_INTERPRETATION_${gold.key}`,
    action_state: gold.action_disposition === "create" ? "required"
      : gold.action_disposition === "suggest" ? "unknown" : "none",
    knowledge_assessment: { decision: "not_reusable", reason: "脚本化合成基准，不捕获知识" },
  }));
  const actions = rows.filter(({ gold }) => gold.has_action).map(({ mail, gold }) => {
    const ref = `mail:${mail.mail_index}`;
    const description = `${gold.task_marker} ${gold.owner_known ? "责任明确" : "责任未知"}`;
    const admitsTask = gold.action_disposition === "create";
    const deadlineSources = gold.deadline ? [{
      date: gold.deadline,
      role: "self_review",
      ref_id: ref,
      applies_to: description,
    }] : [];
    return {
      mail_index: mail.mail_index,
      description,
      deadline: gold.deadline,
      deadline_sources: deadlineSources,
      disposition: gold.action_disposition,
      outcome: admitsTask ? `完成 ${gold.task_marker}` : null,
      responsibility: admitsTask ? { kind: "perform", evidence_refs: [ref] } : null,
      evidence_refs: [ref],
      existing_action: null,
    };
  });
  return {
    summary: summary || "合成空日报，无新增邮件。",
    messages,
    actions,
    connections: [],
    knowledge_proposals: [],
    ...(shardCount ? { shards: Array.from({ length: shardCount }, (_, shard_index) => ({
      shard_index,
      summary: `GOLD_SHARD_${String(shard_index + 1).padStart(2, "0")}`,
    })) } : {}),
  };
}

function reportRecordAccumulator() {
  return { report: null, records: [], fragments: [], unknown_kinds: [] };
}

function addReportPage(accumulator, data) {
  if (data?.report && typeof data.report === "object") {
    accumulator.report = { ...(accumulator.report ?? {}), ...data.report };
  }
  for (const record of data?.report_records ?? []) {
    if (record?.encoding === "json" && typeof record.fragment === "string") {
      accumulator.fragments.push(record);
    } else if (typeof record?.kind === "string" && Object.hasOwn(record, "value")) {
      accumulator.records.push(record);
    } else {
      accumulator.unknown_kinds.push(record?.kind ?? "unknown");
    }
  }
}

function materializeReport(accumulator) {
  let report = accumulator.report ? structuredClone(accumulator.report) : {};
  if (accumulator.fragments.length) {
    const groups = new Map();
    for (const item of accumulator.fragments) {
      const key = `${item.record_index ?? "unknown"}:${item.kind}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    for (const [key, parts] of groups) {
      parts.sort((a, b) => a.start_offset - b.start_offset);
      let expectedOffset = 0;
      for (const part of parts) {
        if (part.start_offset !== expectedOffset || part.end_offset <= part.start_offset) {
          accumulator.unknown_kinds.push(`fragment_gap:${key}`);
          break;
        }
        expectedOffset = part.end_offset;
      }
      try {
        if (parts[0]?.start_offset !== 0 || parts.at(-1)?.final !== true) throw new Error("incomplete fragment");
        accumulator.records.push({ kind: parts[0].kind, value: JSON.parse(parts.map((part) => part.fragment).join("")) });
      } catch {
        accumulator.unknown_kinds.push(`incomplete_fragment:${key}`);
      }
    }
  }
  for (const { kind, value } of accumulator.records) {
    if (kind === "report") report = { ...report, ...(value && typeof value === "object" ? value : {}) };
    else if (kind === "counts" || kind === "summary") report[kind] = value;
    else {
      const fieldByKind = {
        priority: "priorities", priorities: "priorities", action: "actions", actions: "actions",
        other_message: "other_messages", other_messages: "other_messages", connection: "connections",
        connections: "connections", shard_summary: "shard_summaries", shard_summaries: "shard_summaries",
      };
      const field = fieldByKind[kind];
      if (!field) {
        accumulator.unknown_kinds.push(kind);
        continue;
      }
      report[field] ??= [];
      const additions = Array.isArray(value) ? value : [value];
      const keyOf = item => item?.mail_index !== undefined ? `${field}:mail:${item.mail_index}`
        : item?.description ? `${field}:description:${item.description}` : `${field}:${JSON.stringify(item)}`;
      const seen = new Set(report[field].map(keyOf));
      for (const item of additions) {
        const key = keyOf(item);
        if (!seen.has(key)) report[field].push(item), seen.add(key);
      }
    }
  }
  return report;
}

function nextReportRead(data, runId) {
  if (data?.report_next_action?.action) {
    return { action: data.report_next_action.action, ...data.report_next_action.args };
  }
  if (data?.report_has_more === true && Number.isSafeInteger(data.report_next_offset)) {
    return { action: "read", run_id: runId, section: "report", offset: data.report_next_offset };
  }
  return null;
}

function checkGoldCoverage({ report, rows, verification, workflowState, empty, unknownKinds, expectedShardCount = 0 }) {
  const expected = expectedCounts(rows);
  const checks = [];
  const fail = (code, detail = null) => checks.push({ code, passed: false, ...(detail ? { detail } : {}) });
  const pass = (code) => checks.push({ code, passed: true });

  if (empty) {
    if (workflowState === "empty") pass("empty_window_closed");
    else fail("empty_window_closed", workflowState ?? "state_missing");
    if (!report) pass("no_empty_report");
    else fail("no_empty_report", "unexpected_report");
    return { passed: checks.every((check) => check.passed), expected_counts: expected, checks };
  }

  if (verification?.ok === true) pass("report_verified");
  else fail("report_verified", verification?.ok ?? "missing");
  if (report?.counts && ["total", "p0", "p1", "p2"].every(key => report.counts[key] === expected[key])) pass("counts_match_gold");
  else fail("counts_match_gold", report?.counts ?? "missing");

  const reported = Array.isArray(report?.priorities) ? report.priorities : [];
  const byIndex = new Map(reported.map((item) => [item.mail_index, item]));
  const missingPriorities = [];
  const alteredPriorities = [];
  for (const row of rows.filter((item) => item.level !== "P2")) {
    const item = byIndex.get(row.mail_index);
    if (!item) {
      missingPriorities.push(row.key);
      continue;
    }
    if (item.level !== row.level || !item.facts?.includes(row.fact)
      || !item.facts?.includes(row.owner) || !item.facts?.includes(row.deadline_marker)
      || (row.unknown_marker && !item.facts?.includes(row.unknown_marker))
      || (row.late_urgent_marker && !item.facts?.includes(row.late_urgent_marker))) {
      alteredPriorities.push(row.key);
    }
  }
  if (!missingPriorities.length) pass("all_non_p2_messages_reported");
  else fail("all_non_p2_messages_reported", missingPriorities);
  if (!alteredPriorities.length) pass("priority_gold_markers_preserved");
  else fail("priority_gold_markers_preserved", alteredPriorities);

  const expectedActions = rows.filter((item) => item.has_action);
  const actions = Array.isArray(report?.actions) ? report.actions : [];
  const missingActions = [];
  const changedActions = [];
  for (const gold of expectedActions) {
    const action = actions.find((item) => String(item.description ?? "").includes(gold.task_marker));
    if (!action) missingActions.push(gold.task_marker);
    else if (action.disposition !== gold.action_disposition || action.deadline !== gold.deadline) changedActions.push(gold.task_marker);
  }
  if (actions.length === expectedActions.length && !missingActions.length) pass("action_coverage_exact");
  else fail("action_coverage_exact", { expected: expectedActions.length, actual: actions.length, missing: missingActions });
  if (!changedActions.length) pass("owner_and_deadline_gold_preserved");
  else fail("owner_and_deadline_gold_preserved", changedActions);

  const otherMessages = Array.isArray(report?.other_messages) ? report.other_messages : [];
  const otherByIndex = new Map(otherMessages.map((item) => [item.mail_index, item]));
  const missingOther = [];
  for (const row of rows.filter((item) => item.level === "P2")) {
    const item = otherByIndex.get(row.mail_index);
    if (!item || !item.facts?.includes(row.fact) || !item.facts?.includes(row.owner)
      || !item.facts?.includes(row.deadline_marker) || (row.unknown_marker && !item.facts?.includes(row.unknown_marker))) {
      missingOther.push(row.key);
    }
  }
  if (!missingOther.length) pass("all_p2_messages_reported");
  else fail("all_p2_messages_reported", missingOther);
  if (expectedShardCount === 0 || report?.shard_summaries?.length === expectedShardCount) pass("shard_summaries_complete");
  else fail("shard_summaries_complete", { expected: expectedShardCount, actual: report?.shard_summaries?.length ?? 0 });
  if (!unknownKinds.length) pass("report_page_records_understood");
  else fail("report_page_records_understood", unknownKinds);
  return { passed: checks.every((check) => check.passed), expected_counts: expected, checks };
}

async function loadFixtureHelpers(root) {
  const helperPath = join(root, "test", "helpers", "cli-fixtures.js");
  if (!existsSync(helperPath)) throw new Error(`fixture helper is missing in root: ${helperPath}`);
  return import(pathToFileURL(helperPath).href);
}

async function runCase({ root, fixtureHelpers, definition, tempRoot, cliPath }) {
  const gold = makeRows(definition);
  const fx = fixtureHelpers.createCliFixture();
  const metrics = { calls: [] };
  const rowByIndex = new Map();
  try {
    const isolatedHome = join(tempRoot, `${definition.case_id}-home`);
    const isolatedXdg = join(tempRoot, `${definition.case_id}-xdg`);
    mkdirSync(isolatedHome, { recursive: true, mode: 0o700 });
    mkdirSync(isolatedXdg, { recursive: true, mode: 0o700 });
    writeFileSync(join(fx.home, "config.toml"), '[user]\nemail = "daily-benchmark@example.invalid"\n', { mode: 0o600 });
    const env = {
      ...process.env,
      HOME: isolatedHome,
      ZYMAIL_HOME: fx.home,
      XDG_DATA_HOME: isolatedXdg,
      NODE_ENV: "test",
      ZYMAIL_TEST_NOW: TEST_NOW,
      ZYMAIL_POLICY_TEST: "1",
    };
    const runDate = new Date().toISOString();
    for (const row of gold) {
      const mailIndex = fixtureHelpers.insertInbound(fx.db, {
        message_id: row.message_id,
        subject: row.subject,
        from_addr: `sender-${row.ordinal}@example.invalid`,
        from_name: `Synthetic Sender ${row.ordinal}`,
        to_addr: "daily-benchmark@example.invalid",
        date: runDate,
        text_body: row.body,
      });
      fx.db.prepare("INSERT INTO classifications (email_id,level,classified_by) VALUES (?,?,'rule')").run(mailIndex, row.level);
      row.mail_index = mailIndex;
      rowByIndex.set(mailIndex, row);
    }
    fx.db.close();

    if (gold.length === 0) {
      const { response } = recordCall(metrics, "begin", cliPath, root, env, { action: "begin" });
      return caseResult(definition, gold, metrics, response, null, "empty");
    }

    const first = recordCall(metrics, "begin", cliPath, root, env, { action: "begin" });
    let data = first.response?.data;
    const runId = data?.run_id;
    if (!runId || data?.state !== "needs_analysis") {
      return caseResult(definition, gold, metrics, first.response, null, data?.state ?? "begin_failed");
    }

    const mails = [];
    let action = first.response.data.next_action;
    let shardCount = first.response.data.analysis_plan?.state === "sharded"
      ? first.response.data.analysis_plan.required_shards : 0;
    mails.push(...(first.response.data.mails ?? []));
    const seenHandoff = new Set();
    let handoffPages = 0;
    while (action?.action === "read" && action.args?.section === "handoff") {
      const cursor = JSON.stringify(action.args);
      if (seenHandoff.has(cursor) || handoffPages >= 500) {
        return caseResult(definition, gold, metrics, first.response, null, "handoff_cursor_cycle");
      }
      seenHandoff.add(cursor);
      handoffPages += 1;
      const pageCall = recordCall(metrics, "read:handoff", cliPath, root, env, { action: "read", ...action.args });
      if (!pageCall.response?.data) return caseResult(definition, gold, metrics, pageCall.response, null, "handoff_page_failed");
      mails.push(...(pageCall.response.data.mails ?? []));
      if (pageCall.response.data.analysis_plan?.state === "sharded") shardCount = pageCall.response.data.analysis_plan.required_shards;
      action = pageCall.response.data.next_action;
    }
    if (action?.action !== "submit") {
      return caseResult(definition, gold, metrics, first.response, null, `unexpected_next_action:${action?.action ?? "null"}`);
    }

    const shardParts = new Map();
    for (const mail of mails) {
      for (const part of mail.shards ?? []) {
        shardParts.set(`${mail.mail_index}:${part.start}:${part.end}`, { mail_index: mail.mail_index, ...part });
      }
    }
    const requiredReads = shardCount
      ? [...shardParts.values()]
      : mails.filter((mail) => rowByIndex.get(mail.mail_index)?.has_action)
        .map((mail) => ({ mail_index: mail.mail_index, start: 0, end: rowByIndex.get(mail.mail_index).text_chars }));
    for (const part of requiredReads) {
      let offset = part.start;
      let reads = 0;
      while (offset < part.end) {
        if (reads >= 100) return caseResult(definition, gold, metrics, first.response, null, "body_read_limit_exceeded");
        reads += 1;
        const maxChars = Math.min(2500, part.end - offset);
        const readCall = recordCall(metrics, "read:body", cliPath, root, env, {
          action: "read", run_id: runId, section: "body", mail_index: part.mail_index, offset, max_chars: maxChars,
        });
        const bodyData = readCall.response?.data;
        if (!bodyData || !Number.isSafeInteger(bodyData.end_offset) || bodyData.end_offset <= offset) {
          return caseResult(definition, gold, metrics, readCall.response, null, "body_read_failed");
        }
        offset = Math.min(bodyData.end_offset, part.end);
      }
    }

    const semantic = semanticFor(mails, rowByIndex, shardCount);
    const submitCall = recordCall(metrics, "submit", cliPath, root, env, { action: "submit", run_id: runId, analysis: semantic });
    data = submitCall.response?.data;
    if (!data || submitCall.call.exit_code !== 0) {
      return caseResult(definition, gold, metrics, submitCall.response, null, `submit_failed:${submitCall.call.code ?? "unknown"}`);
    }

    let verification = data.verification ?? null;
    const accumulator = reportRecordAccumulator();
    addReportPage(accumulator, data);
    let finishResponse = submitCall.response;
    const candidateHasReport = Boolean(data.report || data.report_has_more || data.report_next_action);
    if (!candidateHasReport) {
      const finishCall = recordCall(metrics, "finish", cliPath, root, env, { action: "finish", run_id: runId });
      finishResponse = finishCall.response;
      verification = finishResponse?.data?.verification ?? verification;
      if (finishResponse?.data) addReportPage(accumulator, finishResponse.data);
      data = finishResponse?.data;
    }

    let reportRead = nextReportRead(data, runId);
    let reads = 0;
    while (reportRead && reads < 1000) {
      reads += 1;
      const { action: actionName, ...args } = reportRead;
      const pageCall = recordCall(metrics, "read:report", cliPath, root, env, { action: actionName, ...args });
      const pageData = pageCall.response?.data;
      if (!pageData) {
        accumulator.unknown_kinds.push("report_page_read_failed");
        break;
      }
      addReportPage(accumulator, pageData);
      reportRead = nextReportRead(pageData, runId);
    }
    if (reportRead) accumulator.unknown_kinds.push("report_page_limit_exceeded");
    const report = materializeReport(accumulator);
    const quality = checkGoldCoverage({ report: Object.keys(report).length ? report : null, rows: gold.map((row) => ({ ...row })),
      verification, workflowState: data?.state ?? finishResponse?.data?.state ?? null,
      empty: false, unknownKinds: accumulator.unknown_kinds, expectedShardCount: shardCount });
    return {
      case_id: definition.case_id,
      fixture_count: gold.length,
      analysis_input: "scripted_gold",
      model_quality_evaluated: false,
      workflow_state: data?.state ?? finishResponse?.data?.state ?? null,
      report_present: Object.keys(report).length > 0,
      verification: { ok: verification?.ok === true, scope: verification?.scope ?? null },
      sharded: shardCount > 0,
      shard_count: shardCount,
      gold_coverage: quality,
      telemetry: summarizeMetrics(metrics),
    };
  } catch (error) {
    return {
      case_id: definition.case_id,
      fixture_count: gold.length,
      analysis_input: "scripted_gold",
      model_quality_evaluated: false,
      workflow_state: "benchmark_error",
      report_present: false,
      verification: { ok: false, scope: null },
      sharded: definition.long_body,
      shard_count: null,
      gold_coverage: { passed: false, expected_counts: expectedCounts(gold), checks: [{ code: "benchmark_execution", passed: false,
        detail: String(error?.message ?? error).slice(0, 240) }] },
      telemetry: summarizeMetrics(metrics),
    };
  } finally {
    fixtureHelpers.cleanupFixture(fx);
  }
}

function caseResult(definition, gold, metrics, response, report, workflowState) {
  const quality = checkGoldCoverage({ report, rows: gold.map((row) => ({ ...row })), verification: response?.data?.verification,
    workflowState, empty: gold.length === 0, unknownKinds: [] });
  return {
    case_id: definition.case_id,
    fixture_count: gold.length,
    analysis_input: "scripted_gold",
    model_quality_evaluated: false,
    workflow_state: workflowState,
    report_present: Boolean(report),
    verification: { ok: response?.data?.verification?.ok === true, scope: response?.data?.verification?.scope ?? null },
    sharded: false,
    shard_count: 0,
    gold_coverage: quality,
    telemetry: summarizeMetrics(metrics),
  };
}

function summarizeMetrics(metrics) {
  const calls = metrics.calls;
  return {
    cli_call_count: calls.length,
    stdout_bytes: calls.reduce((sum, item) => sum + item.stdout_bytes, 0),
    median_cli_duration_ms: median(calls.map((item) => item.duration_ms)),
    calls,
  };
}

async function main() {
  const { root, strict } = parseArgs(process.argv.slice(2));
  const cliPath = join(root, "bin", "zy-mail.js");
  if (!existsSync(cliPath)) throw new Error(`CLI is missing in root: ${cliPath}`);
  const isolationRoot = mkdtempSync(join(tmpdir(), "zymail-daily-benchmark-"));
  const home = join(isolationRoot, "home");
  const xdg = join(isolationRoot, "xdg");
  const zymail = join(isolationRoot, "bootstrap-zymail");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(xdg, { recursive: true, mode: 0o700 });
  mkdirSync(zymail, { recursive: true, mode: 0o700 });
  const safeEnv = {};
  for (const key of ["PATH", "LANG", "LC_ALL", "TZ", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT"]) {
    if (process.env[key]) safeEnv[key] = process.env[key];
  }
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, safeEnv, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    TMP: isolationRoot,
    TEMP: isolationRoot,
    TMPDIR: isolationRoot,
    ZYMAIL_HOME: zymail,
    XDG_DATA_HOME: xdg,
    NODE_ENV: "test",
    ZYMAIL_TEST_NOW: TEST_NOW,
  });
  let cases;
  try {
    const fixtureHelpers = await loadFixtureHelpers(root);
    cases = [];
    for (const definition of CASES) {
      cases.push(await runCase({ root, fixtureHelpers, definition, tempRoot: isolationRoot, cliPath }));
    }
  } finally {
    rmSync(isolationRoot, { recursive: true, force: true });
  }
  const allCalls = cases.flatMap((item) => item.telemetry.calls);
  const output = {
    schema_version: SCHEMA_VERSION,
    benchmark: "daily-workflow-local-cli",
    fixture_schema_version: 1,
    fixture_digest: fixtureDigest(),
    root,
    root_head: gitHead(root),
    measurement: {
      source: "scripted_gold",
      model_quality_evaluated: false,
      network_services_used: false,
      real_mail_used: false,
      token_estimate: null,
      strict,
    },
    cases,
    totals: {
      case_count: cases.length,
      cli_call_count: allCalls.length,
      stdout_bytes: allCalls.reduce((sum, item) => sum + item.stdout_bytes, 0),
      median_cli_duration_ms: median(allCalls.map((item) => item.duration_ms)),
      gold_coverage_passed: cases.filter((item) => item.gold_coverage.passed).length,
      gold_coverage_failed: cases.filter((item) => !item.gold_coverage.passed).map((item) => item.case_id),
    },
  };
  output.exit_code = strict && output.totals.gold_coverage_failed.length > 0 ? 1 : 0;
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  if (output.exit_code !== 0) process.exitCode = output.exit_code;
}

function gitHead(root) {
  const result = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8", timeout: 5000 });
  return result.status === 0 ? result.stdout.trim() : null;
}

main().catch((error) => {
  process.stderr.write(`${String(error?.message ?? error)}\n`);
  process.exitCode = 1;
});
