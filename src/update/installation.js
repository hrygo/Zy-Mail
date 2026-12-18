import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { migrationWriteBlockReason, upgradeWriteBlockReason } from "../db/index.js";
import { ZYMAIL_HOME_DIR } from "../paths.js";
import { resolvePlatformPaths } from "../platform/paths.js";
import { readActiveReleaseRuntime } from "./install-source.js";

export { readManagedInstallSource } from "./install-source.js";

const runningRoot = fileURLToPath(new URL("../..", import.meta.url));
export function resolveUpdateInstallPaths({ runningPackageRoot = runningRoot, home = homedir(), zymailHome = ZYMAIL_HOME_DIR } = {}) {
  const base = resolvePlatformPaths({
    home,
    xdgDataHome: process.env.XDG_DATA_HOME,
    localAppData: process.env.LOCALAPPDATA,
    appData: process.env.APPDATA,
    zymailHome,
  });
  // The service is launched from an absolute runtime path. Its environment
  // may omit XDG_DATA_HOME even when the installer used a custom data root.
  const modulesDir = dirname(runningPackageRoot);
  const versionsDir = dirname(dirname(modulesDir));
  if (basename(runningPackageRoot) === "zymail" && basename(modulesDir) === "node_modules" &&
    basename(versionsDir) === "versions") {
    const appRoot = dirname(versionsDir);
    return { ...base, home, appRoot, currentLink: join(appRoot, "current"), previousLink: join(appRoot, "previous"), versionsDir };
  }
  return { ...base, home };
}

function isRuntimeWriteBlocked() {
  return Boolean(upgradeWriteBlockReason() ?? migrationWriteBlockReason());
}

/** Reads the installed identity and permits checks only from the active, write-enabled runtime. */
export function readUpdateInstallation({ runningPackageRoot = runningRoot, install, isWriteBlocked = isRuntimeWriteBlocked } = {}) {
  let runtime;
  try {
    install ??= resolveUpdateInstallPaths({ runningPackageRoot });
    runtime = readActiveReleaseRuntime(install);
  } catch {
    return { activeIdentity: null, canCheck: false };
  }
  if (!runtime) return { activeIdentity: null, canCheck: false };

  let canCheck = false;
  try {
    canCheck = realpathSync(runningPackageRoot) === runtime.packageRoot && isWriteBlocked() === false &&
      realpathSync(install.currentLink) === runtime.versionDir;
  } catch { /* Any unreadable write gate or changed pointer pauses checks. */ }
  const { version, build_id } = runtime.identity;
  return { activeIdentity: { version, build_id, package_sha256: runtime.package_sha256 }, canCheck };
}
