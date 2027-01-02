import { homedir } from "node:os";
import { join, normalize } from "node:path";
import { existsSync } from "node:fs";

import { resolveDshHome } from "./dsh-plugin.js";

/**
 * Recognized Skill hosts, and the entry profile each one must receive.
 *
 * Every host reaches Zy-Mail through the CLI, so every host takes the CLI
 * profile. The profile stays a property of the host rather than of the install
 * run: a machine with several hosts must give each one the profile it can
 * actually use, and a host that needs a different entry gets skipped and
 * reported instead of silently receiving instructions for tools it lacks.
 *
 * DSH is the one host the installer does not write for. Its `dsh-mail` bundle
 * registers the Skill at runtime from the installed product's own `skill/`
 * directory, so a deployed copy would be a second set of the same instructions
 * with no mechanism keeping the two equal — and the copy would describe
 * whichever version last ran the installer. `servedBy: "bundle"` says this
 * explicitly: the host is still detected and reported, just not deployed.
 */
const HOSTS = Object.freeze([
  ["agents", ".agents", "cli"],
  ["codex", ".codex", "cli"],
  ["claude", ".claude", "cli"],
  ["hermes", ".hermes", "cli"],
  ["openclaw", ".openclaw", "cli"],
  ["workbuddy", ".workbuddy", "cli"],
  ["codebuddy", ".codebuddy", "cli"],
  ["antigravity", ".gemini/antigravity", "cli"],
  ["opencode", ".config/opencode", "cli"],
  ["dsh", ".dsh", "cli", "bundle"],
]);

const HOST_BY_ID = new Map(HOSTS.map((entry) => [entry[0], entry]));

/**
 * Which hosts the installer must not write, and why.
 *
 * `bundle` means a companion bundle publishes the Skill itself; the installer
 * would only duplicate it.
 */
export const BUNDLE_SERVED = "bundle";

/** Entry profile a host's installed Skill must carry. */
export function hostEntryProfile(id) {
  const host = HOST_BY_ID.get(id);
  return host ? host[2] : "cli";
}

function effectiveEnvValue(env, key, home) {
  if (env && typeof env[key] === "string" && env[key].trim() !== "") {
    return env[key].trim();
  }
  if (env === null && home === homedir() && typeof process.env[key] === "string" && process.env[key].trim() !== "") {
    return process.env[key].trim();
  }
  return null;
}

function canonicalPathKey(targetPath, platform) {
  const normalized = normalize(targetPath).replace(/[\\/]+$/u, "") || normalize(targetPath);
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

function expandHostCandidates({ entry, home, resolvedDshHome, env, exists, platform }) {
  const [id, directory, profile, servedBy = null] = entry;
  if (id === "dsh") {
    return [{ id, parent: resolvedDshHome, profile, servedBy, ensureAllowed: false }];
  }
  if (id === "opencode") {
    const xdgConfigHome = effectiveEnvValue(env, "XDG_CONFIG_HOME", home);
    const appData = effectiveEnvValue(env, "APPDATA", home);
    const primaryParent = xdgConfigHome
      ? join(xdgConfigHome, "opencode")
      : (platform === "win32" && appData
        ? join(appData, "opencode")
        : join(home, ".config", "opencode"));
    const candidates = [{ id, parent: primaryParent, profile, servedBy, ensureAllowed: true }];
    if (platform === "win32") {
      const secondaryParent = join(home, ".config", "opencode");
      if (
        canonicalPathKey(secondaryParent, platform) !== canonicalPathKey(primaryParent, platform)
        && exists(secondaryParent)
      ) {
        candidates.push({ id, parent: secondaryParent, profile, servedBy, ensureAllowed: false });
      }
    }
    return candidates;
  }
  return [{
    id,
    parent: join(home, ...directory.split("/")),
    profile,
    servedBy,
    ensureAllowed: true,
  }];
}

/**
 * Discover recognized hosts whose parent directory exists (or is explicitly
 * targeted with `ensureHostParents: true`).
 *
 * `dshHome` mirrors `$DSH_HOME`: a relocated DSH install must not receive a
 * Skill copy in the default location it will never read.
 */
export function detectSkillHosts({
  home = homedir(),
  dshHome = null,
  env = null,
  exists = existsSync,
  includeCoreDefaults = false,
  platform = process.platform,
  ensureHostParents = false,
  onlyHosts = null,
} = {}) {
  const resolvedDshHome = resolveDshHome({ home, dshHome, env });
  const hasOnlyHosts = Array.isArray(onlyHosts) && onlyHosts.length > 0;
  const onlyHostSet = hasOnlyHosts ? new Set(onlyHosts) : null;

  const orderedEntries = hasOnlyHosts
    ? [...onlyHostSet].map((id) => HOST_BY_ID.get(id)).filter(Boolean)
    : HOSTS;

  const seenPaths = new Set();
  const discovered = [];

  for (const entry of orderedEntries) {
    const candidates = expandHostCandidates({
      entry,
      home,
      resolvedDshHome,
      env,
      exists,
      platform,
    });
    for (const candidate of candidates) {
      const shouldEnsure = ensureHostParents === true
        && candidate.ensureAllowed
        && (!onlyHostSet || onlyHostSet.has(candidate.id));
      const isCoreDefault = includeCoreDefaults && ["agents", "codex", "claude"].includes(candidate.id);
      if (!shouldEnsure && !isCoreDefault && !exists(candidate.parent)) {
        continue;
      }
      const path = join(candidate.parent, "skills", "zy-mail");
      const key = canonicalPathKey(path, platform);
      if (seenPaths.has(key)) continue;
      seenPaths.add(key);
      discovered.push({
        id: candidate.id,
        parent: candidate.parent,
        path,
        profile: candidate.profile,
        servedBy: candidate.servedBy,
        deployable: candidate.servedBy !== BUNDLE_SERVED,
      });
    }
  }

  return discovered;
}

export const SUPPORTED_SKILL_HOSTS = HOSTS.map(([id]) => id);
