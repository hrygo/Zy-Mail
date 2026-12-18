import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";

import { formatOnlineInstallSummary } from "../src/install/progress.js";
import { resolvePlatformPaths } from "../src/platform/paths.js";
import { defaultProductProfileDocument } from "../src/product-profile.js";
import { extractUpdateArchive, writeUpdateArchive } from "../src/update/archive.js";
import { bootstrapOnline } from "../src/update/bootstrap.js";
import { checkForUpdate } from "../src/update/check.js";
import { createUpdateRegistry } from "../src/update/registry.js";
import { discoverUpdateRelease, prepareBootstrapRelease, prepareRelease, restorePreparedRelease } from "../src/update/service.js";
import { digestOf, summarize } from "../src/release/build-info.js";
import { buildReleaseManifest } from "../src/release/manifest.js";
import { ONLINE_RELEASE_ARTIFACT_NAMES, ONLINE_RELEASE_INDEX_NAME } from "../src/release/online-index.js";
import { PLATFORM_USER_BUNDLE_FILES } from "../src/release/bundle-layout.js";
import { CHANNEL_MANIFEST_FILENAME, CHANNEL_PACKAGE, CHANNEL_SIGNATURE_FILENAME } from "../src/release/channel-manifest.js";
import { readReleaseIndexPackage, restoreReleaseRoot } from "../src/update/bundle.js";
import { buildOnlineArtifacts, releaseSummaryFromNotes } from "../scripts/build-online-release.js";
import { openAcceptanceRegistry } from "../scripts/release-acceptance-registry.js";
import { launcherRevision, readLauncherOriginals } from "../scripts/lib/release-launcher-location.js";
import { environmentSnapshot, readReleaseJson, sha256, writeReleaseJson } from "../scripts/lib/private-release-receipts.js";
import { runPrivateRelease } from "../scripts/release-private.js";
import { readReleaseEnvironment } from "../scripts/release-update-profile.js";
import { BUNDLED_UPDATE_CA, BUNDLED_UPDATE_PROFILE, readManagedUpdateConfig } from "../src/update/config.js";
import { writeCandidateAuthorization } from "../scripts/lib/release-candidate-authorization.js";
import { RELEASE_PACKAGES } from "../scripts/lib/release-registry.js";
import { DSH_PLUGIN_PACKAGE_NAME, verifyDshPluginPackage, verifyOnlineArtifacts } from "../scripts/verify-online-release.js";
import { runCandidateAcceptance } from "../.agents/skills/zymail-megacube-release/scripts/candidate-acceptance.mjs";
import { runRelease } from "../.agents/skills/zymail-megacube-release/scripts/publish.mjs";

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), "zy-mail-online-release-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the signed report defaults to plain text from the current user release notes", () => {
  const notes = [
    "# Zy-Mail 版本升级说明（V1.5.4 → V1.6.0）", "", "发布日期：2026-11-20", "",
    "新版可在工作台直接查看。", "", "## 本次优化与改进", "", "- **更新提醒**在顶部显示。", "- 可用 `检查更新` 重试。",
    "", "## 安装和升级", "", "- **首次安装用户**：详见 [安装指南](INSTALL.md)。",
  ].join("\r\n");
  assert.equal(releaseSummaryFromNotes(notes),
    "覆盖版本 v1.5.4 → v1.6.0\n\n新版可在工作台直接查看。\n\n本次优化与改进\n\n• 更新提醒在顶部显示。\n• 可用 检查更新 重试。");
  assert.throws(() => releaseSummaryFromNotes("# 版本说明\n\nTODO 补充内容"), /unfinished/i);

  const changelog = [
    "# Changelog",
    "",
    "## v1.6.0 (2026-11-20)",
    "最新版本。",
    "## v1.5.4 (2026-11-19)",
    "上一版本核心改进。",
    "- **草稿箱改版**：统一卡片列表。",
    "## v1.5.3 (2026-11-18)",
    "更早版本修复。",
    "- 修复附件解析。",
  ].join("\n");
  const cumulative = releaseSummaryFromNotes(notes, { changelog });
  assert.match(cumulative, /--- 历史版本摘要 ---/);
  assert.match(cumulative, /## v1\.5\.4 \(2026-11-19\)/);
  assert.match(cumulative, /草稿箱改版/);
  assert.match(cumulative, /## v1\.5\.3 \(2026-11-18\)/);
  assert.ok([...cumulative].length <= 3900);
});

test("online archives preserve file bytes, UTF-8 names, and Unix launch modes", async (t) => {
  const dir = workspace(t);
  const archive = join(dir, "payload.tgz");
  const files = [
    { path: "一键安装或更新.command", content: Buffer.from("#!/bin/sh\n"), mode: 0o755 },
    { path: "packages/SHA256SUMS", content: Buffer.from("sample\n") },
  ];
  await writeUpdateArchive(archive, files);
  const destination = join(dir, "release");
  const entries = await extractUpdateArchive(archive, destination);
  for (const file of files) assert.deepEqual(readFileSync(join(destination, file.path)), file.content);
  assert.equal(entries.get(files[0].path).mode, 0o755);
  if (process.platform !== "win32") assert.equal(statSync(join(destination, files[0].path)).mode & 0o777, 0o755);
});

test("online archives reject colliding Windows names and fail closed on unlisted entries", async (t) => {
  const dir = workspace(t);
  const bad = join(dir, "bad.tgz");
  for (const names of [["packages/CON.txt"], ["packages/conout$"], ["packages/COM1 .txt"],
  ["../outside"], ["Assets/A.txt", "assets/B.txt"]]) {
    await assert.rejects(writeUpdateArchive(bad, names.map((path) => ({ path, content: Buffer.from("x") }))), {
      code: "UPDATE_ARCHIVE_INVALID",
    });
    assert.equal(existsSync(bad), false);
  }
  const archive = join(dir, "payload.tgz");
  await writeUpdateArchive(archive, [{ path: "extra.txt", content: Buffer.from("x") }]);
  const destination = join(dir, "release");
  await assert.rejects(extractUpdateArchive(archive, destination, { allowPaths: new Set(["expected.txt"]) }), {
    code: "UPDATE_ARCHIVE_INVALID",
  });
  assert.equal(existsSync(destination), false);
});

test("online extraction rejects hidden entries after the tar terminator and expanded size overflow", async (t) => {
  const dir = workspace(t);
  const archive = join(dir, "payload.tgz");
  await writeUpdateArchive(archive, [{ path: "package.json", content: Buffer.from("{}") }]);
  const raw = gunzipSync(readFileSync(archive));
  const hidden = join(dir, "hidden.tgz");
  writeFileSync(hidden, gzipSync(Buffer.concat([raw, raw.subarray(0, 1024)])));
  for (const [input, options] of [[hidden, {}], [archive, { maxExpandedBytes: 1024 }]]) {
    const destination = join(dir, "release");
    await assert.rejects(extractUpdateArchive(input, destination, options), { code: "UPDATE_ARCHIVE_INVALID" });
    assert.equal(existsSync(destination), false);
  }
});

const version = "1.6.0";
const previousVersion = "1.5.4";
const applicationFile = "zymail-1.6.0.tgz";
const hash = `sha256:${"a".repeat(64)}`;
const facts = {
  schema_version: 2,
  product: "zy-mail",
  version,
  source_revision: "a".repeat(40),
  schema_max: "001-fixture",
  schema_fingerprint: hash,
  schema_target: {
    epoch: 1, migration_head: "m001", schema_hash: hash, schema_fingerprint: hash, checksum: hash,
  },
  upgrade: {
    policy_hash: hash, catalog_hash: hash, migration_bundle_hash: hash,
    minimum_source_version: "1.5.0", source_range: ">=1.5.0 <1.6.0",
  },
};

async function releaseTrees(dir, { privateMaterial = false, updateProfile } = {}) {
  const npmPackage = join(dir, applicationFile);
  const source = { version: previousVersion, revision: "b".repeat(40), profile_id: "fixture-source" };
  await writeUpdateArchive(npmPackage, [
    { path: "package/package.json", content: Buffer.from(JSON.stringify({ name: "zymail", version })) },
    ...(updateProfile ? [
      { path: "package/" + BUNDLED_UPDATE_PROFILE, content: Buffer.from(JSON.stringify(updateProfile.profile)) },
      ...(updateProfile.profile.custom_ca ? [{ path: "package/" + BUNDLED_UPDATE_CA, content: Buffer.from(updateProfile.ca) }] : []),
    ] : []),
    { path: "package/src/upgrade/source-catalog.json", content: Buffer.from(JSON.stringify({ releases: [source] })) },
    { path: "package/src/db/migrations/supported-upgrade-sources.json", content: Buffer.from(JSON.stringify({ direct_upgrades: [source] })) },
  ]);
  const unixRoot = join(dir, "unix");
  const windowsRoot = join(dir, "windows");
  for (const [platform, root, buildKind] of [["macos-linux", unixRoot, "user"], ["windows", windowsRoot, "windows"]]) {
    const build = { ...facts, build_id: digestOf(facts), build_kind: buildKind };
    const files = {
      ...Object.fromEntries(PLATFORM_USER_BUNDLE_FILES[platform].map((path) => [path, Buffer.from("fixture\n")])),
      [`packages/${applicationFile}`]: readFileSync(npmPackage),
      "packages/SHA256SUMS": Buffer.from("fixture sums\n"),
      "build-info.json": Buffer.from(JSON.stringify(build)),
      ...(privateMaterial ? { "policies/product-profile.json": Buffer.from("{}") } : {}),
    };
    for (const [name, bytes] of Object.entries(files)) {
      const path = join(root, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, bytes);
      if (name === "install.sh" || name.endsWith(".command")) chmodSync(path, 0o755);
    }
    const manifest = buildReleaseManifest({
      cliVersion: version, skillVersion: version, contractVersion: "1.0", root, build: summarize(build),
    });
    writeFileSync(join(root, "release-manifest.json"), JSON.stringify(manifest));
  }
  const dshPluginSourceDir = join(dir, "dsh-fixture");
  cpSync(fileURLToPath(new URL("../packages/dsh-mail", import.meta.url)), dshPluginSourceDir, { recursive: true });
  const manifestPath = join(dshPluginSourceDir, "package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, version, dependencies: { zymail: version } }));
  return { npmPackage, unixRoot, windowsRoot, dshPluginSourceDir };
}

const signingFixture = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { keyId: "test-key", trustedKeys: { "test-key": publicKey }, signIndex: (json) => sign(null, json, privateKey) };
};

test("online build emits five npm artifacts and two standalone launchers and restores exact platform trees", async (t) => {
  const dir = workspace(t);
  const roots = await releaseTrees(dir);
  const outputDir = join(dir, "online");
  const signing = signingFixture();
  const updateProfile = {
    ca: null, profile: {
      schema_version: 1, channel: "development", index_tag: "dev", registry_url: "https://dev.example.invalid/npm/",
      trusted_keys: { [signing.keyId]: signing.trustedKeys[signing.keyId].export({ type: "spki", format: "pem" }) },
      custom_ca: false,
    }
  };
  const result = await buildOnlineArtifacts({
    ...roots, ...signing, outputDir, channel: "development", releaseSummary: "测试发布", updateProfile,
  });
  assert.equal(readdirSync(outputDir).filter(name => name.endsWith(".tgz")).length, 5);
  assert.deepEqual(readdirSync(result.launcherDirectory).sort(), ["Zy-Mail-install.ps1", "Zy-Mail-install.sh"]);
  for (const [name, receipt] of Object.entries(result.launchers)) {
    const launcher = readFileSync(join(result.launcherDirectory, name));
    assert.equal(receipt.bytes, launcher.length);
    assert.equal(receipt.sha256, createHash("sha256").update(launcher).digest("hex"));
  }
  assert.deepEqual(readFileSync(result.applicationPath), readFileSync(roots.npmPackage));
  const { index, indexSha256, dshPlugin } = await verifyOnlineArtifacts({
    ...result, stagingDir: dir, trustedKeys: signing.trustedKeys, channel: "development", expectedVersion: version,
  });
  assert.match(indexSha256, /^[a-f0-9]{64}$/);
  assert.equal(index.build_id, digestOf(facts));
  assert.deepEqual(Object.keys(index.artifacts).sort(), ["application", "macos_linux", "windows"]);
  assert.deepEqual(dshPlugin, { name: DSH_PLUGIN_PACKAGE_NAME, version,
    bytes: statSync(result.dshPluginPath).size, sha256: createHash("sha256").update(readFileSync(result.dshPluginPath)).digest("hex") });
  assert.deepEqual(result.dshPlugin, dshPlugin);
  for (const [platform, root, path] of [
    ["macos_linux", roots.unixRoot, result.macosLinuxPath], ["windows", roots.windowsRoot, result.windowsPath],
  ]) {
    const prepared = await restoreReleaseRoot({
      index, platform, applicationPath: result.applicationPath, companionPath: path, stagingDir: dir,
    });
    const manifest = JSON.parse(readFileSync(join(root, "release-manifest.json")));
    for (const filename of ["release-manifest.json", ...manifest.files.map((entry) => entry.path)]) {
      assert.deepEqual(readFileSync(join(prepared.releaseRoot, filename)), readFileSync(join(root, filename)));
    }
    assert.deepEqual(readFileSync(prepared.packagePath), readFileSync(roots.npmPackage));
  }
});

test("write-only production builds the signed five packages without a launcher profile", async (t) => {
  const dir = workspace(t);
  const roots = await releaseTrees(dir);
  const signing = signingFixture();
  const outputDir = join(dir, "write-only");
  const files = await buildOnlineArtifacts({
    ...roots, ...signing, outputDir, channel: "production", releaseSummary: "Fixture", writeOnly: true,
  });
  assert.equal(files.launcherDirectory, undefined);
  assert.equal(readdirSync(outputDir).length, 5);
  assert.equal(files.dshPlugin.name, DSH_PLUGIN_PACKAGE_NAME);
  assert.deepEqual(Object.keys((await verifyOnlineArtifacts({
    ...files, channel: "production", stagingDir: dir, trustedKeys: signing.trustedKeys, expectedVersion: version,
  })).index.artifacts).sort(), ["application", "macos_linux", "windows"]);
});

test("the isolated registry serves only the signed candidate and withdraws its pointer when authorization expires", async (t) => {
  const dir = workspace(t);
  const roots = await releaseTrees(dir);
  const signing = signingFixture();
  const manifestSigning = signingFixture();
  let now = Date.now();
  const timestamp = (time) => new Date(time).toISOString();
  const expires = now + 60 * 60 * 1000;
  const publicPem = ({ keyId, trustedKeys }) => trustedKeys[keyId].export({ type: "spki", format: "pem" });
  const environment = {
    mode: "online", channel: "production", indexTag: "stable", registryTransport: "managed-http-readonly",
    writeUrl: "http://publisher.example.invalid/npm/", readUrl: "http://users.example.invalid/npm/", publishAuth: "basic",
    readMode: "anonymous", profileId: "fixture", keyId: signing.keyId, publicKey: publicPem(signing),
    httpTrust: { epoch: 1, profileId: "fixture", keyId: "lease", publicKey: publicPem(manifestSigning) },
  };
  const directory = join(dir, "exported");
  const files = await buildOnlineArtifacts({
    ...roots, ...signing, outputDir: directory, channel: "production", releaseSummary: "Fixture", writeOnly: true,
  });
  const launchers = join(directory, "launchers");
  mkdirSync(launchers);
  writeFileSync(join(launchers, "Zy-Mail-install.sh"), "#!/bin/sh\n");
  writeFileSync(join(launchers, "Zy-Mail-install.ps1"), "\ufeff# fixture");
  const revision = launcherRevision(await readLauncherOriginals(launchers));
  const artifact = (name, version, path) => ({ name, version, bytes: statSync(path).size, sha256: sha256(readFileSync(path)) });
  const artifacts = [files.applicationPath, files.macosLinuxPath, files.windowsPath, files.dshPluginPath, files.indexPath]
    .map((path, index) => artifact(RELEASE_PACKAGES[index], version, path));
  const { index, indexSha256 } = await readReleaseIndexPackage({
    packagePath: files.indexPath, stagingDir: dir, expectedVersion: version, trustedKeys: signing.trustedKeys, channel: "production",
  });
  const leaseVersion = "1.0.0";
  const lease = Buffer.from(JSON.stringify({
    schema_version: 1, key_id: "lease", profile_id: "fixture", channel: "production", index_tag: "stable", trust_epoch: 1,
    sequence: 1, issued_at: timestamp(now), expires_at: timestamp(expires), min_app_version: version, index: artifacts.at(-1),
  }));
  const leaseFile = join(directory, "zymail-release-channel-1.0.0.tgz");
  await writeUpdateArchive(leaseFile, [
    { path: "package/package.json", content: Buffer.from(JSON.stringify({ name: CHANNEL_PACKAGE, version: leaseVersion })) },
    { path: "package/" + CHANNEL_MANIFEST_FILENAME, content: lease },
    { path: "package/" + CHANNEL_SIGNATURE_FILENAME, content: manifestSigning.signIndex(lease) },
  ]);
  const job = {
    schema_version: 1, purpose: "isolated-acceptance", version, source_revision: index.source_revision,
    channel: environment.channel, index_tag: environment.indexTag, artifacts, index_sha256: indexSha256, launcher_revision: revision,
    environment_fingerprint: sha256(JSON.stringify(environmentSnapshot(environment, revision))),
    channel_manifest: { ...artifact(CHANNEL_PACKAGE, leaseVersion, leaseFile), sequence: 1, expires_at: timestamp(expires) },
  };
  const digest = await writeCandidateAuthorization({ directory: dir, environment, job, sign: signing.signIndex, now });
  for (const name of ["candidate-authorization.json", "candidate-authorization.sig"]) {
    copyFileSync(join(dir, "candidate-authorizations", digest, name), join(directory, name));
  }
  writeFileSync(join(directory, "accepted-inputs.json"), JSON.stringify({ ...job, candidate_authorization_sha256: digest }));
  const { url, server } = await openAcceptanceRegistry({ directory, environment, now: () => now });
  t.after(() => new Promise((resolved) => server.close(resolved)));
  const channel = url + encodeURIComponent(CHANNEL_PACKAGE);
  const application = await (await fetch(url + "zymail/" + version)).json();
  assert.deepEqual(Buffer.from(await (await fetch(application.dist.tarball)).arrayBuffer()), readFileSync(files.applicationPath));
  assert.deepEqual((await (await fetch(channel)).json())["dist-tags"], { stable: leaseVersion });
  if (process.getuid) {
    const policyDir = join(dir, "device-policy");
    mkdirSync(policyDir, { mode: 0o700 });
    const configPath = join(policyDir, "updates.json");
    writeFileSync(configPath, JSON.stringify({
      enabled: true, channel: "production", index_tag: "stable", registry_transport: "managed-http-readonly",
      registry_url: url, profile_id: environment.profileId, trust_epoch: 1, min_sequence: 1,
      min_app_version: version, trust_not_after: timestamp(expires),
      trusted_keys: { [environment.keyId]: environment.publicKey }, channel_trusted_keys: { lease: environment.httpTrust.publicKey },
    }), { mode: 0o600 });
    const config = readManagedUpdateConfig({
      platform: "linux", trustRoot: policyDir, configPath, administratorUid: process.getuid(), installPaths: { data: join(dir, "data") },
    });
    const signed = await discoverUpdateRelease({ config, now: () => now });
    assert.equal(signed.indexSha256, indexSha256);
    assert.equal(signed.channelProof.manifestSha256, sha256(lease));
  }
  assert.equal((await fetch(url + "zymail/0.0.1")).status, 404);
  assert.equal((await fetch(channel, { headers: { authorization: "Basic dGVzdA==" } })).status, 403);
  const preserved = await openAcceptanceRegistry({ directory, environment, preserveEndpoint: true, now: () => now });
  t.after(() => new Promise((resolved) => preserved.server.close(resolved)));
  assert.equal(preserved.url, environment.readUrl);
  const versionUrl = preserved.listen_url + "zymail/" + version;
  assert.equal((await fetch(versionUrl)).status, 403);
  const restored = await new Promise((resolve, reject) => {
    get(versionUrl, { headers: { host: new URL(environment.readUrl).host } }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () => resolve({ status: response.statusCode, body: Buffer.concat(chunks) }));
    }).on("error", reject);
  });
  assert.equal(restored.status, 200);
  assert.equal(JSON.parse(restored.body).dist.tarball, environment.readUrl + "zymail/-/" + version + ".tgz");
  now = expires;
  assert.equal((await fetch(channel)).status, 403);
});

