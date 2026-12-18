import { createPublicKey, KeyObject, verify } from "node:crypto";

import { compareVersions, parseStableVersion } from "../upgrade/policy.js";
import { ONLINE_RELEASE_INDEX_NAME } from "./online-index.js";

export const CHANNEL_PACKAGE = "@zymail-release/channel";
export const CHANNEL_MANIFEST_FILENAME = "release-channel.json";
export const CHANNEL_SIGNATURE_FILENAME = "release-channel.sig";
export const MAX_CHANNEL_MANIFEST_BYTES = 16 * 1024;
export const MAX_CHANNEL_PACKAGE_BYTES = 64 * 1024;
export const CHANNEL_SIGNATURE_BYTES = 64;
export const CHANNEL_LEASE_MS = 7 * 24 * 60 * 60 * 1000;
export const REGISTRY_TRANSPORT_HTTPS = "https-only";
export const REGISTRY_TRANSPORT_MANAGED_HTTP = "managed-http-readonly";
export const UPDATE_CHANNEL_TAGS = Object.freeze({
  development: Object.freeze(["dev", "latest"]),
  production: Object.freeze(["pilot", "stable"]),
});
export const CHANNEL_ID = /^[A-Za-z0-9._-]{1,64}$/u;
export const RELEASE_SHA256 = /^[a-f0-9]{64}$/u;

const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;
const FIELDS = [
  "schema_version", "key_id", "profile_id", "channel", "index_tag", "trust_epoch",
  "sequence", "issued_at", "expires_at", "min_app_version", "index",
];
const INDEX_FIELDS = ["name", "version", "bytes", "sha256"];

function channelError(message, code = "UPDATE_CHANNEL_INVALID") {
  return Object.assign(new Error(message), { code });
}

function hasExactFields(value, fields) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field));
}

export function isPositiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

export function isUpdateChannelTag(channel, tag) {
  return typeof channel === "string" && Object.hasOwn(UPDATE_CHANNEL_TAGS, channel)
    && UPDATE_CHANNEL_TAGS[channel].includes(tag);
}

export function channelUtcMillis(value) {
  if (typeof value !== "string" || !UTC.test(value)) return NaN;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return NaN;
  const canonical = value.replace(/(?:\.(\d{1,3}))?Z$/u, (_, digits = "") => "." + digits.padEnd(3, "0") + "Z");
  return new Date(ms).toISOString() === canonical ? ms : NaN;
}

export function validateChannelManifest(manifest) {
  if (!hasExactFields(manifest, FIELDS) || manifest.schema_version !== 1
      || typeof manifest.key_id !== "string" || !CHANNEL_ID.test(manifest.key_id)
      || typeof manifest.profile_id !== "string" || !CHANNEL_ID.test(manifest.profile_id)
      || !isUpdateChannelTag(manifest.channel, manifest.index_tag)
      || !isPositiveSafeInteger(manifest.trust_epoch) || !isPositiveSafeInteger(manifest.sequence)) {
    throw channelError("Release channel identity is invalid");
  }
  const issued = channelUtcMillis(manifest.issued_at);
  const expires = channelUtcMillis(manifest.expires_at);
  if (!Number.isFinite(issued) || !Number.isFinite(expires) || expires <= issued || expires - issued > CHANNEL_LEASE_MS) {
    throw channelError("Release channel lease is invalid");
  }
  const index = manifest.index;
  if (!hasExactFields(index, INDEX_FIELDS) || index.name !== ONLINE_RELEASE_INDEX_NAME
      || !isPositiveSafeInteger(index.bytes)
      || typeof index.sha256 !== "string" || !RELEASE_SHA256.test(index.sha256)) {
    throw channelError("Release channel index identity is invalid");
  }
  try {
    parseStableVersion(manifest.min_app_version);
    if (compareVersions(index.version, manifest.min_app_version) < 0) throw new Error();
  } catch {
    throw channelError("Release channel version or minimum version is invalid");
  }
  return manifest;
}

function parseManifest(bytes) {
  const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const manifest = JSON.parse(raw);
  // JSON.parse has already checked the grammar. Scan the valid tokens to
  // reject duplicate keys, including alternate escapes for the same key.
  const scopes = [];
  for (const token of raw.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}\[\]]/gsu)) {
    const value = token[0];
    if (value === "{") scopes.push(new Set());
    else if (value === "[") scopes.push(null);
    else if (value === "}" || value === "]") scopes.pop();
    else if (value.endsWith(":")) {
      const key = JSON.parse(value.slice(0, -1));
      const keys = scopes.at(-1);
      if (keys.has(key)) throw channelError("Release channel has duplicate JSON fields");
      keys.add(key);
    }
  }
  return manifest;
}

export function verifyChannelManifest({ json, signature, trustedKeys } = {}) {
  if (!(json instanceof Uint8Array) || json.byteLength < 1 || json.byteLength > MAX_CHANNEL_MANIFEST_BYTES
      || !(signature instanceof Uint8Array) || signature.byteLength !== CHANNEL_SIGNATURE_BYTES) {
    throw channelError("Release channel or signature length is invalid");
  }
  const bytes = Buffer.from(json);
  let manifest;
  try { manifest = parseManifest(bytes); }
  catch { throw channelError("Release channel must be strict UTF-8 JSON"); }

  const id = manifest?.key_id;
  if (typeof id !== "string" || !CHANNEL_ID.test(id)) throw channelError("Release channel key id is invalid");
  try {
    if (!trustedKeys || !Object.hasOwn(trustedKeys, id)) throw new Error();
    const configured = trustedKeys[id];
    const key = typeof configured === "string" ? createPublicKey(configured) : configured;
    if (!(key instanceof KeyObject) || key.type !== "public" || key.asymmetricKeyType !== "ed25519"
        || !verify(null, bytes, key, signature)) throw new Error();
  } catch {
    throw channelError("Release channel signature is not trusted", "UPDATE_CHANNEL_UNTRUSTED");
  }
  return validateChannelManifest(manifest);
}
