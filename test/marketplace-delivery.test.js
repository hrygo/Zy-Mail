import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { zipSync } from "fflate";

const root = mkdtempSync(join(realpathSync(tmpdir()), "zymail-marketplace-test-"));
process.env.ZYMAIL_HOME = join(root, "test-profile");
process.env.ZYMAIL_PROFILE_TEST = "0";
process.env.ZYMAIL_POLICY_TEST = "0";
process.env.ZYMAIL_NO_CONFIG_WARNING = "1";
test.after(() => rmSync(root, { recursive: true, force: true }));

const [
  { resolvePlatformPaths }, { defaultProductProfileDocument, getProductProfileStatus },
  { buildReleaseManifest }, { digestOf, summarize }, { PLATFORM_USER_BUNDLE_FILES },
  { chromiumPackageCandidates }, { runMarketplaceCommand }, { runMarketplaceOfflineInstall },
  { readManagedUpdateConfig, readManagedOfflineInstallReceipt },
  { readRetainedUpdate, stageUpdateTransaction, withUpdateTransaction },
] = await Promise.all([
  import("../src/platform/paths.js"), import("../src/product-profile.js"),
  import("../src/release/manifest.js"), import("../src/release/build-info.js"),
  import("../src/release/bundle-layout.js"), import("../src/install/chromium-offline.js"),
  import("../src/update/marketplace.js"), import("../src/update/marketplace-offline.js"), import("../src/update/config.js"),
  import("../src/update/transaction.js"),
]);

const [{ bootstrapOnline }, { hashSourceValue }] = await Promise.all([
  import("../src/update/bootstrap.js"), import("../src/upgrade/hash.js"),
]);

const target = "1.6.0";
const old = "1.5.4";
const registry = "https://fixture.invalid/npm/";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function fixture() {
  const directory = mkdtempSync(join(root, "case-"));
  const paths = resolvePlatformPaths({
    home: directory, zymailHome: join(directory, "data-home"),
    localAppData: join(directory, "Local"), appData: join(directory, "Roaming"),
  });
  return { directory, paths };
}

test("the marketplace command rejects an unpinned release before provisioning and installs a verified profile for browser login", async () => {
  const { directory, paths } = fixture();
  const product = join(directory, "product");
  mkdirSync(join(product, "config"), { recursive: true });
  writeFileSync(join(product, "package.json"), JSON.stringify({ name: "zymail", version: target }));
  const { publicKey } = generateKeyPairSync("ed25519");
  writeFileSync(join(product, "config", "update-channel.json"), JSON.stringify({
    schema_version: 1, channel: "development", index_tag: "latest", registry_url: registry,
    custom_ca: false, trusted_keys: { fixture: publicKey.export({ type: "spki", format: "pem" }) },
  }));
  const profilePath = join(paths.zymailHome, "policies", "product-profile.json");
  const args = ["--registry", registry, "--prepare-profile"];
  let signedVersion = old;
  const outcome = () => runMarketplaceCommand(args, {
    root: product, paths, readConfig: ({ readFallback }) => readFallback(),
    async prepare({ config, stagingDir, onAuthorization }) {
      assert.equal(config.registryUrl, registry);
      const index = { version: signedVersion };
      await onAuthorization({ signed: { index } });
      const releaseRoot = join(stagingDir, "release");
      const policies = join(releaseRoot, "policies");
      mkdirSync(policies, { recursive: true });
      writeFileSync(join(policies, "product-profile.json"), JSON.stringify(defaultProductProfileDocument()));
      writeFileSync(join(policies, "recipient-policy.json"), JSON.stringify({
        kind: "zymail-recipient-policy", schema_version: 1, policy_version: "0.0.0", protected_recipients: [],
      }));
      writeFileSync(join(releaseRoot, "release-manifest.json"), JSON.stringify({ cli_version: target }));
      return { releaseRoot, index };
    },
  });
  assert.equal((await outcome()).code, "UPDATE_TARGET_CHANGED");
  assert.equal(existsSync(profilePath), false);
  signedVersion = target;
  assert.equal((await outcome()).code, "MARKETPLACE_PROFILE_READY");
  assert.equal(getProductProfileStatus({ profilePath }).status, "ready");
  assert.equal(existsSync(paths.currentLink), false);
  assert.equal(existsSync(paths.db), false);
});

