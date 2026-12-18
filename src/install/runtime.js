import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

import { childEnvWithNodePath, safeSpawnSync } from "./process.js";
import { replacePath } from "./atomic.js";
import { isWindowsUncPath } from "./paths.js";
import { verifyReleaseManifest } from "../release/manifest.js";
import { parseBuildSummary } from "../release/build-info.js";
import { withManagedNpmContext } from "../update/npm-context.js";
import { extractNpmPackage, materializeDependencyLock } from "./npm-lock.js";

export function runtimeEntry(versionDir) {
  return join(versionDir, "node_modules", "zymail", "bin", "zy-mail.js");
}

const RUNTIME_IDENTITY_FILENAME = ".runtime-identity.json";

function fileDigest(path) {
  return `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
}

function fileDigestIfRegular(path) {
  try {
    if (!statSync(path).isFile()) return null;
    return fileDigest(path);
  } catch {
    return null;
  }
}

export function runtimeIdentityPath(versionDir) {
  return join(versionDir, RUNTIME_IDENTITY_FILENAME);
}

function readRuntimeIdentity(versionDir) {
  try {
    const identity = JSON.parse(readFileSync(runtimeIdentityPath(versionDir), "utf8"));
    if (identity?.schema_version !== 1
      || typeof identity.version !== "string"
      || !identity.version
      || !/^sha256:[a-f0-9]{64}$/i.test(String(identity.package_sha256 || ""))
      || !/^sha256:[a-f0-9]{64}$/i.test(String(identity.entry_sha256 || ""))) return null;
    return identity;
  } catch {
    return null;
  }
}

function buildFields(build) {
  return build ? {
    build_id: build.build_id,
    source_revision: build.source_revision,
    policy_hash: build.upgrade.policy_hash,
    migration_bundle_hash: build.upgrade.migration_bundle_hash,
    schema_target: build.schema_target,
  } : {};
}

function runtimeError(code, message) {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

function writeRuntimeIdentity({ versionDir, version, packageSha256, entrySha256, build }) {
  const target = runtimeIdentityPath(versionDir);
  const temporary = `${target}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temporary, `${JSON.stringify({
    schema_version: 1,
    version: String(version),
    package_sha256: packageSha256,
    entry_sha256: entrySha256,
    ...buildFields(build),
  }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, target);
}

/** Record a runtime whose full bytes were authenticated by the offline release verifier. */
export function writeVerifiedRuntimeIdentity({ versionDir, version, packageSha256, buildId, sourceRevision, policy }) {
  const entrySha256 = fileDigestIfRegular(runtimeEntry(versionDir));
  if (!entrySha256 || !/^sha256:[a-f0-9]{64}$/u.test(packageSha256) || !/^sha256:[a-f0-9]{32}$/u.test(buildId)) {
    throw runtimeError("UPGRADE_BUILD_CONFLICT", "The verified Coremail release identity is incomplete");
  }
  writeRuntimeIdentity({ versionDir, version, packageSha256, entrySha256,
    build: { build_id: buildId, source_revision: sourceRevision, upgrade: policy ?? {}, schema_target: policy?.target_schema } });
}

/** Execute capability verification from the installed package, not this installer. */
function verifyCandidateBuild({ versionDir, version, build, nodePath }) {
  const modulePath = pathToFileURL(join(versionDir, "node_modules", "zymail", "src", "release", "build-identity.js")).href;
  const program = `
    const { verifyBuildSummary } = await import(process.argv[1]);
    verifyBuildSummary(JSON.parse(process.argv[2]), { version: process.argv[3] });
    process.stdout.write("verified");
  `;
  const checked = spawnSync(nodePath, ["--input-type=module", "--eval", program,
    modulePath, JSON.stringify(build), version], {
    cwd: versionDir, env: { ...process.env }, encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1024 * 1024, timeout: 120_000,
  });
  if (checked.status !== 0 || checked.stdout !== "verified") {
    // Converter/SQL errors may contain source data or local paths. Only the
    // control code is allowed to cross into the installer receipt.
    throw runtimeError("UPGRADE_BUILD_CONFLICT", "Candidate runtime does not match the declared build capability");
  }
}

function finishAnchoredInstall({ stageDir, packagePath, productName, env, platform }) {
  extractNpmPackage({ packagePath, destination: join(stageDir, "node_modules", productName), env, platform });
  // The staging root held npm's project metadata only. The activated runtime is
  // `node_modules/<product>`, matching every other install layout.
  rmSync(join(stageDir, "package.json"), { force: true });
  rmSync(join(stageDir, "package-lock.json"), { force: true });
}

export async function defaultInstallPackage({
  stageDir,
  packagePath,
  version = null,
  npmPath = null,
  registry = null,
  nodePath = process.execPath,
  platform = process.platform,
  env = process.env,
  timeout = undefined,
  managedConfig = null,
  appRoot,
}) {
  if (!existsSync(packagePath)) throw new Error(`RUNTIME_INSTALL_FAILED: package not found: ${packagePath}`);
  // A signed release carries its resolved production graph. npm ignores a
  // shrinkwrap inside a dependency tarball, so the lock is materialized at the
  // staging root and `npm ci` installs the exact versions and integrity hashes.
  const dependencyLock = materializeDependencyLock({
    packagePath,
    stageDir,
    version,
    registry: managedConfig?.dependencyRegistryUrl ?? registry ?? env?.npm_config_registry ?? env?.NPM_CONFIG_REGISTRY ?? null,
    env,
    platform,
  });
  if (managedConfig) {
    try {
      return withManagedNpmContext({ config: managedConfig, stageDir, appRoot, env }, (scope) => {
        if (managedConfig.npmPath === null) throw new Error("npm is unavailable for the bundled runtime");
        const npmTarget = realpathSync(managedConfig.npmPath);
        const isJavaScript = /\.(?:cjs|mjs|js)$/iu.test(npmTarget);
        const command = isJavaScript ? nodePath : managedConfig.npmPath;
        // The managed product calls its verified Node entry directly.
        const flags = ["--omit=dev", "--ignore-scripts", "--no-bin-links", ...scope.args];
        const npmArgs = dependencyLock.anchored
          ? ["ci", ...flags]
          : ["install", "--prefix", stageDir, ...flags, packagePath];
        const result = safeSpawnSync(command, [...(isJavaScript ? [npmTarget] : []), ...npmArgs], {
          cwd: dependencyLock.anchored ? stageDir : scope.cwd, env: scope.env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
          maxBuffer: 20 * 1024 * 1024, timeout: timeout ?? 60_000, platform, nodePath,
        });
        if (result.status !== 0) throw new Error("Managed npm did not complete");
        if (dependencyLock.anchored) finishAnchoredInstall({
          stageDir, packagePath, productName: dependencyLock.packageJson.name, env, platform,
        });
      });
    } catch (error) {
      if (error?.code === "UPDATE_DEPENDENCY_MIRROR_REQUIRED" || error?.code === "RUNTIME_INSTALL_FAILED") throw error;
      throw Object.assign(new Error("Managed npm could not install the verified package using the approved dependency mirror."),
        { code: "UPDATE_DEPENDENCY_INSTALL_FAILED", cause: error });
    }
  }
  const npmCommand = npmPath || (platform === "win32" ? "npm.cmd" : "npm");
  if (npmPath && !existsSync(npmPath)) throw new Error("NPM_NOT_FOUND: npm executable does not exist");
  const args = dependencyLock.anchored
    ? ["ci", "--omit=dev", "--ignore-scripts"]
    : ["install", "--prefix", stageDir, "--omit=dev", "--ignore-scripts", packagePath];
  if (registry) args.push("--registry", registry);
  const result = safeSpawnSync(
    npmCommand,
    args,
    {
      encoding: "utf8",
      env: childEnvWithNodePath({ nodePath, env, platform }),
      ...(dependencyLock.anchored ? { cwd: stageDir } : {}),
      maxBuffer: 20 * 1024 * 1024,
      ...(Number.isFinite(timeout) && timeout > 0 ? { timeout } : {}),
      platform,
    },
  );
  if (result.status !== 0) {
    throw new Error(formatNpmInstallFailure({
      result,
      packagePath,
      stageDir,
      platform: process.platform,
    }));
  }
  if (dependencyLock.anchored) finishAnchoredInstall({
    stageDir, packagePath, productName: dependencyLock.packageJson.name, env, platform,
  });
}

export function formatNpmInstallFailure({ result, packagePath, stageDir, platform = process.platform } = {}) {
  const output = String(result?.stderr || result?.stdout || "").trim().slice(0, 1_000);
  const tarballHint = /tarball\s+corrupt/i.test(output)
    ? platform === "win32"
      ? " npm 报告 tarball corrupted；如果发行包来自 UNC、网络驱动器或 Parallels 共享目录，请先复制到本机磁盘，再重试；否则请重新校验 SHA256SUMS。"
      : " npm 报告 tarball corrupted；请重新校验发行包 checksum 后重试。"
    : " 请确认发行包存在且可读，并检查 npm registry/proxy 网络后重试。";
  return `RUNTIME_INSTALL_FAILED: npm 无法安装本地发行包（exit ${result?.status ?? "unknown"}）。package=${packagePath}; staging=${stageDir}。${tarballHint}${output ? ` npm output: ${output}` : ""}`;
}

async function defaultVerifyCli({ entryPath, nodePath, version }) {
  const result = spawnSync(nodePath, [entryPath, "--version"], { encoding: "utf8" });
  return result.status === 0 && result.stdout.includes(version);
}

export async function installRuntime({
  version,
  packagePath,
  paths,
  nodePath = process.execPath,
  npmPath = null,
  registry = null,
  force = false,
  requiredFiles = null,
  platform = process.platform,
  installPackage = defaultInstallPackage,
  verifyCli = defaultVerifyCli,
  releaseManifest = null,
  releaseRoot = null,
  allowedReleaseExtras = [],
  verifyManifest = verifyReleaseManifest,
  build = releaseManifest?.build ?? null,
} = {}) {
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version || "")) {
    throw new TypeError("RUNTIME_INSTALL_FAILED: invalid version");
  }
  if (platform === "win32" && [packagePath, paths?.appRoot, paths?.versionsDir].some(isWindowsUncPath)) {
    throw new Error("WINDOWS_UNC_PATH_UNSUPPORTED: Windows 安装包或安装目录位于 UNC、网络驱动器或 Parallels 共享路径。请将整个发行包复制到本机磁盘后重新运行 .\\setup.ps1。");
  }
  let checkedBuild = null;
  if (build) {
    try { checkedBuild = parseBuildSummary(build, { version }); }
    catch { throw runtimeError("UPGRADE_BUILD_CONFLICT", "The target build identity is invalid"); }
  }
  const versionDir = join(paths.versionsDir, version);
  const existingEntry = runtimeEntry(versionDir);
  const existingPackageRoot = dirname(dirname(existingEntry));
  const existingComplete = !Array.isArray(requiredFiles) || requiredFiles.every((file) => {
    try { return statSync(join(existingPackageRoot, file)).isFile(); } catch { return false; }
  });
  const replaceIncomplete = Boolean(force && !checkedBuild && Array.isArray(requiredFiles) && !existingComplete);
  const packageSha256 = fileDigestIfRegular(packagePath);
  const existingIdentity = readRuntimeIdentity(versionDir);
  if (checkedBuild && !packageSha256) {
    throw runtimeError("UPGRADE_BUILD_CONFLICT", "The target package bytes are unavailable");
  }
  if (existsSync(versionDir) && !replaceIncomplete) {
    if (checkedBuild && (!existingIdentity || existingIdentity.version !== version)) {
      throw runtimeError("UPGRADE_SOURCE_IDENTITY_REQUIRED", "The same-version runtime has no verified package identity");
    }
    if (existingIdentity && packageSha256 &&
        (existingIdentity.version !== version || existingIdentity.package_sha256 !== packageSha256 ||
        checkedBuild && Object.entries(buildFields(checkedBuild)).some(([key, expected]) =>
          existingIdentity[key] !== undefined && JSON.stringify(existingIdentity[key]) !== JSON.stringify(expected)))) {
      throw runtimeError("UPGRADE_BUILD_CONFLICT", "A different package or build already owns this version");
    }
  }
  const identityComplete = !checkedBuild || Object.entries(buildFields(checkedBuild))
    .every(([key, expected]) => JSON.stringify(existingIdentity?.[key]) === JSON.stringify(expected));
  if (!force && existingComplete && packageSha256 && existingIdentity?.version === String(version)
    && existingIdentity.package_sha256 === packageSha256
    && existingIdentity.entry_sha256 === fileDigestIfRegular(existingEntry)
    && (identityComplete || existingIdentity.build_id === checkedBuild?.build_id)
    && existsSync(existingEntry)
    && await verifyCli({ entryPath: existingEntry, nodePath, version })) {
    if (checkedBuild) verifyCandidateBuild({ versionDir, version, build: checkedBuild, nodePath });
    if (!identityComplete) writeRuntimeIdentity({
      versionDir, version, packageSha256, entrySha256: existingIdentity.entry_sha256, build: checkedBuild,
    });
    return { version, versionDir, entryPath: existingEntry, reused: true, ...buildFields(checkedBuild) };
  }
  mkdirSync(paths.versionsDir, { recursive: true });
  const stageDir = join(paths.versionsDir, `.${version}.staging-${process.pid}-${Date.now()}`);
  const replacedDir = join(paths.versionsDir, `.${version}.replaced-${process.pid}`);
  let finalized = false;
  const commit = () => {
    if (finalized) return;
    if (existsSync(replacedDir)) rmSync(replacedDir, { recursive: true, force: true });
    finalized = true;
  };
  const rollback = () => {
    if (finalized) return;
    if (existsSync(versionDir)) rmSync(versionDir, { recursive: true, force: true });
    if (existsSync(replacedDir)) renameSync(replacedDir, versionDir);
    finalized = true;
  };

  try {
    mkdirSync(stageDir, { recursive: true });
    await installPackage({ stageDir, packagePath, version, npmPath, registry, nodePath, platform });
    if (releaseManifest) {
      const checked = verifyManifest({
        root: releaseRoot || stageDir,
        manifest: releaseManifest,
        allowedExtraPaths: allowedReleaseExtras,
      });
      if (!checked.ok) throw new Error("RELEASE_MANIFEST_FAILED: release contents changed before activation");
    }
    const entryPath = runtimeEntry(stageDir);
    const verified = await verifyCli({ entryPath, nodePath, version });
    if (!verified) throw new Error("CLI_VERIFY_FAILED: installed CLI did not return the expected version");
    const entrySha256 = fileDigestIfRegular(entryPath);
    if (!entrySha256) throw new Error("CLI_VERIFY_FAILED: installed CLI entry is not a regular file");
    if (checkedBuild) verifyCandidateBuild({ versionDir: stageDir, version, build: checkedBuild, nodePath });
    if (checkedBuild && fileDigestIfRegular(packagePath) !== packageSha256) {
      throw runtimeError("UPGRADE_BUILD_CONFLICT", "The target package changed while installing");
    }
    writeRuntimeIdentity({ versionDir: stageDir, version, packageSha256, entrySha256, build: checkedBuild });

    if (existsSync(replacedDir)) rmSync(replacedDir, { recursive: true, force: true });
    if (existsSync(versionDir)) renameSync(versionDir, replacedDir);
    renameSync(stageDir, versionDir);
    return { version, versionDir, entryPath: runtimeEntry(versionDir), stageDir, commit, rollback,
      ...buildFields(checkedBuild) };
  } catch (error) {
    rmSync(stageDir, { recursive: true, force: true });
    if (!existsSync(versionDir) && existsSync(replacedDir)) renameSync(replacedDir, versionDir);
    throw error;
  }
}

function currentTarget(linkPath) {
  try {
    const stat = lstatSync(linkPath);
    if (!stat.isSymbolicLink()) throw new Error(`ACTIVATION_FAILED: ${linkPath} is not a symbolic link`);
    return readlinkSync(linkPath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  return null;
}

export function replaceRuntimeLink(linkPath, target, platform = process.platform) {
  mkdirSync(dirname(linkPath), { recursive: true });
  currentTarget(linkPath);
  const tempLink = `${linkPath}.tmp-${process.pid}-${Date.now()}`;
  rmSync(tempLink, { recursive: true, force: true });
  symlinkSync(target, tempLink, platform === "win32" ? "junction" : "dir");
  replacePath(tempLink, linkPath, { platform });
  let fd;
  try { fd = openSync(dirname(linkPath), "r"); fsyncSync(fd); } catch (error) {
    if (process.platform !== "win32" || !["EPERM", "EACCES", "EINVAL"].includes(error.code)) throw error;
  } finally { if (fd !== undefined) closeSync(fd); }
}
const replaceLink = replaceRuntimeLink;

export async function activateVersion({ paths, versionDir, verifyService = async () => true, platform = process.platform } = {}) {
  const previousTarget = currentTarget(paths.currentLink);
  const previousPreviousTarget = currentTarget(paths.previousLink);
  const restoreLinks = () => {
    if (previousTarget) replaceLink(paths.currentLink, previousTarget, platform);
    else if (currentTarget(paths.currentLink)) unlinkSync(paths.currentLink);
    if (previousPreviousTarget) replaceLink(paths.previousLink, previousPreviousTarget, platform);
    else if (currentTarget(paths.previousLink)) unlinkSync(paths.previousLink);
  };

  try {
    replaceLink(paths.currentLink, versionDir, platform);
    if (previousTarget && previousTarget !== versionDir) replaceLink(paths.previousLink, previousTarget, platform);
  } catch (error) {
    try { restoreLinks(); } catch (restoreError) { error.message = `${error.message}; activation restore failed: ${restoreError.message}`; }
    throw error;
  }

  let healthy = false;
  let verificationError;
  try { healthy = await verifyService({ versionDir }); }
  catch (error) { verificationError = error; }
  if (healthy) return { ok: true, activeVersion: versionDir, previousVersion: previousTarget, rollback: restoreLinks };

  restoreLinks();
  return { ok: false, activeVersion: previousTarget, rejectedVersion: versionDir, error: verificationError };
}