test("the DSH market verifier rejects non-market manifests and extra archive entries", async (t) => {
  const dir = workspace(t);
  const roots = await releaseTrees(dir);
  const signing = signingFixture();
  const outputDir = join(dir, "online");
  const files = await buildOnlineArtifacts({
    ...roots, ...signing, outputDir, channel: "development", releaseSummary: "Fixture",
  });
  const unpacked = join(dir, "unpacked");
  const entries = await extractUpdateArchive(files.dshPluginPath, unpacked);
  const archiveFiles = [...entries.keys()].map((path) => ({ path, content: readFileSync(join(unpacked, path)) }));
  const manifest = JSON.parse(archiveFiles.find(({ path }) => path === "package/package.json").content);
  const invalid = [
    { manifest: { ...manifest, dependencies: { zymail: "^" + version } } },
    { manifest: { ...manifest, private: true } },
    { manifest: { ...manifest, publishConfig: { registry: "https://test.invalid/" } } },
    { extra: "package/offline/zymail.tgz" }, { extra: "package/bootstrap/install.sh" },
    { extra: "package/src/.env" }, { extra: "package/._client.js" }, { extra: "package/.DS_Store" },
    { extra: "package/src/credentials.mjs" },
  ];
  for (const [index, change] of invalid.entries()) {
    const pluginPath = join(dir, `invalid-${index}.tgz`);
    const contents = archiveFiles.map((entry) => entry.path === "package/package.json" && change.manifest
      ? { ...entry, content: Buffer.from(JSON.stringify(change.manifest)) } : entry);
    if (change.extra) contents.push({ path: change.extra, content: Buffer.from("test") });
    await writeUpdateArchive(pluginPath, contents);
    await assert.rejects(verifyDshPluginPackage({ pluginPath, expectedVersion: version }), { code: "DSH_PLUGIN_PACKAGE_INVALID" });
  }
});