test("the market installer keeps the exact version and uses its dependency profile only on the same source", async () => {
  const { directory: product, paths } = fixture();
  const nodePath = join(product, process.platform === "win32" ? "node.exe" : "node");
  writeFileSync(nodePath, "", { mode: 0o700 });
  mkdirSync(join(product, "config"));
  writeFileSync(join(product, "package.json"), JSON.stringify({ name: "zymail", version: target }));
  const { publicKey } = generateKeyPairSync("ed25519");
  writeFileSync(join(product, "config", "update-channel.json"), JSON.stringify({
    schema_version: 1, channel: "development", index_tag: "latest", registry_url: registry,
    custom_ca: false, trusted_keys: { fixture: publicKey.export({ type: "spki", format: "pem" }) },
  }));
  const opts = { root: product, paths, nodePath, readConfig: ({ readFallback }) => readFallback(), prepare: assert.fail };
  assert.equal((await runMarketplaceCommand(["--registry", "https://other.invalid/npm/"], opts)).code, "UPDATE_POLICY_CHANGED");
  const initialized = await runMarketplaceCommand(["--registry", registry], {
    ...opts,
    async bootstrap({ expectedVersion, allowFresh, reloadConfig, marketplace }) {
      assert.equal(expectedVersion, target);
      assert.equal(allowFresh, true);
      const config = reloadConfig();
      assert.equal(config.registryUrl, registry);
      assert.equal(config.npmPath, null, "a host with Node alone can use the verified offline payload");
      assert.equal(config.nodePath, nodePath);
      assert.equal(marketplace.isStandalone(config), true);
      return { status: "ready" };
    },
  });
  assert.equal(initialized.status, "ready");
});

