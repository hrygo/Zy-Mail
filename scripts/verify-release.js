#!/usr/bin/env node
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix, resolve, sep, win32 } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { chromium } from "playwright-core";
import { unzipSync } from "fflate";
import {
  DEFAULT_WEBUI_HEALTH_TIMEOUT_MS,
  WINDOWS_WEBUI_HEALTH_TIMEOUT_MS,
  waitForWebuiHealth,
} from "../src/install/health.js";
import { installPaths } from "../src/install/paths.js";
import { activateVersion } from "../src/install/runtime.js";
import { safeSpawn, safeSpawnSync } from "../src/install/process.js";
import { createDatabase } from "../src/db/driver.js";
import { KNOWLEDGE_V2_TABLES, readSchemaState, verifySchemaV2 } from "../src/db/schema-v2.js";
import { validateProductProfileDocument } from "../src/product-profile.js";
import { validateRecipientPolicyDocument } from "../src/policy/recipient-policy.js";
import { verifyReleaseManifest, safePath } from "../src/release/manifest.js";
import { BUILD_INFO_FILE, parseBuildInfo } from "../src/release/build-info.js";
import { UNIX_RELEASE_EXECUTABLE_FILES } from "../src/release/bundle-layout.js";
import { assertReleaseDirectory } from "../src/release/artifacts.js";
import { PLATFORM_USER_BUNDLE_FILES, sharedManifestFiles } from "./build-release.js";
import { createSyntheticPolicySidecar } from "./release-policy-fixture.js";
import { validatePublishedArtifact } from "./validate-skill.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function run(command, args, options = {}) {
  const result = safeSpawnSync(command, args, { encoding: "utf8", ...options });
  if (result.error) throw result.error;
  return result;
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function browserCachePath() {
  const executable = chromium.executablePath();
  if (!existsSync(executable)) return "";
  const marker = `${sep}ms-playwright${sep}`;
  const index = executable.indexOf(marker);
  return index >= 0 ? executable.slice(0, index + marker.length - 1) : "";
}

function policyVerificationError(message, cause) {
  const error = new Error(`RELEASE_VERIFY_FAILED: ${message}`, cause ? { cause } : undefined);
  error.code = "RELEASE_POLICY_INVALID";
  return error;
}

function readEmbeddedPolicyVerification(bundleRoot) {
  const embeddedRoot = join(bundleRoot, "policies");
  let embeddedStat;
  try { embeddedStat = lstatSync(embeddedRoot); }
  catch (error) {
    if (error?.code === "ENOENT") return null;
    throw policyVerificationError("embedded policy configuration is invalid", error);
  }
  let entries;
  try {
    if (!embeddedStat.isDirectory()) throw new Error("policies is not a directory");
    entries = readdirSync(embeddedRoot, { withFileTypes: true });
  } catch (error) {
    throw policyVerificationError("embedded policy configuration is invalid", error);
  }
  const expectedFiles = new Set(["recipient-policy.json", "product-profile.json"]);
  if (entries.length !== expectedFiles.size || entries.some((entry) => !entry.isFile() || !expectedFiles.has(entry.name))) {
    throw policyVerificationError("embedded policy configuration is incomplete");
  }

  let policy;
  let profile;
  try {
    policy = validateRecipientPolicyDocument(JSON.parse(readFileSync(join(embeddedRoot, "recipient-policy.json"), "utf8")));
    profile = validateProductProfileDocument(JSON.parse(readFileSync(join(embeddedRoot, "product-profile.json"), "utf8")));
  } catch (error) {
    throw policyVerificationError("embedded policy or product profile is invalid", error);
  }
  // A complete internal bundle carries both copies for fresh installs.
  // They must agree so either first-install route provisions the same policy.
  const sidecar = readPolicySidecarVerification(bundleRoot, policy);
  if (!sidecar) {
    throw policyVerificationError(`bundle is missing packages/zymail-private-policy-${policy.policy_version}.zip`);
  }
  return {
    source: "side-by-side",
    expectedPolicyVersion: policy.policy_version,
    packagePath: sidecar.path,
    profileId: profile.profile_id,
    policyPath: join(embeddedRoot, "recipient-policy.json"),
    profilePath: join(embeddedRoot, "product-profile.json"),
  };
}