test("MegaCube stages a signed candidate, then verifies the independent launcher proofs before writing dev", async (t) => {
  const dir = workspace(t);
  const roots = await releaseTrees(dir);
  const signing = signingFixture();
  const outputDir = join(dir, "candidate");
  const files = await buildOnlineArtifacts({
    ...roots, ...signing, outputDir, channel: "development", releaseSummary: "Fixture",
  });
  assert.equal(files.launcherDirectory, undefined);
  assert.equal(readdirSync(outputDir).length, 5);
  const publicKey = join(dir, "public.pem");
  const caFile = join(dir, "ca.pem");
  writeFileSync(publicKey, signing.trustedKeys[signing.keyId].export({ type: "spki", format: "pem" }));
  writeFileSync(caFile, "fixture CA");
  const originals = join(dir, "originals");
  const readback = join(dir, "readback");
  const acceptance = join(dir, "acceptance");
  for (const folder of [originals, readback, acceptance]) mkdirSync(folder);
  const platforms = { linux: "Zy-Mail-install.sh", win32: "Zy-Mail-install.ps1" };
  for (const name of Object.values(platforms)) {
    writeFileSync(join(originals, name), name);
    copyFileSync(join(originals, name), join(readback, name));
  }
  const previous = previousVersion;
  let dev = previous;
  let writes = 0;
  const registryUrl = "https://registry.example.invalid/npm/";
  const artifactPaths = new Map([
    [ONLINE_RELEASE_ARTIFACT_NAMES.application, files.applicationPath],
    [ONLINE_RELEASE_ARTIFACT_NAMES.macos_linux, files.macosLinuxPath],
    [ONLINE_RELEASE_ARTIFACT_NAMES.windows, files.windowsPath],
    [ONLINE_RELEASE_INDEX_NAME, files.indexPath],
    [DSH_PLUGIN_PACKAGE_NAME, files.dshPluginPath],
  ]);
  const args = [
    "--directory", outputDir, "--version", version, "--expected-dev", previous, "--key-id", signing.keyId,
    "--public-key", publicKey, "--ca-file", caFile, "--launcher-directory", originals,
    "--launcher-readback-directory", readback,
  ];
  const unavailableSource = "1.5.3";
  const denied = await runRelease([
    ...args.map((arg) => arg === previous ? unavailableSource : arg), "--stage-only",
  ], { ZYMAIL_MEGACUBE_PUBLISHER_PASSWORD: "fixture-publisher-password" }, registryUrl, assert.fail, assert.fail);
  assert.deepEqual(denied, {
    status: "failed", phase: "upgrade_source_preflight", code: "MEGACUBE_UPGRADE_SOURCE_MISSING",
    source_version: unavailableSource,
  });
  const publish = (...flags) => runRelease([...args, ...flags], {
    ZYMAIL_MEGACUBE_PUBLISHER_PASSWORD: "fixture-publisher-password",
  }, registryUrl, (_url, path, request) => {
    if (path.startsWith("-/user/")) return { token: "fixture-token" };
    if (path === "-/whoami") return { username: "publisher" };
    assert.equal(path, "-/package/@zymail-release%2findex/dist-tags/dev");
    assert.equal(request.method, "PUT");
    assert.equal(request.body, version);
    dev = request.body;
    writes++;
    return null;
  }, ({ config }) => ({
    resolveIndexVersion: () => config.indexTag === "latest" ? "1.22.1" : dev,
    async downloadPackage({ name, version: selected, destination }) {
      assert.equal(selected, version);
      copyFileSync(artifactPaths.get(name), destination);
    },
  }));
  const historical = await runRelease(args.filter((_, i) => ![4, 5].includes(i))
    .concat("--verify-only", "--historical-four-pack"), {}, registryUrl, assert.fail, () => ({
    resolveIndexVersion: () => dev,
    async downloadPackage({ name, destination }) {
      assert.notEqual(name, DSH_PLUGIN_PACKAGE_NAME);
      copyFileSync(artifactPaths.get(name), destination);
    },
  }));
  assert.equal(historical.status, "verified", JSON.stringify(historical));
  assert.equal(historical.historical_four_pack, true);
  assert.equal(historical.artifacts.length, 4);
  assert.equal(historical.after, previous);
  assert.equal((await publish("--stage-only", "--historical-four-pack")).code, "MEGACUBE_INPUT_INVALID");
  const staged = await publish("--stage-only");
  assert.equal(staged.status, "staged", JSON.stringify(staged));
  assert.equal(staged.before, previous);
  assert.equal(staged.after, previous);
  assert.equal(staged.latest_before, "1.22.1");
  assert.equal(staged.artifacts.length, 5);
  assert.equal(staged.artifacts.find(({ name }) => name === DSH_PLUGIN_PACKAGE_NAME).sha256, files.dshPlugin.sha256);
  assert.match(staged.launchers.revision, /^[0-9a-f]{64}$/u);
  const stageReceipt = join(dir, "stage.json");
  writeFileSync(stageReceipt, JSON.stringify(staged));
  const missingSourceStage = join(dir, "missing-source.json");
  writeFileSync(missingSourceStage, JSON.stringify({ ...staged, before: unavailableSource, after: unavailableSource }));
  const status = await runRelease([
    "--status", "--ca-file", caFile, "--staged-release", missingSourceStage,
    "--acceptance-directory", acceptance, "--directory", outputDir,
  ], {}, registryUrl, assert.fail, () => ({ resolveIndexVersion: () => unavailableSource }));
  assert.equal(status.next_action, "fix_upgrade_source");
  assert.deepEqual(status.upgrade_source, {
    status: "missing", code: "MEGACUBE_UPGRADE_SOURCE_MISSING", source_version: unavailableSource,
  });
  assert.deepEqual(await publish("--acceptance-directory", acceptance), {
    status: "failed", phase: "candidate_acceptance", code: "MEGACUBE_ACCEPTANCE_MISSING",
    platform: "macos-linux", scenario: "first-run",
  });
  assert.equal(writes, 0);
  async function collect(platform, scenario) {
    const firstRun = scenario === "first-run";
    const paths = { appRoot: join(dir, `${platform}-app`), zymailHome: join(dir, `${platform}-first-home`) };
    const source = scenario === "upgrade" ? { version: previous, build_id: null, entry_sha256: hash } : null;
    const candidateId = createHash("sha256").update(JSON.stringify([staged.index_sha256, source])).digest("hex");
    const proof = await runCandidateAcceptance([
      "--staged-release", stageReceipt, "--launcher", join(readback, platforms[platform]), "--scenario", scenario,
    ], {
      platform,
      readConfig: () => ({
        enabled: true, channel: staged.channel, indexTag: staged.tag, credential: null,
        registryUrl: "https://acceptance.example.invalid/npm/", trustedKeys: signing.trustedKeys,
      }),
      openRegistry: () => ({ async downloadIndex({ destination }) {
        copyFileSync(files.indexPath, destination);
        return version;
      } }),
      readSource: () => source,
      readPaths: () => paths,
      runLauncher: () => {
        const data = {
          phase: "ready", completion: "ready", channel: staged.channel, target_version: version,
          build_id: staged.build_id, application_sha256: staged.artifacts[0].sha256, candidate_id: candidateId,
          ...(source && { source_version: source.version }),
        };
        const receipt = { schema_version: 1, status: "ready", code: "UPDATE_INSTALL_READY", exit_code: 0, data };
        if (firstRun) {
          const policies = join(paths.zymailHome, "policies");
          mkdirSync(policies, { recursive: true });
          writeFileSync(join(policies, "product-profile.json"), JSON.stringify(defaultProductProfileDocument()));
          writeFileSync(join(policies, "recipient-policy.json"), JSON.stringify({
            kind: "zymail-recipient-policy", schema_version: 1, policy_version: "0.0.0", protected_recipients: [],
          }));
          Object.assign(receipt, { status: "needs_user_action", code: "UPDATE_INSTALL_HANDOFF", exit_code: 10 });
          Object.assign(data, { phase: "configuration", completion: "unknown", next_actions: [
            { code: "CONFIG_REQUIRED", interactive: true, command: "zy-mail onboard" },
          ] });
        }
        return { status: receipt.exit_code, stdout: JSON.stringify(receipt) };
      },
    });
    writeFileSync(join(acceptance, `${proof.platform}-${scenario}.json`), JSON.stringify(proof));
  }

  for (const platform of Object.keys(platforms)) {
    for (const scenario of ["fresh", "upgrade"]) await collect(platform, scenario);
  }
  assert.equal((await publish("--acceptance-directory", acceptance)).code, "MEGACUBE_ACCEPTANCE_MISSING");
  assert.equal(writes, 0);
  for (const platform of Object.keys(platforms)) await collect(platform, "first-run");
  const promoted = await publish("--acceptance-directory", acceptance);
  assert.equal(promoted.status, "promoted", JSON.stringify(promoted));
  assert.equal(promoted.after, version);
  assert.equal(promoted.published_count, 0);
  assert.equal(promoted.acceptance.runs.length, 6);
  assert.equal((await publish("--acceptance-directory", acceptance)).status, "already_current");
  assert.equal(writes, 1);
});

