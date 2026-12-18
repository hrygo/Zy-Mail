#!/usr/bin/env node
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { chmodSync, existsSync, copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { zipSync } from "fflate";
import { safeSpawnSync } from "../src/install/process.js";
import { BUILD_INFO_FILE } from "../src/release/build-info.js";
import { computeBuildIdentity, releaseBuildSummary } from "../src/release/build-identity.js";
import { ONLINE_USER_LAUNCHERS, PLATFORM_USER_BUNDLE_FILES, RELEASE_NOTES_FILE, RELEASE_NOTES_HEADING,
  UNIX_RELEASE_EXECUTABLE_FILES } from "../src/release/bundle-layout.js";
import { buildReleaseManifest } from "../src/release/manifest.js";
import { assertReleaseDirectory, isReleaseArtifactFile } from "../src/release/artifacts.js";
import { scanSensitiveContent } from "../src/release/sensitive-scan.js";
import { INTERNAL_RELEASE_CONFIG, readCiEnterprisePolicy, writeInternalReleaseDocuments, writeInternalReleaseFiles } from "../src/release/internal-config.js";
import { packPolicyPackage } from "../src/policy/package.js";
import { BUNDLED_UPDATE_CA, BUNDLED_UPDATE_PROFILE } from "../src/update/config.js";
import { buildOfflineBundle } from "./build-offline-bundle.mjs";
import { resolveWindowsScriptSigner, signStagedWindowsScript } from "./lib/windows-script-signing.js";
import { readReleaseUpdateProfile } from "./release-update-profile.js";
import { validatePublishedArtifact } from "./validate-skill.js";
import { loadDeniedNames } from "./sensitive-name-list.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE_EXCLUDED_PREFIXES = [
  ".git/",
  ".worktrees/",
  "data/",
  "dist/",
  "downloads/",
  "issues/",
  "node_modules/",
  "output/",
  "packages/",
  "policies/",
  "docs/reports/",
  ".omo/",
  ".vscode/",
  "webui/dist/",
];
const SOURCE_EXCLUDED_FILES = new Set(["AGENTS.md", "CLAUDE.md", "Makefile", INTERNAL_RELEASE_CONFIG]);
const SOURCE_UNTRACKED_ALLOWLIST = [
  "config/com.zymail.webui.plist",
  "contracts/private-policy-manifest.schema.json",
  "contracts/product-profile.schema.json",
  "contracts/recipient-policy.schema.json",
  "scripts/verify-release-artifacts.js",
  "src/policy/discovery.js",
  "src/policy/migration.js",
  "src/policy/provision.js",
  "src/release/artifacts.js",
  "test/policy-provision.test.js",
  "test/release-workflow.test.js",
];

function run(command, args, { capture = false, env = null } = {}) {
  const result = safeSpawnSync(command, args, {
    cwd: ROOT,
    encoding: "utf8",
    stdio: capture ? "pipe" : "inherit",
    ...(env ? { env: { ...process.env, ...env } } : {}),
  });
  if (result.status !== 0) throw new Error(`RELEASE_BUILD_FAILED: ${command} ${args.join(" ")} exited ${result.status ?? "unknown"}: ${(result.stderr || "").trim()}`);
  return result.stdout || "";
}

const WEBUI_DEV_RUNTIME_MARKERS = Object.freeze([
  "Each child in a list should have a unique",
  "is deprecated in plain JavaScript React classes",
]);

/**
 * A WebUI bundle built from a process running with `NODE_ENV=test` keeps
 * React's development runtime: prop-type warnings and the extra DevTools hook
 * ship inside the artifact, and the package is otherwise indistinguishable.
 * `webui/vite.config.ts` pins the replacement for `build`; this gate refuses
 * the release if a caller ever finds a way around it.
 */
function assertProductionWebuiBundle() {
  const assets = join(ROOT, "webui", "dist", "assets");
  for (const name of readdirSync(assets)) {
    if (!name.endsWith(".js")) continue;
    const text = readFileSync(join(assets, name), "utf8");
    const marker = WEBUI_DEV_RUNTIME_MARKERS.find((value) => text.includes(value));
    if (marker) {
      throw new Error(`RELEASE_BUILD_FAILED: WebUI bundle ${name} contains React's development runtime (${marker})`);
    }
  }
}

function copyInto(source, destination) {
  mkdirSync(dirname(destination), { recursive: true });
  cpSync(source, destination, { recursive: true });
}

/**
 * The commit this tree is being built from.
 *
 * A build that cannot name its source produces an identity nobody can check
 * later, so this refuses instead of substituting a placeholder: a release
 * machine without a usable git checkout is a broken release machine, and the
 * failure belongs here rather than in a bug report three upgrades later.
 */
