import { readFileSync } from "node:fs";
import { hashSourceValue } from "./hash.js";
import { createDatabase } from "../db/driver.js";

const CATALOG_URL = new URL("./source-catalog.json", import.meta.url);
const SHA256 = /^sha256:[a-f0-9]{64}$/;
const REVISION = /^[a-f0-9]{40}$/;
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const OPTIONAL_ROOT = /^(?:emails|knowledge|evidence)_fts$/;
const OPTIONAL_TABLE = /^(?:emails|knowledge|evidence)_fts(?:_(?:config|content|data|docsize|idx))?$/;
const OPTIONAL_TRIGGER = /^(?:emails|attachments|knowledge|evidence)_fts_(?:ai|ad|au|insert|update|delete)$/;
const FTS_ROOT_SQL = /^CREATE\s+VIRTUAL\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:["`\[]?(?:emails|knowledge|evidence)_fts["`\]]?)\s+USING\s+fts[345]\s*\(/i;
const ftsShapes = new Map();

function tableShape(db, name) {
  return db.prepare(`PRAGMA table_info("${name}")`).all()
    .map(({ name, type, notnull, dflt_value, pk }) => ({ name, type, notnull, dflt_value, pk }));
}
function knownFtsObjects(root) {
  if (ftsShapes.has(root.sql)) return ftsShapes.get(root.sql);
  const scratch = createDatabase(":memory:");
  try {
    scratch.exec(root.sql);
    const rows = scratch.prepare(
      "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'",
    ).all();
    const shapes = new Map(rows.map((row) => [`${row.type}:${row.name}`,
      row.type === "table" ? JSON.stringify(tableShape(scratch, row.name)) : row.sql?.trim()]));
    ftsShapes.set(root.sql, shapes);
    return shapes;
  } finally { scratch.close(); }
}

export function upgradeError(code, message, details = {}) {
  return Object.assign(new Error(message), { code, ...details });
}

export { hashSourceValue };

/**
 * Compare structure and ordered migration identity, never mailbox content or
 * migration timestamps. Optional indexes are recorded separately: their
 * presence is not proof of knowledge migration.
 */
export function inspectSourceSchema(db) {
  const objects = db.prepare(
    "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
  ).all();
  const virtuals = new Set(db.prepare("PRAGMA table_list").all()
    .filter((row) => row.type === "virtual").map((row) => row.name));
  const roots = new Map(objects.filter((row) => row.type === "table" && OPTIONAL_ROOT.test(row.name) &&
    virtuals.has(row.name) && FTS_ROOT_SQL.test(row.sql?.trim() ?? "")).map((row) => [row.name, knownFtsObjects(row)]));
  const rootOf = (name) => name.replace(/_(?:config|content|data|docsize|idx)$/, "");
  const legitimateFtsObject = (row) => {
    const shapes = roots.get(rootOf(row.tbl_name));
    const expected = shapes?.get(`${row.type}:${row.name}`);
    if (expected === undefined) return false;
    const actual = row.type === "table" ? JSON.stringify(tableShape(db, row.name)) : row.sql?.trim();
    return actual === expected;
  };
  const optional = objects.filter((row) => row.tbl_name === "oab_contacts" ||
    (OPTIONAL_TABLE.test(row.tbl_name) && legitimateFtsObject(row)) ||
    (row.type === "trigger" && OPTIONAL_TRIGGER.test(row.name) &&
      roots.has(row.name.startsWith("attachments_") ? "emails_fts" : row.name.replace(/_[^_]+$/, ""))));
  const core = objects.filter((row) => !optional.includes(row))
    .map((row) => ({ ...row, sql: row.sql?.trim() ?? null }));
  const tables = core.filter((row) => row.type === "table").map((row) => row.name).sort();
  const migrations = tables.includes("schema_migrations")
    ? db.prepare("SELECT id, checksum, app_version FROM schema_migrations ORDER BY rowid").all()
    : [];
  const userVersion = Number(db.prepare("PRAGMA user_version").get().user_version);
  const epoch = userVersion === 2 ? 2 : userVersion > 2 ? userVersion
    : tables.includes("emails") ? 1 : 0;
  return {
    epoch, user_version: userVersion,
    core_schema_hash: hashSourceValue(core),
    tables,
    migrations,
    optional_tables: optional.filter((row) => row.type === "table").map((row) => row.name).sort(),
  };
}

export function validateSourceCatalog(catalog) {
  if (catalog?.schema_version !== 1 || !Array.isArray(catalog.releases) ||
      !catalog.releases.length || !Array.isArray(catalog.profiles)) {
    throw upgradeError("SOURCE_FIXTURE_MISSING", "Invalid upgrade source catalog");
  }
  const profiles = new Map();
  for (const profile of catalog.profiles) {
    if (!profile?.id || profiles.has(profile.id) || ![1, 2].includes(profile.epoch) ||
        !SHA256.test(profile.core_schema_hash) || !Array.isArray(profile.migrations) ||
        !profile.migrations.length || !Array.isArray(profile.tables) ||
        profile.migrations.some((row) => !row.id || !SHA256.test(row.checksum)) ||
        new Set(profile.migrations.map((row) => row.id)).size !== profile.migrations.length) {
      throw upgradeError("SOURCE_FIXTURE_MISSING", "Invalid source schema profile");
    }
    const aliases = Object.entries(profile.checksum_aliases ?? {});
    if (aliases.some(([id, values]) => !profile.migrations.some((row) => row.id === id) ||
          !Array.isArray(values) || !values.length || values.some((value) => !SHA256.test(value)) ||
          new Set(values).size !== values.length) ||
        (aliases.length && (!Array.isArray(profile.checksum_alias_evidence) ||
          !profile.checksum_alias_evidence.length || profile.checksum_alias_evidence.some((value) =>
            !/^git:[a-f0-9]{40}:src\/db\/migrations\/definitions\.js$/.test(value))))) {
      throw upgradeError("SOURCE_FIXTURE_MISSING", "Historical checksum aliases need fixed source evidence");
    }
    profiles.set(profile.id, profile);
  }
  const versions = new Set();
  for (const release of catalog.releases) {
    if (versions.has(release?.version)) {
      throw upgradeError("UPGRADE_SOURCE_CONFLICT", "Duplicate release in source catalog");
    }
    if (!VERSION.test(release?.version) || !REVISION.test(release?.revision) ||
        !profiles.has(release?.profile_id) || !Array.isArray(release.evidence) ||
        !release.evidence.length || (release.tag !== null && release.tag !== `v${release.version}`)) {
      throw upgradeError("SOURCE_FIXTURE_MISSING", "Incomplete historical source evidence");
    }
    const profile = profiles.get(release.profile_id);
    if ((profile.epoch === 1 && (!REVISION.test(release.migrated_fixture_revision ?? "") ||
          profiles.get(release.migrated_profile_id)?.epoch !== 2)) ||
        (profile.epoch === 2 && (release.migrated_fixture_revision != null || release.migrated_profile_id != null))) {
      throw upgradeError("SOURCE_FIXTURE_MISSING", "Incomplete migrated source evidence");
    }
    versions.add(release.version);
  }
  return catalog;
}

export function loadSourceCatalog(path = CATALOG_URL) {
  try {
    return validateSourceCatalog(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    if (error.code?.startsWith("UPGRADE_") || error.code === "SOURCE_FIXTURE_MISSING") throw error;
    throw upgradeError("SOURCE_FIXTURE_MISSING", "Upgrade source catalog is missing or unreadable");
  }
}
