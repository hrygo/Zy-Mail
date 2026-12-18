import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createOfflineBundle, OFFLINE_REQUIRED_FILES } from "../src/install/offline.js";
import { discoverPrivatePolicyPackage } from "../src/policy/discovery.js";
import { legacyPolicyRoots, migrateLegacyPolicy } from "../src/policy/migration.js";
import { installPolicyPackage, packPolicyPackage } from "../src/policy/package.js";
import { preparePolicyForInstall } from "../src/policy/provision.js";
import { getPolicyStatus } from "../src/policy/recipient-policy.js";
import { buildReleaseManifest, verifyReleaseManifest } from "../src/release/manifest.js";

function policyDocument(version) {
  return JSON.stringify({
    kind: "zymail-recipient-policy",
    schema_version: 1,
    policy_version: version,
    protected_recipients: ["protected@example.invalid"],
  }, null, 2) + "\n";
}

function profileDocument(profileId = "bundle-profile") {
  return JSON.stringify({
    kind: "zymail-product-profile",
    schema_version: 1,
    profile_id: profileId,
    webmail_url: "https://mail.example.invalid/",
    coremail_api_base: "https://mail.example.invalid/coremail",
    credential_service: "bundle-mail",
    service_name: "com.zymail.webui",
  }, null, 2) + "\n";
}

function offlinePolicyFixture(t, {
  recipients = [], includeProfile = true, includePolicy = true, profileContent = profileDocument("offline-default"),
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "zymail-offline-policy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const appVersion = "1.19.9";
  const releaseRoot = join(root, "release");
  const policyRoot = join(root, "home", "policies");
  const policyPath = join(policyRoot, "recipient-policy.json");
  const profilePath = join(policyRoot, "product-profile.json");
  const offlinePath = join(releaseRoot, "packages", `zymail-${appVersion}-offline.tgz`);
  const files = OFFLINE_REQUIRED_FILES.map((path) => ({ path, content: Buffer.from("fixture") }));
  if (includePolicy) files.push({
    path: "node_modules/zymail/policies/recipient-policy.json",
    content: Buffer.from(JSON.stringify({ ...JSON.parse(policyDocument("1.0.0")), protected_recipients: recipients })),
  });
  if (includeProfile) files.push({
    path: "node_modules/zymail/policies/product-profile.json",
    content: Buffer.from(profileContent),
  });
  const { archive } = createOfflineBundle({ version: appVersion, files });
  mkdirSync(join(releaseRoot, "packages"), { recursive: true });
  writeFileSync(offlinePath, archive);
  const manifest = buildReleaseManifest({ root: releaseRoot, cliVersion: appVersion, skillVersion: appVersion, contractVersion: "1.0" });
  assert.equal(verifyReleaseManifest({ root: releaseRoot, manifest }).ok, true);
  return {
    archive, offlinePath, appVersion, releaseRoot, verifiedReleaseManifest: manifest, policyRoot, policyPath, profilePath,
    // The test-only synthetic policy does not apply to a real first install.
    currentStatusImpl: () => existsSync(policyPath) ? getPolicyStatus({ policyPath }) : { status: "unavailable" },
  };
}

test("first install provisions manifest-bound offline defaults with transactional rollback", async (t) => {
  const options = offlinePolicyFixture(t);
  const result = await preparePolicyForInstall(options);

  assert.equal(result.status, "installed");
  assert.equal(result.policy_ready, true);
  assert.equal(result.profile_ready, true);
  assert.deepEqual(JSON.parse(readFileSync(options.policyPath, "utf8")).protected_recipients, []);
  assert.equal(JSON.parse(readFileSync(options.profilePath, "utf8")).profile_id, "offline-default");
  await result.rollback();
  assert.equal(existsSync(options.policyPath), false);
  assert.equal(existsSync(options.profilePath), false);
});

test("offline defaults preserve an already installed profile", async (t) => {
  const options = offlinePolicyFixture(t);
  mkdirSync(options.policyRoot, { recursive: true });
  const existingProfile = profileDocument("existing-organization");
  writeFileSync(options.profilePath, existingProfile);

  const result = await preparePolicyForInstall(options);
  assert.equal(result.policy_ready, true);
  assert.equal(readFileSync(options.profilePath, "utf8"), existingProfile);
});

test("offline defaults preserve an existing recipient policy even when replacement is enabled", async (t) => {
  const options = offlinePolicyFixture(t);
  mkdirSync(options.policyRoot, { recursive: true });
  const existing = policyDocument("0.1.0");
  writeFileSync(options.policyPath, existing);

  const result = await preparePolicyForInstall({ ...options, replaceExistingPolicy: true });
  assert.equal(result.policy_ready, true);
  assert.equal(readFileSync(options.policyPath, "utf8"), existing);
});

test("offline defaults require the exact verified platform manifest entry", async (t) => {
  const options = offlinePolicyFixture(t);
  const result = await preparePolicyForInstall({ ...options, verifiedReleaseManifest: null });
  assert.equal(result.policy_ready, false);
  assert.equal(existsSync(options.policyPath), false);

  const alteredArchive = Buffer.from(options.archive);
  alteredArchive[alteredArchive.length - 1] ^= 1;
  writeFileSync(options.offlinePath, alteredArchive);
  await assert.rejects(() => preparePolicyForInstall(options), { code: "OFFLINE_PACKAGE_INVALID" });
  assert.equal(existsSync(options.policyPath), false);
});

test("offline defaults reject partial, invalid, oversized or nonempty policy bundles", async (t) => {
  for (const fixture of [
    { includeProfile: false },
    { includePolicy: false },
    { profileContent: "not JSON" },
    { profileContent: profileDocument("offline-default").padEnd(65537) },
    { recipients: ["secret@example.invalid"] },
  ]) {
    const options = offlinePolicyFixture(t, fixture);
    await assert.rejects(() => preparePolicyForInstall(options), (error) =>
      error.code === "OFFLINE_PACKAGE_INVALID" && !error.message.includes("secret@example.invalid"));
    assert.equal(existsSync(options.policyPath), false);
    assert.equal(existsSync(options.profilePath), false);
  }
});

test("an existing release without offline defaults is unchanged", async (t) => {
  const options = offlinePolicyFixture(t, { includeProfile: false, includePolicy: false });
  const result = await preparePolicyForInstall(options);
  assert.equal(result.policy_ready, false);
  assert.equal(existsSync(options.policyPath), false);
  assert.equal(existsSync(options.profilePath), false);
});

test("private policy discovery only considers fixed side-by-side package names", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-policy-discovery-"));
  const packages = join(root, "packages");
  mkdirSync(packages);
  writeFileSync(join(packages, "zymail-private-policy-1.2.0.zip"), "zip");
  writeFileSync(join(packages, "unrelated-secret.txt"), "secret");
  writeFileSync(join(packages, "zymail-private-policy-latest.zip"), "secret");

  const result = discoverPrivatePolicyPackage({ packageRoots: [packages] });
  assert.equal(result.status, "found");
  assert.equal(result.packagePath, join(packages, "zymail-private-policy-1.2.0.zip"));
  assert.equal(discoverPrivatePolicyPackage({ packageRoots: [root] }).status, "unavailable");
});