function readPolicySidecarVerification(bundleRoot, embeddedPolicy) {
  const relative = `packages/zymail-private-policy-${embeddedPolicy.policy_version}.zip`;
  const path = join(bundleRoot, "packages", `zymail-private-policy-${embeddedPolicy.policy_version}.zip`);
  if (!existsSync(path)) return null;
  let entries;
  try {
    entries = unzipSync(readFileSync(path));
  } catch (error) {
    throw policyVerificationError(`policy sidecar ${relative} could not be read`, error);
  }
  const manifestBytes = entries["manifest.json"];
  const policyBytes = entries["recipient-policy.json"];
  const profileBytes = entries["product-profile.json"];
  if (!manifestBytes || !policyBytes || !profileBytes) {
    throw policyVerificationError(`policy sidecar ${relative} must contain its manifest, policy and profile`);
  }
  let manifest;
  let packedPolicy;
  try {
    manifest = JSON.parse(Buffer.from(manifestBytes).toString("utf8"));
    packedPolicy = validateRecipientPolicyDocument(JSON.parse(Buffer.from(policyBytes).toString("utf8")));
  } catch (error) {
    throw policyVerificationError(`policy sidecar ${relative} is invalid`, error);
  }
  if (manifest.policy_version !== embeddedPolicy.policy_version) {
    throw policyVerificationError(`policy sidecar ${relative} declares version ${manifest.policy_version} instead of ${embeddedPolicy.policy_version}`);
  }
  if (JSON.stringify(packedPolicy) !== JSON.stringify(embeddedPolicy)) {
    throw policyVerificationError(`policy sidecar ${relative} does not match the embedded recipient policy`);
  }
  return { path, relative };
}

/**
 * Prepare the policy input for the release install gate.
 *
 * Embedded policy/profile files are validated in place. A neutral bundle gets
 * a synthetic sidecar only after its original manifest has passed verification;
 * the sidecar stays in the extracted temporary bundle and never enters dist.
 */
export function prepareReleasePolicyVerification({
  bundleRoot,
  workDir,
  appVersion,
  manifestCheck = null,
} = {}) {
  if (!bundleRoot) throw new TypeError("release policy verification requires a bundle root");
  try {
    if (!lstatSync(bundleRoot).isDirectory()) throw new Error("bundle root is not a directory");
  } catch (error) {
    throw policyVerificationError("bundle root is invalid", error);
  }
  const embedded = readEmbeddedPolicyVerification(bundleRoot);
  if (embedded) return embedded;
  if (manifestCheck?.ok !== true) {
    throw policyVerificationError("bundle manifest integrity must pass before policy preparation");
  }
  if (!workDir || !appVersion) throw new TypeError("neutral policy verification requires workDir and appVersion");

  const packageRoot = join(bundleRoot, "packages");
  try {
    const packageStat = lstatSync(packageRoot);
    if (!packageStat.isDirectory()) throw new Error("packages is not a directory");
  } catch (error) {
    if (error?.code !== "ENOENT") throw policyVerificationError("neutral bundle package directory is invalid", error);
  }
  const policyVersion = appVersion;
  const packagePath = createSyntheticPolicySidecar({
    // The sidecar must live outside the extracted bundle: the installer
    // verifies the bundle manifest before activation, and anything added to
    // bundleRoot/packages after the release check reads as an extra file.
    // install.js takes --policy-package explicitly, so placement outside the
    // bundle keeps discovery honest without touching manifest bytes.
    workspace: join(workDir, "private-policy-workspace"),
    outputDirectory: join(workDir, "private-policy-packages"),
    appVersion,
    policyVersion,
  });
  return {
    source: "synthetic-sidecar",
    expectedPolicyVersion: policyVersion,
    packagePath,
  };
}

/** The harness always passes --policy-package, including bundled sidecars. */
export function assertInstalledReleasePolicy(policy, verification) {
  if (policy?.policy_ready !== true || policy?.profile_ready !== true ||
      policy?.policy_version !== verification.expectedPolicyVersion ||
      policy?.source !== "explicit") {
    throw new Error(`RELEASE_VERIFY_FAILED: ${verification.source} policy was not installed with its product profile`);
  }
}

export function createIsolatedInstallContext({
  workDir,
  isolatedHome,
  platform = process.platform,
  baseEnv = process.env,
  cachePath = "",
  npmOffline = false,
} = {}) {
  if (!workDir || !isolatedHome) throw new TypeError("release verification requires isolated work and home directories");
  const pathApi = platform === "win32" ? win32 : posix;
  const env = {
    ...baseEnv,
    HOME: isolatedHome,
    USERPROFILE: isolatedHome,
    ZYMAIL_HOME: pathApi.join(isolatedHome, ".zymail"),
    XDG_DATA_HOME: pathApi.join(isolatedHome, ".local", "share"),
    npm_config_cache: pathApi.join(workDir, "npm-cache"),
    npm_config_offline: npmOffline ? "true" : "false",
    npm_config_audit: "false",
    npm_config_fund: "false",
    SHELL: "/bin/sh",
    ...(platform === "win32" ? {
      LOCALAPPDATA: pathApi.join(isolatedHome, "AppData", "Local"),
      APPDATA: pathApi.join(isolatedHome, "AppData", "Roaming"),
    } : {}),
    ...(cachePath ? { PLAYWRIGHT_BROWSERS_PATH: cachePath } : {}),
  };
  const paths = installPaths({
    home: isolatedHome,
    xdgDataHome: env.XDG_DATA_HOME,
    localAppData: env.LOCALAPPDATA,
    appData: env.APPDATA,
    platform,
    zymailHome: env.ZYMAIL_HOME,
  });
  return { env, paths };
}

