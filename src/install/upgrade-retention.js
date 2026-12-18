import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { rm, rmdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { BACKUP_DATABASE_FILE, MANIFEST_FILE, hashFile } from "../migration-v2/backup.js";
import { hashSourceValue } from "../upgrade/hash.js";
import { assertManagedPath, containsPath, loadBoundSnapshot } from "../upgrade/input.js";
import { readUpgradeJournal } from "../upgrade/journal.js";
import { ARCHIVE_INSTALL_ROUTE } from "../upgrade/policy.js";

const BACKUPS_TO_KEEP = 3;
const COMPLETABLE_ROUTES = ["fresh", "v2-forward", "reinstall", "legacy-to-v2", ARCHIVE_INSTALL_ROUTE];
const readJson = path => JSON.parse(readFileSync(path, "utf8"));

function readCompletedJob(home, jobRoot) {
  try {
    const { journal, writeIntent, code } = readUpgradeJournal({ home, jobRoot });
    if (code !== "OK" || journal?.phase !== "completed" || !writeIntent.valid) return null;
    const route = journal.input.from?.route;
    if (!COMPLETABLE_ROUTES.includes(route) || journal.input.paths.db !== join(home, "data", "mail.db")) return null;
    const file = join(jobRoot, "completion.json");
    assertManagedPath(home, file, { regularFile: true });
    const { record_hash: hash, ...receipt } = readJson(file);
    if (receipt.schema_version !== 1 || receipt.job_id !== journal.job_id ||
        hashSourceValue(receipt.to) !== hashSourceValue(journal.input.to) ||
        hashSourceValue(receipt) !== hash || journal.history.at(-1).evidence.completion_hash !== hash) return null;
    const completedAt = Date.parse(receipt.completed_at);
    return { jobRoot, journal, route, completedAt: Number.isFinite(completedAt) ? completedAt : lstatSync(file).mtimeMs };
  } catch { return null; }
}

function ownedBackup({ jobRoot, journal, route }) {
  const { paths, from, to } = journal.input;
  const backupRoot = join(jobRoot, "backups");
  if (route === ARCHIVE_INSTALL_ROUTE || existsSync(join(jobRoot, "handoff-record.json")) ||
      paths.backup_root !== backupRoot || !existsSync(backupRoot)) return null;
  try {
    const snapshot = loadBoundSnapshot({ paths, source: from, build: to, jobRoot });
    const { backup } = snapshot;
    const backedUp = journal.history.find(event => event.phase === "backed_up" && event.kind === "complete").evidence;
    if (!backup || dirname(backup.backup_dir) !== backupRoot || !existsSync(backup.backup_dir) ||
        backup.database_path !== join(backup.backup_dir, BACKUP_DATABASE_FILE) ||
        backup.manifest_path !== join(backup.backup_dir, MANIFEST_FILE) ||
        snapshot.manifest_hash !== backedUp.snapshot_hash) return null;
    return backup;
  } catch { return null; }
}

async function usableBackup(backup) {
  const { backup_dir: root, manifest } = backup;
  try {
    assertManagedPath(root, backup.manifest_path, { regularFile: true });
    if (hashSourceValue(readJson(backup.manifest_path)) !== hashSourceValue(manifest) ||
        manifest.wal_safe !== true || manifest.verification.integrity !== "ok" ||
        manifest.database.relative_path !== BACKUP_DATABASE_FILE || !Array.isArray(manifest.files)) return false;
    const objects = join(root, "objects");
    for (const file of [manifest.database, ...manifest.files]) {
      const isDatabase = file === manifest.database;
      const absolute = isDatabase ? backup.database_path : join(root, file.backup_path);
      if (!isDatabase && !containsPath(objects, absolute)) return false;
      assertManagedPath(root, absolute, { regularFile: true });
      const actual = await hashFile(absolute);
      if (!actual.sha256 || actual.sha256 !== file.sha256 || actual.size !== file.byte_size) return false;
    }
    return true;
  } catch { return false; }
}

/** Run under the installer lock after the active job's completion is verified. */
export async function cleanupCompletedUpgradeArtifacts(home, currentJobRoot) {
  let incomplete = false;
  const discard = async (path, recursive = false) => {
    try {
      assertManagedPath(home, path, recursive ? { directory: true } : { regularFile: true });
      await rm(path, { recursive, force: true });
      return true;
    } catch {
      incomplete = true;
      return false;
    }
  };
  try {
    const root = dirname(currentJobRoot);
    assertManagedPath(home, root, { directory: true });
    const backups = [];
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const job = readCompletedJob(home, join(root, entry.name));
      if (!job) continue;
      const { jobRoot, route } = job;
      const databases = ["candidate.db"];
      if (route === "legacy-to-v2") {
        databases.push("normalized.db", join("import", "staging.db"), join("rehearsal", "staging.rehearsal.db"));
        for (const relative of [join("export", "raw"), join("transform", "target")]) {
          const directory = join(jobRoot, relative);
          try {
            assertManagedPath(home, directory, { directory: true });
            if (!existsSync(directory)) continue;
            for (const file of readdirSync(directory, { withFileTypes: true })) {
              if (file.isFile() && file.name.endsWith(".ndjson")) await discard(join(directory, file.name));
            }
          } catch { incomplete = true; }
        }
        // The switch copies the referenced objects to the active workspace.
        await discard(join(jobRoot, "objects"), true);
      }
      for (const name of databases) {
        for (const suffix of ["", "-wal", "-shm", "-journal"]) await discard(join(jobRoot, name + suffix));
      }
      const backup = ownedBackup(job);
      if (backup) backups.push({ ...job, backup });
    }
    if (backups.length > BACKUPS_TO_KEEP) {
      const order = job => job.jobRoot === currentJobRoot ? Infinity : job.completedAt;
      backups.sort((a, b) => order(b) - order(a) || a.jobRoot.localeCompare(b.jobRoot));
      let usable = 0;
      for (const { backup } of backups) {
        if (usable < BACKUPS_TO_KEEP) {
          if (await usableBackup(backup)) usable += 1;
          continue;
        }
        if (await discard(backup.backup_dir, true)) {
          try { await rmdir(dirname(backup.backup_dir)); }
          catch (error) {
            if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) incomplete = true;
          }
        }
      }
    }
  } catch { incomplete = true; }
  if (incomplete) process.stderr.write("[upgrade] Some completed upgrade artifacts could not be removed.\n");
}
