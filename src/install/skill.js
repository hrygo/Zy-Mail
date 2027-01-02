import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { detectSkillHosts } from "../platform/skills/hosts.js";
import {
  finalizeDshPlugin,
  installDshPlugin,
  rollbackDshPlugin,
} from "../platform/skills/dsh-plugin.js";
import { validateSkillBundle } from "../skill/validator.js";
import { hashSourceValue, upgradeError } from "../upgrade/catalog.js";
import { assertManagedPath } from "../upgrade/input.js";
import { installUpgradeSkill } from "./upgrade-skill.js";
import {
  finalizeSkillBundle,
  installSkillBundle,
  rollbackSkillBundle,
  skillBundleMatches,
} from "../platform/skills/installer.js";

const SUPPORTED_PLATFORMS = new Set(["darwin", "linux", "win32"]);

/**
 * Hash manifest for a bundle that is not the one this run was invoked with.
 *
 * The caller's manifest describes one bundle; reusing it for another profile's
 * bundle would report every file as changed. The foreign bundle is hashed from
 * its own verified contents instead.
 */
function manifestForBundle(bundlePath, profile) {
  try {
    const hashes = validateSkillBundle(bundlePath, null, { profile }).sha256;
    return { files: Object.entries(hashes).map(([path, sha256]) => ({ path, sha256 })) };
  } catch {
    return null;
  }
}

/**
 * Install independent copies for each recognized Agent host.
 *
 * `validate` defaults to false only for the historical programmatic helper,
 * whose callers may provide a minimal test bundle. The release installer
 * passes true and always validates the distributed Skill before activation.
 */
