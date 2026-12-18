#!/usr/bin/env node
/**
 * Build a run-bound Feishu patrol-card envelope from one briefing and one
 * validated Agent analysis.
 *
 * The legacy --summaries option remains available when this file is invoked
 * directly. The public `zy-mail patrol-card` command uses --analysis so the
 * generated card is tied to the same run and message identities as the
 * briefing.
 */
import { existsSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";

import { atomicWriteJson } from "../../src/artifacts/index.js";
import { assertContract, validateAnalysisAgainstBriefing } from "../../src/contracts/index.js";
import {
  createAgentResult,
  errorAgentResult,
  writeAgentResult,
} from "../../src/cli/agent-result.js";
import { redactText } from "../../src/install/result.js";
import { paths } from "../../src/paths.js";

const BRIEFING_FILE = paths.patrolBrief;
const OUTPUT_FILE = paths.patrolCard;
const AGENT_JSON = process.argv.includes("--agent-json") || process.env.ZYMAIL_AGENT_JSON === "1";
const ARGS = process.argv.slice(2).filter((value) => value !== "--agent-json");

function log(...values) {
  if (AGENT_JSON) console.error(...values);
  else console.log(...values);
}

function getArg(name) {
  const index = ARGS.indexOf(name);
  return index >= 0 ? ARGS[index + 1] : null;
}

function resolveInput(value, fallback) {
  return resolve(value || fallback);
}

function loadJson(path, label) {
  if (!existsSync(path)) throw new Error(`${label} is missing: ${path}`);
  try {
    let raw = readFileSync(path, "utf8");
    if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`${label} is invalid: ${error.message}`);
  }
}

