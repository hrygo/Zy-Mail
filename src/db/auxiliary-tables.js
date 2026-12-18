/**
 * DDL for the runtime auxiliaries the V2 migration carries across.
 *
 * These tables are created by the features that need them rather than by the
 * schema baseline, so their DDL has to live somewhere both the feature and the
 * migration can read. That somewhere is here: the migration has to create the
 * table before it can load the rows it exported, and a second copy of the
 * `CREATE TABLE` in the migration would be a second definition to drift.
 *
 * `scripts/pipeline/sync-contacts.js` is the feature that owns `oab_contacts`;
 * it reads this same DDL, so the cache a migration carries and the cache a
 * later sync writes are the same table.
 */
export const AUXILIARY_TABLE_DDL = Object.freeze({
  oab_contacts: `CREATE TABLE IF NOT EXISTS oab_contacts (
      email TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      mobile TEXT DEFAULT '',
      duty TEXT DEFAULT '',
      dept TEXT DEFAULT '',
      oab_id TEXT DEFAULT '',
      updated_at TEXT DEFAULT (datetime('now'))
    )`,
});

export function auxiliaryTableNames() {
  return Object.keys(AUXILIARY_TABLE_DDL);
}

/**
 * Create the named auxiliaries, or every known one when no list is given.
 *
 * Unknown names throw: asking the migration to create a table this module does
 * not define is the silent-drop shape it exists to prevent.
 */
export function createAuxiliaryTables(db, names = auxiliaryTableNames()) {
  const created = [];
  for (const name of names) {
    const ddl = AUXILIARY_TABLE_DDL[name];
    if (!ddl) {
      throw Object.assign(new Error(`unknown auxiliary table: ${name}`), {
        code: "IMPORT_ROW_INVALID",
        table: name,
      });
    }
    db.exec(ddl);
    created.push(name);
  }
  return created;
}
