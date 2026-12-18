import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  assertReleaseDirectory,
  isReleaseArtifactFile,
  releaseArtifactFileNames,
} from "../src/release/artifacts.js";
import { computeBuildIdentity, releaseBuildSummary } from "../src/release/build-identity.js";
import { ONLINE_USER_LAUNCHERS } from "../src/release/bundle-layout.js";
import { writeInternalReleaseFiles } from "../src/release/internal-config.js";

const root = resolve(import.meta.dirname, "..");

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function writeChecksums(releaseRoot, names) {
  writeFileSync(join(releaseRoot, "SHA256SUMS"), names
    .filter((name) => name !== "SHA256SUMS")
    .map((name) => `${sha256(join(releaseRoot, name))}  ${name}`)
    .join("\n") + "\n");
}

function createReleaseFixture() {
  const releaseRoot = mkdtempSync(join(tmpdir(), "zymail-release-"));
  const version = "1.18.2";
  const names = releaseArtifactFileNames({ name: "zymail", version });
  const artifactNames = names.slice(0, 4);
  for (const name of artifactNames) writeFileSync(join(releaseRoot, name), `release fixture ${name}\n`);
  const manifest = {
    schema_version: 2,
    name: "zymail",
    version,
    build: releaseBuildSummary(computeBuildIdentity({ version,
      sourceRevision: "b".repeat(40), buildKind: "user" })),
    artifacts: artifactNames.map((file) => ({
      file,
      bytes: readFileSync(join(releaseRoot, file)).length,
      sha256: sha256(join(releaseRoot, file)),
    })),
  };
  writeFileSync(join(releaseRoot, "release-manifest.json"), JSON.stringify(manifest) + "\n");
  writeChecksums(releaseRoot, names);
  assert.equal(assertReleaseDirectory({ distDir: releaseRoot }).ok, true,
    "each negative case starts from a valid identity and artifact inventory");
  return { releaseRoot, names };
}

test("release artifact names are explicit and contain no private package slot", () => {
  const names = releaseArtifactFileNames({ name: "zymail", version: "1.8.4" });
  assert.deepEqual(names, [
    "zymail-1.8.4.tgz",
    "zymail-1.8.4-macos-linux.tar.gz",
    "zymail-1.8.4-windows.zip",
    "zymail-1.8.4-source.tar.gz",
    "release-manifest.json",
    "SHA256SUMS",
  ]);
  assert.equal(names.some((name) => name.includes("private-policy")), false);
  assert.equal(isReleaseArtifactFile("zymail-1.8.4.tgz", "zymail"), true);
  assert.equal(isReleaseArtifactFile("private-policy.zip", "zymail"), false);
});

test("candidate CI is manual, read-only and shares one build across four native runners", () => {
  const workflow = readFileSync(resolve(root, ".github/workflows/release-validation.yml"), "utf8");
  assert.match(workflow, /^on:\n  workflow_dispatch:\n    inputs:\n      policy_mode:\n        description: [^\n]+\n        required: true\n        type: choice\n        default: sanitized\n        options:\n          - sanitized\n\n/m);
  assert.match(workflow, /^permissions:\n  contents: read\n\n/m);
  assert.match(workflow, /^env:\n  CANDIDATE_POLICY_MODE: \$\{\{ inputs\.policy_mode \}\}\n\n/m);
  assert.match(workflow, /if: github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /cancel-in-progress: false/);
  assert.equal(workflow.match(/node scripts\/github-enterprise-policy\.mjs build/g)?.length, 1);
  assert.match(workflow, /runs-on: ubuntu-24\.04\n    timeout-minutes: 15/);
  assert.match(workflow, /CANDIDATE_PLATFORM: linux\n      CANDIDATE_ARCH: x64/);
  assert.match(workflow, /runner: windows-2025\s+platform: win32\s+arch: x64\s+minutes: 12/);
  assert.match(workflow, /runner: windows-11-arm\s+platform: win32\s+arch: arm64\s+minutes: 12/);
  assert.match(workflow, /runner: macos-26\s+platform: darwin\s+arch: arm64\s+minutes: 15/);
  assert.match(workflow, /architecture: \$\{\{ matrix\.arch \}\}/);
  assert.match(workflow, /smoke:\n[\s\S]*?needs: build/);
  assert.match(workflow, /artifact-ids: \$\{\{ needs\.build\.outputs\.artifact-id \}\}/);
  assert.match(workflow, /CANDIDATE_MANIFEST_SHA256: \$\{\{ needs\.build\.outputs\.manifest-sha256 \}\}/);
  assert.match(workflow, /id: artifacts\n        timeout-minutes: 1\n        env:\n          CANDIDATE_POLICY_SHA256: \$\{\{ steps\.build\.outputs\.policy-package-sha256 \}\}\n        run: \|/);
  assert.equal(workflow.match(/\bCANDIDATE_POLICY_SHA256:/g)?.length, 1);
  assert.match(workflow, /path: \$\{\{ steps\.artifacts\.outputs\.files \}\}/);
  assert.match(workflow, /sha256sum -c SHA256SUMS/);
  assert.match(workflow, /node scripts\/verify-release\.js/g);
  assert.match(workflow, /\\scripts\\verify-windows-release\.ps1\b/);
  assert.match(workflow, /if: matrix\.platform == 'win32'[\s\S]*git config --global core\.autocrlf false[\s\S]*Checkout code/);
  assert.match(readFileSync(resolve(root, ".gitattributes"), "utf8"), /^skill\/references\/command-reference\.md text eol=lf$/m);
  assert.equal(workflow.match(/persist-credentials: false/g)?.length, 2);
  assert.equal(workflow.match(/retention-days: 1/g)?.length, 3);
  assert.equal(existsSync(resolve(root, "scripts/verify-release-artifacts.js")), true);
  assert.equal(existsSync(resolve(root, "scripts/public-release.js")), false);
  assert.doesNotMatch(workflow, /find\s+dist|path:\s+dist\/\*|dist[\\/]public/);
  assert.doesNotMatch(workflow, /signing|private-policy|signature\.ed25519|deny.?pattern|gh release|npm publish|fetch-depth: 0/i);
});

