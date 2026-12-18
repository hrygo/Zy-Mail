/**
 * Runs inside the migration runner's transaction, with foreign_keys ON.
 *
 * The attempts table references approval requests with ON DELETE RESTRICT.
 * Rebuilding just the parent is therefore unsafe even with deferred FKs.
 * Snapshot both tables, remove the child first, restore parent then child,
 * and recreate the original indexes/triggers only after restoring old rows.
 * Consumed approvals must not pass the "new attempt must be approved" trigger
 * again: those attempts are historical records, not new sends.
 */
export function upgradeCliUiApproval(db) {
  const schema = name => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)?.sql;
  const parent = schema("mail_approval_requests");
  const child = schema("mail_delivery_attempts");
  if (!parent || !child) throw new Error("CLI_APPROVAL_SCHEMA_MISSING");
  if (parent.includes("'cli_send'")) return;
  const nextParent = parent.replace(/purpose\s+IN\s*\(\s*'mcp_send'\s*\)/i, "purpose IN ('mcp_send','cli_send')");
  if (nextParent === parent) throw new Error("CLI_APPROVAL_SCHEMA_UNRECOGNIZED");
  const objects = db.prepare(`SELECT sql FROM sqlite_master
    WHERE type IN ('index','trigger')
      AND tbl_name IN ('mail_approval_requests','mail_delivery_attempts')
      AND sql IS NOT NULL ORDER BY type, name`).all();

  // Fail before dropping anything if a later/custom table depends on either
  // table. Do not guess how to migrate a graph this definition does not own.
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
    if (name === "mail_delivery_attempts") continue;
    const escaped = name.replaceAll('"', '""');
    const refs = db.prepare(`PRAGMA foreign_key_list("${escaped}")`).all();
    if (refs.some(ref => ref.table === "mail_approval_requests" || ref.table === "mail_delivery_attempts")) {
      throw new Error("CLI_APPROVAL_UNEXPECTED_DEPENDENT");
    }
  }
  db.exec(`
    CREATE TEMP TABLE cli_approval_rows AS SELECT * FROM mail_approval_requests;
    CREATE TEMP TABLE cli_delivery_rows AS SELECT * FROM mail_delivery_attempts;
    DROP TABLE mail_delivery_attempts;
    DROP TABLE mail_approval_requests;
  `);
  db.exec(nextParent);
  db.exec(child);
  db.exec(`
    INSERT INTO mail_approval_requests SELECT * FROM cli_approval_rows;
    INSERT INTO mail_delivery_attempts SELECT * FROM cli_delivery_rows;
    DROP TABLE cli_delivery_rows;
    DROP TABLE cli_approval_rows;
  `);
  for (const { sql } of objects) db.exec(sql);
  if (db.prepare("PRAGMA foreign_key_check").all().length) throw new Error("CLI_APPROVAL_FOREIGN_KEY_FAILED");
}

export function verifyCliUiApproval(db) {
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'mail_approval_requests'").get()?.sql || "";
  const missing = [];
  if (!sql.includes("'cli_send'")) missing.push("mail_approval_requests.purpose:cli_send");
  for (const name of [
    "idx_mail_approval_requests_draft_status", "idx_mail_approval_requests_expiry",
    "idx_mail_delivery_attempts_draft", "idx_mail_delivery_attempts_recovery",
    "mail_approval_requests_revision_insert", "mail_delivery_attempts_approved_insert",
    "mail_delivery_attempts_stage_forward",
  ]) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(name)) missing.push(name);
  }
  if (db.prepare("PRAGMA foreign_key_check").all().length) missing.push("foreign_key_check");
  return { ok: missing.length === 0, missing };
}