const isolatedWebuiConfig = "[webui]\nbackground_sync = false\n";

/** A release smoke test must never contact the mail server from its fixture. */
export function prepareIsolatedWebuiConfig(zymailHome) {
  mkdirSync(zymailHome, { recursive: true });
  const configPath = join(zymailHome, "config.toml");
  writeFileSync(configPath, isolatedWebuiConfig, { flag: "wx", mode: 0o600 });
  return configPath;
}

export function assertIsolatedWebuiConfig(zymailHome) {
  if (readFileSync(join(zymailHome, "config.toml"), "utf8") !== isolatedWebuiConfig) {
    throw new Error("RELEASE_VERIFY_FAILED: isolated WebUI background sync guard changed");
  }
}

/**
 * Read the epoch out of the database the installed product actually created.
 *
 * The storage claim is about what ships, so it is checked on the artifact's own
 * first start rather than on this repository's checkout: the installer runs,
 * the WebUI boots, and the database it wrote has to be epoch 2 with the seven
 * knowledge tables and the fifty-one-table baseline. A build that packages an
 * old schema or an old initialiser fails here rather than on the user's machine.
 */
export function inspectInstalledEpoch(dbPath) {
  if (!existsSync(dbPath)) {
    throw new Error("RELEASE_VERIFY_FAILED: the installed product did not create its database");
  }
  const db = createDatabase(dbPath, { readonly: true });
  try {
    const state = readSchemaState(db);
    const verified = verifySchemaV2(db);
    const tables = new Set(db.prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    ).all().map((row) => row.name));
    const missing = KNOWLEDGE_V2_TABLES.filter((table) => !tables.has(table));
    return {
      state: state.state,
      epoch: state.epoch,
      ordinary_tables: verified.tables,
      mail_fts_tables: verified.mail_fts_tables?.length ?? 0,
      knowledge_tables: KNOWLEDGE_V2_TABLES.length - missing.length,
      missing,
      problems: verified.problems,
    };
  } finally {
    db.close();
  }
}

function verifyChecksums(distDir) {
  const lines = readFileSync(join(distDir, "SHA256SUMS"), "utf8").trim().split(/\r?\n/);
  for (const line of lines) {
    const match = line.trim().match(/^([a-f0-9]{64})  (\S+)$/i);
    const expected = match?.[1];
    const file = match?.[2];
    if (!/^[a-f0-9]{64}$/i.test(expected || "") || !file || file !== basename(file)) {
      throw new Error("RELEASE_VERIFY_FAILED: invalid checksum manifest entry");
    }
    const path = join(distDir, file);
    if (!existsSync(path) || sha256(path) !== expected) throw new Error(`RELEASE_VERIFY_FAILED: checksum mismatch for ${file}`);
  }
}

async function verifyRollback(root) {
  const paths = installPaths({ home: root, xdgDataHome: join(root, "data"), platform: "linux" });
  const oldDir = join(paths.versionsDir, "1.0.0");
  const nextDir = join(paths.versionsDir, "2.0.0");
  mkdirSync(oldDir, { recursive: true });
  mkdirSync(nextDir, { recursive: true });
  await activateVersion({ paths, versionDir: oldDir, verifyService: async () => true });
  const result = await activateVersion({ paths, versionDir: nextDir, verifyService: async () => false });
  if (result.ok || readlinkSync(paths.currentLink) !== oldDir) throw new Error("RELEASE_VERIFY_FAILED: rollback did not restore the previous version");
}

/**
 * 收掉本轮的隔离进程：先停 WebUI，再收拾它留下的浏览器残留。
 *
 * 隔离环境的首轮会话探活会自己拉起无头 Chromium，它比 WebUI 退得慢——进程没了，最后
 * 一两秒仍在往 browser-data 落缓存，此时直接 rmSync 会抛 ENOTEMPTY，把"没删干净"伪装成
 * 校验失败（本机 2026-09-18 连续三次复现，残留文件全是 Chromium 的 Cache 条目）。所以先按
 * "命令行里引用了本次临时目录"精确收进程，再做有限重试删除。删除失败只告警：上面的断言
 * 才是结论，收尾不该覆盖它。
 */
