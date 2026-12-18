/**
 * Offline runtime bundles: format, tamper resistance and the payload-install
 * branch that never invokes npm.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { gunzipSync, gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  OFFLINE_MANIFEST_ENTRY,
  OFFLINE_POLICY_DEFAULT_FILES,
  OFFLINE_REQUIRED_FILES,
  createOfflineBundle,
  decodeOfflineArchive,
  encodeOfflineArchive,
  installOfflinePackage,
  safeOfflinePath,
  verifyOfflineArchive,
} from "../src/install/offline.js";
import { installPayload, parseInstallArgs } from "../src/install/payload.js";
import { installPaths } from "../src/install/paths.js";
import { runtimeEntry } from "../src/install/runtime.js";
import { defaultProductProfileDocument } from "../src/product-profile.js";
import { writeUpdateArchive } from "../src/update/archive.js";
import { verifyPlatformOfflineProduct } from "../scripts/verify-online-release.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const VERSION = "1.2.3";

function temporary(t) {
  const directory = mkdtempSync(join(tmpdir(), "zymail-offline-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function sampleFiles() {
  const files = OFFLINE_REQUIRED_FILES.map((path) => ({
    path,
    content: Buffer.from(`contents of ${path}`),
    mode: 0o644,
  }));
  files[0] = { ...files[0], content: Buffer.from(JSON.stringify({ name: "zymail", version: VERSION })) };
  files.push({ path: "node_modules/zymail/bin/run.sh", content: Buffer.from("#!/bin/sh\nexit 0\n"), mode: 0o755 });
  return files;
}

function bundle(t, files = sampleFiles(), version = VERSION) {
  const directory = temporary(t);
  const { archive, manifest } = createOfflineBundle({ version, files });
  const path = join(directory, `zymail-${version}-offline.tgz`);
  writeFileSync(path, archive);
  return { directory, path, archive, manifest };
}

/** Rewrite one tar header field and recompute its checksum, keeping gzip valid. */
function tamperHeader(archive, { name = null, type = null, size = null } = {}) {
  const raw = Buffer.from(gunzipSync(archive));
  if (name !== null) {
    raw.fill(0, 0, 100);
    raw.write(name, 0, 100, "utf8");
  }
  if (type !== null) raw[156] = type;
  if (size !== null) raw.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  let sum = 0;
  for (let index = 0; index < 512; index += 1) sum += index >= 148 && index < 156 ? 0x20 : raw[index];
  raw.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return gzipSync(raw);
}

test("a bundle round-trips through the same decoder used by the installer", (t) => {
  const { archive, manifest } = bundle(t);
  const checked = verifyOfflineArchive(archive, { expectedVersion: VERSION });
  assert.equal(checked.ok, true);
  assert.equal(checked.version, VERSION);
  assert.equal(checked.fileCount, manifest.file_count);
  assert.equal(checked.totalBytes, manifest.total_bytes);
  assert.match(checked.sha256, /^[a-f0-9]{64}$/u);
  assert.equal(decodeOfflineArchive(archive).length, manifest.file_count + 1);
});

test("development release verification accepts only an empty policy and complete profile in the offline product", async (t) => {
  const root = temporary(t);
  const packages = join(root, "packages");
  mkdirSync(packages);
  const applicationPath = join(packages, `zymail-${VERSION}.tgz`);
  const files = sampleFiles();
  await writeUpdateArchive(applicationPath, files.map(({ path, content, mode }) => ({
    path: path.replace("node_modules/zymail/", "package/"), content, mode,
  })));

  const offlinePackage = join(packages, `zymail-${VERSION}-offline.tgz`);
  const profile = { path: OFFLINE_POLICY_DEFAULT_FILES.profile, content: Buffer.from(JSON.stringify(defaultProductProfileDocument())) };
  const policy = (protected_recipients) => ({
    path: OFFLINE_POLICY_DEFAULT_FILES.policy,
    content: Buffer.from(JSON.stringify({ kind: "zymail-recipient-policy", schema_version: 1, policy_version: "0.0.0", protected_recipients })),
  });
  const verify = () => verifyPlatformOfflineProduct({ releaseRoot: root, applicationPath, index: { channel: "development", version: VERSION } });
  for (const defaults of [[], [profile, policy([])]]) {
    writeFileSync(offlinePackage, createOfflineBundle({ version: VERSION, files: [...files, ...defaults] }).archive);
    await verify();
  }
  for (const defaults of [[profile], [profile, policy(["protected@example.invalid"])]]) {
    writeFileSync(offlinePackage, createOfflineBundle({ version: VERSION, files: [...files, ...defaults] }).archive);
    await assert.rejects(verify(), { code: "OFFLINE_PACKAGE_INVALID" });
  }
});