test("policy provisioning installs the side-by-side package on a machine that has no policy yet", async () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-policy-provision-"));
  const packagePath = join(root, "packages", "zymail-private-policy-1.1.0.zip");
  mkdirSync(join(root, "packages"));
  writeFileSync(packagePath, "not-a-real-package");
  const policyPath = join(root, "policies", "recipient-policy.json");

  const calls = [];
  const result = await preparePolicyForInstall({
    packageRoots: [join(root, "packages")],
    policyRoot: join(root, "policies"),
    policyPath,
    appVersion: "1.8.4",
    installPackageImpl: async (options) => {
      calls.push(options);
      return { status: "installed", version: "1.1.0" };
    },
    currentStatusImpl: () => ({ status: "unavailable", available: false, policy_version: null, expires_at: null }),
    profileStatusImpl: () => ({ status: "ready" }),
  });

  assert.equal(result.status, "installed");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].packagePath, packagePath);
  assert.equal(calls[0].update, false);
});

test("policy provisioning installs embedded release policy and profile without a sidecar", async () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-embedded-policy-provision-"));
  const embedded = join(root, "embedded");
  const policyRoot = join(root, "policies");
  mkdirSync(embedded);
  writeFileSync(join(embedded, "recipient-policy.json"), policyDocument("1.0.0"));
  writeFileSync(join(embedded, "product-profile.json"), JSON.stringify({
    kind: "zymail-product-profile",
    schema_version: 1,
    profile_id: "embedded-test",
    webmail_url: "https://mail.example.invalid/",
    coremail_api_base: "https://mail.example.invalid/coremail",
    credential_service: "embedded-mail",
    service_name: "com.zymail.webui",
  }) + "\n");
  try {
    const result = await preparePolicyForInstall({
      embeddedPolicyRoot: embedded,
      policyRoot,
      policyPath: join(policyRoot, "recipient-policy.json"),
      profilePath: join(policyRoot, "product-profile.json"),
      appVersion: "1.9.7",
      migrateImpl: async () => ({ status: "unavailable" }),
      currentStatusImpl: () => ({ status: "unavailable", available: false, policy_version: null, expires_at: null }),
      profileStatusImpl: () => ({ status: "ready" }),
    });
    assert.equal(result.status, "installed");
    assert.equal(result.source, "embedded");
    assert.equal(result.policy_ready, true);
    assert.equal(result.profile_ready, true);
    assert.equal(readFileSync(join(policyRoot, "recipient-policy.json"), "utf8").includes("protected@example.invalid"), true);
    assert.equal(readFileSync(join(policyRoot, "product-profile.json"), "utf8").includes("embedded-test"), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an explicit missing private package is actionable instead of falling through to migration", async () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-policy-explicit-missing-"));
  try {
    await assert.rejects(
      () => preparePolicyForInstall({ packagePath: join(root, "missing.zip"), packageRoots: [] }),
      (error) => error.code === "POLICY_PACKAGE_UNAVAILABLE",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("legacy migration keeps the installed list ahead of a bundled default", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "zymail-policy-migration-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const legacyRoot = join(root, "legacy", "node_modules", "zymail");
  const policyRoot = join(root, "policies");
  mkdirSync(join(legacyRoot, "src"), { recursive: true });
  writeFileSync(join(legacyRoot, "src", "constants.js"), [
    "const PROTECTED_EMAILS = new Set([\"protected@example.invalid\"]);",
    "export { PROTECTED_EMAILS };",
    "",
  ].join("\n"));
  writeFileSync(join(legacyRoot, "src", "product-profile.js"), [
    "const WEBMAIL_URL = \"https://mail.example.invalid/\";",
    "export const PRODUCT_PROFILE = Object.freeze({",
    "  webmailUrl: WEBMAIL_URL,",
    "  coremailApiBase: \"https://mail.example.invalid/coremail\",",
    "  credentialService: \"product-mail\",",
    "  serviceName: \"com.zymail.webui\",",
    "});",
    "",
  ].join("\n"));

  const releaseRoot = join(root, "release");
  const bundlePackages = join(releaseRoot, "packages");
  const source = join(root, "defaults");
  mkdirSync(source);
  mkdirSync(bundlePackages, { recursive: true });
  writeFileSync(join(source, "recipient-policy.json"), policyDocument("1.1.0").replace("protected@example.invalid", "default@example.invalid"));
  await packPolicyPackage({
    inputDir: source, outputPath: join(bundlePackages, "zymail-private-policy-1.1.0.zip"), repositoryRoot: join(root, "repository"),
  });
  const policyPath = join(policyRoot, "recipient-policy.json");
  const result = await preparePolicyForInstall({
    releaseRoot,
    packageRoots: [bundlePackages],
    legacyRoots: [join(root, "legacy")],
    policyRoot,
    policyPath,
    replaceExistingPolicy: true,
    currentStatusImpl: () => existsSync(policyPath) ? getPolicyStatus({ policyPath }) : { status: "unavailable" },
  });
  assert.equal(result.status, "migrated");
  assert.equal(result.policy_version, "0.0.0-migrated");
  assert.deepEqual(JSON.parse(readFileSync(policyPath, "utf8")).protected_recipients, ["protected@example.invalid"]);
  assert.equal(existsSync(join(policyRoot, "current.json")), true);
  assert.doesNotMatch(readFileSync(join(policyRoot, "recipient-policy.json"), "utf8"), /constants\.js/);

  const reused = await migrateLegacyPolicy({ legacyRoots: [join(root, "legacy")], policyRoot });
  assert.equal(reused.status, "reused");
});

test("legacy policy roots include the historical global npm package", () => {
  assert.deepEqual(legacyPolicyRoots({
    paths: { currentLink: "/app/current", previousLink: "/app/previous", versionsDir: "/app/versions" },
    npmGlobalPrefix: "/usr/local",
    platform: "linux",
  }), ["/app/current", "/app/previous", "/app/versions", "/usr/local/node_modules/zymail"]);
});

// The recipient list is operator data the WebUI owns. Reinstalling or upgrading the
// product used to let a sidecar travelling inside `packages/` replace it as soon as the
// shipped version was higher; an upgrade that silently drops the user's list is
// unrecoverable, so the installed policy now wins and the newer package is only reported.
test("an upgrade keeps an installed recipient policy even when the bundle ships a newer sidecar", async () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-policy-bundle-upgrade-"));
  const repositoryRoot = join(root, "repository");
  const pack = async (version, outputPath) => {
    const source = join(root, `source-${version}`);
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "recipient-policy.json"), policyDocument(version));
    await packPolicyPackage({ inputDir: source, outputPath, repositoryRoot });
  };

  const policyRoot = join(root, "policies");
  const policyPath = join(policyRoot, "recipient-policy.json");
  const installedPackage = join(root, "installed", "zymail-private-policy-1.0.0.zip");
  mkdirSync(join(root, "installed"), { recursive: true });
  await pack("1.0.0", installedPackage);
  await installPolicyPackage({ packagePath: installedPackage, policyRoot, policyPath, appVersion: "1.15.2" });
  assert.equal(JSON.parse(readFileSync(policyPath, "utf8")).policy_version, "1.0.0");
  const installedBytes = readFileSync(policyPath, "utf8");

  const bundlePackages = join(root, "bundle", "packages");
  mkdirSync(bundlePackages, { recursive: true });
  await pack("1.1.0", join(bundlePackages, "zymail-private-policy-1.1.0.zip"));

  const result = await preparePolicyForInstall({
    packageRoots: [bundlePackages],
    policyRoot,
    policyPath,
    profilePath: join(policyRoot, "product-profile.json"),
    legacyRoots: [],
    appVersion: "1.15.3",
    profileStatusImpl: () => ({ status: "ready" }),
  });

  assert.equal(result.status, "reused");
  assert.equal(result.policy_ready, true);
  assert.equal(result.policy_version, "1.0.0");
  assert.equal(result.policy_package_available?.version, "1.1.0");
  assert.equal(result.policy_package_available?.source, "side-by-side");
  assert.equal(result.policy_update_available, undefined);
  assert.equal(readFileSync(policyPath, "utf8"), installedBytes);
});

