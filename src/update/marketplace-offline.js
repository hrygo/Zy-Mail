import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { unzipSync } from "fflate";

import { isStagedMigrationReceipt } from "../install/result.js";
import { childEnvWithNodePath } from "../install/process.js";
import { atomicWriteJson } from "../migration-v2/journal.js";
import { assertManagedPath } from "../upgrade/input.js";
import { compareVersions } from "../upgrade/policy.js";
import { MAX_UPDATE_ARCHIVE_BYTES } from "./archive.js";
import { inspectPlatformRelease } from "./bundle.js";
import { getUpdateConfigProvenance, readManagedOfflineInstallReceipt, readManagedUpdateConfig, resolveSystemPowerShell } from "./config.js";
import {
  readActiveReleaseRuntime, readManagedInstallSource, readVersionedReleaseRuntime, sameManagedInstallSource,
} from "./install-source.js";
import { marketplaceMigrationResult, retainedUpdatePolicyChanged, retireUpdateBeforeCutover, updateError, updateResult, withUpdateTransaction } from "./transaction.js";

const SHA256 = /^[a-f0-9]{64}$/u;
const BUILD_ID = /^sha256:[a-f0-9]{32}$/u;
const SOURCE_REVISION = /^[a-f0-9]{40,64}$/u;
const WEBUI_HEALTH = /^(http:\/\/127\.0\.0\.1:([1-9]\d{0,4}))\/api\/health\/?$/u;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_CHROMIUM_BYTES = 900 * 1024 * 1024;
const exec = promisify(execFile);

/** Accepted spellings for the two platform/arch axes seen in the wild. */
export function chromiumPackageCandidates({ version, platform = process.platform, arch = process.arch } = {}) {
  const platforms = platform === "win32" ? ["win32", "windows"] : [platform];
  const arches = arch === "x64" ? ["x64", "amd64"]
    : arch === "arm64" ? ["arm64", "aarch64"]
      : [arch];
  const names = [];
  for (const candidatePlatform of platforms) {
    for (const candidateArch of arches) {
      names.push(`zymail-${version}-chromium-${candidatePlatform}-${candidateArch}.tgz`);
    }
  }
  return names;
}

function invalid() {
  return updateError("UPDATE_OFFLINE_DELIVERY_INVALID", "The software center delivery is missing or does not match its approval");
}

function parseJson(bytes) {
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw invalid(); }
}

function requireOfflinePolicy(paths, readPolicy) {
  const policy = readPolicy({ installPaths: paths });
  if (policy.enabled !== false || getUpdateConfigProvenance(policy) !== "device-policy") {
    throw updateError("UPDATE_POLICY_CHANGED", "An administrator-disabled online update policy is required");
  }
  return policy;
}

function parseApproval(bytes, expectedVersion) {
  const approval = bytes && parseJson(bytes);
  const directory = approval?.directory;
  if (approval?.schema_version !== 1 || approval.version !== expectedVersion || !SHA256.test(approval.manifest_sha256)
      || typeof directory !== "string" || directory.length > 4096 || !isAbsolute(directory) || normalize(directory) !== directory
      || /[\x00-\x1f\x7f]/u.test(directory) || process.platform === "win32" && !/^[A-Za-z]:\\/u.test(directory)
      || Object.keys(approval).length !== 4) throw invalid();
  return approval;
}

async function readApprovedManifest(approval) {
  const { directory } = approval;
  if (!(await lstat(directory)).isDirectory() || await realpath(directory) !== directory) throw invalid();
  const file = await open(join(directory, "release-offline.json"), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size < 1 || info.size > MAX_MANIFEST_BYTES) throw invalid();
    const bytes = Buffer.alloc(info.size);
    if ((await file.read(bytes)).bytesRead !== bytes.length
        || createHash("sha256").update(bytes).digest("hex") !== approval.manifest_sha256) throw invalid();
    const manifest = parseJson(bytes);
    if (manifest?.schema_version !== 1 || manifest.channel !== "production" || manifest.version !== approval.version
        || !BUILD_ID.test(manifest.build_id) || !SOURCE_REVISION.test(manifest.source_revision)) throw invalid();
    return manifest;
  } finally {
    await file.close();
  }
}