function sourceRevision() {
  const revision = run("git", ["rev-parse", "HEAD"], { capture: true }).trim();
  if (!/^[0-9a-f]{40,64}$/.test(revision)) {
    throw new Error(`RELEASE_BUILD_FAILED: git did not report a commit for this build: ${revision.slice(0, 80)}`);
  }
  return revision;
}

const RELEASE_INPUT_PREFIXES = [
  "bin/", "src/", "scripts/", "skill/",
  "templates/", "contracts/", "config/", "webui/",
];

/**
 * A commit label must describe the files being packaged, not just HEAD.
 * Check again after build commands so an intervening edit/commit cannot be
 * silently stamped with the revision captured at the start.
 */
export function assertReleaseSource(root, revision) {
  const git = (args) => {
    const result = safeSpawnSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: "pipe",
    });
    if (result.status !== 0) {
      throw new Error("RELEASE_SOURCE_UNAVAILABLE: a readable Git checkout is required");
    }
    return result.stdout || "";
  };
  if (!/^[0-9a-f]{40,64}$/.test(revision)) {
    throw new Error("RELEASE_SOURCE_UNAVAILABLE: a full source commit is required");
  }
  if (git(["rev-parse", "--verify", "HEAD"]).trim() !== revision) {
    throw new Error("RELEASE_SOURCE_CHANGED: HEAD changed during the build; rebuild from the fixed commit");
  }
  // NUL records preserve spaces, newlines and Unicode. Disable rename
  // detection so every record has one path rather than an extra source path.
  const entries = git(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"])
    .split("\0").filter(Boolean);
  const changed = entries.filter((entry) => {
    if (!entry.startsWith("?? ")) return true;
    const path = entry.slice(3);
    return RELEASE_INPUT_PREFIXES.some((prefix) => path.startsWith(prefix))
      || SOURCE_UNTRACKED_ALLOWLIST.includes(path);
  }).map((entry) => entry.slice(3));
  if (changed.length) {
    throw new Error(`RELEASE_SOURCE_DIRTY: commit release inputs before building: ${changed.slice(0, 8).join(", ")}`);
  }
  return revision;
}

/**
 * Stamp one staged artifact root with its own identity.
 *
 * Written before the release manifest is built so the manifest's file list
 * pins this file's digest along with everything else in the bundle: an
 * identity file nothing checksums is a claim, not evidence.
 */
function writeBuildInfo(root, identity) {
  writeFileSync(join(root, BUILD_INFO_FILE), `${JSON.stringify(identity, null, 2)}\n`);
}

function isExcludedSourcePath(path) {
  const normalized = path.replaceAll("\\\\", "/");
  return SOURCE_EXCLUDED_FILES.has(normalized)
    || SOURCE_EXCLUDED_PREFIXES.some((prefix) => normalized === prefix.slice(0, -1) || normalized.startsWith(prefix));
}

function trackedSourceFiles() {
  const output = run("git", ["ls-files", "-z"], { capture: true });
  if (!output) throw new Error("RELEASE_BUILD_FAILED: git returned no tracked source files");
  const tracked = output.split("\0").filter(Boolean);
  const untrackedReleaseFiles = SOURCE_UNTRACKED_ALLOWLIST.filter((path) => statSync(resolve(ROOT, path), { throwIfNoEntry: false }));
  return [...new Set([...tracked, ...untrackedReleaseFiles])]
    .filter((path) => !isExcludedSourcePath(path))
    .filter((path) => statSync(resolve(ROOT, path), { throwIfNoEntry: false }));
}

export const DEPENDENCY_LOCK_FILE = "config/release-dependency-lock.json";

/**
 * Ship the resolved production graph inside the npm package.
 *
 * npm ignores a shrinkwrap that travels inside a dependency tarball, so the
 * installer reads this ordinary carrier file, materializes it as the staging
 * root lock and runs `npm ci`. Refuse to build a package whose lock does not
 * describe its own package.json: `npm ci` would fail on the user's machine.
 */
