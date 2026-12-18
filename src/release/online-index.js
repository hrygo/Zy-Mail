import { createPublicKey, KeyObject, verify } from "node:crypto";
import { compareVersions } from "../upgrade/policy.js";

export const ONLINE_RELEASE_INDEX_NAME = "@zymail-release/index";
export const ONLINE_RELEASE_ARTIFACT_NAMES = Object.freeze({
  application: "zymail",
  macos_linux: "@zymail-release/install-unix",
  windows: "@zymail-release/install-windows",
});
export const MAX_RELEASE_INDEX_BYTES = 64 * 1024;
export const RELEASE_INDEX_SIGNATURE_BYTES = 64;

const CHANNELS = ["development", "production"];
const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/;
const BUILD_ID = /^sha256:[0-9a-f]{32}$/;
const SOURCE_REVISION = /^[0-9a-f]{7,64}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const ISSUED_AT = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const NON_TEXT = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/;
const PUBLIC_PEM = /^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----(?:\r?\n)?$/;
const INDEX_FIELDS = [
  "schema_version", "key_id", "channel", "issued_at", "version", "build_id", "source_revision",
  "minimum_source_version", "source_range", "artifacts", "release_summary",
];
const ARTIFACT_FIELDS = ["name", "version", "bytes", "sha256"];
const PLATFORM_ARTIFACT_FIELDS = [...ARTIFACT_FIELDS, "release_manifest_sha256"];

function invalid(message) {
  throw Object.assign(new Error(message), { code: "UPDATE_INDEX_INVALID" });
}

function untrusted(message) {
  throw Object.assign(new Error(message), { code: "UPDATE_INDEX_UNTRUSTED" });
}

function matches(value, pattern) {
  return typeof value === "string" && pattern.test(value);
}

function hasExactFields(value, fields) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === fields.length
    && fields.every((field) => Object.hasOwn(value, field));
}

function isIssuedAt(value) {
  if (!matches(value, ISSUED_AT)) return false;
  const day = value.slice(0, 10);
  const date = new Date(`${day}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(day);
}

function validateVersionRange({ version, minimum_source_version: minimum, source_range: range }) {
  let comparison;
  try {
    comparison = compareVersions(minimum, version);
  } catch {
    invalid("Release index requires stable version numbers");
  }
  if (comparison > 0 || range !== `>=${minimum} <${version}`) {
    invalid("Release index has an inconsistent upgrade range");
  }
}

function validateArtifact(artifact, role, version) {
  const platform = role !== "application";
  if (!hasExactFields(artifact, platform ? PLATFORM_ARTIFACT_FIELDS : ARTIFACT_FIELDS)
      || artifact.name !== ONLINE_RELEASE_ARTIFACT_NAMES[role] || artifact.version !== version
      || !Number.isSafeInteger(artifact.bytes) || artifact.bytes <= 0
      || !matches(artifact.sha256, SHA256)
      || (platform && !matches(artifact.release_manifest_sha256, SHA256))) {
    invalid(`Release index artifact ${role} is invalid`);
  }
}

// Keep the standalone bootstrap independent of npm dependencies. The public
// schema describes the same shape. This validator also checks related fields.
export function validateReleaseIndex(index) {
  if (!hasExactFields(index, INDEX_FIELDS) || index.schema_version !== 1
      || !matches(index.key_id, KEY_ID) || !CHANNELS.includes(index.channel)
      || !isIssuedAt(index.issued_at) || !matches(index.build_id, BUILD_ID)
      || !matches(index.source_revision, SOURCE_REVISION)) {
    invalid("Release index metadata is invalid");
  }
  validateVersionRange(index);

  const artifacts = Object.keys(ONLINE_RELEASE_ARTIFACT_NAMES);
  if (!hasExactFields(index.artifacts, artifacts)) invalid("Release index artifact roles are invalid");
  for (const role of artifacts) validateArtifact(index.artifacts[role], role, index.version);

  const summary = index.release_summary;
  if (typeof summary !== "string" || summary.length > 8192 || !summary.trim()
      || !summary.isWellFormed() || NON_TEXT.test(summary) || [...summary].length > 4096) {
    invalid("Release index summary must be plain text of at most 4096 characters");
  }
  return index;
}

function indexPublicKey(trustedKeys, keyId) {
  if (!trustedKeys || !Object.hasOwn(trustedKeys, keyId)) {
    untrusted("Release index signing key is not trusted");
  }
  let key = trustedKeys[keyId];
  if (matches(key, PUBLIC_PEM)) {
    try {
      key = createPublicKey(key);
    } catch {
      untrusted("Release index signing key is invalid");
    }
  }
  if (!(key instanceof KeyObject) || key.type !== "public" || key.asymmetricKeyType !== "ed25519") {
    untrusted("Release index requires an Ed25519 public key");
  }
  return key;
}

export function verifyReleaseIndex({ json, signature, trustedKeys, channel } = {}) {
  if (!(json instanceof Uint8Array) || json.byteLength === 0 || json.byteLength > MAX_RELEASE_INDEX_BYTES
      || !(signature instanceof Uint8Array) || signature.byteLength !== RELEASE_INDEX_SIGNATURE_BYTES) {
    invalid("Release index or signature has an invalid byte length");
  }

  const bytes = Buffer.from(json);
  let index;
  try {
    index = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    invalid("Release index must be valid UTF-8 JSON");
  }
  // Read the key id to select a configured key, then authenticate the original
  // bytes before validating or using any release fields.
  if (!matches(index?.key_id, KEY_ID)) invalid("Release index signing key id is invalid");
  const publicKey = indexPublicKey(trustedKeys, index.key_id);
  if (!verify(null, bytes, publicKey, signature)) untrusted("Release index signature is invalid");

  validateReleaseIndex(index);
  if (index.channel !== channel) untrusted("Release index is for a different channel");
  return index;
}