async function teardownIsolatedEnvironment(webui, workDir) {
  if (webui && webui.exitCode === null) {
    webui.kill("SIGTERM");
    await Promise.race([
      new Promise((resolve) => webui.once("exit", resolve)),
      new Promise((resolve) => setTimeout(resolve, 2_000)),
    ]);
    if (webui.exitCode === null) webui.kill("SIGKILL");
  }
  await terminateIsolatedProcesses(workDir);
  return removeIsolatedWorkDir(workDir);
}

/** 结束命令行里引用了本次隔离目录的残留进程（Chromium 等）：先 SIGTERM，超时再 SIGKILL。 */
async function terminateIsolatedProcesses(workDir) {
  if (process.platform === "win32") return;
  const list = () => {
    const snapshot = safeSpawnSync("ps", ["-Ao", "pid=,args="], { encoding: "utf8" });
    if (snapshot.status !== 0) return [];
    return String(snapshot.stdout || "")
      .split("\n")
      .filter((line) => line.includes(workDir))
      .map((line) => Number.parseInt(line.trim().split(/\s+/)[0], 10))
      .filter((pid) => Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid);
  };
  let pids = list();
  if (pids.length === 0) return;
  for (const pid of pids) {
    try { process.kill(pid, "SIGTERM"); } catch { /* 已经退出 */ }
  }
  for (let attempt = 0; attempt < 10 && pids.length > 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    pids = list();
  }
  for (const pid of pids) {
    try { process.kill(pid, "SIGKILL"); } catch { /* 已经退出 */ }
  }
}

/** 删除隔离目录：落盘尾巴可能还在，做有限重试；仍失败只告警并如实上报，不抛错。 */
async function removeIsolatedWorkDir(workDir) {
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      rmSync(workDir, { recursive: true, force: true });
      return true;
    } catch (error) {
      if (attempt === 5) {
        console.warn(`[release-verify] isolated work dir was not fully removed (result unaffected): ${workDir} — ${error.message}`);
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  return false;
}

/**
 * 当前工作区包含未提交的运行时源码改动（如并行开发）时，主仓库的
 * `migration_bundle_hash` 与已固定提交的构建标识不一致。在目标 commit
 * `source_revision` 的干净只读 worktree 中完成验收，避免并行工作树误报。
 */
function delegateToCleanSourceWorktree({ distDir, originalError }) {
  if (process.env.ZYMAIL_VERIFY_CLEAN_WORKTREE === "1") throw originalError;
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(distDir, "release-manifest.json"), "utf8"));
  } catch {
    throw originalError;
  }
  const sourceRevision = manifest?.build?.source_revision;
  if (typeof sourceRevision !== "string" || !/^[0-9a-f]{40,64}$/.test(sourceRevision)) {
    throw originalError;
  }
  const commitCheck = safeSpawnSync("git", ["cat-file", "-e", `${sourceRevision}^{commit}`], { cwd: ROOT, encoding: "utf8" });
  if (commitCheck.status !== 0) throw originalError;

  const headRev = safeSpawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).stdout?.trim();
  const dirtyClosure = safeSpawnSync(
    "git",
    ["status", "--porcelain", "--", "package.json", "bin", "src", "scripts/pipeline", "contracts", "schemas/knowledge-v2", "templates"],
    { cwd: ROOT, encoding: "utf8" },
  ).stdout?.trim();
  if (headRev === sourceRevision && !dirtyClosure) throw originalError;

  const wt = mkdtempSync(join(tmpdir(), "zymail-verify-src-wt-"));
  try {
    const addWt = safeSpawnSync("git", ["worktree", "add", "--detach", wt, sourceRevision], { cwd: ROOT, encoding: "utf8" });
    if (addWt.status !== 0) throw originalError;
    if (existsSync(join(ROOT, "node_modules")) && !existsSync(join(wt, "node_modules"))) {
      symlinkSync(join(ROOT, "node_modules"), join(wt, "node_modules"), "dir");
    }
    const child = safeSpawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        "const { verifyRelease } = await import(process.argv[1]); const result = await verifyRelease({ distDir: process.env.ZYMAIL_VERIFY_DIST_DIR }); process.stdout.write(JSON.stringify(result));",
        pathToFileURL(join(wt, "scripts", "verify-release.js")).href,
      ],
      {
        cwd: wt,
        encoding: "utf8",
        env: {
          ...process.env,
          ZYMAIL_VERIFY_DIST_DIR: resolve(distDir),
          ZYMAIL_VERIFY_CLEAN_WORKTREE: "1",
        },
      },
    );
    if (child.status !== 0) {
      const detail = String(child.stderr || child.stdout || "").trim();
      if (detail.includes("RELEASE_BOUNDARY_FAILED")) throw originalError;
      throw new Error(detail || originalError.message);
    }
    return JSON.parse(child.stdout);
  } finally {
    safeSpawnSync("git", ["worktree", "remove", "--force", wt], { cwd: ROOT, encoding: "utf8" });
    rmSync(wt, { recursive: true, force: true });
  }
}

