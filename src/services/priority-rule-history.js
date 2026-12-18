import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { classifyEmailDecision } from "../constants.js";
import { bumpWebuiDataVersion, effectiveClassificationsSql, LEVEL_SUBQUERY } from "../db/index.js";
import { backupDatabase, digestBackupFile } from "../db/migrations/backup.js";
import { paths } from "../paths.js";
import { acquireMaintenanceLock, isPersistentDatabase, releaseMaintenanceLock } from "./maintenance-lock.js";
import { PRIORITY_RULE_VERSION } from "./priority-rule-matcher.js";
import { priorityRuleStore } from "./priority-rule-store.js";

const MAX_SAMPLES = 20;
const MAX_PREVIEWS = 64;
const PREVIEW_LIFETIME_MS = 15 * 60 * 1000;
const LOCK_LABEL = "apply priority rules to email history";
const RETAINED_BACKUPS = 3;
const BACKUP_NAME = /^mail\.db\.priority-history-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}\.sqlite$/u;
const BACKUP_DIGEST = /^sha256:[\da-f]{64}$/u;

function stalePreview() {
  return Object.assign(new Error("Priority rule history has changed. Preview it again."), {
    code: "PRIORITY_RULE_HISTORY_STALE",
  });
}

function historyUnavailable() {
  return Object.assign(new Error("Priority rule history cannot be updated during database maintenance."), {
    code: "PRIORITY_RULE_HISTORY_UNAVAILABLE",
  });
}

function loadRules(store) {
  return store.load({ materialize: false, strict: true, fresh: true });
}

function checkedRules(snapshot, revision) {
  if (snapshot.revision !== revision) throw stalePreview();
  const digest = createHash("sha256").update(JSON.stringify(snapshot.rules)).digest("hex");
  return { rules: snapshot.rules, digest };
}

function hasSameRuleDecision(rule, decision, evidence) {
  if (rule?.rule_version !== PRIORITY_RULE_VERSION || rule.level !== decision.level
    || rule.reason_code !== decision.reason_code || rule.reasoning !== decision.reasoning) return false;
  try {
    const stored = JSON.parse(rule.evidence_json);
    return stored?.rule_id === evidence.rule_id && stored?.system_level === evidence.system_level;
  } catch {
    return false;
  }
}

function classifyHistoryEmail(email, rules) {
  const markedSpam = email.triage_state === null ? email.current_intent === "spam" : email.triage_state === "spam";
  if (markedSpam) {
    const reasoning = email.triage_state === "spam" ? "已标为垃圾邮件，保留 P2。" : "检测到垃圾邮件，系统自动归为 P2。";
    return { level: "P2", reason_code: "spam", reasoning, system_level: "P2" };
  }
  // Older rows can prove a rescue through their original spam intent.
  const knownHam = email.restored_from_spam === 1 || (email.triage_state !== null && email.current_intent === "spam");
  return classifyEmailDecision(email, { priorityRules: rules, knownHam });
}

function pruneHistoryBackups(db) {
  // Only a committed transaction can enroll its snapshot in rotation. Keep
  // orphaned files and uncertain pairs available for independent recovery.
  const receipts = db.prepare(`
    SELECT backup_name FROM priority_rule_history_receipts WHERE backup_name IS NOT NULL ORDER BY rowid DESC
  `).all();
  const shouldRotate = receipts.length > RETAINED_BACKUPS;
  const forgetBackup = db.prepare("UPDATE priority_rule_history_receipts SET backup_name = NULL WHERE backup_name = ?");
  const sourceName = basename(db.path);
  let retained = 0;
  for (const { backup_name: name } of receipts) {
    if (!BACKUP_NAME.test(name)) continue;
    const dbFile = join(paths.migrationBackups, name);
    const manifestFile = `${dbFile}.manifest.json`;
    try {
      const stat = lstatSync(dbFile, { throwIfNoEntry: false });
      const manifestStat = lstatSync(manifestFile, { throwIfNoEntry: false });
      if (!stat && !manifestStat) {
        forgetBackup.run(name);
        continue;
      }
      if (!shouldRotate || !stat?.isFile() || !manifestStat?.isFile()) continue;
      const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
      if (manifest.schema_version !== 1 || manifest.wal_safe !== true
        || manifest.method !== "vacuum_into" || manifest.source_basename !== sourceName
        || manifest.database_basename !== name || !Number.isFinite(Date.parse(manifest.created_at))
        || manifest.bytes !== stat.size || stat.size === 0 || !BACKUP_DIGEST.test(manifest.sha256)
        || manifest.database_sha256 !== manifest.sha256 || digestBackupFile(dbFile) !== manifest.sha256) continue;
      if (++retained <= RETAINED_BACKUPS) continue;
      rmSync(dbFile, { force: true });
      rmSync(manifestFile, { force: true });
      forgetBackup.run(name);
    } catch { /* Leave unverified or partially removed pairs for recovery. */ }
  }
  // An expired entry still records the provenance of any retained snapshot.
  db.prepare("DELETE FROM priority_rule_history_receipts WHERE expires_at <= ? AND backup_name IS NULL").run(Date.now());
}

function hashPreviewToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

function readReceipt(db, tokenHash, { revision, sender }, now) {
  return db.prepare(`
    SELECT revision, applied, preserved_manual FROM priority_rule_history_receipts
    WHERE token_hash = ? AND revision = ? AND sender IS ? AND expires_at > ?
  `).get(tokenHash, revision, sender ?? null, now);
}

function historyRows(db, sender) {
  const scoped = sender !== undefined;
  const addressBindings = [];
  if (scoped) {
    // SQLite's lower() and NOCASE only fold ASCII. Read distinct raw senders
    // from the covering index and bind the matching original values.
    const matches = [];
    for (const row of db.prepare("SELECT DISTINCT from_addr FROM emails WHERE from_addr IS NOT NULL").iterate()) {
      if (typeof row.from_addr === "string" && row.from_addr.trim().toLowerCase() === sender) matches.push(row.from_addr);
    }
    if (matches.length === 0) return [];
    addressBindings.push(JSON.stringify(matches));
  }

  const scopeDefinition = scoped ? `WITH scoped_emails AS MATERIALIZED (
    SELECT id FROM emails INDEXED BY idx_emails_from
    WHERE from_addr IN (SELECT value FROM json_each(?)) AND direction = 'inbound'
  )` : "";
  const emailSource = scoped ? "scoped_emails scope CROSS JOIN emails e ON e.id = scope.id" : "emails e";
  const effective = scoped ? effectiveClassificationsSql("SELECT id FROM scoped_emails") : LEVEL_SUBQUERY;
  // The outer SELECT keeps the driver's read-only path for a WITH query.
  return db.prepare(`SELECT * FROM (
    ${scopeDefinition}
    SELECT e.id, e.message_id, e.from_addr, e.from_name, e.subject, e.to_addr, e.to_list,
           e.cc_addr, e.cc_list, e.text_body, e.html_body, current.level,
           current.intent AS current_intent, current.confidence AS current_confidence,
           et.state AS triage_state, et.version AS triage_version, et.restored_from_spam,
           (SELECT MAX(f.id) FROM classification_feedback f WHERE f.email_id = e.id) AS feedback_id,
           (SELECT json_group_array(json_object(
             'id', c.id, 'level', c.level, 'intent', c.intent, 'confidence', c.confidence,
             'reasoning', c.reasoning, 'classified_by', c.classified_by, 'created_at', c.created_at,
             'rule_version', c.rule_version, 'reason_code', c.reason_code, 'evidence_json', c.evidence_json
           ) ORDER BY c.id) FROM classifications c WHERE c.email_id = e.id) AS classification_state
    FROM ${emailSource}
    LEFT JOIN ${effective} current ON current.email_id = e.id
    LEFT JOIN email_triage et ON et.email_id = e.id
    ${scoped ? "" : "WHERE e.direction = 'inbound'"}
  ) ORDER BY id
  `).iterate(...addressBindings);
}

