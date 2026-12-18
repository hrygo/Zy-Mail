import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";

function sqlString(value) {
  return String(value).replaceAll("'", "''");
}

export function digestBackupFile(path) {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const fd = openSync(path, "r");
  try {
    let length;
    while ((length = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, length));
    }
    return `sha256:${hash.digest("hex")}`;
  } finally {
    closeSync(fd);
  }
}

function timestamp() {
  return new Date().toISOString().replace(/[.:]/g, "-");
}

/**
 * Make a consistent SQLite backup while the source may be in WAL mode.
 * `VACUUM INTO` takes a SQLite-consistent snapshot; copying the main database
 * file directly would omit pages that are still in the WAL sidecar.
 */
export function backupDatabase({ dbPath, backupRoot, targetPath = null } = {}) {
  if (!dbPath || String(dbPath).startsWith(":")) {
    throw Object.assign(new Error("A file-backed SQLite database is required for backup"), {
      code: "BACKUP_DATABASE_NOT_FILE_BACKED",
    });
  }
  const sourcePath = resolve(String(dbPath));
  if (!existsSync(sourcePath)) {
    throw Object.assign(new Error("SQLite source database does not exist"), {
      code: "BACKUP_SOURCE_MISSING",
    });
  }

  const root = resolve(backupRoot || dirname(sourcePath));
  mkdirSync(root, { recursive: true });
  const target = resolve(targetPath || `${root}/mail.db.migration-${timestamp()}-${randomUUID()}.sqlite`);
  const manifestPath = `${target}.manifest.json`;
  const assertUnusedTarget = () => {
    if (lstatSync(target, { throwIfNoEntry: false }) || lstatSync(manifestPath, { throwIfNoEntry: false })) {
      throw Object.assign(new Error(`Refusing to overwrite existing backup: ${target}`), {
        code: "BACKUP_TARGET_EXISTS",
      });
    }
  };
  assertUnusedTarget();
  mkdirSync(dirname(target), { recursive: true });

  const staging = mkdtempSync(`${target}.partial-`);
  const temporary = resolve(staging, "database.sqlite");
  const manifestTemporary = resolve(staging, "manifest.json");
  let databasePublished = false;
  try {
    // VACUUM INTO accepts an empty database. Set its private permissions
    // before SQLite writes any mailbox data.
    closeSync(openSync(temporary, "wx", 0o600));
    chmodSync(temporary, 0o600);
    const source = new DatabaseSync(sourcePath, { timeout: 5000 });
    try {
      source.exec(`VACUUM INTO '${sqlString(temporary)}'`);
    } finally {
      source.close();
    }

    const stat = statSync(temporary);
    const databaseSha256 = digestBackupFile(temporary);
    const manifest = {
      schema_version: 1,
      created_at: new Date().toISOString(),
      method: "vacuum_into",
      wal_safe: true,
      source_basename: sourcePath.split(/[\\/]/).pop(),
      database_basename: target.split(/[\\/]/).pop(),
      bytes: stat.size,
      database_sha256: databaseSha256,
      sha256: databaseSha256,
      path: manifestPath,
    };
    writeFileSync(manifestTemporary, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    chmodSync(manifestTemporary, 0o600);
    assertUnusedTarget();
    renameSync(temporary, target);
    databasePublished = true;
    renameSync(manifestTemporary, manifestPath);
    return { path: target, manifest };
  } catch (error) {
    if (databasePublished) {
      try { unlinkSync(target); } catch { /* best effort cleanup */ }
    }
    throw error;
  } finally {
    try { rmSync(staging, { recursive: true, force: true }); } catch { /* best effort cleanup */ }
  }
}
