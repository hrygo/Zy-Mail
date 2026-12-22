import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, win32 } from "node:path";
import { spawnSync } from "node:child_process";
import { replacePath } from "./atomic.js";

const START = "# >>> zy-mail >>>";
const END = "# <<< zy-mail <<<";

function profilesFor({ home, shell }) {
  const name = basename(shell || "");
  if (name === "zsh") return [join(home, ".zprofile"), join(home, ".zshrc")];
  if (name === "bash") {
    const login = existsSync(join(home, ".bash_profile")) ? join(home, ".bash_profile") : join(home, ".profile");
    return [login, join(home, ".bashrc")];
  }
  if (name === "fish") return [join(home, ".config", "fish", "config.fish")];
  return [join(home, ".profile")];
}

function fishSingleQuote(value) {
  return `'${String(value).replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
}

function pathBlock({ shell, binDir }) {
  if (basename(shell || "") === "fish") {
    const quoted = fishSingleQuote(binDir);
    return `${START}\nif type -q fish_add_path\n    fish_add_path --global --prepend ${quoted}\nelse\n    contains ${quoted} $PATH; or set -gx PATH ${quoted} $PATH\nend\n${END}\n`;
  }
  return `${START}\ncase ":$PATH:" in\n  *":$HOME/.local/bin:"*) ;;\n  *) export PATH="$HOME/.local/bin:$PATH" ;;\nesac\n${END}\n`;
}

function windowsPathEntries(value) {
  return String(value || "").split(";").map((entry) => entry.trim()).filter(Boolean);
}

function hasWindowsPath(value, expected) {
  const normalized = win32.normalize(expected).toLowerCase();
  return windowsPathEntries(value).some((entry) => win32.normalize(entry).toLowerCase() === normalized);
}

function defaultReadWindowsUserPath() {
  const result = spawnSync("powershell.exe", [
    "-NoProfile",
    "-Command",
    "[Console]::Out.Write([Environment]::GetEnvironmentVariable('Path', 'User'))",
  ], { encoding: "utf8" });
  if (result.status !== 0) throw new Error("WINDOWS_PATH_READ_FAILED: could not read the user PATH");
  return String(result.stdout || "");
}

function defaultPersistWindowsUserPath(value) {
  const script = [
    "$value = $env:ZYMAIL_USER_PATH_VALUE",
    "[Environment]::SetEnvironmentVariable('Path', $value, 'User')",
    "$actual = [Environment]::GetEnvironmentVariable('Path', 'User')",
    "if ($actual -cne $value) { throw 'User PATH verification failed' }",
  ].join("; ");
  const result = spawnSync("powershell.exe", ["-NoProfile", "-Command", script], {
    encoding: "utf8",
    env: { ...process.env, ZYMAIL_USER_PATH_VALUE: value },
  });
  if (result.status !== 0) throw new Error("WINDOWS_PATH_UPDATE_FAILED: could not persist and verify the CLI directory in the user PATH");
}

export function ensureCliPath({
  home,
  platform = process.platform,
  shell = process.env.SHELL,
  paths,
  readWindowsUserPath = defaultReadWindowsUserPath,
  persistWindowsUserPath = defaultPersistWindowsUserPath,
} = {}) {
  if (platform === "win32") {
    if (!paths?.wrapperPath) throw new TypeError("WINDOWS_PATH_UPDATE_FAILED: Windows wrapper path is required");
    const binDir = win32.dirname(paths.wrapperPath);
    const userPath = readWindowsUserPath();
    if (hasWindowsPath(userPath, binDir)) {
      return { status: "ready", changed: false, bin_dir: binDir };
    }
    const nextPath = [...windowsPathEntries(userPath), binDir].join(";");
    persistWindowsUserPath(nextPath);
    return { status: "updated", changed: true, bin_dir: binDir };
  }
  const binDir = join(home, ".local", "bin");
  const profiles = [...new Set(profilesFor({ home, shell }))];
  const block = pathBlock({ shell, binDir });
  let changed = false;
  for (const profile of profiles) {
    const present = existsSync(profile);
    const existing = present ? readFileSync(profile, "utf8") : "";
    if (existing.includes(START)) continue;
    if (present) writeFileSync(`${profile}.zymail-backup`, existing, { encoding: "utf8", mode: 0o600 });
    const temporary = `${profile}.tmp-${process.pid}-${Date.now()}`;
    mkdirSync(dirname(profile), { recursive: true });
    writeFileSync(temporary, `${existing}${existing && !existing.endsWith("\n") ? "\n" : ""}${block}`, { encoding: "utf8", mode: 0o600 });
    replacePath(temporary, profile, { platform });
    changed = true;
  }
  return { status: changed ? "updated" : "ready", changed, profile: profiles[0], profiles, bin_dir: binDir };
}
