#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";

import { CHANNEL_PACKAGE as channelPackage, CHANNEL_MANIFEST_FILENAME, CHANNEL_SIGNATURE_FILENAME,
  MAX_CHANNEL_PACKAGE_BYTES, REGISTRY_TRANSPORT_MANAGED_HTTP, channelUtcMillis, validateChannelManifest } from "../src/release/channel-manifest.js";
import { RELEASE_NOTES_HEADING } from "../src/release/bundle-layout.js";
import { ONLINE_RELEASE_INDEX_NAME } from "../src/release/online-index.js";
import { compareVersions, parseStableVersion } from "../src/upgrade/policy.js";
import { MAX_UPDATE_ARCHIVE_BYTES, writeUpdateArchive } from "../src/update/archive.js";
import { MAX_INDEX_PACKAGE_BYTES, measureUpdateArtifact, readChannelManifestPackage, readReleaseIndexPackage } from "../src/update/bundle.js";
import { BUNDLED_UPDATE_CA, BUNDLED_UPDATE_PROFILE, parseBundledUpdateProfile } from "../src/update/config.js";
import { buildDelivery, verifyRemoteLaunchers } from "./build-delivery.js";
import { readNpmTarball } from "./build-offline-bundle.mjs";
import { buildOnlineBootstrap } from "./build-online-bootstrap.js";
import { buildOnlineArtifacts, releaseSummaryFromNotes } from "./build-online-release.js";
import { launcherRevision, launcherRevisionDownloadBase, readLauncherOriginals } from "./lib/release-launcher-location.js";
import { environmentSnapshot, hasMarketplaceDelivery, moveReleaseTags, readReleaseJson, readTagValues, releaseError, sha256, signReleaseBytes,
  verifyJourneyEvidence, writeReleaseJson } from "./lib/private-release-receipts.js";
import { openReleaseRegistry, RELEASE_PACKAGES } from "./lib/release-registry.js";
import { readCandidateAuthorization, writeCandidateAuthorization } from "./lib/release-candidate-authorization.js";
import { releasePublisherStateDirectory, withReleaseWriterLock } from "./lib/release-writer-lock.js";
import { buildInstallCommands } from "./print-install-command.js";
import { readReleaseEnvironment } from "./release-update-profile.js";
import { onlineArtifactPaths, verifyOnlineArtifacts } from "./verify-online-release.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const stages = new Set(["preflight", "stage", "verify", "promote", "deliver", "renew", "rollback", "archive"]);
const fields = ["applicationPath", "macosLinuxPath", "windowsPath", "dshPluginPath", "indexPath"];
const channelFiles = ["package/package.json", "package/" + CHANNEL_MANIFEST_FILENAME, "package/" + CHANNEL_SIGNATURE_FILENAME];
const DAY_MS = 24 * 60 * 60 * 1000;
const FIXED_VERSION = /^\d+\.\d+\.\d+$/u;

async function protectedDirectory(path) {
  await mkdir(path, { mode: 0o700 });
  return path;
}

async function releaseDirectory(path, create = false) {
  const requested = resolve(path);
  const parent = await realpath(resolve(requested, ".."));
  const directory = join(parent, basename(requested));
  const checkout = await realpath(root);
  if (directory === checkout || directory.startsWith(checkout + sep)) throw releaseError("RELEASE_ROOT_OUTSIDE_CHECKOUT_REQUIRED");
  if (create) await protectedDirectory(directory).catch((error) => { if (error.code !== "EEXIST") throw error; });
  const stat = await lstat(directory);
  if (!stat.isDirectory() || (process.geteuid && (stat.uid !== process.geteuid() || stat.mode & 0o022))) {
    throw releaseError("RELEASE_ROOT_UNTRUSTED");
  }
  return directory;
}

function releaseSigner(path, publicKey, cwd) {
  if (!path) throw releaseError("RELEASE_SIGNER_REQUIRED");
  const adapter = resolve(path);
  const sign = (payload) => {
    const result = spawnSync(adapter, [], {
      cwd, input: payload, stdio: ["pipe", "pipe", "ignore"], maxBuffer: 1024, timeout: 30_000, windowsHide: true,
    });
    if (result.status !== 0) throw releaseError("RELEASE_SIGNER_FAILED");
    return result.stdout;
  };
  signReleaseBytes(sign, Buffer.from("Zy-Mail release preflight\n"), publicKey);
  return (bytes) => signReleaseBytes(sign, bytes, publicKey);
}

export function validateReleaseSourceFacts({ application, lock, plugin, notes }) {
  const version = application?.version;
  const heading = String(notes ?? "").split(/\r?\n/u, 1)[0];
  if (!FIXED_VERSION.test(version) || plugin?.name !== "dsh-coremail" || plugin?.version !== version
    || plugin?.dependencies?.zymail !== version || lock?.version !== version || lock?.packages?.[""]?.version !== version
    || RELEASE_NOTES_HEADING.exec(heading)?.[2] !== version || /\bTODO\b/u.test(notes)) {
    throw releaseError("RELEASE_VERSION_MISMATCH");
  }
  return version;
}

async function sourceFacts() {
  const [{ assertReleaseSource }, application, lock, plugin, notes] = await Promise.all([
    import("./build-release.js"), readReleaseJson(join(root, "package.json")), readReleaseJson(join(root, "package-lock.json")),
    readReleaseJson(join(root, "packages/dsh-mail/package.json")), readFile(join(root, "docs/RELEASE_NOTES.md"), "utf8"),
  ]);
  const sourceRevision = execFileSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  assertReleaseSource(root, sourceRevision);
  const version = validateReleaseSourceFacts({ application, lock, plugin, notes });
  return { version, sourceRevision, notes };
}

function pointerPlan(environment) {
  if (environment.mode === "offline") return [];
  const { indexTag, registryTransport } = environment;
  if (registryTransport === REGISTRY_TRANSPORT_MANAGED_HTTP) return [{ name: channelPackage, tag: indexTag }];
  const market = hasMarketplaceDelivery(registryTransport, indexTag);
  const pointers = market ? RELEASE_PACKAGES.map((name) => ({ name, tag: "latest" })) : [];
  if (indexTag !== "latest") pointers.push({ name: ONLINE_RELEASE_INDEX_NAME, tag: indexTag });
  return pointers;
}

