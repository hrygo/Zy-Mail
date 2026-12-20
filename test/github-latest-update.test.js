import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";

import {
  CHECKSUM_MANIFEST_NAME,
  GITHUB_LATEST_SCHEMA,
  compareStableSemver,
  evaluateLatestReleaseUpdate,
  expectedThreeSetPayloadNames,
  parseChecksumManifest,
  selectPlatformInstallerAsset,
  validateLatestReleaseDocument,
} from "../src/domain/update/github-latest.js";
import {
  checkGithubLatestUpdate,
  createCachedLatestUpdateChecker,
  fetchVerifiedLatestRelease,
} from "../src/infrastructure/update/github-latest-client.js";

function sha256(text) {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function makeValidFixture(version = "2.1.0") {
  const names = expectedThreeSetPayloadNames(version);
  const assets = names.map((name, index) => {
    const body = `fixture:${version}:${name}:${index}`;
    return {
      name,
      bytes: Buffer.byteLength(body, "utf8"),
      sha256: sha256(body),
    };
  });
  const checksumText = assets.map((asset) => `${asset.sha256}  ${asset.name}`).join("\n") + "\n";
  const latest = {
    schema: GITHUB_LATEST_SCHEMA,
    version,
    tag: `v${version}`,
    source_revision: "a".repeat(40),
    checksum_manifest: {
      name: CHECKSUM_MANIFEST_NAME,
      bytes: Buffer.byteLength(checksumText, "utf8"),
      sha256: sha256(checksumText),
    },
    assets,
  };
  return { latest, checksumText };
}

test("compareStableSemver orders stable versions deterministically", () => {
  assert.equal(compareStableSemver("2.0.3", "2.0.3"), 0);
  assert.equal(compareStableSemver("2.0.3", "2.0.4"), -1);
  assert.equal(compareStableSemver("2.1.0", "2.0.9"), 1);
  assert.throws(() => compareStableSemver("2.0.0-beta.1", "2.0.0"), /UPDATE_VERSION_INVALID/);
});

test("validateLatestReleaseDocument accepts a valid v2.x three-set fixture and cross-verifies SHA256SUMS", () => {
  const { latest, checksumText } = makeValidFixture("2.1.0");
  const validated = validateLatestReleaseDocument(latest, checksumText);
  assert.equal(validated.version, "2.1.0");
  assert.equal(validated.tag, "v2.1.0");
  assert.equal(validated.assets.length, 6);
  assert.equal(parseChecksumManifest(checksumText).size, 6);
});

test("validateLatestReleaseDocument fails closed on v1.x, tampered SHA256SUMS, or digest mismatch", () => {
  const v1 = makeValidFixture("1.29.0");
  assert.throws(() => validateLatestReleaseDocument(v1.latest, v1.checksumText), /UPDATE_VERSION_UNSUPPORTED/);

  const tamperedManifest = makeValidFixture("2.1.0");
  assert.throws(
    () => validateLatestReleaseDocument(tamperedManifest.latest, tamperedManifest.checksumText + " "),
    /UPDATE_DIGEST_MISMATCH/,
  );

  const tamperedAsset = makeValidFixture("2.1.0");
  tamperedAsset.latest.assets[0].sha256 = "f".repeat(64);
  assert.throws(
    () => validateLatestReleaseDocument(tamperedAsset.latest, tamperedAsset.checksumText),
    /UPDATE_DIGEST_MISMATCH/,
  );

  const missingAsset = makeValidFixture("2.1.0");
  missingAsset.latest.assets.pop();
  assert.throws(
    () => validateLatestReleaseDocument(missingAsset.latest, missingAsset.checksumText),
    /UPDATE_INDEX_INVALID/,
  );
});

test("selectPlatformInstallerAsset maps macOS, Windows (evergreen/offline), and Linux hosts", () => {
  const { latest, checksumText } = makeValidFixture("2.1.0");
  const validated = validateLatestReleaseDocument(latest, checksumText);

  assert.equal(selectPlatformInstallerAsset(validated, { platform: "darwin", arch: "arm64" })?.name, "Zy-Mail-aarch64.dmg");
  assert.equal(selectPlatformInstallerAsset(validated, { platform: "darwin", arch: "x64" })?.name, "Zy-Mail-x64.dmg");
  assert.equal(selectPlatformInstallerAsset(validated, { platform: "win32", arch: "x64" })?.name, "Zy-Mail-x64-setup.exe");
  assert.equal(selectPlatformInstallerAsset(validated, { platform: "win32", arch: "x64", offline: true })?.name, "Zy-Mail-x64-offline-setup.exe");
  assert.equal(selectPlatformInstallerAsset(validated, { platform: "linux", arch: "x64" })?.name, "zymail-2.1.0.tgz");
});

test("evaluateLatestReleaseUpdate distinguishes available vs up_to_date with download URLs", () => {
  const { latest, checksumText } = makeValidFixture("2.1.0");
  const validated = validateLatestReleaseDocument(latest, checksumText);

  const available = evaluateLatestReleaseUpdate({
    currentVersion: "2.0.3",
    latest: validated,
    platform: "darwin",
    arch: "arm64",
  });
  assert.equal(available.status, "available");
  assert.equal(available.installer_asset?.name, "Zy-Mail-aarch64.dmg");
  assert.equal(available.installer_asset?.download_url, "https://github.com/hrygo/Zy-Mail/releases/download/v2.1.0/Zy-Mail-aarch64.dmg");
  assert.equal(available.cli_asset?.name, "zymail-2.1.0.tgz");
  assert.equal(available.dsh_asset?.name, "dsh-coremail-2.1.0.tgz");

  const current = evaluateLatestReleaseUpdate({
    currentVersion: "2.1.0",
    latest: validated,
    platform: "darwin",
    arch: "arm64",
  });
  assert.equal(current.status, "up_to_date");
});

test("checkGithubLatestUpdate fetches and cross-verifies over loopback HTTP and rejects non-HTTPS by default", async (t) => {
  const { latest, checksumText } = makeValidFixture("2.2.0");
  const server = createServer((req, res) => {
    if (req.url === "/latest.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(latest));
      return;
    }
    if (req.url === "/SHA256SUMS") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(checksumText);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  t.after(() => server.close());

  const base = `http://127.0.0.1:${server.address().port}`;
  await assert.rejects(
    () => fetchVerifiedLatestRelease({ releaseBaseUrl: base }),
    /UPDATE_REGISTRY_INVALID_URL/,
  );

  const result = await checkGithubLatestUpdate({
    currentVersion: "2.0.3",
    platform: "win32",
    arch: "x64",
    releaseBaseUrl: base,
    allowLoopbackHttp: true,
  });
  assert.equal(result.status, "available");
  assert.equal(result.target_version, "2.2.0");
  assert.equal(result.installer_asset?.name, "Zy-Mail-x64-setup.exe");
});


test("createCachedLatestUpdateChecker caches per version, dedupes concurrent lookups and refreshes on force", async () => {
  let calls = 0;
  let clock = 10_000;
  const checker = createCachedLatestUpdateChecker({
    ttlMs: 1_000,
    now: () => clock,
    check: async ({ currentVersion }) => {
      calls += 1;
      await Promise.resolve();
      return { status: "available", current_version: currentVersion, call: calls };
    },
  });

  const [first, second] = await Promise.all([
    checker({ currentVersion: "2.0.3" }),
    checker({ currentVersion: "2.0.3" }),
  ]);
  assert.equal(calls, 1);
  assert.equal(first, second);

  clock += 999;
  await checker({ currentVersion: "2.0.3" });
  assert.equal(calls, 1);

  clock += 2;
  await checker({ currentVersion: "2.0.3" });
  assert.equal(calls, 2);

  await checker({ currentVersion: "2.0.3", force: true });
  assert.equal(calls, 3);

  await checker({ currentVersion: "2.0.4" });
  assert.equal(calls, 4);
});
