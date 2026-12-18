/**
 * Synchronous local persistence for ordered priority rules.
 *
 * The store owns the JSON envelope, legacy migration, optimistic revision
 * checks, and recovery policy. Matching and rule-shape validation remain in
 * priority-rule-matcher.js so callers share one rule contract.
 */
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { dirname } from "node:path";

import { config } from "../config.js";
import { createDatabase } from "../db/driver.js";
import { paths } from "../paths.js";
import { replacePath } from "../install/atomic.js";
import { priorityRuleSemanticKey, validatePriorityRules } from "./priority-rule-matcher.js";

const SCHEMA_VERSION = 1;
const INVALID_CODE = "PRIORITY_RULES_INVALID";
const CONFLICT_CODE = "PRIORITY_RULES_CONFLICT";
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

let tempSequence = 0;

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalidError() {
  const error = new TypeError("Priority rules are invalid");
  error.code = INVALID_CODE;
  return error;
}

function invalidRequestError() {
  const error = invalidError();
  error.statusCode = 400;
  return error;
}

function conflictError(currentRevision) {
  const error = new Error("Priority rules revision conflict");
  error.code = CONFLICT_CODE;
  error.currentRevision = currentRevision;
  return error;
}

function isIsoTimestamp(value) {
  return typeof value === "string"
    && ISO_TIMESTAMP.test(value)
    && Number.isFinite(Date.parse(value));
}

function timestampValue(value, clock) {
  const candidate = value === undefined ? clock() : value;
  if (candidate instanceof Date) {
    if (!Number.isFinite(candidate.getTime())) throw invalidError();
    return candidate.toISOString();
  }
  if (isIsoTimestamp(candidate)) return candidate;
  throw invalidError();
}

function assertUniqueSemantics(rules) {
  const seen = new Set();
  for (const rule of rules) {
    const key = priorityRuleSemanticKey(rule);
    if (seen.has(key)) throw invalidError();
    seen.add(key);
  }
  return rules;
}

function isLegacySenderContains(rule) {
  return rule.type === "sender" && rule.match === "contains" && rule.source === "legacy";
}

function assertLegacySenderContainsContinuity(rules, currentRules) {
  const migratedIds = new Set(currentRules.filter(isLegacySenderContains).map((rule) => rule.id));
  for (const rule of rules) {
    if (isLegacySenderContains(rule) && !migratedIds.has(rule.id)) throw invalidRequestError();
  }
}

function normalizeRulesForWrite(rules, idFactory) {
  let normalized;
  try {
    normalized = validatePriorityRules(rules, { idFactory });
  } catch (error) {
    if (error?.code === INVALID_CODE) throw error;
    throw invalidError();
  }
  return assertUniqueSemantics(normalized);
}

function normalizeStoredSnapshot(value) {
  if (!isObject(value)
    || value.schema_version !== SCHEMA_VERSION
    || !Number.isInteger(value.revision)
    || value.revision < 1
    || !isIsoTimestamp(value.updated_at)) {
    throw invalidError();
  }

  let rules;
  try {
    rules = validatePriorityRules(value.rules);
  } catch (error) {
    if (error?.code === INVALID_CODE) throw error;
    throw invalidError();
  }

  assertUniqueSemantics(rules);
  return {
    schema_version: SCHEMA_VERSION,
    revision: value.revision,
    updated_at: value.updated_at,
    rules,
  };
}

function cloneSnapshot(snapshot) {
  return JSON.parse(JSON.stringify(snapshot));
}

function serializeSnapshot(snapshot) {
  return `${JSON.stringify({
    schema_version: snapshot.schema_version,
    revision: snapshot.revision,
    updated_at: snapshot.updated_at,
    rules: snapshot.rules,
  }, null, 2)}\n`;
}

function stableLegacyId(type, pattern) {
  const digest = createHash("sha256")
    .update(priorityRuleSemanticKey({ type, match: "contains", pattern }))
    .digest("hex")
    .slice(0, 24);
  return `legacy-${digest}`;
}

function normalizedLegacyValues(values) {
  if (!Array.isArray(values)) return [];
  return values
    .filter((value) => typeof value === "string")
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
}

function createLegacyRules(configValue) {
  const watched = configValue?.watched || {};
  const rules = [];
  const seen = new Set();

  for (const [type, values] of [
    ["sender", watched.senders],
    ["keyword", watched.keywords],
  ]) {
    for (const pattern of normalizedLegacyValues(values)) {
      const key = priorityRuleSemanticKey({ type, match: "contains", pattern });
      if (seen.has(key)) continue;
      seen.add(key);
      rules.push({
        id: stableLegacyId(type, pattern),
        enabled: true,
        type,
        pattern,
        match: "contains",
        level: "P1",
        mode: "watch",
        source: "legacy",
      });
    }
  }

  return rules;
}

