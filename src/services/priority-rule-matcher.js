/**
 * Pure priority-rule normalization, validation, and matching.
 *
 * This module deliberately has no persistence or application-config imports.
 * The caller owns the rule snapshot and decides how its result participates in
 * the wider classification flow.
 */

import { PRIORITY_RULE_VERSION } from "../domain/mail/priority-rule-version.js";

export { PRIORITY_RULE_VERSION };

export const PRIORITY_LEVELS = Object.freeze(["P0", "P1", "P2"]);
export const PRIORITY_RULE_MODES = Object.freeze(["fixed", "watch"]);
export const PRIORITY_RULE_TYPES = Object.freeze(["sender", "keyword"]);
export const PRIORITY_RULE_MATCHES = Object.freeze(["exact", "contains"]);
export const PRIORITY_RULE_SOURCES = Object.freeze(["user", "legacy"]);

// Keep local rule configuration bounded at the validation boundary.  Sender
// patterns allow legacy display-name text, while keyword patterns are shorter
// phrases intended for subject/body scanning.
export const MAX_PRIORITY_RULES = 200;
export const MAX_PRIORITY_RULE_ID_LENGTH = 128;
export const MAX_PRIORITY_SENDER_PATTERN_LENGTH = 512;
export const MAX_PRIORITY_KEYWORD_PATTERN_LENGTH = 256;

const VALIDATION_ERROR_CODE = "PRIORITY_RULES_INVALID";

function validationError(message, details = {}) {
  const error = new TypeError(message);
  error.code = VALIDATION_ERROR_CODE;
  Object.assign(error, details);
  return error;
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function trimString(value) {
  return typeof value === "string" ? value.trim() : value;
}

function normalizeEnum(value, casing) {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  return casing === "upper" ? trimmed.toUpperCase() : trimmed.toLowerCase();
}

export function priorityRuleSemanticKey({ type, match, pattern }) {
  return [type, match, pattern].map((value) => String(value).trim().toLowerCase()).join("\u0000");
}

export function priorityRuleMode(rule) {
  if (rule.mode !== undefined) return normalizeEnum(rule.mode, "lower");
  return normalizeEnum(rule.level, "upper") === "P1" ? "watch" : "fixed";
}

function hasControlCharacter(value) {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint <= 0x1f || codePoint === 0x7f) return true;
  }
  return false;
}

/**
 * Normalize the supported rule fields without mutating the supplied object.
 * An id is generated only when the caller supplies an idFactory; this keeps
 * id allocation deterministic and under the caller's control.
 */
export function normalizePriorityRule(rule, options = {}) {
  if (!isObject(rule)) throw validationError("Priority rule must be an object");

  const normalized = {
    id: rule.id === undefined ? undefined : trimString(rule.id),
    enabled: rule.enabled,
    type: normalizeEnum(rule.type, "lower"),
    pattern: trimString(rule.pattern),
    match: normalizeEnum(rule.match, "lower"),
    level: normalizeEnum(rule.level, "upper"),
    mode: priorityRuleMode(rule),
    source: normalizeEnum(rule.source, "lower"),
  };

  if (normalized.id === undefined && typeof options?.idFactory === "function") {
    normalized.id = trimString(options.idFactory({ ...normalized }));
  }

  return normalized;
}

function invalidField(index, field, message) {
  throw validationError(message, { ruleIndex: index, field });
}

/**
 * Return a normalized, validated copy of a rule array.
 */
