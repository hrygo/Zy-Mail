import { posix, win32 } from "node:path";

function pathApiFor(platform) {
  return platform === "win32" ? win32 : posix;
}

/** Return true for UNC/network paths, but not extended local paths such as \\?\C:\\. */
export function isWindowsUncPath(value) {
  const normalized = String(value || "").replaceAll("/", "\\");
  if (normalized.startsWith("\\\\?\\UNC\\")) return true;
  return normalized.startsWith("\\\\") && !normalized.startsWith("\\\\?\\");
}

export function installPaths({
  home,
  xdgDataHome = "",
  localAppData = "",
  appData = "",
  platform = process.platform,
  zymailHome = "",
} = {}) {
  if (!home) throw new TypeError("installPaths requires home");
  const pathApi = pathApiFor(platform);

  if (platform === "win32") {
    const windowsLocal = localAppData || pathApi.join(home, "AppData", "Local");
    const windowsRoaming = appData || pathApi.join(home, "AppData", "Roaming");
    const appRoot = pathApi.join(windowsLocal, "ZyMail", "app");
    return {
      appRoot,
      versionsDir: pathApi.join(appRoot, "versions"),
      currentLink: pathApi.join(appRoot, "current"),
      previousLink: pathApi.join(appRoot, "previous"),
      wrapperPath: pathApi.join(windowsRoaming, "npm", "zy-mail.cmd"),
      zymailHome: zymailHome || pathApi.join(home, ".zymail"),
      installLockPath: pathApi.join(zymailHome || pathApi.join(home, ".zymail"), "data", "install.lock"),
    };
  }

  const dataRoot = xdgDataHome || pathApi.join(home, ".local", "share");
  const appRoot = pathApi.join(dataRoot, "zy-mail");
  return {
    appRoot,
    versionsDir: pathApi.join(appRoot, "versions"),
    currentLink: pathApi.join(appRoot, "current"),
    previousLink: pathApi.join(appRoot, "previous"),
    wrapperPath: pathApi.join(home, ".local", "bin", "zy-mail"),
    zymailHome: zymailHome || pathApi.join(home, ".zymail"),
    installLockPath: pathApi.join(zymailHome || pathApi.join(home, ".zymail"), "data", "install.lock"),
  };
}
