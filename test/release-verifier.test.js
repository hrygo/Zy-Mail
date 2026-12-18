import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { zipSync } from "fflate";

import { PLATFORM_USER_BUNDLE_FILES, sharedManifestFiles } from "../scripts/build-release.js";
import {
  assertIsolatedWebuiConfig,
  assertOuterManifestBundleFiles,
  assertPlatformBundleLayout,
  createIsolatedInstallContext,
  extractZipArchive,
  prepareIsolatedWebuiConfig,
  prepareReleasePolicyVerification,
} from "../scripts/verify-release.js";
import { installPolicyPackage, packPolicyPackage } from "../src/policy/package.js";

function writeEmbeddedPolicy(bundleRoot, policyVersion = "7.4.2", { profile = {} } = {}) {
  const policies = join(bundleRoot, "policies");
  mkdirSync(policies, { recursive: true });
  writeFileSync(join(policies, "recipient-policy.json"), `${JSON.stringify({
    kind: "zymail-recipient-policy",
    schema_version: 1,
    policy_version: policyVersion,
    protected_recipients: ["release-blocked@example.invalid"],
  })}\n`);
  writeFileSync(join(policies, "product-profile.json"), `${JSON.stringify({
    kind: "zymail-product-profile",
    schema_version: 1,
    profile_id: "embedded-release",
    webmail_url: "https://mail.example.invalid/",
    coremail_api_base: "https://mail.example.invalid/coremail",
    credential_service: "zymail-embedded-release",
    service_name: "com.zymail.webui",
    ...profile,
  })}\n`);
}

test("Windows release verification keeps installer paths inside the isolated home", () => {
  const workDir = "C:\\Temp\\zymail-release-verify";
  const isolatedHome = `${workDir}\\home`;
  const { env, paths } = createIsolatedInstallContext({
    workDir,
    isolatedHome,
    platform: "win32",
    baseEnv: {
      APPDATA: "C:\\Users\\runneradmin\\AppData\\Roaming",
      LOCALAPPDATA: "C:\\Users\\runneradmin\\AppData\\Local",
      PATH: "C:\\Windows\\System32",
    },
  });

  assert.equal(env.APPDATA, `${isolatedHome}\\AppData\\Roaming`);
  assert.equal(env.LOCALAPPDATA, `${isolatedHome}\\AppData\\Local`);
  assert.equal(env.USERPROFILE, isolatedHome);
  assert.equal(env.PATH, "C:\\Windows\\System32");
  assert.equal(paths.wrapperPath, `${env.APPDATA}\\npm\\zy-mail.cmd`);
  assert.equal(paths.appRoot, `${env.LOCALAPPDATA}\\ZyMail\\app`);
  assert.equal(paths.zymailHome, `${isolatedHome}\\.zymail`);
  assert.doesNotMatch(paths.wrapperPath, /runneradmin/i);
  assert.equal(env.npm_config_offline, "false");
});

test("offline release verification keeps its dependency cache isolated from the parent", () => {
  const { env } = createIsolatedInstallContext({
    workDir: "/tmp/release-verification",
    isolatedHome: "/tmp/release-verification/home",
    platform: "linux",
    baseEnv: { npm_config_cache: "/operator/private-npm-cache" },
    npmOffline: true,
  });
  assert.equal(env.npm_config_offline, "true");
  assert.equal(env.npm_config_cache, "/tmp/release-verification/npm-cache");
  assert.equal(env.ZYMAIL_HOME, "/tmp/release-verification/home/.zymail");
  assert.equal(env.npm_config_audit, "false");
});

