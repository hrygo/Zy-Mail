import { createHash, createPublicKey, KeyObject } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, opendir, realpath, rm, writeFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { join, posix, relative, sep } from "node:path";
import {
  OFFLINE_ENTRY, OFFLINE_MANIFEST_ENTRY, OFFLINE_POLICY_DEFAULT_FILES, OFFLINE_PRODUCT, OFFLINE_REQUIRED_FILES, OFFLINE_SCHEMA_VERSION,
  safeOfflinePath, verifyOfflineArchive,
} from "../../src/install/offline.js";
import { parseBuildInfo, parseBuildSummary } from "../../src/release/build-info.js";
import { readReleaseIndexPackage, restoreReleaseRoot } from "../../src/update/bundle.js";
import { readForgeTar, readForgeZip, safeMember } from "./coremail-forge-archive.js";
import { canonicalJson, CoremailForgeError, exactFields, GIT_REVISION, matches, MAX_JSON_BYTES, readBoundedFile,
  requireCondition, SHA256, sha256, SPKI_PEM, VERSION } from "./coremail-forge-common.js";
import { releaseLockDigest } from "./coremail-forge-lock.js";
import { verifyWindowsNpmBins } from "./coremail-forge-npm-bins.js";

const APP_ROOT = "node_modules/zymail";
const PLUGIN_ROOT = `${APP_ROOT}/packages/dsh-mail`;
const DSH_ENTRY = "src/index.mjs";
export const MANAGED_PROTOCOL = "coremail-managed-v1";
// The runtime schema uses STRICT tables and the SQLite built-in JSON functions.
export const SQLITE_MINIMUM = "3.38.0";
const MANAGED_ENTRY = "scripts/coremail-managed.js";
const MANAGED_SCHEMAS = ["request", "result", "profile"].map((part) => `contracts/coremail-managed-${part}-v1.schema.json`);
const SHARED_PROTOCOL = "coremail-managed-v2";
const SHARED_SCHEMAS = ["request", "result"].map(part => `contracts/coremail-managed-${part}-v2.schema.json`);
const SHARED_ENTRIES = ["src/managed/shared-controller.js", "src/managed/shared-worker.js",
  "src/managed/shared-service.js", "src/managed/shared-authorization.js"];
const INLINE_SHARED_PATHS = new Set([...SHARED_SCHEMAS, ...SHARED_ENTRIES]);

const MANAGED_RUNTIME_ENTRIES = Object.freeze({
  "src/managed/product-worker.js": "MANAGED_PRODUCT_WORKER_MISSING",
  "src/managed/dsh-host.js": "MANAGED_DSH_HOST_MISSING",
  "src/managed/dsh-client.js": "MANAGED_DSH_CLIENT_MISSING",
  "src/managed/dsh-transport.js": "MANAGED_DSH_TRANSPORT_MISSING",
  "src/managed/dsh-granted-cli.js": "MANAGED_DSH_GRANTED_CLI_MISSING",
});
const FORGE_RUNTIME_FILES = ["archive", "closure", "common", "components", "lock", "npm-bins", "runtime"]
  .map((part) => `scripts/lib/coremail-forge-${part}.js`);
const MAX_OFFLINE_BYTES = 32 * 1024 * 1024;
const MAX_OFFLINE_MANIFEST_BYTES = 16 * 1024 * 1024;
const MAX_COMPANION_BYTES = 8 * 1024 * 1024;
const PLATFORM_MANIFEST = "release-manifest.json";

export const TARGETS = Object.freeze({
  "macos-arm64": ["darwin", "arm64", "priority"],
  "windows-x64": ["win32", "x64", "priority"],
  "linux-x64": ["linux", "x64", "priority"],
  "linux-arm64": ["linux", "arm64", "priority"],
  "windows-arm64-employee-web": ["win32", "arm64", "employee-web-candidate"],
});

export function targetIdentity(target) {
  requireCondition(typeof target === "string" && Object.hasOwn(TARGETS, target), "FORGE_TARGET_INVALID");
  const [platform, arch, track] = TARGETS[target];
  return { platform, arch, track };
}

export function decodeMetadata(content, code = "FORGE_METADATA_INVALID") {
  requireCondition(content instanceof Uint8Array && content.length > 0 && content.length <= MAX_JSON_BYTES, code);
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(content));
}