export function installAgentSkill({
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
  onlyHosts = null,
  ensureHostParents = false,
  registerCanonicalWhenEmpty = false,
  upgrade = null,
  skipUnchanged = false,
} = {}) {
  if (!SUPPORTED_PLATFORMS.has(platform)) {
    throw new Error(`SKILL_INSTALL_UNSUPPORTED: unsupported platform ${platform}`);
  }
  if (!sourceDir) throw new Error("SKILL_INSTALL_FAILED: bundled skill is missing");
  if (profile !== "cli") {
    // One entry, one profile. Refusing here keeps a caller from half-installing
    // a Skill whose commands this product no longer ships.
    const error = new Error(`this product distributes only the cli profile, received ${String(profile)}`);
    error.code = "SKILL_PROFILE_UNSUPPORTED";
    throw error;
  }

  const discovery = { home, dshHome, env, platform, ensureHostParents, onlyHosts };
  let detected = detectSkillHosts(discovery);
  if (registerCanonicalWhenEmpty && detected.length === 0) {
    detected = detectSkillHosts({ home, dshHome, env, platform, includeCoreDefaults: true }).filter(({ id }) => id === "agents");
  }
  const selected = Array.isArray(onlyHosts) && onlyHosts.length > 0
    ? detected.filter((host) => onlyHosts.includes(host.id))
    : detected;
  // A bundle-served host is detected and reported, never written: its own
  // bundle registers the Skill at runtime from the installed product, so a copy
  // here would be a second version of the same instructions.
  const hosts = selected.filter((host) => host.deployable !== false);
  const bundleServed = selected
    .filter((host) => host.deployable === false)
    .map((host) => ({
      host: host.id,
      code: "SKILL_SERVED_BY_BUNDLE",
      reason: `${host.id} receives its Skill from the ${host.servedBy} bundle at runtime; the installer writes no copy`,
    }));
  const runDshPluginInstall = (recovery = null) => {
    if (upgrade?.verify_only && !recovery) return null;
    if (!bundleServed.some((item) => item.host === "dsh")) return null;
    const candidateRoot = zyMailRoot || dirname(resolve(sourceDir));
    if (!existsSync(join(candidateRoot, "packages", "dsh-mail", "package.json"))) return null;
    const dshResult = installDshPlugin({
      home,
      dshHome,
      env,
      zyMailRoot: candidateRoot,
      nodePath,
      platform,
      recovery,
      skipIfCurrent: !recovery && skipUnchanged,
    });
    return ["installed", "deferred", "unchanged"].includes(dshResult.status) ? dshResult : null;
  };
  if (upgrade) {
    // The upgrade journal seals one profile, one source and one host list. Every
    // host table entry now declares the cli profile, so `hosts` is already the
    // complete set and nothing is deferred to a second transaction.
    const candidateRoot = zyMailRoot || dirname(resolve(sourceDir));
    const hasDshHost = bundleServed.some((item) => item.host === "dsh");
    if (hasDshHost && !existsSync(join(candidateRoot, "packages", "dsh-mail", "package.json"))) {
      throw upgradeError("UPGRADE_SKILL_CONFLICT", "DSH plugin bundle is missing from the target runtime");
    }
    const result = installUpgradeSkill({ sourceDir, home, platform, manifest, validate, profile,
      replaceProfile, hosts, upgrade });
    let dshPlugin = null;
    if (hasDshHost) {
      const intentPath = join(upgrade.input.job_root, "dsh-intent.json");
      assertManagedPath(upgrade.input.paths.home, intentPath, { regularFile: true });
      dshPlugin = runDshPluginInstall({ path: intentPath, inputHash: hashSourceValue(upgrade.input),
        verifyOnly: upgrade.verify_only === true });
      if (!dshPlugin) throw upgradeError("UPGRADE_SKILL_CONFLICT", "DSH plugin binding could not be verified");
    }
    return {
      ...result,
      skipped: [...(result.skipped ?? []), ...bundleServed],
      ...(dshPlugin ? { dsh_plugin: dshPlugin } : {}),
    };
  }
  if (!hosts.length) {
    const dshPlugin = runDshPluginInstall();
    return {
      status: "skipped",
      code: bundleServed.length > 0 ? "SKILL_SERVED_BY_BUNDLE" : "SKILL_HOST_NOT_FOUND",
      hosts: [],
      targets: [],
      skipped: bundleServed,
      ...(dshPlugin ? { dsh_plugin: dshPlugin } : {}),
    };
  }

  const planned = hosts.map((host) => ({ host, bundlePath: sourceDir, profile }));
  if (!planned.length) {
    const dshPlugin = runDshPluginInstall();
    return {
      status: "skipped",
      code: "SKILL_HOST_NOT_FOUND",
      entry_profile: profile,
      hosts: [],
      targets: [],
      skipped: bundleServed,
      ...(dshPlugin ? { dsh_plugin: dshPlugin } : {}),
    };
  }

  const installed = [];
  const unchanged = [];
  let dshPlugin = null;
  try {
    for (const item of planned) {
      if (skipUnchanged && skillBundleMatches({
        host: item.host,
        bundlePath: item.bundlePath,
        profile: item.profile,
      })) {
        unchanged.push(item.host.id);
        continue;
      }
      installed.push(installSkillBundle({
        host: item.host,
        bundlePath: item.bundlePath,
        manifest: item.manifest ?? manifest,
        validate,
        platform,
        profile: item.profile,
        replaceProfile,
      }));
    }
    dshPlugin = runDshPluginInstall();
  } catch (error) {
    for (const item of installed.reverse()) {
      const matchedHost = hosts.find((host) => host.path === item.receipt?.target)
        ?? hosts.find((host) => host.id === item.host);
      try { rollbackSkillBundle({ host: matchedHost, receipt: item.receipt, platform }); } catch {}
    }
    throw error;
  }

  if (installed.length === 0) {
    return {
      status: "unchanged",
      code: "SKILL_ALREADY_CURRENT",
      entry_profile: profile,
      profiles: planned.map((item) => item.profile),
      hosts: [],
      canonical: hosts.find((host) => host.id === "agents")?.path || null,
      targets: [],
      allTargets: hosts.map((host) => host.path),
      receipts: [],
      relocated_legacy: [],
      unchanged,
      skipped: bundleServed,
      ...(dshPlugin ? { dsh_plugin: dshPlugin } : {}),
    };
  }

  return {
    status: "installed",
    entry_profile: profile,
    profiles: planned.map((item) => item.profile),
    hosts: installed.map((item) => item.host),
    canonical: hosts.find((host) => host.id === "agents")?.path || null,
    targets: installed.map((item) => item.receipt?.target ?? hosts.find((h) => h.id === item.host)?.path),
    allTargets: hosts.map((host) => host.path),
    receipts: installed.map((item) => item.receipt),
    relocated_legacy: installed.flatMap((item) => item.relocated_legacy || []),
    ...(unchanged.length ? { unchanged } : {}),
    skipped: bundleServed,
    ...(dshPlugin ? { dsh_plugin: dshPlugin } : {}),
  };
}