test("release smoke verification disables background sync and refuses a changed or existing config", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-release-sync-guard-"));
  const zymailHome = join(root, ".zymail");
  try {
    const config = prepareIsolatedWebuiConfig(zymailHome);
    assert.equal(readFileSync(config, "utf8"), "[webui]\nbackground_sync = false\n");
    assert.doesNotThrow(() => assertIsolatedWebuiConfig(zymailHome));
    assert.throws(() => prepareIsolatedWebuiConfig(zymailHome), { code: "EEXIST" });
    writeFileSync(config, "[webui]\nbackground_sync = true\n");
    assert.throws(() => assertIsolatedWebuiConfig(zymailHome), /background sync guard/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("release verification can create and install a synthetic private sidecar", async () => {
  const { createSyntheticPolicySidecar } = await import("../scripts/release-policy-fixture.js");
  const root = mkdtempSync(join(tmpdir(), "zymail-release-sidecar-"));
  try {
    const archive = createSyntheticPolicySidecar({
      workspace: root,
      outputDirectory: join(root, "packages"),
      appVersion: "1.9.0",
      policyVersion: "1.0.0",
    });
    assert.equal(existsSync(archive), true);
    const installed = await installPolicyPackage({
      packagePath: archive,
      policyRoot: join(root, "installed"),
      appVersion: "1.9.0",
    });
    assert.equal(installed.version, "1.0.0");
    assert.equal(installed.profile, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("release verification prepares and installs a synthetic sidecar only for a neutral bundle", async () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-release-policy-prep-"));
  const bundleRoot = join(root, "bundle");
  const distRoot = join(root, "dist");
  mkdirSync(bundleRoot, { recursive: true });
  mkdirSync(distRoot, { recursive: true });
  const distMarker = join(distRoot, "release-manifest.json");
  writeFileSync(distMarker, "original-dist\n");
  const originalDist = readFileSync(distMarker);
  try {
    const prepared = prepareReleasePolicyVerification({
      bundleRoot,
      workDir: root,
      appVersion: "1.10.0",
      manifestCheck: { ok: true },
    });

    assert.equal(prepared.source, "synthetic-sidecar");
    assert.match(prepared.expectedPolicyVersion, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
    assert.equal(existsSync(prepared.packagePath), true);
    // The sidecar must live outside the extracted bundle: anything added to
    // bundleRoot/packages after the release check reads as an extra file.
    assert.equal(dirname(prepared.packagePath), join(root, "private-policy-packages"));
    assert.equal(existsSync(join(bundleRoot, "packages")), false);
    assert.equal(existsSync(join(bundleRoot, "policies")), false);
    const installed = await installPolicyPackage({
      packagePath: prepared.packagePath,
      policyRoot: join(root, "installed"),
      appVersion: "1.10.0",
    });
    assert.equal(installed.version, prepared.expectedPolicyVersion);
    assert.equal(installed.profile, true);
    assert.deepEqual(readFileSync(distMarker), originalDist);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function packSidecar({ root, outputPath, policyVersion, recipients }) {
  const source = join(root, `sidecar-source-${policyVersion}-${recipients.join("-").length}`);
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "recipient-policy.json"), `${JSON.stringify({
    kind: "zymail-recipient-policy",
    schema_version: 1,
    policy_version: policyVersion,
    protected_recipients: recipients,
  })}\n`);
  writeFileSync(join(source, "product-profile.json"), `${JSON.stringify({
    kind: "zymail-product-profile",
    schema_version: 1,
    profile_id: "embedded-release",
    webmail_url: "https://mail.example.invalid/",
    coremail_api_base: "https://mail.example.invalid/coremail",
    credential_service: "zymail-embedded-release",
    service_name: "com.zymail.webui",
  })}\n`);
  return packPolicyPackage({ inputDir: source, outputPath, repositoryRoot: join(root, "repository") });
}

test("release verification requires a sidecar that matches the embedded policy", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-release-policy-sidecar-"));
  const bundleRoot = join(root, "bundle");
  mkdirSync(join(bundleRoot, "policies"), { recursive: true });
  writeEmbeddedPolicy(bundleRoot, "9.8.7");
  const packages = join(bundleRoot, "packages");
  mkdirSync(packages, { recursive: true });
  const prepare = () => prepareReleasePolicyVerification({
    bundleRoot,
    workDir: root,
    appVersion: "1.15.4",
    manifestCheck: { ok: true },
  });

  try {
    // Internal bundles only refresh an installed policy through the sidecar, so a
    // missing sidecar has to fail the release gate instead of shipping silently.
    assert.throws(prepare, /missing packages\/zymail-private-policy-9\.8\.7\.zip/);

    const mismatchedVersion = join(packages, "zymail-private-policy-9.8.7.zip");
    packSidecar({ root, outputPath: mismatchedVersion, policyVersion: "9.8.6", recipients: ["release-blocked@example.invalid"] });
    assert.throws(prepare, /declares version 9\.8\.6 instead of 9\.8\.7/);

    const mismatchedContent = join(packages, "zymail-private-policy-9.8.7.zip");
    packSidecar({ root, outputPath: mismatchedContent, policyVersion: "9.8.7", recipients: ["someone-else@example.invalid"] });
    assert.throws(prepare, /does not match the embedded recipient policy/);

    const matching = join(packages, "zymail-private-policy-9.8.7.zip");
    packSidecar({ root, outputPath: matching, policyVersion: "9.8.7", recipients: ["release-blocked@example.invalid"] });
    const prepared = prepare();
    assert.equal(prepared.source, "side-by-side");
    assert.equal(prepared.expectedPolicyVersion, "9.8.7");
    assert.equal(prepared.packagePath, matching);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("release verification rejects incomplete or corrupt embedded policy configuration", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-release-policy-invalid-"));
  const incompleteRoot = join(root, "incomplete");
  const corruptRoot = join(root, "corrupt");
  mkdirSync(join(incompleteRoot, "policies"), { recursive: true });
  writeFileSync(join(incompleteRoot, "policies", "recipient-policy.json"), "{}\n");
  mkdirSync(join(corruptRoot, "policies"), { recursive: true });
  writeEmbeddedPolicy(corruptRoot, "9.8.7");
  writeFileSync(join(corruptRoot, "policies", "product-profile.json"), "{\n");
  try {
    for (const bundleRoot of [incompleteRoot, corruptRoot]) {
      assert.throws(
        () => prepareReleasePolicyVerification({
          bundleRoot,
          workDir: root,
          appVersion: "1.10.0",
          manifestCheck: { ok: true },
        }),
        /embedded (?:policy configuration is incomplete|policy or product profile is invalid)/,
      );
      assert.equal(existsSync(join(bundleRoot, "packages")), false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("release verification requires a passing bundle manifest before preparing a neutral sidecar", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-release-policy-gate-"));
  const bundleRoot = join(root, "bundle");
  mkdirSync(bundleRoot, { recursive: true });
  try {
    assert.throws(
      () => prepareReleasePolicyVerification({
        bundleRoot,
        workDir: root,
        appVersion: "1.10.0",
        manifestCheck: { ok: false },
      }),
      /bundle manifest integrity must pass before policy preparation/,
    );
    assert.equal(existsSync(join(bundleRoot, "packages")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("extractZipArchive unpacks UTF-8 filenames and rejects traversal entries", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-zip-extract-"));
  try {
    const validZip = join(root, "valid.zip");
    const validDest = join(root, "valid-out");
    writeFileSync(validZip, Buffer.from(zipSync({
      "一键安装或更新.bat": Buffer.from("@echo off\r\n", "utf8"),
      "scripts/setup.ps1": Buffer.from("Write-Host ok\n", "utf8"),
    })));
    extractZipArchive(validZip, validDest);
    assert.equal(readFileSync(join(validDest, "一键安装或更新.bat"), "utf8"), "@echo off\r\n");
    assert.equal(readFileSync(join(validDest, "scripts", "setup.ps1"), "utf8"), "Write-Host ok\n");

    const unsafeZip = join(root, "unsafe.zip");
    const unsafeDest = join(root, "unsafe-out");
    writeFileSync(unsafeZip, Buffer.from(zipSync({
      "../outside.txt": Buffer.from("escaped\n", "utf8"),
    })));
    assert.throws(() => extractZipArchive(unsafeZip, unsafeDest), /RELEASE_VERIFY_FAILED:.*unsafe path/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("assertPlatformBundleLayout enforces exclusive platform files and launcher modes", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-platform-layout-"));
  const populate = (dir, files) => {
    for (const rel of files) {
      const target = join(dir, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, `${rel}\n`);
    }
  };
  try {
    const winDir = join(root, "windows");
    populate(winDir, PLATFORM_USER_BUNDLE_FILES.windows);
    assert.doesNotThrow(() => assertPlatformBundleLayout({ platform: "windows", root: winDir, hostPlatform: "linux" }));

    const winWithUnix = join(root, "windows-mixed");
    populate(winWithUnix, [...PLATFORM_USER_BUNDLE_FILES.windows, "install.sh"]);
    assert.throws(() => assertPlatformBundleLayout({ platform: "windows", root: winWithUnix }), /must not include macos-linux file install\.sh/);

    const winMissing = join(root, "windows-missing");
    populate(winMissing, PLATFORM_USER_BUNDLE_FILES.windows.filter((file) => file !== "setup.ps1"));
    assert.throws(() => assertPlatformBundleLayout({ platform: "windows", root: winMissing }), /missing platform file setup\.ps1/);

    const unixDir = join(root, "unix");
    populate(unixDir, PLATFORM_USER_BUNDLE_FILES["macos-linux"]);
    if (process.platform !== "win32") {
      chmodSync(join(unixDir, "install.sh"), 0o644);
      assert.throws(() => assertPlatformBundleLayout({ platform: "macos-linux", root: unixDir, hostPlatform: "darwin" }), /is not executable/);
      chmodSync(join(unixDir, "install.sh"), 0o755);
      assert.doesNotThrow(() => assertPlatformBundleLayout({ platform: "macos-linux", root: unixDir, hostPlatform: "darwin" }));
    }
    assert.doesNotThrow(() => assertPlatformBundleLayout({ platform: "macos-linux", root: unixDir, hostPlatform: "win32" }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("assertOuterManifestBundleFiles enforces symmetric platform closure and catches missing or divergent shared files", () => {
  const entry = (path, tag = path) => ({ path, bytes: tag.length, sha256: tag.padEnd(64, "0").slice(0, 64) });
  const shared = [entry("README.md"), entry("policies/recipient-policy.json"), entry("skill/SKILL.md")];
  const unixList = [
    ...shared,
    entry("build-info.json", "user-build"),
    ...PLATFORM_USER_BUNDLE_FILES["macos-linux"].map((file) => entry(file)),
  ];
  const winList = [
    ...shared,
    entry("build-info.json", "windows-build"),
    ...PLATFORM_USER_BUNDLE_FILES.windows.map((file) => entry(file)),
  ];

  assert.doesNotThrow(() => assertOuterManifestBundleFiles({
    files: shared,
    bundle_files: { "macos-linux": unixList, windows: winList },
  }));

  assert.throws(
    () => assertOuterManifestBundleFiles({ files: shared, bundle_files: [] }),
    /missing bundle_files/,
  );
  assert.throws(
    () => assertOuterManifestBundleFiles({
      files: shared,
      bundle_files: { "macos-linux": unixList, windows: winList, extra: [] },
    }),
    /platforms mismatch/,
  );

  // Even if outer `files` shrinks to the intersection when Windows drops a shared file,
  // symmetric difference catches the missing shared entry in Windows.
  const winMissingPolicy = winList.filter((item) => item.path !== "policies/recipient-policy.json");
  assert.throws(
    () => assertOuterManifestBundleFiles({
      files: sharedManifestFiles([unixList, winMissingPolicy]),
      bundle_files: { "macos-linux": unixList, windows: winMissingPolicy },
    }),
    /non-shared entries mismatch/,
  );

  // Divergent hash for a shared file across bundles is also rejected.
  const winDivergentPolicy = winList.map((item) => (
    item.path === "policies/recipient-policy.json" ? entry(item.path, "divergent") : item
  ));
  assert.throws(
    () => assertOuterManifestBundleFiles({
      files: sharedManifestFiles([unixList, winDivergentPolicy]),
      bundle_files: { "macos-linux": unixList, windows: winDivergentPolicy },
    }),
    /non-shared entries mismatch/,
  );

  // Extra undeclared file in a single platform bundle is rejected.
  const unixExtra = [...unixList, entry("stray.txt")];
  assert.throws(
    () => assertOuterManifestBundleFiles({
      files: sharedManifestFiles([unixExtra, winList]),
      bundle_files: { "macos-linux": unixExtra, windows: winList },
    }),
    /non-shared entries mismatch/,
  );
});
