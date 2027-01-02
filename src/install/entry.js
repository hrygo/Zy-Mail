import { lstatSync, readdirSync, rmdirSync } from "node:fs";
import { join } from "node:path";

import { detectSkillHosts } from "../platform/skills/hosts.js";
import { finalizeAgentSkill, installAgentSkill, rollbackAgentSkill } from "./skill.js";
import { sanitizeInstallOutput } from "./result.js";

/**
 * Converge every recognized host onto the one entry this product has: the CLI.
 *
 * The install writes the Skill and nothing else. The CLI needs no registration —
 * `zy-mail` on PATH is the whole integration — so what used to be a two-part
 * transaction (Skill plus a host MCP registration, unwound together) is now a
 * single write. That is why this module is a thin wrapper instead of a state
 * machine: there is no second half left to keep in step.
 *
 * Nothing here falls back. A host whose Skill cannot be written is rolled back
 * and reported; a host that receives its Skill from a bundle at runtime is
 * reported as skipped rather than handed a second copy of the same
 * instructions.
 */

export class EntryConvergenceError extends Error {
  constructor(code, message, detail = null) {
    super(message);
    this.name = "EntryConvergenceError";
    this.code = code;
    this.detail = detail;
  }
}

function hostId(host) {
  return typeof host === "string" ? host : host?.id;
}

export async function convergeAgentEntry({
  sourceDir,
  home,
  dshHome = null,
  env = null,
  zyMailRoot = null,
  nodePath = process.execPath,
  platform = process.platform,
  manifest = null,
  validate = false,
  profile = "cli",
  replaceProfile = false,
  skipUnchanged = false,
} = {}) {
  if (profile !== "cli") {
    throw new EntryConvergenceError(
      "ENTRY_PROFILE_INVALID",
      `this product installs only the cli profile, received ${String(profile)}`,
    );
  }

  const detected = detectSkillHosts({ home, dshHome, env, platform });
  if (!detected.length) {
    return { status: "skipped", code: "SKILL_HOST_NOT_FOUND", entry_profile: profile, hosts: [], targets: [] };
  }

  let skill = null;
  try {
    skill = installAgentSkill({
      sourceDir,
      home,
      dshHome,
      env,
      zyMailRoot,
      nodePath,
      platform,
      manifest,
      validate,
      profile,
      replaceProfile,
      skipUnchanged,
    });
    // A skipped install has nothing to commit unless it installed the DSH plugin,
    // and finalizing an empty batch would claim a transaction that never started.
    if (skill.status === "installed" || skill.dsh_plugin?.status === "installed") {
      finalizeAgentSkill({ skill });
    }
  } catch (error) {
    if (skill) {
      try { rollbackAgentSkill({ skill, platform }); } catch { /* already unwound by installAgentSkill */ }
    }
    throw new EntryConvergenceError(
      error?.code || "ENTRY_CONVERGENCE_FAILED",
      String(error?.message || error),
      { stage: "skill", detected: detected.map(hostId) },
    );
  }

  return sanitizeInstallOutput({
    status: skill.status,
    ...(skill.code ? { code: skill.code } : {}),
    entry_profile: profile,
    hosts: skill.hosts ?? [],
    targets: skill.targets ?? [],
    receipts: skill.receipts ?? [],
    relocated_legacy: skill.relocated_legacy ?? [],
    ...(skill.unchanged?.length ? { unchanged: skill.unchanged } : {}),
    skipped: skill.skipped ?? [],
    ...(skill.dsh_plugin ? { dsh_plugin: skill.dsh_plugin } : {}),
  });
}

/**
 * Remove only empty, installer-owned `upgrade-<job>` transaction directories.
 *
 * Historical upgrades moved the staged and original Skill directories out of
 * these roots but could leave the empty parent behind. Startup convergence
 * sweeps those empty shells. Anything non-empty, symlinked, or unrecognized is
 * retained verbatim as recovery evidence.
 */
export function cleanupEmptyUpgradeBackups({ home, dshHome = null, env = null, platform = process.platform } = {}) {
  const removed = [];
  const retained = [];
  for (const host of detectSkillHosts({ home, dshHome, env, platform })) {
    if (host.deployable === false) continue;
    const stateRoot = join(host.parent, ".zy-mail-backups", "zy-mail");
    let entries;
    try { entries = readdirSync(stateRoot, { withFileTypes: true }); } catch (error) {
      if (error.code === "ENOENT") continue;
      retained.push(stateRoot);
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^upgrade-[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(entry.name)) continue;
      const candidate = join(stateRoot, entry.name);
      try {
        if (!lstatSync(candidate).isDirectory()) continue;
      } catch {
        continue;
      }
      // Empty known child directories are safe to peel first; a populated
      // child or any unrecognized entry makes the final rmdir fail and retain it.
      for (const child of ["original", "staged"]) {
        try { rmdirSync(join(candidate, child)); } catch { /* absent or not empty */ }
      }
      try {
        rmdirSync(candidate);
        removed.push(candidate);
      } catch {
        retained.push(candidate);
      }
    }
  }
  return { removed, retained };
}
