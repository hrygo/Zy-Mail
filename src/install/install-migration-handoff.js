/**
 * Read a caller-bound installed migration handoff without starting the migration.
 *
 * Extracted from the retired standalone-service upgrade coordinator: marketplace
 * offline delivery only needs to read and validate the durable handoff record.
 */
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { MIGRATION_GUIDE_FILE, MIGRATION_HANDOFF_FILE, migrationHandoffRoot, readMigrationHandoff } from "../migration-v2/handoff.js";
import { hashSourceValue, upgradeError } from "../upgrade/catalog.js";
import { assertManagedPath, runtimePointers } from "../upgrade/input.js";
import { readUpgradeJournal } from "../upgrade/journal.js";

const same = (a, b) => a !== undefined && b !== undefined && hashSourceValue(a) === hashSourceValue(b);
const fail = (code = "UPGRADE_RECOVERY_REQUIRED") =>
  upgradeError(code, "Installation upgrade could not verify its managed assets or service state");

function readRecord(home, path) {
  assertManagedPath(home, path, { regularFile: true });
  let value;
  try { value = JSON.parse(readFileSync(path, "utf8")); } catch { throw fail(); }
  const { record_hash: hash, ...body } = value ?? {};
  if (hash !== hashSourceValue(body)) throw fail();
  return value;
}

function assertRuntime(paths, versionDir, build) {
  assertManagedPath(paths.appRoot, versionDir, { directory: true });
  assertManagedPath(paths.appRoot, join(versionDir, ".runtime-identity.json"), { regularFile: true });
  let identity;
  try { identity = JSON.parse(readFileSync(join(versionDir, ".runtime-identity.json"), "utf8")); }
  catch { throw fail("UPGRADE_BUILD_CONFLICT"); }
  const expected = { version: build.target_version, build_id: build.build_id,
    package_sha256: build.package_sha256, source_revision: build.source_revision,
    policy_hash: build.policy_hash, migration_bundle_hash: build.migration_bundle_hash };
  if (versionDir !== join(paths.versionsDir, build.target_version) ||
      Object.entries(expected).some(([key, value]) => identity[key] !== value)) throw fail("UPGRADE_BUILD_CONFLICT");
  return identity;
}

function readCompletedMigrationHandoff({ paths, jobRoot, build, loaded }) {
  if (!loaded.journal || loaded.journal.phase !== "backed_up" || loaded.journal.intent !== null ||
      loaded.writeIntent.present || !same(loaded.journal.input.to, build)) throw fail();
  const input = loaded.journal.input;
  const record = readRecord(paths.zymailHome, join(jobRoot, "handoff-record.json"));
  if (record.job_id !== basename(jobRoot) || typeof record.handoff_path !== "string") throw fail();
  const handoffDir = dirname(record.handoff_path);
  const handoffId = basename(handoffDir);
  if (!/^mh_[0-9TZ-]+_[a-f0-9]{8}_[a-f0-9]{8}$/u.test(handoffId) ||
      record.handoff_path !== join(migrationHandoffRoot(paths), handoffId, MIGRATION_HANDOFF_FILE)) throw fail();
  const guidePath = join(handoffDir, MIGRATION_GUIDE_FILE);
  assertManagedPath(paths.zymailHome, record.handoff_path, { regularFile: true });
  assertManagedPath(paths.zymailHome, guidePath, { regularFile: true });
  if (lstatSync(record.handoff_path).size > 128 * 1024) throw fail();
  const { handoff_id, handoff_path, guide_path } = JSON.parse(readFileSync(record.handoff_path, "utf8"));
  if (handoff_id !== handoffId || handoff_path !== record.handoff_path || guide_path !== guidePath) throw fail();
  const handoff = readMigrationHandoff(record.handoff_path);
  if (record.handoff_hash !== handoff.handoff_hash ||
      handoff.source_version !== input.from.version ||
      handoff.target_version !== build.target_version) throw fail();
  const target = join(paths.versionsDir, build.target_version);
  assertRuntime(paths, target, build);
  const pointers = runtimePointers(paths.appRoot);
  const source = join(paths.versionsDir, input.from.version);
  if (handoff.target_version_dir !== target || handoff.target_runtime !== join(target, "node_modules", "zymail") ||
      handoff.target_cli !== join(handoff.target_runtime, "bin", "zy-mail.js") ||
      !pointers.current.exists || realpathSync(paths.versionsDir) !== realpathSync(dirname(source)) ||
      realpathSync(pointers.current.target) !== realpathSync(source) ||
      realpathSync(handoff.source_runtime) !== realpathSync(source) ||
      existsSync(input.paths.maintenance_marker)) throw fail();
  return { job_id: basename(jobRoot), job_root: jobRoot, handoff };
}

/** Read a caller-bound installed handoff without starting the migration. */
export function readBoundInstallMigration({ paths, jobId, sourceVersion, targetVersion, buildId, packageSha256 }) {
  if (typeof jobId !== "string" || !/^up_[a-f0-9-]{1,64}$/u.test(jobId)) throw fail();
  const jobRoot = join(paths.zymailHome, "data", "upgrade", "jobs", jobId);
  assertManagedPath(paths.zymailHome, jobRoot, { directory: true });
  const loaded = readUpgradeJournal({ home: paths.zymailHome, jobRoot });
  const input = loaded.journal?.input;
  const build = input?.to;
  if (loaded.code !== "OK" || input.from.version !== sourceVersion || build.target_version !== targetVersion ||
      build.build_id !== buildId || build.package_sha256 !== packageSha256) throw fail();
  const { handoff } = readCompletedMigrationHandoff({ paths, jobRoot, build, loaded });
  if (handoff.status !== "pending") throw fail();
  assertManagedPath(paths.appRoot, handoff.target_runtime, { directory: true });
  assertManagedPath(paths.appRoot, handoff.target_cli, { regularFile: true });
  assertManagedPath(paths.zymailHome, handoff.backup_path, { regularFile: true });
  assertManagedPath(paths.zymailHome, handoff.backup_manifest_path, { regularFile: true });
  if (lstatSync(handoff.backup_path).size !== handoff.backup_database_bytes ||
      !lstatSync(handoff.backup_manifest_path).isFile()) throw fail();
  return handoff;
}
