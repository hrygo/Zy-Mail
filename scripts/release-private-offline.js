#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { verify } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { unzipSync, zipSync } from "fflate";

import { CHROMIUM_MANIFEST_ENTRY, chromiumPackageCandidates } from "../src/install/chromium-offline.js";
import { parseStableVersion } from "../src/upgrade/policy.js";
import { writeUpdateArchive } from "../src/update/archive.js";
import { measureUpdateArtifact, PLATFORM_MANIFEST_FILE, readReleaseIndexPackage, restoreReleaseRoot } from "../src/update/bundle.js";
import { buildOfflineBundle, verifyOfflineProduct } from "./build-offline-bundle.mjs";
import { readReleaseJson, releaseError, sha256 } from "./lib/private-release-receipts.js";
import { NODE_PINS, NODE_VERSION } from "./online-launcher-inputs.js";
import { onlineArtifactPaths } from "./verify-online-release.js";

const MANIFEST = "release-offline.json";
const SIGNATURE = "release-offline.sig";
const POLICY = "updates.json";
const PLATFORMS = ["macos_linux", "windows"];
const LIMIT = 900 * 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/u;
const KEY = /^[A-Za-z0-9._-]{1,64}$/u;
const ROOT = fileURLToPath(new URL("..", import.meta.url));

function tarEntry(archive, entry, maxBuffer = 2 * 1024 * 1024) {
  return execFileSync("tar", ["-xOzf", archive, entry], {
    maxBuffer, timeout: 120_000, stdio: ["ignore", "pipe", "ignore"], env: { PATH: process.env.PATH },
  });
}

async function archivedMetadata(path, entry, zip = false) {
  try {
    const bytes = zip
      ? unzipSync(await readFile(path), { filter: (item) => item.name === entry && item.originalSize <= 2 * 1024 * 1024 })[entry]
      : tarEntry(path, entry);
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw releaseError("RELEASE_OFFLINE_ARCHIVE_METADATA_INVALID");
  }
}

async function fileFact(directory, name) {
  return { file: name, ...await measureUpdateArtifact(join(directory, name), { maxBytes: LIMIT }) };
}

function platformFile(version, role) {
  return "zymail-" + version + (role === "windows" ? "-windows.zip" : "-macos-linux.tar.gz");
}

function toolchainNames(version, target) {
  const [os, arch] = target.split("-");
  const platform = os === "win" ? "win32" : os;
  const root = "node-" + NODE_VERSION + "-" + target;
  return { platform, arch, node: root + (os === "win" ? ".zip" : ".tar.gz"),
    npmEntry: root + (os === "win" ? "/node_modules/npm/package.json" : "/lib/node_modules/npm/package.json"),
    chromium: chromiumPackageCandidates({ version, platform, arch })[0] };
}

async function rebuildPlatform({ role, signed, paths, scratch, delivery }) {
  const { releaseRoot } = await restoreReleaseRoot({
    index: signed.index, platform: role, applicationPath: paths.applicationPath,
    companionPath: role === "windows" ? paths.windowsPath : paths.macosLinuxPath, stagingDir: scratch,
  });
  const manifest = await readReleaseJson(join(releaseRoot, PLATFORM_MANIFEST_FILE));
  const entries = [PLATFORM_MANIFEST_FILE, ...manifest.files.map(({ path }) => path)];
  const archive = join(delivery, platformFile(signed.index.version, role));
  if (role === "windows") {
    const pairs = [];
    for (const path of entries) pairs.push([path, await readFile(join(releaseRoot, path))]);
    await writeFile(archive, zipSync(Object.fromEntries(pairs), { level: 6 }), { flag: "wx", mode: 0o600 });
  } else {
    await writeUpdateArchive(archive, entries.map((path) => ({ path, file: join(releaseRoot, path) })));
  }
  return releaseRoot;
}

