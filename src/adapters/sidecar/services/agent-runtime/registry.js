/**
 * Static 5-provider Agent registry and cross-platform binary/PATH discovery
 * rules (02 §3.1).
 *
 * Security redline: NEVER attach `--yolo`, `--dangerously-skip-permissions`, or
 * `--approval-mode full-auto` to any provider invocation.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

import { OFFICIAL_INSTALL_URLS } from "./constants.js";

function freezeDeep(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeDeep(child);
  return Object.freeze(value);
}

export const AGENT_PROVIDER_SPECS = freezeDeep([
  {
    providerId: "workbuddy",
    priority: 0,
    displayName: "WorkBuddy",
    acpCommands: [
      { binary: "codebuddy-acp-server", args: [] },
      { binary: "codebuddy", args: ["--acp"] },
      { binary: "cbc", args: ["--acp"] },
    ],
    headlessCommand: null,
    hostIds: ["workbuddy", "codebuddy"],
    minVersionHint: "WorkBuddy Desktop >= 1.2.0 / codebuddy 支持 --acp",
    installPageUrl: OFFICIAL_INSTALL_URLS.workbuddy,
    acpUpgradeCommand: null,
    loginHint: "请先在 WorkBuddy 客户端或终端完成登录",
  },
  {
    providerId: "codex",
    priority: 1,
    displayName: "Codex",
    acpCommands: [
      { binary: "codex-acp", args: [] },
    ],
    headlessCommand: {
      binary: "codex",
      args: ["exec", "--json", "--sandbox", "read-only", "--skip-git-repo-check", "-"],
    },
    hostIds: ["codex", "agents"],
    minVersionHint: "codex-acp >= 0.9.0 或 codex >= 0.42.0",
    installPageUrl: OFFICIAL_INSTALL_URLS.codex,
    acpUpgradeCommand: "npm install -g @agentclientprotocol/codex-acp",
    loginHint: "请在终端运行 codex login 或配置 OPENAI_API_KEY",
  },
  {
    providerId: "claude",
    priority: 2,
    displayName: "Claude Code",
    acpCommands: [
      { binary: "claude-agent-acp", args: [] },
    ],
    headlessCommand: {
      binary: "claude",
      args: [
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--permission-mode",
        "dontAsk",
        "--tools",
        "Bash",
        "--allowedTools",
        "Bash(zy-mail *)",
        "--disallowedTools",
        "Write,Edit,MultiEdit,NotebookEdit,WebFetch,WebSearch",
      ],
    },
    hostIds: ["claude", "agents"],
    minVersionHint: "claude-agent-acp >= 0.6.0 或 claude >= 1.0.40",
    installPageUrl: OFFICIAL_INSTALL_URLS.claude,
    acpUpgradeCommand: "npm install -g @agentclientprotocol/claude-agent-acp",
    loginHint: "请在终端运行 claude login 或配置 ANTHROPIC_API_KEY",
  },
  {
    providerId: "antigravity",
    priority: 3,
    displayName: "Antigravity",
    acpCommands: [
      { binary: "agy", args: ["acp"] },
    ],
    headlessCommand: null,
    hostIds: ["antigravity", "agents"],
    minVersionHint: "agy CLI 支持 acp 子命令",
    installPageUrl: OFFICIAL_INSTALL_URLS.antigravity,
    acpUpgradeCommand: null,
    loginHint: "请先在 Antigravity 客户端完成登录",
  },
  {
    providerId: "opencode",
    priority: 4,
    displayName: "OpenCode",
    acpCommands: [
      { binary: "opencode", args: ["acp"] },
    ],
    headlessCommand: null,
    hostIds: ["opencode", "agents"],
    minVersionHint: "opencode >= 0.3.0（支持 opencode acp）",
    installPageUrl: OFFICIAL_INSTALL_URLS.opencode,
    acpUpgradeCommand: null,
    loginHint: "请先在 OpenCode 中完成模型提供方登录认证",
  },
]);

export const AGENT_PROVIDER_MAP = Object.freeze(
  new Map(AGENT_PROVIDER_SPECS.map((spec) => [spec.providerId, spec])),
);

export function listProviderSpecs() {
  return AGENT_PROVIDER_SPECS;
}

export function getProviderSpec(providerId) {
  if (typeof providerId !== "string") return null;
  return AGENT_PROVIDER_MAP.get(providerId) ?? null;
}

function isExistingDirectory(dirPath) {
  if (!dirPath) return false;
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function parseSemverParts(name) {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(String(name || ""));
  if (!match) return null;
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

function compareSemverDesc(a, b) {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  if (pa && pb) {
    for (let i = 0; i < 3; i += 1) {
      if (pb[i] !== pa[i]) return pb[i] - pa[i];
    }
    return 0;
  }
  if (pa) return -1;
  if (pb) return 1;
  return String(b).localeCompare(String(a));
}

function resolveLatestNvmBinDir(home) {
  const nvmVersionsDir = join(home, ".nvm", "versions", "node");
  if (!isExistingDirectory(nvmVersionsDir)) return null;
  try {
    const entries = readdirSync(nvmVersionsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort(compareSemverDesc);
    for (const versionName of entries) {
      const binDir = join(nvmVersionsDir, versionName, "bin");
      if (isExistingDirectory(binDir)) return binDir;
    }
  } catch {
    // Ignore unreadable nvm directory.
  }
  return null;
}

/**
 * Append user-level and version-manager directories missing from GUI-launched
 * minimal PATH (macOS LaunchServices / Linux desktop entries / Windows).
 * Only existing directories are returned.
 */
