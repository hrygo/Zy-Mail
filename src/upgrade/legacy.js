import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep, win32 } from "node:path";
import { createDatabase } from "../db/driver.js";
import { migrationDefinitions } from "../db/migrations/definitions.js";
import { runMigrationsUnlocked } from "../db/migrations/runner.js";
import { loadAuditedBaseline, planMigration } from "../migration-v2/plan.js";
import { hashSourceValue, inspectSourceSchema, loadSourceCatalog, upgradeError } from "./catalog.js";

const BASELINE_URL = new URL("./legacy-baseline.json", import.meta.url);
const SHA256 = /^sha256:[a-f0-9]{64}$/;
const digest = (file) => `sha256:${createHash("sha256").update(readFileSync(file)).digest("hex")}`;
function contained(root, file) {
  const path = relative(root, file);
  return Boolean(path) && !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}
function failPath() {
  throw upgradeError("UPGRADE_JOB_CONFLICT", "Legacy normalization requires a separate snapshot inside its managed job");
}

/**
 * The installer makes a mutable copy of its verified backup. This entry point
 * cannot normalize the active database or any alias of it, including hard links.
 * It never runs the runtime's V1 repair path.
 */
export async function normalizeLegacySnapshot({
  snapshotPath, jobRoot, source, activeDatabasePath, catalog = loadSourceCatalog(),
} = {}) {
  let file;
  let root;
  try {
    if (!snapshotPath || !jobRoot || !activeDatabasePath) failPath();
    root = realpathSync(jobRoot);
    file = realpathSync(snapshotPath);
    const active = realpathSync(activeDatabasePath);
    const snapshotStat = statSync(file);
    const activeStat = statSync(active);
    if (!snapshotStat.isFile() || snapshotStat.nlink !== 1 || !contained(root, file) || file === active ||
        (snapshotStat.dev === activeStat.dev && snapshotStat.ino === activeStat.ino)) failPath();
  } catch (error) {
    if (error.code === "UPGRADE_JOB_CONFLICT") throw error;
    failPath();
  }
  const baselineBytes = readFileSync(BASELINE_URL);
  const frozen = JSON.parse(baselineBytes);
  const definitions = migrationDefinitions();
  const identity = definitions.map(({ id, checksum, legacy_checksums = [] }) => ({ id, checksum, legacy_checksums }));
  if (frozen.migration_head !== "031-cli-ui-approval" ||
      JSON.stringify(identity) !== JSON.stringify(frozen.migration_definitions)) {
    throw upgradeError("UPGRADE_SOURCE_CONFLICT", "The legacy normalization chain differs from the frozen audited baseline");
  }
  // Read-only preflight comes before opening any writable connection, so an
  // unknown source cannot create sidecars or repair migration metadata.
  const readonly = createDatabase(file, { readonly: true });
  let actual;
  try { actual = inspectSourceSchema(readonly); } finally { readonly.close(); }
  const profile = catalog.profiles.find((row) => row.id === source?.profile_id);
  if (source?.epoch !== 1 || source?.route !== "legacy-to-v2" || actual.epoch !== 1 ||
      actual.user_version !== 0 || !profile || profile.epoch !== 1 ||
      source.schema_hash !== actual.core_schema_hash || profile.core_schema_hash !== actual.core_schema_hash ||
      profile.migrations.length !== actual.migrations.length ||
      !profile.migrations.every((row, i) => row.id === actual.migrations[i].id &&
        [row.checksum, ...(profile.checksum_aliases?.[row.id] ?? [])].includes(actual.migrations[i].checksum))) {
    throw upgradeError("UPGRADE_SOURCE_CONFLICT", "Snapshot identity does not match its reviewed legacy source");
  }
  const db = createDatabase(file);
  let report;
  try {
    report = runMigrationsUnlocked(db, { definitions, appVersion: "migration", dryRun: false });
  } finally { db.close(); }
  const plan = await planMigration({ source_database: file, data_root: root, work_dir: root,
    baseline: loadAuditedBaseline(BASELINE_URL) });
  if (!plan.ok) {
    throw upgradeError("UPGRADE_SOURCE_CONFLICT", "Normalized snapshot failed the audited migration plan",
      { blocking_errors: plan.blocking_errors });
  }
  return { database_path: file, normalization_report: report,
    baseline_hash: `sha256:${createHash("sha256").update(baselineBytes).digest("hex")}`, plan };
}

function resourceError() {
  return upgradeError("UPGRADE_RESOURCE_UNAVAILABLE", "Resource is absent, outside its verified backup, or has changed");
}
function safeRelative(path) {
  return typeof path === "string" && path.length > 0 && !isAbsolute(path) && !win32.isAbsolute(path) &&
    path.split(/[\\/]/).every((part) => part && part !== "." && part !== "..");
}

/**
 * Maps a historical path to the same manifest-listed backup bytes. Historical
 * paths are string keys only: no fallback ever stats or reads the active home.
 */
export function createBackupResourceResolver({ manifest, backupRoot, jobRoot, sourceRoots } = {}) {
  let root;
  try {
    root = realpathSync(backupRoot);
    if (!contained(realpathSync(jobRoot), root)) throw resourceError();
  } catch { throw resourceError(); }
  const { manifest_hash, ...body } = manifest ?? {};
  if (body.schema_version !== 1 || !SHA256.test(manifest_hash ?? "") || hashSourceValue(body) !== manifest_hash ||
      !Array.isArray(body.files) || !Array.isArray(sourceRoots)) throw resourceError();
  const roots = new Map(sourceRoots.map((row) => [row.kind, row.path]));
  if (roots.size !== sourceRoots.length || sourceRoots.some((row) =>
    typeof row.kind !== "string" || typeof row.path !== "string" || !isAbsolute(row.path))) throw resourceError();
  const records = body.files.map((row) => {
    if (!roots.has(row.kind) || !safeRelative(row.relative_path) || !safeRelative(row.backup_path) ||
        !SHA256.test(row.sha256 ?? "") || !Number.isSafeInteger(row.byte_size) || row.byte_size < 0) {
      throw resourceError();
    }
    return { ...row, original: resolve(roots.get(row.kind), ...row.relative_path.split("/")) };
  });
  const originals = new Set(records.map((row) => row.original));
  if (originals.size !== records.length) throw resourceError();
  return (historicalPath, { kind = null } = {}) => {
    if (typeof historicalPath !== "string") throw resourceError();
    const absolute = isAbsolute(historicalPath);
    if (!absolute && !safeRelative(historicalPath)) throw resourceError();
    const matches = records.filter((row) => (!kind || row.kind === kind) &&
      (absolute ? row.original === historicalPath : row.relative_path === historicalPath));
    if (matches.length !== 1) throw resourceError();
    const row = matches[0];
    let file;
    try {
      file = realpathSync(resolve(root, ...row.backup_path.split("/")));
      const stat = statSync(file);
      if (!contained(root, file) || !stat.isFile() || stat.nlink !== 1 || stat.size !== row.byte_size ||
          digest(file) !== row.sha256) throw resourceError();
    } catch { throw resourceError(); }
    return file;
  };
}
