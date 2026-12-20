import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveUpdateInstallPaths } from "../../update/installation.js";
import { readActiveReleaseRuntime, readVersionedReleaseRuntime } from "../../update/install-source.js";

const DEFAULT_PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function realpathOrNull(pathValue) {
  try {
    return realpathSync(pathValue);
  } catch {
    return null;
  }
}

function packageVersion(packageRoot) {
  try {
    const value = JSON.parse(readFileSync(resolve(packageRoot, "package.json"), "utf8"));
    return typeof value?.version === "string" ? value.version : null;
  } catch {
    return null;
  }
}

/**
 * Describe which code is executing and whether an installation points at it.
 * This is deliberately a local inspection: it does not start, update or repair
 * either runtime.
 */
export function inspectRuntimeContext({ packageRoot = DEFAULT_PACKAGE_ROOT } = {}) {
  const runningRoot = realpathOrNull(packageRoot) || resolve(packageRoot);
  const versioned = readVersionedReleaseRuntime(runningRoot, { allowLegacy: true });
  const mode = versioned ? "installed" : "source";
  let installPaths;
  let active = null;
  try {
    installPaths = resolveUpdateInstallPaths({ runningPackageRoot: runningRoot });
    active = readActiveReleaseRuntime(installPaths, { allowLegacy: true });
  } catch {
    installPaths = null;
  }
  const activeRoot = realpathOrNull(active?.packageRoot);
  const currentTarget = realpathOrNull(installPaths?.currentLink);
  return {
    mode,
    package_root: runningRoot,
    cli_version: packageVersion(runningRoot),
    install_root: installPaths?.appRoot || null,
    current_link: installPaths?.currentLink || null,
    current_target: currentTarget,
    installed: Boolean(active),
    installed_version: active?.identity?.version || null,
    installed_build_id: active?.identity?.build_id || null,
    installed_package_root: activeRoot,
    matches_current: activeRoot ? activeRoot === runningRoot : null,
    installation_wrapper: installPaths?.wrapperPath || null,
    installation_wrapper_exists: Boolean(installPaths?.wrapperPath && existsSync(installPaths.wrapperPath)),
  };
}