async function buildLaunchers(directory, input, buildReceipt, environment, windowsScriptSigner) {
  const originals = join(directory, "launcher-originals");
  const existing = await lstat(originals).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (existing && !existing.isDirectory()) throw releaseError("RELEASE_LAUNCHER_ORIGINALS_INVALID");
  const temp = await mkdtemp(join(directory, ".launcher-"));
  try {
    const launchers = await protectedDirectory(join(temp, "launchers"));
    let proof;
    if (input) {
      for (const { name } of await readLauncherOriginals(input)) await copyFile(join(input, name), join(launchers, name), constants.COPYFILE_EXCL);
      if (!buildReceipt) throw releaseError("RELEASE_LAUNCHER_BUILD_REQUIRED");
      proof = await readReleaseJson(resolve(buildReceipt));
    } else {
      proof = await buildOnlineBootstrap({
        output: join(temp, "bootstrap.mjs"), launchers, updateProfile: environment.updateProfile, windowsScriptSigner,
      });
    }
    const result = await readLauncherOriginals(launchers);
    if (proof.schema_version !== 1 || proof.channel !== environment.channel || proof.index_tag !== environment.indexTag
      || proof.launcher_revision !== launcherRevision(result) || !isDeepStrictEqual(proof.launchers,
        Object.fromEntries(result.map(({ name, ...facts }) => [name, facts])))) {
      throw releaseError("RELEASE_LAUNCHER_BUILD_MISMATCH");
    }
    if (existing) {
      if (!isDeepStrictEqual(await readLauncherOriginals(originals), result)) throw releaseError("RELEASE_LAUNCHER_REVISION_CHANGED");
    } else await rename(launchers, originals);
    return result;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function authorization(environment) {
  if (environment.publishAuth === "none") return null;
  if (environment.publishAuth === "megacube") {
    const { authenticateMegacubePublisher } = await import("../.agents/skills/zymail-megacube-release/scripts/publish.mjs");
    return { scheme: "Bearer", value: await authenticateMegacubePublisher({
      registryUrl: environment.writeUrl, ca: environment.ca,
    }) };
  }
  const value = process.env.ZYMAIL_RELEASE_NPM_AUTH;
  if (!/^[A-Za-z0-9+/]{4,8192}={0,2}$/u.test(value ?? "")
    || !/^[^:\u0000-\u001f\u007f]+:[^\u0000-\u001f\u007f]+$/u.test(Buffer.from(value, "base64").toString("utf8"))) {
    throw releaseError("RELEASE_PUBLISH_AUTH_REQUIRED");
  }
  return { scheme: "Basic", value };
}

function packageInputs(directory, version) {
  const paths = onlineArtifactPaths(directory, version);
  return { paths, files: RELEASE_PACKAGES.map((name, index) => ({
    name, version, path: paths[fields[index]], maxBytes: name === ONLINE_RELEASE_INDEX_NAME ? MAX_INDEX_PACKAGE_BYTES : MAX_UPDATE_ARCHIVE_BYTES,
  })) };
}

function verifyApplicationProfile(file, env, version) {
  const entries = readNpmTarball(file);
  const read = (path) => {
    const matching = entries.filter(({ name }) => name === path);
    if (matching.length > 1) throw releaseError("RELEASE_APPLICATION_INVALID");
    return matching[0]?.content.toString("utf8");
  };
  const metadata = JSON.parse(read("package.json"));
  if (metadata.name !== "zymail" || metadata.version !== version || metadata.private === true
    || Object.hasOwn(metadata, "publishConfig")) throw releaseError("RELEASE_APPLICATION_INVALID");
  const config = read(BUNDLED_UPDATE_PROFILE);
  const ca = read(BUNDLED_UPDATE_CA) ?? null;
  if (!config) {
    if (env.mode !== "offline" || ca) throw releaseError("RELEASE_APPLICATION_PROFILE_MISMATCH");
    return false;
  }
  const bundled = JSON.parse(config);
  const parsed = parseBundledUpdateProfile(bundled);
  if (env.mode === "offline") {
    if (parsed.channel !== env.channel || parsed.trustedKeys[env.keyId]?.trim() !== env.publicKey.trim()) {
      throw releaseError("RELEASE_APPLICATION_PROFILE_MISMATCH");
    }
    return true;
  }
  const expected = env.updateProfile.profile;
  // A single public build serves both tags under the same trust root.
  // The comparison also admits archived dev-default candidates.
  const comparable = env.channel === "development" ? { ...bundled, index_tag: env.indexTag } : bundled;
  if (!isDeepStrictEqual(comparable, expected) || ca !== (expected.custom_ca ? env.ca : null)) {
    throw releaseError("RELEASE_APPLICATION_PROFILE_MISMATCH");
  }
  return true;
}

async function verifyCandidate(directory, environment, job, scratch) {
  const { paths, files } = packageInputs(directory, job.version);
  const signed = await verifyOnlineArtifacts({
    ...paths, stagingDir: scratch, trustedKeys: { [environment.keyId]: environment.publicKey },
    channel: environment.channel, expectedVersion: job.version,
  });
  if (signed.index.source_revision !== job.source_revision || signed.index.key_id !== environment.keyId) {
    throw releaseError("RELEASE_SOURCE_MISMATCH");
  }
  const artifacts = await Promise.all(files.map(async ({ name, version, path, maxBytes }) => ({
    name, version, ...await measureUpdateArtifact(path, { maxBytes }),
  })));
  const enrolled = verifyApplicationProfile(paths.applicationPath, environment, job.version);
  return { index: signed.index, indexSha256: signed.indexSha256, artifacts, files, enrolled };
}

async function stageApplication({ directory, candidate, options, environment, job, source, scratch }) {
  const existing = await lstat(candidate).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (existing && !existing.isDirectory()) throw releaseError("RELEASE_CANDIDATE_INVALID");
  if (!existing && options["candidate-directory"]) {
    const original = resolve(options["candidate-directory"]);
    await verifyCandidate(original, environment, job, scratch);
    const { files } = packageInputs(original, job.version);
    const copying = await mkdtemp(join(directory, ".candidate-"));
    try {
      for (const file of files) await copyFile(file.path, join(copying, basename(file.path)), constants.COPYFILE_EXCL);
      await verifyCandidate(copying, environment, job, scratch);
      await rename(copying, candidate);
    } finally {
      await rm(copying, { recursive: true, force: true });
    }
  } else if (!existing) {
    if (environment.channel === "production" && !options["internal-config"]) throw releaseError("RELEASE_INTERNAL_CONFIG_REQUIRED");
    const signIndex = releaseSigner(options.signer, environment.publicKey, scratch);
    const { buildRelease } = await import("./build-release.js");
    const releaseSummary = releaseSummaryFromNotes(source.notes, { changelog: await readFile(join(root, "CHANGELOG.md"), "utf8") });
    await buildRelease({
      outputDir: join(directory, "platform-bundles"), verify: false, updateProfile: environment.updateProfile,
      windowsScriptSigner: options["windows-script-signer"],
      ...(options["internal-config"] && { internalConfigPath: resolve(options["internal-config"]) }),
      onlineDevelopment: environment.channel === "development",
      onPlatformBundles: (platforms) => buildOnlineArtifacts({
        ...platforms, outputDir: candidate, channel: environment.channel, keyId: environment.keyId,
        trustedKeys: { [environment.keyId]: environment.publicKey }, signIndex, releaseSummary,
        ...(environment.mode === "offline" && { writeOnly: true }),
      }),
    });
  }
  return verifyCandidate(candidate, environment, job, scratch);
}

async function remoteArtifact(registry, fact, dest, maxBytes) {
  return registry.readExact({ name: fact.name, version: fact.version, dest, maxBytes,
    expectedBytes: fact.bytes, sha256: fact.sha256 });
}

async function stageArchive({ registry, fact, file, maxBytes, scratch, allowUpload = true }) {
  const read = () => remoteArtifact(registry, fact, join(scratch, basename(file)), maxBytes);
  const existing = await read().catch((error) => {
    if (error.code === "RELEASE_REGISTRY_VERSION_MISSING") return null;
    throw error;
  });
  if (existing) return "already_present";
  if (!allowUpload) throw releaseError("RELEASE_OFFLINE_REUSE_REQUIRES_ADMISSION");
  try {
    await registry.publish(file);
  } catch (error) {
    await read();
    return "publish_reconciled";
  }
  await read();
  return "published";
}

async function verifyChannelArchive(archive, version, dir, environment) {
  const { keyId, publicKey, profileId, epoch } = environment.httpTrust;
  const { manifest } = await readChannelManifestPackage({ packagePath: archive, stagingDir: dir,
    expectedVersion: version, trustedKeys: { [keyId]: publicKey } });
  if (manifest.profile_id !== profileId || manifest.trust_epoch !== epoch || manifest.channel !== environment.channel
    || manifest.index_tag !== environment.indexTag) throw releaseError("RELEASE_CHANNEL_MISMATCH");
  return manifest;
}

async function currentChannel(registry, version, scratch, environment, expected) {
  const dir = await mkdtemp(join(scratch, "channel-"));
  const archive = join(dir, "channel.tgz");
  await registry.readExact({ name: channelPackage, version, dest: archive, maxBytes: MAX_CHANNEL_PACKAGE_BYTES,
    ...(expected && { expectedBytes: expected.bytes, sha256: expected.sha256 }) });
  return verifyChannelArchive(archive, version, dir, environment);
}

function assertJobChannel(manifest, job, fact = job.channel_manifest) {
  if (manifest.sequence !== fact.sequence || manifest.expires_at !== fact.expires_at
    || !isDeepStrictEqual(manifest.index, job.artifacts.at(-1))) throw releaseError("RELEASE_CHANNEL_MISMATCH");
  return manifest;
}

async function readJobChannel(registry, job, environment, scratch, fact = job.channel_manifest) {
  return assertJobChannel(await currentChannel(registry, fact.version, scratch, environment, fact), job, fact);
}

function channelPointer(environment) {
  return channelPackage + "@" + environment.indexTag;
}

function assertChannelTrustWindow(environment, now) {
  if (now >= channelUtcMillis(environment.httpTrust.notAfter)) throw releaseError("RELEASE_CHANNEL_TRUST_EXPIRED");
}

function assertUsableChannel(manifest, environment, now = Date.now()) {
  assertChannelTrustWindow(environment, now);
  const { minSequence, minVersion } = environment.httpTrust;
  if (manifest.sequence < minSequence || compareVersions(manifest.index.version, minVersion) < 0
    || manifest.index.bytes > MAX_INDEX_PACKAGE_BYTES) throw releaseError("RELEASE_CHANNEL_MISMATCH");
  if (now < channelUtcMillis(manifest.issued_at) || now >= channelUtcMillis(manifest.expires_at)) {
    throw releaseError("RELEASE_CHANNEL_EXPIRED");
  }
}

function relevantTagValues(values, tags) {
  return Object.fromEntries(tags.map(({ name, tag }) => {
    const key = name + "@" + tag;
    return [key, values[key]];
  }));
}

async function channelBaseline({ job, tags, registry, environment, scratch }) {
  const key = channelPointer(environment);
  const observed = await readTagValues(registry, tags);
  const before = relevantTagValues(job.before, tags);
  const originalVersion = before[key];
  const currentVersion = observed[key];
  if (isDeepStrictEqual(observed, before)) {
    return { before, active: currentVersion && await currentChannel(registry, currentVersion, scratch, environment) };
  }
  if (!originalVersion || !currentVersion || !isDeepStrictEqual({ ...observed, [key]: originalVersion }, before)) {
    throw releaseError("RELEASE_TAGS_CHANGED");
  }
  const original = await currentChannel(registry, originalVersion, scratch, environment);
  const active = await currentChannel(registry, currentVersion, scratch, environment);
  if (!isDeepStrictEqual(active.index, original.index) || active.sequence <= original.sequence) {
    throw releaseError("RELEASE_TAGS_CHANGED");
  }
  const user = await targetRegistry(environment);
  try {
    if (!isDeepStrictEqual(await readTagValues(user, tags), observed)) throw releaseError("RELEASE_TARGET_TAG_READBACK_PENDING");
    if (!isDeepStrictEqual(await currentChannel(user, currentVersion, scratch, environment), active)) {
      throw releaseError("RELEASE_CHANNEL_MISMATCH");
    }
  } finally { await user.close(); }
  return { before: observed, active };
}

function baselineHistory(job, before) {
  return isDeepStrictEqual(before, job.before) ? job.previous_baselines ?? []
    : [...(job.previous_baselines ?? []), job.before];
}

async function renewCandidate({ job, options, directory, environment, registry, tags, scratch, save }) {
  const { before, active } = await channelBaseline({ job, tags, registry, environment, scratch });
  const current = await readJobChannel(registry, job, environment, scratch);
  if (options["channel-version"] === job.channel_manifest.version && Number(options.sequence) === current.sequence) {
    if (Date.parse(current.expires_at) <= Date.now() || current.sequence <= (active?.sequence ?? 0)) {
      throw releaseError("RELEASE_CHANNEL_RENEWAL_REQUIRED");
    }
    return;
  }
  const sign = releaseSigner(options.signer, environment.publicKey, scratch);
  const channel_manifest = await issueChannel({ job: { ...job, directory }, options, environment, registry, scratch,
    index: current.index, previous: (active?.sequence ?? 0) > current.sequence ? active : current });
  const user = await targetRegistry(environment);
  try {
    if (!isDeepStrictEqual(await readTagValues(user, tags), before)) throw releaseError("RELEASE_TARGET_TAG_READBACK_PENDING");
    await readJobChannel(user, job, environment, scratch, channel_manifest);
  } finally { await user.close(); }
  const candidate_authorization_sha256 = await writeCandidateAuthorization({
    directory, job: { ...job, channel_manifest }, environment, sign,
  });
  const previous = {
    channel_manifest: job.channel_manifest, candidate_authorization_sha256: job.candidate_authorization_sha256,
    acceptance: job.acceptance, verified_at: job.verified_at,
  };
  await save({
    status: "staged", before, previous_baselines: baselineHistory(job, before), channel_manifest,
    candidate_authorization_sha256, acceptance: null, verified_at: null, target_readback: null,
    previous_candidates: [...(job.previous_candidates ?? []), previous],
  });
}

async function sequenceLedger(environment) {
  const directory = await releasePublisherStateDirectory("RELEASE_SEQUENCE_LEDGER_UNTRUSTED");
  const key = sha256(JSON.stringify([environment.writeUrl, environment.httpTrust.profileId,
    environment.httpTrust.epoch, environment.indexTag]));
  return join(directory, key + ".json");
}

async function issueChannel({ job, options, environment, registry, scratch, index, previous }) {
  const http = environment.httpTrust;
  const version = options["channel-version"];
  parseStableVersion(version);
  const sequence = Number(options.sequence);
  if (!/^[1-9]\d*$/u.test(options.sequence ?? "") || !Number.isSafeInteger(sequence)
    || sequence < http.minSequence || sequence <= (previous?.sequence ?? 0)) {
    throw releaseError("RELEASE_CHANNEL_SEQUENCE_INVALID");
  }
  const ledger = await sequenceLedger(environment);
  const prior = await readReleaseJson(ledger, { optional: true });
  const allocation = { sequence, version, index };
  if (prior && sequence <= prior.sequence && !isDeepStrictEqual(prior, allocation)) {
    throw releaseError("RELEASE_CHANNEL_SEQUENCE_INVALID");
  }
  const now = Date.now();
  assertChannelTrustWindow(environment, now);
  const expires = Math.min(now + 2 * DAY_MS, channelUtcMillis(http.notAfter));
  const data = validateChannelManifest({
    schema_version: 1, key_id: http.keyId, profile_id: http.profileId, channel: environment.channel,
    index_tag: environment.indexTag, trust_epoch: http.epoch, sequence, issued_at: new Date(now).toISOString(),
    expires_at: new Date(expires).toISOString(), min_app_version: http.minVersion, index,
  });
  const archive = join(job.directory, "channel-" + version + ".tgz");
  const existing = await lstat(archive).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!existing) {
    const json = Buffer.from(JSON.stringify(data, null, 2) + "\n");
    const sign = releaseSigner(options["channel-signer"], http.publicKey, scratch);
    const staging = await mkdtemp(join(job.directory, ".channel-"));
    try {
      const staged = join(staging, "channel.tgz");
      await writeUpdateArchive(staged, [
        { path: channelFiles[0], content: Buffer.from(JSON.stringify({ name: channelPackage, version })) },
        { path: channelFiles[1], content: json },
        { path: channelFiles[2], content: sign(json) },
      ]);
      await rename(staged, archive);
    } finally { await rm(staging, { recursive: true, force: true }); }
  }
  const fact = { name: channelPackage, version, ...await measureUpdateArtifact(archive, { maxBytes: MAX_CHANNEL_PACKAGE_BYTES }) };
  const manifest = await verifyChannelArchive(archive, version, scratch, environment);
  if (manifest.sequence !== sequence || !isDeepStrictEqual(manifest.index, index)) throw releaseError("RELEASE_CHANNEL_MISMATCH");
  assertUsableChannel(manifest, environment, now);
  if (!isDeepStrictEqual(prior, allocation)) await writeReleaseJson(ledger, allocation);
  await stageArchive({ registry, fact, file: archive, maxBytes: MAX_CHANNEL_PACKAGE_BYTES, scratch });
  return { ...fact, sequence, expires_at: manifest.expires_at };
}

async function targetRegistry(environment) {
  if (!environment.readUrl) return null;
  if (environment.readMode === "managed-credential") {
    const token = process.env.ZYMAIL_RELEASE_READ_TOKEN;
    if (!token) throw releaseError("RELEASE_USER_READ_AUTH_REQUIRED");
    return openReleaseRegistry({ url: environment.readUrl, ca: environment.ca, auth: { scheme: "Bearer", value: token } });
  }
  return openReleaseRegistry({ url: environment.readUrl, ca: environment.ca });
}

async function verifyTargetTags(environment, tags, expected) {
  const target = await targetRegistry(environment);
  try {
    if (!isDeepStrictEqual(await readTagValues(target, tags), expected)) throw releaseError("RELEASE_TARGET_TAG_READBACK_PENDING");
  } finally { await target.close(); }
}

function promotionTargets(job, environment) {
  return job.channel_manifest ? { [channelPointer(environment)]: job.channel_manifest.version } : job.promotion.after;
}

async function userReadback(job, environment, scratch, delivery) {
  const dir = await mkdtemp(join(scratch, "user-"));
  const registry = await targetRegistry(environment);
  try {
    const checkPointers = async () => {
      if (delivery && !isDeepStrictEqual(await readTagValues(registry, delivery.tags), delivery.expected)) {
        throw releaseError("RELEASE_TARGET_TAG_READBACK_PENDING");
      }
    };
    await checkPointers();
    let manifest;
    if (job.channel_manifest) {
      const channelArchive = join(dir, "zymail-release-channel-" + job.channel_manifest.version + ".tgz");
      await remoteArtifact(registry, job.channel_manifest, channelArchive, MAX_CHANNEL_PACKAGE_BYTES);
      manifest = assertJobChannel(await verifyChannelArchive(channelArchive, job.channel_manifest.version, scratch, environment), job);
      assertUsableChannel(manifest, environment);
    }
    const { files } = packageInputs(dir, job.version);
    for (const [index, file] of files.entries()) await remoteArtifact(registry, job.artifacts[index], file.path, file.maxBytes);
    const readback = await verifyCandidate(dir, environment, job, scratch);
    if (readback.indexSha256 !== job.index_sha256) throw releaseError("RELEASE_INDEX_READBACK_MISMATCH");
    const launchers = await verifyRemoteLaunchers({ base: job.launcher_base, ca: environment.ca, expectedLaunchers: job.launchers });
    await checkPointers();
    if (manifest) assertUsableChannel(manifest, environment);
    return { ...readback, launchers, sourceDirectory: dir, manifest };
  } finally {
    await registry.close();
  }
}

async function exportAcceptanceInputs({ destination, directory, job, readback }) {
  const parent = await realpath(resolve(destination, ".."));
  const output = join(parent, basename(destination));
  const scratch = await mkdtemp(join(parent, ".acceptance-inputs-"));
  try {
    if (await lstat(output).catch((error) => { if (error.code !== "ENOENT") throw error; })) {
      throw releaseError("RELEASE_ACCEPTANCE_OUTPUT_EXISTS");
    }
    const { files } = packageInputs(readback.sourceDirectory, job.version);
    for (const file of files) await copyFile(file.path, join(scratch, basename(file.path)), constants.COPYFILE_EXCL);
    if (job.channel_manifest) {
      const name = "zymail-release-channel-" + job.channel_manifest.version + ".tgz";
      await copyFile(join(readback.sourceDirectory, name), join(scratch, name), constants.COPYFILE_EXCL);
    }
    const launchers = await protectedDirectory(join(scratch, "launchers"));
    const originals = join(directory, "launcher-originals");
    for (const { name } of job.launchers) await copyFile(join(originals, name), join(launchers, name), constants.COPYFILE_EXCL);
    if (launcherRevision(await readLauncherOriginals(launchers)) !== job.launcher_revision) {
      throw releaseError("RELEASE_LAUNCHER_REVISION_CHANGED");
    }
    const stagedProof = join(directory, "candidate-authorizations", job.candidate_authorization_sha256);
    for (const name of ["candidate-authorization.json", "candidate-authorization.sig"]) {
      await copyFile(join(stagedProof, name), join(scratch, name), constants.COPYFILE_EXCL);
    }
    await writeReleaseJson(join(scratch, "accepted-inputs.json"), {
      schema_version: 1, purpose: "isolated-acceptance", version: job.version, source_revision: job.source_revision,
      environment_fingerprint: job.environment_fingerprint, launcher_revision: job.launcher_revision,
      index_sha256: job.index_sha256, candidate_authorization_sha256: job.candidate_authorization_sha256, artifacts: job.artifacts,
      channel_manifest: job.channel_manifest,
    });
    await rename(scratch, output);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function archiveOriginals({ directory, directoryOption, job, environment, scratch }) {
  if (!directoryOption || job.channel !== "development") throw releaseError("RELEASE_ARCHIVE_INPUT_REQUIRED");
  const path = resolve(directoryOption);
  const parent = await realpath(resolve(path, ".."));
  const output = join(parent, basename(path));
  if (await lstat(output).catch((error) => { if (error.code !== "ENOENT") throw error; })) {
    throw releaseError("RELEASE_ARCHIVE_OUTPUT_EXISTS");
  }
  const local = await verifyCandidate(join(directory, "candidate"), environment, job, scratch);
  if (local.indexSha256 !== job.index_sha256 || !isDeepStrictEqual(local.artifacts, job.artifacts)) {
    throw releaseError("RELEASE_ARCHIVE_CONFLICT");
  }
  const staging = await mkdtemp(join(parent, ".release-archive-"));
  try {
    for (const { path: file } of local.files) await copyFile(file, join(staging, basename(file)), constants.COPYFILE_EXCL);
    await writeReleaseJson(join(staging, "archive-receipt.json"), {
      schema_version: 1, status: "archived", original_channel: job.channel, original_index_tag: job.index_tag,
      version: job.version, source_revision: job.source_revision, build_id: job.build_id,
      environment_fingerprint: job.environment_fingerprint, index_sha256: job.index_sha256,
      artifacts: job.artifacts, verified_at: job.verified_at, archived_at: new Date().toISOString(),
    });
    await rename(staging, output);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function readOriginalReleaseIndex(registry, version, scratch, environment, fact) {
  const dir = await mkdtemp(join(scratch, "previous-"));
  const archive = join(dir, "index.tgz");
  await registry.readExact({ name: ONLINE_RELEASE_INDEX_NAME, version, dest: archive, maxBytes: MAX_INDEX_PACKAGE_BYTES,
    ...(fact && { expectedBytes: fact.bytes, sha256: fact.sha256 }) });
  return readReleaseIndexPackage({ packagePath: archive, stagingDir: dir, expectedVersion: version,
    trustedKeys: { [environment.keyId]: environment.publicKey }, channel: environment.channel });
}

async function assertOriginalIndex(registry, tag, version, scratch, environment) {
  if (!version) return;
  if (tag.name !== channelPackage) return readOriginalReleaseIndex(registry, version, scratch, environment);
  const lease = await currentChannel(registry, version, scratch, environment);
  await readOriginalReleaseIndex(registry, lease.index.version, scratch, environment, lease.index);
  return lease;
}

async function rollbackRelease({ job, tags, options, environment, registry, scratch, directory, save }) {
  if (job.mode !== "online" || !job.promotion || job.delivered_at || options.authorize !== job.index_sha256) {
    throw releaseError("RELEASE_ROLLBACK_AUTHORIZATION_REQUIRED");
  }
  const observed = await readTagValues(registry, tags);
  const restoring = relevantTagValues(job.before, tags);
  let rollbackManifest = job.rollback_manifest;
  for (const pointer of tags) {
    const key = pointer.name + "@" + pointer.tag;
    const ownLease = pointer.name === channelPackage && [job.channel_manifest, job.renewal_manifest, job.renewal_base_manifest]
      .find((fact) => fact?.version === observed[key]);
    const applied = pointer.name === channelPackage ? job.channel_manifest.version : job.promotion.after[key];
    if (observed[key] !== restoring[key] && observed[key] !== applied && observed[key] !== job.rollback?.after[key] && !ownLease) {
      throw releaseError("RELEASE_TAGS_CHANGED");
    }
    const current = ownLease && await readJobChannel(registry, job, environment, scratch, ownLease);
    if (![channelPackage, ONLINE_RELEASE_INDEX_NAME].includes(pointer.name) || observed[key] === restoring[key]) continue;
    const original = await assertOriginalIndex(registry, pointer, restoring[key], scratch, environment);
    if (pointer.name === channelPackage && original) {
      if (rollbackManifest) {
        restoring[key] = rollbackManifest.version;
        const restored = await currentChannel(registry, restoring[key], scratch, environment, rollbackManifest);
        if (!isDeepStrictEqual(restored.index, original.index) || (current && restored.sequence <= current.sequence)
          || Date.parse(restored.expires_at) <= Date.now()) throw releaseError("RELEASE_CHANNEL_MISMATCH");
      } else {
        const previous = current || await readJobChannel(registry, job, environment, scratch);
        rollbackManifest = await issueChannel({ job: { ...job, directory }, options, environment, registry, scratch,
          previous, index: original.index });
        restoring[key] = rollbackManifest.version;
        await save({ rollback_manifest: rollbackManifest });
      }
    }
  }
  await moveReleaseTags({ registry, tags, before: observed, after: restoring, status: "rolled_back",
    save: (rollback) => save({ rollback, status: rollback.status === "rolled_back" ? "rollback_pending_readback" : rollback.status }) });
  const user = await targetRegistry(environment);
  try {
    if (!isDeepStrictEqual(await readTagValues(user, tags), restoring)) throw releaseError("RELEASE_TARGET_TAG_READBACK_PENDING");
    if (rollbackManifest) {
      const lease = await currentChannel(user, rollbackManifest.version, scratch, environment, rollbackManifest);
      if (lease.sequence !== rollbackManifest.sequence || lease.expires_at !== rollbackManifest.expires_at) {
        throw releaseError("RELEASE_CHANNEL_MISMATCH");
      }
      await readOriginalReleaseIndex(user, lease.index.version, scratch, environment, lease.index);
    }
  } finally { await user.close(); }
  await save({ status: "rolled_back", promoted_at: null, renewal_manifest: null, renewal_base_manifest: null,
    previous_renewals: job.renewal_manifest ? renewalHistory(job, "rolled_back") : job.previous_renewals,
    rolled_back_at: new Date().toISOString() });
}

function renewalHistory(job, status) {
  return [...(job.previous_renewals ?? []), {
    status, before: job.renewal_base_manifest ?? job.channel_manifest,
    after: job.renewal_manifest, movement: job.renewal ?? null,
  }];
}

async function renewPromotedRelease({ job, options, directory, environment, registry, scratch, save }) {
  const now = Date.now();
  assertChannelTrustWindow(environment, now);
  const { name } = job.channel_manifest;
  const tag = job.index_tag;
  const key = channelPointer(environment);
  const observed = await registry.readTag(name, tag);
  let pending = job.renewal_manifest;
  let base = job.renewal_base_manifest ?? job.channel_manifest;
  // A readback failure after a confirmed write can only resume from that write.
  const written = pending && job.renewal?.observed?.[key] === pending.version;
  const expected = written ? [pending.version] : [base.version, ...(pending ? [pending.version] : [])];
  if (!expected.includes(observed)) {
    await save({ renewal_conflict: { status: "frozen", expected, observed } });
    throw releaseError("RELEASE_TAGS_CHANGED");
  }
  const previous = await readJobChannel(registry, job, environment, scratch, base);
  let renewed = pending && await readJobChannel(registry, job, environment, scratch, pending);
  const requested = (fact) => options["channel-version"] === fact.version && Number(options.sequence) === fact.sequence;
  if (!pending && requested(base)) {
    assertUsableChannel(previous, environment, now);
    return;
  }
  if (pending && !requested(pending) && now < channelUtcMillis(renewed.expires_at)) {
    throw releaseError("RELEASE_CHANNEL_RENEWAL_PENDING");
  }
  let state = job;
  if (!pending || !requested(pending)) {
    const next = await issueChannel({ job: { ...job, directory }, options, environment, registry, scratch,
      index: job.artifacts.at(-1), previous: renewed ?? previous });
    if (pending?.version === observed) base = pending;
    const intent = { renewal_manifest: next, renewal_base_manifest: base, renewal: null,
      previous_renewals: pending ? renewalHistory(job, "superseded") : job.previous_renewals };
    // Save the base and the new proof together before mutating the pointer.
    await save(intent);
    state = { ...job, ...intent };
    pending = next;
    renewed = await readJobChannel(registry, job, environment, scratch, pending);
  }
  assertUsableChannel(renewed, environment);
  if (renewed.sequence <= previous.sequence) throw releaseError("RELEASE_CHANNEL_RENEWAL_REQUIRED");
  await moveReleaseTags({ registry, tags: [{ name, tag }], before: { [key]: base.version },
    after: { [key]: pending.version }, status: "renewed",
    save: async (renewal) => { state = { ...state, renewal }; await save({ renewal }); },
  });
  const user = await targetRegistry(environment);
  try {
    if (await user.readTag(name, tag) !== pending.version) throw releaseError("RELEASE_TARGET_TAG_READBACK_PENDING");
    assertUsableChannel(await readJobChannel(user, job, environment, scratch, pending), environment);
  } finally { await user.close(); }
  await save({ renewal_manifest: null, renewal_base_manifest: null, channel_manifest: pending,
    previous_renewals: renewalHistory(state, "confirmed") });
}

async function runJob({ phase, options, environment, directory, source, registry, scratch }) {
  const jobPath = join(directory, "release-job.json");
  let job = await readReleaseJson(jobPath, { optional: true });
  const candidate = join(directory, "candidate");
  const save = async (state) => { job = { ...job, ...state }; await writeReleaseJson(jobPath, job); };
  const tags = pointerPlan(environment);
  if (!job && phase === "preflight") {
    releaseSigner(options.signer, environment.publicKey, scratch);
    if (environment.httpTrust) releaseSigner(options["channel-signer"], environment.httpTrust.publicKey, scratch);
    const online = environment.mode === "online";
    if (environment.httpTrust && !environment.launcherBase) throw releaseError("RELEASE_TRUSTED_LAUNCHER_BASE_REQUIRED");
    const launchers = online ? await buildLaunchers(directory, options["launcher-originals"], options["launcher-build"],
      environment, options["windows-script-signer"]) : null;
    const revision = launchers && launcherRevision(launchers);
    const launcherBase = launchers && (environment.launcherBase
      ? environment.launcherBase + "/" + revision
      : launcherRevisionDownloadBase({ registryUrl: environment.readUrl, channel: environment.channel, revision }));
    const snapshot = environmentSnapshot(environment, revision);
    const before = await readTagValues(registry, tags);
    const candidateTags = await readTagValues(registry, RELEASE_PACKAGES.map((name) => ({ name, tag: "candidate" })));
    const dev = environment.indexTag === "latest" ? await registry.readTag(ONLINE_RELEASE_INDEX_NAME, "dev") : null;
    const user = await targetRegistry(environment);
    let targetBefore = null;
    try { if (user) targetBefore = await readTagValues(user, tags); }
    finally { await user?.close(); }
    if (targetBefore && !isDeepStrictEqual(targetBefore, before)) throw releaseError("RELEASE_REGISTRY_REPLICATION_PENDING");
    await save({ schema_version: 1, status: "preflight", version: source.version, source_revision: source.sourceRevision,
      ...snapshot, environment_fingerprint: sha256(JSON.stringify(snapshot)), launchers, launcher_base: launcherBase,
      before, candidate_tags: candidateTags, dev, preflight_at: new Date().toISOString(),
      registry_permissions: { readback: "checked", publish: "pending_stage", tag_write: "pending_promotion" } });
  }
  if (!job) throw releaseError("RELEASE_PREFLIGHT_REQUIRED");
  const snapshot = environmentSnapshot(environment, job.launcher_revision);
  if (job.schema_version !== 1 || job.version !== source.version || job.source_revision !== source.sourceRevision
    || job.environment_fingerprint !== sha256(JSON.stringify(snapshot))) throw releaseError("RELEASE_ENVIRONMENT_CHANGED");
  if (job.launchers && launcherRevision(await readLauncherOriginals(join(directory, "launcher-originals"))) !== job.launcher_revision) {
    throw releaseError("RELEASE_LAUNCHER_REVISION_CHANGED");
  }
  if (phase === "preflight") return job;
  if (phase === "stage") {
    const stageSigner = job.mode === "online" ? releaseSigner(options.signer, environment.publicKey, scratch) : null;
    const staged = await stageApplication({ directory, candidate, options, environment, job, source, scratch });
    if (job.artifacts && !isDeepStrictEqual(job.artifacts, staged.artifacts)) throw releaseError("RELEASE_ARTIFACT_CONFLICT");
    if (job.status !== "preflight") return job;
    const publication = {};
    for (const [index, file] of staged.files.entries()) {
      publication[file.name] = await stageArchive({ registry, fact: staged.artifacts[index], file: file.path, maxBytes: file.maxBytes,
        scratch, allowUpload: !(job.mode === "offline" && staged.enrolled) });
    }
    const index = staged.artifacts.at(-1);
    const beforeChannel = job.before[channelPackage + "@" + job.index_tag];
    const previous = beforeChannel && await currentChannel(registry, beforeChannel, scratch, environment);
    const channelManifest = environment.httpTrust ? await issueChannel({
      job: { ...job, directory }, options, environment, registry, scratch, index, previous,
    }) : null;
    const stagedJob = { ...job, status: "staged", artifacts: staged.artifacts, index_sha256: staged.indexSha256, build_id: staged.index.build_id,
      release_summary: staged.index.release_summary, channel_manifest: channelManifest, staged_at: new Date().toISOString(), publication,
      registry_permissions: { ...job.registry_permissions, publish: Object.values(publication).every((state) => state === "already_present")
        ? "not_exercised_in_job" : "checked" } };
    if (stageSigner) stagedJob.candidate_authorization_sha256 = await writeCandidateAuthorization({ directory, job: stagedJob, environment, sign: stageSigner });
    await save(stagedJob);
    return job;
  }
  if (!job.artifacts) throw releaseError("RELEASE_STAGE_REQUIRED");
  if (phase === "verify") {
    if (job.mode === "offline") {
      const { prepareOfflineDelivery } = await import("./release-private-offline.js");
      const offline = await prepareOfflineDelivery({ job, directory, options, environment,
        sign: options.signer && releaseSigner(options.signer, environment.publicKey, scratch) });
      await save({ offline_manifest_sha256: offline.sha256 });
    } else {
      if (options.signer) {
        const sign = releaseSigner(options.signer, environment.publicKey, scratch);
        await save({ candidate_authorization_sha256: await writeCandidateAuthorization({ directory, job, environment, sign }) });
      }
      await readCandidateAuthorization({ directory, job, environment });
      const readback = await userReadback(job, environment, scratch);
      if (options["acceptance-inputs"]) await exportAcceptanceInputs({
        destination: resolve(options["acceptance-inputs"]), directory, job, readback,
      });
      await save({ target_readback: readback.launchers });
    }
    if (!options.evidence) return job;
    const evidence = verifyJourneyEvidence(await readReleaseJson(resolve(options.evidence)), job, "verify");
    await save({ status: job.promotion || job.delivered_at ? job.status : "verified",
      acceptance: evidence, verified_at: new Date().toISOString() });
    return job;
  }
  if (phase === "renew" && !job.promotion) {
    if (!job.channel_manifest || options.authorize !== job.index_sha256) throw releaseError("RELEASE_CHANNEL_RENEWAL_REQUIRED");
    await renewCandidate({ job, options, directory, environment, registry, tags, scratch, save });
    return job;
  }
  if (!job.acceptance) throw releaseError("RELEASE_VERIFICATION_REQUIRED");
  if (phase === "archive") {
    await archiveOriginals({ directory, directoryOption: options["archive-directory"], job, environment, scratch });
    return { ...job, status: "archived" };
  }
  if (phase === "rollback") {
    await rollbackRelease({ job, tags, options, environment, registry, scratch, directory, save });
    return job;
  }
  if (phase === "promote") {
    if (job.mode !== "online" || options.authorize !== job.index_sha256) throw releaseError("RELEASE_PROMOTION_AUTHORIZATION_REQUIRED");
    if (job.rollback) throw releaseError("RELEASE_ROLLED_BACK");
    if (job.promoted_at) {
      await verifyTargetTags(environment, tags, promotionTargets(job, environment));
      return job;
    }
    if (job.channel_manifest && Date.parse(job.channel_manifest.expires_at) <= Date.now()) throw releaseError("RELEASE_CHANNEL_EXPIRED");
    verifyJourneyEvidence(job.acceptance, job, "verify");
    await readCandidateAuthorization({ directory, job, environment });
    if (job.channel_manifest && !job.promotion) {
      const { before, active } = await channelBaseline({ job, tags, registry, environment, scratch });
      const candidate = await readJobChannel(registry, job, environment, scratch);
      if (candidate.sequence <= (active?.sequence ?? 0)) throw releaseError("RELEASE_CHANNEL_RENEWAL_REQUIRED");
      if (!isDeepStrictEqual(before, job.before)) {
        await save({ before, previous_baselines: baselineHistory(job, before) });
      }
    }
    await userReadback(job, environment, scratch);
    if (environment.indexTag === "latest") {
      const user = await targetRegistry(environment);
      try {
        if (await registry.readTag(ONLINE_RELEASE_INDEX_NAME, "dev") !== job.version
          || await user.readTag(ONLINE_RELEASE_INDEX_NAME, "dev") !== job.version) throw releaseError("RELEASE_DEV_VERIFICATION_REQUIRED");
      } finally { await user.close(); }
    }
    const after = Object.fromEntries(tags.map(({ name, tag }) => [name + "@" + tag,
      name === channelPackage ? job.channel_manifest.version : job.version]));
    for (const pointer of tags) {
      const key = pointer.name + "@" + pointer.tag;
      const previous = job.before[key];
      if (previous && pointer.name !== channelPackage && compareVersions(previous, after[key]) > 0) {
        throw releaseError("RELEASE_PROMOTION_DOWNGRADE");
      }
      if ([channelPackage, ONLINE_RELEASE_INDEX_NAME].includes(pointer.name) && previous !== after[key]) {
        await assertOriginalIndex(registry, pointer, previous, scratch, environment);
      }
    }
    const promotionStarted = Boolean(job.promotion) && job.promotion.status !== "frozen";
    if (job.channel_manifest && Date.parse(job.channel_manifest.expires_at) <= Date.now()) throw releaseError("RELEASE_CHANNEL_EXPIRED");
    const { wrote } = await moveReleaseTags({ registry, tags, before: relevantTagValues(job.before, tags), after,
      save: (promotion) => save({ status: promotion.status === "promoted" ? "promotion_pending_readback" : promotion.status, promotion }) });
    await verifyTargetTags(environment, tags, after);
    await save({ status: "promoted", promoted_at: new Date().toISOString(),
      registry_permissions: { ...job.registry_permissions, tag_write: wrote || promotionStarted ? "checked" : "not_exercised_in_job" } });
    return job;
  }
  if (phase === "renew") {
    if (!job.channel_manifest || !job.promoted_at || job.rollback || options.authorize !== job.index_sha256) {
      throw releaseError("RELEASE_CHANNEL_RENEWAL_REQUIRED");
    }
    await renewPromotedRelease({ job, options, directory, environment, registry, scratch, save });
    return job;
  }
  if (!options.evidence) throw releaseError("RELEASE_DELIVERY_EVIDENCE_REQUIRED");
  if (job.mode === "online" && (!job.promoted_at || job.rollback)) throw releaseError("RELEASE_PROMOTION_REQUIRED");
  if (job.renewal_manifest) throw releaseError("RELEASE_TARGET_TAG_READBACK_PENDING");
  const evidence = verifyJourneyEvidence(await readReleaseJson(resolve(options.evidence)), job, "deliver");
  if (job.mode === "online") {
    const expected = promotionTargets(job, environment);
    const { launchers, manifest } = await userReadback(job, environment, scratch, { tags, expected });
    const commands = buildInstallCommands({ channel: job.channel, indexTag: job.index_tag, version: job.version,
      ca: environment.ca, launcherReceipt: { launcher_revision: job.launcher_revision, launchers } });
    if (options.pdf && options.png) {
      await buildDelivery({ version: job.version, output: join(directory, "delivery"),
        pdfPath: options.pdf, pngPath: options.png, profile: environment.updateProfile, launcherBase: job.launcher_base,
        launcherOriginalsDir: join(directory, "launcher-originals"), expectedLauncherRevision: job.launcher_revision,
        verifyRemote: true });
      await verifyTargetTags(environment, tags, expected);
    }
    if (manifest) assertUsableChannel(manifest, environment);
    await writeReleaseJson(join(directory, "delivery.json"), { version: job.version, channel: job.channel,
      index_tag: job.index_tag, environment_fingerprint: job.environment_fingerprint, launcher_revision: job.launcher_revision,
      release_summary: job.release_summary, previous_tags: job.before, remote_launchers: launchers, commands });
  } else {
    const { verifyOfflineDelivery } = await import("./release-private-offline.js");
    await verifyOfflineDelivery({ directory: join(directory, "offline"), publicKey: environment.publicKey, job });
  }
  await save({ status: "delivered", delivery_evidence: evidence, delivered_at: new Date().toISOString() });
  return job;
}

export async function runPrivateRelease(args, { readSource = sourceFacts, openRegistry = openReleaseRegistry } = {}) {
  const [phase, ...argv] = args;
  const { values: options, tokens } = parseArgs({ args: argv, tokens: true, options: Object.fromEntries([
    "mode", "env-file", "release-root", "candidate-directory", "launcher-originals", "launcher-build", "internal-config", "signer",
    "channel-signer", "channel-version", "sequence", "authorize", "evidence", "offline-inputs", "acceptance-inputs",
    "archive-directory", "pdf", "png", "windows-script-signer", "expected-index-tag",
  ].map((name) => [name, { type: "string" }])) });
  if (!stages.has(phase) || !options["release-root"] || new Set(tokens.map((token) => token.name)).size !== tokens.length) {
    throw releaseError("RELEASE_INPUT_INVALID");
  }
  const environment = readReleaseEnvironment({ envFile: options["env-file"], mode: options.mode });
  if (options["expected-index-tag"] !== undefined && environment.indexTag !== options["expected-index-tag"]) {
    throw releaseError("RELEASE_ENVIRONMENT_CHANGED");
  }
  const source = await readSource();
  const directory = await releaseDirectory(options["release-root"], phase === "preflight");
  return withReleaseWriterLock(environment.writeUrl, async () => {
    const scratch = await mkdtemp(join(directory, ".job-"));
    let registry;
    try {
      if (["preflight", "stage", "promote", "renew", "rollback"].includes(phase)) {
        registry = await openRegistry({ url: environment.writeUrl, ca: environment.ca, auth: await authorization(environment) });
      }
      const job = await runJob({ phase, options, environment, directory, source, registry, scratch });
      return { status: job.status, version: job.version, phase, channel: job.channel, index_tag: job.index_tag,
        environment_fingerprint: job.environment_fingerprint, ...(job.index_sha256 && { index_sha256: job.index_sha256 }),
        receipt: phase === "archive" ? "archive-receipt.json" : phase === "deliver" && job.mode === "online"
          ? "delivery.json" : "release-job.json" };
    } finally {
      await registry?.close();
      await rm(scratch, { recursive: true, force: true });
    }
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--help")) {
    process.stdout.write("Usage: node scripts/release-private.js <preflight|stage|verify|promote|deliver|renew|rollback|archive> --release-root <dir> --env-file <protected-file> [--mode online|offline]\n");
  } else {
    const phase = stages.has(process.argv[2]) ? process.argv[2] : "input";
    try {
      process.stdout.write(JSON.stringify(await runPrivateRelease(process.argv.slice(2))) + "\n");
    } catch (error) {
      process.stdout.write(JSON.stringify({ status: "failed", phase, code: error.code ?? "RELEASE_OPERATION_FAILED" }) + "\n");
      process.exitCode = 1;
    }
  }
}
