import { createPublicKey, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

import { channelUtcMillis, isUpdateChannelTag } from "../src/release/channel-manifest.js";
import { parseStableVersion } from "../src/upgrade/policy.js";
import { parseBundledUpdateProfile } from "../src/update/config.js";

const DEFAULT_DIRECTORY = fileURLToPath(new URL("../config/update/", import.meta.url));
const ENV_FIELDS = new Set([
  "REGISTRY_URL", "INDEX_TAG", "KEY_ID", "PUBLIC_KEY", "CA_CERTIFICATE",
  "CREDENTIAL_ACCOUNT", "DEPENDENCY_REGISTRY_URL", "CHROMIUM_MIRROR_URL", "NODE_MIRROR_URL", "PROXY",
  "PUBLISH_REGISTRY_URL", "REGISTRY_TRANSPORT", "PUBLISH_AUTH", "REGISTRY_READ_MODE", "LAUNCHER_BASE_URL",
  "RELEASE_CHANNEL", "PROFILE_ID", "CHANNEL_KEY_ID", "CHANNEL_PUBLIC_KEY", "TRUST_EPOCH",
  "MIN_SEQUENCE", "MIN_APP_VERSION", "TRUST_NOT_AFTER",
]);
const CERTIFICATE = /-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+?-----END CERTIFICATE-----/gu;

function invalid(file, field) {
  throw Object.assign(new Error(`Invalid release update configuration in ${file} (${field})`),
    { code: "UPDATE_CONFIG_INVALID" });
}

function readEnv(path, optional = false) {
  const file = basename(path);
  let bytes;
  try { bytes = readFileSync(path); }
  catch (error) {
    if (optional && error.code === "ENOENT") return {};
    invalid(file, "unreadable file");
  }
  if (bytes.length > 32 * 1024) invalid(file, "file size");
  const fields = parseEnv(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (Object.keys(fields).some((name) => !ENV_FIELDS.has(name))) invalid(file, "unsupported fields");
  if (fields.CREDENTIAL_ACCOUNT) invalid(file, "CREDENTIAL_ACCOUNT requires device policy");
  return fields;
}

function publicCertificate(value, file) {
  if (!value) return null;
  const matches = value.match(CERTIFICATE);
  if (!matches || value.replace(CERTIFICATE, "").trim() !== "") invalid(file, "CA_CERTIFICATE");
  try {
    for (const pem of matches) new X509Certificate(pem);
  } catch {
    invalid(file, "CA_CERTIFICATE");
  }
  return matches.join("\n") + "\n";
}

export function nodeMirrorOrigin(value, registryUrl) {
  if (!value) return null;
  const url = URL.parse(value);
  const registry = URL.parse(registryUrl);
  if (url?.protocol !== "https:" || !registry || (registry.protocol === "https:" && url.origin !== registry.origin) || url.username || url.password
      || url.search || url.hash || !/^\/[A-Za-z0-9._/-]*$/u.test(url.pathname)) {
    invalid("release update profile", "NODE_MIRROR_URL");
  }
  return url.origin + url.pathname.replace(/\/+$/u, "");
}

function candidate(file, channel, fields) {
  const ca = publicCertificate(fields.CA_CERTIFICATE, file);
  const profile = {
    schema_version: 1,
    channel,
    index_tag: fields.INDEX_TAG,
    registry_url: fields.REGISTRY_URL,
    trusted_keys: { [fields.KEY_ID ?? ""]: fields.PUBLIC_KEY },
    custom_ca: ca !== null && fields.REGISTRY_TRANSPORT !== "managed-http-readonly",
    credential: null,
    dependency_registry_url: fields.DEPENDENCY_REGISTRY_URL || null,
    chromium_mirror_url: fields.CHROMIUM_MIRROR_URL || null,
    proxy: fields.PROXY || null,
    ...(fields.REGISTRY_TRANSPORT === "managed-http-readonly" && {
      registry_transport: fields.REGISTRY_TRANSPORT, profile_id: fields.PROFILE_ID,
    }),
  };
  parseBundledUpdateProfile(profile);
  const nodeMirrorUrl = nodeMirrorOrigin(fields.NODE_MIRROR_URL, profile.registry_url);
  return { profile, ca, nodeMirrorUrl };
}

function releaseChannel(fields, file) {
  const channel = fields.RELEASE_CHANNEL || (["dev", "latest"].includes(fields.INDEX_TAG) ? "development" : "production");
  if (!isUpdateChannelTag(channel, fields.INDEX_TAG)) invalid(file, "RELEASE_CHANNEL or INDEX_TAG");
  return channel;
}

function endpoint(value, file, field, protocols) {
  const url = URL.parse(value);
  if (!url || !protocols.includes(url.protocol) || url.username || url.password || url.search || url.hash
    || /[\s\\%]/u.test(value) || !/^https?:\/\/[^/]+(?:\/[A-Za-z0-9._~/-]*)?$/u.test(value)
    || /(?:^|\/)\.{1,2}(?:\/|$)/u.test(value)) invalid(file, field);
  return url.href.replace(/\/*$/u, "/");
}

function signerKey(value, file, field) {
  try {
    if (!value?.startsWith("-----BEGIN PUBLIC KEY-----")) invalid(file, field);
    const key = createPublicKey(value);
    if (key.asymmetricKeyType !== "ed25519") invalid(file, field);
    return key.export({ type: "spki", format: "pem" });
  } catch {
    invalid(file, field);
  }
}

/** Resolve public release inputs without inheriting values from process.env. */
export function readReleaseUpdateProfile(directory = DEFAULT_DIRECTORY, { envFile } = {}) {
  if (envFile !== undefined) {
    const fields = readEnv(resolve(envFile));
    const file = basename(envFile);
    return candidate(file, releaseChannel(fields, file), fields);
  }
  const enterpriseFile = ".env.enterprise";
  const enterprise = readEnv(join(directory, enterpriseFile), true);
  if (enterprise.REGISTRY_URL) return candidate(enterpriseFile, "production", enterprise);
  if (Object.entries(enterprise).some(([name, value]) => value &&
    (name !== "INDEX_TAG" || !["stable", "pilot"].includes(value)))) invalid(enterpriseFile, "REGISTRY_URL");
  const publicFile = ".env.megacube-latest.example";
  const fields = readEnv(join(directory, publicFile));
  if (fields.INDEX_TAG !== "latest" || releaseChannel(fields, publicFile) !== "development") {
    invalid(publicFile, "public default channel");
  }
  return candidate(publicFile, "development", fields);
}

export function readReleaseEnvironment({ envFile, mode = "online", directory = DEFAULT_DIRECTORY } = {}) {
  if (!["online", "offline"].includes(mode)) invalid("release environment", "mode");
  if (!envFile) invalid("release environment", "explicit --env-file");
  const path = resolve(envFile);
  const file = basename(path);
  const fields = readEnv(path);
  const channel = releaseChannel(fields, file);
  const indexTag = fields.INDEX_TAG;
  if (mode === "offline" && channel !== "production") invalid(file, "offline channel");
  const registryTransport = fields.REGISTRY_TRANSPORT || "https-only";
  if (!["https-only", "managed-http-readonly"].includes(registryTransport)
    || (registryTransport !== "https-only" && channel !== "production")) invalid(file, "REGISTRY_TRANSPORT");
  const updateProfile = mode === "online" ? candidate(file, channel, fields) : null;
  const readUrl = mode === "online"
    ? endpoint(fields.REGISTRY_URL, file, "REGISTRY_URL", [registryTransport === "https-only" ? "https:" : "http:"])
    : null;
  const writeUrl = endpoint(fields.PUBLISH_REGISTRY_URL || readUrl, file, "PUBLISH_REGISTRY_URL",
    channel === "production" ? ["https:", "http:"] : ["https:"]);
  const publishAuth = fields.PUBLISH_AUTH || (channel === "development" ? "megacube" : "basic");
  const readMode = fields.REGISTRY_READ_MODE || "anonymous";
  if (!["megacube", "basic", "none"].includes(publishAuth)
    || (publishAuth === "megacube" && channel !== "development")) invalid(file, "PUBLISH_AUTH");
  if (!["anonymous", "managed-credential"].includes(readMode)
    || (registryTransport === "managed-http-readonly" && readMode !== "anonymous")) invalid(file, "REGISTRY_READ_MODE");
  const keyId = fields.KEY_ID;
  if (!/^[A-Za-z0-9._-]{1,64}$/u.test(keyId ?? "")) invalid(file, "KEY_ID");
  const publicKey = signerKey(fields.PUBLIC_KEY, file, "PUBLIC_KEY");
  const profileId = fields.PROFILE_ID || keyId;
  if (!/^[A-Za-z0-9._-]{1,64}$/u.test(profileId)) invalid(file, "PROFILE_ID");
  const ca = publicCertificate(fields.CA_CERTIFICATE, file);
  const launcherBase = fields.LAUNCHER_BASE_URL
    ? endpoint(fields.LAUNCHER_BASE_URL, file, "LAUNCHER_BASE_URL", ["https:"]).replace(/\/$/u, "")
    : null;
  let httpTrust = null;
  if (registryTransport === "managed-http-readonly" && mode === "online") {
    const httpKey = signerKey(fields.CHANNEL_PUBLIC_KEY, file, "CHANNEL_PUBLIC_KEY");
    const integers = [fields.TRUST_EPOCH, fields.MIN_SEQUENCE];
    if (!fields.PROFILE_ID || !/^[A-Za-z0-9._-]{1,64}$/u.test(fields.CHANNEL_KEY_ID ?? "") || httpKey === publicKey
      || integers.some((value) => !/^[1-9]\d*$/u.test(value) || !Number.isSafeInteger(Number(value)))
      || !Number.isFinite(channelUtcMillis(fields.TRUST_NOT_AFTER))) invalid(file, "HTTP channel trust");
    try { parseStableVersion(fields.MIN_APP_VERSION); }
    catch { invalid(file, "MIN_APP_VERSION"); }
    httpTrust = { profileId, keyId: fields.CHANNEL_KEY_ID, publicKey: httpKey,
      epoch: Number(integers[0]), minSequence: Number(integers[1]), minVersion: fields.MIN_APP_VERSION, notAfter: fields.TRUST_NOT_AFTER };
  }
  return { mode, channel, indexTag, readUrl, writeUrl, publishAuth, readMode, registryTransport, keyId, publicKey,
    ca, launcherBase, updateProfile, httpTrust, profileId };
}