export function rollbackAgentSkill({
  skill,
  platform = process.platform,
  lockTimeoutMs,
  staleLockMs,
} = {}) {
  const hosts = Array.isArray(skill?.hosts) ? skill.hosts : [];
  const receipts = Array.isArray(skill?.receipts) ? skill.receipts : [];
  const targets = Array.isArray(skill?.targets) ? skill.targets : [];
  const lockOpts = {
    ...(lockTimeoutMs !== undefined ? { lockTimeoutMs } : {}),
    ...(staleLockMs !== undefined ? { staleLockMs } : {}),
  };
  const results = receipts.map((receipt, index) => {
    const candidate = hosts[index];
    const host = candidate && typeof candidate === "object"
      ? candidate
      : { id: candidate || receipt?.host || "unknown", path: receipt?.target || targets[index] };
    try {
      return rollbackSkillBundle({ host, receipt, platform, ...lockOpts });
    } catch (error) {
      return {
        ok: false,
        host: host?.id || "unknown",
        target: host?.path || receipt?.target || null,
        code: error?.code || "SKILL_ROLLBACK_FAILED",
        error: error?.message || String(error),
      };
    }
  });
  let dshRollback = { ok: true, results: [] };
  if (skill?.dsh_plugin) {
    try {
      dshRollback = rollbackDshPlugin({ dshPlugin: skill.dsh_plugin, platform });
    } catch (error) {
      dshRollback = {
        ok: false,
        results: [{ ok: false, profile: "dsh", code: error?.code || "DSH_ROLLBACK_FAILED", error: error?.message }],
      };
    }
  }
  const combinedResults = [
    ...results,
    ...dshRollback.results.map((item) => ({ ...item, host: `dsh:${item.profile}` })),
  ];
  return { ok: combinedResults.every((result) => result.ok === true), results: combinedResults };
}

/** Commit a successful multi-host Skill installation and discard rollback copies. */
export function finalizeAgentSkill({ skill, lockTimeoutMs, staleLockMs } = {}) {
  const hosts = Array.isArray(skill?.hosts) ? skill.hosts : [];
  const receipts = Array.isArray(skill?.receipts) ? skill.receipts : [];
  const targets = Array.isArray(skill?.targets) ? skill.targets : [];
  const lockOpts = {
    ...(lockTimeoutMs !== undefined ? { lockTimeoutMs } : {}),
    ...(staleLockMs !== undefined ? { staleLockMs } : {}),
  };
  const results = receipts.map((receipt, index) => {
    const candidate = hosts[index];
    const host = candidate && typeof candidate === "object"
      ? candidate
      : { id: candidate || receipt?.host || "unknown", path: receipt?.target || targets[index] };
    try {
      return finalizeSkillBundle({ host, receipt, ...lockOpts });
    } catch (error) {
      return {
        ok: false,
        host: host?.id || "unknown",
        target: host?.path || receipt?.target || null,
        code: error?.code || "SKILL_FINALIZE_FAILED",
        error: error?.message || String(error),
      };
    }
  });
  if (skill?.dsh_plugin) {
    try { finalizeDshPlugin({ dshPlugin: skill.dsh_plugin }); } catch { /* best-effort finalize */ }
  }
  return { ok: results.every((result) => result.ok === true), results };
}