test("online artifact verification rejects wrong trust, wrong platform and modified application bytes", async (t) => {
  const dir = workspace(t);
  const roots = await releaseTrees(dir);
  const signing = signingFixture();
  const result = await buildOnlineArtifacts({
    ...roots, ...signing, outputDir: join(dir, "output"), channel: "development", releaseSummary: "Fixture",
  });
  const verifyOptions = { packagePath: result.indexPath, stagingDir: dir, expectedVersion: version };
  await assert.rejects(readReleaseIndexPackage({
    ...verifyOptions, trustedKeys: signingFixture().trustedKeys, channel: "development",
  }), { code: "UPDATE_INDEX_UNTRUSTED" });
  const { index } = await readReleaseIndexPackage({
    ...verifyOptions, trustedKeys: signing.trustedKeys, channel: "development",
  });
  const windows = {
    ...index.artifacts.windows, name: ONLINE_RELEASE_ARTIFACT_NAMES.macos_linux,
  };
  const copied = { ...index, artifacts: { ...index.artifacts, macos_linux: windows } };
  const args = {
    stagingDir: dir, platform: "macos_linux", applicationPath: result.applicationPath, companionPath: result.windowsPath,
  };
  const before = readdirSync(dir);
  await assert.rejects(restoreReleaseRoot({ ...args, index: copied }), { code: "UPDATE_PACKAGE_INVALID" });
  writeFileSync(result.applicationPath, Buffer.alloc(index.artifacts.application.bytes, 1));
  await assert.rejects(restoreReleaseRoot({ ...args, index, companionPath: result.macosLinuxPath }), {
    code: "UPDATE_DIGEST_MISMATCH",
  });
  assert.deepEqual(readdirSync(dir), before);
});

