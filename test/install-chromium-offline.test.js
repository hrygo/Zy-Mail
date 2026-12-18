import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import {
  CHROMIUM_MANIFEST_ENTRY,
  buildChromiumManifest,
  chromiumPackageCandidates,
  chromiumSourceLabel,
  discoverChromiumPackage,
  installChromiumOfflinePackage,
  normalizeChromiumSource,
} from "../src/install/chromium-offline.js";

const VERSION = "1.2.3";
const DIR = "chromium-9999";

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), "zy-chromium-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** A tiny stand-in for a real Playwright cache: one binary, one symlink, one marker. */
function sampleCache(root, { platform = process.platform, arch = process.arch, version = VERSION } = {}) {
  const cacheDir = join(root, "cache");
  const rootDir = join(cacheDir, DIR);
  mkdirSync(join(rootDir, "chrome-mac"), { recursive: true });
  writeFileSync(join(rootDir, "INSTALLATION_COMPLETE"), "");
  const binary = join(rootDir, "chrome-mac", "browser");
  writeFileSync(binary, "chromium-binary-bytes");
  chmodSync(binary, 0o755);
  // Windows cannot create symlinks without elevation; the archive format still
  // preserves them on macOS/Linux, which is where Chromium actually needs them.
  if (process.platform !== "win32") symlinkSync("chrome-mac/browser", join(rootDir, "link-to-browser"));
  const manifest = buildChromiumManifest({
    cacheDir,
    directories: [DIR],
    version,
    playwrightVersion: "1.60.0",
    platform,
    arch,
    revisions: { chromium: "9999" },
  });
  return { cacheDir, manifest };
}

