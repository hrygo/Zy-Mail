import { verify } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { CHANNEL_PACKAGE, MAX_CHANNEL_PACKAGE_BYTES, channelUtcMillis } from "../../src/release/channel-manifest.js";
import { ONLINE_RELEASE_INDEX_NAME } from "../../src/release/online-index.js";
import { parseStableVersion } from "../../src/upgrade/policy.js";
import { MAX_INDEX_PACKAGE_BYTES } from "../../src/update/bundle.js";
import { RELEASE_PACKAGES } from "./release-registry.js";
import { releaseError, sha256 } from "./private-release-receipts.js";

const JSON_FILE = "candidate-authorization.json";
const SIG_FILE = "candidate-authorization.sig";
const LEASE_MS = 24 * 60 * 60 * 1000;
const HASH = /^[a-f0-9]{64}$/u;

export async function writeCandidateAuthorization({ directory, job, environment, sign, now = Date.now() }) {
  const expires = Math.min(now + LEASE_MS, job.channel_manifest ? channelUtcMillis(job.channel_manifest.expires_at) : Infinity);
  if (expires <= now) throw releaseError("RELEASE_CHANNEL_EXPIRED");
  const candidate = {
    schema_version: 1, purpose: "isolated-acceptance",
    environment_fingerprint: job.environment_fingerprint,
    key_id: environment.keyId, registry_url: environment.readUrl,
    channel: job.channel, index_tag: job.index_tag, launcher_revision: job.launcher_revision,
    artifacts: job.artifacts, index_sha256: job.index_sha256,
    ...(job.channel_manifest && { channel_manifest: job.channel_manifest }),
    issued_at: new Date(now).toISOString(), expires_at: new Date(expires).toISOString(),
  };
  const bytes = Buffer.from(JSON.stringify(candidate, null, 2) + "\n");
  const digest = sha256(bytes);
  const proofs = join(directory, "candidate-authorizations");
  await mkdir(proofs, { mode: 0o700 }).catch((error) => { if (error.code !== "EEXIST") throw error; });
  if (!(await lstat(proofs)).isDirectory()) throw releaseError("RELEASE_CANDIDATE_AUTHORIZATION_INVALID");
  const temp = await mkdtemp(join(proofs, ".grant-"));
  try {
    await writeFile(join(temp, SIG_FILE), sign(bytes), { mode: 0o600, flag: "wx" });
    await writeFile(join(temp, JSON_FILE), bytes, { mode: 0o600, flag: "wx" });
    await rename(temp, join(proofs, digest));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  return digest;
}

function archiveFact(value, name, limit) {
  if (value?.name !== name || !HASH.test(value.sha256) || !Number.isSafeInteger(value.bytes) || value.bytes < 1 || value.bytes > limit) {
    throw releaseError("RELEASE_CANDIDATE_AUTHORIZATION_INVALID");
  }
  parseStableVersion(value.version);
}

export async function readCandidateAuthorization({ directory, job, environment, exported = false, now = Date.now() }) {
  if (!HASH.test(job.candidate_authorization_sha256 ?? "")) throw releaseError("RELEASE_CANDIDATE_AUTHORIZATION_REQUIRED");
  const grant = exported ? directory : join(directory, "candidate-authorizations", job.candidate_authorization_sha256);
  const json = join(grant, JSON_FILE);
  const sig = join(grant, SIG_FILE);
  const [jsonInfo, sigInfo] = await Promise.all([lstat(json), lstat(sig)]);
  if (!jsonInfo.isFile() || jsonInfo.size < 1 || jsonInfo.size > 16 * 1024 || !sigInfo.isFile() || sigInfo.size !== 64) {
    throw releaseError("RELEASE_CANDIDATE_AUTHORIZATION_INVALID");
  }
  const [bytes, signature] = await Promise.all([readFile(json), readFile(sig)]);
  if (!verify(null, bytes, environment.publicKey, signature) || sha256(bytes) !== job.candidate_authorization_sha256) {
    throw releaseError("RELEASE_CANDIDATE_AUTHORIZATION_UNTRUSTED");
  }
  const candidate = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  const issued = channelUtcMillis(candidate.issued_at);
  const expires = channelUtcMillis(candidate.expires_at);
  archiveFact(candidate.artifacts?.at(-1), ONLINE_RELEASE_INDEX_NAME, MAX_INDEX_PACKAGE_BYTES);
  if (candidate.channel_manifest) archiveFact(candidate.channel_manifest, CHANNEL_PACKAGE, MAX_CHANNEL_PACKAGE_BYTES);
  if (candidate.schema_version !== 1 || candidate.purpose !== "isolated-acceptance" || candidate.key_id !== environment.keyId
    || candidate.environment_fingerprint !== job.environment_fingerprint || candidate.registry_url !== environment.readUrl
    || candidate.channel !== environment.channel || candidate.index_tag !== environment.indexTag
    || candidate.launcher_revision !== job.launcher_revision || candidate.index_sha256 !== job.index_sha256
    || !isDeepStrictEqual(candidate.artifacts, job.artifacts)
    || !RELEASE_PACKAGES.every((name, index) => candidate.artifacts[index]?.name === name)
    || !isDeepStrictEqual(candidate.channel_manifest ?? null, job.channel_manifest)
    || !Number.isFinite(now) || !(now >= issued && now < expires) || expires - issued > LEASE_MS) {
    throw releaseError("RELEASE_CANDIDATE_AUTHORIZATION_MISMATCH");
  }
  return candidate;
}