test("a bundled sidecar preserves an installed policy even when explicitly selected for replacement", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "zymail-policy-bundle-replace-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repositoryRoot = join(root, "repository");
  const pack = async (version, outputPath) => {
    const source = join(root, `source-${version}`);
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "recipient-policy.json"), policyDocument(version));
    await packPolicyPackage({ inputDir: source, outputPath, repositoryRoot });
  };

  const policyRoot = join(root, "policies");
  const policyPath = join(policyRoot, "recipient-policy.json");
  const installedPackage = join(root, "installed", "zymail-private-policy-1.0.0.zip");
  mkdirSync(join(root, "installed"), { recursive: true });
  await pack("1.0.0", installedPackage);
  await installPolicyPackage({ packagePath: installedPackage, policyRoot, policyPath, appVersion: "1.15.2" });

  const releaseRoot = join(root, "bundle");
  const bundlePackages = join(releaseRoot, "packages");
  mkdirSync(bundlePackages, { recursive: true });
  const bundledPackage = join(bundlePackages, "zymail-private-policy-1.1.0.zip");
  await pack("1.1.0", bundledPackage);
  const installedBytes = readFileSync(policyPath);

  const options = {
    releaseRoot,
    packageRoots: [bundlePackages],
    policyRoot,
    policyPath,
    profilePath: join(policyRoot, "product-profile.json"),
    legacyRoots: [],
    appVersion: "1.15.3",
    replaceExistingPolicy: true,
    profileStatusImpl: () => ({ status: "ready" }),
  };
  for (const packagePath of ["", bundledPackage]) {
    const preserved = await preparePolicyForInstall({ ...options, packagePath });
    assert.equal(preserved.status, "reused");
    assert.equal(preserved.policy_version, "1.0.0");
    assert.deepEqual(readFileSync(policyPath), installedBytes);
  }

  const externalPackage = join(root, "zymail-private-policy-1.2.0.zip");
  await pack("1.2.0", externalPackage);
  const result = await preparePolicyForInstall({ ...options, packagePath: externalPackage });
  assert.equal(result.status, "updated");
  assert.equal(result.policy_version, "1.2.0");
  assert.equal(JSON.parse(readFileSync(policyPath, "utf8")).policy_version, "1.2.0");
});

