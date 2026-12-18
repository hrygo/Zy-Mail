#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, readdir, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";

import { readLauncherBuildFacts } from "../../../../scripts/lib/release-launcher-location.js";
import { resolvePlatformPaths } from "../../../../src/platform/paths.js";
import { validateRecipientPolicyDocument } from "../../../../src/policy/recipient-policy.js";
import { validateProductProfileDocument } from "../../../../src/product-profile.js";
import { DSH_PLUGIN_PACKAGE_NAME, MAX_DSH_PLUGIN_PACKAGE_BYTES, ONLINE_USER_LAUNCHERS } from "../../../../src/release/bundle-layout.js";
import { ONLINE_RELEASE_ARTIFACT_NAMES, ONLINE_RELEASE_INDEX_NAME } from "../../../../src/release/online-index.js";
import { MAX_UPDATE_ARCHIVE_BYTES } from "../../../../src/update/archive.js";
import { MAX_INDEX_PACKAGE_BYTES, measureUpdateArtifact, readReleaseIndexPackage } from "../../../../src/update/bundle.js";
import { readManagedUpdateConfig, resolveSystemPowerShell } from "../../../../src/update/config.js";
import { readManagedInstallSource } from "../../../../src/update/install-source.js";
import { createUpdateRegistry } from "../../../../src/update/registry.js";
import { compareVersions, parseStableVersion } from "../../../../src/upgrade/policy.js";
import { probeMigrationFixture, readWebUiHealth, sourceLauncherSha256 } from "../harness/seed-source.mjs";

const channel = "development";
const tag = "dev";
const maxJsonBytes = 64 * 1024;
const maxLauncherBytes = 8 * 1024 * 1024;
const sha256Pattern = /^[a-f0-9]{64}$/u;
const buildIdPattern = /^sha256:[a-f0-9]{32}$/u;
const setupUrlPattern = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/setup$/u;
const entryHashPattern = /^sha256:[a-f0-9]{64}$/u;
const runIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const artifactNames = [...Object.values(ONLINE_RELEASE_ARTIFACT_NAMES), DSH_PLUGIN_PACKAGE_NAME, ONLINE_RELEASE_INDEX_NAME];
const launcherNames = Object.values(ONLINE_USER_LAUNCHERS);
const platformRoles = new Map([["darwin", "macos-linux"], ["linux", "macos-linux"], ["win32", "windows"]]);
const installMethods = new Set(["npm", "offline"]);
const installerActions = new Set([
  "ABORT_ERR", "CONFIG_REQUIRED", "STORE_CREDENTIALS", "COMPLETE_2FA", "RETRY_COMPLETION_CHECK",
  "INSTALL_PRIVATE_POLICY_PACKAGE", "INSTALL_PRODUCT_PROFILE_PACKAGE", "PROFILE_UNAVAILABLE", "POLICY_UNAVAILABLE",
  "PROFILE_INVALID", "POLICY_INVALID", "POLICY_EXPIRED", "REPLACE_INSTALLED_POLICY_PACKAGE",
]);
const isInstallerCode = (code) => installerActions.has(code)
  || (typeof code === "string" && /^(?:UPDATE|UPGRADE)_[A-Z0-9_]{1,64}$/u.test(code));
const digest = (value) => createHash("sha256").update(value).digest("hex");
const isDigest = (value) => typeof value === "string" && sha256Pattern.test(value);
const applicationSha = (candidate) => candidate.artifacts.find(({ name }) =>
  name === ONLINE_RELEASE_ARTIFACT_NAMES.application).sha256;

function requireAcceptance(condition, reason) {
  if (!condition) {
    const code = `MEGACUBE_ACCEPTANCE_${reason}`;
    throw Object.assign(new Error(code), { code });
  }
}

async function checked(reason, task) {
  try { return await task(); }
  catch { requireAcceptance(false, reason); }
}

