import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  cpSync,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { replacePath } from "../../install/atomic.js";
import { installPaths } from "../../install/paths.js";
import { atomicWriteJson } from "../../migration-v2/journal.js";
import { hashSkillDirectory, stateRootFor } from "./installer.js";

const DEFAULT_PATCH_HEADER = [
  "# Your patch layer for this dsh profile, applied after every bundle layer:",
  "# a top-level YAML array of loader patch entries (id-targeted config",
  "# overrides, disables, and insert lists; `!!js` expressions allowed).",
].join("\n");

const PROFILE_ORDER = new Map([
  ["desktop", 0],
  ["web", 1],
  ["headless", 2],
  ["tui", 3],
]);

// Old profile backup directories may still contain a package.json, so probing
// only for that file used to turn backups such as legacy-desktop.bak-0132 into
// live profiles. Keep this deliberately narrow: names such as "bakery" must
// remain valid profiles.
const BACKUP_PROFILE_SUFFIX = /\.(?:bak|backup)(?:[-.].*)?$/iu;

export function isDshProfileBackupName(name) {
  return typeof name === "string" && BACKUP_PROFILE_SUFFIX.test(name);
}

const digest = (value) => createHash("sha256").update(value).digest("hex");

function upgradeConflict() {
  const error = new Error("DSH upgrade evidence or profile state conflicts with the original transaction");
  error.code = "UPGRADE_SKILL_CONFLICT";
  return error;
}

