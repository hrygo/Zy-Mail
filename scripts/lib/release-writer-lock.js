import { createHash } from "node:crypto";
import { lstat, mkdir, realpath, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { releaseError } from "./private-release-receipts.js";

export async function releasePublisherStateDirectory(errorCode) {
  async function assertOwnedDirectory(path, unsafePermissions) {
    const stat = await lstat(path);
    if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || stat.mode & unsafePermissions))) {
      throw releaseError(errorCode);
    }
  }

  let path = await realpath(homedir());
  await assertOwnedDirectory(path, 0o022);
  for (const name of [".local", "state", "zy-mail", "release-publisher"]) {
    path = join(path, name);
    await mkdir(path, { mode: 0o700 }).catch((error) => { if (error.code !== "EEXIST") throw error; });
    await assertOwnedDirectory(path, name === "release-publisher" ? 0o077 : 0o022);
  }
  return path;
}

export async function withReleaseWriterLock(registryUrl, action) {
  // Share the lock across jobs and tags for this repository on the one
  // authorized release host. A crashed writer must be reconciled before its
  // lock can be cleared by the operator.
  const scope = await releasePublisherStateDirectory("RELEASE_WRITE_LOCK_UNTRUSTED");
  const endpoint = new URL(registryUrl);
  if (!endpoint.pathname.endsWith("/")) endpoint.pathname += "/";
  const key = createHash("sha256").update(endpoint.href).digest("hex");
  const lock = join(scope, key + ".lock");
  try {
    await mkdir(lock, { mode: 0o700 });
  } catch (error) {
    if (error.code === "EEXIST") throw releaseError("RELEASE_WRITER_BUSY");
    throw error;
  }
  try {
    return await action();
  } finally {
    await rmdir(lock);
  }
}