/**
 * Extract a zip archive into `destinationRoot` after verifying each entry path
 * against directory traversal. Uses `fflate` rather than platform `unzip`
 * binaries so UTF-8 entry names survive extraction reliably on every OS.
 */
export function extractZipArchive(archivePath, destinationRoot) {
  const root = resolve(destinationRoot);
  mkdirSync(root, { recursive: true });
  const entries = unzipSync(readFileSync(archivePath));
  for (const [rawName, bytes] of Object.entries(entries)) {
    if (rawName.endsWith("/")) {
      const trimmed = rawName.replace(/\/+$/, "");
      if (!trimmed || trimmed === ".") continue;
      let relDir;
      try {
        relDir = safePath(trimmed);
      } catch (error) {
        throw new Error(`RELEASE_VERIFY_FAILED: ${error.message}`, { cause: error });
      }
      const dirTarget = resolve(root, relDir);
      if (!dirTarget.startsWith(root + sep)) {
        throw new Error(`RELEASE_VERIFY_FAILED: unsafe zip path ${rawName}`);
      }
      mkdirSync(dirTarget, { recursive: true });
      continue;
    }
    let rel;
    try {
      rel = safePath(rawName);
    } catch (error) {
      throw new Error(`RELEASE_VERIFY_FAILED: ${error.message}`, { cause: error });
    }
    const target = resolve(root, rel);
    if (!target.startsWith(root + sep)) {
      throw new Error(`RELEASE_VERIFY_FAILED: unsafe zip path ${rawName}`);
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, Buffer.from(bytes));
  }
}

/**
 * Verify that an extracted platform bundle carries every file designated for
 * its own platform, carries none of the exclusive files belonging to other
 * platforms, and preserves executable bits for Unix launchers on POSIX hosts.
 */
export function assertPlatformBundleLayout({ platform, root, hostPlatform = process.platform } = {}) {
  const expected = PLATFORM_USER_BUNDLE_FILES[platform];
  if (!expected) {
    throw new Error(`RELEASE_VERIFY_FAILED: unsupported bundle platform ${platform}`);
  }
  for (const rel of expected) {
    const full = join(root, rel);
    if (!existsSync(full) || !lstatSync(full).isFile()) {
      throw new Error(`RELEASE_VERIFY_FAILED: ${platform} bundle missing platform file ${rel}`);
    }
  }
  for (const [otherPlatform, otherFiles] of Object.entries(PLATFORM_USER_BUNDLE_FILES)) {
    if (otherPlatform === platform) continue;
    for (const rel of otherFiles) {
      if (existsSync(join(root, rel))) {
        throw new Error(`RELEASE_VERIFY_FAILED: ${platform} bundle must not include ${otherPlatform} file ${rel}`);
      }
    }
  }
  for (const rel of ["install.sh", "setup.ps1", "scripts/setup.ps1", "一键安装或更新.command", "一键安装或更新.bat", "极速安装与更新指南.md", "版本更新说明.md"]) {
    if (existsSync(join(root, rel))) {
      throw new Error(`RELEASE_VERIFY_FAILED: bundle includes retired file ${rel}`);
    }
  }
  if (platform === "macos-linux" && hostPlatform !== "win32") {
    for (const rel of UNIX_RELEASE_EXECUTABLE_FILES) {
      const stat = lstatSync(join(root, rel));
      if ((stat.mode & 0o111) === 0) {
        throw new Error(`RELEASE_VERIFY_FAILED: macos-linux bundle file ${rel} is not executable`);
      }
    }
  }
}

/**
 * Verify that outer `release-manifest.json` declares exact platform keys in
 * `bundle_files`, sets `files` to the shared intersection across platforms, and
 * closes the symmetric difference so only declared platform files and
 * `build-info.json` differ between bundles.
 */
