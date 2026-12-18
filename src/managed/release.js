import { createHash } from "node:crypto";
import { constants, createReadStream, realpathSync } from "node:fs";
import { copyFile, lstat, mkdir, readlink, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { OFFLINE_MANIFEST_ENTRY } from "../install/offline.js";
import { authenticateForgeClosure, verifyForgeClosure } from "../../scripts/lib/coremail-forge-closure.js";
import { readForgeTar } from "../../scripts/lib/coremail-forge-archive.js";
import { canonicalJson, measureFile, readBoundedFile, sha256 } from "../../scripts/lib/coremail-forge-common.js";
import { verifyInstalledForgeRuntime } from "../../scripts/lib/coremail-forge-runtime.js";
import { managedError } from "./lease.js";
import { trustedPath } from "./local-store.js";
import { exactObject, TARGET } from "./protocol.js";
import { readManagedJson } from "./trust.js";

const DOCUMENT_LIMIT = 1024 * 1024;
const COMPANION_LIMIT = 8 * 1024 * 1024;
const EVIDENCE_DIRECTORY = "activation-evidence";
const CLOSURE_FILE = "forge-closure.json";
const COMPANION_FILE = "managed-companion.tgz";
const RETAINED_BROWSER = "chromium.tgz";

const FORGE_TARGET = {
  "darwin-arm64": "macos-arm64", "linux-x64": "linux-x64", "linux-arm64": "linux-arm64", "win32-x64": "windows-x64",
  "win32-arm64": "windows-arm64-employee-web",
};

function expectedTarget() {
  const target = FORGE_TARGET[TARGET];
  if (!target) throw managedError("MANAGED_TARGET_MISMATCH", "Coremail has no managed Release profile for this platform");
  return target;
}

function expectedEvidence(trust) {
  return trust.releaseFixture ? "synthetic" : "native";
}

export function managedAppRoot(directory) {
  return join(directory, "node_modules", "zymail");
}

function bindingFailure() {
  return managedError("MANAGED_INSTALL_CHANGED", "The retained Coremail activation evidence does not match the prepared installation");
}

export async function verifyManagedNode(component, platformReceipt, signal) {
  try {
    const nodePath = realpathSync(process.execPath);
    const node = await measureFile(nodePath, component.artifact.bytes, { signal });
    if (node.bytes !== component.artifact.bytes || node.sha256 !== component.artifact.sha256
      || process.versions.node !== component.version || process.versions.sqlite !== platformReceipt.sqlite_version) throw new Error();
    return nodePath;
  } catch {
    signal?.throwIfAborted();
    throw managedError("MANAGED_NODE_MISMATCH", "Coremail must run under the exact Node and SQLite capability approved for this target");
  }
}

export function readManagedReleaseActivation({ receipt, directory, materialDirectory = directory }, trust) {
  const evidence = join(materialDirectory, EVIDENCE_DIRECTORY);
  if (!trustedPath(evidence, { directory: true, privateDirectory: true, missing: true })) {
    throw managedError("MANAGED_ACTIVATION_EVIDENCE_REQUIRED", "Coremail requires the prepared signed activation evidence");
  }
  try {
    const envelope = readManagedJson(join(evidence, CLOSURE_FILE), DOCUMENT_LIMIT);
    const { payload, closure_sha256 } = authenticateForgeClosure({
      envelope, publicKey: trust.releaseKey, expectedTarget: expectedTarget(), allowSynthetic: trust.releaseFixture,
    });
    const { runtime, platform_receipt } = payload.checked;
    if (payload.spec.evidence !== expectedEvidence(trust) || receipt.distribution_sha256 !== closure_sha256
      || payload.release.version !== receipt.version || receipt.runtime_sha256 !== runtime.offline.sha256
      || runtime.dsh_mail.version !== receipt.version || !runtime.managed) throw bindingFailure();
    const companionArchivePath = runtime.managed.source === "companion" ? join(evidence, COMPANION_FILE) : undefined;
    return { runtime, sourceRevision: payload.release.source_revision,
      node: payload.spec.components.node, chromium: payload.spec.components.chromium.artifact,
      platformReceipt: platform_receipt, companionArchivePath };
  } catch {
    throw bindingFailure();
  }
}

export async function verifyManagedReleaseActivation(install, trust, signal, { allowStandardMode = false } = {}) {
  const proof = readManagedReleaseActivation(install, trust);
  const nodePath = await verifyManagedNode(proof.node, proof.platformReceipt, signal);
  try {
    const roots = await verifyInstalledForgeRuntime({
      directory: install.directory, version: install.receipt.version,
      runtime: proof.runtime, companionArchivePath: proof.companionArchivePath, signal, allowStandardMode,
      manifestPath: install.materialDirectory && join(install.materialDirectory, OFFLINE_MANIFEST_ENTRY),
    });
    return { ...roots, nodePath };
  } catch {
    signal?.throwIfAborted();
    throw managedError("MANAGED_INSTALLED_RUNTIME_CHANGED", "The prepared Coremail or dsh-mail runtime files do not match the signed closure");
  }
}

export async function describeManagedReleaseMount(install, trust, signal) {
  const proof = readManagedReleaseActivation(install, trust);
  const zyMailRoot = managedAppRoot(install.directory);
  const nodePath = await verifyManagedNode(proof.node, proof.platformReceipt, signal);
  return {
    plugin_id: "dsh-mail", module_id: "dsh-coremail", version: install.receipt.version,
    entry: join(zyMailRoot, "src", "managed", "dsh-host.js"), zyMailRoot, nodePath,
    client_sha256: proof.runtime.dsh_mail.client_sha256,
  };
}

function officialAnchor(trust) {
  const anchor = readManagedJson(join(trust.directory, "official-index.json"));
  if (!exactObject(anchor, ["keyId", "publicKey", "channel"]) || typeof anchor.keyId !== "string"
    || typeof anchor.publicKey !== "string" || !["development", "production"].includes(anchor.channel)) {
    throw managedError("MANAGED_TRUST_INVALID", "Coremail requires the independently configured official release index trust anchor");
  }
  return anchor;
}

async function verifyBrowserFiles(directory, entries, scope) {
  for (const [relative, entry] of entries) {
    scope.check();
    const path = join(directory, relative);
    const info = await lstat(path);
    if (entry.link) {
      if (!info.isSymbolicLink() || await readlink(path) !== entry.link) throw new Error();
      continue;
    }
    const actual = await realpath(path);
    const windows = process.platform === "win32";
    if (!info.isFile() || info.size !== entry.bytes || (windows ? actual.toLowerCase() !== path.toLowerCase() : actual !== path)
      || (!windows && (info.mode & 0o777) !== entry.mode)) throw new Error();
    const digest = createHash("sha256");
    scope.check();
    for await (const chunk of createReadStream(path, { signal: scope.signal })) digest.update(chunk);
    if (digest.digest("hex") !== entry.sha256) throw new Error();
  }
}

export async function loadManagedRelease(materials, trust, scope, { retainBrowserArchive = false } = {}) {
  const target = expectedTarget();
  const officialTrust = officialAnchor(trust);
  let verified, envelope;
  try {
    envelope = readManagedJson(join(materials, CLOSURE_FILE), DOCUMENT_LIMIT);
    verified = await verifyForgeClosure({
      lock: readManagedJson(join(materials, "release.lock.json"), DOCUMENT_LIMIT),
      envelope, root: materials, publicKey: trust.releaseKey, officialTrust,
      expectedTarget: target, allowSynthetic: trust.releaseFixture,
      includeRuntimeBytes: true, signal: scope.signal,
    });
    if (verified.evidence !== expectedEvidence(trust)) throw new Error();
  } catch (error) {
    scope.check();
    const code = error?.code === "CLOSURE_TARGET_MISMATCH" ? "MANAGED_TARGET_MISMATCH" : "MANAGED_RELEASE_CLOSURE_REQUIRED";
    throw managedError(code, "Coremail requires the complete signed native closure for the locked Release and target");
  }
  const { offlineArchive, companionEntries, chromiumEntries, version, closure_sha256, runtime, platform_receipt, materials: parts } = verified;
  await verifyManagedNode(parts.node, platform_receipt, scope.signal);
  const closureBytes = Buffer.from(canonicalJson(envelope));
  const companion = runtime.managed.source === "companion" ? runtime.managed.artifact : null;
  let companionBytes = null;
  try {
    if (companion) {
      companionBytes = await readBoundedFile(join(materials, companion.file), COMPANION_LIMIT);
      if (companionBytes.length !== companion.bytes || sha256(companionBytes) !== companion.sha256) throw new Error();
    }
  } catch {
    throw managedError("MANAGED_PACKAGE_INVALID", "The verified Coremail managed companion changed before staging");
  }

  const browserArtifact = parts.chromium.artifact;
  return {
    version, offlineArchive, runtime_sha256: runtime.offline.sha256, distribution_sha256: closure_sha256,
    companionFiles: companionEntries ? [...companionEntries].map(([path, entry]) => ({
      path: `node_modules/zymail/${path}`, content: entry.content, mode: entry.mode,
    })) : [],
    async verifyExtras(directory, currentScope) {
      const evidence = join(directory, EVIDENCE_DIRECTORY);
      trustedPath(evidence, { directory: true, privateDirectory: true });
      if (!(await readBoundedFile(join(evidence, CLOSURE_FILE), DOCUMENT_LIMIT)).equals(closureBytes)
        || (companionBytes && !(await readBoundedFile(join(evidence, COMPANION_FILE), COMPANION_LIMIT)).equals(companionBytes))) {
        throw bindingFailure();
      }
      if (retainBrowserArchive) await verifyRetainedBrowser(evidence, browserArtifact, currentScope.signal);
      await verifyBrowserFiles(join(directory, "browser-cache"), chromiumEntries, currentScope);
    },
    async stageExtras(stage, currentScope) {
      const evidence = join(stage, EVIDENCE_DIRECTORY);
      await mkdir(evidence, { mode: 0o700 });
      await writeFile(join(evidence, CLOSURE_FILE), closureBytes, { flag: "wx", mode: 0o600, signal: currentScope.signal });
      if (companionBytes) {
        await writeFile(join(evidence, COMPANION_FILE), companionBytes, { flag: "wx", mode: 0o600, signal: currentScope.signal });
      }
      const original = join(materials, browserArtifact.file);
      const archive = retainBrowserArchive ? join(evidence, RETAINED_BROWSER) : original;
      if (retainBrowserArchive) await copyFile(original, archive, constants.COPYFILE_EXCL);
      try {
        await extractBrowser(archive, browserArtifact, join(stage, "browser-cache"), currentScope.signal);
      } catch {
        currentScope.check();
        throw managedError("MANAGED_PACKAGE_INVALID", "Coremail could not stage the verified Chromium archive");
      }
      currentScope.check();
    },
  };
}

async function verifyRetainedBrowser(evidence, artifact, signal) {
  const path = join(evidence, RETAINED_BROWSER);
  const actual = await measureFile(path, artifact.bytes, { signal });
  if (artifact.bytes !== actual.bytes || artifact.sha256 !== actual.sha256) throw bindingFailure();
  return path;
}

async function extractBrowser(path, artifact, destination, signal) {
  await mkdir(destination, { mode: 0o700 });
  await readForgeTar(path, {
    extractTo: destination, expected: artifact, allowLinks: true,
    compressedLimit: 900 * 1024 * 1024, expandedLimit: 2 * 1024 * 1024 * 1024, signal,
  });
}

export async function verifyPreparedSharedBrowser(installation, trust, directory, signal) {
  const { chromium } = readManagedReleaseActivation(installation, trust);
  const evidence = join(installation.directory, EVIDENCE_DIRECTORY);
  const archive = await verifyRetainedBrowser(evidence, chromium, signal);
  const entries = await readForgeTar(archive, {
    expected: chromium, allowLinks: true, compressedLimit: 900 * 1024 * 1024,
    expandedLimit: 2 * 1024 * 1024 * 1024, signal,
  });
  await verifyBrowserFiles(directory, entries, { signal, check: () => signal?.throwIfAborted() });
}

export async function installPreparedSharedBrowser(installation, trust, destination, signal) {
  const { chromium } = readManagedReleaseActivation(installation, trust);
  const path = join(installation.directory, EVIDENCE_DIRECTORY, RETAINED_BROWSER);
  trustedPath(path);
  await extractBrowser(path, chromium, destination, signal);
}