async function copyApprovedArchive({ directory, stage, name, fact, maxBytes }) {
  if (typeof name !== "string" || basename(name) !== name || fact?.file !== name || !SHA256.test(fact.sha256)
      || !Number.isSafeInteger(fact.bytes) || fact.bytes < 1 || fact.bytes > maxBytes) throw invalid();
  const source = join(directory, name);
  const before = await lstat(source);
  if (!before.isFile() || before.size !== fact.bytes) throw invalid();
  const file = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.ino !== before.ino || stat.dev !== before.dev || stat.size !== fact.bytes) throw invalid();
    const destination = join(stage, name);
    const hash = createHash("sha256");
    let bytes = 0;
    await pipeline(file.createReadStream({ start: 0, end: fact.bytes - 1, autoClose: false }), async function* (input) {
      for await (const chunk of input) {
        bytes += chunk.length;
        hash.update(chunk);
        yield chunk;
      }
    }, createWriteStream(destination, { flags: "wx", mode: 0o600 }));
    if (bytes !== fact.bytes || hash.digest("hex") !== fact.sha256) throw invalid();
    return destination;
  } finally {
    await file.close();
  }
}

async function unpackPlatform(archive, root, windows) {
  if (!windows) {
    // The independently approved platform tarball uses the standard native
    // release format, including directory entries. It is measured before here.
    await mkdir(root, { mode: 0o700 });
    await exec("/usr/bin/tar", ["-xzf", archive, "-C", root], {
      env: { COPYFILE_DISABLE: "1", PATH: "/usr/bin:/bin" }, timeout: 120_000, maxBuffer: 1024 * 1024,
    });
    return;
  }
  const seen = new Set();
  let expandedBytes = 0;
  const files = unzipSync(await readFile(archive), { filter: ({ name, originalSize }) => {
    if (Buffer.byteLength(name) > 256 || name.split("/").some(part => !part || /[. ]$/u.test(part)
        || /[\x00-\x1f\x7f\\:*?"<>|]/u.test(part)
        || /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:\.|$)/iu.test(part))) throw invalid();
    const key = name.normalize("NFC").toLowerCase();
    expandedBytes += originalSize;
    if (seen.has(key) || seen.size >= 30_000 || expandedBytes > 400 * 1024 * 1024) throw invalid();
    seen.add(key);
    return true;
  } });
  if (Object.keys(files).length !== seen.size) throw invalid();
  await mkdir(root, { mode: 0o700 });
  for (const [relative, bytes] of Object.entries(files)) {
    const target = join(root, relative);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, bytes, { flag: "wx", mode: 0o600 });
  }
}

async function installVerifiedArchive({ root, packagePath, chromium, paths, windows }) {
  const command = windows ? resolveSystemPowerShell() : "/bin/sh";
  const args = windows
    ? ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", join(root, "setup.ps1"), "-Agent", "-Json", "-NoOpen",
      "-Package", packagePath, "-Chromium", "offline", "-ChromiumPackage", chromium]
    : [join(root, "install.sh"), "--agent", "--json", "--no-open",
      "--package", packagePath, "--chromium", "offline", "--chromium-package", chromium];
  const env = childEnvWithNodePath();
  for (const key of Object.keys(env)) {
    if (/^(?:node_options|node_path|zymail_online_.*|npm_config_.*)$/iu.test(key)) delete env[key];
  }
  env.ZYMAIL_HOME = paths.zymailHome;
  env.ZYMAIL_NO_CONFIG_WARNING = "1";
  const options = { cwd: root, env, windowsHide: true, timeout: 600_000, maxBuffer: 1024 * 1024 };
  let response;
  try { response = { ...await exec(command, args, options), exitCode: 0 }; }
  catch (error) { response = { stdout: error.stdout, exitCode: error.code }; }
  let receipt;
  try { receipt = JSON.parse(response.stdout); } catch { throw invalid(); }
  if (receipt?.schema_version !== 1 || !Number.isInteger(response.exitCode) || receipt.exit_code !== response.exitCode) {
    throw invalid();
  }
  return { exitCode: response.exitCode, receipt };
}

const handoffUnverified = () => updateError("UPDATE_MIGRATION_HANDOFF_UNVERIFIED",
  "Review the original migration handoff from its software center delivery");
const offlineMigrationPath = paths => join(paths.data, "online-update", "offline-migration-handoff.json");
const fileDigest = bytes => createHash("sha256").update(bytes).digest("hex");