export function assertOuterManifestBundleFiles(manifest) {
  if (!manifest?.bundle_files || typeof manifest.bundle_files !== "object" || Array.isArray(manifest.bundle_files)) {
    throw new Error("RELEASE_VERIFY_FAILED: outer manifest missing bundle_files");
  }
  const expectedPlatforms = Object.keys(PLATFORM_USER_BUNDLE_FILES).sort();
  const actualPlatforms = Object.keys(manifest.bundle_files).sort();
  if (JSON.stringify(actualPlatforms) !== JSON.stringify(expectedPlatforms)) {
    throw new Error(`RELEASE_VERIFY_FAILED: outer manifest bundle_files platforms mismatch (${actualPlatforms.join(", ")})`);
  }
  for (const platform of expectedPlatforms) {
    if (!Array.isArray(manifest.bundle_files[platform])) {
      throw new Error(`RELEASE_VERIFY_FAILED: outer manifest missing bundle_files.${platform}`);
    }
  }
  const expectedShared = sharedManifestFiles(expectedPlatforms.map((platform) => manifest.bundle_files[platform]));
  if (JSON.stringify(manifest.files) !== JSON.stringify(expectedShared)) {
    throw new Error("RELEASE_VERIFY_FAILED: outer manifest files must equal shared bundle_files intersection");
  }
  const sharedPaths = new Set(expectedShared.map((entry) => entry.path));
  for (const platform of expectedPlatforms) {
    const exclusiveActual = manifest.bundle_files[platform]
      .filter((entry) => !sharedPaths.has(entry.path))
      .map((entry) => entry.path)
      .sort();
    const exclusiveExpected = [...PLATFORM_USER_BUNDLE_FILES[platform], BUILD_INFO_FILE].sort();
    if (JSON.stringify(exclusiveActual) !== JSON.stringify(exclusiveExpected)) {
      throw new Error(
        `RELEASE_VERIFY_FAILED: ${platform} bundle non-shared entries mismatch (actual=${exclusiveActual.join(",")}; expected=${exclusiveExpected.join(",")})`,
      );
    }
  }
}

