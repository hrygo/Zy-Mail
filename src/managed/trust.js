import { createPublicKey, verify } from "node:crypto";
import { join, resolve } from "node:path";
import { validateRecipientPolicyDocument } from "../policy/recipient-policy.js";
import { validateProductProfileDocument } from "../product-profile.js";
import { hash, managedError } from "./lease.js";
import { readManagedFile, trustedPath } from "./local-store.js";
import { exactObject, matches, pathInput, SHA256 } from "./protocol.js";

export const PROFILE_SCHEMA = "coremail-managed-profile-v1";
export const FIXTURE_SCHEMA = "coremail-managed-fixture-package-v1";
export const PROFILE_FILE = "enterprise-profile.json";
export const POLICY_FILE = "recipient-policy.json";
export { readManagedFile };

function canonical(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonical);
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}

export function signingBytes(payload) {
  return Buffer.from(`Coremail managed signed document\n${JSON.stringify(canonical(payload))}`, "utf8");
}

export function readManagedJson(path, limit) {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readManagedFile(path, limit)));
  } catch (error) {
    if (error?.code?.startsWith("MANAGED_")) throw error;
    throw managedError("MANAGED_PACKAGE_INVALID", "A Coremail material is not valid JSON");
  }
}

export function readTrust(env) {
  if (!pathInput(env.COREMAIL_MANAGED_TRUST_DIR)) {
    throw managedError("MANAGED_TRUST_INVALID", "Coremail requires separately configured release and enterprise trust anchors");
  }
  const directory = resolve(env.COREMAIL_MANAGED_TRUST_DIR);
  const fixture = env.COREMAIL_MANAGED_FIXTURE === "1";
  const releaseFixture = env.COREMAIL_MANAGED_FIXTURE === "release";
  try {
    trustedPath(directory, { directory: true });
    const releaseKey = createPublicKey(readManagedFile(join(directory, "release.pem")));
    const enterpriseKey = createPublicKey(readManagedFile(join(directory, "enterprise.pem")));
    if (releaseKey.asymmetricKeyType !== "ed25519" || enterpriseKey.asymmetricKeyType !== "ed25519"
      || releaseKey.equals(enterpriseKey)) throw new Error();
    const fixtureCaPath = join(directory, "probe-ca.pem");
    const ca = (fixture || releaseFixture) && trustedPath(fixtureCaPath, { missing: true }) ? readManagedFile(fixtureCaPath) : undefined;
    return { releaseKey, enterpriseKey, fixture, releaseFixture, ca, directory };
  } catch {
    throw managedError("MANAGED_TRUST_INVALID", "Coremail release and enterprise trust anchors must be distinct Ed25519 public keys");
  }
}

export function verifyManagedDocument(envelope, schema, key, code) {
  const signature = envelope?.signature;
  if (exactObject(envelope, ["payload", "signature"]) && envelope.payload?.schema === schema
    && typeof signature === "string" && /^[A-Za-z0-9+/]{86}==$/u.test(signature)) {
    const decoded = Buffer.from(signature, "base64");
    if (decoded.toString("base64") === signature && verify(null, signingBytes(envelope.payload), key, decoded)) {
      return envelope.payload;
    }
  }
  throw managedError(code, "Coremail signed material failed its independent trust check");
}

function safeHttps(url) {
  if (typeof url !== "string" || url.length > 2048) throw new Error();
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error();
  return parsed;
}

function legacyProbeExpectation(profile) {
  if (!Object.hasOwn(profile, "expected_json")) return undefined;
  const expected = profile.expected_json;
  if (!expected || typeof expected !== "object" || Array.isArray(expected)) throw new Error();
  const fields = Object.entries(expected);
  if (fields.length < 1 || fields.length > 8 || fields.some(([key, value]) => !/^[a-z][a-z0-9_]{0,63}$/iu.test(key)
    || typeof value !== "string" || value.length < 1 || value.length > 128)) throw new Error();
  return expected;
}

export function checkEnterpriseProfile(envelope, policyBytes, trust) {
  const profile = verifyManagedDocument(envelope, PROFILE_SCHEMA, trust.enterpriseKey, "MANAGED_PROFILE_UNTRUSTED");
  try {
    const fields = ["schema", "probe_url", "product_profile", "policy_sha256"];
    if (Object.hasOwn(profile, "expected_json")) fields.push("expected_json");
    if (!exactObject(profile, fields)
      || !matches(SHA256, profile.policy_sha256) || profile.policy_sha256 !== hash(policyBytes)) throw new Error();
    const policy = validateRecipientPolicyDocument(JSON.parse(policyBytes.toString("utf8")));
    if (policy.expires_at && Date.parse(policy.expires_at) <= Date.now()) throw new Error();
    const product = validateProductProfileDocument(profile.product_profile);
    const probe = safeHttps(profile.probe_url);
    // The signed probe and actual product profile share exactly the approved HTTPS origin.
    if (probe.origin !== safeHttps(product.webmail_url).origin || probe.origin !== safeHttps(product.coremail_api_base).origin) throw new Error();
    if ((trust.fixture || trust.releaseFixture) && probe.hostname !== "127.0.0.1") throw new Error();
    const expected = legacyProbeExpectation(profile);
    return { probe, expected, product, policy_sha256: profile.policy_sha256, profile_sha256: hash(signingBytes(profile)) };
  } catch {
    throw managedError("MANAGED_PROFILE_INVALID", "Coremail profile, probe origin or policy binding is invalid");
  }
}
