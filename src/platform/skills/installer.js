import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, renameSync, rmdirSync, rmSync, symlinkSync, readFileSync, writeFileSync, chmodSync, readdirSync, readlinkSync, unlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { readSkillEntryProfile, validateSkillBundle } from "../../skill/validator.js";

function hostPath(host) {
  const value = typeof host === "string" ? host : host?.path;
  if (!value || typeof value !== "string") throw new TypeError("Skill host path is required");
  return value;
}

function hostId(host) {
  return typeof host === "string" ? "custom" : host?.id || "custom";
}

const EXCLUDED_FILES = new Set([".DS_Store", "Thumbs.db"]);
const isExcludedFile = (name) => EXCLUDED_FILES.has(name) || name.startsWith("._");

export function hashSkillDirectory(root, { strict = false } = {}) {
  const result = {};
  const walk = (current, prefix = "") => {
    for (const entry of readdirSync(current)) {
      if (!strict && isExcludedFile(entry)) continue;
      const absolute = join(current, entry);
      const relative = prefix ? `${prefix}/${entry}` : entry;
      const stat = lstatSync(absolute);
      if (strict && (stat.isSymbolicLink() || !stat.isFile() && !stat.isDirectory() ||
          stat.isFile() && stat.nlink !== 1)) throw new Error("SKILL_ARTIFACT_INVALID");
      if (isExcludedFile(entry)) continue;
      if (stat.isDirectory()) walk(absolute, relative);
      else result[relative] = createHash("sha256").update(readFileSync(absolute)).digest("hex");
    }
  };
  walk(root);
  return result;
}
const hashDirectory = hashSkillDirectory;

function linkTypeForPlatform(platform) {
  return platform === "win32" ? "junction" : "dir";
}

/**
 * Every installer-owned artifact lives under one host-private root. Skill hosts
 * index anything bundle-shaped inside their `skills/` directory, so the staging
 * copy, the rollback copy and the receipt must never sit next to the installed
 * skill.
 */
export function stateRootFor(host, target) {
  const hostRoot = typeof host === "object" && typeof host?.parent === "string"
    ? host.parent
    : dirname(dirname(target));
  return join(hostRoot, ".zy-mail-backups", basename(target));
}

function stagingPathFor(host, target) {
  return join(stateRootFor(host, target), `staging-${process.pid}-${randomBytes(5).toString("hex")}`, basename(target));
}

function backupPathFor(host, target) {
  return join(stateRootFor(host, target), `${process.pid}-${randomBytes(5).toString("hex")}`);
}

function receiptPathFor(host, target) {
  return join(stateRootFor(host, target), "receipt.json");
}

