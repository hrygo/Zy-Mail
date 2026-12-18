import { open } from "node:fs/promises";
import { join } from "node:path";
import { readForgeTar } from "./coremail-forge-archive.js";
import { canonicalJson, exactFields, matches, measureFile, positiveInteger, readBoundedFile,
  requireCondition, safeName, SHA256, sha256, VERSION } from "./coremail-forge-common.js";
import { checkArchiveManifest, decodeMetadata, SQLITE_MINIMUM, targetIdentity } from "./coremail-forge-runtime.js";

const ARCH = ["x64", "arm64"];
const BROWSER_ROLES = {
  chromium: "chromium", "chromium-headless-shell": "chromium_headless_shell", ffmpeg: "ffmpeg",
};
const ROLE_NAMES = ["chromium", "coremail", "dsh-mail", "managed", "native", "node"];
const BROWSER_RELEASE = /^(?:0|[1-9][0-9]{0,5})(?:\.(?:0|[1-9][0-9]{0,5})){3}$/;
const MAC_BROWSER_EXECUTABLE = /^(.+\.app\/Contents)\/MacOS\/(?:Chromium|Google Chrome for Testing)$/i;
const SIGNING_LICENSE = /^[A-Za-z0-9][A-Za-z0-9 +.()-]{0,119}$/;
const LINUX_PACKAGE_VERSION = /^(?=.{1,128}$)(?:[0-9]+:)?[0-9][A-Za-z0-9.+~-]*$/u;
const RECEIPT_SCHEMA = "coremail-forge-platform-receipt-v1";

function compareVersion(left, right) {
  const first = left.split(".").map(Number);
  const second = right.split(".").map(Number);
  for (let index = 0; index < first.length; index += 1) {
    if (first[index] !== second[index]) return first[index] - second[index];
  }
  return 0;
}

export function isMaterial(value) {
  return exactFields(value, ["file", "bytes", "sha256"]) && safeName(value.file)
    && positiveInteger(value.bytes) && matches(value.sha256, SHA256);
}

export async function verifyMaterial(root, material) {
  requireCondition(isMaterial(material), "TARGET_MATERIAL_INVALID");
  const actual = await measureFile(join(root, material.file), material.bytes);
  requireCondition(actual.bytes === material.bytes && actual.sha256 === material.sha256, "TARGET_MATERIAL_CHANGED");
}

async function materialJson(root, material) {
  requireCondition(isMaterial(material), "TARGET_MATERIAL_INVALID");
  const bytes = await readBoundedFile(join(root, material.file));
  requireCondition(bytes.length === material.bytes && sha256(bytes) === material.sha256, "TARGET_MATERIAL_CHANGED");
  return decodeMetadata(bytes);
}

export function compatibleArchitecture(target, arch) {
  return targetIdentity(target).arch === arch || (target === "windows-arm64-employee-web" && arch === "x64");
}

function binaryMatches(bytes, platform, arch) {
  const x64 = arch === "x64";
  if (bytes.length < 64) return false;
  if (platform === "linux") {
    return bytes.subarray(0, 6).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1]))
      && bytes.readUInt16LE(18) === (x64 ? 62 : 183);
  }
  if (platform === "win32") {
    const offset = bytes.readUInt32LE(60);
    return bytes[0] === 0x4d && bytes[1] === 0x5a && offset + 6 <= bytes.length
      && bytes.readUInt32LE(offset) === 0x4550 && bytes.readUInt16LE(offset + 4) === (x64 ? 0x8664 : 0xaa64);
  }
  const cpu = x64 ? 0x01000007 : 0x0100000c;
  if (bytes.readUInt32LE(0) === 0xfeedfacf) return bytes.readUInt32LE(4) === cpu;
  const magic = bytes.readUInt32BE(0);
  if (magic !== 0xcafebabe && magic !== 0xcafebabf) return false;
  const n = bytes.readUInt32BE(4);
  const recordLength = magic === 0xcafebabe ? 20 : 32;
  if (n > (bytes.length - 8) / recordLength) return false;
  for (let index = 0; index < n; index += 1) {
    if (bytes.readUInt32BE(8 + index * recordLength) === cpu) return true;
  }
  return false;
}