test("development output rejects enterprise platform material before signing", async (t) => {
  const dir = workspace(t);
  const roots = await releaseTrees(dir, { privateMaterial: true });
  const outputDir = join(dir, "output");
  const signing = signingFixture();
  await assert.rejects(buildOnlineArtifacts({
    ...roots, ...signing, outputDir, channel: "development", releaseSummary: "Fixture",
    signIndex: () => assert.fail("must not sign a development bundle with private material"),
  }), { code: "UPDATE_PACKAGE_INVALID" });
  assert.equal(existsSync(outputDir), false);
});

test("self-check downloads only the signed index and prepares exactly the confirmed platform artifacts", async (t) => {
  const dir = workspace(t);
  const roots = await releaseTrees(dir);
  const signing = signingFixture();
  const files = await buildOnlineArtifacts({
    ...roots, ...signing, outputDir: join(dir, "online"), channel: "development", releaseSummary: "Fixture",
  });
  const config = {
    enabled: true, channel: "development", indexTag: "dev", registryUrl: "https://registry.example.invalid/npm/",
    trustedKeys: signing.trustedKeys,
  };
  const names = new Map([
    [ONLINE_RELEASE_INDEX_NAME, files.indexPath],
    [ONLINE_RELEASE_ARTIFACT_NAMES.application, files.applicationPath],
    [ONLINE_RELEASE_ARTIFACT_NAMES.macos_linux, files.macosLinuxPath],
    [ONLINE_RELEASE_ARTIFACT_NAMES.windows, files.windowsPath],
  ]);
  const response = (bytes) => Object.assign(Readable.from([bytes], { objectMode: false }), {
    statusCode: 200, headers: { "content-length": String(bytes.length) },
  });
  const downloads = [];
  let replacement;
  let indexReads = 0;
  let indexMetadataReads = 0;
  const registry = createUpdateRegistry({
    config,
    request: async (url) => {
      const request = url.pathname.slice("/npm/".length);
      if (request.startsWith("tarballs/")) {
        const name = decodeURIComponent(request.slice("tarballs/".length));
        downloads.push(name);
        if (name === ONLINE_RELEASE_INDEX_NAME && ++indexReads === 4 && replacement) {
          return response(readFileSync(replacement));
        }
        return response(readFileSync(names.get(name)));
      }
      const name = decodeURIComponent(request);
      if (name === ONLINE_RELEASE_INDEX_NAME) indexMetadataReads += 1;
      assert.ok(names.has(name));
      const tarball = new URL(`tarballs/${encodeURIComponent(name)}`, config.registryUrl).href;
      return response(Buffer.from(JSON.stringify({
        name, "dist-tags": { dev: version },
        versions: { [version]: { name, version, dist: { tarball } } },
      })));
    },
  });
  const activeIdentity = { version: "1.5.4", build_id: `sha256:${"c".repeat(32)}` };
  const status = await checkForUpdate({
    paths: { data: join(dir, "data") }, config, activeIdentity, platform: "linux",
    discover: (input) => discoverUpdateRelease({ ...input, registry }),
  });
  assert.equal(status.status, "available");
  assert.deepEqual(downloads, [ONLINE_RELEASE_INDEX_NAME]);
  assert.equal(indexMetadataReads, 1, "use one metadata request for tag selection and verified index download");

  const input = {
    candidate: status.candidate, config, stagingDir: dir, activeIdentity, platform: "linux", registry, retainProof: true,
  };
  const prepared = await prepareRelease(input);
  assert.deepEqual(readFileSync(prepared.packagePath), readFileSync(roots.npmPackage));
  assert.deepEqual(downloads.slice(1), [
    ONLINE_RELEASE_INDEX_NAME, ONLINE_RELEASE_ARTIFACT_NAMES.application,
    ONLINE_RELEASE_ARTIFACT_NAMES.macos_linux, ONLINE_RELEASE_INDEX_NAME,
  ]);
  const other = await buildOnlineArtifacts({
    ...roots, ...signing, outputDir: join(dir, "another"), channel: "development", releaseSummary: "Other signed index",
  });
  // Discover a changed signed index during revalidation after download. Only
  // the original candidate has been approved at this point.
  replacement = other.indexPath;
  const restoreArgs = {
    config, stagingDir: dir, archiveDir: prepared.archiveDir, indexSha256: prepared.indexSha256, platform: "linux",
    target: { version, build_id: prepared.index.build_id, application_sha256: prepared.applicationSha256 },
  };
  const requestsBeforeRestore = downloads.length;
  const recovered = await restorePreparedRelease(restoreArgs);
  assert.deepEqual(readFileSync(recovered.packagePath), readFileSync(roots.npmPackage));
  assert.equal(downloads.length, requestsBeforeRestore);
  const cachedCompanion = join(prepared.archiveDir, "companion.tgz");
  writeFileSync(cachedCompanion, Buffer.alloc(prepared.index.artifacts.macos_linux.bytes, 1));
  await assert.rejects(restorePreparedRelease(restoreArgs), { code: "UPDATE_DIGEST_MISMATCH" });
  indexReads = 2;
  const before = readdirSync(dir);
  await assert.rejects(prepareRelease(input), { code: "UPDATE_TARGET_CHANGED" });
  assert.deepEqual(readdirSync(dir), before);

  indexReads = 2;
  const changed = await bootstrapOnline({
    paths: resolvePlatformPaths({ home: dir, zymailHome: join(dir, ".zymail") }),
    config,
    readSource: () => ({
      status: "installed", identity: { ...activeIdentity, entry_sha256: `sha256:${"d".repeat(64)}` },
    }),
    async prepare(options) {
      try {
        return await prepareBootstrapRelease({ ...options, platform: "linux", registry });
      } catch (error) {
        throw Object.assign(error, { sourceVersion: activeIdentity.version, targetVersion: version });
      }
    },
    launcher: () => assert.fail("The installer must not run after the signed index changes"),
  });
  assert.equal(changed.code, "UPDATE_TARGET_CHANGED");
  assert.equal(changed.exitCode, 1);
  const changedSummary = formatOnlineInstallSummary(changed, { platform: "linux" });
  assert.match(changedSummary, /安装期间可用版本信息发生变化/);
  assert.match(changedSummary, /sh \.\/Zy-Mail-install\.sh/);
  assert.match(changedSummary, /错误码\s+UPDATE_TARGET_CHANGED/);

  const progress = [];
  await prepareBootstrapRelease({
    config, stagingDir: dir, platform: "win32", registry,
    onProgress: (event) => progress.push(event),
  });
  const indexBytes = readFileSync(files.indexPath).length;
  const appBytes = readFileSync(files.applicationPath).length;
  const winBytes = readFileSync(files.windowsPath).length;
  assert.deepEqual(progress, [
    { artifact: "index", phase: "metadata" },
    { artifact: "index", phase: "download", receivedBytes: 0, totalBytes: indexBytes },
    { artifact: "index", phase: "download", receivedBytes: indexBytes, totalBytes: indexBytes },
    { artifact: "index", phase: "verified", version, totalBytes: indexBytes },
    { stage: "target", version },
    { artifact: "application", phase: "metadata", version },
    { artifact: "application", phase: "download", receivedBytes: 0, totalBytes: appBytes, version },
    { artifact: "application", phase: "download", receivedBytes: appBytes, totalBytes: appBytes, version },
    { artifact: "application", phase: "verified", version, totalBytes: appBytes },
    { artifact: "windows", phase: "metadata", version },
    { artifact: "windows", phase: "download", receivedBytes: 0, totalBytes: winBytes, version },
    { artifact: "windows", phase: "download", receivedBytes: winBytes, totalBytes: winBytes, version },
    { artifact: "windows", phase: "verified", version, totalBytes: winBytes },
    { stage: "restore", version },
  ]);
});

