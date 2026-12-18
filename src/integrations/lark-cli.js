import { existsSync } from "node:fs";
import { posix, win32 } from "node:path";

function pathApiFor(platform) {
  return platform === "win32" ? win32 : posix;
}

export function isAllowedLarkCli(value, platform = process.platform) {
  const name = pathApiFor(platform).basename(String(value || "")).toLowerCase();
  return name === "lark-cli" || name === "lark-cli.exe" || name === "lark-cli.cmd";
}

function pathCandidates(env, platform) {
  const pathApi = pathApiFor(platform);
  const names = platform === "win32" ? ["lark-cli.exe", "lark-cli.cmd", "lark-cli"] : ["lark-cli"];
  return String(env.PATH || "")
    .split(pathApi.delimiter)
    .filter(Boolean)
    .flatMap((directory) => names.map((name) => pathApi.join(directory, name)));
}

export function discoverInstalledLarkCli({
  legacyValue = "",
  env = process.env,
  platform = process.platform,
  existsImpl = existsSync,
} = {}) {
  const pathApi = pathApiFor(platform);
  if (isAllowedLarkCli(legacyValue, platform)) {
    const legacy = String(legacyValue);
    if ((legacy.includes("/") || legacy.includes("\\")) && existsImpl(legacy)) return legacy;
    if (!legacy.includes("/") && !legacy.includes("\\")) {
      const match = pathCandidates(env, platform).find((candidate) => pathApi.basename(candidate).toLowerCase() === legacy.toLowerCase() && existsImpl(candidate));
      if (match) return match;
    }
  }

  const fromPath = pathCandidates(env, platform).find((candidate) => existsImpl(candidate));
  if (fromPath) return fromPath;

  if (platform === "darwin") {
    const standard = ["/opt/homebrew/bin/lark-cli", "/usr/local/bin/lark-cli"]
      .find((candidate) => existsImpl(candidate));
    if (standard) return standard;
  }
  return null;
}

export function resolveLarkCli(options = {}) {
  const platform = options.platform ?? process.platform;
  return discoverInstalledLarkCli({ ...options, platform }) || (platform === "win32" ? "lark-cli.exe" : "lark-cli");
}
