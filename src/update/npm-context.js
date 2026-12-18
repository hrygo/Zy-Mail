import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";

const WINDOWS_ENV = new Set(["SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "SYSTEMDRIVE"]);
const BROWSER_ENV = new Set(["HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "XDG_CACHE_HOME", "TMP", "TEMP", "TMPDIR"]);

function scopedEnvironment(config, env, extra = new Set()) {
  const selected = Object.fromEntries(Object.entries(env).filter(([key]) => {
    const field = process.platform === "win32" ? key.toUpperCase() : key;
    return WINDOWS_ENV.has(field) || extra.has(field);
  }));
  const windowsRoot = Object.entries(selected).find(([key]) => key.toUpperCase() === "SYSTEMROOT")?.[1];
  const system = process.platform === "win32" ? (windowsRoot ? [join(windowsRoot, "System32")] : []) : ["/usr/bin", "/bin"];
  return { ...selected, PATH: [dirname(config.nodePath), ...system].join(delimiter) };
}

/** Scope normal npm dependency resolution to an isolated, anonymous mirror. */
export function managedNpmCache({ config, appRoot, fallback }) {
  if (!appRoot || !config.dependencyRegistryUrl) return fallback;
  const base = join(appRoot, "npm-cache");
  const cache = join(base, createHash("sha256").update(config.dependencyRegistryUrl).digest("hex"));
  try {
    for (const directory of [appRoot, base, cache]) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const stat = lstatSync(directory);
      if (!stat.isDirectory() || (process.geteuid && (stat.uid !== process.geteuid() || stat.mode & 0o022))) return fallback;
    }
    return cache;
  } catch {
    return fallback;
  }
}

export function withManagedNpmContext({ config, stageDir, appRoot, env = process.env }, run) {
  if (!config.dependencyRegistryUrl) {
    throw Object.assign(new Error("An approved anonymous npm dependency mirror is not configured."),
      { code: "UPDATE_DEPENDENCY_MIRROR_REQUIRED" });
  }
  // npm does not provide a pre-request redirect path guard. Never give it the
  // credential that the update registry transport keeps to the approved path.
  const cwd = mkdtempSync(join(dirname(stageDir), ".zymail-managed-npm-"));
  try {
    const userConfig = join(cwd, "user.npmrc");
    const globalConfig = join(cwd, "global.npmrc");
    for (const file of [userConfig, globalConfig]) writeFileSync(file, "", { flag: "wx", mode: 0o600 });
    const cache = managedNpmCache({ config, appRoot, fallback: join(cwd, "cache") });
    const temp = join(cwd, "temp");
    mkdirSync(cache, { recursive: true, mode: 0o700 });
    mkdirSync(temp, { mode: 0o700 });
    const args = [
      "--registry", config.dependencyRegistryUrl,
      "--userconfig", userConfig, "--globalconfig", globalConfig, "--cache", cache,
      "--strict-ssl", "--prefer-offline", "--fetch-retries=1", "--fetch-retry-mintimeout=1000", "--fetch-retry-maxtimeout=3000",
      "--fetch-timeout=15000", "--no-audit", "--no-fund", "--no-update-notifier", "--logs-max=0", "--loglevel=error",
      ...(config.caFile ? ["--cafile", config.caFile] : []),
      ...(config.proxy ? ["--https-proxy", config.proxy, "--proxy", config.proxy] : []),
    ];
    return run({ cwd, args, env: { ...scopedEnvironment(config, env), HOME: cwd, USERPROFILE: cwd,
      APPDATA: cwd, LOCALAPPDATA: cwd, TMPDIR: temp, TMP: temp, TEMP: temp } });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

/** Keep the real browser cache location while replacing ambient download settings. */
export function managedChromiumEnvironment({ config, env = process.env }) {
  return {
    ...scopedEnvironment(config, env, BROWSER_ENV),
    ...(config.chromiumMirrorUrl ? { PLAYWRIGHT_DOWNLOAD_HOST: config.chromiumMirrorUrl.replace(/\/$/u, "") } : {}),
    ...(config.proxy ? { HTTPS_PROXY: config.proxy, HTTP_PROXY: config.proxy } : {}),
    ...(config.caFile ? { NODE_EXTRA_CA_CERTS: config.caFile } : {}),
  };
}
