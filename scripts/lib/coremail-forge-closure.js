import { createPrivateKey, createPublicKey, KeyObject, sign, verify } from "node:crypto";
import { lstat } from "node:fs/promises";
import {
  canonicalJson, CoremailForgeError, exactFields, GIT_REVISION, matches, requireCondition, SHA256, sha256, SPKI_PEM, VERSION,
} from "./coremail-forge-common.js";
import { releaseLockDigest, validateReleaseLock, verifyLockedReleaseFiles } from "./coremail-forge-lock.js";
import {
  inspectChromium, inspectDistribution, inspectNative, inspectNode, inspectTargetReceipt, isMaterial,
} from "./coremail-forge-components.js";
import { readForgeManagedCompanion, readForgeRuntimeBundle, targetIdentity, targetOriginals } from "./coremail-forge-runtime.js";

export { readForgeManagedCompanion, readForgeRuntimeBundle, TARGETS } from "./coremail-forge-runtime.js";

const CLOSURE_SCHEMA = "coremail-forge-closure-v1";
const TARGET_SCHEMA = "coremail-forge-target-v1";
const EVIDENCE = ["native", "synthetic"];
const ARCHITECTURES = ["x64", "arm64"];
const COMPONENTS = ["managed", "node", "chromium", "native"];
const SIGNATURE_CONTEXT = Buffer.from("Coremail Forge closure v1\0");

function defaultTargetSpec(target) {
  return { schema: TARGET_SCHEMA, target, evidence: "native",
    components: { managed: null, node: null, chromium: null, native: null },
    distribution: null, target_receipt: null };
}

export function validateTargetSpec(spec) {
  const invalid = "TARGET_SPEC_INVALID";
  requireCondition(exactFields(spec, ["schema", "target", "evidence", "components", "distribution", "target_receipt"])
    && spec.schema === TARGET_SCHEMA && EVIDENCE.includes(spec.evidence) && exactFields(spec.components, COMPONENTS)
    && [spec.distribution, spec.target_receipt].every((material) => material === null || isMaterial(material)), invalid);
  targetIdentity(spec.target);
  const { managed, node, chromium, native } = spec.components;
  requireCondition(managed === null || (exactFields(managed, ["artifact", "source_revision"]) && isMaterial(managed.artifact)
    && matches(managed.source_revision, GIT_REVISION)), invalid);
  requireCondition(node === null || (exactFields(node, ["artifact", "version", "architecture", "source_sha256", "delivery"])
    && isMaterial(node.artifact) && matches(node.version, VERSION) && ARCHITECTURES.includes(node.architecture)
    && matches(node.source_sha256, SHA256) && ["bundled", "forge-preflight"].includes(node.delivery)), invalid);
  requireCondition(chromium === null || (exactFields(chromium, ["artifact", "version", "architecture", "source_sha256"])
    && isMaterial(chromium.artifact) && matches(chromium.version, /^[0-9]{1,6}(?:\.[0-9]{1,6}){3}$/)
    && ARCHITECTURES.includes(chromium.architecture) && matches(chromium.source_sha256, SHA256)), invalid);
  requireCondition(native === null || (exactFields(native, ["artifact", "source_sha256"]) && isMaterial(native.artifact)
    && matches(native.source_sha256, SHA256)), invalid);
  const materials = [managed?.artifact, node?.artifact, chromium?.artifact, native?.artifact, spec.distribution, spec.target_receipt]
    .filter(Boolean).map(({ file }) => file.toLowerCase());
  requireCondition(materials.length === new Set(materials).size, invalid);
  return spec;
}