function legacyAssetList(lock, platform) {
  const base = `zymail-${lock.version}`;
  const required = {
    platform: `${base}-${platform === "win32" ? "windows.zip" : "macos-linux.tar.gz"}`,
    application: `${base}.tgz`,
    source: `${base}-source.tar.gz`,
    publisher_manifest: PLATFORM_MANIFEST,
  };
  return Object.fromEntries(Object.entries(required).map(([role, name]) => {
    const found = lock.assets.find((asset) => asset.name === name);
    requireCondition(found, `ORIGINAL_${role.toUpperCase()}_MISSING`);
    return [role, found];
  }));
}

async function verifyOuterManifest(root, lock, assets) {
  const bytes = await readBoundedFile(join(root, PLATFORM_MANIFEST));
  requireCondition(bytes.length === assets.publisher_manifest.bytes && sha256(bytes) === assets.publisher_manifest.sha256,
    "ORIGINAL_PUBLISHER_MANIFEST_INTEGRITY_MISMATCH");
  const external = decodeMetadata(bytes);
  const build = parseBuildSummary(external.build, { version: lock.version });
  requireCondition(external.schema_version === 2 && external.version === lock.version
    && build.source_revision === lock.source_revision && Array.isArray(external.artifacts),
  "ORIGINAL_RELEASE_BUILD_MISMATCH");
  for (const role of ["platform", "application", "source"]) {
    const expected = assets[role];
    const rows = external.artifacts.filter((row) => row.file === expected.name);
    requireCondition(rows.length === 1 && rows[0].bytes === expected.bytes && rows[0].sha256 === expected.sha256,
      "ORIGINAL_RELEASE_BUILD_MISMATCH");
  }
  return build;
}

export function checkArchiveManifest(entries, files, manifestPath, code) {
  requireCondition(Array.isArray(files) && entries.size === files.length + 1, code);
  const seen = new Set([manifestPath]);
  for (const file of files) {
    requireCondition(safeMember(file?.path) && !seen.has(file.path), code);
    seen.add(file.path);
    const actual = entries.get(file.path);
    if (typeof file.link === "string") {
      requireCondition(actual?.link === file.link, code);
    } else {
      requireCondition(actual && !actual.link && actual.bytes === file.bytes && actual.sha256 === file.sha256
        && (file.mode === undefined || actual.mode === file.mode), code);
    }
  }
}

function checkSignedSchemas(entries, prefix, paths, code) {
  return Object.fromEntries(paths.map(path => {
    const file = entries.get(prefix + path);
    requireCondition(file?.content?.length === file?.bytes && file?.content?.length > 0
      && decodeMetadata(file.content)?.$id?.endsWith(`/${path.split("/").at(-1)}`), code);
    return [path, file.sha256];
  }));
}

function checkSharedRuntime(entries, prefix) {
  if (![...SHARED_SCHEMAS, ...SHARED_ENTRIES].some(path => entries.has(prefix + path))) return null;
  requireCondition(prefix === APP_ROOT + "/", "MANAGED_SHARED_RUNTIME_REQUIRED");
  const code = "MANAGED_SHARED_CLOSURE_INCOMPLETE";
  const schemas = checkSignedSchemas(entries, prefix, SHARED_SCHEMAS, code);
  const entryDigests = Object.fromEntries(SHARED_ENTRIES.map(path => {
    const file = entries.get(prefix + path);
    requireCondition(file?.bytes > 0 && !file.link && matches(file.sha256, SHA256), code);
    return [path, file.sha256];
  }));
  return { protocol: SHARED_PROTOCOL, schemas, entries: entryDigests };
}

function checkManagedFiles(entries, prefix) {
  const entry = entries.get(`${prefix}${MANAGED_ENTRY}`);
  if (!entry) return null;
  for (const [path, code] of Object.entries(MANAGED_RUNTIME_ENTRIES)) {
    const item = entries.get(`${prefix}${path}`);
    requireCondition(item?.bytes > 0 && !item.link && matches(item.sha256, SHA256), code);
  }
  const schemas = checkSignedSchemas(entries, prefix, MANAGED_SCHEMAS, "MANAGED_SCHEMA_INVALID");
  const shared = checkSharedRuntime(entries, prefix);
  requireCondition(entry.bytes > 0 && !entry.link, "MANAGED_ENTRY_INVALID");
  return { protocol: MANAGED_PROTOCOL, path: MANAGED_ENTRY, sha256: entry.sha256, schemas, ...(shared && { shared }) };
}