test("public release candidate workflow is sanitized-only and reads no repository secrets", () => {
  const candidate = readFileSync(resolve(root, ".github/workflows/release-validation.yml"), "utf8");
  const quickCheck = readFileSync(resolve(root, ".github/workflows/ci.yml"), "utf8");
  assert.doesNotMatch(candidate, /\bsecrets\./);
  assert.doesNotMatch(candidate, /\bZYMAIL_ENTERPRISE_POLICY_B64\b/);
  assert.doesNotMatch(candidate, /^\s+- enterprise$/m);
  assert.match(candidate, /        id: build\n        timeout-minutes: 8\n        run: node scripts\/github-enterprise-policy\.mjs build/);
  assert.doesNotMatch(quickCheck, /\bsecrets\.|ZYMAIL_ENTERPRISE_POLICY_B64/);
});

test("Unix and Windows final-bundle verification exercise embedded profile and policy", () => {
  const unixVerifier = readFileSync(resolve(root, "scripts/verify-release.js"), "utf8");
  const windowsVerifier = readFileSync(resolve(root, "scripts/verify-windows-release.ps1"), "utf8");

  assert.match(unixVerifier, /allowInternalConfig:\s*true/);
  assert.match(unixVerifier, /embedded-profile-policy-ready/);
  assert.match(windowsVerifier, /policies\\product-profile\.json/);
  assert.match(windowsVerifier, /policies\\recipient-policy\.json/);
  assert.match(windowsVerifier, /policy[',\"]+\s*[,'\"]status/);
});

test("Windows smoke reads the embedded policy version and requires browser launch evidence", (t) => {
  const fixture = mkdtempSync(join(tmpdir(), "zymail-windows-policy-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const { policy } = writeInternalReleaseFiles({ outputDir: fixture, skipInternalConfig: true });
  assert.equal(policy.policy_version, "0.0.0");
  assert.deepEqual(policy.protected_recipients, []);

  const script = readFileSync(resolve(root, "scripts/verify-windows-release.ps1"), "utf8");
  assert.match(script, /\$expectedPolicyVersion = .*ConvertFrom-Json\)\.policy_version/);
  assert.equal([...script.matchAll(/\.policy_version -eq \$expectedPolicyVersion/g)].length, 2);
  assert.match(script, /\$firstSetup\.Json\.browser\.code -eq 'BROWSER_READY'/);
  assert.match(script, /\$env:npm_config_offline = 'true'[\s\S]*?-Agent', '-Json', '-NoOpen'/);
  assert.match(script, /\$payload\.source -eq 'local_bundle' -and \$payload\.fallback -eq \$true/);
});

test("candidate binds both platform packages to the snapshot and shared manifest", async (t) => {
  const { releaseRoot, names } = createReleaseFixture();
  t.after(() => rmSync(releaseRoot, { recursive: true, force: true }));
  const { readCandidateArtifacts } = await import("../scripts/github-ci-receipt.mjs");
  const manifest = sha256(join(releaseRoot, "release-manifest.json"));
  const candidate = { distDir: releaseRoot, snapshot: "b".repeat(40), expectedManifestSha256: manifest };
  for (const [platform, file] of [["linux", names[1]], ["darwin", names[1]], ["win32", names[2]]]) {
    const result = readCandidateArtifacts({ ...candidate, platform });
    assert.deepEqual(result.files, names);
    assert.equal(result.artifact.file, file);
    assert.equal(result.artifact.sha256, sha256(join(releaseRoot, file)));
    assert.equal(result.artifact.manifest_sha256, manifest);
  }
  assert.throws(() => readCandidateArtifacts({ ...candidate, platform: "linux", snapshot: "c".repeat(40) }), /source revision/);
  assert.throws(() => readCandidateArtifacts({ ...candidate, platform: "linux", expectedManifestSha256: "c".repeat(64) }), /manifest digest/);
});

test("release boundary rejects nested or non-regular entries", () => {
  const { releaseRoot } = createReleaseFixture();
  try {
    mkdirSync(join(releaseRoot, "private"));
    assert.throws(
      () => assertReleaseDirectory({ distDir: releaseRoot }),
      /RELEASE_BOUNDARY_FAILED/,
    );
  } finally {
    rmSync(releaseRoot, { recursive: true, force: true });
  }
});

test("local dist accepts the complete launcher pair while publication checks keep the six-file boundary", (t) => {
  const { releaseRoot, names } = createReleaseFixture();
  t.after(() => rmSync(releaseRoot, { recursive: true, force: true }));
  const launchers = join(releaseRoot, "launchers");
  mkdirSync(launchers);
  const localDist = { distDir: releaseRoot, allowLaunchers: true };
  assert.throws(() => assertReleaseDirectory(localDist), /launcher directory/);
  for (const name of Object.values(ONLINE_USER_LAUNCHERS)) {
    writeFileSync(join(launchers, name), "fixture launcher\n");
  }
  assert.deepEqual(assertReleaseDirectory(localDist).files, names);
  assert.throws(() => assertReleaseDirectory({ distDir: releaseRoot }), /RELEASE_BOUNDARY_FAILED/);
  writeFileSync(join(launchers, "extra.txt"), "unexpected\n");
  assert.throws(() => assertReleaseDirectory(localDist), /launcher directory/);
});

test("release boundary verifies artifact metadata, not only checksums", () => {
  const { releaseRoot, names } = createReleaseFixture();
  try {
    const manifestPath = join(releaseRoot, "release-manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.artifacts[0].bytes += 1;
    writeFileSync(manifestPath, JSON.stringify(manifest) + "\n");
    writeChecksums(releaseRoot, names);
    assert.throws(
      () => assertReleaseDirectory({ distDir: releaseRoot }),
      /artifact metadata does not match/,
    );
  } finally {
    rmSync(releaseRoot, { recursive: true, force: true });
  }
});

test("release boundary rejects non-canonical checksum lines", () => {
  const { releaseRoot } = createReleaseFixture();
  try {
    const checksumPath = join(releaseRoot, "SHA256SUMS");
    const firstLine = readFileSync(checksumPath, "utf8").split("\n", 1)[0];
    writeFileSync(checksumPath, `${firstLine}  unexpected-extra\n${readFileSync(checksumPath, "utf8").split("\n").slice(1).join("\n")}`);
    assert.throws(
      () => assertReleaseDirectory({ distDir: releaseRoot }),
      /checksum manifest is invalid/,
    );
  } finally {
    rmSync(releaseRoot, { recursive: true, force: true });
  }
});

/**
 * Rewrite the fixture manifest through `mutate`, re-checksum, and hand it back
 * so each boundary case differs from a passing release in exactly one way.
 */
function withManifest(releaseRoot, names, mutate) {
  const manifestPath = join(releaseRoot, "release-manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  mutate(manifest);
  writeFileSync(manifestPath, JSON.stringify(manifest) + "\n");
  writeChecksums(releaseRoot, names);
}

test("release boundary requires a build identity, not just matching checksums", () => {
  const { releaseRoot, names } = createReleaseFixture();
  try {
    // A checksum manifest proves the artifacts were not altered after they were
    // built. It cannot say what they are, so an anonymous release is refused
    // even though every checksum in it is correct.
    withManifest(releaseRoot, names, (manifest) => { delete manifest.build; });
    assert.throws(() => assertReleaseDirectory({ distDir: releaseRoot }), /no build identity/);
  } finally {
    rmSync(releaseRoot, { recursive: true, force: true });
  }
});

test("release boundary rejects a build identity that is absent, padded or malformed", () => {
  const cases = [
    [(manifest) => { manifest.build = null; }, /no build identity/],
    [(manifest) => { delete manifest.build.build_id; }, /identity fields are invalid/],
    [(manifest) => { manifest.build.extra = "x"; }, /identity fields are invalid/],
    [(manifest) => { manifest.build.build_id = "4b1c619ce5344618e5b9100eb74ce0da"; }, /identity values are invalid/],
    [(manifest) => { manifest.build.source_revision = "main"; }, /identity values are invalid/],
    [(manifest) => { manifest.build.schema_fingerprint = "sha256:zz"; }, /identity values are invalid/],
    [(manifest) => { manifest.build.schema_max = "30"; }, /identity values are invalid/],
  ];
  for (const [mutate, message] of cases) {
    const { releaseRoot, names } = createReleaseFixture();
    try {
      withManifest(releaseRoot, names, mutate);
      assert.throws(() => assertReleaseDirectory({ distDir: releaseRoot }), message);
    } finally {
      rmSync(releaseRoot, { recursive: true, force: true });
    }
  }
});
