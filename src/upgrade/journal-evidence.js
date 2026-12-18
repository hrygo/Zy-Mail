import { basename } from "node:path";
import { hashSourceValue } from "./hash.js";

export const UPGRADE_PHASES = Object.freeze([
  "inspected", "quiesced", "backed_up", "prepared", "verified",
  "db_switched", "runtime_switched", "accepted", "write_intent", "completed",
]);
const FIELDS = ["schema_version", "job_id", "job_root", "input", "input_hash", "phase",
  "sequence", "intent", "write_intent", "history", "checksum"];
const EVIDENCE_FIELDS = new Set([
  "asset_hash", "report_hash", "report_path", "acceptance_hash", "snapshot_hash",
  "prepared_hash", "candidate_sha256", "backup_database", "backup_sha256",
  "activated_sha256", "database_identity", "runtime_identity", "skill_backups",
  "current", "previous", "original_marker", "completion_hash",
]);
export const sameJournalValue = (left, right) => left !== undefined && right !== undefined &&
  hashSourceValue(left) === hashSourceValue(right);
const exactFields = (value, fields) => value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).sort().join(",") === [...fields].sort().join(",");
export const sealJournal = body => ({ ...body, checksum: hashSourceValue(body) });

export function validJournalEvidence(value) {
  return value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).every(key => EVIDENCE_FIELDS.has(key)) &&
    Buffer.byteLength(JSON.stringify(value)) <= 65536;
}

export function validJournal(value) {
  try {
    if (!exactFields(value, FIELDS)) return false;
    const { checksum, ...body } = value;
    if (checksum !== hashSourceValue(body) || value.schema_version !== 1 ||
        value.job_id !== basename(value.job_root) || value.input?.job_root !== value.job_root ||
        typeof value.input?.paths?.home !== "string" || !value.input.to ||
        value.input_hash !== hashSourceValue(value.input) ||
        !Number.isSafeInteger(value.sequence) || value.sequence < 0 ||
        !Array.isArray(value.history) || value.history.length !== value.sequence ||
        value.sequence > 2 * (UPGRADE_PHASES.length - 1)) return false;
    // Replaying the short monotonic event history detects a malformed but
    // self-consistently re-hashed phase/intent or a cleared irreversible flag.
    let phase = "inspected";
    let intent = null;
    let writeIntent = false;
    for (const [index, event] of value.history.entries()) {
      if (!exactFields(event, ["sequence", "kind", "phase", "evidence"]) ||
          event.sequence !== index + 1 || !validJournalEvidence(event.evidence)) return false;
      if (event.kind === "begin") {
        if (intent || UPGRADE_PHASES[UPGRADE_PHASES.indexOf(phase) + 1] !== event.phase) return false;
        intent = { phase: event.phase, evidence: event.evidence };
        if (event.phase === "write_intent") writeIntent = true;
      } else if (event.kind === "complete") {
        if (intent?.phase !== event.phase) return false;
        phase = event.phase;
        intent = null;
      } else return false;
    }
    return value.phase === phase && sameJournalValue(value.intent, intent) && value.write_intent === writeIntent;
  } catch { return false; }
}

export function writeIntentBody(journal) {
  return { schema_version: 1, job_id: journal.job_id, job_root: journal.job_root,
    input_hash: journal.input_hash, to: journal.input.to };
}

export function inspectJournalEvidence({ raw, intent, present, home, jobRoot }) {
  const journal = validJournal(raw) && raw.input.paths.home === home && raw.job_root === jobRoot ? raw : null;
  const valid = Boolean(journal && intent && sameJournalValue(intent, sealJournal(writeIntentBody(journal))));
  return { journal, writeIntent: { present, valid },
    code: journal && (!present || valid) ? "OK" : "UPGRADE_RECOVERY_REQUIRED" };
}