function collectPlan(db, { sender, rules, collectChanges }) {
  const rows = historyRows(db, sender);
  const hash = createHash("sha256");
  const counts = { scanned: 0, changed: 0, reason_only: 0, preserved_manual: 0, unchanged: 0, samples: [] };
  const changes = [];
  const senderCounts = new Map();
  const changedSenders = new Set();

  for (const email of rows) {
    counts.scanned += 1;
    const classifications = JSON.parse(email.classification_state);
    const manual = classifications.some((entry) => entry.classified_by === "user");
    const rule = classifications.find((entry) => entry.classified_by === "rule");
    const decision = manual ? null : classifyHistoryEmail(email, rules);
    const evidence = decision && { system_level: decision.system_level, rule_id: decision.rule_id };
    const explicit = rule?.rule_version === PRIORITY_RULE_VERSION || rule?.reason_code === "priority_fixed"
      || decision?.reason_code === "priority_fixed" || decision?.reason_code === "priority_watch";
    // Keep explicit decisions and their explanations current even when the
    // resolved level stays the same. Untouched older rows need no metadata refresh.
    const changed = decision && (
      email.level !== decision.level
      || (explicit && !hasSameRuleDecision(rule, decision, evidence))
    );
    hash.update(JSON.stringify([
      email.id, email.message_id, email.from_addr, email.level, email.triage_state, email.triage_version,
      email.restored_from_spam, email.feedback_id, email.classification_state, decision,
    ])).update("\n");

    if (manual) counts.preserved_manual += 1;
    else if (changed) {
      counts.changed += 1;
      if (email.level === decision.level) counts.reason_only += 1;
      if (counts.samples.length < MAX_SAMPLES) {
        counts.samples.push({ email_id: email.id, from_level: email.level, to_level: decision.level });
      }
      if (collectChanges) {
        changes.push({ emailId: email.id, decision, evidence, intent: email.current_intent, confidence: email.current_confidence });
        if (email.from_addr) changedSenders.add(email.from_addr);
      }
    } else counts.unchanged += 1;

    const effectiveLevel = changed ? decision.level : email.level;
    if (collectChanges && email.from_addr && effectiveLevel) {
      if (!senderCounts.has(email.from_addr)) senderCounts.set(email.from_addr, { P0: 0, P1: 0, P2: 0 });
      senderCounts.get(email.from_addr)[effectiveLevel] += 1;
    }
  }

  return { counts, digest: hash.digest("hex"), changes, senderCounts, changedSenders };
}

function writePlan(db, { changes, senderCounts, changedSenders }) {
  if (changes.length === 0) return;
  const writeClassification = db.prepare(`
    INSERT INTO classifications (email_id, level, classified_by, intent, confidence, reasoning,
                                 rule_version, reason_code, evidence_json, created_at)
    VALUES (?, ?, 'rule', ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(email_id, classified_by) DO UPDATE SET
      level = excluded.level, reasoning = excluded.reasoning, rule_version = excluded.rule_version,
      reason_code = excluded.reason_code, evidence_json = excluded.evidence_json,
      created_at = excluded.created_at
  `);
  // Keep intent and confidence from the saved classification. New priority
  // decisions must not create a new spam marker or clear existing facts.
  for (const { emailId, decision, evidence, intent, confidence } of changes) {
    writeClassification.run(emailId, decision.level, intent, confidence,
      decision.reasoning, PRIORITY_RULE_VERSION, decision.reason_code, JSON.stringify(evidence));
  }
  const writeSenderCounts = db.prepare("UPDATE senders SET p0_count = ?, p1_count = ?, p2_count = ? WHERE email_addr = ?");
  for (const address of changedSenders) {
    const { P0, P1, P2 } = senderCounts.get(address);
    writeSenderCounts.run(P0, P1, P2, address);
  }
  bumpWebuiDataVersion(db);
}