async function readOfflineMigration({ paths, expectedVersion, readPolicy, readReceipt, readActive, saved }) {
  try {
    if (saved.schema_version !== 1 || !BUILD_ID.test(saved.build_id) || !SHA256.test(saved.application_sha256) ||
        !SHA256.test(saved.approval_sha256)) throw handoffUnverified();
    const packageSha256 = `sha256:${saved.application_sha256}`;
    const active = readActive(paths, { allowLegacy: true });
    if (active?.identity.version && (compareVersions(active.identity.version, saved.target_version) > 0 ||
        active.identity.version === saved.target_version && active.identity.build_id === saved.build_id &&
        active.package_sha256 === packageSha256)) return null;
    if (saved.target_version !== expectedVersion) throw handoffUnverified();
    requireOfflinePolicy(paths, readPolicy);
    const approval = readReceipt();
    if (!approval || fileDigest(approval) !== saved.approval_sha256 ||
        saved.source?.version !== saved.source_version ||
        !sameManagedInstallSource(active?.identity, saved.source)) throw handoffUnverified();
    const { readBoundInstallMigration } = await import("../install/install-migration-handoff.js");
    const handoff = readBoundInstallMigration({ paths, jobId: saved.job_id, sourceVersion: saved.source_version,
      targetVersion: expectedVersion, buildId: saved.build_id, packageSha256 });
    const staged = readVersionedReleaseRuntime(await realpath(handoff.target_runtime));
    if (handoff.handoff_id !== saved.handoff_id || staged?.identity.build_id !== saved.build_id ||
        staged.package_sha256 !== packageSha256) throw handoffUnverified();
    return handoff;
  } catch { throw handoffUnverified(); }
}

export async function readMarketplaceOfflinePending({
  paths, expectedVersion, readPolicy = readManagedUpdateConfig, readReceipt = readManagedOfflineInstallReceipt,
  readActive = readActiveReleaseRuntime,
}) {
  const path = offlineMigrationPath(paths);
  let saved;
  try {
    assertManagedPath(paths.zymailHome, path, { regularFile: true });
    const file = await lstat(path);
    if (file.size > 4096) throw handoffUnverified();
    saved = parseJson(await readFile(path));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw handoffUnverified();
  }
  const handoff = await readOfflineMigration({ paths, expectedVersion, readPolicy, readReceipt, readActive, saved });
  return handoff ? marketplaceMigrationResult({ handoff, jobId: saved.job_id }) : null;
}

