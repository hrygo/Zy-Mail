/**
 * Shared constants and utilities for email classification.
 *
 * User-specific values (name, email, watched senders, feishu id) are
 * loaded from ~/.zymail/config.toml via src/config.js.
 * Pure functions (classify, htmlToText, findHeader, etc.) have no config dependency.
 */

import { addressParser } from "postal-mime";
import { config } from "./config.js";
import { safeExecFileSync } from "./install/process.js";
import { isProtectedRecipient as isPolicyProtectedRecipient } from "./policy/recipient-policy.js";
import { createPriorityRuleMatcher, priorityRuleMode } from "./services/priority-rule-matcher.js";
import { priorityRuleStore } from "./services/priority-rule-store.js";
import { detectSpam } from "./services/spam-detector.js";

export const MY_NAME = config.user.name;
export const MY_EMAIL = config.user.email;
export const MY_EMAIL_USER = config.user.emailUser;

export const WATCHED_SENDERS = config.watched.senders;
export const KEYWORDS = config.watched.keywords;

export const LARK_CLI = config.larkCli;
export const FEISHU_USER_ID = config.user.feishuOpenId;
export const FEISHU_AS = config.feishu?.as || "user";
export const FEISHU_CHAT_ID = config.feishu?.chatId || "";

/**
 * Return the priority level for callers that pass mail fields and rules together.
 * @returns {"P0"|"P1"|"P2"}
 */
export function classify(email = {}) {
  return classifyEmailDecision(email, { priorityRules: email?.priorityRules }).level;
}

/**
 * Generate a synthetic message ID for dedup when real message-id is missing.
 */
export function syntheticId(subject, from, date) {
  const parts = [subject || "", from || "", date || ""].join("|");
  // Simple hash to keep ID short and deterministic
  let h = 0;
  for (let i = 0; i < parts.length; i++) {
    h = ((h << 5) - h + parts.charCodeAt(i)) | 0;
  }
  return `synthetic-${Math.abs(h).toString(36)}`;
}
/**
 * Convert HTML to plain text (lightweight, no dependency).
 * Preserves block structure, strips tags, decodes entities.
 */
export function htmlToText(html) {
  if (!html || typeof html !== "string") return "";
  return html
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<\/div>/gi, "\n")
    .replace(/<\/li>/gi, "\n")
    .replace(/<\/tr>/gi, "\n")
    .replace(/<\/h[1-6]>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n)))
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Extract a header value from postal-mime v2 headers (array of {key, value}).
 * Returns null if not found.
 */
export function findHeader(headers, name) {
  if (!headers) return null;
  const lower = name.toLowerCase();
  for (let i = 0; i < headers.length; i++) {
    const entry = headers[i];
    if (entry && entry.key && entry.key.toLowerCase() === lower) return entry.value;
  }
  return null;
}

/**
 * Normalize email subject for thread matching.
 * Strips Re/Fw/回复/转发 prefixes recursively, collapses whitespace.
 */
export function normalizeSubject(subject) {
  return displayThreadSubject(subject).toLowerCase();
}

/**
 * Prepare a case-preserving subject for thread display.
 * Repeated reply/forward prefixes are removed and whitespace is normalized.
 */
export function displayThreadSubject(subject) {
  let value = String(subject || "").trim();
  let previous;
  do {
    previous = value;
    value = value.replace(/^(Re|回复|答复|Fw|转发|Fwd)\s*[:：]\s*/i, "");
  } while (value !== previous);
  return value.replace(/\s+/g, " ").trim();
}

/**
 * Execute lark-cli synchronously with cross-platform safety.
 * Windows npm shims are resolved to their Node.js entrypoint first, so
 * untrusted message/card content is never interpreted by cmd.exe.
 */
export function execLarkCli(args, options = {}) {
  return safeExecFileSync(LARK_CLI, args, { encoding: "utf-8", ...options });
}

/**
 * Extract email address from a recipient string.
 * Handles "Name <email@domain>" display-name format and bare "email@domain".
 * @param {string} addr - recipient string, possibly with display name
 * @returns {string} lowercase email address
 */
export function extractEmail(addr) {
  const m = String(addr).match(/<([^>]+)>/);
  return (m ? m[1] : addr).toLowerCase().trim();
}

/**
 * Bare email address shape accepted by the Coremail delivery API. Recipient
 * strings must be reduced to this form before they are sent.
 */
export const BARE_EMAIL_PATTERN = /^\S+@\S+\.\S+$/;

/**
 * Normalize a recipient string to a bare, lowercase email address.
 * Accepts "Name <email@domain>" display-name format and bare "email@domain".
 * Returns null when the input cannot be reduced to a valid email address,
 * so callers can reject it with a clear, early error instead of failing at
 * delivery time.
 * @param {string} addr - recipient string, possibly with display name
 * @returns {string|null} lowercase email address, or null if invalid
 */
export function normalizeRecipientAddress(addr) {
  const email = extractEmail(addr);
  return BARE_EMAIL_PATTERN.test(email) ? email : null;
}

/**
 * Check if a recipient is in the protected list (case-insensitive).
 * Handles both bare emails and "Name <email>" display-name format.
 * @param {string} addr - recipient string
 * @returns {boolean}
 */
