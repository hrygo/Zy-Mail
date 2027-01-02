/**
 * Pure `node:fs` static discovery (< 500ms, zero child processes), 60s static
 * cache with live memory auth & outdated-binary overlays, camelCase 5-state ->
 * 3-state CLI wrapper probing (`lstatSync` first), and multi-target Skill hash
 * aggregation (02 §3.1, 03 §4.1).
 */
import { createHash } from "node:crypto";
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { detectSkillHosts } from "../../../../platform/skills/hosts.js";
import {
  CLI_FIX_COMMAND,
  CLI_WRAPPER_MARKER,
  CLI_WRAPPER_METADATA_FILE,
  CLI_WRAPPER_SUPPORTED_SCHEMA_VERSIONS,
  STATIC_DISCOVERY_CACHE_TTL_MS,
} from "./constants.js";
import { validateExecutableBinaryPath } from "./env-builder.js";
import {
  executableExtensionsForPlatform,
  getProviderSpec,
  listProviderSpecs,
  resolveExtendedPathDirs,
  resolveHeadlessArgs,
  resolveInvocationForCustomBinary,
  resolvePlatformCandidateEntries,
} from "./registry.js";

const DEFAULT_CLI_ENTRY_PATH = resolve(
  fileURLToPath(new URL("../../../../../bin/zy-mail.js", import.meta.url)),
);

const IGNORED_AUTH_DIR_ENTRIES = new Set([
  "skills",
  ".zy-mail-backups",
  ".zy-mail-skill.lock",
  ".zy-mail-skill.lock.reclaim",
  ".DS_Store",
  "Thumbs.db",
]);

const WINDOWS_EXEC_EXTENSIONS = new Set([".exe", ".cmd", ".bat"]);

function isRegularFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(filePath, platform = process.platform) {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return null;
    if (platform === "win32") {
      if (!WINDOWS_EXEC_EXTENSIONS.has(extname(filePath).toLowerCase())) return null;
    } else {
      accessSync(filePath, fsConstants.X_OK);
    }
    const realPath = realpathSync(filePath);
    const realStat = statSync(realPath);
    return { path: filePath, realPath, mtimeMs: realStat.mtimeMs };
  } catch {
    return null;
  }
}

function stripWin32ExtendedPrefix(value) {
  return value
    .replace(/^\\\\\?\\UNC\\/i, "\\\\")
    .replace(/^\\\\\?\\/, "");
}

function normalizePathForCompare(targetPath, platform = process.platform) {
  const raw = platform === "win32" ? stripWin32ExtendedPrefix(String(targetPath)) : String(targetPath);
  let candidate = resolve(raw);
  try {
    candidate = realpathSync(candidate);
  } catch {
    // Compare resolved form if target does not exist.
  }
  if (platform === "win32") {
    return stripWin32ExtendedPrefix(candidate).toLowerCase();
  }
  return candidate;
}

function sha256File(filePath) {
  try {
    if (!statSync(filePath).isFile()) return null;
    return createHash("sha256").update(readFileSync(filePath)).digest("hex");
  } catch {
    return null;
  }
}

/**
 * Re-export custom binary path validator for discovery / connect callers.
 */
export function validateCustomBinaryPath(rawPath, { zymailHome = null, platform = process.platform } = {}) {
  return validateExecutableBinaryPath(rawPath, {
    zymailHome,
    platform,
    errorCode: "CUSTOM_BINARY_INVALID",
    errorStatus: 409,
  });
}

/**
 * Independent read-only Sidecar CLI Wrapper probe aligned 1:1 with Tauri's
 * `CliWrapperMetadata` (`#[serde(rename_all = "camelCase")]`) and 5-state ->
 * 3-state mapping (03 §4.1).
 *
 * CRITICAL: ALWAYS calls `lstatSync` first (never `existsSync` before
 * `lstatSync`) so dangling symlinks are reported as `conflict`, never
 * `not_installed`.
 */