test("a packaged default cannot replace an empty file or a policy with only its pointer left", async (t) => {
  const options = offlinePolicyFixture(t);
  mkdirSync(options.policyRoot, { recursive: true });
  const pointerPath = join(options.policyRoot, "current.json");
  writeFileSync(options.policyPath, "");
  const empty = await preparePolicyForInstall({ ...options, replaceExistingPolicy: true });
  assert.equal(empty.policy_ready, false);
  assert.equal(readFileSync(options.policyPath, "utf8"), "");

  rmSync(options.policyPath);
  const pointer = '{"policy_version":"1.0.0"}\n';
  writeFileSync(pointerPath, pointer);
  const missing = await preparePolicyForInstall({ ...options, replaceExistingPolicy: true });
  assert.equal(missing.policy_ready, false);
  assert.equal(existsSync(options.policyPath), false);
  assert.equal(readFileSync(pointerPath, "utf8"), pointer);
});

test("bundled policy installation and rollback keep policy edits made after preflight", async (t) => {
  const options = offlinePolicyFixture(t);
  const releaseRoot = options.releaseRoot;
  const source = join(releaseRoot, "fixture");
  mkdirSync(source);
  writeFileSync(join(source, "recipient-policy.json"), policyDocument("1.1.0"));
  const packages = join(releaseRoot, "packages");
  const bundledPackage = join(packages, "zymail-private-policy-1.1.0.zip");
  await packPolicyPackage({ inputDir: source, outputPath: bundledPackage, repositoryRoot: join(releaseRoot, "repository") });

  const applied = await preparePolicyForInstall(options);
  const edited = policyDocument("1.0.0").replace("protected@example.invalid", "retained@example.invalid");
  writeFileSync(options.policyPath, edited);
  await assert.rejects(applied.rollback(), { code: "POLICY_TRANSACTION_CONFLICT" });
  assert.equal(readFileSync(options.policyPath, "utf8"), edited);

  const nextPolicyRoot = join(releaseRoot, "local-policy");
  const nextPolicyPath = join(nextPolicyRoot, "recipient-policy.json");
  const concurrent = await preparePolicyForInstall({
    releaseRoot,
    packageRoots: [packages],
    policyRoot: nextPolicyRoot,
    policyPath: nextPolicyPath,
    currentStatusImpl: () => existsSync(nextPolicyPath) ? getPolicyStatus({ policyPath: nextPolicyPath }) : { status: "unavailable" },
    installPackageImpl: async (installOptions) => {
      mkdirSync(nextPolicyRoot);
      writeFileSync(nextPolicyPath, edited);
      return installPolicyPackage(installOptions);
    },
  });
  assert.equal(concurrent.status, "reused");
  assert.equal(readFileSync(nextPolicyPath, "utf8"), edited);
});