test("two builds of the same tree are byte-identical", () => {
  const first = createOfflineBundle({ version: VERSION, files: sampleFiles() });
  const second = createOfflineBundle({ version: VERSION, files: sampleFiles().reverse() });
  assert.equal(first.archive.equals(second.archive), true);
});

test("ustar prefix handles paths longer than 100 bytes", (t) => {
  const longName = `node_modules/zymail/${"nested/".repeat(18)}deep-file.json`;
  const { archive } = bundle(t, [
    ...sampleFiles(),
    { path: longName, content: Buffer.from("deep"), mode: 0o644 },
  ]);
  const checked = verifyOfflineArchive(archive, { expectedVersion: VERSION });
  assert.equal(checked.ok, true);
  assert.ok(checked.entries.some((entry) => entry.path === longName));
});

test("unsafe paths, links and non-node_modules entries are refused", () => {
  for (const path of ["../escape", "node_modules/../escape", "/etc/passwd", "node_modules\\evil", "etc/passwd", "C:/evil"]) {
    assert.equal(safeOfflinePath(path), null, path);
  }
  assert.equal(safeOfflinePath("node_modules/zymail/package.json"), "node_modules/zymail/package.json");
  assert.equal(safeOfflinePath(OFFLINE_MANIFEST_ENTRY), OFFLINE_MANIFEST_ENTRY);

  const { archive } = createOfflineBundle({ version: VERSION, files: sampleFiles() });
  const escaping = verifyOfflineArchive(tamperHeader(archive, { name: "../evil" }));
  assert.equal(escaping.ok, false);
  assert.equal(escaping.code, "OFFLINE_PACKAGE_INVALID");
  const symlink = verifyOfflineArchive(tamperHeader(archive, { type: 0x32 }));
  assert.equal(symlink.ok, false);
  const wrongRoot = verifyOfflineArchive(tamperHeader(archive, { name: "etc/evil" }));
  assert.equal(wrongRoot.ok, false);
});

test("tampering with content, manifest coverage or version is detected", (t) => {
  const { archive } = bundle(t);
  const raw = Buffer.from(gunzipSync(archive));
  // Flip a byte inside the first file's payload without changing its size.
  raw[512 + 1] ^= 0x20;
  const changed = verifyOfflineArchive(gzipSync(raw), { expectedVersion: VERSION });
  assert.equal(changed.ok, false);
  assert.match(changed.message, /content changed|checksum|invalid/u);

  const mismatch = verifyOfflineArchive(archive, { expectedVersion: "9.9.9" });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, "OFFLINE_VERSION_MISMATCH");

  const invalid = verifyOfflineArchive(Buffer.from("not a gzip stream"));
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, "OFFLINE_PACKAGE_INVALID");
});

test("the offline manifest cannot repeat a file to hide an undeclared entry", () => {
  const files = sampleFiles();
  const { manifest } = createOfflineBundle({ version: VERSION, files });
  const repeated = manifest.files.find(({ path }) => path.endsWith("package.json"));
  const omitted = manifest.files.find(({ path }) => path.endsWith("run.sh"));
  manifest.files[manifest.files.indexOf(omitted)] = repeated;
  manifest.total_bytes += repeated.bytes - omitted.bytes;
  const archive = encodeOfflineArchive([
    ...files,
    { path: OFFLINE_MANIFEST_ENTRY, content: Buffer.from(JSON.stringify(manifest)), mode: 0o644 },
  ]);
  assert.equal(verifyOfflineArchive(archive).code, "OFFLINE_PACKAGE_INVALID");
});

test("installOfflinePackage expands a verified tree without npm", (t) => {
  const { directory, path, manifest } = bundle(t);
  const stage = join(directory, "stage");
  const result = installOfflinePackage({ stageDir: stage, packagePath: path, expectedVersion: VERSION });
  assert.equal(result.ok, true);
  assert.equal(result.version, VERSION);
  assert.equal(result.files, manifest.file_count);
  assert.equal(readFileSync(join(stage, OFFLINE_REQUIRED_FILES[0]), "utf8"), JSON.stringify({ name: "zymail", version: VERSION }));
  assert.equal(existsSync(join(stage, OFFLINE_MANIFEST_ENTRY)), false);
  assert.notEqual(statSync(join(stage, "node_modules/zymail/bin/run.sh")).mode & 0o111, 0);
});

test("installOfflinePackage rejects a version mismatch and a tampered bundle", (t) => {
  const { directory, path } = bundle(t);
  assert.throws(
    () => installOfflinePackage({ stageDir: join(directory, "stage"), packagePath: path, expectedVersion: "9.9.9" }),
    /OFFLINE_VERSION_MISMATCH/u,
  );
  const broken = join(directory, "broken.tgz");
  writeFileSync(broken, tamperHeader(readFileSync(path), { type: 0x32 }));
  assert.throws(
    () => installOfflinePackage({ stageDir: join(directory, "stage2"), packagePath: broken, expectedVersion: VERSION }),
    /OFFLINE_PACKAGE_INVALID/u,
  );
});