export function probeCliWrapperHealth({
  zymailHome,
  home = homedir(),
  env = process.env,
  platform = process.platform,
  appVersion = null,
  nodePath = null,
  cliEntryPath = null,
} = {}) {
  const wrapperPath = platform === "win32"
    ? join(env?.APPDATA || join(home, "AppData", "Roaming"), "npm", "zy-mail.cmd")
    : join(home, ".local", "bin", "zy-mail");
  const metadataPath = join(zymailHome, CLI_WRAPPER_METADATA_FILE);

  // Step 1: lstatSync first (dangling symlink -> conflict, ENOENT -> not_installed).
  let wrapperStat;
  try {
    wrapperStat = lstatSync(wrapperPath);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return {
        rawState: "not_installed",
        cli: "needs_fix",
        wrapperPath,
        metadataPath,
        metadata: null,
      };
    }
    return {
      rawState: "conflict",
      cli: "conflict",
      wrapperPath,
      metadataPath,
      metadata: null,
    };
  }

  // Step 2: symlinks (including dangling) or non-regular files -> conflict.
  if (wrapperStat.isSymbolicLink() || !wrapperStat.isFile()) {
    return {
      rawState: "conflict",
      cli: "conflict",
      wrapperPath,
      metadataPath,
      metadata: null,
    };
  }

  // Step 3: wrapper content must contain CLI_WRAPPER_MARKER.
  let wrapperContent = "";
  try {
    wrapperContent = readFileSync(wrapperPath, "utf8");
  } catch {
    return {
      rawState: "conflict",
      cli: "conflict",
      wrapperPath,
      metadataPath,
      metadata: null,
    };
  }
  if (!wrapperContent.includes(CLI_WRAPPER_MARKER)) {
    return {
      rawState: "conflict",
      cli: "conflict",
      wrapperPath,
      metadataPath,
      metadata: null,
    };
  }

  // Step 4: managed wrapper confirmed; inspect cli-wrapper.json.
  let metaStat;
  try {
    metaStat = lstatSync(metadataPath);
  } catch (err) {
    if (err?.code === "ENOENT") {
      // Managed wrapper exists with marker but metadata is missing -> needs_renewal.
      return {
        rawState: "needs_renewal",
        cli: "needs_fix",
        wrapperPath,
        metadataPath,
        metadata: null,
      };
    }
    return {
      rawState: "corrupt",
      cli: "needs_fix",
      wrapperPath,
      metadataPath,
      metadata: null,
    };
  }

  if (!metaStat.isFile()) {
    return {
      rawState: "corrupt",
      cli: "needs_fix",
      wrapperPath,
      metadataPath,
      metadata: null,
    };
  }

  let metadata;
  try {
    metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
  } catch {
    return {
      rawState: "corrupt",
      cli: "needs_fix",
      wrapperPath,
      metadataPath,
      metadata: null,
    };
  }

  const isNonEmptyString = (val) => typeof val === "string" && val.trim().length > 0;
  const schemaValid = Boolean(
    metadata
    && typeof metadata === "object"
    && !Array.isArray(metadata)
    && Number.isInteger(metadata.schemaVersion)
    && CLI_WRAPPER_SUPPORTED_SCHEMA_VERSIONS.has(metadata.schemaVersion)
    && isNonEmptyString(metadata.appVersion)
    && isNonEmptyString(metadata.wrapperPath)
    && isNonEmptyString(metadata.nodePath)
    && isNonEmptyString(metadata.entryPath)
    && (metadata.appExecutablePath === undefined || typeof metadata.appExecutablePath === "string")
    && typeof metadata.installedAtEpochSeconds === "number"
    && Number.isSafeInteger(metadata.installedAtEpochSeconds)
    && metadata.installedAtEpochSeconds >= 0,
  );

  if (!schemaValid) {
    return {
      rawState: "corrupt",
      cli: "needs_fix",
      wrapperPath,
      metadataPath,
      metadata: null,
    };
  }

  // Step 5: verify wrapperPath match, target existence, appVersion, and expected nodePath/entryPath.
  const wrapperPathMatches = normalizePathForCompare(metadata.wrapperPath, platform)
    === normalizePathForCompare(wrapperPath, platform);
  const nodeExists = existsSync(metadata.nodePath);
  const entryExists = existsSync(metadata.entryPath);
  const versionMatches = !appVersion || metadata.appVersion === appVersion;
  const nodePathMatches = !nodePath
    || normalizePathForCompare(metadata.nodePath, platform) === normalizePathForCompare(nodePath, platform);
  const entryPathMatches = !cliEntryPath
    || normalizePathForCompare(metadata.entryPath, platform) === normalizePathForCompare(cliEntryPath, platform);

  if (!wrapperPathMatches || !nodeExists || !entryExists || !versionMatches || !nodePathMatches || !entryPathMatches) {
    return {
      rawState: "needs_renewal",
      cli: "needs_fix",
      wrapperPath,
      metadataPath,
      metadata,
    };
  }

  return {
    rawState: "installed",
    cli: "ready",
    wrapperPath,
    metadataPath,
    metadata,
  };
}