test("an unreadable installed policy is left byte-for-byte in place instead of being replaced", async () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-policy-damaged-"));
  const repositoryRoot = join(root, "repository");
  const policyRoot = join(root, "policies");
  const policyPath = join(policyRoot, "recipient-policy.json");
  mkdirSync(policyRoot, { recursive: true });
  const damaged = "{ not a policy document, hand-edited\n";
  writeFileSync(policyPath, damaged);

  const source = join(root, "source");
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "recipient-policy.json"), policyDocument("1.1.0"));
  const bundlePackages = join(root, "bundle", "packages");
  mkdirSync(bundlePackages, { recursive: true });
  await packPolicyPackage({ inputDir: source, outputPath: join(bundlePackages, "zymail-private-policy-1.1.0.zip"), repositoryRoot });

  const result = await preparePolicyForInstall({
    packageRoots: [bundlePackages],
    policyRoot,
    policyPath,
    profilePath: join(policyRoot, "product-profile.json"),
    legacyRoots: [],
    appVersion: "1.15.3",
    profileStatusImpl: () => ({ status: "ready" }),
  });

  assert.equal(result.status, "reused");
  assert.equal(result.policy_ready, false);
  assert.equal(result.policy_error, "POLICY_INVALID");
  assert.equal(result.policy_package_available?.version, "1.1.0");
  assert.equal(readFileSync(policyPath, "utf8"), damaged);
});

