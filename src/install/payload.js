import { accessSync, constants as fsConstants, existsSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

import { childEnvWithNodePath, safeSpawnSync } from "./process.js";
import { inspectOfflinePackage, installOfflinePackage } from "./offline.js";
import { withInstallLock } from "./lock.js";
import { activateVersion, installRuntime, runtimeEntry } from "./runtime.js";
import { writeCliWrapper } from "./wrapper.js";
import { ensureCliPath } from "./path-integration.js";

const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const REQUIRED_FILES = Object.freeze([
  "webui/dist/index.html",
  "bin/zy-mail.js",
  "skill/SKILL.md",
]);

function failure(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

/**
 * Provision the organization profile that ships inside the product tree.
 *
 * `webui start` and `login` refuse to run with `PROFILE_UNAVAILABLE` until
 * `~/.zymail/policies` holds a profile, so a runtime that installs without one
 * is a runtime the user cannot start. Desktop release bundles carry `policies/`
 * in the product root and the payload installer reads it; the payload installer
 * has to do the same, otherwise the marketplace path installs successfully and
 * then dead-ends on the first action.
 *
 * The step is best effort: an older bundle has no `policies/`, and a policy
 * that cannot be provisioned must not fail an otherwise complete install. The
 * reported status tells the caller which of the two happened.
 */
export async function provisionEmbeddedPolicy({ packageRoot, policyRoot, version = null } = {}) {
  if (!policyRoot || !packageRoot) return null;
  const embeddedPolicyRoot = join(packageRoot, "policies");
  if (!existsSync(join(embeddedPolicyRoot, "recipient-policy.json"))) return null;
  try {
    // Loaded on demand: the policy module pulls in the SQLite driver, whose
    // experimental warning would otherwise print on every `install` invocation
    // and break the single-JSON-envelope contract for agent callers.
    const { preparePolicyForInstall } = await import("../policy/provision.js");
    const provisioned = await preparePolicyForInstall({
      embeddedPolicyRoot,
      policyRoot,
      policyPath: join(policyRoot, "recipient-policy.json"),
      profilePath: join(policyRoot, "product-profile.json"),
      appVersion: version ?? readPackageManifest(packageRoot).version,
    });
    return {
      status: provisioned?.status ?? "unknown",
      source: provisioned?.source ?? null,
      policy_ready: Boolean(provisioned?.policy_ready),
      profile_ready: Boolean(provisioned?.profile_ready),
      policy_version: provisioned?.policy_version ?? null,
    };
  } catch (error) {
    return { status: "failed", source: "embedded", policy_ready: false, profile_ready: false, error: error?.code || "POLICY_PROVISION_FAILED" };
  }
}

function parseRegistry(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return { error: "registry must be a valid http(s) URL" };
  }
  if (!["http:", "https:"].includes(parsed.protocol)) return { error: "registry must use http or https" };
  if (parsed.username || parsed.password) return { error: "registry must not contain a username or password" };
  if (!parsed.hostname) return { error: "registry must include a hostname" };
  return { value };
}

/** Parse only the install-specific flags; the CLI strips --agent-json first. */
export function parseInstallArgs(argv = []) {
  const result = { payloadOnly: false, registry: null, npmPath: null, integratePath: false };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--payload-only") {
      result.payloadOnly = true;
    } else if (flag === "--integrate-path") {
      result.integratePath = true;
    } else if (flag === "--agent-json") {
      // Accepted defensively when called directly; the CLI already consumed it.
    } else if (flag === "--package") {
      const value = argv[index + 1];
      if (typeof value !== "string" || value === "" || value.startsWith("-")) {
        return { ...result, error: { code: "INSTALL_INVALID_ARGUMENT", message: `${flag} requires a value` } };
      }
      if (!isAbsolute(value) || !value.endsWith(".tgz")) {
        return { ...result, error: { code: "INSTALL_INVALID_ARGUMENT", message: "--package requires an absolute path to a .tgz offline bundle" } };
      }
      index += 1;
      // The key is absent unless explicitly requested: the default receipt and
      // the default argument object stay byte-for-byte unchanged (I9).
      result.packagePath = value;
    } else if (flag === "--registry" || flag === "--npm-path") {
      const value = argv[index + 1];
      if (typeof value !== "string" || value === "" || value.startsWith("-")) {
        return { ...result, error: { code: "INSTALL_INVALID_ARGUMENT", message: `${flag} requires a value` } };
      }
      index += 1;
      if (flag === "--registry") {
        const registry = parseRegistry(value);
        if (registry.error) {
          return { ...result, error: { code: "INSTALL_INVALID_ARGUMENT", message: registry.error } };
        }
        result.registry = registry.value;
      } else {
        if (!isAbsolute(value)) {
          return { ...result, error: { code: "INSTALL_INVALID_ARGUMENT", message: "--npm-path must be an absolute path" } };
        }
        result.npmPath = value;
      }
    } else {
      return { ...result, error: { code: "INSTALL_INVALID_ARGUMENT", message: `Unknown install option: ${flag}` } };
    }
  }
  if (result.packagePath && (result.registry || result.npmPath)) {
    return {
      ...result,
      error: {
        code: "INSTALL_INVALID_ARGUMENT",
        message: "--package installs offline and cannot be combined with --registry or --npm-path",
      },
    };
  }
  return result;
}