async function audit({ lock, spec, root, officialTrust, targetOnly = false, signal }) {
  validateReleaseLock(lock);
  validateTargetSpec(spec);
  requireCondition((await lstat(root)).isDirectory(), "MATERIALS_DIRECTORY_INVALID");
  const originalNames = new Set(lock.assets.map(({ name }) => name.toLowerCase()));
  const newMaterials = [...Object.values(spec.components).map((component) => component?.artifact), spec.distribution, spec.target_receipt];
  requireCondition(newMaterials.every((material) => !material || !originalNames.has(material.file.toLowerCase())),
    "TARGET_MATERIAL_OVERLAPS_ORIGINAL");
  const issues = [];
  async function check(component, fallback, operation) {
    signal?.throwIfAborted();
    try { return await operation(); }
    catch (error) {
      signal?.throwIfAborted();
      issues.push({ component, code: error instanceof CoremailForgeError ? error.code : fallback });
      return null;
    }
  }
  await check("original_assets", "ORIGINAL_ASSETS_INVALID", () => {
    const names = targetOnly ? Object.values(targetOriginals(lock, spec.target).assets).map(({ name }) => name) : undefined;
    return verifyLockedReleaseFiles(lock, root, { names });
  });
  const inspected = await check("runtime", "OFFLINE_RUNTIME_INVALID", () => readForgeRuntimeBundle({
    lock, target: spec.target, root, officialTrust, signal,
  }));
  const runtime = inspected?.runtime ?? null;
  if (inspected) issues.push(...inspected.issues);
  let companionEntries = null;
  if (spec.components.managed && runtime) {
    const companion = await check("managed", "MANAGED_COMPANION_INVALID", () => readForgeManagedCompanion({
      lock, target: spec.target, root, material: spec.components.managed, runtime, offlineEntries: inspected.offlineEntries, signal,
    }));
    if (companion) {
      runtime.managed = { ...companion.managed, source: "companion", artifact: spec.components.managed.artifact };
      companionEntries = companion.companionEntries;
    }
  } else if (runtime?.managed) {
    runtime.managed = { ...runtime.managed, source: "offline_runtime" };
  } else if (!issues.some(({ component }) => component === "managed")) {
    issues.push({ component: "managed", code: "MANAGED_ENTRY_MISSING" });
  }
  await check("node", "NODE_MATERIAL_INVALID", () => inspectNode({ root, spec, runtime }));
  const chromium = await check("chromium", "CHROMIUM_MATERIAL_INVALID", () => inspectChromium({
    root, lock, spec, runtime, browsers: inspected?.browsers, signal,
  }));
  const native = await check("native_dependencies", "NATIVE_DEPENDENCIES_INVALID", () => inspectNative({ root, spec }));
  const artifacts = {
    coremail: runtime?.offline.sha256 ?? null, "dsh-mail": runtime?.dsh_mail?.sha256 ?? null,
    node: spec.components.node?.artifact.sha256 ?? null, chromium: spec.components.chromium?.artifact.sha256 ?? null,
    native: spec.components.native?.artifact.sha256 ?? null,
    managed: spec.components.managed?.artifact.sha256 ?? runtime?.managed?.sha256 ?? null,
  };
  const distribution = await check("distribution", "DISTRIBUTION_EVIDENCE_INVALID", () => inspectDistribution({
    root, spec, lock, artifacts,
  }));
  const platformReceipt = await check("target_receipt", "TARGET_RECEIPT_INVALID", () => inspectTargetReceipt({
    root, spec, lock, runtime, artifacts, chromium: chromium?.facts,
  }));
  const binding = {
    repository_id: lock.repository_id, release_id: lock.release_id, version: lock.version, tag: lock.tag,
    source_revision: lock.source_revision, lock_sha256: releaseLockDigest(lock),
  };
  const checked = { runtime, chromium: chromium?.facts ?? null, native, distribution, platform_receipt: platformReceipt };
  return {
    receipt: {
      schema: "coremail-forge-audit-v1", status: issues.length ? "blocked" : "ready-to-sign", target: spec.target,
      track: targetIdentity(spec.target).track, evidence: spec.evidence, ...binding, ...checked, issues,
    },
    payload: { schema: "coremail-forge-closure-payload-v1", release: binding, spec, checked },
    offlineArchive: inspected?.offlineArchive, companionEntries, chromiumEntries: chromium?.entries,
  };
}

export async function auditForgeTarget({ lock, spec, target, root, officialTrust, signal }) {
  const { receipt } = await audit({ lock, spec: spec ?? defaultTargetSpec(target), root, officialTrust, signal });
  return receipt;
}

function signingKey(value, type) {
  const code = type === "public" ? "CLOSURE_TRUST_ANCHOR_INVALID" : "CLOSURE_SIGNING_KEY_INVALID";
  try {
    const supplied = Buffer.isBuffer(value) && type === "public" ? value.toString("ascii") : value;
    requireCondition(type !== "public" || supplied instanceof KeyObject || matches(supplied, SPKI_PEM), code);
    const key = supplied instanceof KeyObject ? supplied : type === "public" ? createPublicKey(supplied) : createPrivateKey(supplied);
    requireCondition(key.asymmetricKeyType === "ed25519" && key.type === type, code);
    return key;
  } catch {
    throw new CoremailForgeError(code);
  }
}