export async function verifyRelease({ distDir = resolve(process.env.ZYMAIL_VERIFY_DIST_DIR || join(ROOT, "dist")) } = {}) {
  try {
    assertReleaseDirectory({ distDir, allowLaunchers: resolve(distDir) === join(ROOT, "dist") });
  } catch (error) {
    if (/RELEASE_BOUNDARY_FAILED: build identity values are invalid/.test(error?.message || "")) {
      return delegateToCleanSourceWorktree({ distDir, originalError: error });
    }
    throw error;
  }
  verifyChecksums(distDir);
  const manifest = JSON.parse(readFileSync(join(distDir, "release-manifest.json"), "utf8"));
  if (manifest.product !== "zy-mail"
    || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(manifest.version || "")
    || !Array.isArray(manifest.artifacts)
    || !Array.isArray(manifest.files)) {
    throw new Error("RELEASE_VERIFY_FAILED: invalid release manifest");
  }
  if (manifest.artifacts.some(({ file }) => typeof file !== "string" || file !== basename(file))) {
    throw new Error("RELEASE_VERIFY_FAILED: unsafe artifact path in manifest");
  }
  const unixName = manifest.artifacts.find(({ file }) => file.endsWith("-macos-linux.tar.gz"))?.file;
  if (!unixName) throw new Error("RELEASE_VERIFY_FAILED: Unix user bundle missing from manifest");
  const windowsName = manifest.artifacts.find(({ file }) => file.endsWith("-windows.zip"))?.file;
  if (!windowsName) throw new Error("RELEASE_VERIFY_FAILED: Windows user bundle missing from manifest");
  assertOuterManifestBundleFiles(manifest);

  const workDir = mkdtempSync(join(tmpdir(), "zymail-release-verify-"));
  const unixBundleRoot = join(workDir, "bundle-macos-linux");
  const windowsBundleRoot = join(workDir, "bundle-windows");
  const isolatedHome = join(workDir, "home");
  mkdirSync(unixBundleRoot, { recursive: true });
  mkdirSync(windowsBundleRoot, { recursive: true });
  mkdirSync(isolatedHome, { recursive: true });
  let webui;
  try {
    const extraction = run("tar", ["-xzf", join(distDir, unixName), "-C", unixBundleRoot]);
    if (extraction.status !== 0) throw new Error(`RELEASE_VERIFY_FAILED: bundle extraction failed: ${extraction.stderr}`);
    extractZipArchive(join(distDir, windowsName), windowsBundleRoot);

    const bundleTargets = [
      { platform: "macos-linux", root: unixBundleRoot, expectedBuildKind: "user" },
      { platform: "windows", root: windowsBundleRoot, expectedBuildKind: "windows" },
    ];
    const bundleChecks = {};
    for (const { platform, root, expectedBuildKind } of bundleTargets) {
      const bundleManifestPath = join(root, "release-manifest.json");
      const bundleManifest = JSON.parse(readFileSync(bundleManifestPath, "utf8"));
      for (const field of ["cli_version", "skill_version", "contract_version", "minimum_cli_version"]) {
        if (manifest[field] !== bundleManifest[field]) {
          throw new Error(`RELEASE_VERIFY_FAILED: outer manifest ${field} does not match ${platform} bundle`);
        }
      }
      if (JSON.stringify(manifest.bundle_files[platform]) !== JSON.stringify(bundleManifest.files)) {
        throw new Error(`RELEASE_VERIFY_FAILED: outer manifest bundle_files.${platform} does not match ${platform} bundle`);
      }
      const manifestCheck = verifyReleaseManifest({ root, manifest: bundleManifest });
      if (!manifestCheck.ok) {
        throw new Error(`RELEASE_VERIFY_FAILED: ${platform} bundle manifest mismatch (${manifestCheck.mismatches[0]?.type || "unknown"})`);
      }
      const published = validatePublishedArtifact({ releaseRoot: root, allowInternalConfig: true });
      if (!published.ok) {
        throw new Error(`RELEASE_VERIFY_FAILED: ${platform} published artifact gate failed (${published.errors?.[0] || published.skill?.error || "unknown"})`);
      }
      assertPlatformBundleLayout({ platform, root });
      let buildInfo;
      try {
        buildInfo = parseBuildInfo(JSON.parse(readFileSync(join(root, BUILD_INFO_FILE), "utf8")));
      } catch (error) {
        throw new Error(`RELEASE_VERIFY_FAILED: ${platform} ${BUILD_INFO_FILE} is invalid: ${error.message}`, { cause: error });
      }
      if (buildInfo.version !== manifest.version) {
        throw new Error(`RELEASE_VERIFY_FAILED: ${platform} build-info version expected ${manifest.version}, got ${buildInfo.version}`);
      }
      if (buildInfo.build_kind !== expectedBuildKind) {
        throw new Error(`RELEASE_VERIFY_FAILED: ${platform} build-info build_kind expected ${expectedBuildKind}, got ${buildInfo.build_kind}`);
      }
      if (buildInfo.build_id !== manifest.build.build_id) {
        throw new Error(`RELEASE_VERIFY_FAILED: ${platform} build-info build_id does not match outer manifest`);
      }
      bundleChecks[platform] = manifestCheck;
    }

    const activePlatform = process.platform === "win32" ? "windows" : "macos-linux";
    const bundleRoot = activePlatform === "windows" ? windowsBundleRoot : unixBundleRoot;
    const manifestCheck = bundleChecks[activePlatform];

    const policyVerification = prepareReleasePolicyVerification({
      bundleRoot,
      workDir,
      appVersion: manifest.version,
      manifestCheck,
    });

    const npmCacheSeed = process.env.ZYMAIL_VERIFY_NPM_CACHE_SEED || "";
    const { env, paths } = createIsolatedInstallContext({
      workDir,
      isolatedHome,
      cachePath: browserCachePath(),
      npmOffline: Boolean(npmCacheSeed),
    });
    prepareIsolatedWebuiConfig(env.ZYMAIL_HOME);
    // CI may prepare public dependencies before disconnecting the network.
    // Copy only npm's content cache; keep this installation's writes isolated.
    // A missing/incomplete seed fails closed instead of enabling the network.
    if (npmCacheSeed) {
      cpSync(join(resolve(npmCacheSeed), "_cacache"), join(env.npm_config_cache, "_cacache"), {
        recursive: true, force: false, errorOnExist: true,
      });
    }
    // A host parent is an explicit opt-in for Skill installation. Create one
    // in the isolated harness so this gate exercises the copy/verify path.
    mkdirSync(join(isolatedHome, ".agents"), { recursive: true });
    // The prepared sidecar is what the installer provisions the policy from:
    // pass it explicitly so a neutral bundle reaches installed, not staged.
    // (Bundle discovery cannot see this temp copy because manifest bytes are
    // frozen in dist; discovery only scans the bundle's own packages/ dir.)
    const installer = process.platform === "win32" ? "powershell.exe" : "sh";
    const installerArgs = process.platform === "win32"
      ? ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(bundleRoot, "setup.ps1"),
        "-Agent", "-Json", "-NoOpen", "-PolicyPackage", policyVerification.packagePath]
      : [join(bundleRoot, "install.sh"), "--agent", "--json", "--no-open",
        "--policy-package", policyVerification.packagePath];
    const install = run(installer, installerArgs, { cwd: bundleRoot, env });
    if (install.status !== 10) throw new Error(`RELEASE_VERIFY_FAILED: Agent install exit ${install.status}: ${install.stdout}\n${install.stderr}`);
    const result = JSON.parse(install.stdout);
    if (result.status !== "needs_user_action" || result.installation?.status !== "installed") {
      throw new Error("RELEASE_VERIFY_FAILED: Agent install did not return the expected resumable state");
    }
    if (result.browser?.code !== "BROWSER_READY" || !new Set(["ready", "installed"]).has(result.browser?.status)) {
      throw new Error("RELEASE_VERIFY_FAILED: installed Chromium did not pass the real launch probe");
    }
    assertInstalledReleasePolicy(result.policy, policyVerification);
    const versionResult = run(paths.wrapperPath, ["--version"], { env });
    if (versionResult.status !== 0 || !versionResult.stdout.includes(manifest.version)) {
      throw new Error(`RELEASE_VERIFY_FAILED: CLI version check failed: ${versionResult.stderr}`);
    }
    const installedRoot = join(paths.currentLink, "node_modules", "zymail");
    const sqliteProbePath = join(installedRoot, "scripts", "check-node.js");
    const sqliteProbe = run(process.execPath, [sqliteProbePath, "--check"], { env });
    if (sqliteProbe.status !== 0 || !/Node v\d+\./u.test(sqliteProbe.stdout)) {
      throw new Error(`RELEASE_VERIFY_FAILED: installed node:sqlite probe failed (exists=${existsSync(sqliteProbePath)}, status=${sqliteProbe.status}, signal=${sqliteProbe.signal || "none"}): ${sqliteProbe.stderr || sqliteProbe.stdout}`);
    }
    const installedSkill = join(isolatedHome, ".agents", "skills", "zy-mail", "SKILL.md");
    if (!existsSync(installedSkill)) throw new Error("RELEASE_VERIFY_FAILED: installed Agent Skill is missing");

    const firstStatus = run(paths.wrapperPath, ["policy", "status", "--agent-json"], { env });
    if (firstStatus.status !== 0) {
      throw new Error(`RELEASE_VERIFY_FAILED: installed policy status was unsafe: ${firstStatus.stderr}`);
    }
    const firstStatusPayload = JSON.parse(firstStatus.stdout);
    if (firstStatusPayload.data?.policy_version !== policyVerification.expectedPolicyVersion || firstStatusPayload.data?.profile?.status !== "ready") {
      throw new Error("RELEASE_VERIFY_FAILED: installed private policy status did not report the expected safe metadata");
    }

    assertIsolatedWebuiConfig(env.ZYMAIL_HOME);
    const port = await freePort();
    webui = safeSpawn(paths.wrapperPath, ["webui", "--port", String(port), "--no-open"], { env, stdio: "ignore" });
    const health = await waitForWebuiHealth({
      port,
      timeoutMs: process.platform === "win32" ? WINDOWS_WEBUI_HEALTH_TIMEOUT_MS : DEFAULT_WEBUI_HEALTH_TIMEOUT_MS,
    });
    if (!health.ok) throw new Error(`RELEASE_VERIFY_FAILED: WebUI health failed: ${health.error}`);

    const installedEpoch = inspectInstalledEpoch(join(env.ZYMAIL_HOME, "data", "mail.db"));
    if (installedEpoch.state !== "v2"
      || installedEpoch.epoch !== 2
      || installedEpoch.missing.length > 0
      || installedEpoch.problems.length > 0
      || installedEpoch.knowledge_tables !== KNOWLEDGE_V2_TABLES.length) {
      throw new Error(`RELEASE_VERIFY_FAILED: the installed database is not the epoch-2 baseline: ${JSON.stringify(installedEpoch)}`);
    }

    await verifyRollback(join(workDir, "rollback"));
    const cleaned = await teardownIsolatedEnvironment(webui, workDir);
    return {
      ok: true,
      version: manifest.version,
      epoch: installedEpoch.epoch,
      knowledge_tables: installedEpoch.knowledge_tables,
      ordinary_tables: installedEpoch.ordinary_tables,
      agent_status: result.status,
      sqlite_runtime: "ready",
      chromium_launch: "ready",
      skill: "ready",
      policy_source: policyVerification.source,
      internal_config: policyVerification.source === "synthetic-sidecar"
        ? "synthetic-sidecar-profile-policy-ready"
        : "embedded-profile-policy-ready",
      health_url: health.url,
      isolated_environment: cleaned ? "cleaned" : "cleanup-deferred",
    };
  } finally {
    // 成功路径已在上面收尾；这里覆盖异常路径，重复调用是无害的。
    await teardownIsolatedEnvironment(webui, workDir);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await verifyRelease();
  console.log(JSON.stringify(result, null, 2));
}