test("--package is explicit, absolute, offline-only and leaves default args unchanged", () => {
  assert.deepEqual(parseInstallArgs(["--payload-only"]), {
    payloadOnly: true, registry: null, npmPath: null, integratePath: false,
  });
  assert.equal(parseInstallArgs(["--payload-only", "--package", "relative.tgz"]).error.code, "INSTALL_INVALID_ARGUMENT");
  assert.equal(parseInstallArgs(["--payload-only", "--package", "/tmp/a.tar"]).error.code, "INSTALL_INVALID_ARGUMENT");
  assert.equal(parseInstallArgs(["--payload-only", "--package"]).error.code, "INSTALL_INVALID_ARGUMENT");
  assert.equal(parseInstallArgs(["--payload-only", "--package", "/tmp/a.tgz", "--registry", "https://r.example.com"]).error.code, "INSTALL_INVALID_ARGUMENT");
  assert.equal(parseInstallArgs(["--payload-only", "--package", "/tmp/a.tgz", "--npm-path", "/opt/npm"]).error.code, "INSTALL_INVALID_ARGUMENT");
  const parsed = parseInstallArgs(["--payload-only", "--package", "/tmp/a.tgz"]);
  assert.equal(parsed.packagePath, "/tmp/a.tgz");
  assert.equal(parsed.registry, null);
});

test("the offline payload branch skips npm and packing, and reports its source", (t) => {
  const directory = temporary(t);
  const home = join(directory, "home");
  const packageRoot = join(directory, "package");
  mkdirSync(home, { recursive: true });
  mkdirSync(packageRoot, { recursive: true });
  writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "zymail", version: VERSION }));
  const paths = installPaths({ home, platform: "linux" });
  const { path: packagePath } = bundle(t);
  const runtime = {
    version: VERSION,
    versionDir: join(paths.versionsDir, VERSION),
    entryPath: runtimeEntry(join(paths.versionsDir, VERSION)),
    commit() {}, rollback() {},
  };
  let installOptions = null;
  const result = installPayload({
    packageRoot, paths, packagePath, nodePath: process.execPath, platform: "linux",
    resolveNpm: () => { throw new Error("npm must not be resolved"); },
    pack: async () => { throw new Error("the package must not be repacked"); },
    isActive: () => false,
    installRuntimeImpl: async (options) => { installOptions = options; return runtime; },
    activateVersionImpl: async () => ({ ok: true, rollback() {} }),
  });
  return result.then((receipt) => {
    assert.equal(receipt.ok, true);
    assert.equal(receipt.code, "PAYLOAD_READY");
    assert.equal(receipt.offline.source, "local_bundle");
    assert.equal(receipt.offline.version, VERSION);
    assert.match(receipt.offline.sha256, /^[a-f0-9]{64}$/u);
    assert.equal(installOptions.npmPath, null);
    assert.equal(installOptions.registry, null);
    assert.equal(installOptions.packagePath, packagePath);
    assert.equal(typeof installOptions.installPackage, "function");
    const stage = join(directory, "stage");
    installOptions.installPackage({ stageDir: stage });
    assert.equal(existsSync(join(stage, "node_modules/zymail/bin/zy-mail.js")), true);
    assert.equal(existsSync(join(home, ".local", "bin", "zy-mail")), true);
  });
});

test("a missing or mismatched offline bundle fails before any install", (t) => {
  const directory = temporary(t);
  const packageRoot = join(directory, "package");
  mkdirSync(packageRoot);
  writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "zymail", version: VERSION }));
  const paths = installPaths({ home: join(directory, "home"), platform: "linux" });
  return installPayload({
    packageRoot, paths, packagePath: join(directory, "absent.tgz"),
    resolveNpm: () => { throw new Error("npm must not be resolved"); },
    isActive: () => false,
  }).then((receipt) => {
    assert.equal(receipt.ok, false);
    assert.equal(receipt.code, "OFFLINE_PACKAGE_MISSING");
  });
});

test("CLI install passes the install-path layout, not the mailbox layout", (t) => {
  const directory = temporary(t);
  const home = join(directory, "home");
  mkdirSync(home, { recursive: true });
  const result = spawnSync(process.execPath, [
    join(REPO_ROOT, "bin", "zy-mail.js"), "install", "--payload-only",
    "--package", join(directory, "missing.tgz"), "--agent-json",
  ], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, ZYMAIL_HOME: join(home, ".zymail") },
    timeout: 60_000,
  });
  assert.equal(result.status, 1);
  const envelope = JSON.parse(result.stdout);
  assert.equal(envelope.code, "OFFLINE_PACKAGE_MISSING", result.stdout.slice(0, 400));
  assert.doesNotMatch(envelope.message, /install paths are unavailable/u);
});