function checkDshMarket(market, offline, version) {
  const metadata = decodeMetadata(market.get("package/package.json")?.content, "DSH_MARKET_MISMATCH");
  const isDshCode = (path) => path.startsWith("src/") || path === "client.js" || path === "cordis.patch.yml";
  const product = new Map([...offline].filter(([path]) => path.startsWith(`${PLUGIN_ROOT}/`))
    .map(([path, file]) => [path.slice(PLUGIN_ROOT.length + 1), file]).filter(([path]) => isDshCode(path)));
  const published = new Map([...market].filter(([path]) => path.startsWith("package/"))
    .map(([path, file]) => [path.slice("package/".length), file]).filter(([path]) => isDshCode(path)));
  requireCondition(metadata.name === "dsh-coremail" && metadata.version === version && metadata.dependencies?.zymail === version
    && product.size === published.size && [...product].every(([path, file]) => published.get(path)?.sha256 === file.sha256),
  "DSH_MARKET_MISMATCH");
}

function checkPlugin(entries, version) {
  const file = entries.get(`${PLUGIN_ROOT}/package.json`);
  requireCondition(file, "DSH_MAIL_MISSING");
  const plugin = decodeMetadata(file.content);
  requireCondition(plugin.name === "dsh-coremail" && plugin.version === version
    && plugin.dependencies?.zymail === version, "DSH_MAIL_VERSION_MISMATCH");
  requireCondition([DSH_ENTRY, "client.js", "cordis.patch.yml"]
    .every((path) => entries.get(`${PLUGIN_ROOT}/${path}`)?.bytes > 0), "DSH_MAIL_INCOMPLETE");
  return {
    version, path: "packages/dsh-mail", sha256: file.sha256, node_minimum: minimumNode(plugin.engines?.node),
    entry_sha256: entries.get(`${PLUGIN_ROOT}/${DSH_ENTRY}`).sha256,
    client_sha256: entries.get(`${PLUGIN_ROOT}/client.js`).sha256,
    patch_sha256: entries.get(`${PLUGIN_ROOT}/cordis.patch.yml`).sha256,
  };
}

export function minimumNode(engine) {
  const match = /^>=(\d{1,3}\.\d{1,3})(?:\.(\d{1,3}))?$/.exec(engine);
  const normalized = match && `${match[1]}.${match[2] ?? "0"}`;
  requireCondition(matches(normalized, VERSION), "NODE_MINIMUM_UNSUPPORTED");
  return normalized;
}

function inlineFiles(decoded) {
  return new Map(decoded.entries.map(({ path, content, mode }) => [
    path, { content, mode, bytes: content.length, sha256: sha256(content) },
  ]));
}

async function readLegacyRuntime({ lock, platform, root, signal }) {
  const assets = legacyAssetList(lock, platform);
  const build = await verifyOuterManifest(root, lock, assets);
  const offlinePath = `packages/zymail-${lock.version}-offline.tgz`;
  const platformPath = join(root, assets.platform.name);
  const retain = (path) => path === offlinePath ? MAX_OFFLINE_BYTES
    : ["build-info.json", PLATFORM_MANIFEST].includes(path) ? MAX_JSON_BYTES : 0;
  const entries = platform === "win32"
    ? await readForgeZip(platformPath, retain, assets.platform)
    : await readForgeTar(platformPath, { retain, expected: assets.platform, signal });
  const manifest = decodeMetadata(entries.get(PLATFORM_MANIFEST)?.content);
  const identity = parseBuildInfo(decodeMetadata(entries.get("build-info.json")?.content));
  requireCondition(manifest.schema_version === 2 && manifest.product === "zy-mail"
    && manifest.cli_version === lock.version && manifest.skill_version === lock.version
    && canonicalJson(manifest.build) === canonicalJson(build)
    && identity.build_kind === (platform === "win32" ? "windows" : "user")
    && identity.version === lock.version && identity.source_revision === lock.source_revision
    && identity.build_id === build.build_id, "ORIGINAL_PLATFORM_BUILD_MISMATCH");
  checkArchiveManifest(entries, manifest.files, PLATFORM_MANIFEST, "ORIGINAL_PLATFORM_MANIFEST_MISMATCH");
  const originalApplication = entries.get(`packages/${assets.application.name}`);
  requireCondition(originalApplication?.bytes === assets.application.bytes && originalApplication?.sha256 === assets.application.sha256,
    "ORIGINAL_APPLICATION_MISMATCH");
  const bundled = entries.get(offlinePath);
  requireCondition(bundled?.bytes > 0 && bundled.bytes === bundled.content.length, "OFFLINE_RUNTIME_MISSING");
  return { assets, offlinePath, bundled, buildId: build.build_id,
    platformManifestDigest: entries.get(PLATFORM_MANIFEST).sha256 };
}