function executableFile(path, platform) {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return false;
    if (platform !== "win32") accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve npm explicitly, then beside node, then from absolute PATH entries. */
export function resolveNpmCommand({
  nodePath = process.execPath,
  platform = process.platform,
  npmPath = null,
  env = process.env,
} = {}) {
  if (npmPath) {
    if (!isAbsolute(npmPath) || !executableFile(npmPath, platform)) {
      return { ok: false, code: "NPM_NOT_FOUND", message: "npm executable is missing or not executable" };
    }
    return { ok: true, command: npmPath };
  }

  const names = platform === "win32" ? ["npm.cmd", "npm"] : ["npm"];
  if (typeof nodePath === "string" && nodePath && executableFile(nodePath, platform)) {
    for (const name of names) {
      const candidate = join(dirname(nodePath), name);
      if (executableFile(candidate, platform)) return { ok: true, command: candidate };
    }
  }

  const delimiter = platform === "win32" ? ";" : ":";
  const pathValue = String(env?.PATH || env?.Path || "");
  for (const rawEntry of pathValue.split(delimiter)) {
    const entry = rawEntry.replace(/^"|"$/g, "").trim();
    if (!entry || !isAbsolute(entry)) continue;
    for (const name of names) {
      const candidate = join(entry, name);
      if (executableFile(candidate, platform)) return { ok: true, command: candidate };
    }
  }
  return { ok: false, code: "NPM_NOT_FOUND", message: "npm was not found beside node or on PATH; install Node.js/npm or pass --npm-path" };
}

function readPackageManifest(packageRoot) {
  try {
    const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
    if (manifest?.name !== "zymail") throw new Error("package name must be zymail");
    if (!SEMVER.test(String(manifest?.version || ""))) throw new Error("package version is not semver");
    return manifest;
  } catch (error) {
    throw Object.assign(new Error(`PAYLOAD_PACKAGE_INVALID: ${error.message}`), { code: "PAYLOAD_PACKAGE_INVALID" });
  }
}

function normalizeFiles(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => typeof item === "string" ? item : item?.path).filter((item) => typeof item === "string");
}

/** Pack the release tarball without lifecycle scripts, then reject an incomplete payload. */
export async function packPackage({
  npmPath,
  packageRoot,
  tempDir,
  nodePath = process.execPath,
  platform = process.platform,
  env,
  spawnSync = safeSpawnSync,
} = {}) {
  let manifest;
  try {
    manifest = readPackageManifest(packageRoot);
  } catch (error) {
    return failure(error.code || "PAYLOAD_PACKAGE_INVALID", error.message);
  }
  if (!npmPath || !isAbsolute(npmPath)) return failure("NPM_NOT_FOUND", "npm executable is required");
  if (!tempDir || !existsSync(tempDir)) return failure("PAYLOAD_PACK_FAILED", "pack destination is unavailable");

  const result = spawnSync(npmPath, [
    "pack",
    "--ignore-scripts",
    "--json",
    "--pack-destination",
    tempDir,
  ], {
    cwd: packageRoot,
    encoding: "utf8",
    env: childEnvWithNodePath({ nodePath, env: env ?? process.env, platform }),
    maxBuffer: 10 * 1024 * 1024,
    platform,
  });
  if (result?.status !== 0) {
    return failure("PAYLOAD_PACK_FAILED", "npm pack failed");
  }

  let parsed;
  try {
    parsed = JSON.parse(String(result.stdout || ""));
  } catch {
    return failure("PAYLOAD_PACK_FAILED", "npm pack did not return JSON");
  }
  const entry = Array.isArray(parsed)
    ? parsed[0]
    : (parsed !== null && typeof parsed === "object" ? Object.values(parsed)[0] : null);
  const filename = entry?.filename;
  if (typeof filename !== "string" || filename === "" || basename(filename) !== filename) {
    return failure("PAYLOAD_PACK_FAILED", "npm pack did not return a local tarball name");
  }
  const tarball = join(tempDir, filename);
  let stat;
  try { stat = statSync(tarball); } catch { stat = null; }
  if (!stat?.isFile()) return failure("PAYLOAD_PACK_FAILED", "npm pack tarball is missing");
  const files = normalizeFiles(entry?.files);
  const missing = REQUIRED_FILES.filter((file) => !files.includes(file));
  if (missing.length > 0) {
    return failure("PAYLOAD_PACKAGE_INVALID", `release tarball is missing required files: ${missing.join(", ")}`);
  }
  return { ok: true, tarball, version: String(manifest.version), files };
}