function writeReceipt(host, target, receipt) {
  const path = receiptPathFor(host, target);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

/**
 * The entry profile a bundle declares for itself.
 *
 * Read from the artifact rather than asserted by the caller, because the two
 * can disagree and the artifact is what actually lands on disk. A bundle with
 * no declaration predates the split and is treated as the CLI profile, which
 * is the default entry and the one every existing install already is.
 */
export function readBundleProfile(bundlePath, { allowLegacyMcp = false } = {}) {
  const skillPath = join(bundlePath, "SKILL.md");
  if (!existsSync(skillPath)) return null;
  const declared = readSkillEntryProfile(readFileSync(skillPath, "utf8"));
  const value = declared?.toLowerCase() ?? "cli";
  // Historical installed copies can still declare the retired profile. Only
  // callers inspecting an existing copy may opt in; new bundles remain CLI-only.
  if (value !== "cli" && !(allowLegacyMcp && value === "mcp")) {
    throw new Error(`SKILL_PROFILE_INVALID: bundle declares unknown entry profile "${value}"`);
  }
  return value;
}

/** The profile currently installed at a host's target, if any. */
export function installedProfile(host) {
  const target = hostPath(host);
  if (!existsSync(join(target, "SKILL.md"))) return null;
  try {
    return readBundleProfile(target, { allowLegacyMcp: true });
  } catch {
    return null;
  }
}

/**
 * Whether a host already owns an exact, regular-file copy of this bundle.
 *
 * App startup calls the convergence entry on every launch. Comparing the
 * installed tree first keeps an already-current machine read-only: no staging
 * directory, rollback copy or receipt churn is needed just because the app was
 * opened again. Symlinks are deliberately not treated as current because the
 * installer owns independent copies for deployable hosts.
 */
export function skillBundleMatches({ host, bundlePath, profile = "cli" } = {}) {
  const target = hostPath(host);
  try {
    if (!lstatSync(target).isDirectory() || lstatSync(target).isSymbolicLink()) return false;
    if (readBundleProfile(target) !== profile) return false;
    return isDeepStrictEqual(hashSkillDirectory(target), hashSkillDirectory(bundlePath));
  } catch {
    return false;
  }
}

function escapeForPattern(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Move installer leftovers out of the host scan directory. Releases before
 * v1.9.1 kept rollback copies and receipts beside the skill, which makes the
 * host index them as extra skills. The move is reversible and deletes nothing.
 */
export function relocateLegacySkillArtifacts({ host } = {}) {
  const target = hostPath(host);
  const name = basename(target);
  const parent = dirname(target);
  const legacyDirectory = new RegExp(`^${escapeForPattern(name)}\\.(?:backup|staging)-\\d+-[0-9a-f]{6,}$`);
  const legacyReceipt = `${name}.receipt.json`;
  const stateRoot = stateRootFor(host, target);
  const moved = [];
  let entries;
  try {
    entries = readdirSync(parent, { withFileTypes: true });
  } catch {
    return { ok: true, host: hostId(host), state_root: stateRoot, moved };
  }
  for (const entry of entries) {
    const candidate = join(parent, entry.name);
    const isLegacyDirectory = entry.isDirectory()
      && legacyDirectory.test(entry.name)
      && existsSync(join(candidate, "SKILL.md"));
    if (!isLegacyDirectory && entry.name !== legacyReceipt) continue;
    const destination = join(stateRoot, "legacy", entry.name);
    try {
      mkdirSync(dirname(destination), { recursive: true });
      renameSync(candidate, destination);
      moved.push({ from: candidate, to: destination });
    } catch {
      // Leaving the entry in place keeps the next attempt cheap; nothing is destructive.
    }
  }
  return { ok: true, host: hostId(host), state_root: stateRoot, moved };
}

function isContainedBy(path, root) {
  const candidate = resolve(path);
  const directory = resolve(root);
  const remainder = relative(directory, candidate);
  return remainder !== "" && !remainder.startsWith("..") && !isAbsolute(remainder);
}

export function stageSkillBundle({ host, bundlePath, manifest = null, validate = true, routes = true, profile = "cli", stagedPath: requestedPath = null } = {}) {
  const target = hostPath(host);
  if (!bundlePath || !existsSync(join(bundlePath, "SKILL.md"))) throw new Error("SKILL_INSTALL_FAILED: bundled skill is missing");
  mkdirSync(dirname(target), { recursive: true });
  const stagedPath = requestedPath || stagingPathFor(host, target);
  if (requestedPath && (!isContainedBy(requestedPath, stateRootFor(host, target)) || lstatExists(requestedPath))) {
    throw new Error("SKILL_STAGE_PATH_INVALID");
  }
  mkdirSync(dirname(stagedPath), { recursive: true });
  try {
    cpSync(bundlePath, stagedPath, { recursive: true, errorOnExist: true });
    if (validate) validateSkillBundle(stagedPath, manifest, { routes, profile, requireDirectoryName: !requestedPath });
    return { ok: true, host: hostId(host), stagedPath, sha256: hashDirectory(stagedPath) };
  } catch (error) {
    rmSync(stagedPath, { recursive: true, force: true });
    removeEmptyStagingParent(host, target, stagedPath);
    throw error;
  }
}

function removeEmptyStagingParent(host, target, stagedPath) {
  const parent = dirname(stagedPath);
  if (dirname(parent) === stateRootFor(host, target) && /^staging-\d+-[0-9a-f]+$/u.test(basename(parent))) {
    try { rmdirSync(parent); } catch { /* Preserve any unexpected contents. */ }
  }
}

export function activateSkillBundle({ host, stagedPath, platform = process.platform } = {}) {
  const target = hostPath(host);
  if (!stagedPath || !existsSync(stagedPath)) throw new Error("SKILL_INSTALL_FAILED: staged skill is missing");
  const backupPath = backupPathFor(host, target);
  let previous = null;
  let published = false;
  mkdirSync(dirname(target), { recursive: true });
  try {
    if (existsSync(target) || lstatExists(target)) {
      const stat = lstatSync(target);
      if (stat.isSymbolicLink()) {
        previous = { type: "symlink", link: readlinkSafe(target), link_type: linkTypeForPlatform(platform) };
        unlinkSync(target);
      } else {
        previous = { type: "directory", backupPath };
        mkdirSync(dirname(backupPath), { recursive: true });
        renameSync(target, backupPath);
      }
    }
    renameSync(stagedPath, target);
    published = true;
    removeEmptyStagingParent(host, target, stagedPath);
    const receipt = {
      schema_version: 1,
      host: hostId(host),
      target,
      backup_path: previous?.type === "directory" ? backupPath : null,
      previous,
      activated_sha256: hashDirectory(target),
    };
    receipt.receipt_path = writeReceipt(host, target, receipt);
    return { ok: true, ...receipt };
  } catch (error) {
    rmSync(stagedPath, { recursive: true, force: true });
    removeEmptyStagingParent(host, target, stagedPath);
    if (published && (existsSync(target) || lstatExists(target))) rmSync(target, { recursive: true, force: true });
    if (previous?.type === "directory" && existsSync(backupPath)) renameSync(backupPath, target);
    if (previous?.type === "symlink" && previous.link) {
      symlinkSync(previous.link, target, previous.link_type || linkTypeForPlatform(platform));
    }
    throw error;
  }
}

function lstatExists(path) {
  try { lstatSync(path); return true; } catch { return false; }
}

function readlinkSafe(path) {
  return readlinkSync(path);
}

export function verifySkillBundle({ host, manifest = null, routes = true, profile = "cli" } = {}) {
  const target = hostPath(host);
  try {
    // Installed copies may predate standard metadata; staging enforces strict source validation.
    return { ok: true, host: hostId(host), ...validateSkillBundle(target, manifest, {
      frontmatter: "compatibility", routes, profile, requireDirectoryName: true,
    }) };
  } catch (error) {
    return { ok: false, host: hostId(host), code: error.code || "SKILL_BUNDLE_INVALID", error: error.message };
  }
}

export function rollbackSkillBundle({ host, receipt, platform = process.platform } = {}) {
  const target = hostPath(host);
  if (!receipt || receipt.target !== target) return { ok: false, code: "SKILL_ROLLBACK_TARGET_MISMATCH" };
  try {
    if (existsSync(target) || lstatExists(target)) rmSync(target, { recursive: true, force: true });
    if (receipt.previous?.type === "directory" && receipt.backup_path && existsSync(receipt.backup_path)) {
      renameSync(receipt.backup_path, target);
    } else if (receipt.previous?.type === "symlink" && receipt.previous.link) {
      mkdirSync(dirname(target), { recursive: true });
      if (receipt.backup_path && lstatExists(receipt.backup_path) && lstatSync(receipt.backup_path).isSymbolicLink()) {
        renameSync(receipt.backup_path, target);
      } else symlinkSync(receipt.previous.link, target, receipt.previous.link_type || linkTypeForPlatform(platform));
    }
    return { ok: true, host: hostId(host), target };
  } catch {
    return { ok: false, host: hostId(host), code: "SKILL_ROLLBACK_FAILED" };
  }
}

/** Remove a rollback copy after the enclosing installation transaction commits. */
export function finalizeSkillBundle({ host, receipt } = {}) {
  const target = hostPath(host);
  if (!receipt || receipt.target !== target) return { ok: false, code: "SKILL_FINALIZE_TARGET_MISMATCH" };
  if (!["directory", "symlink"].includes(receipt.previous?.type) || !receipt.backup_path) {
    return { ok: true, host: hostId(host), target, removed: false };
  }

  const stateRoot = stateRootFor(host, target);
  if (!isContainedBy(receipt.backup_path, stateRoot)) {
    return { ok: false, code: "SKILL_FINALIZE_BACKUP_PATH_INVALID" };
  }
  try {
    rmSync(receipt.backup_path, { recursive: true, force: true });
    return { ok: true, host: hostId(host), target, removed: true };
  } catch {
    return { ok: false, host: hostId(host), target, code: "SKILL_FINALIZE_FAILED" };
  }
}

/**
 * Install one entry profile, transactionally.
 *
 * `profile` defaults to the CLI entry, which is the documented default and
 * what every install before the split already was. The bundle has to agree:
 * asking for the MCP profile while pointing at the CLI bundle is a mistake in
 * the command, not a preference to satisfy, and installing it anyway would
 * leave a host whose Skill does not match the entry it was configured for.
 *
 * Replacing a different supported profile requires an explicit switch. The
 * retired MCP profile is a historical source and is replaced by CLI during
 * installation. In either case the previous bundle is backed up before the
 * new one is published, and can be restored on failure.
 */
export function installSkillBundle({
  host,
  bundlePath,
  manifest = null,
  validate = true,
  routes = true,
  platform = process.platform,
  profile = "cli",
  replaceProfile = false,
} = {}) {
  if (profile !== "cli") {
    throw new Error(`SKILL_PROFILE_INVALID: this product installs only the cli profile, received ${String(profile)}`);
  }
  const declared = readBundleProfile(bundlePath);
  if (declared !== profile) {
    throw new Error(
      `SKILL_PROFILE_MISMATCH: requested the ${profile} profile but the bundle declares ${String(declared)}`,
    );
  }
  const active = installedProfile(host);
  // Replacing the retired MCP copy is part of converging to the only supported
  // entry. The normal staging and rollback path still preserves the old copy.
  const retiringMcp = active === "mcp" && profile === "cli";
  if (active && active !== profile && !replaceProfile && !retiringMcp) {
    throw new Error(
      `SKILL_PROFILE_REPLACE_REFUSED: this host has the ${active} profile installed; `
      + `pass replaceProfile to switch it to ${profile}`,
    );
  }
  const relocated = relocateLegacySkillArtifacts({ host });
  const staged = stageSkillBundle({ host, bundlePath, manifest, validate, routes, profile });
  try {
    const receipt = activateSkillBundle({ host, stagedPath: staged.stagedPath, platform });
    receipt.entry_profile = profile;
    receipt.replaced_profile = active;
    const verified = validate ? verifySkillBundle({ host, manifest, routes, profile }) : { ok: true, host: hostId(host), skipped: true };
    if (!verified.ok) {
      rollbackSkillBundle({ host, receipt, platform });
      throw new Error(verified.error || "SKILL_VERIFY_FAILED");
    }
    // The receipt is the only durable record of which entry a host runs.
    // Writing it after activation keeps that record with the bundle it
    // describes, so a later verification can fail loudly rather than pass on
    // a Skill that was swapped underneath it.
    writeReceipt(host, hostPath(host), receipt);
    const onDisk = installedProfile(host);
    if (onDisk !== profile) {
      rollbackSkillBundle({ host, receipt, platform });
      throw new Error(`SKILL_PROFILE_VERIFY_FAILED: host reports the ${String(onDisk)} profile after installing ${profile}`);
    }
    return {
      ok: true,
      host: hostId(host),
      entry_profile: profile,
      replaced_profile: active,
      receipt,
      verified,
      relocated_legacy: relocated.moved,
    };
  } catch (error) {
    rmSync(staged.stagedPath, { recursive: true, force: true });
    throw error;
  }
}