function makeTempPath(target, kind) {
  tempSequence += 1;
  return `${target}.${kind}-${process.pid}-${Date.now()}-${tempSequence}`;
}

export function createPriorityRuleStore({
  pathsValue = paths,
  configValue = config,
  filePath = pathsValue?.priorityRules,
  clock = () => new Date().toISOString(),
  fsOps = fs,
  idFactory = () => `rule-${randomUUID()}`,
} = {}) {
  const primaryPath = filePath || pathsValue?.priorityRules;
  if (typeof primaryPath !== "string" || primaryPath.length === 0) {
    throw new TypeError("priority rule file path is required");
  }

  // Merge injected operations over node:fs so tests can replace only the
  // calls they need while every production operation remains synchronous.
  const io = { ...fs, ...fsOps };
  const backupPath = `${primaryPath}.bak`;
  const lockPath = `${primaryPath}.lock`;
  const platform = fsOps?.platform || process.platform;
  let cachedRecord = null;

  function exists(target) {
    try {
      io.lstatSync(target);
      return true;
    } catch (error) {
      if (error?.code === "ENOENT") return false;
      throw error;
    }
  }

  function removeTemp(target) {
    if (!target) return;
    try {
      if (!exists(target)) return;
    } catch {
      return;
    }
    try {
      io.rmSync(target, { recursive: true, force: true });
    } catch {
      try {
        io.unlinkSync(target);
      } catch {
        // Cleanup is best effort; the publication result remains authoritative.
      }
    }
  }

  function ensureParentDirectory() {
    if (typeof io.mkdirSync === "function") {
      io.mkdirSync(dirname(primaryPath), { recursive: true });
    }
  }

  function withWriteLock(write) {
    ensureParentDirectory();
    // Hold a connection lock on a separate file, as the daily workflow does.
    // Closing the connection or exiting the process releases the writer slot.
    io.closeSync(io.openSync(lockPath, "a", 0o600));
    const lock = createDatabase(lockPath, { timeout: 1000 });
    try {
      try { lock.exec("BEGIN IMMEDIATE"); }
      catch (error) {
        if ([5, 6].includes(error.errcode & 0xff)) throw conflictError();
        throw error;
      }
      return write();
    } finally {
      lock.close();
    }
  }

  function writeTemp(target, content) {
    io.writeFileSync(target, content, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    if (typeof io.chmodSync === "function") io.chmodSync(target, 0o600);
  }

  function inspectFile(target) {
    try {
      if (!exists(target)) return { exists: false, valid: false };
    } catch {
      return { exists: true, valid: false };
    }

    let raw;
    try {
      raw = io.readFileSync(target, "utf8");
      const parsed = JSON.parse(String(raw));
      return {
        exists: true,
        valid: true,
        raw: String(raw),
        snapshot: normalizeStoredSnapshot(parsed),
      };
    } catch {
      return { exists: true, valid: false };
    }
  }

  function missingSnapshot() {
    const rules = normalizeRulesForWrite(createLegacyRules(configValue), idFactory);
    return {
      schema_version: SCHEMA_VERSION,
      revision: 1,
      updated_at: timestampValue(undefined, clock),
      rules,
    };
  }

  function degradedSnapshot() {
    return {
      schema_version: SCHEMA_VERSION,
      revision: 1,
      updated_at: timestampValue(undefined, clock),
      rules: [],
      degraded: true,
    };
  }

  function publish(snapshot, previousRecord) {
    const primaryTemp = makeTempPath(primaryPath, "tmp");
    const backupTemp = previousRecord?.raw === undefined
      ? null
      : makeTempPath(backupPath, "tmp");
    const serialized = serializeSnapshot(snapshot);

    try {
      writeTemp(primaryTemp, serialized);

      if (backupTemp) {
        // Build the durable backup independently. replacePath's Windows
        // backupPath is deliberately another unique sibling, never .bak.
        writeTemp(backupTemp, previousRecord.raw);
        replacePath(backupTemp, backupPath, {
          fsOps: io,
          platform,
          backupPath: makeTempPath(backupPath, "swap"),
        });
      }

      replacePath(primaryTemp, primaryPath, {
        fsOps: io,
        platform,
        backupPath: makeTempPath(primaryPath, "swap"),
      });
    } finally {
      removeTemp(primaryTemp);
      removeTemp(backupTemp);
    }

    return {
      snapshot,
      raw: serialized,
    };
  }

  function loadRecord({ strict = true, fresh = false } = {}) {
    if (fresh) cachedRecord = null;
    if (cachedRecord) return cachedRecord;

    const primary = inspectFile(primaryPath);
    if (primary.valid) {
      cachedRecord = { snapshot: primary.snapshot, raw: primary.raw };
      return cachedRecord;
    }

    // On Windows the old primary is moved aside during replacement. The
    // previous snapshot is already in .bak, so readers can use it in that gap.
    const backup = inspectFile(backupPath);
    if (backup.valid) {
      cachedRecord = {
        snapshot: { ...backup.snapshot, recovered: true },
        raw: backup.raw,
        recovered: true,
      };
      return cachedRecord;
    }

    if (!primary.exists && !backup.exists) return null;
    if (strict) throw invalidError();
    return { snapshot: degradedSnapshot(), raw: undefined, degraded: true };
  }

  function load({ materialize = false, ...options } = {}) {
    const record = loadRecord(options);
    if (record || !materialize) return cloneSnapshot(record?.snapshot ?? missingSnapshot());

    return withWriteLock(() => {
      const current = loadRecord({ ...options, fresh: true });
      if (current) return cloneSnapshot(current.snapshot);
      cachedRecord = publish(missingSnapshot(), null);
      return cloneSnapshot(cachedRecord.snapshot);
    });
  }

  // Hold the publication lock until a synchronous consumer finishes using the snapshot.
  function withCurrentSnapshot(useSnapshot) {
    return withWriteLock(() => useSnapshot(load({ fresh: true })));
  }

  function replaceRules({ revision, rules, now } = {}) {
    return withWriteLock(() => replaceLocked({ revision, rules, now }));
  }

  function replaceLocked({ revision, rules, now }) {
    const current = loadRecord({ fresh: true });
    const snapshot = current?.snapshot ?? missingSnapshot();
    if (!Number.isInteger(revision) || revision !== snapshot.revision) {
      throw conflictError(snapshot.revision);
    }

    const normalizedRules = normalizeRulesForWrite(rules, idFactory);
    const previousById = new Map(snapshot.rules.map((rule) => [rule.id, rule]));
    // Clients predating mode may edit a rule without sending the field back.
    for (const [index, rule] of normalizedRules.entries()) {
      if (rules[index].mode !== undefined || rules[index].id === undefined) continue;
      const previous = previousById.get(rule.id);
      if (previous?.level === rule.level) rule.mode = previous.mode;
    }
    assertLegacySenderContainsContinuity(normalizedRules, snapshot.rules);
    const next = {
      schema_version: SCHEMA_VERSION,
      revision: snapshot.revision + 1,
      updated_at: timestampValue(now, clock),
      rules: normalizedRules,
    };

    publish(next, current);
    cachedRecord = null;
    return cloneSnapshot(next);
  }

  function appendRule(rule, { now, validateRules } = {}) {
    return withWriteLock(() => appendLocked(rule, { now, validateRules }));
  }

  function appendLocked(rule, { now, validateRules }) {
    const current = loadRecord({ fresh: true });
    const snapshot = current?.snapshot ?? missingSnapshot();
    const candidate = isObject(rule)
      ? { ...rule, enabled: rule.enabled ?? true, source: rule.source ?? "user" }
      : rule;
    const normalizedRule = normalizeRulesForWrite([candidate], idFactory)[0];

    const key = priorityRuleSemanticKey(normalizedRule);
    const duplicate = snapshot.rules.some((existing) => priorityRuleSemanticKey(existing) === key);
    const nextRules = duplicate
      ? snapshot.rules
      : normalizeRulesForWrite([...snapshot.rules, normalizedRule], idFactory);
    validateRules?.(cloneSnapshot(nextRules));
    if (duplicate) return cloneSnapshot(snapshot);
    const next = {
      schema_version: SCHEMA_VERSION,
      revision: snapshot.revision + 1,
      updated_at: timestampValue(now, clock),
      rules: nextRules,
    };

    publish(next, current);
    cachedRecord = null;
    return cloneSnapshot(next);
  }

  return Object.freeze({
    load,
    withCurrentSnapshot,
    replace: replaceRules,
    append: appendRule,
  });
}

export const priorityRuleStore = createPriorityRuleStore({
  pathsValue: paths,
  configValue: config,
  filePath: paths.priorityRules,
});

export default priorityRuleStore;
