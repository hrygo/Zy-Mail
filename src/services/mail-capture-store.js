import { classifyEmailDecision, syntheticId } from "../constants.js";
import { buildEmailRecord, bumpWebuiDataVersion, prepareIncrementSenderPriority, prepareUpsertEmail, prepareUpsertSender } from "../db/index.js";
import { upsertAttachmentMetadataInTransaction } from "./attachment-store.js";
import { acquireMaintenanceLock, isPersistentDatabase, releaseMaintenanceLock } from "./maintenance-lock.js";
import { PRIORITY_RULE_VERSION } from "./priority-rule-matcher.js";
import { priorityRuleStore } from "./priority-rule-store.js";
import { reconcileLocalThreads } from "./thread-resolver.js";

export function persistSenderForNewEmail(db, { existing, emailAddress, name = "", date, level }) {
  if (existing || !emailAddress) return false;
  prepareUpsertSender(db).run(emailAddress, name, date || new Date().toISOString());
  prepareIncrementSenderPriority(db).run(
    level === "P0" ? 1 : 0,
    level === "P1" ? 1 : 0,
    level === "P2" ? 1 : 0,
    emailAddress,
  );
  return true;
}

export function persistEmailAndSenderExactlyOnce(db, {
  record,
  messageId,
  direction,
  attachments = [],
  classification = {},
  level = classification.level,
}) {
  const upsertEmail = prepareUpsertEmail(db, direction === "outbound" ? { forceDirection: "outbound" } : {});
  const insertClassification = direction === "inbound" ? db.prepare(`
    INSERT INTO classifications
      (email_id, level, intent, confidence, reasoning, reason_code, evidence_json, rule_version, classified_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'rule')
  `) : null;
  const findExisting = db.prepare("SELECT id, text_body, html_body, to_list, cc_list FROM emails WHERE message_id = ? LIMIT 1");
  const findEmail = db.prepare("SELECT id FROM emails WHERE message_id = ? LIMIT 1");
  const locked = isPersistentDatabase(db);
  if (locked) acquireMaintenanceLock({ label: "mail capture" });
  try {
    return db.transaction(() => {
      const existing = findExisting.get(messageId);
      upsertEmail(record);
      const row = findEmail.get(messageId);
      if (!row) throw new Error(`email upsert returned no row for ${messageId}`);
      // Rule changes apply to newly inserted mail only.  Existing captures may
      // be revisited to fill missing facts, but must not be reclassified.
      // Recompute the affected graph after every capture.  This is deliberately
      // inside the same transaction as the upsert: a child captured before its
      // parent is provisional, and a later parent capture must converge all
      // existing rows atomically.
      const threadReconciliation = reconcileLocalThreads(db);
      if (insertClassification) {
        if (!existing) {
          const { intent, confidence, reasoning, reason_code, system_level, rule_id } = classification;
          insertClassification.run(
            row.id, level, intent ?? null, confidence ?? 1.0, reasoning ?? null, reason_code ?? null,
            system_level ? JSON.stringify({ system_level, rule_id }) : null,
            reason_code ? PRIORITY_RULE_VERSION : null,
          );
        }
        persistSenderForNewEmail(db, {
          existing,
          emailAddress: record.from_addr,
          name: record.from_name || "",
          date: record.date,
          level,
        });
      }
      upsertAttachmentMetadataInTransaction(db, row.id, attachments);
      return {
        inserted: !existing,
        enriched: Boolean(existing && ((!existing.text_body && record.text_body) || (!existing.html_body && record.html_body) || (!existing.to_list && record.to_list !== "[]") || (!existing.cc_list && record.cc_list !== "[]"))),
        emailId: row.id,
        threadUpdates: threadReconciliation.updated,
      };
    })();
  } finally {
    if (locked) releaseMaintenanceLock();
  }
}

export function persistCapturedMessages(db, messages, {
  source = "webui",
  direction = "inbound",
  batchId = `webui-${Date.now()}`,
  priorityRules,
} = {}) {
  let inserted = 0, enriched = 0;
  const messageIds = [], emailIds = [];
  const batchPriorityRules = direction === "inbound"
    ? (priorityRules === undefined
      ? priorityRuleStore.load({ materialize: false, strict: false, fresh: true }).rules
      : priorityRules)
    : undefined;
  for (const message of messages) {
    const messageId = message.messageId || syntheticId(message.subject, message.from, message.date);
    const classification = direction === "inbound"
      ? classifyEmailDecision(message, { priorityRules: batchPriorityRules })
      : undefined;
    const record = buildEmailRecord(message, { message_id: messageId, source, direction, batchId });
    const result = persistEmailAndSenderExactlyOnce(db, { record, messageId, direction, classification, attachments: message.attachments || [] });
    if (result.inserted) inserted++;
    else if (result.enriched) enriched++;
    messageIds.push(messageId);
    emailIds.push(result.emailId);
  }
  if (inserted || enriched) bumpWebuiDataVersion(db);
  return { inserted, enriched, processed: messages.length, messageIds, emailIds };
}