export function resolveExtendedPathDirs({
  home = homedir(),
  env = process.env,
  platform = process.platform,
  includeSystemDirs = true,
} = {}) {
  const candidates = [];
  if (platform === "win32") {
    const appData = env?.APPDATA || join(home, "AppData", "Roaming");
    const localAppData = env?.LOCALAPPDATA || join(home, "AppData", "Local");
    const voltaHome = env?.VOLTA_HOME || join(localAppData, "Volta");
    candidates.push(
      join(appData, "npm"),
      join(localAppData, "Programs", "nodejs"),
      join(voltaHome, "bin"),
      join(localAppData, "fnm_multishells"),
    );
  } else {
    if (includeSystemDirs) {
      candidates.push("/opt/homebrew/bin", "/usr/local/bin");
    }
    candidates.push(
      join(home, ".local", "bin"),
      join(home, ".npm-global", "bin"),
      join(home, ".volta", "bin"),
      join(home, ".local", "share", "fnm", "aliases", "default", "bin"),
    );
    const nvmBin = resolveLatestNvmBinDir(home);
    if (nvmBin) candidates.push(nvmBin);
  }

  const seen = new Set();
  const existing = [];
  for (const dir of candidates) {
    if (!dir) continue;
    const key = platform === "win32" ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    if (isExistingDirectory(dir)) {
      seen.add(key);
      existing.push(dir);
    }
  }
  return existing;
}

/**
 * Platform-specific static installation paths for desktop-bundled CLIs.
 */
export function resolvePlatformCandidateEntries(spec, {
  home = homedir(),
  env = process.env,
  platform = process.platform,
  systemApplicationsDir = "/Applications",
} = {}) {
  if (!spec) return [];
  const localAppData = env?.LOCALAPPDATA || join(home, "AppData", "Local");

  if (spec.providerId === "workbuddy") {
    if (platform === "darwin") {
      const entries = [];
      if (systemApplicationsDir) {
        entries.push(
          { path: join(systemApplicationsDir, "WorkBuddy.app", "Contents", "Resources", "app", "cli", "bin", "codebuddy"), args: ["--acp"], transport: "acp" },
          { path: join(systemApplicationsDir, "WorkBuddy.app", "Contents", "Resources", "cli", "bin", "codebuddy"), args: ["--acp"], transport: "acp" },
        );
      }
      entries.push(
        { path: join(home, "Applications", "WorkBuddy.app", "Contents", "Resources", "app", "cli", "bin", "codebuddy"), args: ["--acp"], transport: "acp" },
        { path: join(home, "Applications", "WorkBuddy.app", "Contents", "Resources", "cli", "bin", "codebuddy"), args: ["--acp"], transport: "acp" },
      );
      return entries;
    }
    if (platform === "win32") {
      return [
        { path: join(localAppData, "Programs", "WorkBuddy", "resources", "app", "cli", "bin", "codebuddy.cmd"), args: ["--acp"], transport: "acp" },
      ];
    }
    return [];
  }

  if (spec.providerId === "antigravity") {
    if (platform === "darwin") {
      const entries = [];
      if (systemApplicationsDir) {
        entries.push(
          { path: join(systemApplicationsDir, "Antigravity.app", "Contents", "Resources", "app", "bin", "agy"), args: ["acp"], transport: "acp" },
        );
      }
      entries.push(
        { path: join(home, "Applications", "Antigravity.app", "Contents", "Resources", "app", "bin", "agy"), args: ["acp"], transport: "acp" },
      );
      return entries;
    }
    if (platform === "win32") {
      return [
        { path: join(localAppData, "Programs", "Antigravity", "resources", "app", "bin", "agy.cmd"), args: ["acp"], transport: "acp" },
        { path: join(localAppData, "Programs", "Antigravity", "resources", "app", "bin", "agy.exe"), args: ["acp"], transport: "acp" },
      ];
    }
    return [];
  }

  if (spec.providerId === "opencode") {
    if (platform === "win32") {
      return [
        { path: join(home, ".opencode", "bin", "opencode.exe"), args: ["acp"], transport: "acp" },
        { path: join(home, ".opencode", "bin", "opencode.cmd"), args: ["acp"], transport: "acp" },
        { path: join(home, ".opencode", "bin", "opencode.bat"), args: ["acp"], transport: "acp" },
      ];
    }
    return [
      { path: join(home, ".opencode", "bin", "opencode"), args: ["acp"], transport: "acp" },
    ];
  }

  return [];
}