export async function runMarketplaceOfflineInstall({
  paths, expectedVersion, readPolicy = readManagedUpdateConfig, readReceipt = readManagedOfflineInstallReceipt,
  readSource = readManagedInstallSource, readActive = readActiveReleaseRuntime, install = installVerifiedArchive,
}) {
  const windows = process.platform === "win32";
  if (!windows && !["darwin", "linux"].includes(process.platform)) throw invalid();
  return withUpdateTransaction(paths, async ({ directory, current }) => {
    const policy = requireOfflinePolicy(paths, readPolicy);
    const pending = await readMarketplaceOfflinePending({ paths, expectedVersion, readPolicy, readReceipt, readActive });
    if (pending) return pending;
    if (current) {
      if (!retainedUpdatePolicyChanged(paths, current, policy)) {
        throw updateError("UPDATE_TRANSACTION_CONFLICT", "Finish the retained installation before changing to offline delivery");
      }
      retireUpdateBeforeCutover({ directory, paths, record: current });
    }
    const active = readSource({ paths });
    if (!["fresh", "installed"].includes(active.status) ||
        active.status === "installed" && compareVersions(active.identity.version, expectedVersion) > 0) {
      throw updateError("UPDATE_TARGET_CHANGED", "The offline delivery does not advance the active runtime");
    }
    const bytes = readReceipt();
    const approval = parseApproval(bytes, expectedVersion);
    const manifest = await readApprovedManifest(approval);
    const staged = await realpath(await mkdtemp(join(directory, "offline-")));
    try {
      const role = windows ? "windows" : "macos_linux";
      const name = `zymail-${expectedVersion}-${windows ? "windows.zip" : "macos-linux.tar.gz"}`;
      const archive = await copyApprovedArchive({
        directory: approval.directory, stage: staged, name, fact: manifest.platform_archives?.[role], maxBytes: MAX_UPDATE_ARCHIVE_BYTES,
      });
      const toolchain = manifest.toolchains?.find(({ platform, arch }) => platform === process.platform && arch === process.arch);
      const chromium = await copyApprovedArchive({
        directory: approval.directory, stage: staged, maxBytes: MAX_CHROMIUM_BYTES,
        name: chromiumPackageCandidates({ version: expectedVersion })[0], fact: toolchain?.chromium,
      });
      const root = join(staged, "release");
      await unpackPlatform(archive, root, windows);
      const proof = await inspectPlatformRelease({ root, platform: role, channel: "production" });
      const relative = `packages/zymail-${expectedVersion}-offline.tgz`;
      const payload = proof.manifest.files.find((item) => item.path === relative);
      if (!payload || proof.build.version !== expectedVersion || proof.build.build_id !== manifest.build_id
          || proof.build.source_revision !== manifest.source_revision) throw invalid();
      if (active.status === "installed" && active.identity.version === expectedVersion) {
        const same = readActive(paths);
        if (same?.identity.build_id !== manifest.build_id || same.package_sha256 !== `sha256:${payload.sha256}`) {
          throw updateError("UPDATE_BUILD_CONFLICT", "The offline delivery differs from the active build of the same version");
        }
      }
      requireOfflinePolicy(paths, readPolicy);
      if (!bytes.equals(readReceipt() ?? Buffer.alloc(0))) {
        throw updateError("UPDATE_POLICY_CHANGED", "The approved software center delivery changed during preparation");
      }
      const packagePath = join(root, relative);
      const { exitCode, receipt } = await install({ root, packagePath, chromium, paths, windows });
      if (isStagedMigrationReceipt(receipt, exitCode)) {
        const reported = receipt.migration.migration_handoff;
        if (receipt.installation.version !== expectedVersion || reported.source_version !== active.identity?.version ||
            reported.target_version !== expectedVersion) throw handoffUnverified();
        const saved = {
          schema_version: 1, job_id: receipt.migration.job_id, handoff_id: reported.handoff_id,
          source: active.identity, source_version: active.identity.version,
          target_version: expectedVersion, build_id: proof.build.build_id,
          application_sha256: payload.sha256, approval_sha256: fileDigest(bytes),
        };
        const handoff = await readOfflineMigration({ paths, expectedVersion, readPolicy, readReceipt, readActive, saved });
        if (!handoff || handoff.handoff_path !== reported.handoff_path) throw handoffUnverified();
        const { verifyMigrationHandoffBackup } = await import("../migration-v2/handoff.js");
        try { await verifyMigrationHandoffBackup(handoff); } catch { throw handoffUnverified(); }
        const path = offlineMigrationPath(paths);
        assertManagedPath(paths.zymailHome, path, { regularFile: true });
        atomicWriteJson(path, saved);
        return marketplaceMigrationResult({ handoff, jobId: saved.job_id });
      }
      if (receipt.status !== "ready" || exitCode !== 0 || receipt.completion?.overall !== "ready"
          || receipt.installation?.status !== "installed" || receipt.installation.version !== expectedVersion) {
        const code = /^[A-Z][A-Z0-9_]{1,79}$/u.test(receipt.error?.code ?? "") ? receipt.error.code : "UPDATE_INSTALL_HANDOFF";
        return updateResult("needs_user_action", code, "Continue this offline installation through the software center", { target_version: expectedVersion });
      }
      const service = receipt.service;
      const url = WEBUI_HEALTH.exec(service?.health_url);
      const actual = readActive(paths);
      if (service?.registered !== true || service?.enabled !== true || service?.active !== true || service?.healthy !== true
          || !url || Number(url[2]) > 65535 || actual?.identity.version !== expectedVersion || actual.identity.build_id !== manifest.build_id
          || actual.package_sha256 !== `sha256:${payload.sha256}`) {
        throw updateError("UPDATE_VERIFICATION_FAILED", "The offline runtime or native service did not verify");
      }
      return updateResult("ready", "UPDATE_INSTALL_READY", "The approved offline delivery was installed", {
        target_version: expectedVersion, webui_url: url[1],
      });
    } finally {
      await rm(staged, { recursive: true, force: true });
    }
  });
}