export function validatePriorityRules(rules, options = {}) {
  if (!Array.isArray(rules)) throw validationError("Priority rules must be an array");
  if (rules.length > MAX_PRIORITY_RULES) {
    throw validationError(`Priority rules must contain no more than ${MAX_PRIORITY_RULES} rules`);
  }

  const normalizedRules = [];
  const ids = new Set();

  for (let index = 0; index < rules.length; index += 1) {
    const rule = rules[index];
    if (!isObject(rule)) invalidField(index, "rule", "Priority rule must be an object");

    const normalized = normalizePriorityRule(rule, options);

    if (typeof normalized.enabled !== "boolean") {
      invalidField(index, "enabled", "Priority rule enabled must be boolean");
    }
    if (!PRIORITY_RULE_TYPES.includes(normalized.type)) {
      invalidField(index, "type", "Priority rule type is invalid");
    }
    if (!PRIORITY_RULE_MATCHES.includes(normalized.match)) {
      invalidField(index, "match", "Priority rule match is invalid");
    }
    if (normalized.type === "keyword" && normalized.match !== "contains") {
      invalidField(index, "match", "Keyword priority rules only support contains matching");
    }
    if (normalized.type === "sender" && normalized.match === "contains" && normalized.source !== "legacy") {
      invalidField(index, "match", "Sender contains matching is reserved for legacy priority rules");
    }
    if (!PRIORITY_LEVELS.includes(normalized.level)) {
      invalidField(index, "level", "Priority rule level is invalid");
    }
    if (!PRIORITY_RULE_MODES.includes(normalized.mode)) {
      invalidField(index, "mode", "Priority rule mode is invalid");
    }
    if (normalized.mode === "watch" && normalized.level !== "P1") {
      invalidField(index, "level", "Watch priority rules only support P1");
    }
    if (!PRIORITY_RULE_SOURCES.includes(normalized.source)) {
      invalidField(index, "source", "Priority rule source is invalid");
    }
    if (typeof normalized.id !== "string" || normalized.id.length === 0 || hasControlCharacter(normalized.id)) {
      invalidField(index, "id", "Priority rule id must be a non-empty string");
    }
    if (normalized.id.length > MAX_PRIORITY_RULE_ID_LENGTH) {
      invalidField(index, "id", "Priority rule id is too long");
    }
    if (typeof normalized.pattern !== "string" || normalized.pattern.length === 0) {
      invalidField(index, "pattern", "Priority rule pattern must be a non-empty string");
    }
    if (typeof normalized.pattern === "string" && hasControlCharacter(normalized.pattern)) {
      invalidField(index, "pattern", "Priority rule pattern must not contain control characters");
    }
    const maxPatternLength = normalized.type === "sender"
      ? MAX_PRIORITY_SENDER_PATTERN_LENGTH
      : MAX_PRIORITY_KEYWORD_PATTERN_LENGTH;
    if (normalized.pattern.length > maxPatternLength) {
      invalidField(index, "pattern", "Priority rule pattern is too long");
    }
    if (ids.has(normalized.id)) {
      invalidField(index, "id", "Priority rule ids must be unique");
    }

    ids.add(normalized.id);
    normalizedRules.push(normalized);
  }

  return normalizedRules;
}

function textValue(value) {
  return value === undefined || value === null ? "" : String(value);
}

function mailboxAddress(value) {
  const raw = textValue(value).trim();
  const opening = raw.lastIndexOf("<");
  if (opening < 0) return raw;

  const closing = raw.indexOf(">", opening + 1);
  if (closing < 0) return raw;
  return raw.slice(opening + 1, closing).trim();
}

function normalizedRuleField(value, casing) {
  return normalizeEnum(value, casing);
}

function matchesRule(from, keywordCorpus, rule) {
  const type = normalizedRuleField(rule?.type, "lower");
  const match = normalizedRuleField(rule?.match, "lower");
  const pattern = trimString(rule?.pattern);
  if (typeof pattern !== "string" || pattern.length === 0) return false;

  if (type === "sender" && match === "exact") {
    const sender = mailboxAddress(from).toLowerCase();
    const expected = mailboxAddress(pattern).toLowerCase();
    return sender.length > 0 && sender === expected;
  }

  if (type === "sender" && match === "contains") {
    return textValue(from).trim().toLowerCase().includes(pattern.toLowerCase());
  }

  if (type === "keyword" && match === "contains") {
    return keywordCorpus().includes(pattern.toLowerCase());
  }

  return false;
}

/**
 * Match one message against an ordered snapshot, sharing the keyword search
 * text across successive eligibility filters. Sender rules never build it.
 */
export function createPriorityRuleMatcher({ from, subject, text } = {}, rules) {
  let corpus;
  const keywordCorpus = () => corpus ??= `${textValue(subject)} ${textValue(text)}`.toLowerCase();

  return (isEligible = () => true) => {
    if (!Array.isArray(rules)) return null;

    for (const rule of rules) {
      if (!isObject(rule) || rule.enabled !== true || !isEligible(rule)) continue;
      if (matchesRule(from, keywordCorpus, rule)) return rule;
    }
    return null;
  };
}

/** Return the first matching original rule object from the snapshot. */
export function findMatchingPriorityRule(email, rules, isEligible) {
  return createPriorityRuleMatcher(email, rules)(isEligible);
}
