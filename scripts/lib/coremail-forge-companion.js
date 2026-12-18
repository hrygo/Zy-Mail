import { execFile } from "node:child_process";
import { basename } from "node:path";
import { promisify } from "node:util";
import { writeUpdateArchive } from "../../src/update/archive.js";
import { CoremailForgeError, GIT_REVISION, matches, measureFile, requireCondition, safeName, sha256 } from "./coremail-forge-common.js";
import { verifyLockedReleaseFiles } from "./coremail-forge-lock.js";
import {
  decodeMetadata, managedCompanionManifest, matchManagedPath, readForgeRuntimeBundle, validateManagedCompanionEntries,
} from "./coremail-forge-runtime.js";

const execute = promisify(execFile);
const MAX_BYTES = 8 * 1024 * 1024;

async function git(cwd, args, signal) {
  try {
    const { stdout } = await execute("git", ["--no-replace-objects", ...args], {
      cwd, signal, encoding: "buffer", timeout: 30_000, maxBuffer: MAX_BYTES,
    });
    return stdout;
  } catch {
    throw new CoremailForgeError("MANAGED_COMPANION_SOURCE_UNAVAILABLE");
  }
}

export async function readCompanionGitTree({ cwd, sourceRevision, signal }) {
  requireCondition(matches(sourceRevision, GIT_REVISION), "MANAGED_COMPANION_SOURCE_INVALID");
  const commit = await git(cwd, ["rev-parse", "--verify", `${sourceRevision}^{commit}`], signal);
  requireCondition(commit.toString("ascii").trim() === sourceRevision, "MANAGED_COMPANION_SOURCE_INVALID");
  const paths = await git(cwd, ["ls-tree", "-rz", sourceRevision, "--", "scripts/coremail-managed.js",
    "scripts/lib", "src/managed", "contracts"], signal);
  const files = new Map();
  for (const line of paths.toString("utf8").split("\0")) {
    if (!line) continue;
    const delimiter = line.indexOf("\t");
    const description = line.slice(0, delimiter);
    const path = line.slice(delimiter + 1);
    if (!matchManagedPath(path)) continue;
    const [mode, type, oid] = description.split(" ");
    requireCondition(["100644", "100755"].includes(mode) && type === "blob" && matches(oid, GIT_REVISION),
      "MANAGED_COMPANION_SOURCE_INVALID");
    files.set(path, await git(cwd, ["cat-file", "blob", oid], signal));
  }
  return { files, packageJson: await git(cwd, ["show", `${sourceRevision}:package.json`], signal) };
}

export async function buildForgeCompanion({
  lock, target, root, officialTrust, sourceRevision, output, cwd, signal, readTree = readCompanionGitTree,
}) {
  requireCondition(matches(sourceRevision, GIT_REVISION) && safeName(basename(output)) && /\.tgz$/.test(output),
    "MANAGED_COMPANION_ARGUMENT_INVALID");
  await verifyLockedReleaseFiles(lock, root);
  const { runtime, offlineEntries, issues } = await readForgeRuntimeBundle({ lock, target, root, officialTrust, signal });
  requireCondition(!runtime.managed && issues.length === 0, "MANAGED_COMPANION_NOT_APPLICABLE");
  const { files, packageJson } = await readTree({ cwd, sourceRevision, signal });
  const pkg = decodeMetadata(packageJson);
  requireCondition(pkg.name === "zymail" && pkg.version === lock.version, "MANAGED_COMPANION_SOURCE_VERSION_MISMATCH");
  let total = 1024;
  const entries = new Map();
  for (const [path, content] of files) {
    total += 512 + Math.ceil(content.length / 512) * 512;
    requireCondition(total <= MAX_BYTES && Buffer.isBuffer(content), "MANAGED_COMPANION_SOURCE_INVALID");
    entries.set(path, { content, bytes: content.length, sha256: sha256(content) });
  }
  validateManagedCompanionEntries(entries, offlineEntries);
  const manifest = managedCompanionManifest({ lock, target, runtime, sourceRevision, entries });
  const json = Buffer.from(JSON.stringify(manifest));
  requireCondition(total + 512 + Math.ceil(json.length / 512) * 512 <= MAX_BYTES, "MANAGED_COMPANION_SOURCE_INVALID");
  try {
    await writeUpdateArchive(output, [
      { path: "managed-manifest.json", content: json },
      ...[...entries].map(([path, { content }]) => ({ path, content })),
    ], { signal });
  } catch (error) {
    if (error.code === "EEXIST") throw new CoremailForgeError("MANAGED_COMPANION_DESTINATION_UNAVAILABLE");
    throw error;
  }
  return {
    schema: "coremail-forge-companion-build-v1", status: "built", target, release_id: lock.release_id, version: lock.version,
    lock_sha256: manifest.release_lock_sha256, source_revision: sourceRevision,
    artifact: { file: basename(output), ...await measureFile(output, MAX_BYTES) },
  };
}