export async function inspectNode({ root, spec, runtime }) {
  const node = spec.components.node;
  requireCondition(node, "NODE_MATERIAL_MISSING");
  const { platform } = targetIdentity(spec.target);
  requireCondition(compatibleArchitecture(spec.target, node.architecture)
    && matches(node.version, VERSION) && compareVersion(node.version, runtime?.node_minimum ?? "22.16.0") >= 0
    && compareVersion(node.version, runtime?.dsh_mail?.node_minimum ?? "22.16.0") >= 0
    && (node.delivery === "bundled"
      || (node.version.startsWith("24.") && compareVersion(node.version, "24.11.0") >= 0)), "NODE_VERSION_OR_TARGET_MISMATCH");
  await verifyMaterial(root, node.artifact);
  if (spec.evidence === "native") {
    const fd = await open(join(root, node.artifact.file), "r");
    try {
      const buffer = Buffer.alloc(4096);
      const { bytesRead } = await fd.read(buffer, 0, buffer.length, 0);
      requireCondition(binaryMatches(buffer.subarray(0, bytesRead), platform, node.architecture), "NODE_BINARY_TARGET_MISMATCH");
    } finally {
      await fd.close();
    }
  }
}

const browserExecutable = (path) => /\/(?:chrome(?:\.exe)?|Chromium|Google Chrome for Testing|chrome-headless-shell(?:\.exe)?|headless_shell(?:\.exe)?|ffmpeg(?:-[a-z0-9]+)?(?:\.exe)?)$/i.test(path);

export async function inspectChromium({ root, spec, lock, runtime, browsers, signal }) {
  const chromium = spec.components.chromium;
  requireCondition(chromium, "CHROMIUM_MATERIAL_MISSING");
  const { platform } = targetIdentity(spec.target);
  requireCondition(compatibleArchitecture(spec.target, chromium.architecture) && matches(chromium.version, BROWSER_RELEASE),
    "CHROMIUM_TARGET_MISMATCH");
  const manifestPath = "chromium-manifest.json";
  const entries = await readForgeTar(join(root, chromium.artifact.file), {
    compressedLimit: 900 * 1024 * 1024, expandedLimit: 2 * 1024 * 1024 * 1024, allowLinks: true, signal,
    retain: (path) => path === manifestPath ? 2 * 1024 * 1024 : browserExecutable(path) ? 4096 : 0,
    expected: chromium.artifact,
  });
  const manifest = decodeMetadata(entries.get(manifestPath)?.content);
  requireCondition(runtime && browsers && manifest?.schema === 1 && manifest?.product === "zymail-chromium"
    && manifest.version === lock.version && manifest.playwright_version === runtime.playwright_version
    && manifest.platform === platform && manifest.arch === chromium.architecture
    && Array.isArray(manifest.directories) && manifest.directories.length === 3
    && exactFields(manifest.revisions, Object.keys(BROWSER_ROLES)), "CHROMIUM_VERSION_OR_TARGET_MISMATCH");
  checkArchiveManifest(entries, manifest.files, manifestPath, "CHROMIUM_MANIFEST_MISMATCH");
  const allowedDirs = new Set();
  for (const [name, prefix] of Object.entries(BROWSER_ROLES)) {
    const browser = browsers.find((entry) => entry.name === name);
    const revision = manifest.revisions[name];
    requireCondition(matches(revision, /^[0-9]{1,12}$/) && browser
      && [browser.revision, ...Object.values(browser.revisionOverrides ?? {})].includes(revision)
      && (name !== "chromium" || browser.browserVersion === chromium.version), "CHROMIUM_REVISION_MISMATCH");
    const directory = `${prefix}-${revision}`;
    allowedDirs.add(directory);
    requireCondition(manifest.directories.includes(directory) && entries.has(`${directory}/INSTALLATION_COMPLETE`),
      "CHROMIUM_INCOMPLETE");
    const binaries = [...entries].filter(([path, entry]) => path.startsWith(`${directory}/`)
      && browserExecutable(path) && entry.bytes > 0);
    requireCondition(binaries.length > 0, "CHROMIUM_INCOMPLETE");
    if (spec.evidence !== "native") continue;
    const targetBinaries = binaries.filter(([, { content }]) => binaryMatches(content, platform, chromium.architecture));
    requireCondition(targetBinaries.length > 0, "CHROMIUM_BINARY_TARGET_MISMATCH");
    if (platform === "darwin" && name === "chromium") {
      const bundles = targetBinaries.map(([path]) => MAC_BROWSER_EXECUTABLE.exec(path)?.[1]).filter(Boolean);
      requireCondition(bundles.length > 0 && bundles.every((contents) =>
        entries.get(`${contents}/_CodeSignature/CodeResources`)?.bytes > 0), "CHROMIUM_CODE_RESOURCES_MISSING");
    }
  }
  let total = 0;
  for (const [path, entry] of entries) {
    if (path === manifestPath) continue;
    requireCondition(allowedDirs.has(path.split("/")[0]), "CHROMIUM_MANIFEST_MISMATCH");
    total += entry.bytes ?? 0;
  }
  requireCondition(total === manifest.total_bytes && entries.size === manifest.file_count + 1, "CHROMIUM_MANIFEST_MISMATCH");
  return { facts: { version: chromium.version, playwright_version: runtime.playwright_version, revisions: manifest.revisions }, entries };
}