// Regression watch: an expired installed policy plus a same-version sidecar used to abort
// the whole install with POLICY_UPDATE_NOT_NEWER, because the reuse branch only covered the
// "ready" state while the install branch demanded a strictly newer version.
test("an expired installed policy does not abort the upgrade and is not replaced", async () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-policy-expired-"));
  const repositoryRoot = join(root, "repository");
  const issuedAt = new Date("2020-01-01T00:00:00.000Z");
  const source = join(root, "source");
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "recipient-policy.json"), `${JSON.stringify({
    kind: "zymail-recipient-policy",
    schema_version: 1,
    policy_version: "1.0.0",
    match_mode: "exact_email",
    issued_at: issuedAt.toISOString(),
    expires_at: "2020-06-01T00:00:00.000Z",
    protected_recipients: ["protected@example.invalid"],
  }, null, 2)}\n`);

  const policyRoot = join(root, "policies");
  const policyPath = join(policyRoot, "recipient-policy.json");
  const installedPackage = join(root, "installed", "zymail-private-policy-1.0.0.zip");
  mkdirSync(join(root, "installed"), { recursive: true });
  await packPolicyPackage({ inputDir: source, outputPath: installedPackage, repositoryRoot, now: issuedAt });
  await installPolicyPackage({ packagePath: installedPackage, policyRoot, policyPath, now: issuedAt, appVersion: "1.15.2" });
  const expiredBytes = readFileSync(policyPath, "utf8");

  const bundlePackages = join(root, "bundle", "packages");
  mkdirSync(bundlePackages, { recursive: true });
  await packPolicyPackage({ inputDir: source, outputPath: join(bundlePackages, "zymail-private-policy-1.0.0.zip"), repositoryRoot, now: issuedAt });

  const result = await preparePolicyForInstall({
    packageRoots: [bundlePackages],
    policyRoot,
    policyPath,
    profilePath: join(policyRoot, "product-profile.json"),
    legacyRoots: [],
    appVersion: "1.15.3",
    profileStatusImpl: () => ({ status: "ready" }),
  });

  assert.equal(result.status, "reused");
  assert.equal(result.policy_ready, false);
  assert.equal(result.policy_version, "1.0.0");
  assert.equal(result.policy_error, "POLICY_EXPIRED");
  assert.equal(result.policy_expires_at, "2020-06-01T00:00:00.000Z");
  assert.equal(readFileSync(policyPath, "utf8"), expiredBytes);
});

// Preserving the list used to strand the profile: the install reported "profile 可能也还没装"
// while every documented route refused to install it, because replacing the list was the only
// path that ever wrote a profile. The profile is organization data from the same artifact.
test("an upgrade installs the profile from the bundled package without touching the preserved list", async () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-policy-profile-repair-"));
  const repositoryRoot = join(root, "repository");
  const policyRoot = join(root, "policies");
  const policyPath = join(policyRoot, "recipient-policy.json");
  const profilePath = join(policyRoot, "product-profile.json");

  const installedSource = join(root, "installed-source");
  mkdirSync(installedSource, { recursive: true });
  writeFileSync(join(installedSource, "recipient-policy.json"), policyDocument("1.0.0"));
  const installedPackage = join(root, "installed", "zymail-private-policy-1.0.0.zip");
  mkdirSync(join(root, "installed"), { recursive: true });
  await packPolicyPackage({ inputDir: installedSource, outputPath: installedPackage, repositoryRoot });
  await installPolicyPackage({ packagePath: installedPackage, policyRoot, policyPath, appVersion: "1.16.0" });
  const installedBytes = readFileSync(policyPath, "utf8");
  assert.equal(existsSync(profilePath), false);

  const bundleSource = join(root, "bundle-source");
  mkdirSync(bundleSource, { recursive: true });
  writeFileSync(join(bundleSource, "recipient-policy.json"), policyDocument("1.0.0"));
  writeFileSync(join(bundleSource, "product-profile.json"), profileDocument());
  const bundlePackages = join(root, "bundle", "packages");
  mkdirSync(bundlePackages, { recursive: true });
  await packPolicyPackage({ inputDir: bundleSource, outputPath: join(bundlePackages, "zymail-private-policy-1.0.0.zip"), repositoryRoot });

  const result = await preparePolicyForInstall({
    packageRoots: [bundlePackages],
    policyRoot,
    policyPath,
    profilePath,
    legacyRoots: [],
    appVersion: "1.16.0",
    // The node test runner enables the synthetic "no profile file" fallback, so a fixture has
    // to report readiness the way production does: by looking at the file.
    profileStatusImpl: () => ({ status: existsSync(profilePath) ? "ready" : "unavailable" }),
  });

  assert.equal(result.status, "reused");
  assert.equal(result.policy_version, "1.0.0");
  assert.equal(result.policy_ready, true);
  assert.equal(result.profile_ready, true);
  assert.equal(result.profile_installed_from_package, true);
  assert.equal(readFileSync(policyPath, "utf8"), installedBytes);
  assert.match(readFileSync(profilePath, "utf8"), /bundle-profile/);
  // Installing a profile must not leave the pointer and the file disagreeing: the gate that the
  // operator's next send depends on has to stay readable.
  assert.equal(installedPolicyStatus(policyPath), "ready");
  assert.equal(JSON.parse(readFileSync(join(policyRoot, "current.json"), "utf8")).profile_present, true);
});