/**
 * Multi-target Skill health aggregation using the same `detectSkillHosts`
 * expansion as the installer (03 §4.1).
 */
export function probeSkillHealth({
  spec,
  sourceDir,
  home = homedir(),
  env = process.env,
  platform = process.platform,
} = {}) {
  if (!spec || !sourceDir) return "missing";
  const sourceSkillPath = join(sourceDir, "SKILL.md");
  const expectedHash = sha256File(sourceSkillPath);
  if (!expectedHash) return "missing";

  const targets = detectSkillHosts({
    home,
    env,
    platform,
    onlyHosts: spec.hostIds,
    ensureHostParents: true,
  }).filter((host) => host.deployable !== false);

  if (targets.length === 0) return "missing";

  const primarySkillPath = join(targets[0].path, "SKILL.md");
  const primaryHash = sha256File(primarySkillPath);
  if (!primaryHash) return "missing";

  for (const target of targets) {
    const hash = sha256File(join(target.path, "SKILL.md"));
    if (!hash || hash !== expectedHash) {
      return "outdated";
    }
  }
  return "current";
}

function hasHostOwnedEntries(dirPath) {
  try {
    if (!statSync(dirPath).isDirectory()) return false;
    const entries = readdirSync(dirPath);
    return entries.some(
      (name) => !IGNORED_AUTH_DIR_ENTRIES.has(name) && !name.startsWith(".zy-mail-skill.lock.stale-"),
    );
  } catch {
    return false;
  }
}

/**
 * Pure existence-based static auth clues (03 §4.1). Never reads secret
 * contents and ignores Zy-Mail's own `skills`, `.zy-mail-backups`, `.DS_Store`,
 * and `Thumbs.db` entries.
 */
export function probeStaticAuthClue({
  providerId,
  home = homedir(),
  env = process.env,
  platform = process.platform,
} = {}) {
  if (providerId === "workbuddy") {
    if (hasHostOwnedEntries(join(home, ".workbuddy")) || hasHostOwnedEntries(join(home, ".codebuddy"))) {
      return "likely_ready";
    }
    return "unknown";
  }

  if (providerId === "codex") {
    if (isRegularFile(join(home, ".codex", "auth.json")) || Boolean(env?.OPENAI_API_KEY?.trim())) {
      return "likely_ready";
    }
    return "unknown";
  }

  if (providerId === "claude") {
    if (
      isRegularFile(join(home, ".claude", ".credentials.json"))
      || isRegularFile(join(home, ".claude.json"))
      || Boolean(env?.ANTHROPIC_API_KEY?.trim())
    ) {
      return "likely_ready";
    }
    return "unknown";
  }

  if (providerId === "antigravity") {
    const xdgConfigHome = env?.XDG_CONFIG_HOME?.trim();
    if (
      hasHostOwnedEntries(join(home, ".gemini", "antigravity"))
      || hasHostOwnedEntries(join(home, ".config", "antigravity"))
      || Boolean(xdgConfigHome && hasHostOwnedEntries(join(xdgConfigHome, "antigravity")))
    ) {
      return "likely_ready";
    }
    return "unknown";
  }

  if (providerId === "opencode") {
    const xdgDataHome = env?.XDG_DATA_HOME?.trim();
    const localAppData = platform === "win32" ? env?.LOCALAPPDATA?.trim() : "";
    const candidates = [
      xdgDataHome ? join(xdgDataHome, "opencode", "auth.json") : null,
      localAppData ? join(localAppData, "opencode", "auth.json") : null,
      join(home, ".local", "share", "opencode", "auth.json"),
    ].filter(Boolean);
    if (candidates.some((filePath) => isRegularFile(filePath))) {
      return "likely_ready";
    }
    return "unknown";
  }

  return "unknown";
}

