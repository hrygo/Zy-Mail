import * as fs from "node:fs";

function exists(path, fsOps) {
  try {
    fsOps.lstatSync(path);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function backupName(destinationPath) {
  return `${destinationPath}.backup-${process.pid}-${Date.now()}`;
}

/**
 * Publish a staged file, directory, or link without deleting the current
 * destination first. Windows cannot rename over an existing destination, so
 * it temporarily moves the old path aside and restores it if publishing the
 * staged path fails.
 */
export function replacePath(
  sourcePath,
  destinationPath,
  { platform = process.platform, fsOps = fs, backupPath = backupName(destinationPath) } = {},
) {
  if (!sourcePath || !destinationPath) throw new TypeError("source and destination paths are required");

  if (platform !== "win32" || !exists(destinationPath, fsOps)) {
    fsOps.renameSync(sourcePath, destinationPath);
    return destinationPath;
  }

  if (exists(backupPath, fsOps)) {
    throw new Error(`ATOMIC_REPLACE_FAILED: backup path already exists: ${backupPath}`);
  }

  let previousMoved = false;
  try {
    fsOps.renameSync(destinationPath, backupPath);
    previousMoved = true;
    fsOps.renameSync(sourcePath, destinationPath);
  } catch (error) {
    if (previousMoved) {
      try {
        if (exists(destinationPath, fsOps)) fsOps.rmSync(destinationPath, { recursive: true, force: true });
        if (exists(backupPath, fsOps)) fsOps.renameSync(backupPath, destinationPath);
        if (exists(backupPath, fsOps)) fsOps.rmSync(backupPath, { recursive: true, force: true });
      } catch (restoreError) {
        error.message = `${error.message}; previous destination restore failed: ${restoreError.message}`;
      }
    }
    throw error;
  }

  // The active destination is complete even if antivirus software briefly
  // prevents cleanup; the uniquely named backup remains recoverable.
  try {
    if (exists(backupPath, fsOps)) fsOps.rmSync(backupPath, { recursive: true, force: true });
  } catch {
    // Best effort only.
  }
  return destinationPath;
}