test("restoring a required profile makes an unreadable installed policy readable again", async () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-policy-profile-required-"));
  const repositoryRoot = join(root, "repository");
  const policyRoot = join(root, "policies");
  const policyPath = join(policyRoot, "recipient-policy.json");
  const profilePath = join(policyRoot, "product-profile.json");

  const source = join(root, "source");
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "recipient-policy.json"), policyDocument("1.0.0"));
  writeFileSync(join(source, "product-profile.json"), profileDocument("installed-profile"));
  const installedPackage = join(root, "installed", "zymail-private-policy-1.0.0.zip");
  mkdirSync(join(root, "installed"), { recursive: true });
  await packPolicyPackage({ inputDir: source, outputPath: installedPackage, repositoryRoot });
  await installPolicyPackage({ packagePath: installedPackage, policyRoot, policyPath, appVersion: "1.16.0" });

  // The pointer records that a profile belongs to this policy, so a missing file invalidates it.
  rmSync(profilePath);
  assert.equal(installedPolicyStatus(policyPath), "invalid");

  const bundlePackages = join(root, "bundle", "packages");
  mkdirSync(bundlePackages, { recursive: true });
  await packPolicyPackage({ inputDir: source, outputPath: join(bundlePackages, "zymail-private-policy-1.0.0.zip"), repositoryRoot });

  const result = await preparePolicyForInstall({
    packageRoots: [bundlePackages],
    policyRoot,
    policyPath,
    profilePath,
    legacyRoots: [],
    appVersion: "1.16.0",
    profileStatusImpl: () => ({ status: existsSync(profilePath) ? "ready" : "unavailable" }),
  });

  assert.equal(result.status, "reused");
  assert.equal(result.policy_ready, true);
  assert.equal(result.profile_ready, true);
  assert.equal(result.policy_error, undefined);
  assert.equal(result.policy_version, "1.0.0");
  assert.equal(existsSync(profilePath), true);
  assert.equal(installedPolicyStatus(policyPath), "ready");
});

test("an explicitly supplied external policy repairs a policy file that cannot be read", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "zymail-policy-damaged-replace-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repositoryRoot = join(root, "repository");
  const policyRoot = join(root, "policies");
  const policyPath = join(policyRoot, "recipient-policy.json");
  mkdirSync(policyRoot, { recursive: true });
  writeFileSync(policyPath, "{ hand-edited and unreadable\n");

  const source = join(root, "source");
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "recipient-policy.json"), policyDocument("1.1.0"));
  const packagePath = join(root, "zymail-private-policy-1.1.0.zip");
  await packPolicyPackage({ inputDir: source, outputPath: packagePath, repositoryRoot });

  const result = await preparePolicyForInstall({
    packagePath,
    policyRoot,
    policyPath,
    profilePath: join(policyRoot, "product-profile.json"),
    legacyRoots: [],
    appVersion: "1.16.0",
    replaceExistingPolicy: true,
  });

  assert.equal(result.status, "installed");
  assert.equal(result.policy_version, "1.1.0");
  assert.equal(result.policy_ready, true);
  assert.equal(JSON.parse(readFileSync(policyPath, "utf8")).policy_version, "1.1.0");
});

/** Read the installed gate the same way the provisioner does, without going through prepare. */
function installedPolicyStatus(policyPath) {
  return getPolicyStatus({ policyPath }).status;
}