// Keep only hashes in the upgrade journal: an unrelated plugin's patch can
// contain secrets. Full rollback copies remain in the private backup area.
function dshProfileFingerprints(profiles) {
  const readOptional = path => {
    try { return digest(readFileSync(path)); } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  };
  return profiles.map(profile => {
    let link = null;
    try {
      const info = lstatSync(profile.linkPath);
      link = info.isSymbolicLink() ? { type: "symlink", hash: digest(readlinkSync(profile.linkPath)) }
        : { type: info.isDirectory() ? "directory" : "other" };
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    return { profile: profile.name, manifest: readOptional(profile.manifestPath),
      patch: readOptional(profile.patchPath), link };
  });
}

function dshNodeIdentity(nodePath) {
  try {
    if (typeof nodePath !== "string" || !isAbsolute(nodePath)) throw upgradeConflict();
    const real = realpathSync(nodePath);
    const info = statSync(real, { bigint: true });
    if (!info.isFile()) throw upgradeConflict();
    const probe = spawnSync(nodePath, ["-e", "require('node:sqlite');process.stdout.write('zymail-node-ok')"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000,
      env: { ...process.env, NODE_OPTIONS: "" },
    });
    if (probe.error || probe.status !== 0 || probe.stdout !== "zymail-node-ok") throw upgradeConflict();
    return digest(JSON.stringify({ real, dev: String(info.dev), ino: String(info.ino),
      size: String(info.size), mtime: String(info.mtimeNs) }));
  } catch { throw upgradeConflict(); }
}

function readDshUpgradeRecord(path) {
  try {
    const record = JSON.parse(readFileSync(path, "utf8"));
    const { checksum, ...body } = record;
    if (checksum !== digest(JSON.stringify(body))) throw upgradeConflict();
    return body;
  } catch { throw upgradeConflict(); }
}

function writeDshUpgradeRecord(path, body) {
  atomicWriteJson(path, { ...body, checksum: digest(JSON.stringify(body)) });
}

/**
 * Resolve the DeepSeek Harness home directory (`$DSH_HOME` or `<home>/.dsh`).
 *
 * Callers that pass an isolated `home` without `env` or `dshHome` (such as unit
 * tests) stay isolated from the host machine's `process.env.DSH_HOME`.
 */
export function resolveDshHome({
  home = homedir(),
  dshHome = null,
  env = null,
} = {}) {
  if (typeof dshHome === "string" && dshHome.trim() !== "") {
    return resolve(dshHome.trim());
  }
  if (env && typeof env.DSH_HOME === "string" && env.DSH_HOME.trim() !== "") {
    return resolve(env.DSH_HOME.trim());
  }
  if (env === null && home === homedir() && typeof process.env.DSH_HOME === "string" && process.env.DSH_HOME.trim() !== "") {
    return resolve(process.env.DSH_HOME.trim());
  }
  return join(home, ".dsh");
}

/**
 * Discover initialized DSH profiles under `<dshHome>/profiles/<name>`.
 *
 * A profile is only considered initialized when its `package.json` already
 * exists; creating a synthetic `package.json` before DSH initializes its
 * profile would prevent DSH from populating its default bundle list on first
 * launch.
 */
export function detectDshProfiles({
  dshHome,
  readdir = readdirSync,
} = {}) {
  if (typeof dshHome !== "string" || dshHome === "") return [];
  const profilesRoot = join(dshHome, "profiles");
  let entries = [];
  try {
    entries = readdir(profilesRoot, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isDirectory()
      && !entry.name.startsWith(".")
      && entry.name !== "node_modules"
      && !isDshProfileBackupName(entry.name))
    .map((entry) => {
      const dir = join(profilesRoot, entry.name);
      return {
        name: entry.name,
        dir,
        manifestPath: join(dir, "package.json"),
        patchPath: join(dir, "cordis.patch.yml"),
        linkPath: join(dir, "node_modules", "dsh-mail"),
      };
    })
    .filter((profile) => {
      try { lstatSync(profile.manifestPath); return true; } catch (error) {
        if (error.code === "ENOENT") return false;
        throw error;
      }
    })
    .sort((left, right) => {
      const leftRank = PROFILE_ORDER.get(left.name) ?? 99;
      const rightRank = PROFILE_ORDER.get(right.name) ?? 99;
      if (leftRank !== rightRank) return leftRank - rightRank;
      return left.name.localeCompare(right.name);
    });
}

function renderDshMailPatchBlock({ indent = "", zyMailRoot = "", nodePath = "", enabled = true } = {}) {
  const lines = [`${indent}- id: dsh-mail`];
  const hasRoot = typeof zyMailRoot === "string" && zyMailRoot.trim() !== "";
  const hasNode = typeof nodePath === "string" && nodePath.trim() !== "";
  if (hasRoot || hasNode) {
    lines.push(`${indent}  config:`);
    if (hasRoot) lines.push(`${indent}    zyMailRoot: ${JSON.stringify(zyMailRoot)}`);
    if (hasNode) lines.push(`${indent}    nodePath: ${JSON.stringify(nodePath)}`);
  }
  lines.push(`${indent}  disabled: ${enabled ? "false" : "true"}`);
  return lines.join("\n");
}

function isDshMailOverrideBlock(blockLines, indent) {
  const text = blockLines.join("\n");
  if (new RegExp(`^${indent}(?:-\\s+|\\s+)insert\\s*:`, "mu").test(text)) return false;
  if (new RegExp(`^${indent}-\\s*\\{[^}]*\\bid\\s*:\\s*['"]?dsh-mail['"]?`, "mu").test(text)) return true;
  return new RegExp(`^${indent}(?:-\\s+|\\s+)id\\s*:\\s*['"]?dsh-mail['"]?\\s*(?:#.*)?$`, "mu").test(text);
}

function findDshMailOverrideBlocks(lines) {
  const nonCommentLines = lines
    .map((line, index) => ({ line, trimmed: line.trim(), index }))
    .filter(({ trimmed }) => trimmed !== "" && !trimmed.startsWith("#"));
  const firstItem = nonCommentLines.find(({ line }) => /^\s*-(?:\s|$)/u.test(line));
  if (!firstItem) return { indent: "", matchingBlocks: [] };
  const indent = /^(\s*)-/u.exec(firstItem.line)?.[1] ?? "";
  const itemStartPattern = new RegExp(`^${indent}-(?:\\s|$)`, "u");
  const itemStarts = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (itemStartPattern.test(lines[index])) itemStarts.push(index);
  }
  const matchingBlocks = [];
  for (let itemIndex = 0; itemIndex < itemStarts.length; itemIndex += 1) {
    const start = itemStarts[itemIndex];
    const nextStart = itemIndex + 1 < itemStarts.length ? itemStarts[itemIndex + 1] : lines.length;
    let end = start;
    for (let cursor = start + 1; cursor < nextStart; cursor += 1) {
      const raw = lines[cursor];
      const trimmed = raw.trim();
      if (trimmed === "") continue;
      const lineIndent = /^(\s*)/u.exec(raw)?.[1] ?? "";
      if (trimmed.startsWith("#") && lineIndent.length <= indent.length) continue;
      if (lineIndent.length > indent.length) end = cursor;
    }
    const blockLines = lines.slice(start, end + 1);
    if (isDshMailOverrideBlock(blockLines, indent)) {
      matchingBlocks.push({ start, end, blockLines });
    }
  }
  return { indent, matchingBlocks };
}

function dshMailPatchEnabled(patchText) {
  if (typeof patchText !== "string" || patchText.trim() === "") return null;
  const { matchingBlocks } = findDshMailOverrideBlocks(patchText.replace(/\r\n/gu, "\n").split("\n"));
  const block = matchingBlocks.at(-1)?.blockLines;
  if (!block) return null;
  const indent = /^(\s*)-/u.exec(block[0])?.[1] ?? "";
  const sibling = new RegExp(`^${indent}  disabled\\s*:`, "u");
  const keys = block.slice(1).filter(line => sibling.test(line));
  const value = new RegExp(`^${indent}  disabled\\s*:\\s*(true|false)\\s*(?:#.*)?$`, "u");
  return keys.length === 1 ? ({ true: false, false: true })[value.exec(keys[0])?.[1]] ?? null : null;
}

export function isDshMailEnabledInPatch(patchText) {
  return dshMailPatchEnabled(patchText) === true;
}

/**
 * Insert or update the `dsh-mail` entry in a profile's `cordis.patch.yml`
 * while preserving comments and unrelated entries (including `!!js` tags).
 */
export function updateCordisPatchContent(existingText, {
  zyMailRoot = "",
  nodePath = "",
  enabled = true,
} = {}) {
  const normalized = typeof existingText === "string" ? existingText.replace(/\r\n/gu, "\n") : "";
  if (normalized.trim() === "") {
    return `${DEFAULT_PATCH_HEADER}\n${renderDshMailPatchBlock({ zyMailRoot, nodePath, enabled })}\n`;
  }

  const lines = normalized.split("\n");
  const nonCommentLines = lines
    .map((line, index) => ({ line, trimmed: line.trim(), index }))
    .filter(({ trimmed }) => trimmed !== "" && !trimmed.startsWith("#"));

  if (nonCommentLines.length === 0) {
    const prefix = normalized.endsWith("\n") ? normalized : `${normalized}\n`;
    return `${prefix}${renderDshMailPatchBlock({ zyMailRoot, nodePath, enabled })}\n`;
  }

  if (nonCommentLines.length === 1 && /^\[\s*\]$/u.test(nonCommentLines[0].trimmed)) {
    const targetIndex = nonCommentLines[0].index;
    const indent = /^(\s*)/u.exec(lines[targetIndex])?.[1] ?? "";
    const updated = [...lines];
    updated.splice(targetIndex, 1, renderDshMailPatchBlock({ indent, zyMailRoot, nodePath, enabled }));
    const joined = updated.join("\n");
    return joined.endsWith("\n") ? joined : `${joined}\n`;
  }

  const firstItem = nonCommentLines.find(({ line }) => /^\s*-(?:\s|$)/u.test(line));
  if (!firstItem) {
    throw Object.assign(
      new Error("DSH_PATCH_UNSUPPORTED: cordis.patch.yml is not a block YAML sequence"),
      { code: "DSH_PATCH_UNSUPPORTED" },
    );
  }
  const { indent, matchingBlocks } = findDshMailOverrideBlocks(lines);

  const replacement = renderDshMailPatchBlock({ indent, zyMailRoot, nodePath, enabled }).split("\n");
  if (matchingBlocks.length > 0) {
    const target = matchingBlocks.at(-1);
    const updated = [
      ...lines.slice(0, target.start),
      ...replacement,
      ...lines.slice(target.end + 1),
    ].join("\n");
    return updated.endsWith("\n") ? updated : `${updated}\n`;
  }

  const trimmedEnd = normalized.replace(/\s+$/u, "");
  return `${trimmedEnd}\n${renderDshMailPatchBlock({ indent, zyMailRoot, nodePath, enabled })}\n`;
}

function writeTextAtomic(targetPath, content, { platform = process.platform, mode = 0o600 } = {}) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const stagePath = `${targetPath}.zymail-stage-${process.pid}-${Date.now()}`;
  writeFileSync(stagePath, content, { encoding: "utf8", mode });
  replacePath(stagePath, targetPath, { platform });
}