test("bootstrap stages any signed newer release and leaves migration mode to preflight", async (t) => {
  const dir = workspace(t);
  const roots = await releaseTrees(dir);
  const signing = signingFixture();
  const files = await buildOnlineArtifacts({
    ...roots, ...signing, outputDir: join(dir, "online"), channel: "development", releaseSummary: "Fixture",
  });
  const config = { channel: "development", trustedKeys: signing.trustedKeys };
  const requests = [];
  const registry = {
    async downloadIndex({ destination }) { copyFileSync(files.indexPath, destination); return version; },
    async downloadPackage({ name, destination }) {
      requests.push(name);
      copyFileSync(name === ONLINE_RELEASE_ARTIFACT_NAMES.application ? files.applicationPath : files.macosLinuxPath,
        destination);
    },
  };
  const input = { config, stagingDir: dir, platform: "darwin", registry };
  const old = await prepareBootstrapRelease({ ...input, source: { version: "1.4.9" } });
  assert.equal(old.archiveOldData, undefined);
  assert.deepEqual(requests, [ONLINE_RELEASE_ARTIFACT_NAMES.application, ONLINE_RELEASE_ARTIFACT_NAMES.macos_linux]);
  const eligible = await prepareBootstrapRelease({ ...input, source: { version: "1.5.4" } });
  assert.equal(eligible.archiveOldData, undefined);
  const downloads = requests.length;
  const paths = resolvePlatformPaths({ home: dir, zymailHome: join(dir, ".zymail") });
  for (const [installedVersion, expected] of [
    [version, /本机已安装 v1\.6\.0，当前渠道提供的也是 v1\.6\.0/],
    ["1.7.0", /本机已安装 v1\.7\.0，当前渠道提供的是较旧的 v1\.6\.0/],
  ]) {
    const result = await bootstrapOnline({
      paths,
      config: { ...config, enabled: true },
      readSource: () => ({ status: "installed", identity: { version: installedVersion } }),
      prepare: (options) => prepareBootstrapRelease({ ...options, platform: "darwin", registry }),
    });
    if (installedVersion === version) {
      assert.equal(result.code, "UPDATE_BUILD_CONFLICT");
      assert.equal(result.exitCode, 1);
      continue;
    }
    assert.equal(result.code, "UPDATE_TARGET_CHANGED");
    assert.equal(result.exitCode, 1);
    const summary = formatOnlineInstallSummary(result, { platform: "darwin" });
    assert.match(summary, /当前渠道暂无可安装的更新/);
    assert.match(summary, expected);
    assert.match(summary, /可以继续使用本机版本/);
    assert.doesNotMatch(summary, /UPDATE_TARGET_CHANGED|错误码|重新运行|zy-mail doctor/);
    assert.equal(result.data.reason, "no_newer_version");
  }
  assert.equal(requests.length, downloads);
});