export function isProtectedRecipient(addr, policy = null) {
  return isPolicyProtectedRecipient(extractEmail(addr), policy);
}

function recipientHeader(value) {
  let recipients = value;
  if (typeof value === "string" && /^\s*[\["]/.test(value)) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed) || typeof parsed === "string") recipients = parsed;
    } catch {
      // Legacy rows can store the original mailbox header as text.
    }
  }
  if (!Array.isArray(recipients)) return typeof recipients === "string" ? recipients.trim() : "";
  return recipients.map((recipient) => {
    const value = typeof recipient === "string"
      ? recipient
      : recipient?.address || recipient?.email || recipient?.addr;
    if (typeof value !== "string") return "";
    // Coremail arrays contain one mailbox per entry and can have unquoted
    // commas in display names. Keep each formatted entry's actual mailbox.
    return (value.match(/<[^<>]+>\s*$/u)?.[0] || value).trim();
  }).filter(Boolean).join(", ");
}

function senderHeader(email) {
  if (email.from) return email.from;
  const address = email.from_addr || email.fromAddr;
  const name = email.from_name || email.fromName;
  return address && name ? `${name} <${address}>` : address || name || "";
}

function systemEmailDecision(subject, isDirect) {
  // A routine subject can still ask the recipient to take action.
  const hasActionVerb = /提交|确认|审批|回复|填写|报送|反馈|整改|完成|汇报|办理|落实|签署|核对/.test(subject);
  if (!hasActionVerb && /周报|月报|双周|工作总结|获奖.*名单|公示|通知公告|例会/i.test(subject)) {
    return { level: "P2", reason_code: "system_routine", reasoning: "例行邮件无明确待办，系统默认 P2。" };
  }
  if (isDirect) {
    return { level: "P0", reason_code: "system_direct", reasoning: "本人在收件人（To）中，系统默认 P0。" };
  }
  return { level: "P2", reason_code: "system_default", reasoning: "本人未在收件人（To）中，系统默认 P2。" };
}

function priorityRuleCondition(rule) {
  if (rule.type === "keyword") return `主题或正文包含“${rule.pattern}”`;
  return `发件人${rule.match === "exact" ? "等于" : "包含"}“${rule.pattern}”`;
}

/**
 * Classify a captured message or stored row using the same rule snapshot.
 * Returns the effective priority, the system default, and the explanation.
 * knownHam records an explicit local disposition overriding an inferred spam decision.
 */
export function classifyEmailDecision(email, { priorityRules, userEmail = MY_EMAIL, knownHam = false } = {}) {
  if (!email) return { ...systemEmailDecision("", false), system_level: "P2" };

  const to = recipientHeader(email.to_list) || recipientHeader(email.to) || recipientHeader(email.to_addr);
  const cc = recipientHeader(email.cc_list) || recipientHeader(email.cc) || recipientHeader(email.cc_addr);
  const from = senderHeader(email);
  const subject = email.subject || "";
  const html = email.html || email.htmlBody || email.html_body || "";
  const text = email.text || email.textBody || email.text_body || htmlToText(html);
  const spam = knownHam ? null : detectSpam({ from, to, cc, subject, text, html, headers: email.headers || [] });
  if (spam?.isSpam) {
    return {
      level: "P2",
      reason_code: "spam",
      reasoning: "检测到垃圾邮件，系统自动归为 P2。",
      system_level: "P2",
      intent: "spam",
      confidence: spam.score,
    };
  }

  const rules = priorityRules === undefined
    ? priorityRuleStore.load({ materialize: false, strict: false }).rules
    : priorityRules;
  const ownAddress = userEmail ? extractEmail(userEmail) : "";
  const isDirect = ownAddress.includes("@") && addressParser(to, { flatten: true })
    .some((mailbox) => mailbox.address?.toLowerCase() === ownAddress);
  const system = systemEmailDecision(subject, isDirect);
  const findPriorityRule = createPriorityRuleMatcher({ from, subject, text }, rules);
  const fixed = findPriorityRule((rule) =>
    priorityRuleMode(rule) === "fixed" && (rule.level !== "P0" || isDirect));
  if (fixed) {
    return {
      level: fixed.level,
      reason_code: "priority_fixed",
      reasoning: `${system.reasoning}固定规则命中（${priorityRuleCondition(fixed)}），设为 ${fixed.level}。`,
      system_level: system.level,
      ...(fixed.id ? { rule_id: fixed.id } : {}),
    };
  }

  const watch = system.level === "P2" && findPriorityRule((rule) =>
    priorityRuleMode(rule) === "watch" && rule.level === "P1");
  if (watch) {
    return {
      level: "P1",
      reason_code: "priority_watch",
      reasoning: `${system.reasoning}关注规则命中（${priorityRuleCondition(watch)}），提升为 P1。`,
      system_level: system.level,
      ...(watch.id ? { rule_id: watch.id } : {}),
    };
  }
  return { ...system, system_level: system.level };
}

export function classifyEmail(email, options) {
  return classifyEmailDecision(email, options).level;
}
