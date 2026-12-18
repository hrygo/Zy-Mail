const SQL = `
ALTER TABLE email_triage ADD COLUMN restored_from_spam INTEGER NOT NULL DEFAULT 0
  CHECK (restored_from_spam IN (0, 1));

CREATE TABLE priority_rule_history_receipts (
  token_hash TEXT PRIMARY KEY,
  revision INTEGER NOT NULL,
  sender TEXT,
  expires_at INTEGER NOT NULL,
  applied INTEGER NOT NULL,
  preserved_manual INTEGER NOT NULL,
  backup_name TEXT UNIQUE
);
`;

export const priorityRuleHistoryStateMigration = Object.freeze({
  id: "v2-005-priority-rule-history",
  checksum: "sha256:3aca0979beb05562cc9e19832460d7d963a5a9ac2c91384ec52ec38675ef0317",
  up: (db) => db.exec(SQL),
  verify: (db) => {
    const rescueMarker = db.prepare("PRAGMA table_info(email_triage)").all().some((column) =>
      column.name === "restored_from_spam" && column.type === "INTEGER"
      && column.notnull === 1 && column.dflt_value === "0");
    const receipt = db.prepare("PRAGMA table_info(priority_rule_history_receipts)").all();
    const hasReceiptFields = receipt.some((column) => column.name === "token_hash" && column.pk === 1)
      && ["revision", "expires_at", "applied", "preserved_manual"].every((name) =>
        receipt.some((column) => column.name === name && column.type === "INTEGER" && column.notnull === 1))
      && ["sender", "backup_name"].every((name) => receipt.some((column) => column.name === name && column.type === "TEXT"));
    return { ok: rescueMarker && hasReceiptFields };
  },
});
