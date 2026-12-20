import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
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
import {
  buildUnifiedChecksumManifest,
  expectedOnlineAssetNames,
  expectedStandardAssetNames,
  formatChecksumManifest,
  loadNativeAssets,
  sha256Buffer,
  syncDesktopReleaseAssets,
} from "../scripts/desktop-release-assets.mjs";

const root = resolve(import.meta.dirname, "..");

/** Check the published SHA256SUMS manifest against the release asset list. */
function verifyPublisherChecksums(lock, checksumRoot) {
  assert.ok(lock.assets.some(({ name }) => name === "SHA256SUMS"), "PUBLISHER_CHECKSUM_MISSING");
  const expected = new Map(lock.assets.filter(({ name }) => name !== "SHA256SUMS")
    .map(({ name, sha256: digest }) => [name, digest]));
  const lines = readFileSync(join(checksumRoot, "SHA256SUMS"), "utf8").trimEnd().split(/\r?\n/);
  for (const line of lines) {
    const match = /^([0-9a-f]{64}) [ *](\S+)$/.exec(line);
    assert.ok(match && expected.get(match[2]) === match[1], "PUBLISHER_CHECKSUM_MISMATCH");
    expected.delete(match[2]);
  }
  assert.equal(expected.size, 0, "PUBLISHER_CHECKSUM_MISMATCH");
}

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

test("desktop distribution is part of the standard vX.Y.Z Release workflow", () => {
  const workflow = readFileSync(resolve(root, ".github/workflows/desktop-release.yml"), "utf8");
  assert.match(workflow, /^  push:\n    tags:\n      - "v\*"\n/m);
  assert.doesNotMatch(workflow, /desktop-v/);
  assert.match(workflow, /release_tag:\n        description: "Existing standard release tag \(vX\.Y\.Z\)"\n        required: true/);
  assert.match(workflow, /allow_published_upload:[\s\S]*?default: false/);
  assert.match(workflow, /allow_unsigned_macos:[\s\S]*?default: false/);
  assert.match(workflow, /format\('refs\/tags\/\{0\}', inputs\.release_tag\)/);
  assert.match(workflow, /Require signed and notarized release macOS build/);
  assert.match(workflow, /Zy-Mail-x64-offline-setup\.exe/);
  assert.match(workflow, /pattern: zymail-release-\*/);
  assert.match(workflow, /scripts\/desktop-release-assets\.mjs/);
  assert.match(workflow, /Attach native assets to the existing standard Release and verify 12-asset completeness/);
  assert.doesNotMatch(workflow, /softprops\/action-gh-release|generate_release_notes|draft_release/);
  assert.doesNotMatch(workflow, /SHA256SUMS\.txt/);
});

test("unified desktop checksums cover every non-checksum standard Release asset", () => {
  const tag = "v1.30.0";
  const version = tag.slice(1);
  const native = new Map([
    ["Zy-Mail-aarch64.dmg", { sha256: "1".repeat(64), bytes: 100 }],
    ["Zy-Mail-x64-offline-setup.exe", { sha256: "2".repeat(64), bytes: 200 }],
    ["Zy-Mail-x64-setup.exe", { sha256: "3".repeat(64), bytes: 300 }],
    ["Zy-Mail-x64.dmg", { sha256: "4".repeat(64), bytes: 400 }],
  ]);
  const online = expectedOnlineAssetNames(version).filter((name) => name !== "SHA256SUMS");
  const onlineEntries = new Map(online.map((name, index) => [name, sha256Buffer(Buffer.from(`online-${index}`))]));
  const releaseAssets = online.map((name) => ({
    id: online.length + 10,
    name,
    size: 1,
    digest: `sha256:${onlineEntries.get(name)}`,
    state: "uploaded",
  }));
  const existingText = formatChecksumManifest(onlineEntries);
  releaseAssets.push({
    id: 999,
    name: "SHA256SUMS",
    size: Buffer.byteLength(existingText),
    digest: `sha256:${sha256Buffer(Buffer.from(existingText))}`,
    state: "uploaded",
  });
  const plan = buildUnifiedChecksumManifest({
    tag,
    existingText,
    nativeAssets: native,
    releaseAssets,
  });
  assert.equal(plan.entries.size, 11);
  assert.equal(plan.changed, true);
  for (const [name, digest] of onlineEntries) assert.equal(plan.entries.get(name), digest);
  for (const [name, row] of native) assert.equal(plan.entries.get(name), row.sha256);
  assert.deepEqual(
    expectedStandardAssetNames(version),
    [...online, ...native.keys(), "SHA256SUMS"].sort(),
  );
  const rerun = buildUnifiedChecksumManifest({
    tag,
    existingText: plan.text,
    nativeAssets: native,
    releaseAssets,
  });
  assert.equal(rerun.changed, false);
});