function keyFingerprint(key) {
  return sha256(key.export({ type: "spki", format: "der" }));
}

function signedBytes(payload) {
  return Buffer.concat([SIGNATURE_CONTEXT, Buffer.from(canonicalJson(payload), "utf8")]);
}

function checkEvidence(spec, allowSynthetic) {
  requireCondition(allowSynthetic === true || spec.evidence === "native", "CLOSURE_SYNTHETIC_NOT_ALLOWED");
}

export async function signForgeClosure({ lock, spec, root, privateKey, publicKey, officialTrust, allowSynthetic, signal }) {
  validateTargetSpec(spec);
  checkEvidence(spec, allowSynthetic);
  const trusted = signingKey(publicKey, "public");
  const signer = signingKey(privateKey, "private");
  requireCondition(keyFingerprint(createPublicKey(signer)) === keyFingerprint(trusted), "CLOSURE_SIGNING_KEY_MISMATCH");
  const { receipt, payload } = await audit({ lock, spec, root, officialTrust, signal });
  requireCondition(receipt.status === "ready-to-sign", "CLOSURE_NOT_READY");
  const signature = sign(null, signedBytes(payload), signer);
  return {
    schema: CLOSURE_SCHEMA, algorithm: "ed25519", key_id: keyFingerprint(trusted), payload,
    signature: signature.toString("base64"),
  };
}

/** Authenticate the retained envelope before using any staged runtime identity. */
export function authenticateForgeClosure({ envelope, publicKey, expectedTarget, allowSynthetic }) {
  targetIdentity(expectedTarget);
  requireCondition(exactFields(envelope, ["schema", "algorithm", "key_id", "payload", "signature"])
    && envelope.schema === CLOSURE_SCHEMA && envelope.algorithm === "ed25519"
    && matches(envelope.key_id, SHA256) && matches(envelope.signature, /^[A-Za-z0-9+/]{86}==$/), "CLOSURE_ENVELOPE_INVALID");
  const trusted = signingKey(publicKey, "public");
  const signature = Buffer.from(envelope.signature, "base64");
  requireCondition(envelope.key_id === keyFingerprint(trusted) && signature.toString("base64") === envelope.signature
    && exactFields(envelope.payload, ["schema", "release", "spec", "checked"])
    && verify(null, signedBytes(envelope.payload), trusted, signature), "CLOSURE_SIGNATURE_UNTRUSTED");
  const { spec } = envelope.payload;
  requireCondition(envelope.payload.schema === "coremail-forge-closure-payload-v1", "CLOSURE_ENVELOPE_INVALID");
  validateTargetSpec(spec);
  requireCondition(spec.target === expectedTarget, "CLOSURE_TARGET_MISMATCH");
  checkEvidence(spec, allowSynthetic);
  const distribution = envelope.payload.checked?.distribution ?? {};
  requireCondition(spec.evidence === "synthetic"
    || !Object.values(distribution).some((item) => item?.authorization === "local-test-only"), "DISTRIBUTION_EVIDENCE_INVALID");
  return { payload: envelope.payload, closure_sha256: sha256(canonicalJson(envelope)) };
}

export async function verifyForgeClosure({
  lock, envelope, root, publicKey, officialTrust, expectedTarget, allowSynthetic, includeRuntimeBytes, signal,
}) {
  const { payload, closure_sha256 } = authenticateForgeClosure({ envelope, publicKey, expectedTarget, allowSynthetic });
  const { spec } = payload;
  requireCondition(releaseLockDigest(lock) === envelope.payload.release?.lock_sha256, "CLOSURE_LOCK_MISMATCH");
  const checked = await audit({ lock, spec, root, officialTrust, targetOnly: true, signal });
  requireCondition(checked.receipt.status === "ready-to-sign"
    && canonicalJson(checked.payload) === canonicalJson(envelope.payload), "CLOSURE_CONTENT_MISMATCH");
  return {
    schema: "coremail-forge-verification-v1", status: "verified", target: spec.target, track: checked.receipt.track,
    evidence: spec.evidence, release_id: lock.release_id, version: lock.version, lock_sha256: releaseLockDigest(lock),
    closure_sha256, runtime: checked.payload.checked.runtime,
    materials: spec.components, platform_receipt: checked.payload.checked.platform_receipt,
    ...(includeRuntimeBytes ? { offlineArchive: checked.offlineArchive, companionEntries: checked.companionEntries,
      chromiumEntries: checked.chromiumEntries } : {}),
  };
}