function searchPathForBinary(binaryName, searchDirs, platform = process.platform) {
  const extensions = executableExtensionsForPlatform(platform);
  const hasKnownExt = platform === "win32" && WINDOWS_EXEC_EXTENSIONS.has(extname(binaryName).toLowerCase());

  for (const dir of searchDirs) {
    if (!dir) continue;
    if (hasKnownExt) {
      const hit = isExecutableFile(join(dir, binaryName), platform);
      if (hit) return hit;
      continue;
    }
    for (const ext of extensions) {
      const hit = isExecutableFile(join(dir, `${binaryName}${ext}`), platform);
      if (hit) return hit;
    }
  }
  return null;
}

function collectSearchPathDirs({ home, env, platform, includeSystemDirs = true }) {
  const rawPath = String(env?.PATH ?? env?.Path ?? "");
  const pathDelimiter = platform === "win32" ? ";" : ":";
  const envDirs = rawPath ? rawPath.split(pathDelimiter).filter(Boolean) : [];
  const extended = resolveExtendedPathDirs({ home, env, platform, includeSystemDirs });
  const seen = new Set();
  const dirs = [];
  for (const dir of [...envDirs, ...extended]) {
    const key = platform === "win32" ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    dirs.push(dir);
  }
  return dirs;
}

function probeProviderBinary(spec, {
  customBinaryPath = null,
  searchDirs,
  home,
  env,
  platform,
  zymailHome,
  systemApplicationsDir = "/Applications",
}) {
  // 1. Explicit custom binary path takes top priority.
  if (typeof customBinaryPath === "string" && customBinaryPath.trim() !== "") {
    try {
      const trimmedCustom = customBinaryPath.trim();
      const validated = validateCustomBinaryPath(trimmedCustom, { zymailHome, platform });
      const invocation = resolveInvocationForCustomBinary(spec, trimmedCustom, validated.realPath, { platform });
      return {
        runtime: invocation.transport === "headless" ? "headless_ready" : "acp_ready",
        transport: invocation.transport,
        binaryPath: validated.realPath,
        args: invocation.args,
        mtimeMs: validated.mtimeMs,
        source: "custom",
      };
    } catch {
      return {
        runtime: "not_installed",
        transport: null,
        binaryPath: null,
        args: [],
        mtimeMs: null,
        source: "custom_invalid",
      };
    }
  }

  // 2. ACP commands on extended PATH.
  for (const cmd of spec.acpCommands) {
    const hit = searchPathForBinary(cmd.binary, searchDirs, platform);
    if (hit) {
      return {
        runtime: "acp_ready",
        transport: "acp",
        binaryPath: hit.realPath,
        args: [...cmd.args],
        mtimeMs: hit.mtimeMs,
        source: "path",
      };
    }
  }

  // 3. Platform-specific app bundle / standard install locations (ACP).
  for (const entry of resolvePlatformCandidateEntries(spec, { home, env, platform, systemApplicationsDir })) {
    const hit = isExecutableFile(entry.path, platform);
    if (hit) {
      return {
        runtime: entry.transport === "headless" ? "headless_ready" : "acp_ready",
        transport: entry.transport,
        binaryPath: hit.realPath,
        args: [...entry.args],
        mtimeMs: hit.mtimeMs,
        source: "platform",
      };
    }
  }

  // 4. Controlled read-only headless fallback (Codex / Claude only).
  if (spec.headlessCommand) {
    const hit = searchPathForBinary(spec.headlessCommand.binary, searchDirs, platform);
    if (hit) {
      return {
        runtime: "headless_ready",
        transport: "headless",
        binaryPath: hit.realPath,
        args: resolveHeadlessArgs(spec, platform),
        mtimeMs: hit.mtimeMs,
        source: "path_headless",
      };
    }
  }

  return {
    runtime: "not_installed",
    transport: null,
    binaryPath: null,
    args: [],
    mtimeMs: null,
    source: "none",
  };
}

