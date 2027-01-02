/**
 * Shared helper for recording agent-produced artifacts (`draft`, `todo`, etc.)
 * into `agent_run_artifacts` when a CLI command executes under an active
 * Agent Handoff run (`ZYMAIL_AGENT_RUN_ID`).
 */

export const AGENT_RUN_ID_PATTERN = /^ar_[A-Za-z0-9_-]+$/;

export function isIgnorableArtifactRecordError(error) {
  const code = String(error?.code || "");
  const errcode = Number(error?.errcode);
  const message = String(error?.message || "");
  if (code.includes("READONLY") || /readonly/i.test(message)) return false;
  if (code === "SQLITE_CONSTRAINT_FOREIGNKEY" || errcode === 787) return true;
  if (/FOREIGN KEY constraint failed/i.test(message)) return true;
  if (/no such table:\s*agent_run_artifacts/i.test(message)) return true;
  return false;
}

/**
 * Persist one or more artifact IDs associated with the current agent run.
 * Silently no-ops when `ZYMAIL_AGENT_RUN_ID` is absent/invalid, when `ids`
 * is empty, or when the `agent_run_artifacts` table / parent run does not
 * exist in lightweight fixtures. Never swallows readonly or real DB errors.
 */
export function recordAgentRunArtifact(writableDb, { kind, ids } = {}, { env = process.env } = {}) {
  const runId = env?.ZYMAIL_AGENT_RUN_ID;
  if (!runId || !AGENT_RUN_ID_PATTERN.test(runId) || !writableDb || typeof writableDb.prepare !== "function") {
    return 0;
  }
  const normalizedKind = typeof kind === "string" ? kind.trim() : "";
  if (!normalizedKind) return 0;

  const rawList = Array.isArray(ids) ? ids : (ids === null || ids === undefined ? [] : [ids]);
  const normalizedIds = [];
  for (const rawId of rawList) {
    if (rawId === null || rawId === undefined) continue;
    if (normalizedKind === "todo") {
      const numericId = Number(rawId);
      if (!Number.isSafeInteger(numericId) || numericId < 1) continue;
      normalizedIds.push(String(numericId));
    } else {
      const text = String(rawId).trim();
      if (!text) continue;
      normalizedIds.push(text);
    }
  }
  if (normalizedIds.length === 0) return 0;

  const now = new Date().toISOString();
  try {
    const stmt = writableDb.prepare(
      "INSERT OR IGNORE INTO agent_run_artifacts (run_id, artifact_kind, artifact_id, created_at) VALUES (?, ?, ?, ?)",
    );
    let recorded = 0;
    for (const artifactId of normalizedIds) {
      recorded += Number(stmt.run(runId, normalizedKind, artifactId, now)?.changes || 0);
    }
    return recorded;
  } catch (error) {
    if (!isIgnorableArtifactRecordError(error)) throw error;
    return 0;
  }
}