function safeText(value, max = 300) {
  return redactText(String(value ?? ""))
    .replace(/[\0\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function countsFor(briefing) {
  const emails = Array.isArray(briefing?.emails) ? briefing.emails : [];
  return {
    total: emails.length,
    p0: emails.filter((email) => email.level === "P0").length,
    p1: emails.filter((email) => email.level === "P1").length,
    p2: emails.filter((email) => email.level === "P2").length,
  };
}

function summariesForAnalysis(analysis) {
  const result = {};
  for (const message of analysis?.messages || []) {
    const facts = Array.isArray(message.facts) ? message.facts : [];
    result[message.message_id] = {
      summary: safeText([...(facts.slice(0, 2)), message.interpretation].filter(Boolean).join("；"), 240),
      action_hint: message.action_state === "required" ? "需要跟进" : "",
    };
  }
  return result;
}

function briefingDate(briefing) {
  const raw = briefing?.fetched_at || briefing?.generated_at || "";
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return { date: "未知日期", time: "未知时间" };
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date).filter(({ type }) => type !== "literal").map(({ type, value }) => [type, value]));
  return {
    date: `${parts.month}月${parts.day}日`,
    time: `${parts.hour}:${parts.minute}`,
  };
}

function buildRawCard(briefing, summaries = {}, analysis = null) {
  const emails = briefing.emails;
  const p0 = emails.filter((email) => email.level === "P0");
  const p1 = emails.filter((email) => email.level === "P1");
  const p2 = emails.filter((email) => email.level === "P2");
  const { date, time } = briefingDate(briefing);
  const elements = [];

  let headerTemplate = "blue";
  if (p0.length > 3) headerTemplate = "red";
  else if (p0.length > 0) headerTemplate = "orange";
  else if (p1.length > 0) headerTemplate = "violet";

  elements.push({
    tag: "div",
    text: { tag: "lark_md", content: `🔴${p0.length} 🟡${p1.length} ⚪${p2.length} · 截至 ${time}` },
  });
  elements.push({ tag: "hr" });

  if (p0.length > 0) {
    const lines = p0.slice(0, 6).map((email) => {
      const summary = summaries[email.message_id]?.summary || "";
      return `🔴 **${safeText(email.subject, 100)}** — ${safeText(email.from, 120)}${summary ? `\n　${summary}` : ""}`;
    });
    if (p0.length > 6) lines.push(`及其他 ${p0.length - 6} 封`);
    elements.push({ tag: "div", text: { tag: "lark_md", content: lines.join("\n") } });
    elements.push({ tag: "hr" });
  }

  if (p1.length > 0) {
    const lines = p1.slice(0, 8).map((email) => {
      const summary = summaries[email.message_id]?.summary || "";
      return `🟡 **${safeText(email.subject, 100)}** — ${safeText(email.from, 120)}${summary ? ` — ${summary}` : ""}`;
    });
    if (p1.length > 8) lines.push(`及其他 ${p1.length - 8} 封`);
    elements.push({ tag: "div", text: { tag: "lark_md", content: lines.join("\n") } });
    elements.push({ tag: "hr" });
  }

  if (p2.length > 0) {
    const senders = [...new Set(p2.map((email) => safeText(email.from, 100)))];
    const suffix = senders.length > 5 ? ` 等${senders.length}人` : "";
    elements.push({
      tag: "div",
      text: { tag: "lark_md", content: `**⚪ 其他 (${p2.length}封)** — ${senders.slice(0, 5).join(" · ")}${suffix}` },
    });
    elements.push({ tag: "hr" });
  }

  if (analysis?.actions?.length > 0) {
    const lines = ["**📌 行动项**", ...analysis.actions.slice(0, 10).map((action) => {
      const deadline = action.deadline ? `（${safeText(action.deadline, 20)}）` : "";
      return `- ${action.priority === "high" ? "🔴" : "🟡"} ${safeText(action.description, 180)}${deadline}`;
    })];
    elements.push({ tag: "div", text: { tag: "lark_md", content: lines.join("\n") } });
    elements.push({ tag: "hr" });
  }

  elements.push({
    tag: "div",
    text: { tag: "lark_md", content: `${safeText(briefing.fetched_at || briefing.generated_at || "", 30)} · 规则分类 · Agent 摘要` },
  });

  return {
    schema: "2.0",
    header: {
      template: headerTemplate,
      title: { tag: "plain_text", content: "📬 邮件巡逻" },
      subtitle: { tag: "plain_text", content: `${date} ${time} · 🔴${p0.length} 🟡${p1.length} ⚪${p2.length}` },
    },
    body: { elements },
  };
}

function qualityWarnings(briefing, card) {
  const warnings = [];
  const levels = briefing.emails.filter((email) => ["P0", "P1"].includes(email.level));
  const priorityElements = (card.body?.elements || []).filter((element) => /[🔴🟡]/u.test(element.text?.content || ""));
  for (const element of priorityElements) {
    const content = String(element.text?.content || "");
    const plain = content.replace(/\*\*/g, "").replace(/[🔴🟡⚪⏰🔗]/gu, "").trim();
    if (plain.length < 50) warnings.push(`LOW_DENSITY: P0/P1 item too short (${plain.length} chars)`);
  }
  const hasActions = (card.body?.elements || []).some((element) => element.text?.content?.includes("行动项"));
  if (levels.length > 0 && !hasActions) {
    warnings.push("NO_ACTION_ITEMS: P0/P1 emails exist but no action items section found");
  }
  return warnings;
}

function portablePathRef(path) {
  const root = resolve(paths.home);
  const resolvedPath = resolve(path);
  const value = relative(root, resolvedPath).replaceAll("\\", "/");
  return value && !value.startsWith("..") && !value.startsWith("/") ? value : null;
}

function resultData({ briefing, briefingPath, analysisPath = null, outputPath, phase, generated = false, warnings = [] }) {
  const briefingRef = portablePathRef(briefingPath);
  const analysisRef = analysisPath ? portablePathRef(analysisPath) : null;
  const cardRef = portablePathRef(outputPath);
  const data = {
    pipeline: "patrol",
    phase,
    run_id: briefing.run_id,
    cursor: briefing.cursor,
    counts: countsFor(briefing),
    generated,
    paths: {
      briefing: resolve(briefingPath),
      ...(analysisPath ? { analysis: resolve(analysisPath) } : {}),
      card: resolve(outputPath),
    },
    path_refs: {
      root: "ZYMAIL_HOME",
      ...(briefingRef ? { briefing: briefingRef } : {}),
      ...(analysisRef ? { analysis: analysisRef } : {}),
      ...(cardRef ? { card: cardRef } : {}),
    },
  };
  if (warnings.length > 0) data.warning_count = warnings.length;
  return data;
}

function buildEnvelope(briefing, analysis, card) {
  const envelope = {
    schema_version: 2,
    pipeline: "patrol",
    run_id: briefing.run_id,
    source: "agent-analysis",
    counts: countsFor(briefing),
    summary: safeText(analysis.summary, 500),
    card,
  };
  assertContract("feishu-envelope-v2", envelope);
  return envelope;
}

function agentExitCode(result) {
  if (result?.status === "blocked") return 2;
  if (result?.status === "failed") return 1;
  if (result?.status === "needs_user_action") return 10;
  return 0;
}

function main() {
  const briefingPath = resolveInput(getArg("--briefing"), BRIEFING_FILE);
  const outputPath = resolveInput(getArg("--output"), OUTPUT_FILE);
  const briefing = loadJson(briefingPath, "patrol briefing");
  assertContract("briefing-v2", briefing);
  if (briefing.pipeline !== "patrol") throw new Error("briefing pipeline must be patrol");

  if (briefing.emails.length === 0) {
    log("No emails in briefing, skipping card build.");
    return AGENT_JSON ? createAgentResult({
      command: "patrol-card",
      code: "PATROL_CARD_SKIPPED_EMPTY",
      message: "Empty patrol briefing; no card was generated",
      data: resultData({ briefing, briefingPath, outputPath, phase: "card", generated: false }),
      sideEffects: { localRead: true },
      retryable: false,
    }) : null;
  }

  const analysisPath = getArg("--analysis");
  if (AGENT_JSON && !analysisPath) throw new Error("--analysis is required for the public patrol-card command");
  const analysis = analysisPath ? loadJson(resolve(analysisPath), "patrol analysis") : null;
  if (analysis) {
    assertContract("agent-analysis-v1", analysis);
    validateAnalysisAgainstBriefing(analysis, briefing);
  }
  const summaries = analysis ? summariesForAnalysis(analysis) : (() => {
    const raw = getArg("--summaries");
    if (!raw) return {};
    try { return JSON.parse(raw); } catch (error) { throw new Error(`--summaries is invalid JSON: ${error.message}`); }
  })();
  const card = buildRawCard(briefing, summaries, analysis);
  const warnings = qualityWarnings(briefing, card);
  if (briefing.emails.some((email) => ["P0", "P1"].includes(email.level) && !summaries[email.message_id]?.summary)) {
    warnings.push({ code: "PATROL_CARD_SUMMARY_MISSING", message: "Some P0/P1 items have no Agent summary" });
  }
  const envelope = analysis ? buildEnvelope(briefing, analysis, card) : card;
  atomicWriteJson(outputPath, envelope);
  const status = warnings.length > 0 ? ` (WARNING: ${warnings.length} quality issues)` : " (quality OK)";
  if (!AGENT_JSON && warnings.length > 0) {
    console.warn("QUALITY GATE WARNINGS:");
    for (const warning of warnings) console.warn(`  ⚠ ${typeof warning === "string" ? warning : warning.message}`);
  }
  log(`Patrol card built: ${outputPath} (P0:${briefing.emails.filter((email) => email.level === "P0").length} P1:${briefing.emails.filter((email) => email.level === "P1").length} P2:${briefing.emails.filter((email) => email.level === "P2").length})${status}`);
  if (!AGENT_JSON) return null;
  return createAgentResult({
    command: "patrol-card",
    code: "PATROL_CARD_READY",
    message: "Run-bound patrol card is ready for Feishu delivery",
    data: resultData({ briefing, briefingPath, analysisPath, outputPath, phase: "card", generated: true, warnings }),
    warnings,
    nextAction: { code: "SEND_PATROL_CARD", path_refs: { root: "ZYMAIL_HOME", card: portablePathRef(outputPath) || undefined } },
    sideEffects: { localRead: true, localWrite: true },
    retryable: false,
  });
}

try {
  const result = main();
  if (AGENT_JSON && result) writeAgentResult(result, { exitCode: agentExitCode(result) });
} catch (error) {
  if (AGENT_JSON) writeAgentResult(errorAgentResult({ command: "patrol-card", error, sideEffects: { localRead: true, localWrite: false } }), { exitCode: 1 });
  else {
    console.error(error.message || String(error));
    process.exitCode = 1;
  }
}