export class AgentDiscoveryService {
  #zymailHome;
  #home;
  #env;
  #platform;
  #skillSourceDir;
  #appVersion;
  #nodePath;
  #cliEntryPath;
  #cacheTtlMs;
  #nowFn;
  #includeSystemDirs;
  #systemApplicationsDir;
  #staticCache = null;
  #authStateMap = new Map();
  #outdatedBinaryMap = new Map();

  constructor({
    zymailHome,
    home = homedir(),
    env = process.env,
    platform = process.platform,
    skillSourceDir,
    appVersion = null,
    nodePath = process.execPath,
    cliEntryPath = DEFAULT_CLI_ENTRY_PATH,
    cacheTtlMs = STATIC_DISCOVERY_CACHE_TTL_MS,
    nowFn = () => Date.now(),
    includeSystemDirs = true,
    systemApplicationsDir = "/Applications",
  } = {}) {
    this.#zymailHome = zymailHome;
    this.#home = home;
    this.#env = env;
    this.#platform = platform;
    this.#skillSourceDir = skillSourceDir;
    this.#appVersion = appVersion;
    this.#nodePath = nodePath;
    this.#cliEntryPath = cliEntryPath;
    this.#cacheTtlMs = cacheTtlMs;
    this.#nowFn = nowFn;
    this.#includeSystemDirs = Boolean(includeSystemDirs);
    this.#systemApplicationsDir = systemApplicationsDir;
  }

  invalidateStaticCache() {
    this.#staticCache = null;
  }

  markAuthVerified(providerId) {
    this.#authStateMap.set(providerId, "verified");
  }

  markAuthRequired(providerId) {
    this.#authStateMap.set(providerId, "auth_required");
  }

  /**
   * Clear stale `auth_required` after a clean handshake without falsely
   * promoting to `verified` (which requires a real completed model turn).
   */
  clearAuthRequiredIfStale(providerId) {
    if (this.#authStateMap.get(providerId) === "auth_required") {
      this.#authStateMap.delete(providerId);
    }
  }

  getAuthStateOverride(providerId) {
    return this.#authStateMap.get(providerId) ?? null;
  }