export function writeDependencyLock(packageRoot, lockPath, pkg) {
  let lock;
  try {
    lock = JSON.parse(readFileSync(lockPath, "utf8"));
  } catch {
    throw new Error("RELEASE_BUILD_FAILED: package-lock.json is unreadable");
  }
  if (lock?.name !== pkg?.name || lock?.version !== pkg?.version) {
    throw new Error("RELEASE_BUILD_FAILED: package-lock.json name/version does not match package.json");
  }
  if (!Number.isInteger(lock.lockfileVersion) || lock.lockfileVersion < 2 || !lock.packages?.[""]) {
    throw new Error("RELEASE_BUILD_FAILED: package-lock.json has no supported packages tree");
  }
  const root = lock.packages[""];
  if (root.name !== pkg.name || root.version !== pkg.version) {
    throw new Error("RELEASE_BUILD_FAILED: package-lock.json root package does not match package.json");
  }
  for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
    const expected = Object.entries(pkg[field] ?? {}).sort(([x], [y]) => x.localeCompare(y));
    const actual = Object.entries(root[field] ?? {}).sort(([x], [y]) => x.localeCompare(y));
    if (expected.length !== actual.length
      || expected.some(([key, value], index) => key !== actual[index][0] || value !== actual[index][1])) {
      throw new Error(`RELEASE_BUILD_FAILED: package-lock.json ${field} is out of sync with package.json`);
    }
  }
  const target = join(packageRoot, DEPENDENCY_LOCK_FILE);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(lock)}\n`, { flag: "wx", mode: 0o600 });
}

function stageTrackedSource(root) {
  // The package is assembled from tracked files plus SOURCE_UNTRACKED_ALLOWLIST,
  // so a runtime module that is neither is dropped silently and the artifact
  // gate — which runs afterwards, on the staged output — cannot see it. Refuse
  // here, where the omission is still correctable.
  run(process.execPath, ["scripts/validate-release-closure.js"]);
  const files = trackedSourceFiles();
  const absoluteRoot = resolve(root);
  for (const relativePath of files) {
    const source = resolve(ROOT, relativePath);
    const destination = resolve(absoluteRoot, relativePath);
    const stat = lstatSync(source);
    if (!stat.isFile() || !destination.startsWith(absoluteRoot + sep)) {
      throw new Error("RELEASE_BUILD_FAILED: source archive contains a non-regular file");
    }
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(source, destination);
  }
  return files;
}

function assertNoSensitiveContent(root, label) {
  const findings = scanSensitiveContent(root, {
    ignoredPrefixes: [],
    deniedNames: loadDeniedNames(ROOT),
  });
  if (findings.length > 0) {
    throw new Error("RELEASE_BUILD_FAILED: " + label + " contains " + findings.length + " sensitive finding(s): "
      + findings.map((f) => f.file + " [" + f.rule + "]").join(", "));
  }
}

function zipEntries(root, current = root, entries = {}) {
  for (const name of readdirSync(current)) {
    const path = join(current, name);
    const key = relative(root, path).replaceAll("\\", "/");
    if (statSync(path).isDirectory()) zipEntries(root, path, entries);
    else entries[key] = new Uint8Array(readFileSync(path));
  }
  return entries;
}

// macOS 的 bsdtar 会为带扩展属性的文件额外写入 AppleDouble 条目（`._*`）。这些条目在 macOS 上列归档时会被
// 自动隐藏，但在 Linux 解压后会变成一堆垃圾文件，因此打包时用 COPYFILE_DISABLE=1 关掉、并在打包后自己解析
// tar 头做断言（不能依赖 `tar -t`，它会把 `._*` 藏起来）。
//
// COPYFILE_DISABLE 只管 AppleDouble，不管 pax 扩展头：macOS 给文件打的 com.apple.provenance 会变成
// `LIBARCHIVE.xattr.*` 记录，Linux 的 GNU tar 解包时逐条警告「Ignoring unknown extended header keyword」。
// 一个 Linux 用户只是解压发行包就要先看完二十行警告，所以扩展属性一律不写入。
const TAR_OMIT_MAC_METADATA = ["--no-xattrs"];
const TAR_ENV_NO_MAC_METADATA = { COPYFILE_DISABLE: "1" };
const MAC_METADATA_ENTRY = /(^|\/)\._/;
const DS_STORE_ENTRY = /(^|\/)\.DS_Store$/;

function parsePaxPath(body) {
  const match = /(?:^|\n)\d+\s+path=([^\n]+)/.exec(body.toString("utf8"));
  return match ? match[1] : null;
}

/** 逐块解析 tar 头，返回归档内的条目（名字、类型、权限、正文）。 */
export function tarEntries(archivePath) {
  const buffer = gunzipSync(readFileSync(archivePath));
  const entries = [];
  let offset = 0;
  let pendingPath = null;
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const rawName = header.subarray(0, 100).toString("utf8").replace(/\0.*$/s, "");
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/s, "");
    const ustarName = prefix ? (prefix.endsWith("/") ? `${prefix}${rawName}` : `${prefix}/${rawName}`) : rawName;
    const modeText = header.subarray(100, 108).toString("ascii").replace(/[^0-7]/g, "");
    const mode = modeText ? Number.parseInt(modeText, 8) : 0;
    const sizeText = header.subarray(124, 136).toString("ascii").replace(/[^0-7]/g, "");
    const size = sizeText ? Number.parseInt(sizeText, 8) : 0;
    const type = String.fromCharCode(header[156] || 0x30);
    const bodyStart = offset + 512;
    const body = buffer.subarray(bodyStart, bodyStart + size);
    if (type === "x") {
      const paxPath = parsePaxPath(body);
      if (paxPath !== null) pendingPath = paxPath;
      entries.push({ name: ustarName, type, mode, body });
    } else if (type === "L") {
      pendingPath = body.toString("utf8").replace(/\0.*$/s, "");
      entries.push({ name: ustarName, type, mode, body });
    } else if (type === "g") {
      entries.push({ name: ustarName, type, mode, body });
    } else {
      const name = pendingPath ?? ustarName;
      pendingPath = null;
      entries.push({ name, type, mode, body });
    }
    offset = bodyStart + Math.ceil(size / 512) * 512;
  }
  return entries;
}

export function tarEntryNames(archivePath) {
  return tarEntries(archivePath).map((entry) => entry.name);
}

export function assertNoMacMetadataInTar(archivePath, label) {
  const offenders = tarEntryNames(archivePath).filter((name) => MAC_METADATA_ENTRY.test(name) || DS_STORE_ENTRY.test(name));
  if (offenders.length > 0) {
    throw new Error(`RELEASE_BUILD_FAILED: ${label} contains ${offenders.length} macOS metadata entries (e.g. ${offenders.slice(0, 3).join(", ")})`);
  }
  // A pax header (typeflag 'x') carries macOS extended attributes as
  // `LIBARCHIVE.xattr.*` records. AppleDouble is only half the problem: GNU tar
  // on Linux prints one "Ignoring unknown extended header keyword" line per
  // record, so unpacking a release bundle greets the user with a wall of
  // warnings. The check is on pax headers rather than raw bytes because the
  // source bundle legitimately contains this string in its own build script.
  const paxHeaders = tarEntries(archivePath)
    .filter((entry) => entry.type === "x" && entry.body.includes("LIBARCHIVE.xattr"));
  if (paxHeaders.length > 0) {
    throw new Error(`RELEASE_BUILD_FAILED: ${label} carries ${paxHeaders.length} macOS xattr pax headers (e.g. ${paxHeaders[0].name}); pack with --no-xattrs`);
  }
}

/**
 * 宿主 bundle 随 npm 包一起发出，并在 import 时锁住它所驱动的产品版本。包里带的是另一个版本时，
 * 安装与完成判定都会成功，直到宿主加载插件才失败，用户看到的是“邮件入口不能用”。构建期直接比对，
 * 而不是指望调用方记得先跑门禁。
 */
export function assertBundledHostVersion(npmRoot, version) {
  const manifestPath = join(npmRoot, "package", "packages", "dsh-mail", "package.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`RELEASE_BUNDLE_MISSING: ${manifestPath} is absent from the npm package`);
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new Error(`RELEASE_BUNDLE_UNREADABLE: ${manifestPath}: ${error.message}`);
  }
  // The public marketplace name is dsh-coremail while the host plugin id and
  // the on-disk bundle directory stay dsh-mail. Guard the name so a mispacked
  // old-name artifact is rejected at build time rather than in the marketplace.
  if (manifest.name !== "dsh-coremail") {
    throw new Error(
      `RELEASE_BUNDLE_NAME_MISMATCH: packages/dsh-mail declares name ${manifest.name} but the marketplace package must be dsh-coremail`,
    );
  }
  const dependency = manifest.dependencies?.zymail ?? null;
  if (manifest.version !== version || dependency !== version) {
    throw new Error(
      `RELEASE_BUNDLE_VERSION_MISMATCH: packages/dsh-mail declares ${manifest.version} (dependencies.zymail ${dependency}) but the product is ${version}`,
    );
  }
  return manifest.version;
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * Ship the profile and policy as a versioned sidecar next to the npm package.
 * The installer uses the sidecar when evaluating upgrades to an installed policy.
 */
async function buildPolicySidecar({ userRoot, internalConfig, archive }) {
  const name = `zymail-private-policy-${internalConfig.policy.policy_version}.zip`;
  const path = join(userRoot, "packages", name);
  if (archive) writeFileSync(path, archive, { flag: "wx", mode: 0o600 });
  else {
    await packPolicyPackage({
      inputDir: internalConfig.outputDir,
      outputPath: path,
      repositoryRoot: ROOT,
    });
  }
  return { name, path };
}

function stripAnsi(value) {
  return String(value).replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, "");
}

function isManagedReleaseArtifact(entry, packageName) {
  return entry.isFile() && isReleaseArtifactFile(entry.name, packageName);
}

function legacyReleaseArtifacts(root, packageName) {
  const path = join(root, "public");
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return null;
  const entries = readdirSync(path, { withFileTypes: true });
  return entries.every(entry => isManagedReleaseArtifact(entry, packageName)) ? entries : null;
}

export function assertReleaseBuildOutput({ distDir, packageName, allowLaunchers = false }) {
  const info = lstatSync(distDir, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isDirectory()) {
    throw new Error(`RELEASE_BOUNDARY_FAILED: release output is not a directory: ${JSON.stringify(distDir)}`);
  }
  const launcherNames = Object.values(ONLINE_USER_LAUNCHERS);
  const unexpected = readdirSync(distDir, { withFileTypes: true }).filter(entry => {
    if (entry.name === ".DS_Store" || isManagedReleaseArtifact(entry, packageName)) return false;
    if (entry.name === "public") return !legacyReleaseArtifacts(distDir, packageName);
    if (!allowLaunchers || entry.name !== "launchers" || !entry.isDirectory()) return true;
    const launchers = readdirSync(join(distDir, entry.name), { withFileTypes: true })
      .filter(item => item.name !== ".DS_Store");
    return launchers.length !== launcherNames.length
      || launchers.some(item => !item.isFile() || !launcherNames.includes(item.name));
  });
  if (unexpected.length) {
    const paths = unexpected.map(entry => join(distDir, entry.name)).sort().map(path => JSON.stringify(path));
    throw new Error(`RELEASE_BOUNDARY_FAILED: unexpected release output entries: ${paths.join(", ")}`);
  }
}

function cleanManagedReleaseArtifacts(root, packageName) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (isManagedReleaseArtifact(entry, packageName)) {
      rmSync(join(root, entry.name), { force: true });
    }
  }
}

function cleanLegacyReleaseDirectory(root, packageName) {
  const legacyDir = join(root, "public");
  const entries = legacyReleaseArtifacts(root, packageName);
  if (!entries) return;
  for (const entry of entries) rmSync(join(legacyDir, entry.name), { force: true });
  if (readdirSync(legacyDir).length === 0) rmdirSync(legacyDir);
}

// npm prints its machine-readable payload after any lifecycle output, and the shape depends on the
// npm major: `[{ filename }]` up to 11, `{ "<name>": { filename } }` from 12. Both are accepted, so
// a package-manager upgrade cannot silently break `make dist`.
function jsonDocuments(text) {
  const documents = [];
  for (const match of text.matchAll(/(?:^|\r?\n)[ \t]*([[{])/g)) {
    const start = match.index + match[0].lastIndexOf(match[1]);
    const open = text[start];
    const close = open === "[" ? "]" : "}";
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < text.length; index += 1) {
      const char = text[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === open) depth += 1;
      else if (char === close && --depth === 0) {
        documents.push(text.slice(start, index + 1));
        break;
      }
    }
  }
  return documents;
}

export function npmPackageName(output) {
  for (const document of jsonDocuments(stripAnsi(output))) {
    let parsed;
    try {
      parsed = JSON.parse(document);
    } catch {
      // npm may print non-JSON footers after the payload; keep scanning.
      continue;
    }
    const entries = Array.isArray(parsed) ? parsed : Object.values(parsed ?? {});
    const filename = entries
      .map((entry) => (entry && typeof entry === "object" ? entry.filename : null))
      .find((value) => typeof value === "string" && value.endsWith(".tgz"));
    if (filename) return filename;
  }
  throw new Error("RELEASE_BUILD_FAILED: npm pack returned no filename");
}

export const COMMON_USER_BUNDLE_FILES = Object.freeze([
  "package.json",
  "README.md",
  "skill",
  "contracts",
  "config/user.example.toml",
  "docs/INSTALL.md",
  "docs/UPGRADE.md",
  "docs/QUICK_START.md",
  RELEASE_NOTES_FILE,
  "docs/quick-start.svg",
  "CHANGELOG.md",
]);

export { PLATFORM_USER_BUNDLE_FILES };

/**
 * Compute the intersection of file manifest entries across platform bundles.
 * Keeps entries present in every bundle with identical bytes and sha256,
 * preserving the sorted order from the first bundle.
 */
export function sharedManifestFiles(bundleFileLists) {
  if (!Array.isArray(bundleFileLists) || bundleFileLists.length === 0) return [];
  const [first, ...rest] = bundleFileLists;
  if (!Array.isArray(first)) return [];
  const maps = rest.map((list) => new Map((Array.isArray(list) ? list : []).map((entry) => [entry.path, entry])));
  return first.filter((entry) => maps.every((map) => {
    const match = map.get(entry.path);
    return match && match.bytes === entry.bytes && match.sha256 === entry.sha256;
  }));
}

/**
 * Stage one platform-specific user bundle directory from the common payload,
 * add its platform-exclusive files, stamp build-info.json and release-manifest.json,
 * and run the published-artifact gate.
 */
export function stagePlatformUserBundle({
  platform,
  commonRoot,
  destinationRoot,
  identity,
  version,
  allowInternalConfig = false,
  sourceRoot = ROOT,
  signWindowsScript,
} = {}) {
  const platformFiles = PLATFORM_USER_BUNDLE_FILES[platform];
  if (!platformFiles) {
    throw new Error(`RELEASE_BUILD_FAILED: unsupported user bundle platform: ${platform}`);
  }
  mkdirSync(destinationRoot, { recursive: true });
  cpSync(commonRoot, destinationRoot, { recursive: true });
  for (const item of platformFiles) {
    const source = join(sourceRoot, item);
    if (!statSync(source, { throwIfNoEntry: false })) {
      throw new Error(`RELEASE_BUILD_FAILED: missing ${platform} bundle file: ${item}`);
    }
    copyInto(source, join(destinationRoot, item));
    if (platform === "windows" && signWindowsScript && item.endsWith(".ps1")) {
      signStagedWindowsScript(join(destinationRoot, item), signWindowsScript);
    }
  }
  if (platform === "macos-linux") {
    for (const file of UNIX_RELEASE_EXECUTABLE_FILES) chmodSync(join(destinationRoot, file), 0o755);
  }
  writeBuildInfo(destinationRoot, identity);
  const bundleManifest = buildReleaseManifest({
    cliVersion: version,
    skillVersion: version,
    contractVersion: "1.0",
    minimumCliVersion: "1.6.0",
    root: destinationRoot,
    build: releaseBuildSummary(identity),
  });
  writeFileSync(join(destinationRoot, "release-manifest.json"), `${JSON.stringify(bundleManifest, null, 2)}\n`);
  const published = validatePublishedArtifact({ releaseRoot: destinationRoot, allowInternalConfig });
  if (!published.ok) {
    throw new Error(`RELEASE_BUILD_FAILED: ${platform} published artifact gate failed: ${published.errors?.[0] || published.skill?.error || published.forbidden_content?.[0]?.file || "unknown"}`);
  }
  return bundleManifest;
}

export async function buildRelease({
  outputDir = join(ROOT, "dist"),
  verify = true,
  internalConfigPath = join(ROOT, INTERNAL_RELEASE_CONFIG),
  internalPolicyPackage = null,
  skipInternalConfig = false,
  onlineDevelopment = false,
  updateProfile = readReleaseUpdateProfile(),
  windowsScriptSigner,
  materializeRoot = null,
  // Building the offline payload re-walks the production dependency tree and
  // runs an install self-test, which is right for a release and wasteful for a
  // test that only inspects the artifact layout. Callers that assert on the
  // bundle without shipping it pass `false`.
  buildOfflinePayload = true,
  onPlatformBundles,
} = {}) {
  const signWindowsScript = resolveWindowsScriptSigner(windowsScriptSigner);
  if (onlineDevelopment && (skipInternalConfig || !buildOfflinePayload)) {
    throw new Error("RELEASE_BUILD_FAILED: signed development requires an internal profile and an offline payload");
  }
  if (internalPolicyPackage && (verify || skipInternalConfig || onlineDevelopment || materializeRoot)) {
    throw new Error("RELEASE_BUILD_FAILED: a CI enterprise policy requires an isolated candidate build");
  }
  const revision = sourceRevision();
  assertReleaseSource(ROOT, revision);
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const enterprisePolicy = internalPolicyPackage && readCiEnterprisePolicy(internalPolicyPackage, { appVersion: pkg.version });
  const releaseDir = resolve(outputDir);
  const allowLaunchers = releaseDir === join(ROOT, "dist");
  assertReleaseBuildOutput({ distDir: releaseDir, packageName: pkg.name, allowLaunchers });
  const releaseNotesPath = join(ROOT, RELEASE_NOTES_FILE);
  const notes = existsSync(releaseNotesPath) ? readFileSync(releaseNotesPath, "utf8") : "";
  if (RELEASE_NOTES_HEADING.exec(notes.split(/\r?\n/u, 1)[0])?.[2] !== pkg.version || /\bTODO\b/u.test(notes)) {
    throw new Error(`RELEASE_BUILD_FAILED: ${RELEASE_NOTES_FILE} must contain finished release notes for v${pkg.version}`);
  }
  const identityFor = (buildKind) => computeBuildIdentity({
    version: pkg.version,
    sourceRevision: revision,
    buildKind,
  });
  const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
  if (verify) run(npmCommand, ["run", "verify", ...(skipInternalConfig ? ["--", "--skip-internal-config"] : [])]);
  run(process.execPath, [join(ROOT, "scripts", "generate-command-reference.js"), "--check"]);
  run(process.execPath, [join(ROOT, "scripts", "generate-upgrade-policy.js"), "--check"]);
  // The release artifact must be a production build even when called from an
  // isolated test runner that sets NODE_ENV=test for its own fixtures.
  run(npmCommand, ["run", "webui:build"], { env: { NODE_ENV: "production" } });
  assertProductionWebuiBundle();
  assertReleaseSource(ROOT, revision);

  mkdirSync(releaseDir, { recursive: true });
  cleanManagedReleaseArtifacts(releaseDir, pkg.name);
  cleanLegacyReleaseDirectory(releaseDir, pkg.name);
  const base = `${pkg.name}-${pkg.version}`;
  const workDir = mkdtempSync(join(tmpdir(), "zymail-release-build-"));

  try {
    const outputPolicyDir = join(workDir, "policies");
    const internalConfig = enterprisePolicy
      ? writeInternalReleaseDocuments({ outputDir: outputPolicyDir, profile: enterprisePolicy.profile, policy: enterprisePolicy.policy })
      : writeInternalReleaseFiles({
        configPath: internalConfigPath,
        outputDir: outputPolicyDir,
        appVersion: pkg.version,
        skipInternalConfig,
        onlineDevelopment,
      });
    const npmRoot = join(workDir, "npm");
    mkdirSync(npmRoot, { recursive: true });
    const pack = ["pack", "--json", "--ignore-scripts", "--pack-destination"];
    const basePack = run(npmCommand, [...pack, workDir], { capture: true });
    run("tar", ["-xzf", join(workDir, npmPackageName(basePack)), "-C", npmRoot]);
    const packageRoot = join(npmRoot, "package");
    // The same signed public candidate serves dev self-testing and latest distribution.
    const bundledProfile = onlineDevelopment && updateProfile?.profile.channel === "development"
      ? { ...updateProfile.profile, index_tag: "latest" }
      : updateProfile?.profile;
    if (bundledProfile) {
      writeFileSync(join(packageRoot, BUNDLED_UPDATE_PROFILE), `${JSON.stringify(bundledProfile, null, 2)}\n`, { flag: "wx" });
      if (bundledProfile.custom_ca && updateProfile.ca) {
        writeFileSync(join(packageRoot, BUNDLED_UPDATE_CA), updateProfile.ca, { flag: "wx" });
      }
    }
    writeDependencyLock(packageRoot, join(ROOT, "package-lock.json"), pkg);
    assertNoSensitiveContent(npmRoot, "npm package");
    assertBundledHostVersion(npmRoot, pkg.version);
    const packOutput = run(npmCommand, [...pack, releaseDir, packageRoot], { capture: true });
    const npmPackage = join(releaseDir, npmPackageName(packOutput));

    // Build the runtime a second time, this time with its dependencies inside.
    // The npm tarball installs by resolving a dependency tree against a
    // registry; that is the right transport for `npm i zymail`, and the wrong
    // one for a first install behind a firewall. Measured on Kylin V10 for
    // this release: registry path 7m11s, payload path 4s. Shipping both lets
    // install.sh and setup.ps1 pick the payload and keep the tarball as the
    // fallback, so the published npm package stays lean.
    let offlinePackage = null;
    if (buildOfflinePayload) {
      const offlineDir = join(workDir, "offline");
      const offline = buildOfflineBundle({
        output: offlineDir, tarball: npmPackage, skipInternalConfig: true, internalPolicies: internalConfig,
      });
      offlinePackage = offline.bundle.path;
    }

    const commonRoot = join(workDir, "user-common");
    for (const item of COMMON_USER_BUNDLE_FILES) {
      const source = join(ROOT, item);
      if (!statSync(source, { throwIfNoEntry: false })) {
        throw new Error(`RELEASE_BUILD_FAILED: missing common bundle file: ${item}`);
      }
      copyInto(source, join(commonRoot, item));
    }
    // Existing signed development launchers accept the policies only inside the
    // offline runtime. User archives otherwise ship both direct files and a sidecar.
    if (!onlineDevelopment) {
      copyInto(internalConfig.outputDir, join(commonRoot, "policies"));
      if (materializeRoot && !skipInternalConfig) copyInto(internalConfig.outputDir, resolve(materializeRoot));
    }
    // Inspection runs before npm creates the candidate. These reviewed assets
    // accompany the standalone script; conversion still runs in the npm runtime.
    mkdirSync(join(commonRoot, "scripts"), { recursive: true });
    for (const [source, destination] of [
      ["src/db/migrations/supported-upgrade-sources.json", "supported-upgrade-sources.json"],
      ["src/upgrade/source-catalog.json", "source-catalog.json"],
      ["src/upgrade/input.schema.json", "input.schema.json"],
      ["src/db/schema-v2.sql", "schema-v2.sql"],
    ]) copyFileSync(join(ROOT, source), join(commonRoot, "scripts", destination));

    const rolldownBin = join(ROOT, "node_modules", ".bin", process.platform === "win32" ? "rolldown.cmd" : "rolldown");
    for (const script of ["install.js", "install-service.js", "check-node.js"]) {
      run(rolldownBin, [
        join(ROOT, "scripts", script),
        "-o", join(commonRoot, "scripts", script),
        "--platform", "node",
        "--no-codeSplitting",
        "-e", "fsevents", "-e", "playwright", "-e", "playwright-core",
      ]);
    }

    copyInto(npmPackage, join(commonRoot, "packages", basename(npmPackage)));
    if (offlinePackage) copyInto(offlinePackage, join(commonRoot, "packages", basename(offlinePackage)));
    const policySidecar = onlineDevelopment ? null : await buildPolicySidecar({
      userRoot: commonRoot,
      internalConfig,
      archive: internalPolicyPackage,
    });
    writeFileSync(join(commonRoot, "packages", "SHA256SUMS"), [npmPackage, offlinePackage, policySidecar?.path]
      .filter(Boolean)
      .map((path) => `${sha256(path)}  ${basename(path)}\n`)
      .join(""));

    // Both user bundles derive from the same common payload and share the same
    // build_id, while each archive carries only its own platform entry points
    // and its own build_kind ("user" for macOS/Linux, "windows" for Windows).
    const unixRoot = join(workDir, "user-macos-linux");
    const unixManifest = stagePlatformUserBundle({
      platform: "macos-linux",
      commonRoot,
      destinationRoot: unixRoot,
      identity: identityFor("user"),
      version: pkg.version,
      allowInternalConfig: !onlineDevelopment,
    });

    const windowsRoot = join(workDir, "user-windows");
    const windowsManifest = stagePlatformUserBundle({
      platform: "windows",
      commonRoot,
      destinationRoot: windowsRoot,
      identity: identityFor("windows"),
      version: pkg.version,
      allowInternalConfig: !onlineDevelopment,
      signWindowsScript,
    });

    const unixBundle = join(releaseDir, `${base}-macos-linux.tar.gz`);
    run("tar", ["-czf", unixBundle, ...TAR_OMIT_MAC_METADATA, "-C", unixRoot, "."], { env: TAR_ENV_NO_MAC_METADATA });
    assertNoMacMetadataInTar(unixBundle, "macos-linux bundle");

    const windowsBundle = join(releaseDir, `${base}-windows.zip`);
    const windowsEntries = zipEntries(windowsRoot);
    const strayMacEntries = Object.keys(windowsEntries).filter((name) => MAC_METADATA_ENTRY.test(name) || DS_STORE_ENTRY.test(name));
    if (strayMacEntries.length > 0) {
      throw new Error(`RELEASE_BUILD_FAILED: staged windows bundle contains ${strayMacEntries.length} macOS junk entries (e.g. ${strayMacEntries.slice(0, 3).join(", ")})`);
    }
    writeFileSync(windowsBundle, Buffer.from(zipSync(windowsEntries, { level: 6 })));

    const sourceRoot = join(workDir, "source");
    stageTrackedSource(sourceRoot);
    assertNoSensitiveContent(sourceRoot, "source package");
    writeBuildInfo(sourceRoot, identityFor("source"));

    const sourceBundle = join(releaseDir, `${base}-source.tar.gz`);
    run("tar", [
      "-czf", sourceBundle,
      ...TAR_OMIT_MAC_METADATA,
      "-C", sourceRoot, ".",
    ], { env: TAR_ENV_NO_MAC_METADATA });
    assertNoMacMetadataInTar(sourceBundle, "source bundle");

    const artifacts = [npmPackage, unixBundle, windowsBundle, sourceBundle];
    assertReleaseSource(ROOT, revision);
    const manifestPath = join(releaseDir, "release-manifest.json");
    const manifest = {
      schema_version: 2,
      product: "zy-mail",
      name: pkg.name,
      version: pkg.version,
      cli_version: unixManifest.cli_version,
      skill_version: unixManifest.skill_version,
      contract_version: unixManifest.contract_version,
      minimum_cli_version: unixManifest.minimum_cli_version,
      files: sharedManifestFiles([unixManifest.files, windowsManifest.files]),
      bundle_files: {
        "macos-linux": unixManifest.files,
        windows: windowsManifest.files,
      },
      // Which commit and which schema contract this release was cut from.
      // Every artifact above was built from it, so it is recorded once here
      // rather than four times in the files it already pins.
      build: releaseBuildSummary(identityFor("user")),
      artifacts: artifacts.map((path) => ({ file: basename(path), bytes: statSync(path).size, sha256: sha256(path) })),
    };
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    artifacts.push(manifestPath);

    const checksums = join(releaseDir, "SHA256SUMS");
    writeFileSync(checksums, `${artifacts.map((path) => `${sha256(path)}  ${basename(path)}`).join("\n")}\n`);
    assertReleaseDirectory({ distDir: releaseDir, name: pkg.name, version: pkg.version, allowLaunchers });
    await onPlatformBundles?.({ npmPackage, unixRoot, windowsRoot });
    return { npmPackage, unixBundle, windowsBundle, sourceBundle, manifest: manifestPath, checksums, distDir: releaseDir };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const skipInternalConfig = process.argv.includes("--skip-internal-config");
  const windowsSignerArg = process.argv.indexOf("--windows-script-signer");
  const result = await buildRelease({
    verify: !process.argv.includes("--skip-verify"),
    skipInternalConfig,
    windowsScriptSigner: windowsSignerArg >= 0 ? process.argv[windowsSignerArg + 1] ?? "" : undefined,
    materializeRoot: skipInternalConfig ? null : join(ROOT, "policies"),
  });
  console.log(JSON.stringify(result, null, 2));
}