async function pluginArchive({ delivery, scratch, paths, releaseRoot, version }) {
  const name = "dsh-coremail-" + version + "-offline.tgz";
  const output = join(scratch, "plugin");
  const productPolicy = {
    outputDir: join(releaseRoot, "policies"),
    files: ["product-profile.json", "recipient-policy.json"],
  };
  const build = buildOfflineBundle({ bundle: true, output, tarball: paths.applicationPath,
    skipInternalConfig: true, internalPolicies: productPolicy, softwareCenter: true });
  const archive = build.plugin_bundle.path;
  await measureUpdateArtifact(archive, { maxBytes: LIMIT });
  const manifest = await archivedMetadata(archive, "package/package.json");
  if (manifest.name !== "dsh-coremail" || manifest.version !== version || manifest.private !== true ||
      manifest.zy_mail_software_center !== true || manifest.dependencies?.zymail) {
    throw releaseError("RELEASE_OFFLINE_PLUGIN_INVALID");
  }
  const payload = "zymail-" + version + "-offline.tgz";
  // The plugin must carry the exact same offline product tree and approved
  // policy as the staged application, including a valid native host entry.
  const nested = tarEntry(archive, "package/offline/" + payload, 200 * 1024 * 1024);
  const stagedPayload = await measureUpdateArtifact(join(releaseRoot, "packages", payload));
  if (nested.length !== stagedPayload.bytes || sha256(nested) !== stagedPayload.sha256) {
    const path = join(scratch, payload);
    await writeFile(path, nested, { flag: "wx", mode: 0o600 });
    verifyOfflineProduct({ tarball: paths.applicationPath, offlinePackage: path, version, allowInternalPolicy: true });
    // Internal documents are part of the enterprise delivery for this build.
    const { verifyOfflineArchive } = await import("../src/install/offline.js");
    const actual = verifyOfflineArchive(path, { expectedVersion: version });
    for (const policy of ["product-profile.json", "recipient-policy.json"]) {
      const entry = actual.entries.find((item) => item.path === "node_modules/zymail/policies/" + policy);
      if (!entry?.content.equals(await readFile(join(releaseRoot, "policies", policy)))) {
        throw releaseError("RELEASE_OFFLINE_PLUGIN_POLICY_MISMATCH");
      }
    }
  }
  const bootstrap = await archivedMetadata(archive, "package/bootstrap/node_modules/zymail/package.json");
  const patch = tarEntry(archive, "package/cordis.patch.yml", 64 * 1024).toString("utf8");
  if (bootstrap.name !== "zymail" || bootstrap.version !== version || !patch.includes("./src/index.mjs")
    || !/\bid: dsh-mail\b/u.test(patch)) throw releaseError("RELEASE_OFFLINE_PLUGIN_INVALID");
  await copyFile(archive, join(delivery, name), constants.COPYFILE_EXCL);
  return fileFact(delivery, name);
}

async function stageToolchain({ source, delivery, version, target, playwrightVersion }) {
  const names = toolchainNames(version, target);
  const node = await fileFact(source, names.node);
  if (node.sha256 !== NODE_PINS[target].archive) throw releaseError("RELEASE_OFFLINE_NODE_DIGEST_MISMATCH");
  const npm = await archivedMetadata(join(source, node.file), names.npmEntry, names.platform === "win32");
  if (npm.name !== "npm") throw releaseError("RELEASE_OFFLINE_NODE_METADATA_INVALID");
  parseStableVersion(npm.version);
  const chromium = await fileFact(source, names.chromium);
  const sidecar = join(source, names.chromium + ".sha256");
  const approved = await lstat(sidecar);
  if (!approved.isFile() || approved.size > 1024) throw releaseError("RELEASE_OFFLINE_CHROMIUM_CHECKSUM_REQUIRED");
  const [checksum, filename] = (await readFile(sidecar, "utf8")).trim().split(/\s+/u);
  if (checksum !== chromium.sha256 || filename !== chromium.file) throw releaseError("RELEASE_OFFLINE_CHROMIUM_DIGEST_MISMATCH");
  const browser = await archivedMetadata(join(source, chromium.file), CHROMIUM_MANIFEST_ENTRY);
  if (browser.platform !== names.platform || browser.arch !== names.arch || browser.version !== version
    || browser.playwright_version !== playwrightVersion || !/^\d+$/u.test(browser.revisions?.chromium ?? "")) {
    throw releaseError("RELEASE_OFFLINE_CHROMIUM_METADATA_INVALID");
  }
  for (const { file } of [node, chromium]) await copyFile(join(source, file), join(delivery, file), constants.COPYFILE_EXCL);
  return { platform: names.platform, arch: names.arch, node: { ...node, version: NODE_VERSION, npm_version: npm.version },
    chromium: { ...chromium, playwright_version: playwrightVersion, revision: browser.revisions.chromium } };
}