test("the HTTP marketplace only observes or restores its original locally retained candidate", async () => {
  const { directory: product, paths } = fixture();
  writeFileSync(join(product, "package.json"), JSON.stringify({ name: "zymail", version: target }));
  const origin = "http://fixture.invalid/npm/";
  const args = ["--registry", origin];
  let configReads = 0;
  const opts = { root: product, paths, readConfig() { configReads++; return { enabled: false }; }, prepare: assert.fail };
  assert.equal((await runMarketplaceCommand(args, opts)).code, "UPDATE_POLICY_CHANGED");
  assert.equal((await runMarketplaceCommand([...args, "--prepare-profile"], opts)).code, "UPDATE_POLICY_CHANGED");
  assert.equal(readRetainedUpdate(paths), null);
  const buildId = `sha256:${"b".repeat(32)}`;
  const application = "a".repeat(64);
  const indexSha256 = "c".repeat(64);
  const jobId = "up_fa1e";
  const verified = { indexSha256, index: { channel: "production", version: target, build_id: buildId,
    artifacts: { application: { sha256: application } } } };
  await withUpdateTransaction(paths, ({ directory }) => stageUpdateTransaction({
    directory, operation: "bootstrap", source: null,
    config: { enabled: true, channel: "production", indexTag: "latest", registryUrl: origin, trustedKeys: { fixture: "key" } },
    prepare: async stagingDir => {
      const archiveDir = mkdtempSync(join(stagingDir, "archives-"));
      return { ...verified, archiveDir };
    },
  }));
  const record = readRetainedUpdate(paths);
  assert.equal((await runMarketplaceCommand(args, opts)).code, "UPDATE_POLICY_CHANGED", "an HTTP pre-install transaction cannot launch");
  const jobRoot = join(paths.data, "upgrade", "jobs", jobId);
  mkdirSync(jobRoot, { recursive: true });
  const input = { job_root: jobRoot, paths: { home: paths.zymailHome }, from: { route: "fresh" },
    to: { target_version: target, build_id: buildId, package_sha256: `sha256:${application}` } };
  const history = ["quiesced", "backed_up", "prepared", "verified"].flatMap(phase =>
    ["begin", "complete"].map(kind => ({ kind, phase, evidence: {} })));
  const evidence = { phase: "db_switched", evidence: {} };
  history.push({ ...evidence, kind: "begin" });
  const journal = { schema_version: 1, job_id: jobId, job_root: jobRoot, input, input_hash: hashSourceValue(input),
    phase: "verified", sequence: history.length, intent: evidence, write_intent: false,
    history: history.map((entry, index) => ({ ...entry, sequence: index + 1 })) };
  writeFileSync(join(jobRoot, "journal.json"), JSON.stringify({ ...journal, checksum: hashSourceValue(journal) }));
  let launched = false;
  const recover = { ...opts, bootstrap: options => bootstrapOnline({ ...options, readSource: assert.fail,
    async restore({ config, stagingDir, archiveDir, proofConfig, completeDownloads }) {
      assert.equal(config.registryUrl, origin);
      assert.deepEqual(proofConfig.trustedKeys, { fixture: "key" });
      assert.equal(completeDownloads, undefined);
      const releaseRoot = mkdtempSync(join(stagingDir, "release-"));
      const installer = join(releaseRoot, "scripts", "install.js");
      mkdirSync(dirname(installer));
      writeFileSync(installer, '"ZYMAIL_ONLINE_AUTHORIZATION_CONTEXT"; "recovery_local_only";');
      return { ...verified, archiveDir, releaseRoot };
    },
    async launcher({ config, contextPath }) {
      assert.equal(config.nodePath, process.execPath);
      const context = JSON.parse(readFileSync(contextPath, "utf8"));
      assert.equal(context.job_id, jobId);
      assert.equal(context.recovery_local_only, true);
      assert.equal(context.index_sha256, indexSha256);
      launched = true;
      return { exitCode: 23, receipt: { status: "failed", phase: "recovery_required",
        migration: { job_id: jobId }, error: { code: "UPGRADE_RECOVERY_REQUIRED" } } };
    },
  }) };
  assert.equal((await runMarketplaceCommand(args, recover)).code, "UPGRADE_RECOVERY_REQUIRED");
  assert.equal(launched, true);
  launched = false;
  writeFileSync(join(product, "package.json"), JSON.stringify({ name: "zymail", version: old }));
  assert.equal((await runMarketplaceCommand([...args, "--pending"], recover)).code, "UPDATE_TRANSACTION_CONFLICT");
  writeFileSync(join(product, "package.json"), JSON.stringify({ name: "zymail", version: target }));
  assert.equal((await runMarketplaceCommand(["--registry", "http://wrong.invalid/npm/"], recover)).code, "UPDATE_TRANSACTION_CONFLICT");
  assert.equal((await runMarketplaceCommand([...args, "--continue", "f".repeat(64)], recover)).code, "UPDATE_TRANSACTION_CONFLICT");
  assert.equal(launched, false);
  assert.equal((await runMarketplaceCommand([...args, "--pending"], recover)).data.candidate_id, record.candidate_id);
  assert.equal((await runMarketplaceCommand([...args, "--continue", record.candidate_id], recover)).code, "UPGRADE_RECOVERY_REQUIRED");
  assert.equal(launched, true);
  assert.equal(configReads, 0);
});