export async function inspectNative({ root, spec }) {
  const native = spec.components.native;
  requireCondition(native, "NATIVE_DEPENDENCIES_MISSING");
  const inventory = await materialJson(root, native.artifact);
  requireCondition(exactFields(inventory, ["schema", "target", "dependencies"])
    && inventory.schema === "coremail-forge-native-v1" && inventory.target === spec.target
    && Array.isArray(inventory.dependencies) && inventory.dependencies.length <= 1000
    && (spec.evidence !== "native" || inventory.dependencies.length > 0), "NATIVE_DEPENDENCIES_INVALID");
  const linuxTarget = targetIdentity(spec.target).platform === "linux";
  const names = new Set();
  for (const dependency of inventory.dependencies) {
    const fields = ["name", "version", "delivery", "architecture"];
    if (dependency?.delivery === "bundled") fields.push("artifact");
    requireCondition(exactFields(dependency, fields) && safeName(dependency.name)
      && (safeName(dependency.version) || (linuxTarget && matches(dependency.version, LINUX_PACKAGE_VERSION)))
      && !names.has(dependency.name.toLowerCase()) && compatibleArchitecture(spec.target, dependency.architecture)
      && ["target-system", "bundled"].includes(dependency.delivery), "NATIVE_DEPENDENCIES_INVALID");
    names.add(dependency.name.toLowerCase());
    if (dependency.delivery === "bundled") await verifyMaterial(root, dependency.artifact);
  }
  return { count: inventory.dependencies.length };
}