export function resolveHeadlessArgs(spec, platform = process.platform) {
  if (!spec?.headlessCommand || !Array.isArray(spec.headlessCommand.args)) {
    return [];
  }
  const args = [...spec.headlessCommand.args];
  if (spec.providerId === "claude" && platform === "win32") {
    const idx = args.indexOf("--allowedTools");
    if (idx !== -1 && idx + 1 < args.length) {
      args[idx + 1] = "Bash(zy-mail *),Bash(zy-mail.cmd *)";
    }
  }
  return args;
}

function matchInvocationByBasename(spec, binaryPath, platform = process.platform) {
  if (!binaryPath) return null;
  const name = basename(String(binaryPath)).toLowerCase();
  const stem = name.replace(/\.(?:exe|cmd|bat|mjs|cjs|js)$/u, "");

  if (spec.providerId === "workbuddy") {
    if (stem === "codebuddy-acp-server") {
      return { transport: "acp", args: [] };
    }
    if (stem === "codebuddy" || stem === "cbc") {
      return { transport: "acp", args: ["--acp"] };
    }
    return null;
  }

  if (spec.providerId === "codex") {
    if (stem === "codex" && spec.headlessCommand) {
      return { transport: "headless", args: resolveHeadlessArgs(spec, platform) };
    }
    if (stem === "codex-acp") {
      return { transport: "acp", args: [] };
    }
    return null;
  }

  if (spec.providerId === "claude") {
    if (stem === "claude" && spec.headlessCommand) {
      return { transport: "headless", args: resolveHeadlessArgs(spec, platform) };
    }
    if (stem === "claude-agent-acp") {
      return { transport: "acp", args: [] };
    }
    return null;
  }

  if (spec.providerId === "antigravity") {
    return { transport: "acp", args: ["acp"] };
  }

  if (spec.providerId === "opencode") {
    return { transport: "acp", args: ["acp"] };
  }

  return null;
}

/**
 * Determine transport & CLI args when a user supplies an explicit `customBinaryPath`.
 * Checks `basename(rawPath)` first so symlinks like `codex -> cli.js` preserve
 * the user-facing binary name, then falls back to `basename(realPath)`.
 */
export function resolveInvocationForCustomBinary(spec, rawPath, realPath = null, { platform = process.platform } = {}) {
  const fromRaw = matchInvocationByBasename(spec, rawPath, platform);
  if (fromRaw) return fromRaw;

  const fromReal = matchInvocationByBasename(spec, realPath, platform);
  if (fromReal) return fromReal;

  if (spec.providerId === "workbuddy") {
    return { transport: "acp", args: ["--acp"] };
  }
  if (spec.providerId === "antigravity" || spec.providerId === "opencode") {
    return { transport: "acp", args: ["acp"] };
  }
  return { transport: "acp", args: [] };
}

export function executableExtensionsForPlatform(platform = process.platform) {
  return platform === "win32" ? [".exe", ".cmd", ".bat"] : [""];
}

export function pathEntryExists(filePath) {
  return Boolean(filePath && existsSync(filePath));
}