async function pack(root, cacheDir, manifest) {
  const staging = join(root, "staging");
  mkdirSync(staging, { recursive: true });
  writeFileSync(join(staging, CHROMIUM_MANIFEST_ENTRY), `${JSON.stringify(manifest, null, 2)}\n`);
  const packagePath = join(root, "bundle.tgz");
  const flags = process.platform === "darwin" ? ["--no-xattrs"] : [];
  const result = spawnSync("tar", [...flags, "-czf", packagePath, "-C", cacheDir, DIR, "-C", staging, CHROMIUM_MANIFEST_ENTRY], {
    encoding: "utf8",
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  assert.equal(result.status, 0, `tar pack failed: ${result.stderr}`);
  return packagePath;
}

test("source names and package candidates stay predictable", () => {
  assert.deepEqual(normalizeChromiumSource("AUTO"), "auto");
  assert.equal(normalizeChromiumSource("download"), "download");
  assert.equal(normalizeChromiumSource("offline"), "offline");
  assert.equal(normalizeChromiumSource("bogus"), null);
  const macNames = chromiumPackageCandidates({ version: VERSION, platform: "darwin", arch: "arm64" });
  assert.equal(macNames[0], "zymail-1.2.3-chromium-darwin-arm64.tgz");
  assert.ok(macNames.includes("zymail-1.2.3-chromium-darwin-aarch64.tgz"));
  assert.ok(chromiumPackageCandidates({ version: VERSION, platform: "win32", arch: "x64" })
    .includes("zymail-1.2.3-chromium-windows-amd64.tgz"));
  assert.equal(chromiumSourceLabel("offline_bundle"), "可选离线包");
});

test("a bundle beside the installer is discovered, a wrong-platform one is reported", (t) => {
  const root = workspace(t);
  const packages = join(root, "packages");
  mkdirSync(packages, { recursive: true });
  const name = chromiumPackageCandidates({ version: VERSION })[0];
  assert.equal(discoverChromiumPackage({ root, version: VERSION }).status, "missing");

  mkdirSync(join(root, "dist", "chromium"), { recursive: true });
  writeFileSync(join(root, "dist", "chromium", "zymail-0.0.1-chromium-linux-x64.tgz"), "other");
  assert.equal(discoverChromiumPackage({ root, version: VERSION }).status, "mismatch");

  writeFileSync(join(packages, name), "bundle");
  const found = discoverChromiumPackage({ root, version: VERSION });
  assert.equal(found.status, "found");
  assert.equal(found.path, join(packages, name));

  assert.equal(discoverChromiumPackage({ root, version: VERSION, explicitPath: join(root, "missing.tgz") }).status, "explicit_missing");
  const explicit = discoverChromiumPackage({ root, version: VERSION, explicitPath: join(packages, name) });
  assert.equal(explicit.status, "found");

  // The build script writes here; the installer must find it in a source tree
  // too, not only after the operator has copied it into packages/.
  rmSync(join(packages, name), { force: true });
  mkdirSync(join(root, "chromium-bundles"), { recursive: true });
  writeFileSync(join(root, "chromium-bundles", name), "bundle");
  assert.equal(discoverChromiumPackage({ root, version: VERSION }).path, join(root, "chromium-bundles", name));
});

test("a verified bundle installs files, modes and symlinks without touching the network", async (t) => {
  const root = workspace(t);
  const { cacheDir, manifest: manifestPromise } = sampleCache(root);
  const manifest = await manifestPromise;
  const packagePath = await pack(root, cacheDir, manifest);
  const target = join(root, "installed-cache");

  const result = await installChromiumOfflinePackage({
    packagePath, version: VERSION, cacheDir: target,
    platform: process.platform, arch: process.arch,
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.source, "offline_bundle");
  assert.equal(result.files, manifest.files.length);
  assert.deepEqual(result.installed, [DIR]);
  assert.equal(existsSync(join(target, DIR, "INSTALLATION_COMPLETE")), true);
  assert.equal(readFileSync(join(target, DIR, "chrome-mac", "browser"), "utf8"), "chromium-binary-bytes");
  if (process.platform !== "win32") {
    assert.equal(readlinkSync(join(target, DIR, "link-to-browser")), "chrome-mac/browser");
    assert.equal(lstatSync(join(target, DIR, "link-to-browser")).isSymbolicLink(), true);
  }
  assert.equal(typeof result.sha256 === "string" && result.sha256.length === 64, true);
  // Nothing may be left in the staging area after a successful install.
  assert.equal(assertNoStage(target), true);
});

function assertNoStage(cacheDir) {
  return !readdirSync(cacheDir).some((entry) => entry.startsWith(".zymail-chromium-"));
}

test("a complete existing revision is kept instead of overwritten", async (t) => {
  const root = workspace(t);
  const { cacheDir, manifest: manifestPromise } = sampleCache(root);
  const manifest = await manifestPromise;
  const packagePath = await pack(root, cacheDir, manifest);
  const target = join(root, "installed-cache");
  mkdirSync(join(target, DIR), { recursive: true });
  writeFileSync(join(target, DIR, "INSTALLATION_COMPLETE"), "already here");
  const result = await installChromiumOfflinePackage({ packagePath, version: VERSION, cacheDir: target });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.kept, [DIR]);
  assert.deepEqual(result.installed, []);
  assert.equal(readFileSync(join(target, DIR, "INSTALLATION_COMPLETE"), "utf8"), "already here");
});

test("a failed launch probe lets the bundle replace a complete-looking cache", async (t) => {
  const root = workspace(t);
  const { cacheDir, manifest: manifestPromise } = sampleCache(root);
  const packagePath = await pack(root, cacheDir, await manifestPromise);
  const target = join(root, "installed-cache");
  mkdirSync(join(target, DIR), { recursive: true });
  writeFileSync(join(target, DIR, "INSTALLATION_COMPLETE"), "already here");
  const result = await installChromiumOfflinePackage({
    packagePath, version: VERSION, cacheDir: target, replaceExisting: true,
  });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.installed, [DIR]);
  assert.deepEqual(result.kept, []);
  assert.equal(existsSync(join(target, DIR, "chrome-mac", "browser")), true);
  assert.equal(readFileSync(join(target, DIR, "INSTALLATION_COMPLETE"), "utf8"), "");
});

test("a relative package path is accepted", async (t) => {
  const root = workspace(t);
  const { cacheDir, manifest: manifestPromise } = sampleCache(root);
  const packagePath = await pack(root, cacheDir, await manifestPromise);
  const relativePath = relative(process.cwd(), packagePath);
  const result = await installChromiumOfflinePackage({
    packagePath: relativePath, version: VERSION, cacheDir: join(root, "target"),
  });
  assert.equal(result.ok, true, result.error);
});

test("a bundle for another platform or another release is refused", async (t) => {
  const root = workspace(t);
  const mismatchedTarget = process.platform === "linux" && process.arch === "x64"
    ? { platform: "darwin", arch: "arm64" }
    : { platform: "linux", arch: "x64" };
  const { cacheDir, manifest: manifestPromise } = sampleCache(root, mismatchedTarget);
  const manifest = await manifestPromise;
  const packagePath = await pack(root, cacheDir, manifest);
  const wrongPlatform = await installChromiumOfflinePackage({ packagePath, version: VERSION, cacheDir: join(root, "target") });
  assert.equal(wrongPlatform.code, "CHROMIUM_OFFLINE_PLATFORM_MISMATCH");

  const { cacheDir: otherCache, manifest: otherPromise } = sampleCache(join(root, "second"), { version: "9.9.9" });
  const other = await pack(join(root, "second"), otherCache, await otherPromise);
  const wrongVersion = await installChromiumOfflinePackage({ packagePath: other, version: VERSION, cacheDir: join(root, "target2") });
  assert.equal(wrongVersion.code, "CHROMIUM_OFFLINE_VERSION_MISMATCH");
});

test("a corrupt bundle is rejected before its files reach the cache", async (t) => {
  const root = workspace(t);
  const { cacheDir, manifest: manifestPromise } = sampleCache(root);
  const manifest = await manifestPromise;
  manifest.files.find((entry) => entry.path.endsWith("browser")).sha256 = "0".repeat(64);
  const packagePath = await pack(root, cacheDir, manifest);
  const result = await installChromiumOfflinePackage({ packagePath, version: VERSION, cacheDir: join(root, "target") });
  assert.equal(result.ok, false);
  assert.equal(result.code, "CHROMIUM_OFFLINE_INVALID");
  assert.match(result.error, /校验失败/);
});

test("a tarball containing an unsafe path is rejected before extraction", async (t) => {
  const root = workspace(t);
  const { cacheDir, manifest: manifestPromise } = sampleCache(root);
  const packagePath = await pack(root, cacheDir, await manifestPromise);
  const result = await installChromiumOfflinePackage({
    packagePath, version: VERSION, cacheDir: join(root, "target"),
    spawnSyncImpl: (command, args) => {
      if (args[0] === "-tzf") return { status: 0, stdout: "../evil\nchromium-manifest.json\n", stderr: "" };
      return spawnSync(command, args, { encoding: "utf8" });
    },
  });
  assert.equal(result.code, "CHROMIUM_OFFLINE_INVALID");
  assert.match(result.error, /非法路径/);
});