function inspectActiveRuntime(paths) {
  if (!paths?.currentLink || !paths?.versionsDir) return { state: "unknown" };
  let reference;
  try {
    reference = readlinkSync(paths.currentLink);
  } catch (error) {
    return { state: error?.code === "ENOENT" ? "absent" : "unknown" };
  }

  let target;
  let root;
  try {
    target = realpathSync(paths.currentLink);
    root = realpathSync(paths.versionsDir);
  } catch (error) {
    if (error?.code !== "ENOENT") return { state: "unknown" };
    // A dangling link can still identify the version to repair.
    target = resolve(dirname(paths.currentLink), reference);
    root = resolve(paths.versionsDir);
  }
  const version = relative(root, target);
  if (!SEMVER.test(version)) return { state: "unknown" };

  const packageRoot = dirname(dirname(runtimeEntry(target)));
  let packageVersion;
  try { packageVersion = String(readPackageManifest(packageRoot).version); }
  catch { /* An incomplete runtime can still be repaired using its versioned target. */ }
  if (packageVersion && packageVersion !== version) return { state: "unknown" };
  return { state: "versioned", version, target };
}

/** True only when current points at the requested, complete version directory and its CLI reports that version. */
export function isActiveRuntimeUsable({
  paths,
  nodePath = process.execPath,
  version,
  spawnSync = safeSpawnSync,
  platform = process.platform,
} = {}) {
  const current = inspectActiveRuntime(paths);
  if (current.state !== "versioned" || current.version !== version) return false;
  const entry = runtimeEntry(current.target);
  try { if (!statSync(entry).isFile()) return false; } catch { return false; }
  // A versioned CLI that answers `--version` is not necessarily a complete
  // runtime. Reuse must not hide a partial install (missing WebUI assets or
  // Skill), because the caller would then report READY and start nothing.
  const packageRoot = dirname(dirname(entry));
  for (const file of REQUIRED_FILES) {
    try {
      if (!statSync(join(packageRoot, file)).isFile()) return false;
    } catch {
      return false;
    }
  }
  const checked = spawnSync(nodePath, [entry, "--version"], {
    encoding: "utf8",
    env: childEnvWithNodePath({ nodePath, env: process.env, platform }),
    maxBuffer: 1024 * 1024,
    timeout: 30_000,
    platform,
  });
  return checked?.status === 0 && String(checked.stdout || "").includes(version);
}

function runtimeReceipt(runtime, paths) {
  return {
    version_dir: runtime?.versionDir ?? null,
    entry: runtime?.entryPath ?? (runtime?.versionDir ? runtimeEntry(runtime.versionDir) : null),
  };
}

/**
 * Install just the runtime payload and wrapper. This deliberately does not
 * onboard, log in, start/register the WebUI service, install Chromium, or copy
 * Skills.
 */
