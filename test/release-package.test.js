import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { unzipSync } from "fflate";
import {
  COMMON_USER_BUNDLE_FILES,
  PLATFORM_USER_BUNDLE_FILES,
  buildRelease,
  sharedManifestFiles,
  tarEntries,
} from "../scripts/build-release.js";
import { readReleaseUpdateProfile } from "../scripts/release-update-profile.js";
import { verifyBuildInfo } from "../src/release/build-identity.js";
import { BUNDLED_UPDATE_CA, BUNDLED_UPDATE_PROFILE } from "../src/update/config.js";

const TAR_METADATA_TYPES = new Set(["x", "g", "L"]);

function listTar(path) {
  return tarEntries(path)
    .filter((entry) => !TAR_METADATA_TYPES.has(entry.type))
    .map((entry) => entry.name.replace(/^\.\//, ""));
}

function readTarEntry(path, entryPath) {
  const normalized = entryPath.replace(/^\.\//, "");
  const matches = tarEntries(path).filter((entry) =>
    (entry.type === "0" || entry.type === "\0")
    && entry.name.replace(/^\.\//, "") === normalized);
  assert.equal(matches.length, 1, `Expected one archive entry for ${entryPath}`);
  return matches[0];
}

function readTarJson(path, entry) {
  return JSON.parse(readTarEntry(path, entry).body.toString("utf8"));
}

function readTarText(path, entry) {
  return readTarEntry(path, entry).body.toString("utf8");
}

test("release builder emits standard npm, user, Windows, source and checksum artifacts", { timeout: 120_000 }, async () => {
  const outputDir = mkdtempSync(join(tmpdir(), "zymail-release-"));
  const releaseDir = outputDir;
  for (const stale of [
    "zymail-0.0.1.tgz",
    "zymail-0.0.1-macos-linux.tar.gz",
    "zymail-0.0.1-windows.zip",
    "zymail-0.0.1-source.tar.gz",
  ]) writeFileSync(join(releaseDir, stale), "stale release artifact\n");
  const projectRoot = join(import.meta.dirname, "..");
  const builderSource = readFileSync(join(projectRoot, "scripts/build-release.js"), "utf8");
  assert.match(builderSource, /isReleaseArtifactFile/);
  assert.doesNotMatch(builderSource, /function managedPublicArtifact/);
  const dataRoot = join(projectRoot, "data");
  const policyRoot = join(projectRoot, "policies");
  const dataRootExisted = existsSync(dataRoot);
  const policyRootExisted = existsSync(policyRoot);
  const sentinel = join(dataRoot, "release-test-" + process.pid + "-" + Date.now() + ".txt");
  const policySentinel = join(policyRoot, "release-test-" + process.pid + "-" + Date.now() + ".json");
  const sensitiveSentinel = ["owner", "@", "corp.internal"].join("");
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(policyRoot, { recursive: true });
  writeFileSync(sentinel, `${sensitiveSentinel}\n`);
  writeFileSync(policySentinel, JSON.stringify({ protected_recipients: [sensitiveSentinel] }) + "\n");

  let result;
  const previousNodeEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "test";
    // The offline payload is built by its own script and has its own
    // round-trip self-test; rebuilding it here turned a 16-second layout check
    // into a 13-minute one that the runner then killed.
    result = await buildRelease({ outputDir, verify: false, skipInternalConfig: true, buildOfflinePayload: false });
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    rmSync(sentinel, { force: true });
    rmSync(policySentinel, { force: true });
    if (!dataRootExisted) {
      try { rmdirSync(dataRoot); } catch {}
    }
    if (!policyRootExisted) {
      try { rmdirSync(policyRoot); } catch {}
    }
  }

  assert.match(result.npmPackage, /zymail-\d+\.\d+\.\d+\.tgz$/);
  assert.match(result.unixBundle, /macos-linux\.tar\.gz$/);
  assert.match(result.windowsBundle, /windows\.zip$/);
  assert.match(result.sourceBundle, /source\.tar\.gz$/);
  assert.match(result.checksums, /SHA256SUMS$/);
  assert.equal(existsSync(join(releaseDir, "zymail-0.0.1.tgz")), false);
  assert.equal(existsSync(join(outputDir, "public")), false);

  const npmFiles = listTar(result.npmPackage);
  const update = readReleaseUpdateProfile();
  assert.deepEqual(readTarJson(result.npmPackage, `package/${BUNDLED_UPDATE_PROFILE}`), update.profile);
  if (update.ca) assert.equal(readTarText(result.npmPackage, `package/${BUNDLED_UPDATE_CA}`), update.ca);
  const dependencyLock = readTarJson(result.npmPackage, "package/config/release-dependency-lock.json");
  const productPackage = readTarJson(result.npmPackage, "package/package.json");
  assert.equal(dependencyLock.name, productPackage.name);
  assert.equal(dependencyLock.version, productPackage.version);
  assert.deepEqual(dependencyLock.packages[""].dependencies, productPackage.dependencies);
  assert.ok(Object.values(dependencyLock.packages).some((entry) => entry?.integrity),
    "the npm package lock must pin integrity, not only versions");
  assert.equal(npmFiles.some((file) => file.startsWith("package/config/update/")), false);
  assert(npmFiles.includes("package/webui/dist/index.html"));
  const webuiBundle = npmFiles.find(file => /^package\/webui\/dist\/assets\/index-.*\.js$/.test(file));
  assert.ok(webuiBundle, "the npm package includes the built WebUI");
  assert.doesNotMatch(readTarText(result.npmPackage, webuiBundle), /Each child in a list should have a unique/,
    "release builds must not include React's development runtime even when NODE_ENV=test");
  assert(npmFiles.includes("package/src/policy/package.js"));
  assert(npmFiles.includes("package/src/doctor/completion.js"));
  assert(npmFiles.includes("package/src/onboard/index.js"));
  assert(npmFiles.includes("package/src/release/sensitive-scan.js"));
  assert(npmFiles.includes("package/scripts/scan-sensitive.js"));
  assert(npmFiles.includes("package/scripts/prepare-webui.js"));
  assert(npmFiles.includes("package/scripts/pipeline/migrate.js"));
  assert.equal(npmFiles.some((file) => file.startsWith("package/scripts/agent-eval/")), false);
  assert.equal(npmFiles.includes("package/scripts/run-agent-trace-eval.js"), false);
  assert.equal(npmFiles.some((file) => file.startsWith("package/node_modules/")), false);
  assert.equal(npmFiles.includes("package/AGENTS.md"), false);
  assert.equal(npmFiles.includes("package/CLAUDE.md"), false);
  assert.equal(npmFiles.includes("package/Makefile"), false);
  const npmManifest = readTarJson(result.npmPackage, "package/package.json");
  assert.equal(npmManifest.bundleDependencies, undefined);
  const sourcePackage = JSON.parse(readFileSync(join(projectRoot, "package.json"), "utf8"));
  assert.deepEqual(npmManifest.dependencies, sourcePackage.dependencies);

  const userFiles = listTar(result.unixBundle);
  for (const file of PLATFORM_USER_BUNDLE_FILES["macos-linux"]) {
    assert(userFiles.includes(file), `Unix bundle must include ${file}`);
  }
  for (const file of PLATFORM_USER_BUNDLE_FILES.windows) {
    assert.equal(userFiles.includes(file), false, `Unix bundle must not include Windows file ${file}`);
  }
  if (process.platform !== "win32") {
    const entry = readTarEntry(result.unixBundle, "install.sh");
    assert.notEqual(entry.mode & 0o111, 0, "install.sh must retain executable permission in Unix archive");
  }
  const releaseNotes = readFileSync(join(projectRoot, "docs", "RELEASE_NOTES.md"), "utf8");
  assert.equal(readTarText(result.unixBundle, "docs/RELEASE_NOTES.md"), releaseNotes);
  assert(userFiles.includes("docs/UPGRADE.md"));
  assert(userFiles.includes("CHANGELOG.md"));
  assert.equal(userFiles.includes("scripts/prepare-webui.js"), false);
  assert(userFiles.some((file) => /^packages\/zymail-.*\.tgz$/.test(file)));
  assert(userFiles.includes("packages/SHA256SUMS"));
  assert(userFiles.includes("scripts/supported-upgrade-sources.json"));
  assert.equal(userFiles.some((file) => file.startsWith("test/")), false);
  assert.equal(userFiles.some((file) => file.startsWith("webui/src/")), false);
  assert.equal(userFiles.some((file) => file.startsWith("scripts/agent-eval/")), false);
  const embeddedNpmName = userFiles.find((file) => /^packages\/zymail-.*\.tgz$/.test(file));
  const embeddedUnix = Buffer.from(readTarEntry(result.unixBundle, embeddedNpmName).body);
  assert.deepEqual(embeddedUnix, readFileSync(result.npmPackage),
    "Unix installer must embed the exact npm package whose eval exclusion was checked");

  const windowsFiles = unzipSync(readFileSync(result.windowsBundle));
  const profilePath = "policies/product-profile.json";
  const policyPath = "policies/recipient-policy.json";
  assert.equal(readTarJson(result.unixBundle, profilePath).profile_id, "public-default");
  assert.deepEqual(readTarJson(result.unixBundle, policyPath).protected_recipients, []);
  assert.equal(Buffer.from(windowsFiles[profilePath]).toString("utf8"), readTarText(result.unixBundle, profilePath));
  assert.equal(Buffer.from(windowsFiles[policyPath]).toString("utf8"), readTarText(result.unixBundle, policyPath));
  assert(userFiles.includes("packages/zymail-private-policy-0.0.0.zip"));
  assert(windowsFiles["packages/zymail-private-policy-0.0.0.zip"]);
  for (const file of PLATFORM_USER_BUNDLE_FILES.windows) {
    assert.ok(windowsFiles[file], `Windows bundle must include ${file}`);
  }
  for (const file of PLATFORM_USER_BUNDLE_FILES["macos-linux"]) {
    assert.equal(Object.hasOwn(windowsFiles, file), false, `Windows bundle must not include Unix file ${file}`);
  }
  assert.equal(Object.hasOwn(windowsFiles, "scripts/prepare-webui.js"), false);
  assert.equal(Buffer.from(windowsFiles["docs/RELEASE_NOTES.md"]).toString("utf8"), releaseNotes);
  for (const retired of ["一键安装或更新.bat", "一键安装或更新.command", "极速安装与更新指南.md", "版本更新说明.md"]) {
    assert.equal(userFiles.includes(retired), false);
    assert.equal(Object.hasOwn(windowsFiles, retired), false);
  }
  assert.equal(Object.keys(windowsFiles).some((file) => file.startsWith("scripts/agent-eval/")), false);
  assert.deepEqual(Buffer.from(windowsFiles[embeddedNpmName]), readFileSync(result.npmPackage),
    "Windows installer must embed the same eval-free npm package");
  const bundledService = Buffer.from(windowsFiles["scripts/install-service.js"] || []).toString("utf8");
  assert.ok(bundledService, "Windows bundle must include a standalone service entrypoint");
  assert.match(bundledService, /Register-ScheduledTask/);
  assert.match(bundledService, /SERVICE_UNINSTALL_FAILED/);
  assert.doesNotMatch(bundledService, /from ["']\.\.\/src\//);
  const bundledInstaller = Buffer.from(windowsFiles["scripts/install.js"] || []).toString("utf8");
  assert.ok(bundledInstaller, "Windows bundle must include a standalone installer entrypoint");
  assert.match(bundledInstaller, /INSTALL_IN_PROGRESS/);
  assert.match(bundledInstaller, /MIGRATION_RUNTIME_REQUIRED/);
  assert.doesNotMatch(bundledInstaller, /from ["']\.\.\/src\//);
  const standaloneScripts = join(outputDir, "installer-preflight", "scripts");
  mkdirSync(standaloneScripts, { recursive: true });
  for (const filename of ["install.js", "input.schema.json", "supported-upgrade-sources.json", "source-catalog.json", "schema-v2.sql"]) {
    writeFileSync(join(standaloneScripts, filename), windowsFiles[`scripts/${filename}`]);
  }
  const preflight = spawnSync(process.execPath, [join(standaloneScripts, "install.js"), "--profile", "unsupported"], { encoding: "utf8", timeout: 10_000 });
  assert.equal(preflight.status, 2, preflight.stderr);
  assert.match(preflight.stderr, /--profile unsupported/);
  const bundledCheckNode = Buffer.from(windowsFiles["scripts/check-node.js"] || []).toString("utf8");
  assert.ok(bundledCheckNode, "Windows bundle must include a standalone Node preflight entrypoint");
  assert.ok(windowsFiles["setup.ps1"], "Windows bundle must include setup.ps1");
  assert.doesNotMatch(bundledCheckNode, /from ["']\.\.\/src\//);

  const sourceFiles = listTar(result.sourceBundle);
  assert(sourceFiles.includes("scripts/agent-eval/revalidate-batches.js"));
  assert(sourceFiles.includes("scripts/agent-eval/codex-exec-runner.js"));
  assert(sourceFiles.includes("scripts/run-agent-trace-eval.js"));
  assert(sourceFiles.includes("test/install-runtime.test.js"));
  assert(sourceFiles.includes("docs/specs/installation-experience.md"));
  assert(sourceFiles.includes("src/policy/package.js"));
  assert(sourceFiles.includes("src/release/sensitive-scan.js"));
  assert.equal(sourceFiles.some((file) => file.startsWith("data/")), false);
  assert.equal(sourceFiles.some((file) => file.startsWith("policies/")), false);
  assert.equal(sourceFiles.some((file) => file.startsWith("downloads/")), false);
  assert.equal(sourceFiles.some((file) => file.startsWith("issues/")), false);
  assert.equal(sourceFiles.some((file) => file.startsWith("docs/reports/")), false);
  assert.equal(sourceFiles.some((file) => file.startsWith("docs/superpowers/")), false);
  assert.equal(sourceFiles.includes("AGENTS.md"), false);
  assert.equal(sourceFiles.includes("CLAUDE.md"), false);
  assert.equal(sourceFiles.includes("Makefile"), false);

  // Every installable bundle says which commit and which schema contract it
  // came from, and all of them say the same one. The npm tarball is the one
  // artifact that does not embed the file: `npm pack` reads the working tree
  // directly, so stamping it would mean writing into the repository for the
  // duration of the pack, where a crash or a concurrent build leaves a stale
  // identity behind and every gate still passes. Its identity is the release
  // manifest below, which is what CI ships alongside it.
  const releaseManifest = JSON.parse(readFileSync(result.manifest, "utf8"));
  assert.match(releaseManifest.build.build_id, /^sha256:[0-9a-f]{32}$/);
  assert.match(releaseManifest.build.source_revision, /^[0-9a-f]{40,64}$/);
  assert.match(releaseManifest.build.schema_fingerprint, /^sha256:[0-9a-f]{64}$/);
  assert.equal(releaseManifest.build.schema_max, "031-cli-ui-approval");

  const unixBundleManifest = readTarJson(result.unixBundle, "./release-manifest.json");
  const windowsBundleManifest = JSON.parse(Buffer.from(windowsFiles["release-manifest.json"]).toString("utf8"));
  assert.deepEqual(releaseManifest.bundle_files["macos-linux"], unixBundleManifest.files);
  assert.deepEqual(releaseManifest.bundle_files.windows, windowsBundleManifest.files);
  assert.deepEqual(releaseManifest.files, sharedManifestFiles([unixBundleManifest.files, windowsBundleManifest.files]));
  const sharedPaths = new Set(releaseManifest.files.map((entry) => entry.path));
  assert.equal(sharedPaths.has("skill/SKILL.md"), true);
  assert.equal(sharedPaths.has("docs/RELEASE_NOTES.md"), true);
  assert.equal(sharedPaths.has("docs/QUICK_START.md"), true);
  assert.equal(sharedPaths.has("build-info.json"), false);
  for (const platformFile of [...PLATFORM_USER_BUNDLE_FILES["macos-linux"], ...PLATFORM_USER_BUNDLE_FILES.windows]) {
    assert.equal(sharedPaths.has(platformFile), false, `shared manifest.files must exclude platform file ${platformFile}`);
  }
  assert.equal(COMMON_USER_BUNDLE_FILES.includes("docs/RELEASE_NOTES.md"), true);

  const unixBuildInfo = readTarJson(result.unixBundle, "./build-info.json");
  const sourceBuildInfo = readTarJson(result.sourceBundle, "./build-info.json");
  const windowsBuildInfo = JSON.parse(Buffer.from(windowsFiles["build-info.json"]).toString("utf8"));
  assert.equal(unixBuildInfo.build_kind, "user");
  assert.equal(windowsBuildInfo.build_kind, "windows");
  assert.equal(sourceBuildInfo.build_kind, "source");
  for (const embedded of [unixBuildInfo, windowsBuildInfo, sourceBuildInfo]) {
    assert.equal(embedded.build_id, releaseManifest.build.build_id);
    assert.equal(embedded.source_revision, releaseManifest.build.source_revision);
    assert.equal(embedded.schema_fingerprint, releaseManifest.build.schema_fingerprint);
    assert.equal(embedded.version, releaseManifest.version);
    // Re-derives the digest from the other fields, so an artifact whose file
    // was edited after the build fails here rather than at a bug report.
    assert.doesNotThrow(() => verifyBuildInfo(embedded));
  }
  assert.equal(listTar(result.npmPackage).includes("package/build-info.json"), false);
});

test("internal release embeds YAML-derived profile and policy only in user bundles", { timeout: 120_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-internal-release-"));
  const outputDir = join(root, "dist");
  const configPath = join(root, "internal-release.yaml");
  writeFileSync(configPath, [
    "schema_version: 1",
    "profile:",
    "  profile_id: internal-test",
    "  webmail_url: https://mail.example.invalid/",
    "  coremail_api_base: https://mail.example.invalid/coremail",
    "  credential_service: internal-mail",
    "  service_name: com.zymail.webui",
    "policy:",
    "  policy_version: 1.0.0",
    "  protected_recipients:",
    "    - protected@example.invalid",
    "",
  ].join("\n"));
  try {
    const result = await buildRelease({
      outputDir,
      verify: false,
      internalConfigPath: configPath,
      materializeRoot: join(root, "materialized-policies"),
    });
    const userFiles = listTar(result.unixBundle);
    assert(userFiles.includes("policies/product-profile.json"));
    assert(userFiles.includes("policies/recipient-policy.json"));
    assert.equal(listTar(result.npmPackage).some((file) => file.includes("internal-release") || file.startsWith("package/policies/")), false);
    assert.equal(listTar(result.sourceBundle).some((file) => file.startsWith("policies/")), false);
    assert.equal(existsSync(join(root, "materialized-policies", "product-profile.json")), true);
    assert.equal(readTarJson(result.unixBundle, "policies/product-profile.json").profile_id, "internal-test");
    assert.equal(readTarJson(result.unixBundle, "policies/recipient-policy.json").protected_recipients.length, 1);

    const sidecarEntry = "packages/zymail-private-policy-1.0.0.zip";
    assert(userFiles.includes(sidecarEntry), "an internal bundle must ship the versioned policy sidecar");
    assert.match(readTarText(result.unixBundle, "packages/SHA256SUMS"), /zymail-private-policy-1\.0\.0\.zip/);
    assert.equal(listTar(result.npmPackage).some((file) => file.includes("zymail-private-policy")), false);
    assert.equal(listTar(result.sourceBundle).some((file) => file.includes("zymail-private-policy")), false);
    const windowsFiles = unzipSync(readFileSync(result.windowsBundle));
    const offlineEntry = userFiles.find((entry) => /^packages\/zymail-.*-offline\.tgz$/.test(entry));
    assert.ok(offlineEntry, "the internal user bundle ships an offline payload");
    const offlineArchive = Buffer.from(readTarEntry(result.unixBundle, offlineEntry).body);
    assert.deepEqual(offlineArchive, Buffer.from(windowsFiles[offlineEntry]), "both platforms ship the same offline payload");
    const offlinePath = join(root, "offline-runtime.tgz");
    writeFileSync(offlinePath, offlineArchive);
    for (const name of ["product-profile.json", "recipient-policy.json"]) {
      assert.equal(readTarText(offlinePath, `node_modules/zymail/policies/${name}`), readTarText(result.unixBundle, `policies/${name}`),
        `the embedded ${name} must be the exact organization document selected for the release`);
    }
    const windowsSidecar = windowsFiles[sidecarEntry];
    assert.ok(windowsSidecar, "the Windows user bundle must ship the same policy sidecar");
    const sidecarFiles = unzipSync(windowsSidecar);
    assert.equal(JSON.parse(Buffer.from(sidecarFiles["manifest.json"]).toString("utf8")).policy_version, "1.0.0");
    assert.equal(JSON.parse(Buffer.from(sidecarFiles["recipient-policy.json"]).toString("utf8")).protected_recipients.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