export async function inspectDistribution({ root, spec, lock, artifacts }) {
  requireCondition(spec.distribution, "DISTRIBUTION_EVIDENCE_MISSING");
  const doc = await materialJson(root, spec.distribution);
  requireCondition(exactFields(doc, ["schema", "release_id", "target", "items"])
    && doc.schema === "coremail-forge-distribution-v1" && doc.release_id === lock.release_id
    && doc.target === spec.target && Array.isArray(doc.items) && doc.items.length === ROLE_NAMES.length,
  "DISTRIBUTION_EVIDENCE_INVALID");
  const sources = {
    coremail: `git:${lock.source_revision}`,
    "dsh-mail": `git:${lock.source_revision}`,
    managed: `git:${spec.components.managed?.source_revision ?? lock.source_revision}`,
    ...Object.fromEntries(["node", "chromium", "native"].map((role) => [role, `sha256:${spec.components[role]?.source_sha256}`])),
  };
  const authorizations = ["enterprise-redistribution-approved"];
  if (spec.evidence === "synthetic") authorizations.push("local-test-only");
  const licenses = {};
  for (const item of doc.items) {
    requireCondition(exactFields(item, ["role", "sha256", "source", "license", "authorization", "notice"])
      && ROLE_NAMES.includes(item.role) && !Object.hasOwn(licenses, item.role)
      && item.sha256 === artifacts[item.role] && matches(item.sha256, SHA256) && item.source === sources[item.role]
      && matches(item.license, SIGNING_LICENSE) && authorizations.includes(item.authorization),
    "DISTRIBUTION_EVIDENCE_INVALID");
    await verifyMaterial(root, item.notice);
    licenses[item.role] = { license: item.license, source: item.source, authorization: item.authorization, notice: item.notice };
  }
  return licenses;
}

function expectedChromiumVersion(spec, chromium) {
  // Playwright 1.60.0 revision 1223 reports a different patch version on Linux arm64.
  if (spec.target === "linux-arm64" && chromium?.version === "148.0.7778.96"
    && chromium.playwright_version === "1.60.0" && chromium.revisions.chromium === "1223"
    && chromium.revisions["chromium-headless-shell"] === "1223") return "148.0.7778.0";
  return spec.components.chromium?.version;
}

export async function inspectTargetReceipt({ root, spec, lock, runtime, artifacts, chromium }) {
  requireCondition(spec.target_receipt, "TARGET_RECEIPT_MISSING");
  const doc = await materialJson(root, spec.target_receipt);
  const native = spec.evidence === "native";
  const chromiumCheck = native && spec.target === "macos-arm64" ? "launch-and-codesign-ok" : "launch-ok";
  const fields = ["schema", "evidence", "release_id", "target", "version", "platform_sha256",
    "artifacts", "node_version", "sqlite_version", "node_sqlite", "chromium", "native", "offline_prepare", "dsh_host_version",
    "dsh", "execution"];
  if (native) fields.push("chromium_version");
  requireCondition(exactFields(doc, fields)
    && doc.schema === RECEIPT_SCHEMA && doc.evidence === spec.evidence
    && doc.release_id === lock.release_id && doc.target === spec.target && doc.version === lock.version
    && doc.platform_sha256 === runtime?.assets.platform.sha256 && canonicalJson(doc.artifacts) === canonicalJson(artifacts)
    && ROLE_NAMES.every((role) => matches(artifacts[role], SHA256))
    && doc.node_version === spec.components.node?.version && matches(doc.sqlite_version, VERSION)
    && compareVersion(doc.sqlite_version, runtime?.sqlite_minimum ?? SQLITE_MINIMUM) >= 0
    && doc.node_sqlite === "memory-round-trip" && doc.chromium === chromiumCheck && doc.native === "verified"
    && (!native || (matches(doc.chromium_version, BROWSER_RELEASE)
      && doc.chromium_version === expectedChromiumVersion(spec, chromium)))
    && doc.offline_prepare === "verified" && doc.dsh_host_version === "0.2.2-rc.5" && doc.dsh === "managed-lifecycle-ok"
    && exactFields(doc.execution, ["node", "chromium", "dsh"])
    && doc.execution.node === spec.components.node?.architecture && doc.execution.chromium === spec.components.chromium?.architecture
    && Object.values(doc.execution).every((arch) => ARCH.includes(arch) && compatibleArchitecture(spec.target, arch)),
  "TARGET_RECEIPT_MISMATCH");
  return {
    sqlite_version: doc.sqlite_version, node_version: doc.node_version, dsh_host_version: doc.dsh_host_version,
    execution: doc.execution,
    ...(native ? { chromium_version: doc.chromium_version } : {}),
  };
}
