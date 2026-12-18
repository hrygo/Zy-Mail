import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { verifyReleaseManifest } from "../release/manifest.js";

export function packageSha256(packagePath) {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const fd = openSync(packagePath, "r");
  try {
    let bytesRead;
    do {
      bytesRead = readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead > 0) hash.update(buffer.subarray(0, bytesRead));
    } while (bytesRead > 0);
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

export function verifyPackageIntegrity({ packagePath, checksumPath = join(dirname(packagePath), "SHA256SUMS") } = {}) {
  if (!existsSync(checksumPath)) return { ok: true, status: "unverified_local" };
  const name = basename(packagePath);
  const line = readFileSync(checksumPath, "utf8").split(/\r?\n/).find((entry) => entry.trim().endsWith(`  ${name}`));
  if (!line) return { ok: false, code: "PACKAGE_INTEGRITY_FAILED", error: `No checksum is recorded for ${name}` };
  const expected = line.trim().split(/\s+/)[0]?.toLowerCase();
  const actual = packageSha256(packagePath);
  if (!/^[a-f0-9]{64}$/.test(expected || "") || actual !== expected) {
    return { ok: false, code: "PACKAGE_INTEGRITY_FAILED", error: `Checksum verification failed for ${name}` };
  }
  return { ok: true, status: "verified", sha256: actual };
}

export function verifyReleaseContents({ root, manifest } = {}) {
  return verifyReleaseManifest({ root, manifest });
}
