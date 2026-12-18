export const CLASSIFICATIONS_EFFECTIVE_INDEX_SQL = `
CREATE INDEX IF NOT EXISTS idx_classifications_effective
  ON classifications(email_id, CASE WHEN classified_by = 'user' THEN 0 ELSE 1 END, id DESC);
`;

export const classificationsEffectiveIndexMigration = Object.freeze({
  id: "v2-004-classifications-effective-index",
  checksum: "sha256:9b5f2c4e8a1d7c3f6e0b4a9d2f7c1e8b5a3d6f9c2e4b7a1d8f3c6e9b2a5d4f1c",
  up: (db) => db.exec(CLASSIFICATIONS_EFFECTIVE_INDEX_SQL),
  verify: (db) => {
    const hasIndex = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_classifications_effective'").get(),
    );
    return { ok: hasIndex };
  },
});