test("desktop Release sync uploads native assets and writes a Forge-compatible unified SHA256SUMS", async (t) => {
  const artifactDirectory = mkdtempSync(join(tmpdir(), "zymail-native-assets-"));
  const version = "1.30.0";
  const tag = `v${version}`;
  const revision = "a".repeat(40);
  const nativeBuffers = new Map([
    ["Zy-Mail-aarch64.dmg", Buffer.from("arm64-dmg")],
    ["Zy-Mail-x64-offline-setup.exe", Buffer.from("windows-offline")],
    ["Zy-Mail-x64-setup.exe", Buffer.from("windows-evergreen")],
    ["Zy-Mail-x64.dmg", Buffer.from("x64-dmg")],
  ]);
  for (const [name, value] of nativeBuffers) writeFileSync(join(artifactDirectory, name), value);

  const online = expectedOnlineAssetNames(version).filter((name) => name !== "SHA256SUMS");
  const state = {
    nextId: 100,
    release: {
      id: 488971764,
      tag_name: tag,
      draft: true,
      prerelease: false,
      html_url: `https://github.com/hrygo/Zy-Mail/releases/tag/${tag}`,
      published_at: null,
    },
    assets: [],
  };
  const onlineEntries = new Map();
  for (const [index, name] of online.entries()) {
    const value = Buffer.from(`online-${index}`);
    const digest = sha256Buffer(value);
    onlineEntries.set(name, digest);
    state.assets.push({
      id: state.nextId++,
      name,
      size: value.length,
      digest: `sha256:${digest}`,
      state: "uploaded",
      content: value,
    });
  }
  const initialChecksums = Buffer.from(formatChecksumManifest(onlineEntries));
  state.assets.push({
    id: state.nextId++,
    name: "SHA256SUMS",
    size: initialChecksums.length,
    digest: `sha256:${sha256Buffer(initialChecksums)}`,
    state: "uploaded",
    content: initialChecksums,
  });

  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    const sendJson = (status, value) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };
    const publicAsset = ({ content, ...asset }) => asset;
    if (request.method === "GET" && url.pathname === `/repos/hrygo/Zy-Mail/releases/tags/${tag}`) {
      return sendJson(200, state.release);
    }
    if (request.method === "GET" && url.pathname === `/repos/hrygo/Zy-Mail/commits/${tag}`) {
      return sendJson(200, { sha: revision });
    }
    if (request.method === "GET" && url.pathname === `/repos/hrygo/Zy-Mail/releases/${state.release.id}/assets`) {
      return sendJson(200, state.assets.map(publicAsset));
    }
    if (request.method === "POST" && url.pathname === `/repos/hrygo/Zy-Mail/releases/${state.release.id}/assets`) {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const content = Buffer.concat(chunks);
      const name = url.searchParams.get("name");
      const asset = {
        id: state.nextId++,
        name,
        size: content.length,
        digest: `sha256:${sha256Buffer(content)}`,
        state: "uploaded",
        content,
      };
      state.assets.push(asset);
      return sendJson(201, publicAsset(asset));
    }
    const assetMatch = /^\/repos\/hrygo\/Zy-Mail\/releases\/assets\/(\d+)$/u.exec(url.pathname);
    if (assetMatch) {
      const index = state.assets.findIndex((asset) => asset.id === Number(assetMatch[1]));
      if (index < 0) return sendJson(404, { message: "Not Found" });
      if (request.method === "GET") {
        response.writeHead(200, { "content-type": "application/octet-stream" });
        return response.end(state.assets[index].content || Buffer.alloc(0));
      }
      if (request.method === "DELETE") {
        state.assets.splice(index, 1);
        response.writeHead(204);
        return response.end();
      }
    }
    return sendJson(404, { message: "Not Found" });
  });
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  t.after(() => {
    server.close();
    rmSync(artifactDirectory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  const receipt = await syncDesktopReleaseAssets({
    apiBase: base,
    uploadsBase: base,
    repository: "hrygo/Zy-Mail",
    tag,
    sourceRevision: revision,
    token: "test-token",
    artifactDirectory,
    allowPublishedUpload: false,
  });
  assert.equal(receipt.status, "verified");
  assert.equal(receipt.asset_count, 12);
  assert.equal(receipt.checksum_manifest.covered_assets, 11);
  assert.equal(receipt.checksum_manifest.replaced, true);
  assert.equal(state.assets.length, 12);
  assert.equal(state.assets.filter((asset) => asset.name === "SHA256SUMS").length, 1);

  const checksumRoot = mkdtempSync(join(tmpdir(), "zymail-forge-checksums-"));
  t.after(() => rmSync(checksumRoot, { recursive: true, force: true }));
  const checksum = state.assets.find((asset) => asset.name === "SHA256SUMS").content;
  writeFileSync(join(checksumRoot, "SHA256SUMS"), checksum);
  await verifyPublisherChecksums({
    assets: receipt.assets.map(({ name, sha256: digest }) => ({ name, sha256: digest })),
  }, checksumRoot);

  state.assets = state.assets.filter((asset) => !nativeBuffers.has(asset.name));
  state.release.draft = false;
  await assert.rejects(
    syncDesktopReleaseAssets({
      apiBase: base,
      uploadsBase: base,
      repository: "hrygo/Zy-Mail",
      tag,
      sourceRevision: revision,
      token: "test-token",
      artifactDirectory,
      allowPublishedUpload: false,
    }),
    /RELEASE_ALREADY_PUBLISHED/,
  );
});