for (const [title, channel, indexTag, managedHttp] of [
  ["latest promotes all five packages and can reconcile, deliver or roll back", "development", "latest", false],
  ["HTTPS pilot delivers by command and keeps the stable market", "production", "pilot", false],
  ["managed HTTP stable delivers by verified command and keeps the HTTPS market", "production", "stable", true],
]) test("unified release " + title, { skip: process.platform === "win32" }, async (t) => {
    const dir = workspace(t);
    const certPath = join(dir, "registry.pem");
    const keyPath = join(dir, "server.key");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", keyPath, "-out", certPath],
    { stdio: "ignore" });
    const ca = readFileSync(certPath, "utf8");
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pub = publicKey.export({ type: "spki", format: "pem" });
    const envFile = join(dir, "release.env");
    function signerFile(name, key) {
      const path = join(dir, name + ".mjs");
      writeFileSync(path, "#!" + process.execPath + "\n"
        + 'import {sign} from "node:crypto"; import {readFileSync} from "node:fs";\n'
        + "process.stdout.write(sign(null,readFileSync(0)," + JSON.stringify(key.export({ type: "pkcs8", format: "pem" })) + "));\n",
      { mode: 0o700 });
      return path;
    }
    const signer = signerFile("signer", privateKey);
    const leaseKey = managedHttp && generateKeyPairSync("ed25519");
    const channelSigner = managedHttp ? ["--channel-signer", signerFile("channel-signer", leaseKey.privateKey)] : [];
    const leaseVersion = "1.0.0";
    const pointerName = (managedHttp ? CHANNEL_PACKAGE : ONLINE_RELEASE_INDEX_NAME) + "@" + indexTag;
    const pointers = new Map(indexTag === "latest" ? [[ONLINE_RELEASE_INDEX_NAME + "@dev", version]]
      : RELEASE_PACKAGES.map((name) => [name + "@latest", previousVersion]));
    const bytesByName = new Map();
    const written = [];
    let targetLatestLagged = false;
    const launchers = new Map([
      ["Zy-Mail-install.sh", Buffer.from("#!/bin/sh\n")],
      ["Zy-Mail-install.ps1", Buffer.from("\ufeff# fixture\n")],
    ]);
    let registryOrigin;
    const serveRegistry = (req, res) => {
      const tagRoute = /^\/npm\/-\/package\/([^/]+)\/dist-tags$/u.exec(req.url);
      if (tagRoute) {
        const name = decodeURIComponent(tagRoute[1]);
        const tags = {};
        for (const tag of ["dev", "pilot", "stable", "candidate", "latest"]) {
          const value = pointers.get(name + "@" + tag);
          if (value && !(targetLatestLagged && tag === "latest" && name === "zymail")) tags[tag] = value;
        }
        return res.end(JSON.stringify(tags));
      }
      const file = /^\/npm\/(tarball\/)?([^/]+)\/([^/]+)$/u.exec(req.url);
      const name = file && decodeURIComponent(file[2]);
      const bytes = bytesByName.get(name);
      const archivedVersion = name === CHANNEL_PACKAGE ? leaseVersion : version;
      if (!file || file[3] !== archivedVersion || !bytes) return res.writeHead(404).end();
      if (file[1]) return res.end(bytes);
      return res.end(JSON.stringify({ name, version: archivedVersion,
        dist: { tarball: registryOrigin + "npm/tarball/" + encodeURIComponent(name) + "/" + archivedVersion } }));
    };
    const server = createHttpsServer({ cert: ca, key: readFileSync(keyPath) }, (req, res) => {
      if (req.url.startsWith("/install/" + revision + "/")) {
        const bytes = launchers.get(basename(req.url));
        return bytes ? res.end(bytes) : res.writeHead(404).end();
      }
      return serveRegistry(req, res);
    });
    async function listen(server, protocol) {
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      t.after(() => new Promise((resolve) => server.close(resolve)));
      return protocol + "://127.0.0.1:" + server.address().port + "/";
    }
    const origin = await listen(server, "https");
    const { createServer: createHttpServer } = await import("node:http");
    registryOrigin = managedHttp ? await listen(createHttpServer(serveRegistry), "http") : origin;
    writeFileSync(envFile, [
      "INDEX_TAG=" + indexTag, "PUBLISH_AUTH=none", "KEY_ID=fixture", "REGISTRY_URL=" + registryOrigin + "npm/",
      "LAUNCHER_BASE_URL=" + origin + "install/", 'PUBLIC_KEY="' + pub + '"', 'CA_CERTIFICATE="' + ca + '"',
      ...(managedHttp ? [
        "REGISTRY_TRANSPORT=managed-http-readonly", "PROFILE_ID=fixture", "CHANNEL_KEY_ID=lease",
        "TRUST_EPOCH=1", "MIN_SEQUENCE=1", "MIN_APP_VERSION=1.0.0",
        "TRUST_NOT_AFTER=" + new Date(Date.now() + 7 * 86_400_000).toISOString(),
        'CHANNEL_PUBLIC_KEY="' + leaseKey.publicKey.export({ type: "spki", format: "pem" }) + '"',
      ] : []),
    ].join("\n"));
    const environment = readReleaseEnvironment({ envFile });
    const originalLaunchers = join(dir, "launchers");
    mkdirSync(originalLaunchers);
    for (const [name, bytes] of launchers) writeFileSync(join(originalLaunchers, name), bytes);
    const originals = await readLauncherOriginals(originalLaunchers);
    const revision = launcherRevision(originals);
    const launcherBuild = join(dir, "launcher-build.json");
    await writeReleaseJson(launcherBuild, { schema_version: 1, channel, index_tag: indexTag,
      launcher_revision: revision, launchers: Object.fromEntries(originals.map(({ name, ...fact }) => [name, fact])) });
    const candidateDirectory = join(dir, "signed-candidate");
    const candidate = await buildOnlineArtifacts({
      ...await releaseTrees(dir, { updateProfile: environment.updateProfile }),
      outputDir: candidateDirectory, channel, keyId: environment.keyId,
      trustedKeys: { [environment.keyId]: publicKey }, signIndex: (bytes) => sign(null, bytes, privateKey), releaseSummary: "Test release",
    });
    const packageFiles = [candidate.applicationPath, candidate.macosLinuxPath, candidate.windowsPath, candidate.dshPluginPath, candidate.indexPath];
    const nameByArchive = new Map(packageFiles.map((path, index) => [basename(path), RELEASE_PACKAGES[index]]));
    nameByArchive.set("channel-" + leaseVersion + ".tgz", CHANNEL_PACKAGE);
    const stub = {
      readTag: async (name, tag) => pointers.get(name + "@" + tag) ?? null,
      setTag: async (name, tag, value) => { written.push([name, tag, value]); pointers.set(name + "@" + tag, value); },
      readExact: async ({ name, version: requested, dest, expectedBytes, sha256: digest }) => {
        assert.equal(requested, name === CHANNEL_PACKAGE ? leaseVersion : version);
        const bytes = bytesByName.get(name);
        if (!bytes) throw Object.assign(new Error("Missing fixture artifact"), { code: "RELEASE_REGISTRY_VERSION_MISSING" });
        if (expectedBytes) assert.equal(bytes.length, expectedBytes);
        if (digest) assert.equal(sha256(bytes), digest);
        writeFileSync(dest, bytes, { flag: "wx" });
        return { bytes: bytes.length, sha256: sha256(bytes) };
      },
      publish: async (path) => { bytesByName.set(nameByArchive.get(basename(path)), readFileSync(path)); },
      close: async () => {},
    };
    const source = { version, sourceRevision: facts.source_revision };
    const dependencies = { readSource: async () => source, openRegistry: async () => stub };
    const keys = ["environment_fingerprint", "version", "source_revision", "build_id", "launcher_revision", "index_sha256", "artifacts"];
    function proof(job, stage, missingScenario = "") {
      const scenarios = stage === "verify" ? ["fresh", "upgrade", "resume", "migration"] : ["command"];
      if (!managedHttp && (stage === "verify" || indexTag === "latest")) scenarios.push("marketplace");
      const platform = { ordinary_user: true, actual_version: version, node_sqlite: true, chromium_started: true, service_ready: true,
        webui_healthy: true, scenarios: Object.fromEntries(scenarios.filter((name) => name !== missingScenario).map((name) => [name, "passed"])) };
      return { schema_version: 1, stage, ...Object.fromEntries(keys.map((key) => [key, job[key]])),
        target_network_readback: true, candidate_authorization_sha256: job.candidate_authorization_sha256,
        channel_manifest: job.channel_manifest, platforms: { macos: platform, linux: platform, windows: platform } };
    }
    async function startJob(name) {
      const releaseRoot = join(dir, name);
      const jobPath = join(releaseRoot, "release-job.json");
      const run = (phase, ...opts) => runPrivateRelease([phase, "--env-file", envFile, "--release-root", releaseRoot,
        "--expected-index-tag", indexTag, ...opts], dependencies);
      const write = (stage, job, missingScenario) =>
        writeReleaseJson(join(dir, name + "-" + stage + ".json"), proof(job, stage, missingScenario));
      const file = (stage) => join(dir, name + "-" + stage + ".json");
      await run("preflight", "--signer", signer, ...channelSigner,
        "--launcher-originals", originalLaunchers, "--launcher-build", launcherBuild);
      await run("stage", "--signer", signer, "--candidate-directory", candidateDirectory, ...channelSigner,
        ...(managedHttp ? ["--channel-version", leaseVersion, "--sequence", "1"] : []));
      const staged = await readReleaseJson(jobPath);
      const authorize = ["--authorize", staged.index_sha256];
      await assert.rejects(run("promote", ...authorize), { code: "RELEASE_VERIFICATION_REQUIRED" });
      assert.equal(staged.artifacts.length, 5);
      if (indexTag !== "latest") assert.deepEqual(staged.before, { [pointerName]: null });
      const inputs = join(dir, name + "-qa");
      await run("verify", "--acceptance-inputs", inputs);
      assert.deepEqual((await readReleaseJson(join(inputs, "accepted-inputs.json"))).artifacts, staged.artifacts);
      await write("verify", staged, "migration");
      await assert.rejects(run("verify", "--evidence", file("verify")), { code: "RELEASE_NATIVE_EVIDENCE_REQUIRED" });
      await write("verify", staged);
      await run("verify", "--evidence", file("verify"));
      await write("deliver", staged);
      return { run, authorize, read: () => readReleaseJson(jobPath), deliverEvidence: file("deliver"), write };
    }
    if (indexTag !== "latest") {
      const job = await startJob("scoped");
      assert.equal((await job.run("promote", ...job.authorize)).status, "promoted");
      assert.deepEqual(written, [[managedHttp ? CHANNEL_PACKAGE : ONLINE_RELEASE_INDEX_NAME, indexTag,
        managedHttp ? leaseVersion : version]]);
      const market = new Map(RELEASE_PACKAGES.map((name) => [name + "@latest", pointers.get(name + "@latest")]));
      assert.deepEqual([...market.values()], RELEASE_PACKAGES.map(() => previousVersion));
      const active = pointers.get(pointerName);
      pointers.set(pointerName, "9.9.9");
      await assert.rejects(job.run("deliver", "--evidence", job.deliverEvidence), { code: "RELEASE_TARGET_TAG_READBACK_PENDING" });
      pointers.set(pointerName, active);
      assert.equal((await job.run("deliver", "--evidence", job.deliverEvidence)).status, "delivered");
      assert.deepEqual((await job.read()).delivery_evidence.platforms.windows.scenarios, { command: "passed" });
      return;
    }
    const first = await startJob("first");
    assert.equal(written.length, 0);
    targetLatestLagged = true;
    await assert.rejects(first.run("promote", ...first.authorize), { code: "RELEASE_TARGET_TAG_READBACK_PENDING" });
    assert.equal((await first.read()).status, "promotion_pending_readback");
    assert.equal(written.length, 5);
    await assert.rejects(first.run("deliver", "--evidence", first.deliverEvidence), { code: "RELEASE_PROMOTION_REQUIRED" });
    targetLatestLagged = false;
    assert.equal((await first.run("promote", ...first.authorize)).status, "promoted");
    assert.equal(written.length, 5);
    pointers.set("dsh-coremail@latest", "9.9.9");
    await assert.rejects(first.run("rollback", ...first.authorize), { code: "RELEASE_TAGS_CHANGED" });
    assert.equal(written.length, 5);
    pointers.set("dsh-coremail@latest", version);
    assert.equal((await first.run("rollback", ...first.authorize)).status, "rolled_back");
    assert.deepEqual(written.slice(5), RELEASE_PACKAGES.map((name) => [name, "latest", null]));

    const second = await startJob("second");
    assert.equal((await second.run("promote", ...second.authorize)).status, "promoted");
    await assert.rejects(second.run("deliver"), { code: "RELEASE_DELIVERY_EVIDENCE_REQUIRED" });
    await second.write("deliver", await second.read(), "marketplace");
    await assert.rejects(second.run("deliver", "--evidence", second.deliverEvidence), { code: "RELEASE_NATIVE_EVIDENCE_REQUIRED" });
    await second.write("deliver", await second.read());
    assert.equal((await second.run("deliver", "--evidence", second.deliverEvidence)).status, "delivered");
    assert.equal((await second.read()).delivery_evidence.platforms.windows.scenarios.marketplace, "passed");
    await assert.rejects(second.run("rollback", ...second.authorize), { code: "RELEASE_ROLLBACK_AUTHORIZATION_REQUIRED" });
  });