  #outdatedKey(binaryPath, mtimeMs) {
    return `${binaryPath}::${Math.trunc(Number(mtimeMs) || 0)}`;
  }

  markBinaryOutdated(binaryPath, mtimeMs) {
    if (!binaryPath || mtimeMs == null) return;
    this.#outdatedBinaryMap.set(this.#outdatedKey(binaryPath, mtimeMs), true);
  }

  clearBinaryOutdated(binaryPath, mtimeMs) {
    if (!binaryPath || mtimeMs == null) return;
    this.#outdatedBinaryMap.delete(this.#outdatedKey(binaryPath, mtimeMs));
  }

  isBinaryOutdated(binaryPath, mtimeMs) {
    if (!binaryPath || mtimeMs == null) return false;
    return this.#outdatedBinaryMap.has(this.#outdatedKey(binaryPath, mtimeMs));
  }

  #buildCacheKey(connectionsByProvider) {
    const parts = listProviderSpecs().map((spec) => {
      const conn = connectionsByProvider?.get?.(spec.providerId) ?? null;
      return `${spec.providerId}:${conn?.customBinaryPath ?? ""}`;
    });
    return parts.join("|");
  }

  #runStaticFsProbes(connectionsByProvider) {
    const cliHealth = probeCliWrapperHealth({
      zymailHome: this.#zymailHome,
      home: this.#home,
      env: this.#env,
      platform: this.#platform,
      appVersion: this.#appVersion,
      nodePath: this.#nodePath,
      cliEntryPath: this.#cliEntryPath,
    });
    const searchDirs = collectSearchPathDirs({
      home: this.#home,
      env: this.#env,
      platform: this.#platform,
      includeSystemDirs: this.#includeSystemDirs,
    });

    const byProvider = new Map();
    for (const spec of listProviderSpecs()) {
      const conn = connectionsByProvider?.get?.(spec.providerId) ?? null;
      const binaryProbe = probeProviderBinary(spec, {
        customBinaryPath: conn?.customBinaryPath ?? null,
        searchDirs,
        home: this.#home,
        env: this.#env,
        platform: this.#platform,
        zymailHome: this.#zymailHome,
        systemApplicationsDir: this.#systemApplicationsDir,
      });
      const skill = probeSkillHealth({
        spec,
        sourceDir: this.#skillSourceDir,
        home: this.#home,
        env: this.#env,
        platform: this.#platform,
      });
      const staticAuth = probeStaticAuthClue({
        providerId: spec.providerId,
        home: this.#home,
        env: this.#env,
        platform: this.#platform,
      });
      byProvider.set(spec.providerId, {
        binaryProbe,
        skill,
        staticAuth,
      });
    }

    return {
      key: this.#buildCacheKey(connectionsByProvider),
      expiresAt: this.#nowFn() + this.#cacheTtlMs,
      cliHealth,
      byProvider,
    };
  }

  /**
   * Perform pure-fs static discovery with 60s cache + live in-memory auth and
   * `(binaryPath, mtimeMs)` outdated-binary overlays.
   */
  discoverStatic({ connectionsByProvider = new Map(), refresh = false } = {}) {
    const cacheKey = this.#buildCacheKey(connectionsByProvider);
    const now = this.#nowFn();
    const cacheValid = !refresh
      && this.#staticCache !== null
      && this.#staticCache.key === cacheKey
      && now < this.#staticCache.expiresAt;

    if (!cacheValid) {
      this.#staticCache = this.#runStaticFsProbes(connectionsByProvider);
    }

    const { cliHealth, byProvider } = this.#staticCache;
    const providers = [];

    for (const spec of listProviderSpecs()) {
      const conn = connectionsByProvider?.get?.(spec.providerId) ?? null;
      const probe = byProvider.get(spec.providerId);
      const bp = probe.binaryProbe;

      let effectiveRuntime = bp.runtime;
      if (bp.binaryPath && this.isBinaryOutdated(bp.binaryPath, bp.mtimeMs)) {
        effectiveRuntime = "outdated_binary";
      }

      const activeTransport = effectiveRuntime === "acp_ready"
        ? "acp"
        : (effectiveRuntime === "headless_ready" ? "headless" : null);

      const authOverride = this.#authStateMap.get(spec.providerId) ?? null;
      const effectiveAuth = authOverride ?? probe.staticAuth;

      providers.push({
        providerId: spec.providerId,
        displayName: spec.displayName,
        priority: spec.priority,
        enabled: Boolean(conn?.enabled),
        isDefault: Boolean(conn?.isDefault),
        preferredTransport: conn?.preferredTransport ?? "acp",
        activeTransport,
        customBinaryPath: conn?.customBinaryPath ?? null,
        minVersionHint: spec.minVersionHint,
        installPageUrl: spec.installPageUrl,
        acpUpgradeCommand: effectiveRuntime === "headless_ready" ? spec.acpUpgradeCommand : null,
        health: {
          runtime: effectiveRuntime,
          auth: effectiveAuth,
          cli: cliHealth.cli,
          skill: probe.skill,
          cliFixCommand: cliHealth.cli === "ready" ? null : CLI_FIX_COMMAND,
          loginHint: (effectiveAuth === "auth_required" || effectiveAuth === "unknown")
            ? spec.loginHint
            : null,
        },
      });
    }

    return {
      cliHealth,
      providers,
    };
  }

  /**
   * Resolve and freshly validate the binary + args to spawn right now for a
   * provider (never relies on stale cached executable paths).
   */
  resolveRuntimeExecutable(providerId, { customBinaryPath = null } = {}) {
    const spec = getProviderSpec(providerId);
    if (!spec) return null;
    const searchDirs = collectSearchPathDirs({
      home: this.#home,
      env: this.#env,
      platform: this.#platform,
      includeSystemDirs: this.#includeSystemDirs,
    });
    const probe = probeProviderBinary(spec, {
      customBinaryPath,
      searchDirs,
      home: this.#home,
      env: this.#env,
      platform: this.#platform,
      zymailHome: this.#zymailHome,
      systemApplicationsDir: this.#systemApplicationsDir,
    });
    const outdated = Boolean(probe.binaryPath && this.isBinaryOutdated(probe.binaryPath, probe.mtimeMs));
    return {
      ...probe,
      outdated,
    };
  }
}

export function createDiscoveryService(options) {
  return new AgentDiscoveryService(options);
}
