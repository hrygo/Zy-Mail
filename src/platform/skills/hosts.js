import { homedir } from "node:os";
import { join } from "node:path";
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
  ["dsh", ".dsh", "cli", "bundle"],
]);

/**
 * Which hosts the installer must not write, and why.
 *
 * `bundle` means a companion bundle publishes the Skill itself; the installer
 * would only duplicate it.
 */
export const BUNDLE_SERVED = "bundle";

/** Entry profile a host's installed Skill must carry. */
export function hostEntryProfile(id) {
  const host = HOSTS.find(([hostId]) => hostId === id);
  return host ? host[2] : "cli";
}

/**
 * Discover only recognized hosts whose parent directory already exists.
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
} = {}) {
  const resolvedDshHome = resolveDshHome({ home, dshHome, env });
  return HOSTS
    .filter(([id]) => includeCoreDefaults && ["agents", "codex", "claude"].includes(id)
      ? true
      : exists(id === "dsh" ? resolvedDshHome : join(home, HOSTS.find(([hostId]) => hostId === id)[1])))
    .map(([id, directory, profile, servedBy = null]) => ({
      id,
      parent: id === "dsh" ? resolvedDshHome : join(home, directory),
      path: join(id === "dsh" ? resolvedDshHome : join(home, directory), "skills", "zy-mail"),
      profile,
      servedBy,
      deployable: servedBy !== BUNDLE_SERVED,
    }));
}

export const SUPPORTED_SKILL_HOSTS = HOSTS.map(([id]) => id);