function onlineAssetList(lock, platform) {
  const version = lock.version;
  const required = {
    platform: `zymail-release-install-${platform === "win32" ? "windows" : "unix"}-${version}.tgz`,
    application: `zymail-${version}.tgz`,
    signed_index: `zymail-release-index-${version}.tgz`,
    dsh_market: `dsh-coremail-${version}.tgz`,
  };
  return Object.fromEntries(Object.entries(required).map(([role, name]) => {
    const found = lock.assets.find((asset) => asset.name === name);
    requireCondition(found, `ORIGINAL_${role.toUpperCase()}_MISSING`);
    return [role, found];
  }));
}

export function targetOriginals(lock, target) {
  const { platform } = targetIdentity(target);
  const online = lock.assets.some(({ name }) => name === `zymail-release-index-${lock.version}.tgz`
    || name.startsWith("zymail-release-install-"));
  const assets = online ? onlineAssetList(lock, platform) : legacyAssetList(lock, platform);
  return { assets, platform, online };
}

function officialPublicTrust(value) {
  const invalid = "OFFICIAL_INDEX_TRUST_REQUIRED";
  requireCondition(exactFields(value, ["keyId", "publicKey", "channel"])
    && matches(value.keyId, /^[A-Za-z0-9._-]{1,64}$/)
    && ["development", "production"].includes(value.channel), invalid);
  try {
    requireCondition(value.publicKey instanceof KeyObject || matches(value.publicKey, SPKI_PEM), invalid);
    const key = value.publicKey instanceof KeyObject ? value.publicKey : createPublicKey(value.publicKey);
    requireCondition(key.type === "public" && key.asymmetricKeyType === "ed25519", invalid);
    return {
      trustedKeys: { [value.keyId]: key }, channel: value.channel, keyId: value.keyId,
      fingerprint: sha256(key.export({ type: "spki", format: "der" })),
    };
  } catch {
    throw new CoremailForgeError(invalid);
  }
}

async function snapshotOnlineAsset(root, scratch, asset, limit) {
  const content = await readBoundedFile(join(root, asset.name), limit);
  requireCondition(content.length === asset.bytes && sha256(content) === asset.sha256, "ORIGINAL_ASSET_INTEGRITY_MISMATCH");
  const destination = join(scratch, asset.name);
  await writeFile(destination, content, { flag: "wx", mode: 0o600 });
  return destination;
}

