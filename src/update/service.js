import { lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { reportInstallProgress } from "../install/progress.js";
import { REGISTRY_TRANSPORT_MANAGED_HTTP, channelUtcMillis } from "../release/channel-manifest.js";
import { compareVersions } from "../upgrade/policy.js";
import { MAX_UPDATE_ARCHIVE_BYTES } from "./archive.js";
import { MAX_INDEX_PACKAGE_BYTES, readChannelManifestPackage, readReleaseIndexPackage, restoreReleaseRoot } from "./bundle.js";
import { acceptChannelManifest } from "./channel-state.js";
import { createUpdateCandidate } from "./check.js";
import { hasManagedHttpPolicy, managedHttpStatePath } from "./config.js";
import { createUpdateRegistry } from "./registry.js";

const error = (code, message) => Object.assign(new Error(message), { code });

function requireAuthorizedManifest(config, manifest, startedAt) {
  if (manifest.profile_id !== config.profileId || manifest.channel !== config.channel
      || manifest.index_tag !== config.indexTag || manifest.trust_epoch !== config.trustEpoch
      || manifest.sequence < config.minSequence || config.revokedKeyIds.includes(manifest.key_id)
      || config.revokedIndexSha256.includes(manifest.index.sha256)
      || compareVersions(manifest.index.version, config.minAppVersion) < 0
      || manifest.index.bytes > MAX_INDEX_PACKAGE_BYTES) {
    throw error("UPDATE_CHANNEL_UNTRUSTED", "The signed release channel does not meet administrator policy");
  }
  if (!Number.isFinite(startedAt) || startedAt < channelUtcMillis(manifest.issued_at)
      || startedAt >= Math.min(channelUtcMillis(manifest.expires_at), channelUtcMillis(config.trustNotAfter))) {
    throw error("UPDATE_CHANNEL_EXPIRED", "The signed release channel is outside its trusted time window");
  }
}

async function fetchReleaseIndex({ registry, config, signal, retainIn, onProgress, now = Date.now }) {
  const managedHttp = config.registryTransport === REGISTRY_TRANSPORT_MANAGED_HTTP;
  const startedAt = Number(now());
  const statePath = managedHttp ? managedHttpStatePath(config) : null;
  if (managedHttp && !hasManagedHttpPolicy(config)) {
    throw error("UPDATE_CHANNEL_UNTRUSTED", "Managed HTTP requires an administrator-controlled device policy");
  }
  if (managedHttp && !statePath) {
    throw error("UPDATE_CHANNEL_STATE_FAILED", "Release channel sequence state is unavailable");
  }
  if (managedHttp && (!Number.isFinite(startedAt) || startedAt >= channelUtcMillis(config.trustNotAfter))) {
    throw error("UPDATE_CHANNEL_EXPIRED", "Administrator trust for this release channel has expired");
  }
  const dir = retainIn ?? await mkdtemp(join(tmpdir(), "zymail-update-index-"));
  try {
    const destination = join(dir, "index.tgz");
    const download = { destination, maxBytes: MAX_INDEX_PACKAGE_BYTES, signal, ...(onProgress && { onProgress }) };
    let channelProof;
    let version;
    if (managedHttp) {
      const packagePath = join(dir, "channel.tgz");
      const packageVersion = await registry.downloadChannel({ destination: packagePath, signal });
      channelProof = await readChannelManifestPackage({
        packagePath, stagingDir: dir, trustedKeys: config.channelTrustedKeys, expectedVersion: packageVersion, signal,
      });
      const { manifest, manifestSha256 } = channelProof;
      requireAuthorizedManifest(config, manifest, startedAt);
      signal?.throwIfAborted();
      acceptChannelManifest(statePath, manifest, manifestSha256);
      const { name, sha256, bytes } = manifest.index;
      version = manifest.index.version;
      await registry.downloadPackage({ ...download, name, version, sha256, expectedBytes: bytes });
    } else {
      version = await registry.downloadIndex(download);
    }
    const signed = await readReleaseIndexPackage({
      packagePath: destination, stagingDir: dir, expectedVersion: version, signal,
      trustedKeys: config.trustedKeys, channel: config.channel, expectedArtifact: channelProof?.manifest.index,
    });
    if (!channelProof) return signed;
    if (config.revokedIndexSha256.includes(signed.indexSha256) || config.revokedKeyIds.includes(signed.index.key_id)) {
      throw error("UPDATE_CHANNEL_UNTRUSTED", "The signed release index is revoked by administrator policy");
    }
    // A concurrent read may have accepted a newer manifest during the index download.
    signal?.throwIfAborted();
    acceptChannelManifest(statePath, channelProof.manifest, channelProof.manifestSha256);
    return { ...signed, channelProof };
  } finally {
    if (!retainIn) await rm(dir, { recursive: true, force: true });
  }
}

export function discoverUpdateRelease({ config, signal, registry = createUpdateRegistry({ config }), now }) {
  return fetchReleaseIndex({ registry, config, signal, now });
}

function platformRole(platform) {
  if (platform === "win32") return "windows";
  if (platform === "darwin" || platform === "linux") return "macos_linux";
  throw error("UPDATE_PLATFORM_UNSUPPORTED", "No online release is available for this platform");
}

function requireNewerSource(source, index) {
  if (!source) return false;
  if (compareVersions(index.version, source.version) <= 0) {
    throw Object.assign(error("UPDATE_TARGET_CHANGED", "The selected release does not advance the installed version"), {
      reason: "no_newer_version",
      sourceVersion: source.version,
      targetVersion: index.version,
    });
  }
  // The target installer probes the actual database before choosing direct or
  // assisted migration. A version string alone is not a compatibility result.
}

async function trackDownload(onProgress, artifact, download, { version, resolveVersion } = {}) {
  if (!onProgress) return download();
  const report = (event) => reportInstallProgress(onProgress, { artifact, ...event });
  report({ phase: "metadata", ...(version && { version }) });
  let lastTotalBytes;
  let lastBytes = 0;
  const result = await download(({ receivedBytes, totalBytes }) => {
    lastBytes = receivedBytes;
    if (totalBytes !== undefined) lastTotalBytes = totalBytes;
    report({
      phase: "download",
      receivedBytes,
      ...(totalBytes !== undefined && { totalBytes }),
      ...(version && { version }),
    });
  });
  const finalVersion = resolveVersion ? resolveVersion(result) : version;
  const verifiedBytes = lastTotalBytes ?? (lastBytes > 0 ? lastBytes : undefined);
  report({
    phase: "verified",
    ...(finalVersion && { version: finalVersion }),
    ...(verifiedBytes !== undefined && { totalBytes: verifiedBytes }),
  });
  return result;
}

async function downloadArtifacts({ registry, index, archiveDir, role, signal, onProgress, onlyMissing = false }) {
  for (const [artifactRole, filename] of [["application", "application.tgz"], [role, "companion.tgz"]]) {
    const destination = join(archiveDir, filename);
    if (onlyMissing) {
      try { await lstat(destination); continue; }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    await trackDownload(onProgress, artifactRole, (onDownloadProgress) => {
      const artifact = index.artifacts[artifactRole];
      return registry.downloadPackage({
        name: artifact.name, version: artifact.version, destination, maxBytes: MAX_UPDATE_ARCHIVE_BYTES,
        expectedBytes: artifact.bytes, sha256: artifact.sha256, signal,
        ...(onDownloadProgress && { onProgress: onDownloadProgress }),
      });
    }, { version: index.version });
  }
}

function requireSameAuthorization(confirmed, { indexSha256, indexArchiveSha256, indexArchiveBytes }) {
  const index = confirmed.channelProof?.manifest.index;
  if (confirmed.indexSha256 !== indexSha256 || index?.sha256 !== indexArchiveSha256 || index?.bytes !== indexArchiveBytes) {
    throw error("UPDATE_TARGET_CHANGED", "The release selected for update has changed");
  }
}

async function stageRelease({
  config, stagingDir, signal, platform = process.platform, registry = createUpdateRegistry({ config }),
  retainProof = false, checkIndex, onProgress, onAuthorization, sourceVersion, now,
}) {
  const role = platformRole(platform);
  const archiveDir = await mkdtemp(join(stagingDir, "archives-"));
  let retained = false;
  try {
    const signed = await trackDownload(onProgress, "index", (onDownloadProgress) => fetchReleaseIndex({
      registry, config, signal, retainIn: archiveDir, onProgress: onDownloadProgress, now,
    }), { resolveVersion: (res) => res?.index?.version });
    checkIndex(signed);
    if (onAuthorization) {
      await onAuthorization({ signed, archiveDir });
      retained = true;
    }
    const targetVersion = signed.index.version;
    reportInstallProgress(onProgress, {
      stage: "target",
      version: targetVersion,
      ...(sourceVersion && { sourceVersion }),
    });
    await downloadArtifacts({ registry, index: signed.index, archiveDir, role, signal, onProgress });
    reportInstallProgress(onProgress, { stage: "restore", version: targetVersion });
    const confirmed = await fetchReleaseIndex({ registry, config, signal, now });
    requireSameAuthorization(confirmed, {
      indexSha256: signed.indexSha256, indexArchiveSha256: signed.channelProof?.manifest.index.sha256,
      indexArchiveBytes: signed.channelProof?.manifest.index.bytes,
    });
    const restored = await restoreReleaseRoot({
      index: signed.index, platform: role, stagingDir,
      applicationPath: join(archiveDir, "application.tgz"), companionPath: join(archiveDir, "companion.tgz"), signal,
    });
    retained ||= retainProof;
    return { ...restored, ...signed, ...(retained ? { archiveDir } : {}) };
  } finally {
    if (!retained) await rm(archiveDir, { recursive: true, force: true });
  }
}

export function prepareRelease({ candidate, activeIdentity, platform = process.platform, ...options }) {
  return stageRelease({
    ...options, platform, sourceVersion: activeIdentity?.version, checkIndex(signed) {
      const current = createUpdateCandidate({ ...signed, activeIdentity, platform });
      if (!current || current.candidate_id !== candidate?.candidate_id) {
        throw error("UPDATE_TARGET_CHANGED", "The release selected for update has changed");
      }
      requireNewerSource(activeIdentity, signed.index);
    }
  });
}

export async function prepareBootstrapRelease({ source, allowAlreadyCurrent = false, ...options }) {
  return stageRelease({
    ...options, sourceVersion: source?.version, checkIndex(signed) {
      const { index } = signed;
      if (allowAlreadyCurrent && source?.version === index.version) {
        const sha = index.artifacts.application.sha256;
        if (source.build_id !== index.build_id || ![sha, `sha256:${sha}`].includes(source.package_sha256)) {
          throw error("UPDATE_BUILD_CONFLICT", "The signed release conflicts with the installed build of the same version");
        }
        throw Object.assign(error("UPDATE_ALREADY_CURRENT", "The installed release matches the signed release"), { signed });
      }
      requireNewerSource(source, index);
    },
  });
}

/** Rebuild the exact originally selected release even after a channel tag moves. */
export async function restorePreparedRelease({
  config, stagingDir, archiveDir, target, indexSha256, signal, platform = process.platform,
  channelProof, proofConfig = config, legacyVerifiedProof = false, channel, completeDownloads = false, registry, onProgress, now,
}) {
  let proof;
  if (channelProof) {
    proof = await readChannelManifestPackage({
      packagePath: join(archiveDir, "channel.tgz"), stagingDir, trustedKeys: proofConfig.channelTrustedKeys,
      expectedVersion: channelProof.packageVersion, signal,
    });
    if (proof.manifestSha256 !== channelProof.manifestSha256 || proof.manifest.channel !== proofConfig.channel
      || proof.manifest.index.version !== target.version || proof.manifest.index.bytes > MAX_INDEX_PACKAGE_BYTES) {
      throw error("UPDATE_RETAINED_RELEASE_CONFLICT", "The retained release channel differs from the original update");
    }
  }
  if ((proofConfig?.registryTransport === REGISTRY_TRANSPORT_MANAGED_HTTP && !proof) || (legacyVerifiedProof && completeDownloads)) {
    throw error("UPDATE_RETAINED_RELEASE_CONFLICT", "The retained update requires its original release proof");
  }
  const role = platformRole(platform);
  if (completeDownloads) {
    registry ??= createUpdateRegistry({ config });
    const current = await fetchReleaseIndex({ config, registry, signal, now });
    requireSameAuthorization(current, {
      indexSha256, indexArchiveSha256: proof?.manifest.index.sha256, indexArchiveBytes: proof?.manifest.index.bytes,
    });
  }
  const signed = await readReleaseIndexPackage({
    packagePath: join(archiveDir, "index.tgz"), stagingDir, expectedVersion: target.version,
    trustedKeys: proofConfig?.trustedKeys, channel: legacyVerifiedProof ? channel ?? proofConfig?.channel : proofConfig?.channel, signal,
    expectedArtifact: proof?.manifest.index,
    ...(legacyVerifiedProof && { legacyVerifiedIndexSha256: indexSha256 }),
  });
  if (signed.indexSha256 !== indexSha256 || signed.index.build_id !== target.build_id
    || signed.index.artifacts.application.sha256 !== target.application_sha256) {
    throw error("UPDATE_RETAINED_RELEASE_CONFLICT", "The retained release does not match the original update");
  }
  if (completeDownloads) {
    await downloadArtifacts({ registry, index: signed.index, archiveDir, role, signal, onProgress, onlyMissing: true });
  }
  const restored = await restoreReleaseRoot({
    index: signed.index, platform: role, stagingDir,
    applicationPath: join(archiveDir, "application.tgz"), companionPath: join(archiveDir, "companion.tgz"), signal,
  });
  return { ...restored, ...signed, ...(proof && { channelProof: proof }), archiveDir };
}
