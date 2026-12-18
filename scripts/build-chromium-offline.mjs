#!/usr/bin/env node
/**
 * Build the OPTIONAL Chromium offline bundle.
 *
 * Run this on a machine that already has a working Playwright browser cache,
 * once per platform/architecture you want to support:
 *
 *   node scripts/build-chromium-offline.mjs
 *   node scripts/build-chromium-offline.mjs --verify
 *
 * The result is `chromium-bundles/zymail-<version>-chromium-<platform>-<arch>.tgz`
 * plus a `.sha256` sidecar. It is deliberately kept OUT of the main release
 * archive AND out of `dist/`: that directory is the release boundary, which
 * rejects any extra entry so unapproved files cannot be uploaded by accident.
 * Copy the bundle beside the installer (its `packages/` directory) only for
 * hosts that cannot reach the Playwright CDN. The installer discovers and
 * verifies it automatically; nothing has to be configured on the target host.
 */
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

import {
  buildChromiumManifest,
  CHROMIUM_MANIFEST_ENTRY,
  chromiumPackageCandidates,
} from "../src/install/chromium-offline.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const version = pkg.version;
const platform = process.platform;
const arch = process.arch;
const bundleName = chromiumPackageCandidates({ version, platform, arch })[0];

function argValue(flag, fallback = "") {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] || fallback : fallback;
}
const outputDir = resolve(argValue("--output", join(ROOT, "chromium-bundles")));
const outputPath = join(outputDir, bundleName);
const verifyOnly = process.argv.includes("--verify");

function fail(message) {
  console.error(`chromium:bundle: ${message}`);
  process.exitCode = 1;
}

async function sha256File(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

function findCacheDir() {
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) return resolve(process.env.PLAYWRIGHT_BROWSERS_PATH);
  const { chromium } = require("playwright-core");
  const executable = chromium.executablePath();
  const match = /[/\\]chromium-\d+[/\\]/.exec(executable);
  if (!match) throw new Error(`cannot derive the browser cache from ${executable}`);
  return executable.slice(0, match.index);
}

/** Directory names Playwright uses, keyed by browsers.json `name`. */
const DIRECTORY_PREFIX = {
  chromium: "chromium",
  "chromium-headless-shell": "chromium_headless_shell",
  ffmpeg: "ffmpeg",
};

function targetDirectories(cacheDir) {
  const browsers = JSON.parse(readFileSync(join(ROOT, "node_modules", "playwright-core", "browsers.json"), "utf8")).browsers;
  const wanted = browsers.filter((item) => item.installByDefault !== false && DIRECTORY_PREFIX[item.name]);
  const directories = [];
  const revisions = {};
  for (const browser of wanted) {
    const revisionsToTry = [browser.revision, ...Object.values(browser.revisionOverrides || {})]
      .filter((value, index, all) => value && all.indexOf(value) === index);
    const directory = revisionsToTry
      .map((revision) => `${DIRECTORY_PREFIX[browser.name]}-${revision}`)
      .find((candidate) => existsSync(join(cacheDir, candidate, "INSTALLATION_COMPLETE")));
    if (!directory) {
      throw new Error(`the ${browser.name} browser is not installed in ${cacheDir}; run 'npx playwright install chromium' first`);
    }
    directories.push(directory);
    revisions[browser.name] = directory.slice(DIRECTORY_PREFIX[browser.name].length + 1);
  }
  return { directories, revisions };
}

function tarFlags() {
  return platform === "darwin" ? ["--no-xattrs"] : [];
}

async function verifyBundle(path) {
  if (!existsSync(path)) return fail(`${basename(path)} does not exist`);
  const sidecar = `${path}.sha256`;
  const actual = await sha256File(path);
  if (existsSync(sidecar)) {
    const expected = readFileSync(sidecar, "utf8").trim().split(/\s+/)[0];
    if (expected !== actual) return fail(`sha256 mismatch for ${basename(path)}`);
  }
  const listing = spawnSync("tar", ["-tzf", path], { encoding: "utf8", timeout: 15 * 60_000, maxBuffer: 16 * 1024 * 1024 });
  if (listing.status !== 0) return fail(`the bundle is not a readable tarball: ${String(listing.stderr || "").trim().slice(0, 200)}`);
  if (!String(listing.stdout || "").split("\n").some((line) => line.trim() === CHROMIUM_MANIFEST_ENTRY)) {
    return fail("the bundle is missing chromium-manifest.json");
  }
  console.log(`chromium:bundle: ${basename(path)} OK (${(statSync(path).size / 1024 / 1024).toFixed(1)} MiB, sha256 ${actual.slice(0, 16)}…)`);
  return true;
}

async function main() {
  if (verifyOnly) return verifyBundle(outputPath);

  const cacheDir = findCacheDir();
  if (!existsSync(cacheDir)) return fail(`browser cache not found: ${cacheDir}`);
  const { directories, revisions } = targetDirectories(cacheDir);
  const playwrightVersion = JSON.parse(readFileSync(join(ROOT, "node_modules", "playwright-core", "package.json"), "utf8")).version;

  console.log(`chromium:bundle: packing ${directories.join(", ")} from ${cacheDir} for ${version} (${platform}/${arch})…`);
  const manifest = await buildChromiumManifest({
    cacheDir, directories, version, playwrightVersion, platform, arch, revisions,
  });

  mkdirSync(outputDir, { recursive: true });
  const staging = join(outputDir, `.staging-${process.pid}`);
  mkdirSync(staging, { recursive: true });
  const manifestPath = join(staging, CHROMIUM_MANIFEST_ENTRY);
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  const temporary = `${outputPath}.tmp`;
  try {
    const args = [...tarFlags(), "-czf", temporary, "-C", cacheDir, ...directories, "-C", staging, CHROMIUM_MANIFEST_ENTRY];
    const packed = spawnSync("tar", args, {
      encoding: "utf8",
      timeout: 15 * 60_000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
    if (packed.status !== 0) {
      return fail(`tar failed: ${String(packed.stderr || "").trim().slice(0, 300) || "non-zero exit"}`);
    }
    const sha256 = await sha256File(temporary);
    // Publish atomically: an interrupted build must never leave a half bundle
    // with a matching name that the installer would pick up.
    rmSync(outputPath, { force: true });
    renameSync(temporary, outputPath);
    writeFileSync(`${outputPath}.sha256`, `${sha256}  ${bundleName}\n`, "utf8");
    const sizeMiB = (statSync(outputPath).size / 1024 / 1024).toFixed(1);
    console.log(`chromium:bundle: ${bundleName} (${sizeMiB} MiB, ${manifest.file_count} files)`);
    console.log(`chromium:bundle: ${outputPath}.sha256`);
    console.log(`chromium:bundle: ${manifest.directories.join(", ")} (Playwright ${playwrightVersion})`);
    console.log("");
    console.log("可选离线包不会进入主发行包。把它复制到安装器旁的 packages/ 目录，");
    console.log("首装时安装器会自动发现、校验并使用它，无需联网下载 Chromium。");
    await verifyBundle(outputPath);
    return true;
  } finally {
    rmSync(temporary, { force: true });
    rmSync(staging, { recursive: true, force: true });
  }
}

main().catch((error) => fail(error.message));