export async function prepareOfflineDelivery({ job, directory, options, environment, sign }) {
  const destination = join(directory, "offline");
  const exists = await lstat(destination).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (exists) return verifyOfflineDelivery({ directory: destination, publicKey: environment.publicKey, job });
  if (!sign || !options["offline-inputs"]) throw releaseError("RELEASE_OFFLINE_INPUTS_REQUIRED");
  const source = resolve(options["offline-inputs"]);
  const scratch = await mkdtemp(join(directory, ".offline-"));
  try {
    const delivery = join(scratch, "delivery");
    await mkdir(delivery, { mode: 0o700 });
    const paths = onlineArtifactPaths(join(directory, "candidate"), job.version);
    const signed = await readReleaseIndexPackage({ packagePath: paths.indexPath, stagingDir: scratch,
      expectedVersion: job.version, channel: job.channel, trustedKeys: { [environment.keyId]: environment.publicKey } });
    if (signed.indexSha256 !== job.index_sha256) throw releaseError("RELEASE_OFFLINE_INDEX_MISMATCH");
    const platformArchives = {};
    let unixRoot;
    for (const role of PLATFORMS) {
      const restored = await rebuildPlatform({ role, signed, paths, scratch, delivery });
      if (role === "macos_linux") unixRoot = restored;
      platformArchives[role] = await fileFact(delivery, platformFile(job.version, role));
    }
    const plugin = await pluginArchive({ delivery, scratch, paths, releaseRoot: unixRoot, version: job.version });
    const lock = await readReleaseJson(join(ROOT, "package-lock.json"));
    const playwrightVersion = lock.packages["node_modules/playwright-core"].version;
    const toolchains = [];
    for (const target of Object.keys(NODE_PINS)) {
      toolchains.push(await stageToolchain({ source, delivery, version: job.version, target, playwrightVersion }));
    }
    await writeFile(join(delivery, POLICY), '{ "enabled": false }\n', { flag: "wx", mode: 0o600 });
    const manifest = {
      schema_version: 1, key_id: environment.keyId, profile_id: environment.profileId ?? environment.keyId,
      environment_fingerprint: job.environment_fingerprint, channel: job.channel, version: job.version,
      build_id: job.build_id, source_revision: job.source_revision, registry_index: job.artifacts.at(-1),
      platform_archives: platformArchives, plugin, toolchains, device_policy: await fileFact(delivery, POLICY),
    };
    const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n");
    await writeFile(join(delivery, MANIFEST), bytes, { flag: "wx", mode: 0o600 });
    await writeFile(join(delivery, SIGNATURE), sign(bytes), { flag: "wx", mode: 0o600 });
    const verified = await verifyOfflineDelivery({ directory: delivery, publicKey: environment.publicKey, job });
    await rename(delivery, destination);
    return verified;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function checkFact(fact, name) {
  if (fact?.file !== name || basename(name) !== name || !HASH.test(fact.sha256)
    || !Number.isSafeInteger(fact.bytes) || fact.bytes < 1 || fact.bytes > LIMIT) {
    throw releaseError("RELEASE_OFFLINE_MANIFEST_INVALID");
  }
  return fact;
}

export async function verifyOfflineDelivery({ directory, publicKey, job, keyId, profileId }) {
  if (!(await lstat(directory)).isDirectory()) throw releaseError("RELEASE_OFFLINE_DIRECTORY_INVALID");
  const metadata = join(directory, MANIFEST);
  const signature = join(directory, SIGNATURE);
  const signatureFile = await lstat(signature);
  if (!signatureFile.isFile() || signatureFile.size !== 64) throw releaseError("RELEASE_OFFLINE_SIGNATURE_INVALID");
  const info = await lstat(metadata);
  if (!info.isFile() || info.size < 1 || info.size > 1024 * 1024) throw releaseError("RELEASE_OFFLINE_MANIFEST_INVALID");
  const raw = await readFile(metadata);
  if (!verify(null, raw, publicKey, await readFile(signature))) throw releaseError("RELEASE_OFFLINE_SIGNATURE_INVALID");
  const manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  const manifestSha256 = sha256(raw);
  const expected = job?.offline_manifest_sha256;
  if (expected && manifestSha256 !== expected) throw releaseError("RELEASE_OFFLINE_MANIFEST_CHANGED");
  parseStableVersion(manifest.version);
  const index = manifest.registry_index;
  if (manifest.schema_version !== 1 || manifest.channel !== "production" || !KEY.test(manifest.key_id)
    || !KEY.test(manifest.profile_id) || (keyId && manifest.key_id !== keyId) || (profileId && manifest.profile_id !== profileId)
    || !HASH.test(manifest.environment_fingerprint) || !/^sha256:[a-f0-9]{32}$/u.test(manifest.build_id)
    || !/^[a-f0-9]{40,64}$/u.test(manifest.source_revision) || index?.name !== "@zymail-release/index"
    || index.version !== manifest.version || !HASH.test(index.sha256) || !(Number.isSafeInteger(index.bytes) && index.bytes > 0)
    || !Array.isArray(manifest.toolchains) || manifest.toolchains.length !== Object.keys(NODE_PINS).length
    || (job && (manifest.version !== job.version || manifest.build_id !== job.build_id || manifest.source_revision !== job.source_revision
      || manifest.environment_fingerprint !== job.environment_fingerprint || !isDeepStrictEqual(index, job.artifacts.at(-1))))) {
    throw releaseError("RELEASE_OFFLINE_MANIFEST_INVALID");
  }
  const files = PLATFORMS.map((role) => checkFact(manifest.platform_archives?.[role], platformFile(manifest.version, role)));
  files.push(checkFact(manifest.plugin, "dsh-coremail-" + manifest.version + "-offline.tgz"), checkFact(manifest.device_policy, POLICY));
  for (const target of Object.keys(NODE_PINS)) {
    const names = toolchainNames(manifest.version, target);
    const runtime = manifest.toolchains.find((item) => item?.platform === names.platform && item.arch === names.arch);
    const node = checkFact(runtime?.node, names.node);
    const chromium = checkFact(runtime?.chromium, names.chromium);
    if (node.sha256 !== NODE_PINS[target].archive || node.version !== NODE_VERSION || !/^\d+$/u.test(chromium.revision)) {
      throw releaseError("RELEASE_OFFLINE_MANIFEST_INVALID");
    }
    parseStableVersion(node.npm_version);
    parseStableVersion(chromium.playwright_version);
    files.push(node, chromium);
  }
  const expectedFiles = [MANIFEST, SIGNATURE, ...files.map(({ file }) => file)].sort();
  if (!isDeepStrictEqual(expectedFiles, (await readdir(directory)).sort())) throw releaseError("RELEASE_OFFLINE_FILES_MISMATCH");
  for (const fact of files) {
    const actual = await fileFact(directory, fact.file);
    if (actual.sha256 !== fact.sha256 || actual.bytes !== fact.bytes) throw releaseError("RELEASE_OFFLINE_DIGEST_MISMATCH");
  }
  if (!isDeepStrictEqual(await readReleaseJson(join(directory, POLICY)), { enabled: false })) {
    throw releaseError("RELEASE_OFFLINE_POLICY_INVALID");
  }
  return { version: manifest.version, sha256: manifestSha256, manifest };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { directory: { type: "string" }, "public-key": { type: "string" },
      "key-id": { type: "string" }, "profile-id": { type: "string" },
      "print-install-receipt": { type: "boolean" } } });
    if (!values.directory || !values["public-key"] || !values["key-id"] || !values["profile-id"]) {
      throw releaseError("RELEASE_OFFLINE_VERIFICATION_INPUT_REQUIRED");
    }
    const directory = await realpath(resolve(values.directory));
    const result = await verifyOfflineDelivery({ directory, keyId: values["key-id"],
      profileId: values["profile-id"], publicKey: await readFile(values["public-key"], "utf8") });
    const installReceipt = values["print-install-receipt"]
      ? { schema_version: 1, version: result.version, directory, manifest_sha256: result.sha256 }
      : null;
    process.stdout.write(JSON.stringify({ status: "verified", version: result.version, sha256: result.sha256,
      ...(installReceipt && { install_receipt: installReceipt }) }) + "\n");
  } catch (error) {
    process.stdout.write(JSON.stringify({ status: "failed", code: error.code ?? "RELEASE_OFFLINE_VERIFICATION_FAILED" }) + "\n");
    process.exitCode = 1;
  }
}