export function createPriorityRuleHistoryService(database, { store = priorityRuleStore } = {}) {
  const getDatabase = typeof database === "function" ? database : () => database;
  // Outstanding plans live only in memory. Persistent writes also record their
  // receipt inside the database transaction so another process can replay it.
  const previews = new Map();

  function preview({ revision, sender }) {
    if (previews.size >= MAX_PREVIEWS) {
      const now = Date.now();
      for (const [token, record] of previews) {
        if (record.expiresAt <= now) previews.delete(token);
      }
      if (previews.size >= MAX_PREVIEWS) throw historyUnavailable();
    }
    const db = getDatabase();
    const { rules, digest: rulesDigest } = checkedRules(loadRules(store), revision);
    const { counts, digest } = db.transaction(() => collectPlan(db, { sender, rules, collectChanges: false }))();
    const token = randomUUID();
    previews.set(token, { revision, sender, rulesDigest, digest, expiresAt: Date.now() + PREVIEW_LIFETIME_MS });
    return { revision, preview_token: token, ...counts };
  }

  function apply({ revision, sender, previewToken }) {
    const now = Date.now();
    const record = previews.get(previewToken);
    if (typeof previewToken !== "string" || (record
      && (record.revision !== revision || record.sender !== sender || record.expiresAt <= now))) {
      throw stalePreview();
    }
    if (record?.result) return record.result;
    const db = getDatabase();
    const locked = isPersistentDatabase(db);
    const tokenHash = locked ? hashPreviewToken(previewToken) : null;
    if (locked) {
      const receipt = readReceipt(db, tokenHash, { revision, sender }, now);
      if (receipt) return { ...receipt };
    }
    if (!record) throw stalePreview();
    if (db.writesBlockedBy) throw historyUnavailable();

    if (locked) {
      try { acquireMaintenanceLock({ label: LOCK_LABEL }); }
      catch { throw historyUnavailable(); }
    }
    try {
      // Reserve the SQLite writer slot before rereading even when a concurrent
      // writer uses the database directly and does not hold the file lock.
      db.exec("BEGIN IMMEDIATE");
      let backupPath;
      try {
        const { rules, digest: rulesDigest } = checkedRules(loadRules(store), revision);
        if (rulesDigest !== record.rulesDigest) throw stalePreview();
        const plan = collectPlan(db, { sender, rules, collectChanges: true });
        if (plan.digest !== record.digest) throw stalePreview();
        const result = { revision, applied: plan.counts.changed, preserved_manual: plan.counts.preserved_manual };
        if (locked && plan.changes.length > 0) {
          const targetPath = join(paths.migrationBackups, `mail.db.priority-history-${randomUUID()}.sqlite`);
          backupPath = backupDatabase({ dbPath: db.path, backupRoot: paths.migrationBackups, targetPath }).path;
        }
        writePlan(db, plan);
        if (backupPath) {
          db.prepare(`
            INSERT INTO priority_rule_history_receipts
              (token_hash, revision, sender, expires_at, applied, preserved_manual, backup_name)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `).run(tokenHash, revision, sender ?? null, record.expiresAt, result.applied, result.preserved_manual, basename(backupPath));
        }
        const commit = (snapshot) => {
          if (checkedRules(snapshot, revision).digest !== rulesDigest) throw stalePreview();
          if (db.writesBlockedBy) throw historyUnavailable();
          db.exec("COMMIT");
          record.result = result;
        };
        if (typeof store.withCurrentSnapshot === "function") store.withCurrentSnapshot(commit);
        else commit(loadRules(store));
      } catch (error) {
        // Keep the receipt if releasing the publication lock failed after commit.
        if (!record.result) {
          try {
            db.exec("ROLLBACK");
            if (backupPath) {
              rmSync(backupPath, { force: true });
              rmSync(`${backupPath}.manifest.json`, { force: true });
            }
          } catch { /* Keep the original failure and retain the backup if rollback fails. */ }
          throw error;
        }
      }
      if (backupPath) {
        try { pruneHistoryBackups(db); }
        catch { /* Retention must not invalidate a committed result. */ }
      }
      return record.result;
    } catch (error) {
      if (db.writesBlockedBy || error.code === "SQLITE_BUSY" || [5, 6].includes(error.errcode & 0xff)
        || (error.code === "PRIORITY_RULES_CONFLICT" && error.currentRevision === undefined)) {
        throw historyUnavailable();
      }
      throw error;
    } finally {
      if (locked) {
        try { releaseMaintenanceLock(); }
        catch { /* Keep the database outcome even when lock cleanup fails. */ }
      }
    }
  }

  return { preview, apply };
}