async function readOnlineRuntime({ lock, platform, root, officialTrust, signal }) {
  const assets = onlineAssetList(lock, platform);
  const trust = officialPublicTrust(officialTrust);
  const platformKey = platform === "win32" ? "windows" : "macos_linux";
  const scratch = await mkdtemp(join(tmpdir(), "coremail-forge-online-"));
  try {
    const indexPath = await snapshotOnlineAsset(root, scratch, assets.signed_index, 128 * 1024);
    let verified;
    try {
      verified = await readReleaseIndexPackage({
        packagePath: indexPath, stagingDir: scratch, ...trust,
        expectedVersion: lock.version, expectedArtifact: assets.signed_index, signal,
      });
    } catch {
      throw new CoremailForgeError("OFFICIAL_INDEX_UNTRUSTED");
    }
    const { index, indexSha256 } = verified;
    requireCondition(index.source_revision === lock.source_revision, "OFFICIAL_INDEX_SOURCE_MISMATCH");
    for (const [role, signed] of [["application", index.artifacts.application], ["platform", index.artifacts[platformKey]]]) {
      requireCondition(assets[role].bytes === signed.bytes && assets[role].sha256 === signed.sha256,
        "OFFICIAL_INDEX_ASSET_MISMATCH");
    }
    const [applicationPath, companionPath] = await Promise.all([
      snapshotOnlineAsset(root, scratch, assets.application, 64 * 1024 * 1024),
      snapshotOnlineAsset(root, scratch, assets.platform, 64 * 1024 * 1024),
    ]);
    const restored = await restoreReleaseRoot({ index, platform: platformKey, applicationPath,
      companionPath, stagingDir: scratch, signal });
    const offlinePath = `packages/zymail-${lock.version}-offline.tgz`;
    const content = await readBoundedFile(join(restored.releaseRoot, offlinePath), MAX_OFFLINE_BYTES);
    const retain = () => MAX_JSON_BYTES;
    const market = await readForgeTar(join(root, assets.dsh_market.name), {
      expected: assets.dsh_market, compressedLimit: 4 * 1024 * 1024, expandedLimit: 16 * 1024 * 1024, retain, signal,
    });
    return {
      assets, offlinePath, bundled: { content, bytes: content.length, sha256: sha256(content) }, market,
      buildId: index.build_id, platformManifestDigest: index.artifacts[platformKey].release_manifest_sha256,
      official: { index_sha256: indexSha256, key_id: trust.keyId, spki_sha256: trust.fingerprint, channel: trust.channel },
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function readForgeRuntimeBundle({ lock, target, root, officialTrust, signal }) {
  const { platform, online } = targetOriginals(lock, target);
  const { assets, offlinePath, bundled, buildId, platformManifestDigest, official, market } = online
    ? await readOnlineRuntime({ lock, platform, root, officialTrust, signal })
    : await readLegacyRuntime({ lock, platform, root, signal });
  const decoded = verifyOfflineArchive(bundled.content, { expectedVersion: lock.version, expectedSha256: bundled.sha256 });
  requireCondition(decoded.ok, "OFFLINE_RUNTIME_INVALID");
  const offlineEntries = inlineFiles(decoded);
  const app = decodeMetadata(offlineEntries.get(`${APP_ROOT}/package.json`)?.content);
  requireCondition(app.name === "zymail" && app.version === lock.version, "OFFLINE_APPLICATION_MISMATCH");
  const playwright = decodeMetadata(offlineEntries.get("node_modules/playwright-core/package.json")?.content);
  const browsers = decodeMetadata(offlineEntries.get("node_modules/playwright-core/browsers.json")?.content).browsers;
  requireCondition(playwright.name === "playwright-core" && app.dependencies?.["playwright-core"] === playwright.version
    && matches(playwright.version, VERSION) && Array.isArray(browsers), "OFFLINE_PLAYWRIGHT_MISMATCH");
  const runtime = {
    assets, ...(official ? { official_index: official } : {}),
    platform_manifest_sha256: platformManifestDigest,
    build_id: buildId,
    offline: { path: offlinePath, bytes: bundled.bytes, sha256: bundled.sha256,
      manifest_sha256: offlineEntries.get(OFFLINE_MANIFEST_ENTRY).sha256 },
    node_minimum: minimumNode(app.engines?.node),
    sqlite_minimum: SQLITE_MINIMUM,
    playwright_version: playwright.version,
    dsh_mail: null,
    managed: null,
  };
  const issues = [];
  for (const [component, assign] of [
    ["dsh_mail", () => {
      runtime.dsh_mail = checkPlugin(offlineEntries, lock.version);
      if (market) checkDshMarket(market, offlineEntries, lock.version);
    }],
    ["managed", () => { runtime.managed = checkManagedFiles(offlineEntries, `${APP_ROOT}/`); }],
  ]) {
    try { assign(); }
    catch (error) { issues.push({ component, code: error.code ?? "OFFLINE_METADATA_INVALID" }); }
  }
  return { runtime, offlineArchive: bundled.content, offlineEntries, browsers, issues };
}

export function managedCompanionManifest({ lock, target, runtime, sourceRevision, entries }) {
  return {
    schema: "coremail-forge-managed-companion-v1", protocol: MANAGED_PROTOCOL, release_id: lock.release_id,
    target, version: lock.version, source_revision: sourceRevision, release_lock_sha256: releaseLockDigest(lock),
    platform_sha256: runtime.assets.platform.sha256, offline_sha256: runtime.offline.sha256,
    files: [...entries].map(([path, { bytes, sha256 }]) => ({ path, bytes, sha256 })),
  };
}

export function validateManagedCompanionEntries(entries, offlineEntries) {
  const offlineKeys = new Set([...offlineEntries.keys()].map((path) => path.normalize("NFC").toLowerCase()));
  for (const [path] of entries) {
    requireCondition(matchManagedPath(path) && !offlineKeys.has(`${APP_ROOT}/${path}`.normalize("NFC").toLowerCase()),
      "MANAGED_COMPANION_PATH_CONFLICT");
  }
  const managed = checkManagedFiles(entries, "");
  requireCondition(managed, "MANAGED_ENTRY_MISSING");
  for (const [path, row] of entries) {
    if (!path.endsWith(".js")) continue;
    const source = new TextDecoder("utf-8", { fatal: true }).decode(row.content);
    // Check fixed source-file ESM imports without loading candidate code.
    const imports = [
      ...source.matchAll(/^\s*(?:import|export)\s+(?:[\s\S]*?\sfrom\s*)?["']([^"'\r\n]+)["']/gm),
      ...source.matchAll(/\bimport\s*\(\s*["']([^"'\r\n]+)["']\s*\)/g),
    ].map(match => match[1]);
    for (const requested of imports) {
      if (isBuiltin(requested)) continue;
      if (requested.startsWith(".")) {
        const dependency = posix.normalize(posix.join(posix.dirname(path), requested));
        requireCondition(safeMember(dependency) && (entries.has(dependency) || offlineEntries.has(`${APP_ROOT}/${dependency}`)),
          "MANAGED_COMPANION_DEPENDENCY_MISSING");
      } else {
        const packageName = requested.startsWith("@") ? requested.split("/").slice(0, 2).join("/") : requested.split("/")[0];
        requireCondition(safeMember(requested) && offlineEntries.has(`node_modules/${packageName}/package.json`),
          "MANAGED_COMPANION_DEPENDENCY_MISSING");
      }
    }
  }
  return managed;
}

async function readCompanionArchive(path, artifact, signal) {
  const manifestPath = "managed-manifest.json";
  const entries = await readForgeTar(path, {
    compressedLimit: MAX_COMPANION_BYTES, expandedLimit: MAX_COMPANION_BYTES,
    retain: () => MAX_COMPANION_BYTES, expected: artifact, signal,
  });
  const manifest = decodeMetadata(entries.get(manifestPath)?.content);
  requireCondition(exactFields(manifest, ["schema", "protocol", "release_id", "version", "target", "source_revision",
    "platform_sha256", "offline_sha256", "release_lock_sha256", "files"])
    && manifest.schema === "coremail-forge-managed-companion-v1" && manifest.protocol === MANAGED_PROTOCOL,
  "MANAGED_COMPANION_BINDING_MISMATCH");
  requireCondition(Array.isArray(manifest.files)
    && manifest.files.every((file) => exactFields(file, ["path", "bytes", "sha256"])), "MANAGED_COMPANION_MANIFEST_MISMATCH");
  checkArchiveManifest(entries, manifest.files, manifestPath, "MANAGED_COMPANION_MANIFEST_MISMATCH");
  entries.delete(manifestPath);
  return { manifest, entries };
}

export async function readForgeManagedCompanion({ lock, target, root, material, runtime, offlineEntries, signal }) {
  requireCondition(!runtime.managed && matches(material.source_revision, GIT_REVISION), "MANAGED_COMPANION_NOT_APPLICABLE");
  const { manifest, entries } = await readCompanionArchive(join(root, material.artifact.file), material.artifact, signal);
  requireCondition(manifest.release_id === lock.release_id && manifest.target === target && manifest.version === lock.version
    && manifest.source_revision === material.source_revision && manifest.platform_sha256 === runtime.assets.platform.sha256
    && manifest.release_lock_sha256 === releaseLockDigest(lock)
    && manifest.offline_sha256 === runtime.offline.sha256, "MANAGED_COMPANION_BINDING_MISMATCH");
  return { managed: validateManagedCompanionEntries(entries, offlineEntries), companionEntries: entries };
}

export function matchManagedPath(path) {
  // Shared v2 runtime files are only valid inline in the authenticated offline
  // runtime; legacy companion archives continue to carry the v1 closure only.
  return safeMember(path) && !INLINE_SHARED_PATHS.has(path)
    && (path === MANAGED_ENTRY || MANAGED_SCHEMAS.includes(path) || FORGE_RUNTIME_FILES.includes(path)
    || /^src\/managed\/[a-z0-9_./-]+\.js$/i.test(path));
}

const INSTALLED_CHANGED = "MANAGED_INSTALLED_RUNTIME_CHANGED";
const OFFLINE_DEFAULT_PATHS = Object.values(OFFLINE_POLICY_DEFAULT_FILES);

async function installedManifest(path, runtime, version) {
  const bytes = await readBoundedFile(path, MAX_OFFLINE_MANIFEST_BYTES);
  requireCondition(matches(runtime.offline.sha256, SHA256) && sha256(bytes) === runtime.offline.manifest_sha256,
    INSTALLED_CHANGED);
  const manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  requireCondition(manifest.schema_version === OFFLINE_SCHEMA_VERSION && manifest.product === OFFLINE_PRODUCT
    && manifest.version === version && manifest.entry === OFFLINE_ENTRY && Array.isArray(manifest.files)
    && manifest.file_count === manifest.files.length && manifest.files.length <= 30_000, INSTALLED_CHANGED);
  const files = new Map();
  let totalBytes = 0;
  for (const file of manifest.files) {
    requireCondition(safeMember(file?.path) && safeOfflinePath(file.path) === file.path
      && file.path !== OFFLINE_MANIFEST_ENTRY && !files.has(file.path) && matches(file.sha256, SHA256)
      && Number.isSafeInteger(file.bytes) && file.bytes >= 0 && Number.isInteger(file.mode)
      && file.mode >= 0 && file.mode <= 0o777, INSTALLED_CHANGED);
    totalBytes += file.bytes;
    files.set(file.path, file);
  }
  requireCondition(totalBytes === manifest.total_bytes && OFFLINE_REQUIRED_FILES.every((path) => files.has(path)),
    INSTALLED_CHANGED);
  return files;
}

async function verifyInstalledFile(path, expected, signal, allowStandardMode) {
  const flags = process.platform === "win32" ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW;
  const handle = await open(path, flags);
  try {
    const stat = await handle.stat();
    requireCondition(stat.isFile() && stat.size === expected.bytes, INSTALLED_CHANGED);
    if (process.platform !== "win32") {
      const mode = expected.mode & 0o111 ? 0o700 : 0o600;
      const actual = stat.mode & 0o777;
      const standard = allowStandardMode && (expected.mode & 0o022) === 0 && actual === expected.mode;
      requireCondition(stat.uid === process.getuid() && (actual === mode || standard), INSTALLED_CHANGED);
    }
    const hash = createHash("sha256");
    // A deadline can expire during stat before the stream iterator can observe it.
    signal?.throwIfAborted();
    for await (const chunk of handle.createReadStream({ autoClose: false, signal })) hash.update(chunk);
    requireCondition(hash.digest("hex") === expected.sha256, INSTALLED_CHANGED);
  } finally {
    await handle.close();
  }
}

async function verifyInstalledDirectory(path) {
  const info = await lstat(path);
  requireCondition(info.isDirectory() && (process.platform === "win32" ||
    (info.uid === process.getuid() && (info.mode & 0o022) === 0)), INSTALLED_CHANGED);
}

async function verifyNpmBins(directory, path, files, signal) {
  await verifyInstalledDirectory(path);
  if (process.platform === "win32") return verifyWindowsNpmBins(directory, path, files, signal);
  // Unix npm creates symbolic links to the signed executables.
  for await (const entry of await opendir(path)) {
    signal?.throwIfAborted();
    requireCondition(entry.isSymbolicLink(), INSTALLED_CHANGED);
    const destination = await realpath(join(path, entry.name));
    requireCondition(files.has(relative(directory, destination).split(sep).join("/")), INSTALLED_CHANGED);
  }
}

async function verifyInstalledTree(directory, files, signal, allowStandardMode) {
  const directories = new Set();
  for (const path of files.keys()) {
    for (let parent = posix.dirname(path); parent !== "." && !directories.has(parent); parent = posix.dirname(parent)) {
      directories.add(parent);
    }
  }
  const pending = ["node_modules"];
  const unverified = new Set(files.keys());
  let npmBinDirectory;
  while (pending.length) {
    signal?.throwIfAborted();
    const prefix = pending.pop();
    const root = join(directory, prefix);
    await verifyInstalledDirectory(root);
    for await (const entry of await opendir(root)) {
      signal?.throwIfAborted();
      const path = `${prefix}/${entry.name}`;
      if (allowStandardMode && path === "node_modules/.package-lock.json" && !files.has(path)) {
        const info = await lstat(join(directory, path));
        requireCondition(info.isFile() && (process.platform === "win32" ||
          (info.uid === process.getuid() && (info.mode & 0o022) === 0)), INSTALLED_CHANGED);
        continue;
      }
      if (allowStandardMode && path === "node_modules/.bin" && !directories.has(path)) {
        npmBinDirectory = join(directory, path);
        continue;
      }
      if (entry.isDirectory()) {
        requireCondition(directories.has(path), INSTALLED_CHANGED);
        pending.push(path);
      } else {
        requireCondition(entry.isFile() && unverified.delete(path), INSTALLED_CHANGED);
        await verifyInstalledFile(join(directory, path), files.get(path), signal, allowStandardMode);
      }
    }
  }
  // Signed online installations provision these two offline defaults into the
  // separately verified user policy store. The npm artifact omits the pair.
  if (allowStandardMode && OFFLINE_DEFAULT_PATHS.every(path => unverified.has(path))) {
    for (const path of OFFLINE_DEFAULT_PATHS) unverified.delete(path);
  }
  requireCondition(unverified.size === 0, INSTALLED_CHANGED);
  if (npmBinDirectory) await verifyNpmBins(directory, npmBinDirectory, files, signal);
}

/**
 * Recheck a prepared Coremail tree using the runtime record from an authenticated
 * Forge envelope. The retained companion archive is required for companion
 * installs because the envelope authenticates its archive digest.
 */
export async function verifyInstalledForgeRuntime({
  directory, version, runtime, companionArchivePath, signal, allowStandardMode = false, manifestPath,
}) {
  signal?.throwIfAborted();
  try {
    requireCondition(matches(version, VERSION) && runtime?.managed?.protocol === MANAGED_PROTOCOL
      && runtime.managed.path === MANAGED_ENTRY && runtime.dsh_mail?.version === version
      && runtime.dsh_mail.path === "packages/dsh-mail" && (await lstat(directory)).isDirectory(), INSTALLED_CHANGED);
    const root = await realpath(directory);
    const files = await installedManifest(manifestPath ?? join(root, OFFLINE_MANIFEST_ENTRY), runtime, version);
    for (const [path, digest] of [
      ["package.json", runtime.dsh_mail.sha256], [DSH_ENTRY, runtime.dsh_mail.entry_sha256],
      ["client.js", runtime.dsh_mail.client_sha256], ["cordis.patch.yml", runtime.dsh_mail.patch_sha256],
    ]) {
      requireCondition(matches(digest, SHA256) && files.get(`${PLUGIN_ROOT}/${path}`)?.sha256 === digest, INSTALLED_CHANGED);
    }
    if (runtime.managed.source === "companion") {
      requireCondition(typeof companionArchivePath === "string" && runtime.managed.artifact, INSTALLED_CHANGED);
      const { entries, manifest } = await readCompanionArchive(companionArchivePath, runtime.managed.artifact, signal);
      requireCondition(manifest.version === version && manifest.offline_sha256 === runtime.offline.sha256
        && manifest.platform_sha256 === runtime.assets.platform.sha256, INSTALLED_CHANGED);
      validateManagedCompanionEntries(entries, files);
      for (const [path, data] of entries) files.set(`${APP_ROOT}/${path}`, data);
    } else {
      requireCondition(runtime.managed.source === "offline_runtime" && companionArchivePath === undefined, INSTALLED_CHANGED);
    }
    const signedManagedDigests = { ...runtime.managed.schemas, [MANAGED_ENTRY]: runtime.managed.sha256 };
    for (const path of [MANAGED_ENTRY, ...MANAGED_SCHEMAS]) {
      requireCondition(matches(signedManagedDigests[path], SHA256)
        && files.get(`${APP_ROOT}/${path}`)?.sha256 === signedManagedDigests[path], INSTALLED_CHANGED);
    }
    requireCondition(Object.keys(MANAGED_RUNTIME_ENTRIES).every((path) => files.get(`${APP_ROOT}/${path}`)?.bytes > 0),
      INSTALLED_CHANGED);
    if (runtime.managed.shared) {
      const { shared } = runtime.managed;
      const digests = { ...shared.schemas, ...shared.entries };
      requireCondition(runtime.managed.source === "offline_runtime" && shared.protocol === SHARED_PROTOCOL
        && [...SHARED_SCHEMAS, ...SHARED_ENTRIES].every(path => matches(digests[path], SHA256)
          && files.get(`${APP_ROOT}/${path}`)?.sha256 === digests[path]), INSTALLED_CHANGED);
    }
    for (const prefix of ["node_modules", APP_ROOT, APP_ROOT + "/src", APP_ROOT + "/src/managed"]) {
      await verifyInstalledDirectory(join(root, prefix));
    }
    for (const name of Object.keys(MANAGED_RUNTIME_ENTRIES)) {
      const path = APP_ROOT + "/" + name;
      await verifyInstalledFile(join(root, path), files.get(path), signal, allowStandardMode);
    }
    await verifyInstalledTree(root, files, signal, allowStandardMode);
    return { appRoot: join(root, APP_ROOT), dshMailRoot: join(root, PLUGIN_ROOT) };
  } catch {
    signal?.throwIfAborted();
    throw new CoremailForgeError(INSTALLED_CHANGED);
  }
}