function installerOwnedSkill(dshHome, target) {
  const host = { id: "dsh", parent: dshHome, path: target };
  try {
    const resolvedHome = realpathSync(dshHome);
    if (realpathSync(target) !== join(resolvedHome, relative(dshHome, target)) || !lstatSync(target).isDirectory()) return null;
    const receipts = [join(stateRootFor(host, target), "receipt.json"), `${target}.receipt.json`];
    for (const path of receipts) {
      try {
        const info = lstatSync(path);
        if (!info.isFile() || info.size > 64 * 1024 ||
            realpathSync(path) !== join(resolvedHome, relative(dshHome, path))) continue;
        const receipt = JSON.parse(readFileSync(path, "utf8"));
        if (receipt.schema_version !== 1 || receipt.host !== host.id || receipt.target !== target ||
            typeof receipt.activated_sha256?.["SKILL.md"] !== "string") continue;
        const hashes = hashSkillDirectory(target, { strict: true });
        if (isDeepStrictEqual(hashes, receipt.activated_sha256)) return hashes;
      } catch { /* An unreadable or stale receipt provides no ownership evidence. */ }
    }
  } catch { /* The Skill is not an owned directory under the DSH home. */ }
  return null;
}

function relocateLegacyDshSkill(dshHome, stateRoot) {
  const legacySkillDir = join(dshHome, "skills", "zy-mail");
  const hashes = installerOwnedSkill(dshHome, legacySkillDir);
  if (!hashes) return null;
  const backupRoot = join(stateRoot, "legacy-skill");
  mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
  const backupPath = join(backupRoot, `zy-mail-${randomUUID()}`);
  renameSync(legacySkillDir, backupPath);
  return { original_path: legacySkillDir, backup_path: backupPath, sha256: hashes };
}