test("an approved software-center release verifies archived bytes before the existing installer can activate it", async () => {
  const { directory, paths } = fixture();
  const windows = process.platform === "win32";
  const layout = windows ? "windows" : "macos-linux";
  const role = windows ? "windows" : "macos_linux";
  const platformRoot = join(directory, "bundle");
  const delivery = join(directory, "delivery");
  mkdirSync(delivery);
  const hash = `sha256:${"a".repeat(64)}`;
  const facts = {
    schema_version: 2, product: "zy-mail", version: target, source_revision: "a".repeat(40),
    schema_max: "001-fixture", schema_fingerprint: hash,
    schema_target: { epoch: 1, migration_head: "m001", schema_hash: hash, schema_fingerprint: hash, checksum: hash },
    upgrade: { policy_hash: hash, catalog_hash: hash, migration_bundle_hash: hash,
      minimum_source_version: "1.5.0", source_range: ">=1.5.0 <1.6.0" },
  };
  const build = { ...facts, build_kind: windows ? "windows" : "user", build_id: digestOf(facts) };
  const application = `packages/zymail-${target}.tgz`;
  const payload = `packages/zymail-${target}-offline.tgz`;
  const payloadBytes = Buffer.from("signed offline runtime fixture");
  const entries = {
    ...Object.fromEntries(PLATFORM_USER_BUNDLE_FILES[layout].map((name) => [name, Buffer.from("fixture")])),
    [application]: Buffer.from("signed normal runtime fixture"),
    [payload]: payloadBytes,
    "packages/SHA256SUMS": Buffer.from("checksums fixture"),
    "build-info.json": Buffer.from(JSON.stringify(build)),
  };
  for (const [name, bytes] of Object.entries(entries)) {
    const file = join(platformRoot, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes, { mode: name === "install.sh" ? 0o755 : 0o600 });
  }
  const platformManifest = buildReleaseManifest({
    root: platformRoot, cliVersion: target, skillVersion: target, contractVersion: "1.0", build: summarize(build),
  });
  entries["release-manifest.json"] = Buffer.from(JSON.stringify(platformManifest));
  writeFileSync(join(platformRoot, "release-manifest.json"), entries["release-manifest.json"]);
  const archiveName = `zymail-${target}-${windows ? "windows.zip" : "macos-linux.tar.gz"}`;
  const archive = join(delivery, archiveName);
  if (windows) writeFileSync(archive, zipSync(entries));
  else execFileSync("/usr/bin/tar", ["-czf", archive, "-C", platformRoot, "."], { env: { COPYFILE_DISABLE: "1" } });
  const archiveBytes = readFileSync(archive);
  const chromiumFile = chromiumPackageCandidates({ version: target })[0];
  const chromiumBytes = Buffer.from("signed chromium fixture");
  writeFileSync(join(delivery, chromiumFile), chromiumBytes);
  const offlineManifest = Buffer.from(JSON.stringify({
    schema_version: 1, channel: "production", version: target, build_id: build.build_id, source_revision: build.source_revision,
    platform_archives: { [role]: { file: archiveName, bytes: archiveBytes.length, sha256: sha256(archiveBytes) } },
    toolchains: [{ platform: process.platform, arch: process.arch,
      chromium: { file: chromiumFile, bytes: chromiumBytes.length, sha256: sha256(chromiumBytes) } }],
  }));
  writeFileSync(join(delivery, "release-offline.json"), offlineManifest);
  const policyPath = join(directory, "updates.json");
  const receiptPath = join(directory, "offline-install.json");
  writeFileSync(policyPath, '{"enabled":false}', { mode: 0o600 });
  const receiptBytes = Buffer.from(JSON.stringify({
    schema_version: 1, version: target, directory: delivery, manifest_sha256: sha256(offlineManifest),
  }));
  writeFileSync(receiptPath, receiptBytes, { mode: 0o600 });
  const protectedRead = (file) => windows ? {
    platform: "win32", configPath: file,
    realpath: () => "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    execFile: () => "OK:" + readFileSync(file).toString("base64"),
  } : { configPath: file, trustRoot: directory, administratorUid: process.getuid() };
  let installed = false;
  const options = {
    expectedVersion: target, paths, readPolicy: () => readManagedUpdateConfig(protectedRead(policyPath)),
    readReceipt: () => readManagedOfflineInstallReceipt(protectedRead(receiptPath)),
    readSource: () => ({ status: "installed", identity: { version: old } }),
    readActive: () => ({
      identity: { version: target, build_id: build.build_id }, package_sha256: `sha256:${sha256(payloadBytes)}`,
    }),
    async install({ root: releaseRoot, packagePath, chromium }) {
      assert.ok(existsSync(join(releaseRoot, windows ? "setup.ps1" : "install.sh")));
      assert.deepEqual(readFileSync(packagePath), payloadBytes);
      assert.deepEqual(readFileSync(chromium), chromiumBytes);
      installed = true;
      return { exitCode: 0, receipt: {
        status: "ready", installation: { status: "installed", version: target }, completion: { overall: "ready" },
        service: { registered: true, enabled: true, active: true, healthy: true, health_url: "http://127.0.0.1:12345/api/health" },
      } };
    },
  };
  const tampered = Buffer.from(archiveBytes);
  tampered[0] ^= 1;
  writeFileSync(archive, tampered);
  await assert.rejects(runMarketplaceOfflineInstall(options), { code: "UPDATE_OFFLINE_DELIVERY_INVALID" });
  assert.equal(installed, false);
  writeFileSync(archive, archiveBytes);

  if (!windows) {
    chmodSync(receiptPath, 0o666);
    await assert.rejects(runMarketplaceOfflineInstall(options), { code: "UPDATE_CONFIG_UNTRUSTED" });
    assert.equal(installed, false);
    chmodSync(receiptPath, 0o600);
  }
  const unrelated = Buffer.from(receiptBytes.toString().replace(target, "1.7.0"));
  writeFileSync(receiptPath, unrelated);
  await assert.rejects(runMarketplaceOfflineInstall(options), { code: "UPDATE_OFFLINE_DELIVERY_INVALID" });
  assert.equal(installed, false);
  writeFileSync(receiptPath, receiptBytes);

  await withUpdateTransaction(paths, ({ directory: updateRoot }) => stageUpdateTransaction({
    directory: updateRoot, operation: "bootstrap",
    source: { version: old, build_id: null, entry_sha256: hash },
    config: { enabled: true, channel: "development", indexTag: "latest", registryUrl: registry,
      trustedKeys: { fixture: "unused in archived preparation fixture" } },
    prepare: async (staging) => ({
      archiveDir: mkdtempSync(join(staging, "archives-")), indexSha256: sha256(offlineManifest),
      index: { version: target, build_id: build.build_id, channel: "development",
        artifacts: { application: { sha256: sha256(payloadBytes) } } },
    }),
  }));
  for (const exitCode of [0, 10]) {
    await assert.rejects(runMarketplaceOfflineInstall({ ...options,
      install: async () => ({
        exitCode, receipt: {
          phase: "migration_handoff", exit_code: exitCode, status: exitCode === 0 ? "ready" : "needs_user_action",
          installation: { status: "staged", version: target },
          completion: { overall: exitCode === 0 ? "ready" : "needs_action" },
          migration: { job_id: "up_aaaa", migration_handoff: { status: "pending", source_version: old, target_version: target,
            handoff_id: "mh_2026-11-26T10-15-00-000Z_aaaabbbb_ccccdddd", handoff_path: join(delivery, "handoff.json") } },
        },
      }),
    }), { code: "UPDATE_MIGRATION_HANDOFF_UNVERIFIED" });
  }
  const finished = await runMarketplaceOfflineInstall(options);
  assert.equal(finished.code, "UPDATE_INSTALL_READY");
  assert.equal(finished.data.webui_url, "http://127.0.0.1:12345");
  assert.equal(installed, true);
  assert.equal(readRetainedUpdate(paths), null);
});