function parseJson(bytes) {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

function sameFile(left, right) {
  return right.isFile() && left.dev === right.dev && left.ino === right.ino && left.size === right.size
    && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

async function readJsonFile(path) {
  const before = await lstat(path, { bigint: true });
  if (!before.isFile() || before.size <= 0 || before.size > maxJsonBytes) throw new Error();
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!sameFile(before, await file.stat({ bigint: true }))) throw new Error();
    const contents = Buffer.alloc(Number(before.size) + 1);
    let length = 0;
    while (length < contents.length) {
      const { bytesRead } = await file.read(contents, length, contents.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== Number(before.size) || !sameFile(before, await file.stat({ bigint: true }))
      || !sameFile(before, await lstat(path, { bigint: true }))) throw new Error();
    return parseJson(contents.subarray(0, length));
  } finally {
    await file.close();
  }
}

export { readJsonFile as readReleaseReceipt };

function registryEndpoint(value) {
  if (typeof value !== "string" || value.length > 4096 || /[\s\\?#%\x00-\x1f\x7f]/u.test(value)) return null;
  const url = URL.parse(value);
  if (!url || !value.startsWith("https://") || url.protocol !== "https:" || url.username || url.password) return null;
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url.href;
}

function artifactMaxBytes(name, maxBytes) {
  if (name === ONLINE_RELEASE_INDEX_NAME) return MAX_INDEX_PACKAGE_BYTES;
  if (name === DSH_PLUGIN_PACKAGE_NAME) return MAX_DSH_PLUGIN_PACKAGE_BYTES;
  return maxBytes;
}

function artifactFacts(artifacts, names, maxBytes) {
  requireAcceptance(Array.isArray(artifacts) && artifacts.length === names.length, "CANDIDATE");
  return names.map((name) => {
    const matches = artifacts.filter((item) => item?.name === name);
    const { bytes, sha256 } = matches[0] ?? {};
    requireAcceptance(matches.length === 1 && Number.isSafeInteger(bytes) && bytes > 0
      && bytes <= artifactMaxBytes(name, maxBytes) && isDigest(sha256), "CANDIDATE");
    return { name, bytes, sha256 };
  });
}

function versionIsValid(version) {
  try { parseStableVersion(version); return true; }
  catch { return false; }
}

function candidateFacts(candidate) {
  const { version, before, minimum_source_version, build_id, index_sha256, launchers } = candidate ?? {};
  const registry_url = registryEndpoint(candidate?.registry_url);
  requireAcceptance(candidate?.channel === channel && [tag, "latest"].includes(candidate.tag) && registry_url
    && versionIsValid(version) && versionIsValid(minimum_source_version)
    && compareVersions(minimum_source_version, version) <= 0
    && (before === null || (versionIsValid(before) && compareVersions(before, version) <= 0))
    && typeof build_id === "string" && buildIdPattern.test(build_id)
    && isDigest(index_sha256) && isDigest(launchers?.revision), "CANDIDATE");
  return {
    version, channel, tag: candidate.tag, before, minimum_source_version, build_id, index_sha256, registry_url,
    ...(candidate.tag === "latest" && Object.hasOwn(candidate, "latest_before") && { latest_before: candidate.latest_before }),
    artifacts: artifactFacts(candidate.artifacts, artifactNames, MAX_UPDATE_ARCHIVE_BYTES),
    launchers: {
      revision: launchers.revision, artifacts: artifactFacts(launchers.artifacts, launcherNames, maxLauncherBytes),
    },
  };
}

async function readStageReceipt(path) {
  const staged = await checked("CANDIDATE", () => readJsonFile(path));
  requireAcceptance(staged?.status === "staged" && staged.tag === tag && staged.after === staged.before, "CANDIDATE");
  return staged;
}

export async function readStagedCandidate(path) {
  return candidateFacts(await readStageReceipt(path));
}

export async function readLatestCandidate(stagedPath, launcherBuildPath) {
  const candidate = await readStageReceipt(stagedPath);
  const launchers = await checked("LAUNCHER_BUILD", async () => readLauncherBuildFacts(
    await readJsonFile(launcherBuildPath), { channel, indexTag: "latest" },
  ));
  return candidateFacts({ ...candidate, tag: "latest", launchers });
}

export function isSupportedSource(version, candidate) {
  return versionIsValid(version) && compareVersions(candidate.minimum_source_version, version) <= 0
    && compareVersions(version, candidate.version) < 0;
}

export function latestUpgradeBaseline(candidate) {
  const version = candidate.latest_before;
  requireAcceptance(version === null || (versionIsValid(version) && compareVersions(version, candidate.version) < 0),
    "SOURCE_BASELINE");
  return version === null ? { version, skipReason: "no_current_online_release" } : { version };
}

function supportsUpgrade(candidate, latestBaseline) {
  return latestBaseline ? latestBaseline.version !== null : compareVersions(candidate.minimum_source_version, candidate.version) < 0;
}

function requireSource(source, candidate, scenario, latestBaseline) {
  if (scenario !== "upgrade") {
    requireAcceptance(source === null, "SOURCE");
    return;
  }
  const expected = latestBaseline ? latestBaseline.version : candidate.before;
  requireAcceptance(latestBaseline ? source?.version === expected && expected !== null
    : isSupportedSource(source?.version, candidate)
      && (source.version === expected || !isSupportedSource(expected, candidate)), "SOURCE");
  requireAcceptance((source.build_id === null || (typeof source.build_id === "string" && buildIdPattern.test(source.build_id)))
    && typeof source.entry_sha256 === "string" && entryHashPattern.test(source.entry_sha256)
    && Object.keys(source).length === 3, "SOURCE");
}

function healthyVersion(health, version, port = health?.port) {
  return Number.isInteger(port) && port > 0 && port <= 65535
    && isDeepStrictEqual(health, { status: "ok", version, port });
}

function validMigrationFixture(fixture) {
  return isDigest(fixture?.sha256) && Number.isSafeInteger(fixture.schema_epoch) && fixture.schema_epoch >= 0
    && Object.keys(fixture).length === 2;
}

function requireSourceEvidence(evidence, source, sha256 = evidence?.launcher_sha256) {
  const { data, health, migration_fixture: fixture } = evidence ?? {};
  requireAcceptance(evidence?.schema_version === 1 && evidence.status === "ready" && evidence.code === "UPDATE_INSTALL_READY"
    && evidence.exit_code === 0 && data?.phase === "ready" && data.completion === "ready" && data.target_version === source.version
    && (data.build_id ?? null) === source.build_id
    && isDigest(sha256) && evidence.launcher_sha256 === sha256
    && healthyVersion(health, source.version) && validMigrationFixture(fixture), "SOURCE_EVIDENCE");
  return {
    schema_version: 1, status: "ready", code: "UPDATE_INSTALL_READY", exit_code: 0,
    data: {
      phase: "ready", completion: "ready", target_version: source.version,
      ...(source.build_id !== null && { build_id: source.build_id }),
      ...(isDigest(data.application_sha256) && { application_sha256: data.application_sha256 }),
      ...(installMethods.has(data.install_method) && { install_method: data.install_method }),
    },
    launcher_sha256: sha256, health, migration_fixture: fixture,
  };
}

function requireMigration(migration, sourceEvidence, targetVersion) {
  const { health, fixture } = migration ?? {};
  requireAcceptance(healthyVersion(health, targetVersion, sourceEvidence.health.port) && validMigrationFixture(fixture)
    && fixture.sha256 === sourceEvidence.migration_fixture.sha256
    && fixture.schema_epoch >= sourceEvidence.migration_fixture.schema_epoch && Object.keys(migration).length === 2, "MIGRATION");
}

// Match the bootstrap transaction's binding to the signed index and local source.
function transactionId(candidate, source) {
  const identity = source && { version: source.version, build_id: source.build_id, entry_sha256: source.entry_sha256 };
  return digest(JSON.stringify([candidate.index_sha256, identity]));
}

function receiptBinding(receipt, candidate, source) {
  const { data } = receipt ?? {};
  requireAcceptance(receipt?.schema_version === 1 && data?.target_version === candidate.version && data.build_id === candidate.build_id
    && data.application_sha256 === applicationSha(candidate) && data.channel === candidate.channel
    && data.candidate_id === transactionId(candidate, source)
    && (source ? data.source_version === source.version : !Object.hasOwn(data, "source_version")), "RECEIPT");
  return {
    target_version: data.target_version, build_id: data.build_id, application_sha256: data.application_sha256,
    channel: data.channel, candidate_id: data.candidate_id, ...(source && { source_version: data.source_version }),
    ...(installMethods.has(data.install_method) && { install_method: data.install_method }),
  };
}

function readyReceipt(receipt, candidate, source) {
  requireAcceptance(receipt?.status === "ready" && receipt.code === "UPDATE_INSTALL_READY" && receipt.exit_code === 0
    && receipt.data?.phase === "ready" && receipt.data.completion === "ready", "RECEIPT");
  return {
    schema_version: 1, status: "ready", code: "UPDATE_INSTALL_READY", exit_code: 0,
    data: { phase: "ready", completion: "ready", ...receiptBinding(receipt, candidate, source) },
  };
}

function firstRunReceipt(receipt, candidate) {
  if (receipt?.status === "ready") return readyReceipt(receipt, candidate, null);
  const { data } = receipt ?? {};
  const action = data?.next_actions?.[0];
  requireAcceptance(receipt?.status === "needs_user_action" && receipt.code === "UPDATE_INSTALL_HANDOFF"
    && receipt.exit_code === 10 && data?.phase === "configuration" && data.error_code === undefined
    && ["unknown", "needs_action"].includes(data.completion) && Array.isArray(data.next_actions) && data.next_actions.length === 1
    && action?.code === "CONFIG_REQUIRED" && action.interactive === true && action.command === "zy-mail onboard", "RECEIPT");
  const binding = receiptBinding(receipt, candidate, null);
  const setup = setupUrlPattern.exec(data.setup_url ?? "");
  if (candidate.tag === "latest" || data.setup_url !== undefined) {
    requireAcceptance(setup && Number(setup[1]) <= 65535
      && data.continue_command === `zy-mail update apply --candidate ${binding.candidate_id}`, "RECEIPT");
  }
  return {
    schema_version: 1, status: receipt.status, code: receipt.code, exit_code: 10,
    data: {
      phase: data.phase, completion: data.completion, ...binding,
      ...(setup && { setup_url: setup[0], continue_command: data.continue_command }),
      next_actions: [{ code: action.code, interactive: true, command: action.command }],
    },
  };
}

function launcherFact(candidate, platform) {
  return candidate.launchers.artifacts.find(({ name }) => name === ONLINE_USER_LAUNCHERS[platform]);
}

async function verifyLauncher(path, expected) {
  return checked("LAUNCHER", async () => {
    requireAcceptance(basename(path) === expected.name, "LAUNCHER");
    const before = await lstat(path, { bigint: true });
    requireAcceptance(before.isFile() && before.size === BigInt(expected.bytes), "LAUNCHER");
    const { bytes, sha256 } = await measureUpdateArtifact(path, { maxBytes: expected.bytes });
    requireAcceptance(bytes === expected.bytes && sha256 === expected.sha256
      && sameFile(before, await lstat(path, { bigint: true })), "LAUNCHER");
    return before;
  });
}

async function readIsolatedPolicy(readConfig, candidate) {
  const config = await checked("POLICY", () => readConfig());
  const endpoint = registryEndpoint(config?.registryUrl);
  requireAcceptance(config?.enabled === true && config.channel === candidate.channel && config.indexTag === candidate.tag
    && config.credential == null && endpoint && endpoint !== candidate.registry_url, "POLICY");
  return { config, registry_sha256: digest(endpoint) };
}

async function verifyIsolatedIndex(config, candidate, openRegistry) {
  return checked("INDEX", async () => {
    const stagingDir = await mkdtemp(join(tmpdir(), "zymail-acceptance-index-"));
    try {
      const packagePath = join(stagingDir, "index.tgz");
      const expected = candidate.artifacts.find(({ name }) => name === ONLINE_RELEASE_INDEX_NAME);
      const registry = openRegistry({ config });
      const version = await registry.downloadIndex({ destination: packagePath, maxBytes: expected.bytes });
      const { bytes, sha256 } = await measureUpdateArtifact(packagePath, { maxBytes: expected.bytes });
      requireAcceptance(version === candidate.version && bytes === expected.bytes && sha256 === expected.sha256, "INDEX");
      const { index, indexSha256 } = await readReleaseIndexPackage({
        packagePath, stagingDir, expectedVersion: version, trustedKeys: config.trustedKeys, channel: candidate.channel,
      });
      requireAcceptance(indexSha256 === candidate.index_sha256 && index.build_id === candidate.build_id
        && index.minimum_source_version === candidate.minimum_source_version, "INDEX");
      for (const { name, bytes, sha256 } of Object.values(index.artifacts)) {
        requireAcceptance(candidate.artifacts.some((artifact) =>
          artifact.name === name && artifact.bytes === bytes && artifact.sha256 === sha256), "INDEX");
      }
    } finally {
      await rm(stagingDir, { recursive: true, force: true });
    }
  });
}

async function readNativePaths() {
  return resolvePlatformPaths({
    home: process.platform === "win32" ? homedir() : await realpath(homedir()), xdgDataHome: process.env.XDG_DATA_HOME,
    localAppData: process.env.LOCALAPPDATA, appData: process.env.APPDATA, zymailHome: process.env.ZYMAIL_HOME,
  });
}

async function readNativeSource(candidate) {
  const paths = await readNativePaths();
  const { readRetainedUpdate } = await import("../../../../src/update/transaction.js");
  const retained = readRetainedUpdate(paths);
  if (retained) {
    requireAcceptance(retained.operation === "bootstrap" && !retained.standalone && !retained.archive_old_data
      && retained.channel === candidate.channel && retained.index_sha256 === candidate.index_sha256
      && retained.target.version === candidate.version && retained.target.build_id === candidate.build_id
      && retained.target.application_sha256 === applicationSha(candidate)
      && retained.candidate_id === transactionId(candidate, retained.source), "SOURCE");
    return retained.source;
  }
  const result = readManagedInstallSource({ paths });
  requireAcceptance(["fresh", "installed"].includes(result.status), "SOURCE");
  return result.identity;
}

async function verifyEmptyState({ appRoot, zymailHome }) {
  for (const path of [appRoot, zymailHome]) {
    requireAcceptance(typeof path === "string" && isAbsolute(path), "INITIAL_STATE");
    const state = await lstat(path).catch((error) => {
      if (error?.code === "ENOENT") return null;
      throw error;
    });
    requireAcceptance(!state || (state.isDirectory() && (await readdir(path)).length === 0), "INITIAL_STATE");
  }
}

async function readProvisionedDefaults(zymailHome) {
  const root = join(zymailHome, "policies");
  requireAcceptance((await lstat(root)).isDirectory(), "POLICY_DEFAULTS");
  const profile = validateProductProfileDocument(await readJsonFile(join(root, "product-profile.json")));
  const policy = validateRecipientPolicyDocument(await readJsonFile(join(root, "recipient-policy.json")));
  requireAcceptance(policy.protected_recipients.length === 0 && !policy.expires_at, "POLICY_DEFAULTS");
  return { profile_sha256: digest(JSON.stringify(profile)), recipient_policy_sha256: digest(JSON.stringify(policy)) };
}

function executeLauncher(path, platform) {
  const command = platform === "win32" ? resolveSystemPowerShell() : "/bin/sh";
  const args = platform === "win32"
    ? ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path, "-Json"] : [path, "--json"];
  return spawnSync(command, args, {
    stdio: ["ignore", "pipe", "pipe"], maxBuffer: maxJsonBytes, timeout: 30 * 60_000, windowsHide: true,
  });
}

function verifyNativeReceipt(child, candidate, source, scenario) {
  let result;
  try {
    requireAcceptance((typeof child?.stdout === "string" || Buffer.isBuffer(child?.stdout))
      && Buffer.byteLength(child.stdout) <= maxJsonBytes, "RECEIPT");
    try { result = parseJson(Buffer.from(child.stdout)); }
    catch { requireAcceptance(false, "RECEIPT"); }
    requireAcceptance(Number.isSafeInteger(child.status) && child.status === result?.exit_code && !child.signal && !child.error, "RECEIPT");
    return scenario === "first-run" ? firstRunReceipt(result, candidate) : readyReceipt(result, candidate, source);
  } catch (error) {
    if (Number.isSafeInteger(child?.status)) error.nativeExitCode = child.status;
    if (result?.schema_version === 1 && result.exit_code === child?.status
      && ["failed", "needs_user_action"].includes(result.status)) {
      const actions = Array.isArray(result.data?.next_actions) ? result.data.next_actions : [];
      if (/^[a-z][a-z0-9_]{1,63}$/u.test(result.data?.phase ?? "")) error.installerPhase = result.data.phase;
      error.installerActions = actions.map((action) => action?.code).filter(isInstallerCode).slice(0, 4);
      error.installerCode = [
        result.data?.error_code, ...actions.map((action) => action?.code), result.code,
      ].find(isInstallerCode);
    }
    throw error;
  }
}

export async function runCandidateAcceptance(args, {
  platform: os = process.platform, readConfig = readManagedUpdateConfig, openRegistry = createUpdateRegistry,
  readSource = readNativeSource, readPaths = readNativePaths, runLauncher = executeLauncher,
  readHealth = readWebUiHealth, readMigration = probeMigrationFixture,
} = {}) {
  const { values, tokens } = await checked("INPUT", () => parseArgs({ args, tokens: true, options: {
    "staged-release": { type: "string" }, launcher: { type: "string" }, scenario: { type: "string" },
    "launcher-build": { type: "string" }, "old-launcher": { type: "string" },
    "old-launcher-sha256": { type: "string" }, "source-ready": { type: "string" },
  } }));
  const {
    "staged-release": stagedPath, launcher: launcherPath, "launcher-build": launcherBuildPath, scenario,
    "old-launcher": oldLauncherPath, "old-launcher-sha256": oldLauncherSha256, "source-ready": sourceEvidencePath,
  } = values;
  const strictUpgrade = Boolean(launcherBuildPath && scenario === "upgrade");
  const sourceArgs = [oldLauncherPath, oldLauncherSha256, sourceEvidencePath].filter((value) => value !== undefined);
  const platform = platformRoles.get(os);
  requireAcceptance(tokens.length === 3 + Number(Boolean(launcherBuildPath)) + sourceArgs.length
    && (strictUpgrade || sourceArgs.length === 0) && platform && stagedPath && isAbsolute(stagedPath)
    && launcherPath && isAbsolute(launcherPath) && (!launcherBuildPath || isAbsolute(launcherBuildPath))
    && ["first-run", "fresh", "upgrade"].includes(scenario), "INPUT");
  const candidate = launcherBuildPath ? await readLatestCandidate(stagedPath, launcherBuildPath) : await readStagedCandidate(stagedPath);
  const latestBaseline = strictUpgrade ? latestUpgradeBaseline(candidate) : null;
  requireAcceptance(scenario !== "upgrade" || supportsUpgrade(candidate, latestBaseline), "SOURCE");
  if (strictUpgrade) {
    requireAcceptance(oldLauncherPath && isAbsolute(oldLauncherPath) && sourceEvidencePath && isAbsolute(sourceEvidencePath)
      && isDigest(oldLauncherSha256), "SOURCE_EVIDENCE");
    await checked("SOURCE_EVIDENCE", async () => {
      requireAcceptance(await realpath(oldLauncherPath) !== await realpath(launcherPath)
        && sourceLauncherSha256(oldLauncherPath) === oldLauncherSha256, "SOURCE_EVIDENCE");
    });
  }
  const launcher = launcherFact(candidate, platform);
  const original = await verifyLauncher(launcherPath, launcher);
  const { config, registry_sha256 } = await readIsolatedPolicy(readConfig, candidate);
  const firstRunPaths = scenario === "first-run" ? await checked("INITIAL_STATE", async () => {
    const paths = await readPaths();
    await verifyEmptyState(paths);
    return paths;
  }) : null;
  await verifyIsolatedIndex(config, candidate, openRegistry);
  requireAcceptance(isDeepStrictEqual(config, (await readIsolatedPolicy(readConfig, candidate)).config), "POLICY");
  const source = await checked("SOURCE", () => readSource(candidate));
  requireSource(source, candidate, scenario, latestBaseline);
  let source_evidence;
  let migrationHome;
  if (strictUpgrade) {
    source_evidence = requireSourceEvidence(await checked("SOURCE_EVIDENCE", () => readJsonFile(sourceEvidencePath)), source, oldLauncherSha256);
    await checked("SOURCE_EVIDENCE", async () => {
      migrationHome = (await readPaths()).zymailHome;
      const health = await readHealth(source_evidence.health.port, source.version);
      requireAcceptance(isDeepStrictEqual(health, source_evidence.health)
        && isDeepStrictEqual(await readMigration(migrationHome), source_evidence.migration_fixture), "SOURCE_EVIDENCE");
    });
  }
  requireAcceptance(sameFile(original, await verifyLauncher(launcherPath, launcher)), "LAUNCHER");
  const child = await checked("EXECUTION", () => runLauncher(launcherPath, os));
  requireAcceptance(sameFile(original, await verifyLauncher(launcherPath, launcher)), "LAUNCHER");
  const receipt = verifyNativeReceipt(child, candidate, source, scenario);
  const defaults = firstRunPaths && await checked("POLICY_DEFAULTS", () => readProvisionedDefaults(firstRunPaths.zymailHome));
  const { config: after } = await readIsolatedPolicy(readConfig, candidate);
  requireAcceptance(isDeepStrictEqual(config, after), "POLICY");
  await verifyIsolatedIndex(after, candidate, openRegistry);
  let migration;
  if (strictUpgrade) {
    migration = await checked("MIGRATION", async () => ({
      health: await readHealth(source_evidence.health.port, candidate.version), fixture: await readMigration(migrationHome),
    }));
    requireMigration(migration, source_evidence, candidate.version);
  }
  return {
    schema_version: 1, run_id: randomUUID(), os, platform, scenario, candidate, launcher, registry_sha256,
    source, process_exit_code: child.status, receipt, ...(defaults && { policy_defaults: defaults }),
    ...(strictUpgrade && { source_evidence, migration }),
  };
}

async function readAcceptanceRun(directory, candidate, { platform, prefix = platform, os }, scenario, ids, latestBaseline) {
  const proof = await readJsonFile(join(directory, `${prefix}-${scenario}.json`)).catch((error) => {
    requireAcceptance(false, error?.code === "ENOENT" ? "MISSING" : "PROOF");
  });
  requireAcceptance(proof?.schema_version === 1 && proof.platform === platform && proof.scenario === scenario
    && platformRoles.get(proof.os) === platform && (os === undefined || proof.os === os) && typeof proof.run_id === "string" && runIdPattern.test(proof.run_id)
    && !ids.has(proof.run_id) && proof.process_exit_code === proof.receipt?.exit_code
    && isDigest(proof.registry_sha256) && proof.registry_sha256 !== digest(candidate.registry_url)
    && isDeepStrictEqual(proof.launcher, launcherFact(candidate, platform))
    && isDeepStrictEqual(proof.candidate, candidate), "PROOF");
  requireSource(proof.source, candidate, scenario, latestBaseline);
  if (scenario === "upgrade" && latestBaseline) {
    const sourceEvidence = requireSourceEvidence(proof.source_evidence, proof.source);
    requireAcceptance(isDeepStrictEqual(proof.source_evidence, sourceEvidence), "SOURCE_EVIDENCE");
    requireMigration(proof.migration, sourceEvidence, candidate.version);
  }
  const firstRun = scenario === "first-run";
  const receipt = firstRun ? firstRunReceipt(proof.receipt, candidate) : readyReceipt(proof.receipt, candidate, proof.source);
  if (firstRun) {
    const policies = proof.policy_defaults;
    requireAcceptance(isDigest(policies?.profile_sha256) && isDigest(policies?.recipient_policy_sha256)
      && Object.keys(policies).length === 2, "PROOF");
  }
  requireAcceptance(isDeepStrictEqual(proof.receipt, receipt), "PROOF");
  ids.add(proof.run_id);
  const { source_version, install_method } = receipt.data;
  return { os: proof.os, platform, scenario, ...(firstRun && { installer_status: receipt.status }),
    ...(source_version && { source_version }), ...(install_method && { install_method }) };
}

export async function inspectCandidateAcceptance(directory, expected, { requireAllPlatforms = false } = {}) {
  const candidate = candidateFacts(expected);
  const latestBaseline = candidate.tag === "latest" ? latestUpgradeBaseline(candidate) : null;
  requireAcceptance(typeof directory === "string" && isAbsolute(directory), "INPUT");
  const root = await lstat(directory).catch((error) => {
    if (error?.code === "ENOENT") return null;
    requireAcceptance(false, "PROOF");
  });
  requireAcceptance(!root || root.isDirectory(), "PROOF");
  const runs = [];
  const pending = [];
  const ids = new Set();
  const scenarios = supportsUpgrade(candidate, latestBaseline) ? ["first-run", "fresh", "upgrade"] : ["first-run", "fresh"];
  const targets = requireAllPlatforms ? [
    { platform: "macos-linux", os: "linux" }, { platform: "macos-linux", prefix: "macos", os: "darwin" },
    { platform: "windows", os: "win32" },
  ] : Object.keys(ONLINE_USER_LAUNCHERS).map((platform) => ({ platform }));
  for (const target of targets) {
    let needsFresh = true;
    for (const scenario of scenarios) {
      if (scenario === "fresh" && !needsFresh) continue;
      try {
        const run = await readAcceptanceRun(directory, candidate, target, scenario, ids, latestBaseline);
        if (scenario === "first-run") needsFresh = run.installer_status !== "ready";
        runs.push(run);
      } catch (error) {
        if (!/^MEGACUBE_ACCEPTANCE_[A-Z_]+$/u.test(error?.code)) throw error;
        const status = error.code === "MEGACUBE_ACCEPTANCE_MISSING" ? "missing" : "invalid";
        pending.push({ platform: target.prefix ?? target.platform, scenario, status, code: error.code });
      }
    }
  }
  return { status: pending.length ? "pending" : "accepted", runs, pending };
}

export async function verifyCandidateAcceptance(directory, expected, options) {
  const { status, runs, pending } = await inspectCandidateAcceptance(directory, expected, options);
  if (pending.length) {
    const { code, platform, scenario } = pending[0];
    throw Object.assign(new Error(code), { code, platform, scenario });
  }
  return { status, runs };
}

const main = process.argv[1] && await realpath(process.argv[1]).catch(() => null) === fileURLToPath(import.meta.url);
if (main) {
  try {
    process.stdout.write(`${JSON.stringify(await runCandidateAcceptance(process.argv.slice(2)))}\n`);
  } catch (error) {
    const code = /^MEGACUBE_ACCEPTANCE_[A-Z_]+$/u.test(error?.code) ? error.code : "MEGACUBE_ACCEPTANCE_FAILED";
    const details = [
      ...(isInstallerCode(error?.installerCode) ? [`installer_code=${error.installerCode}`] : []),
      ...(error.installerPhase ? [`phase=${error.installerPhase}`] : []),
      ...(error.installerActions?.length ? [`actions=${error.installerActions.join(",")}`] : []),
      ...(Number.isSafeInteger(error?.nativeExitCode) ? [`exit_code=${error.nativeExitCode}`] : []),
    ];
    process.stderr.write(`${[code, ...details].join(" ")}\n`);
    process.exitCode = 1;
  }
}
