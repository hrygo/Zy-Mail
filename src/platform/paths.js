import { homedir } from "node:os";
import { installPaths } from "../install/paths.js";
import { readStoreLocation, resolveStoreHome } from "../install/store-location.js";
import { posix, win32 } from "node:path";

/** Platform-neutral install path resolver; callers provide the target platform explicitly in tests. */
export function resolvePlatformPaths(options = {}) {
  const platform = options.platform || process.platform;
  if (!["darwin", "linux", "win32"].includes(platform)) {
    throw new Error(`PLATFORM_UNSUPPORTED: unsupported platform ${platform}`);
  }
  const paths = installPaths({ ...options, platform });
  const pathApi = platform === "win32" ? win32 : posix;
  if (options.appRoot) {
    paths.appRoot = options.appRoot;
    paths.versionsDir = pathApi.join(paths.appRoot, "versions");
    paths.currentLink = pathApi.join(paths.appRoot, "current");
    paths.previousLink = pathApi.join(paths.appRoot, "previous");
  }
  return {
    ...paths,
    data: pathApi.join(paths.zymailHome, "data"),
    db: pathApi.join(paths.zymailHome, "data", "mail.db"),
    config: pathApi.join(paths.zymailHome, "config.toml"),
  };
}

export function resolveCurrentPlatformPaths() {
  const location = readStoreLocation();
  return resolvePlatformPaths({
    home: homedir(),
    xdgDataHome: process.env.XDG_DATA_HOME,
    localAppData: process.env.LOCALAPPDATA,
    appData: process.env.APPDATA,
    appRoot: location?.app_root,
    zymailHome: resolveStoreHome(process.env.ZYMAIL_HOME, location),
  });
}

export const platformPaths = resolvePlatformPaths;