function checkLegacyDshSkillRollback(relocated) {
  if (!relocated) return;
  if (!lstatSync(relocated.backup_path).isDirectory() ||
      !isDeepStrictEqual(hashSkillDirectory(relocated.backup_path, { strict: true }), relocated.sha256)) {
    throw new Error("The relocated DSH Skill changed before rollback");
  }
  try {
    lstatSync(relocated.original_path);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  throw new Error("The original DSH Skill path was occupied before rollback");
}

function restoreLegacyDshSkill(relocated) {
  if (!relocated) return;
  checkLegacyDshSkillRollback(relocated);
  renameSync(relocated.backup_path, relocated.original_path);
}

function backupExistingLinkOrDir(linkPath, backupDir) {
  let stat;
  try {
    stat = lstatSync(linkPath);
  } catch {
    return { existed: false };
  }
  if (stat.isSymbolicLink()) {
    return {
      existed: true,
      kind: "symlink",
      target: readlinkSync(linkPath),
    };
  }
  const copyPath = join(backupDir, "previous-node-module");
  rmSync(copyPath, { recursive: true, force: true });
  mkdirSync(backupDir, { recursive: true });
  cpSync(linkPath, copyPath, { recursive: true });
  return {
    existed: true,
    kind: "directory",
    backup_path: copyPath,
  };
}

function publishBundleLink(linkPath, bundleDir, platform) {
  mkdirSync(dirname(linkPath), { recursive: true });
  const stageLink = `${linkPath}.zymail-stage-${process.pid}-${Date.now()}`;
  rmSync(stageLink, { recursive: true, force: true });
  symlinkSync(bundleDir, stageLink, platform === "win32" ? "junction" : "dir");
  try {
    const existing = lstatSync(linkPath);
    if (existing.isDirectory() && !existing.isSymbolicLink()) {
      rmSync(linkPath, { recursive: true, force: true });
    }
  } catch {}
  replacePath(stageLink, linkPath, { platform });
}

function restoreProfileReceipt(receipt, platform = process.platform, { publishedOnly = false } = {}) {
  if (!receipt || typeof receipt !== "object") return { ok: true };
  try {
    if ((!publishedOnly || receipt.published_manifest) && typeof receipt.previous_manifest === "string") {
      writeTextAtomic(receipt.manifest_path, receipt.previous_manifest, { platform });
    }
    if ((!publishedOnly || receipt.published_patch) && receipt.previous_patch === null) {
      rmSync(receipt.patch_path, { force: true });
    } else if ((!publishedOnly || receipt.published_patch) && typeof receipt.previous_patch === "string") {
      writeTextAtomic(receipt.patch_path, receipt.previous_patch, { platform });
    }
    if (!publishedOnly || receipt.published_link) rmSync(receipt.link_path, { recursive: true, force: true });
    if ((!publishedOnly || receipt.published_link) && receipt.previous_link?.existed) {
      mkdirSync(dirname(receipt.link_path), { recursive: true });
      if (receipt.previous_link.kind === "symlink" && receipt.previous_link.target) {
        symlinkSync(
          receipt.previous_link.target,
          receipt.link_path,
          platform === "win32" ? "junction" : "dir",
        );
      } else if (receipt.previous_link.kind === "directory" && receipt.previous_link.backup_path && existsSync(receipt.previous_link.backup_path)) {
        cpSync(receipt.previous_link.backup_path, receipt.link_path, { recursive: true });
      }
    }
    if (receipt.backup_dir) rmSync(receipt.backup_dir, { recursive: true, force: true });
    return { ok: true, profile: receipt.profile };
  } catch (error) {
    return { ok: false, profile: receipt.profile, code: "DSH_PLUGIN_ROLLBACK_FAILED", message: error.message };
  }
}

function publishedProfileUnchanged(receipt) {
  try {
    if (receipt.link_publication_started && !receipt.published_link ||
        receipt.manifest_publication_started && !receipt.published_manifest ||
        receipt.patch_publication_started && !receipt.published_patch) return false;
    return (!receipt.published_manifest || digest(readFileSync(receipt.manifest_path)) === receipt.published_manifest) &&
      (!receipt.published_patch || digest(readFileSync(receipt.patch_path)) === receipt.published_patch) &&
      (!receipt.published_link || digest(readlinkSync(receipt.link_path)) === receipt.published_link);
  } catch { return false; }
}

// DSH serializes profile edits using package.json.lock and a PID record.
// Do not take over stale locks or plugin-manager child-process records.
function withProfileLocks(profiles, operation) {
  const held = [];
  try {
    for (const profile of [...profiles].sort((a, b) => a.dir.localeCompare(b.dir))) {
      const path = `${profile.manifestPath}.lock`;
      let fd;
      try { fd = openSync(path, "wx", 0o600); } catch (error) {
        if (error.code !== "EEXIST") throw error;
        const busy = new Error(`DSH_PROFILE_BUSY: DeepSeek Harness profile ${profile.name} is locked`);
        busy.code = "DSH_PROFILE_BUSY";
        throw busy;
      }
      const lock = { path, fd, identity: null, written: false };
      held.push(lock);
      lock.identity = fstatSync(fd);
      writeFileSync(fd, `${process.pid}\n`);
      lock.written = true;
    }
    for (const profile of profiles) {
      try {
        lstatSync(join(profile.dir, ".plugin-manager", "run.json"));
      } catch (error) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
      const error = new Error(`DSH_PLUGIN_MANAGER_BUSY: DeepSeek Harness profile ${profile.name} has an unresolved plugin operation`);
      error.code = "DSH_PLUGIN_MANAGER_BUSY";
      throw error;
    }
    return operation();
  } finally {
    let releaseFailed = false;
    for (const lock of held.reverse()) {
      let closed = false;
      try {
        const current = lstatSync(lock.path);
        const owned = lock.identity && current.isFile() && current.dev === lock.identity.dev && current.ino === lock.identity.ino
          && (!lock.written || readFileSync(lock.path, "utf8") === `${process.pid}\n`);
        closeSync(lock.fd);
        closed = true;
        if (!owned) throw new Error("lock identity changed");
        rmSync(lock.path);
      } catch {
        releaseFailed = true;
        if (!closed) try { closeSync(lock.fd); } catch {}
      }
    }
    if (releaseFailed) {
      const error = new Error("DSH profile lock could not be safely released; recovery is required");
      error.code = "DSH_PROFILE_LOCK_RELEASE_FAILED";
      throw error;
    }
  }
}

/**
 * Install, link, and enable `dsh-mail` across all initialized DSH profiles.
 *
 * No Skill copy is written to `<dshHome>/skills/zy-mail`: `dsh-mail` registers
 * the Skill directly from `<zyMailRoot>/skill` at runtime. Any stale legacy
 * `<dshHome>/skills/zy-mail` directory from an older Zy-Mail release is
 * relocated into `.zy-mail-backups` so it cannot shadow the bundle's Skill.
 */
export function installDshPlugin({
  home = homedir(),
  dshHome = null,
  env = null,
  zyMailRoot,
  nodePath = process.execPath,
  platform = process.platform,
  recovery = null,
  skipIfCurrent = false,
} = {}) {
  const resolvedDshHome = resolveDshHome({ home, dshHome, env });
  if (!existsSync(resolvedDshHome)) {
    return { status: "skipped", code: "DSH_NOT_FOUND", profiles: [], receipts: [] };
  }
  if (typeof zyMailRoot !== "string" || zyMailRoot.trim() === "") {
    return { status: "skipped", code: "DSH_BUNDLE_NOT_FOUND", profiles: [], receipts: [] };
  }
  const resolvedRoot = resolve(zyMailRoot);
  const bundleDir = join(resolvedRoot, "packages", "dsh-mail");
  if (!existsSync(join(bundleDir, "package.json"))) {
    return { status: "skipped", code: "DSH_BUNDLE_NOT_FOUND", profiles: [], receipts: [] };
  }

  const profiles = detectDshProfiles({ dshHome: resolvedDshHome });
  if (profiles.length === 0 && !recovery) {
    return { status: "deferred", code: "DSH_PROFILE_NOT_INITIALIZED", dsh_home: resolvedDshHome,
      bundle_path: bundleDir, zy_mail_root: resolvedRoot, profiles: [], receipts: [], relocated_legacy_skill: null };
  }
  if (skipIfCurrent && !recovery) {
    const inspection = inspectDshPlugin({
      home,
      dshHome: resolvedDshHome,
      env,
      zyMailRoot: resolvedRoot,
      expectedNodePath: nodePath,
    });
    const ownedLegacy = installerOwnedSkill(resolvedDshHome, join(resolvedDshHome, "skills", "zy-mail"));
    if (inspection.bindings_ready && !ownedLegacy) {
      return {
        status: "unchanged",
        code: "DSH_PLUGIN_CURRENT",
        host_activation: "unverified",
        dsh_home: resolvedDshHome,
        bundle_path: bundleDir,
        zy_mail_root: resolvedRoot,
        profiles: profiles.map((profile) => profile.name),
        receipts: [],
        relocated_legacy_skill: null,
      };
    }
  }
  return withProfileLocks(profiles, () => {
    const stateRoot = join(resolvedDshHome, ".zy-mail-backups", "dsh-mail");
    const recoveryResult = transactionId => {
      if (profiles.length === 0) {
        if (transactionId !== null) throw upgradeConflict();
        return { status: "deferred", code: "DSH_PROFILE_NOT_INITIALIZED", profiles: [], receipts: [] };
      }
      if (typeof transactionId !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(transactionId)) {
        throw upgradeConflict();
      }
      return { status: "installed", code: "DSH_PLUGIN_INSTALLED", host_activation: "unverified",
        profiles: profiles.map(profile => profile.name), receipts: profiles.map(profile => ({
          backup_dir: join(stateRoot, "profiles", profile.name, transactionId),
        })) };
    };
    let recoveryBinding = null;
    if (recovery) {
      let rootIdentity;
      try { rootIdentity = digest(realpathSync(resolvedRoot)); } catch { throw upgradeConflict(); }
      recoveryBinding = { input_hash: recovery.inputHash, root_identity: rootIdentity,
        dsh_home_identity: digest(resolvedDshHome), node_identity: dshNodeIdentity(nodePath),
        profiles: profiles.map(profile => profile.name) };
      if (existsSync(recovery.path)) {
        const saved = readDshUpgradeRecord(recovery.path);
        if (JSON.stringify(saved.binding) !== JSON.stringify(recoveryBinding) || saved.status !== "completed" ||
            JSON.stringify(saved.published) !== JSON.stringify(dshProfileFingerprints(profiles))) throw upgradeConflict();
        if (profiles.length && !inspectDshPlugin({ home, dshHome: resolvedDshHome, env,
          zyMailRoot: resolvedRoot, expectedNodePath: nodePath }).bindings_ready) throw upgradeConflict();
        return recoveryResult(saved.transaction_id);
      }
      if (recovery.verifyOnly) throw upgradeConflict();
      writeDshUpgradeRecord(recovery.path, { schema_version: 1, status: "pending",
        binding: recoveryBinding, original: dshProfileFingerprints(profiles) });
    }
    if (profiles.length === 0) {
      const result = recoveryResult(null);
      if (recovery) {
        if (detectDshProfiles({ dshHome: resolvedDshHome }).length) throw upgradeConflict();
        writeDshUpgradeRecord(recovery.path, { schema_version: 1, status: "completed",
          binding: recoveryBinding, published: [], transaction_id: null });
      }
      return result;
    }
    let relocatedLegacySkill = null;
    const receipts = [];
    const transactionId = randomUUID();
    try {
      for (const profile of profiles) {
        const backupDir = join(stateRoot, "profiles", profile.name, transactionId);
        mkdirSync(backupDir, { recursive: true, mode: 0o700 });
        const previousManifest = readFileSync(profile.manifestPath, "utf8");
        let manifest;
        try {
          manifest = JSON.parse(previousManifest.replace(/^\uFEFF/, ""));
          if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) throw new Error();
        } catch {
          const error = new Error(`DSH profile ${profile.name} has an invalid package.json`);
          error.code = "DSH_PROFILE_INVALID";
          throw error;
        }
        const previousPatch = existsSync(profile.patchPath)
          ? readFileSync(profile.patchPath, "utf8").replace(/^\uFEFF/, "")
          : null;
        const previousLink = backupExistingLinkOrDir(profile.linkPath, backupDir);
        const receipt = {
          profile: profile.name,
          profile_dir: profile.dir,
          manifest_path: profile.manifestPath,
          patch_path: profile.patchPath,
          link_path: profile.linkPath,
          backup_dir: backupDir,
          previous_manifest: previousManifest,
          previous_patch: previousPatch,
          previous_link: previousLink,
        };
        writeTextAtomic(join(backupDir, "receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`, { platform });
        receipts.push(receipt);

        receipt.link_publication_started = true;
        publishBundleLink(profile.linkPath, bundleDir, platform);
        receipt.published_link = digest(readlinkSync(profile.linkPath));

        const nextDependencies = {
          ...(typeof manifest.dependencies === "object" && manifest.dependencies !== null ? manifest.dependencies : {}),
          "dsh-mail": `link:${bundleDir}`,
        };
        const existingBundles = Array.isArray(manifest.dsh?.profile?.bundles)
          ? manifest.dsh.profile.bundles.filter((item) => typeof item === "string")
          : [];
        const nextBundles = existingBundles.includes("dsh-mail")
          ? existingBundles
          : [...existingBundles, "dsh-mail"];
        const nextManifest = {
          ...manifest,
          dependencies: nextDependencies,
          dsh: {
            ...(typeof manifest.dsh === "object" && manifest.dsh !== null ? manifest.dsh : {}),
            profile: {
              ...(typeof manifest.dsh?.profile === "object" && manifest.dsh?.profile !== null ? manifest.dsh.profile : {}),
              bundles: nextBundles,
            },
          },
        };
        receipt.manifest_publication_started = true;
        writeTextAtomic(profile.manifestPath, `${JSON.stringify(nextManifest, null, 2)}\n`, { platform });
        receipt.published_manifest = digest(`${JSON.stringify(nextManifest, null, 2)}\n`);

        const nextPatch = updateCordisPatchContent(previousPatch ?? "", {
          zyMailRoot: resolvedRoot,
          nodePath,
          enabled: dshMailPatchEnabled(previousPatch) !== false,
        });
        receipt.patch_publication_started = true;
        writeTextAtomic(profile.patchPath, nextPatch, { platform });
        receipt.published_patch = digest(nextPatch);
      }
      const inspection = inspectDshPlugin({ home, dshHome: resolvedDshHome, env, zyMailRoot: resolvedRoot,
        expectedNodePath: nodePath });
      if (!inspection.bindings_ready) {
        const error = new Error("DSH profile bindings did not pass verification");
        error.code = "DSH_PLUGIN_VERIFY_FAILED";
        throw error;
      }
      if (!recovery && inspection.ready) relocatedLegacySkill = relocateLegacyDshSkill(resolvedDshHome, stateRoot);
    } catch (error) {
      let rollbackOk = true;
      for (const receipt of [...receipts].reverse()) {
        if (!publishedProfileUnchanged(receipt) || !restoreProfileReceipt(receipt, platform, { publishedOnly: true }).ok) {
          rollbackOk = false;
        }
      }
      if (!rollbackOk) {
        const conflict = new Error("DSH profile changed during installation; recovery evidence was retained");
        conflict.code = "DSH_PLUGIN_ROLLBACK_CONFLICT";
        throw conflict;
      }
      throw error;
    }

    const result = {
      status: "installed",
      code: "DSH_PLUGIN_INSTALLED",
      host_activation: "unverified",
      dsh_home: resolvedDshHome,
      bundle_path: bundleDir,
      zy_mail_root: resolvedRoot,
      profiles: profiles.map((profile) => profile.name),
      receipts,
      relocated_legacy_skill: relocatedLegacySkill,
    };
    if (recovery) {
      writeDshUpgradeRecord(recovery.path, { schema_version: 1, status: "completed",
        binding: recoveryBinding, published: dshProfileFingerprints(profiles), transaction_id: transactionId });
      return recoveryResult(transactionId);
    }
    return result;
  });
}

export function rollbackDshPlugin({ dshPlugin, platform = process.platform } = {}) {
  if (!dshPlugin || typeof dshPlugin !== "object") return { ok: true, results: [] };
  const receipts = Array.isArray(dshPlugin.receipts) ? dshPlugin.receipts : [];
  if (receipts.some(receipt => typeof receipt?.profile !== "string" ||
      typeof receipt.profile_dir !== "string" || typeof receipt.manifest_path !== "string")) {
    return { ok: false, results: [{ ok: false, code: "DSH_PLUGIN_ROLLBACK_REQUIRES_COORDINATOR" }] };
  }
  const profiles = receipts.map((receipt) => ({ name: receipt.profile, dir: receipt.profile_dir,
    manifestPath: receipt.manifest_path })).sort((a, b) => a.dir.localeCompare(b.dir));
  try {
    return withProfileLocks(profiles, () => {
      for (const receipt of receipts) {
        try {
          if (typeof receipt.published_manifest !== "string" || typeof receipt.published_patch !== "string"
            || typeof receipt.published_link !== "string" || !publishedProfileUnchanged(receipt)) throw new Error("changed");
        } catch {
          return { ok: false, results: [{ ok: false, profile: receipt.profile, code: "DSH_PLUGIN_ROLLBACK_CONFLICT" }] };
        }
      }
      try {
        checkLegacyDshSkillRollback(dshPlugin.relocated_legacy_skill);
      } catch (error) {
        return { ok: false, results: [{ ok: false, profile: "legacy-skill", code: "DSH_LEGACY_SKILL_ROLLBACK_FAILED", message: error.message }] };
      }
      const results = [...receipts].reverse().map((receipt) => restoreProfileReceipt(receipt, platform));
      if (dshPlugin.relocated_legacy_skill) {
        try {
          restoreLegacyDshSkill(dshPlugin.relocated_legacy_skill);
        } catch (error) {
          results.push({ ok: false, profile: "legacy-skill", code: "DSH_LEGACY_SKILL_ROLLBACK_FAILED", message: error.message });
        }
      }
      return { ok: results.every((item) => item.ok === true), results };
    });
  } catch (error) {
    return { ok: false, results: [{ ok: false, code: "DSH_PLUGIN_ROLLBACK_CONFLICT", message: error.message }] };
  }
}

export function finalizeDshPlugin({ dshPlugin } = {}) {
  if (!dshPlugin || typeof dshPlugin !== "object") return { ok: true };
  for (const receipt of Array.isArray(dshPlugin.receipts) ? dshPlugin.receipts : []) {
    if (receipt?.backup_dir) {
      try { rmSync(receipt.backup_dir, { recursive: true, force: true }); } catch {}
      let current = dirname(receipt.backup_dir);
      for (let depth = 0; depth < 3; depth += 1) {
        try { rmdirSync(current); } catch { break; }
        const parent = dirname(current);
        if (parent === current) break;
        current = parent;
      }
    }
  }
  return { ok: true };
}

/**
 * Inspect whether `dsh-mail` is linked and enabled in initialized DSH profiles.
 */
export function inspectDshPlugin({
  home = homedir(),
  dshHome = null,
  env = null,
  zyMailRoot = null,
  expectedNodePath = null,
} = {}) {
  const resolvedDshHome = resolveDshHome({ home, dshHome, env });
  if (!existsSync(resolvedDshHome)) {
    return { detected: false, ready: false, status: "not_found", profiles: [] };
  }
  const profiles = detectDshProfiles({ dshHome: resolvedDshHome });
  if (profiles.length === 0) {
    return { detected: true, ready: false, status: "profile_not_initialized", profiles: [] };
  }
  const effectiveEnv = env ?? (home === homedir() ? process.env : {});
  const install = installPaths({ home, xdgDataHome: effectiveEnv.XDG_DATA_HOME,
    localAppData: effectiveEnv.LOCALAPPDATA, appData: effectiveEnv.APPDATA });
  const root = resolve(zyMailRoot || join(install.currentLink, "node_modules", "zymail"));
  const bundle = join(root, "packages", "dsh-mail");
  const sameTarget = (left, right) => {
    try { return realpathSync(left) === realpathSync(right); } catch { return false; }
  };
  let runtimeOk = false;
  try {
    const product = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const plugin = JSON.parse(readFileSync(join(bundle, "package.json"), "utf8"));
    // DEC-2: the public npm name is dsh-coremail while the host plugin id, the
    // link key and the bundle directory stay dsh-mail. Accept both names here so
    // an already installed older runtime still verifies during an upgrade.
    const bundleNames = new Set(["dsh-coremail", "dsh-mail"]);
    runtimeOk = product.name === "zymail" && typeof product.version === "string" && product.version !== ""
      && bundleNames.has(plugin.name) && plugin.version === product.version
      && existsSync(join(root, "bin", "zy-mail.js")) && existsSync(join(root, "skill", "SKILL.md"));
  } catch {}
  const inspected = profiles.map((profile) => {
    let manifestOk = false;
    let linkOk = false;
    let patchEnabled = null;
    let patchRootOk = false;
    let nodeOk = null;
    let nodeMatchesExpected = expectedNodePath ? false : null;
    try {
      const manifest = JSON.parse(readFileSync(profile.manifestPath, "utf8").replace(/^\uFEFF/, ""));
      manifestOk = Array.isArray(manifest?.dsh?.profile?.bundles)
        && manifest.dsh.profile.bundles.includes("dsh-mail")
        && typeof manifest?.dependencies?.["dsh-mail"] === "string"
        && manifest.dependencies["dsh-mail"].startsWith("link:")
        && sameTarget(resolve(profile.dir, manifest.dependencies["dsh-mail"].slice(5)), bundle);
    } catch {}
    try {
      linkOk = sameTarget(profile.linkPath, bundle);
    } catch {}
    try {
      if (existsSync(profile.patchPath)) {
        const patch = readFileSync(profile.patchPath, "utf8").replace(/^\uFEFF/, "");
        patchEnabled = dshMailPatchEnabled(patch);
        const { matchingBlocks } = findDshMailOverrideBlocks(patch.replace(/\r\n/gu, "\n").split("\n"));
        const block = matchingBlocks.at(-1)?.blockLines.join("\n") ?? "";
        const roots = [...block.matchAll(/^\s*zyMailRoot\s*:\s*(.*?)\s*$/gmu)];
        if (roots.length === 1 && roots[0][1]) {
          let configuredRoot;
          try { configuredRoot = JSON.parse(roots[0][1]); } catch { configuredRoot = roots[0][1].replace(/^'|'$/gu, ""); }
          patchRootOk = typeof configuredRoot === "string" && sameTarget(configuredRoot, root);
        }
        const nodeMatches = [...block.matchAll(/^\s*nodePath\s*:\s*(.*?)\s*$/gmu)];
        if (nodeMatches.length) {
          let configuredNode;
          if (nodeMatches.length === 1 && nodeMatches[0][1]) {
            try { configuredNode = JSON.parse(nodeMatches[0][1]); }
            catch { configuredNode = nodeMatches[0][1].replace(/^'|'$/gu, ""); }
          }
          nodeOk = false;
          if (typeof configuredNode === "string" && isAbsolute(configuredNode)) {
            try {
              accessSync(configuredNode, process.platform === "win32" ? constants.F_OK : constants.X_OK);
              nodeOk = statSync(configuredNode).isFile();
            } catch {}
            if (expectedNodePath) nodeMatchesExpected = sameTarget(configuredNode, expectedNodePath);
          }
        }
      }
    } catch {}
    const bindingsReady = runtimeOk && manifestOk && linkOk && patchEnabled !== null &&
      patchRootOk && nodeOk !== false && nodeMatchesExpected !== false;
    return {
      profile: profile.name,
      ready: bindingsReady && patchEnabled,
      bindings_ready: bindingsReady,
      manifest_ok: manifestOk,
      link_ok: linkOk,
      enabled: patchEnabled === true,
      runtime_ok: runtimeOk,
      root_ok: patchRootOk,
      node_ok: nodeOk,
      node_matches_expected: nodeMatchesExpected,
    };
  });
  const ready = inspected.every((item) => item.ready);
  return {
    detected: true,
    ready,
    bindings_ready: inspected.every((item) => item.bindings_ready),
    status: ready ? "ready" : "needs_action",
    profiles: inspected,
  };
}
