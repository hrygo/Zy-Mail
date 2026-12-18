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
} = {}) {
  if (profile !== "cli") {
    throw new EntryConvergenceError(
      "ENTRY_PROFILE_INVALID",
      `this product installs only the cli profile, received ${String(profile)}`,
    );
  }

  const detected = detectSkillHosts({ home, dshHome, env });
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
    });
    // A skipped install has nothing to commit unless it installed the DSH plugin,
    // and finalizing an empty batch would claim a transaction that never started.
    if (skill.status === "installed" || skill.dsh_plugin?.status === "installed") {
      finalizeAgentSkill({ skill });
    }
  } catch (error) {
    if (skill) {
      try { rollbackAgentSkill({ skill }); } catch { /* already unwound by installAgentSkill */ }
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
    skipped: skill.skipped ?? [],
    ...(skill.dsh_plugin ? { dsh_plugin: skill.dsh_plugin } : {}),
  });
}