export async function installPayload({
  packageRoot,
  paths,
  nodePath = process.execPath,
  platform = process.platform,
  npmPath = null,
  registry = null,
  packagePath = null,
  fallbackPackagePath = null,
  integratePath = false,
  home = process.env.HOME || process.env.USERPROFILE,
  env = process.env,
  withLock = withInstallLock,
  resolveNpm = resolveNpmCommand,
  isActive = isActiveRuntimeUsable,
  pack = packPackage,
  installRuntimeImpl = installRuntime,
  activateVersionImpl = activateVersion,
  writeWrapper = writeCliWrapper,
  ensurePath = ensureCliPath,
  spawnSync = safeSpawnSync,
} = {}) {
  let manifest;
  try {
    manifest = readPackageManifest(packageRoot);
  } catch (error) {
    return failure(error.code || "PAYLOAD_PACKAGE_INVALID", error.message);
  }
  const version = String(manifest.version);
  if (!paths?.installLockPath) return failure("PAYLOAD_INSTALL_FAILED", "install paths are unavailable");
  const policyRoot = paths?.zymailHome ? join(paths.zymailHome, "policies") : null;
  const integrateCliPath = () => {
    if (!integratePath) return { status: "skipped", changed: false };
    try {
      const integrated = ensurePath({ home, platform, paths, env });
      return { status: integrated?.status || "ready", changed: Boolean(integrated?.changed) };
    } catch {
      return { status: "warning", changed: false };
    }
  };

  let tempDir = null;
  try {
    return await withLock(async () => {
      const data = paths.data ?? (paths.zymailHome && join(paths.zymailHome, "data"));
      if (data && (existsSync(join(data, "online-update", "transaction.json")) ||
          existsSync(join(data, "upgrade", "maintenance.json")))) {
        return failure("PAYLOAD_UPGRADE_REQUIRED", "Continue the retained Zy-Mail installation before changing the runtime.", {
          reason: "retained_update",
        });
      }
      const current = inspectActiveRuntime(paths);
      const databasePath = paths.db ?? (paths.zymailHome ? join(paths.zymailHome, "data", "mail.db") : null);
      const requiresFullInstall = current.state === "absent"
        ? databasePath !== null && existsSync(databasePath)
        : current.version !== version;
      if (requiresFullInstall) {
        return failure(
          "PAYLOAD_UPGRADE_REQUIRED",
          "Use the full Zy-Mail installer to change or recover the active runtime version.",
        );
      }
      let wrapper;
      const active = isActive({ paths, nodePath, version, spawnSync, platform });
      if (active) {
        try {
          wrapper = writeWrapper({ paths, nodePath, platform });
        } catch {
          return failure("PAYLOAD_WRAPPER_FAILED", "could not write the zy-mail wrapper");
        }
        // An already-active runtime can still be missing its profile: that is
        // exactly what a machine looks like after installing an older bundle,
        // so repair it here instead of asking the user to reinstall.
        const policy = await provisionEmbeddedPolicy({ packageRoot, version, policyRoot });
        return {
          ok: true,
          code: "PAYLOAD_READY",
          message: "Zy-Mail runtime payload is ready",
          version,
          reused: true,
          runtime: { version_dir: null, entry: null },
          wrapper,
          path: integrateCliPath(),
          ...(policy ? { policy } : {}),
        };
      }

      // Explicit `--package` installs directly from the prebuilt offline tree.
      // Without `--package`, try the online npm/registry path first and
      // automatically fall back to any discovered offline bundle if online
      // preparation or installation fails.
      const offline = typeof packagePath === "string" && packagePath !== "";
      let offlineInfo = null;
      let runtime;
      if (offline) {
        const checked = inspectOfflinePackage({ packagePath, expectedVersion: version });
        if (!checked.ok) return failure(checked.code, checked.message);
        offlineInfo = checked;
        try {
          runtime = await installRuntimeImpl({
            version,
            packagePath,
            paths,
            nodePath,
            npmPath: null,
            registry: null,
            platform,
            requiredFiles: REQUIRED_FILES,
            force: true,
            installPackage: ({ stageDir }) => installOfflinePackage({ stageDir, packagePath, expectedVersion: version }),
          });
        } catch (error) {
          const code = error?.code && /^[A-Z][A-Z0-9_]+$/.test(error.code) ? error.code : "PAYLOAD_INSTALL_FAILED";
          return failure(code, "offline runtime installation failed");
        }
      } else {
        const fallbackCandidates = [
          fallbackPackagePath,
          join(packageRoot, "offline", `zymail-${version}-offline.tgz`),
          join(packageRoot, "packages", `zymail-${version}-offline.tgz`),
          join(packageRoot, "..", "offline", `zymail-${version}-offline.tgz`),
        ].filter((candidate) => typeof candidate === "string" && candidate !== "" && existsSync(candidate));
        const discoveredFallback = fallbackCandidates[0] || null;
        const installViaOfflineFallback = async () => {
          if (!discoveredFallback) return null;
          const checked = inspectOfflinePackage({ packagePath: discoveredFallback, expectedVersion: version });
          if (!checked.ok) return { error: failure(checked.code, checked.message) };
          offlineInfo = { ...checked, fallback: true };
          try {
            const installed = await installRuntimeImpl({
              version,
              packagePath: discoveredFallback,
              paths,
              nodePath,
              npmPath: null,
              registry: null,
              platform,
              requiredFiles: REQUIRED_FILES,
              force: true,
              installPackage: ({ stageDir }) => installOfflinePackage({
                stageDir,
                packagePath: discoveredFallback,
                expectedVersion: version,
              }),
            });
            return { runtime: installed };
          } catch (error) {
            const code = error?.code && /^[A-Z][A-Z0-9_]+$/.test(error.code) ? error.code : "PAYLOAD_INSTALL_FAILED";
            return { error: failure(code, "offline runtime installation failed") };
          }
        };

        let onlineError = null;
        const npm = resolveNpm({ nodePath, platform, npmPath, env });
        if (!npm?.ok) {
          onlineError = failure("NPM_NOT_FOUND", npm?.message || "npm was not found");
        } else {
          tempDir = mkdtempSync(join(tmpdir(), "zy-mail-payload-"));
          const packed = await pack({
            npmPath: npm.command,
            packageRoot,
            tempDir,
            nodePath,
            platform,
            env,
            spawnSync,
          });
          if (!packed?.ok) {
            onlineError = failure(packed?.code || "PAYLOAD_PACK_FAILED", packed?.message || "could not pack the runtime");
          } else {
            try {
              runtime = await installRuntimeImpl({
                version,
                packagePath: packed.tarball,
                paths,
                nodePath,
                npmPath: npm.command,
                registry,
                platform,
                requiredFiles: REQUIRED_FILES,
                force: true,
              });
            } catch (error) {
              const code = error?.code && /^[A-Z][A-Z0-9_]+$/.test(error.code) ? error.code : "PAYLOAD_INSTALL_FAILED";
              const message = code === "NPM_NOT_FOUND" ? "npm was not found" : "runtime installation failed";
              onlineError = failure(code, message);
            }
          }
        }
        if (onlineError) {
          const fallbackResult = await installViaOfflineFallback();
          if (!fallbackResult) return onlineError;
          if (fallbackResult.error) return fallbackResult.error;
          runtime = fallbackResult.runtime;
        }
      }

      let activation;
      try {
        activation = await activateVersionImpl({ paths, versionDir: runtime.versionDir, platform });
      } catch {
        runtime.rollback?.();
        return failure("PAYLOAD_ACTIVATION_FAILED", "could not activate the runtime");
      }
      if (!activation?.ok) {
        runtime.rollback?.();
        return failure("PAYLOAD_ACTIVATION_FAILED", "could not activate the runtime");
      }

      try {
        wrapper = writeWrapper({ paths, nodePath, platform });
      } catch {
        activation.rollback?.();
        runtime.rollback?.();
        return failure("PAYLOAD_WRAPPER_FAILED", "could not write the zy-mail wrapper");
      }

      try { runtime.commit?.(); } catch {
        activation.rollback?.();
        runtime.rollback?.();
        return failure("PAYLOAD_ACTIVATION_FAILED", "could not finalize the runtime");
      }

      // Provisioning runs after commit: the runtime is durable at this point, so
      // a policy problem is reported rather than undoing a good installation.
      const policy = await provisionEmbeddedPolicy({ packageRoot, version, policyRoot });

      return {
        ok: true,
        code: "PAYLOAD_READY",
        message: "Zy-Mail runtime payload is ready",
        version,
        reused: Boolean(runtime.reused),
        runtime: runtimeReceipt(runtime, paths),
        wrapper,
        path: integrateCliPath(),
        ...(offlineInfo ? {
          offline: {
            version: offlineInfo.version,
            files: offlineInfo.fileCount,
            bytes: offlineInfo.totalBytes,
            sha256: offlineInfo.sha256,
            source: "local_bundle",
            ...(offlineInfo.fallback ? { fallback: true } : {}),
          },
        } : {}),
        ...(policy ? { policy } : {}),
      };
    }, {
      lockPath: paths.installLockPath,
      timeoutMs: 30_000,
      label: "payload install",
    });
  } catch (error) {
    if (String(error?.code || "").includes("INSTALL_IN_PROGRESS") || String(error?.message || "").startsWith("INSTALL_IN_PROGRESS")) {
      return failure("INSTALL_IN_PROGRESS", "another payload install is active");
    }
    return failure("PAYLOAD_INSTALL_FAILED", "runtime payload installation failed");
  } finally {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  }
}
