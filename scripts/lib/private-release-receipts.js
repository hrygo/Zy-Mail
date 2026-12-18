import { createHash, verify } from "node:crypto";
import { lstat, mkdtemp, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { REGISTRY_TRANSPORT_HTTPS } from "../../src/release/channel-manifest.js";

export const releaseError = (code) => Object.assign(new Error(code), { code });
export const sha256 = (value) => createHash("sha256").update(value).digest("hex");

export async function readReleaseJson(path, { optional = false } = {}) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size < 1 || info.size > 1024 * 1024) throw releaseError("RELEASE_RECEIPT_INVALID");
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (optional && error.code === "ENOENT") return null;
    throw releaseError("RELEASE_RECEIPT_INVALID");
  }
}

export async function writeReleaseJson(path, value) {
  const tmp = await mkdtemp(join(dirname(path), ".receipt-"));
  const staged = join(tmp, "receipt.json");
  try {
    const file = await open(staged, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify(value, null, 2) + "\n", "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(staged, path);
    if (process.platform !== "win32") {
      const parent = await open(dirname(path), "r");
      try { await parent.sync(); }
      finally { await parent.close(); }
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

export function environmentSnapshot(environment, revision) {
  const { mode, channel, indexTag, registryTransport, writeUrl, readUrl, publishAuth, readMode, keyId, publicKey,
    ca, launcherBase, updateProfile, httpTrust, profileId } = environment;
  return {
    mode, channel, index_tag: indexTag, registry_transport: registryTransport,
    write_source_sha256: sha256(writeUrl), read_source_sha256: readUrl && sha256(readUrl),
    publish_auth: publishAuth, read_mode: readMode, key_id: keyId, profile_id: profileId, public_key_sha256: sha256(publicKey),
    ca_sha256: ca && sha256(ca), launcher_base_sha256: launcherBase && sha256(launcherBase),
    launcher_revision: revision, runtime_profile_sha256: updateProfile && sha256(JSON.stringify(updateProfile)),
    http_trust_sha256: httpTrust && sha256(JSON.stringify(httpTrust)),
  };
}

export function signReleaseBytes(sign, bytes, publicKey) {
  const signature = sign(bytes);
  if (!Buffer.isBuffer(signature) || signature.length !== 64 || !verify(null, bytes, publicKey, signature)) {
    throw releaseError("RELEASE_SIGNER_KEY_MISMATCH");
  }
  return signature;
}

export function hasMarketplaceDelivery(registryTransport, indexTag) {
  return registryTransport === REGISTRY_TRANSPORT_HTTPS && ["latest", "stable"].includes(indexTag);
}

export function verifyJourneyEvidence(evidence, job, stage) {
  if (evidence?.schema_version !== 1 || evidence.stage !== stage
    || evidence.environment_fingerprint !== job.environment_fingerprint || evidence.version !== job.version
    || evidence.source_revision !== job.source_revision || evidence.build_id !== job.build_id
    || evidence.launcher_revision !== job.launcher_revision || evidence.index_sha256 !== job.index_sha256
    || !isDeepStrictEqual(evidence.artifacts, job.artifacts)
    || (stage === "verify" && job.mode === "online" && evidence.candidate_authorization_sha256 !== job.candidate_authorization_sha256)
    || (job.channel_manifest && !isDeepStrictEqual(evidence.channel_manifest, job.channel_manifest))
    || (job.offline_manifest_sha256 && evidence.offline_manifest_sha256 !== job.offline_manifest_sha256)) {
    throw releaseError("RELEASE_EVIDENCE_MISMATCH");
  }
  const online = job.mode === "online";
  const scenarios = stage === "deliver"
    ? (online ? ["command"] : ["software_center"])
    : ["fresh", "upgrade", "resume", "migration"];
  if (online && (stage === "deliver" ? hasMarketplaceDelivery(job.registry_transport, job.index_tag)
    : job.registry_transport === REGISTRY_TRANSPORT_HTTPS)) scenarios.push("marketplace");
  if (!online && stage === "verify") scenarios.push("offline_plugin");
  for (const platform of ["windows", "macos", "linux"]) {
    const row = evidence.platforms?.[platform];
    if (row?.ordinary_user !== true || row.actual_version !== job.version || row.node_sqlite !== true
      || row.chromium_started !== true || row.service_ready !== true || row.webui_healthy !== true
      || scenarios.some((name) => row.scenarios?.[name] !== "passed")
      || (job.mode === "offline" && (row.update_policy_enabled !== false || row.registry_blocked !== true))) {
      throw releaseError("RELEASE_NATIVE_EVIDENCE_REQUIRED");
    }
  }
  if (job.mode === "online" && evidence.target_network_readback !== true) {
    throw releaseError("RELEASE_USER_READBACK_REQUIRED");
  }
  return evidence;
}

export async function readTagValues(registry, tags) {
  const values = {};
  for (const { name, tag } of tags) values[name + "@" + tag] = await registry.readTag(name, tag);
  return values;
}

// A failed npm response does not prove whether the server applied a mutation.
// Persist intent before the first write and reconcile against the repository.
export async function moveReleaseTags({ registry, tags, before, after, save, status = "promoted" }) {
  const value = await readTagValues(registry, tags);
  if (isDeepStrictEqual(value, after)) {
    await save({ status, before, after, observed: value });
    return { wrote: false };
  }
  if (!isDeepStrictEqual(value, before)) {
    await save({ status: "frozen", before, after, observed: value });
    throw releaseError("RELEASE_TAGS_CHANGED");
  }
  await save({ status: "writing", before, after, observed: value });
  try {
    for (const { name, tag } of tags) {
      const key = name + "@" + tag;
      if (before[key] === after[key]) continue;
      if (await registry.readTag(name, tag) !== before[key]) throw releaseError("RELEASE_TAGS_CHANGED");
      try {
        await registry.setTag(name, tag, after[key]);
      } catch (error) {
        if (await registry.readTag(name, tag) !== after[key]) throw error;
      }
      if (await registry.readTag(name, tag) !== after[key]) throw releaseError("RELEASE_TAG_READBACK_FAILED");
      value[key] = after[key];
      await save({ status: "writing", before, after, observed: value });
    }
    const readback = await readTagValues(registry, tags);
    if (!isDeepStrictEqual(readback, after)) throw releaseError("RELEASE_TAG_READBACK_FAILED");
    await save({ status, before, after, observed: readback });
  } catch (error) {
    const observed = await readTagValues(registry, tags).catch(() => null);
    const settled = observed && isDeepStrictEqual(observed, after);
    await save({ status: settled ? status : observed && !isDeepStrictEqual(observed, before) ? "frozen" : "pending_readback",
      before, after, observed });
    if (!settled) throw error;
  }
  return { wrote: true };
}
