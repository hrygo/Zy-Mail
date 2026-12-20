import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { get as getHttps } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { readReleaseEnvironment } from "../scripts/release-update-profile.js";
import { openAcceptanceRegistry } from "../scripts/release-acceptance-registry.js";
import { launcherRevision, readLauncherOriginals } from "../scripts/lib/release-launcher-location.js";
import { ONLINE_RELEASE_ARTIFACT_NAMES, ONLINE_RELEASE_INDEX_NAME } from "../src/release/online-index.js";
import { CHANNEL_PACKAGE, CHANNEL_MANIFEST_FILENAME, CHANNEL_SIGNATURE_FILENAME } from "../src/release/channel-manifest.js";
import { onlineArtifactPaths } from "../scripts/verify-online-release.js";
import { openReleaseRegistry, RELEASE_PACKAGES } from "../scripts/lib/release-registry.js";
import { environmentSnapshot, moveReleaseTags, readReleaseJson, sha256, verifyJourneyEvidence, writeReleaseJson } from "../scripts/lib/private-release-receipts.js";
import { readCandidateAuthorization, writeCandidateAuthorization } from "../scripts/lib/release-candidate-authorization.js";
import { withReleaseWriterLock } from "../scripts/lib/release-writer-lock.js";
import { runPrivateRelease, validateReleaseSourceFacts } from "../scripts/release-private.js";
import { writeUpdateArchive } from "../src/update/archive.js";

const version = "1.21.2";
const pem = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" });
const environmentFile = (contents) => `INDEX_TAG=stable\nKEY_ID=enterprise\nPUBLIC_KEY="${pem}"\n${contents}`;

test("write-only Folib environment selects production without an online fallback", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "zymail-release-test-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const envFile = join(temp, "enterprise.env");
  await writeFile(envFile, environmentFile("PUBLISH_REGISTRY_URL=http://registry.example.test/repository/npm/\n"));
  const config = readReleaseEnvironment({ mode: "offline", envFile });
  assert.equal(config.writeUrl, "http://registry.example.test/repository/npm/");
  assert.equal(config.channel, "production");
  assert.equal(config.updateProfile, null);
  assert.equal(config.readUrl, null);
  assert.throws(() => readReleaseEnvironment({ mode: "online", envFile }), { code: "UPDATE_CONFIG_INVALID" });
});

test("Folib exact read and npm publish scope Basic to the configured repository", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "zymail-release-test-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const token = Buffer.from("fixture:pass").toString("base64");
  let requests = 0;
  let escaped = false;
  const server = createServer((req, res) => {
    requests++;
    assert.equal(req.headers.authorization, "Basic " + token);
    if (req.url === `/npm/repository/dsh-coremail/${version}`) {
      return res.end(JSON.stringify({
        name: "dsh-coremail", version,
        dist: { tarball: origin + (escaped ? "/other/plugin.tgz" : "/npm/repository/dsh-coremail/-/dsh-coremail.tgz") },
      }));
    }
    assert.equal(req.url, "/npm/repository/dsh-coremail/-/dsh-coremail.tgz");
    res.end("raw archive");
  });
  const origin = await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve("http://127.0.0.1:" + server.address().port)));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const writeUrl = origin + "/npm/repository/";
  let npmCalls = 0;
  const registry = await openReleaseRegistry({ url: writeUrl, auth: { scheme: "Basic", value: token }, npm: async (args, options) => {
    npmCalls++;
    assert.ok(args.includes(writeUrl));
    const npmrc = await readFile(args[args.indexOf("--userconfig") + 1], "utf8");
    assert.ok(npmrc.includes("@zymail-release:registry=" + writeUrl));
    assert.ok(npmrc.includes(`//${new URL(writeUrl).host}/npm/repository/:_auth=\${ZYMAIL_RELEASE_JOB_AUTH}`));
    assert.ok(!npmrc.includes(token));
    assert.equal(options.env.ZYMAIL_RELEASE_JOB_AUTH, token);
    assert.notEqual(options.env.HOME, process.env.HOME);
  } });
  t.after(() => registry.close());
  const dest = join(temp, "readback.tgz");
  await registry.readExact({ name: "dsh-coremail", version, dest, maxBytes: 100 });
  assert.equal(await readFile(dest, "utf8"), "raw archive");
  await registry.publish(dest);
  assert.equal(npmCalls, 1);
  escaped = true;
  await assert.rejects(registry.readExact({ name: "dsh-coremail", version, dest: join(temp, "bad.tgz"), maxBytes: 100 }),
    { code: "RELEASE_REGISTRY_URL_UNTRUSTED" });
  assert.equal(requests, 3);
});

test("actual npm publish sends exactly one candidate and authenticates with repository-path Basic", { skip: process.platform === "win32" }, async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "zymail-release-test-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const token = Buffer.from("publisher:fixture-only").toString("base64");
  const calls = [];
  const server = createServer(async (req, res) => {
    if (req.method === "GET") {
      res.writeHead(404, { "content-type": "application/json" }).end('{"error":"not found"}');
      return;
    }
    const chunks = [];
    for await (const data of req) chunks.push(data);
    calls.push({ method: req.method, path: req.url, authorization: req.headers.authorization,
      body: JSON.parse(Buffer.concat(chunks)) });
    res.writeHead(201, { "content-type": "application/json" }).end('{"ok":true}');
  });
  const port = await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const file = join(temp, "dsh-coremail-" + version + ".tgz");
  await writeUpdateArchive(file, [{
    path: "package/package.json", content: Buffer.from(JSON.stringify({ name: "dsh-coremail", version })),
  }]);
  const registry = await openReleaseRegistry({ url: "http://127.0.0.1:" + port + "/npm/enterprise/",
    auth: { scheme: "Basic", value: token } });
  t.after(() => registry.close());
  await registry.publish(file);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "PUT");
  assert.equal(calls[0].path, "/npm/enterprise/dsh-coremail");
  assert.equal(calls[0].authorization, "Basic " + token);
  assert.deepEqual(calls[0].body["dist-tags"], { candidate: version });
  const entry = Object.values(calls[0].body._attachments)[0];
  assert.deepEqual(Buffer.from(entry.data, "base64"), await readFile(file));
});

test("write-only preflight persists a redacted immutable environment and checks its actual signing key", { skip: process.platform === "win32" }, async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "zymail-release-test-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const keys = generateKeyPairSync("ed25519");
  const publicKey = keys.publicKey.export({ type: "spki", format: "pem" });
  const fixtureKey = keys.privateKey.export({ type: "pkcs8", format: "pem" });
  const env = join(temp, "release.env");
  const signer = join(temp, "signer.mjs");
  const directory = join(temp, "release");
  const registry = "http://example.test/nested/npm/";
  await writeFile(env, `INDEX_TAG=stable\nKEY_ID=enterprise\nPUBLISH_AUTH=none\nPUBLIC_KEY="${publicKey}"\nPUBLISH_REGISTRY_URL=${registry}\n`);
  const signingScript = `#!${process.execPath}\nimport {sign} from 'node:crypto'; import {readFileSync} from 'node:fs';\nprocess.stdout.write(sign(null,readFileSync(0),${JSON.stringify(fixtureKey)}));\n`;
  await writeFile(signer, signingScript, { mode: 0o700 });
  const args = ["preflight", "--env-file", env, "--mode", "offline", "--release-root", directory, "--signer", signer];
  let reads = 0;
  const options = {
    readSource: async () => ({ version, sourceRevision: "1".repeat(40) }),
    openRegistry: async ({ url }) => {
      assert.equal(url, registry);
      return { readTag: async () => { reads++; return null; }, close: async () => {} };
    },
  };
  const receipt = await runPrivateRelease(args, options);
  assert.equal(receipt.status, "preflight");
  assert.equal(reads, 5);
  assert.match(receipt.environment_fingerprint, /^[a-f0-9]{64}$/);
  const jobFile = join(directory, receipt.receipt);
  assert.equal((await readReleaseJson(jobFile)).registry_permissions.publish, "pending_stage");
  assert.ok(!(await readFile(jobFile, "utf8")).includes(registry));
  assert.deepEqual(await runPrivateRelease(args, options), receipt);
  await writeFile(env, (await readFile(env, "utf8")).replace("INDEX_TAG=stable", "INDEX_TAG=pilot"));
  await assert.rejects(runPrivateRelease(args, options), { code: "RELEASE_ENVIRONMENT_CHANGED" });
  const mismatch = args.with(args.indexOf(directory), join(temp, "wrong-key"));
  await writeFile(env, (await readFile(env, "utf8")).replace(publicKey, pem));
  await assert.rejects(runPrivateRelease(mismatch, options), { code: "RELEASE_SIGNER_KEY_MISMATCH" });
});

test("tag reconciliation freezes a partial advance and records an applied response loss", async () => {
  const tags = ["zymail", "dsh-coremail"].map((name) => ({ name, tag: "latest" }));
  const before = Object.fromEntries(tags.map(({ name, tag }) => [name + "@" + tag, null]));
  const after = Object.fromEntries(tags.map(({ name, tag }) => [name + "@" + tag, version]));
  const actual = { ...before };
  const calls = [];
  let loseResponse = true;
  const registry = {
    readTag: async (name, tag) => actual[name + "@" + tag],
    setTag: async (name, tag, target) => {
      calls.push(name);
      if (name === "dsh-coremail" && loseResponse) throw new Error("offline before write");
      actual[name + "@" + tag] = target;
      if (loseResponse) throw new Error("lost reply after commit");
    },
  };
  const receipts = [];
  const params = { registry, tags, before, after, save: async (value) => receipts.push(structuredClone(value)) };
  await assert.rejects(moveReleaseTags(params), /offline before write/u);
  assert.equal(receipts.at(-1).status, "frozen");
  assert.deepEqual(receipts.at(-1).observed, { "zymail@latest": version, "dsh-coremail@latest": null });
  await assert.rejects(moveReleaseTags(params), { code: "RELEASE_TAGS_CHANGED" });
  assert.deepEqual(calls, ["zymail", "dsh-coremail"]);
  loseResponse = false;
  actual["dsh-coremail@latest"] = version;
  await moveReleaseTags(params);
  assert.equal(receipts.at(-1).status, "promoted");
  assert.deepEqual(receipts.at(-1).observed, after);
});

test("candidate authorization pins all five archive bytes and expires before use outside the grant", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "zymail-grant-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const environment = { publicKey, keyId: "fixture", readUrl: "https://registry.example.test/npm/", channel: "development", indexTag: "latest" };
  const job = { environment_fingerprint: "a".repeat(64), channel: "development", index_tag: "latest",
    launcher_revision: "b".repeat(64), index_sha256: "f".repeat(64), channel_manifest: null,
    artifacts: ["zymail", "@zymail-release/install-unix", "@zymail-release/install-windows", "dsh-coremail", "@zymail-release/index"]
      .map((name) => ({ name, version, bytes: 10, sha256: "c".repeat(64) })) };
  const now = Date.parse("2026-11-26T00:00:00Z");
  job.candidate_authorization_sha256 = await writeCandidateAuthorization({
    directory, job, environment, sign: (bytes) => sign(null, bytes, privateKey), now,
  });
  assert.deepEqual((await readCandidateAuthorization({ directory, job, environment, now })).artifacts, job.artifacts);
  const forged = structuredClone(job);
  forged.artifacts[3].sha256 = "d".repeat(64);
  await assert.rejects(readCandidateAuthorization({ directory, job: forged, environment, now }),
    { code: "RELEASE_CANDIDATE_AUTHORIZATION_MISMATCH" });
  await assert.rejects(readCandidateAuthorization({ directory, job, environment, now: now + 86_400_000 }),
    { code: "RELEASE_CANDIDATE_AUTHORIZATION_MISMATCH" });
  assert.throws(() => verifyJourneyEvidence({ ...job, schema_version: 1, stage: "verify" }, { ...job, mode: "online" }, "verify"),
    { code: "RELEASE_NATIVE_EVIDENCE_REQUIRED" });
});

async function archiveFixture(path, name, releaseVersion, files = [], manifest = {}) {
  await writeUpdateArchive(path, [
    { path: "package/package.json", content: Buffer.from(JSON.stringify({ ...manifest, name, version: releaseVersion })) },
    ...files,
  ]);
  const bytes = await readFile(path);
  return { name, version: releaseVersion, bytes: bytes.length, sha256: sha256(bytes) };
}

async function leaseFixture(path, leaseVersion, index, sequence, key, { expired = false } = {}) {
  const now = Date.now();
  const manifest = {
    schema_version: 1, key_id: "lease", profile_id: "fixture", channel: "production",
    index_tag: "pilot", trust_epoch: 1, sequence,
    issued_at: new Date(now - 60_000).toISOString(),
    expires_at: new Date(now + (expired ? -1000 : 72_000_000)).toISOString(),
    min_app_version: "1.0.0", index,
  };
  const bytes = Buffer.from(JSON.stringify(manifest));
  const fact = await archiveFixture(path, CHANNEL_PACKAGE, leaseVersion, [
    { path: "package/" + CHANNEL_MANIFEST_FILENAME, content: bytes },
    { path: "package/" + CHANNEL_SIGNATURE_FILENAME, content: sign(null, bytes, key) },
  ]);
  return { ...fact, sequence, expires_at: manifest.expires_at };
}

test("the isolated registry lets npm resolve the exact signed market and product packages", { skip: process.platform === "win32" }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "zymail-market-acceptance-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keys = generateKeyPairSync("ed25519");
  const environment = {
    mode: "online", channel: "production", indexTag: "stable", registryTransport: "https-only",
    writeUrl: "https://write.example.invalid/npm/", readUrl: "https://read.example.invalid/npm/",
    publishAuth: "none", readMode: "anonymous", profileId: "fixture", keyId: "app",
    publicKey: keys.publicKey.export({ type: "spki", format: "pem" }),
  };
  const paths = onlineArtifactPaths(dir, version);
  const application = await archiveFixture(paths.applicationPath, RELEASE_PACKAGES[0], version);
  const unix = await archiveFixture(paths.macosLinuxPath, RELEASE_PACKAGES[1], version);
  const windows = await archiveFixture(paths.windowsPath, RELEASE_PACKAGES[2], version);
  const pluginRoot = fileURLToPath(new URL("../packages/dsh-mail/", import.meta.url));
  const pluginManifest = await readReleaseJson(join(pluginRoot, "package.json"));
  const pluginFiles = [
    "cordis.patch.yml", "client.js", "icon.svg", "README.md", "DEVELOPMENT.md", "assets/install-guide.html",
    "locale/en.json", "locale/zh.json",
    ...["abortable", "coexistence-attach", "config", "desktop-ipc", "email-routes", "forge", "guide-route",
      "host-node", "index", "launch", "native-app", "offline", "runner", "setup", "skill", "status", "url"]
      .map((name) => "src/" + name + ".mjs"),
  ];
  const plugin = await archiveFixture(paths.dshPluginPath, RELEASE_PACKAGES[3], version,
    await Promise.all(pluginFiles.map(async (path) => ({ path: "package/" + path, content: await readFile(join(pluginRoot, path)) }))),
    { ...pluginManifest, dependencies: { zymail: version } });
  const sourceRevision = "1".repeat(40);
  const indexJson = Buffer.from(JSON.stringify({
    schema_version: 1, key_id: "app", channel: "production", issued_at: new Date().toISOString(),
    version, build_id: "sha256:" + "1".repeat(32), source_revision: sourceRevision,
    minimum_source_version: version, source_range: ">=" + version + " <" + version, release_summary: "Fixture",
    artifacts: {
      application, macos_linux: { ...unix, release_manifest_sha256: "2".repeat(64) },
      windows: { ...windows, release_manifest_sha256: "3".repeat(64) },
    },
  }));
  const index = await archiveFixture(paths.indexPath, ONLINE_RELEASE_INDEX_NAME, version, [
    { path: "package/release.json", content: indexJson },
    { path: "package/release.sig", content: sign(null, indexJson, keys.privateKey) },
  ]);
  const launchers = join(dir, "launchers");
  await mkdir(launchers);
  await writeFile(join(launchers, "Zy-Mail-install.sh"), "#!/bin/sh\n");
  await writeFile(join(launchers, "Zy-Mail-install.ps1"), "\ufeff# fixture\n");
  const revision = launcherRevision(await readLauncherOriginals(launchers));
  const job = {
    schema_version: 1, purpose: "isolated-acceptance", version, source_revision: sourceRevision,
    environment_fingerprint: sha256(JSON.stringify(environmentSnapshot(environment, revision))),
    launcher_revision: revision, channel: environment.channel, index_tag: environment.indexTag,
    artifacts: [application, unix, windows, plugin, index], index_sha256: sha256(indexJson), channel_manifest: null,
  };
  const grant = await writeCandidateAuthorization({ directory: dir, job, environment, sign: (raw) => sign(null, raw, keys.privateKey) });
  for (const file of ["candidate-authorization.json", "candidate-authorization.sig"]) {
    await writeFile(join(dir, file), await readFile(join(dir, "candidate-authorizations", grant, file)));
  }
  await writeReleaseJson(join(dir, "accepted-inputs.json"), { ...job, candidate_authorization_sha256: grant });
  const certFile = join(dir, "registry.pem");
  const keyFile = join(dir, "registry-key.pem");
  await promisify(execFile)("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", keyFile, "-out", certFile]);
  const cert = await readFile(certFile);
  const { url, server } = await openAcceptanceRegistry({
    directory: dir, environment, tls: { cert, key: await readFile(keyFile) },
    dependencyRegistry: "https://dep-mirror.example.invalid/npm/",
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const read = (path) => new Promise((resolve, reject) => {
    getHttps(url + path, { ca: cert }, (response) => {
      response.resume();
      resolve(response);
    }).once("error", reject);
  });
  const forwarded = await read("approved-dependency");
  assert.equal(forwarded.statusCode, 307);
  assert.equal(forwarded.headers.location, "https://dep-mirror.example.invalid/npm/approved-dependency");
  assert.equal((await read("zymail/0.1.0")).statusCode, 404);
  const npmRoot = join(dir, "npm");
  await mkdir(npmRoot);
  const npmrc = join(npmRoot, "user.npmrc");
  const global = join(npmRoot, "global.npmrc");
  await Promise.all([writeFile(npmrc, ""), writeFile(global, "")]);
  await promisify(execFile)("npm", [
    "install", "dsh-coremail@latest", "--registry", url, "--cafile", certFile, "--userconfig", npmrc, "--globalconfig", global,
    "--cache", join(npmRoot, "cache"), "--ignore-scripts", "--no-fund", "--no-audit", "--fetch-retries=0",
    "--update-notifier=false",
  ], { cwd: npmRoot, env: { PATH: process.env.PATH, HOME: npmRoot }, timeout: 15_000 });
  const { packages } = await readReleaseJson(join(npmRoot, "package-lock.json"));
  for (const name of ["dsh-coremail", "zymail"]) {
    assert.equal(packages["node_modules/" + name]?.version, version);
    assert.equal(packages["node_modules/" + name]?.resolved, url + name + "/-/" + version + ".tgz");
  }
});

function journeyEvidence(job, stage, scenarios) {
  const row = { ordinary_user: true, actual_version: job.version, node_sqlite: true, chromium_started: true,
    service_ready: true, webui_healthy: true, scenarios: Object.fromEntries(scenarios.map((name) => [name, "passed"])) };
  return { ...job, schema_version: 1, stage, target_network_readback: true,
    platforms: { macos: row, linux: row, windows: row } };
}

test("delivery requires the command in every online lane and the market only in HTTPS stable and latest", () => {
  for (const [registry_transport, index_tag, marketplace] of [
    ["https-only", "latest", true],
    ["https-only", "stable", true],
    ["https-only", "dev", false],
    ["https-only", "pilot", false],
    ["managed-http-readonly", "stable", false],
    ["managed-http-readonly", "pilot", false],
  ]) {
    const job = { version, mode: "online", registry_transport, index_tag };
    const commandOnly = journeyEvidence(job, "deliver", ["command"]);
    if (marketplace) assert.throws(() => verifyJourneyEvidence(commandOnly, job, "deliver"), {
      code: "RELEASE_NATIVE_EVIDENCE_REQUIRED",
    });
    else assert.equal(verifyJourneyEvidence(commandOnly, job, "deliver"), commandOnly);
    assert.throws(() => verifyJourneyEvidence(journeyEvidence(job, "deliver", ["marketplace"]), job, "deliver"), {
      code: "RELEASE_NATIVE_EVIDENCE_REQUIRED",
    });
    const scenarios = ["fresh", "upgrade", "resume", "migration"];
    if (registry_transport === "https-only") {
      assert.throws(() => verifyJourneyEvidence(journeyEvidence(job, "verify", scenarios), job, "verify"), {
        code: "RELEASE_NATIVE_EVIDENCE_REQUIRED",
      });
      scenarios.push("marketplace");
    }
    assert.equal(verifyJourneyEvidence(journeyEvidence(job, "verify", scenarios), job, "verify").stage, "verify");
  }
});

test("release writers contend for the same repository across TMPDIR values", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "zymail-release-lock-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const childTemp = join(dir, "other-temp");
  await mkdir(childTemp);
  const endpoint = "https://lock.example.invalid/npm/";
  const moduleUrl = new URL("../scripts/lib/release-writer-lock.js", import.meta.url).href;
  const child = (env = {}) => promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import { withReleaseWriterLock } from ${JSON.stringify(moduleUrl)};
    const value = await withReleaseWriterLock(${JSON.stringify(endpoint)}, async () => "acquired")
      .catch((error) => error.code);
    process.stdout.write(value);
  `], { env: { ...process.env, TMPDIR: childTemp, TMP: childTemp, TEMP: childTemp, ...env }, timeout: 5000 });
  await withReleaseWriterLock(endpoint, async () => {
    assert.equal((await child()).stdout, "RELEASE_WRITER_BUSY");
  });
  assert.equal((await child()).stdout, "acquired");
  if (process.platform !== "win32") {
    const untrustedHome = join(dir, "untrusted-home");
    await mkdir(join(untrustedHome, ".local"), { recursive: true, mode: 0o700 });
    const environment = { HOME: untrustedHome, USERPROFILE: untrustedHome, ZYMAIL_HOME: join(dir, "test-app") };
    await chmod(join(untrustedHome, ".local"), 0o777);
    assert.equal((await child(environment)).stdout, "RELEASE_WRITE_LOCK_UNTRUSTED");
    await chmod(join(untrustedHome, ".local"), 0o700);
    await symlink(childTemp, join(untrustedHome, ".local", "state"));
    assert.equal((await child(environment)).stdout, "RELEASE_WRITE_LOCK_UNTRUSTED");
  }
});

async function channelJobFixture(t, { trustUntil = Date.now() + 604_800_000 } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "zymail-channel-job-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keys = generateKeyPairSync("ed25519");
  const httpKeys = generateKeyPairSync("ed25519");
  const release = join(dir, "job");
  await mkdir(release, { mode: 0o700 });
  const envFile = join(dir, "enterprise.env");
  const stateFile = join(release, "release-job.json");
  const remote = new Map();
  const names = new Map();
  let pointer = null;
  let readback = true;
  const writes = [];
  const server = createServer((req, res) => {
    if (!readback) return res.writeHead(503).end();
    if (req.url === "/npm/-/package/@zymail-release%2fchannel/dist-tags") return res.end(JSON.stringify(pointer ? { pilot: pointer } : {}));
    const requested = /\/([\d.]+)$/u.exec(req.url)?.[1];
    if (!remote.has(requested)) return res.writeHead(404).end();
    if (req.url.startsWith("/npm/tarball/")) return res.end(remote.get(requested));
    return res.end(JSON.stringify({
      name: names.get(requested) ?? CHANNEL_PACKAGE, version: requested, dist: { tarball: url + "tarball/" + requested },
    }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = "http://127.0.0.1:" + server.address().port + "/npm/";
  const appKey = keys.publicKey.export({ type: "spki", format: "pem" });
  const channelKey = httpKeys.publicKey.export({ type: "spki", format: "pem" });
  await writeFile(envFile, [
    "INDEX_TAG=pilot", "REGISTRY_TRANSPORT=managed-http-readonly", "REGISTRY_URL=" + url,
    "LAUNCHER_BASE_URL=https://fixture.example.invalid/install/", "PUBLISH_AUTH=none", "PROFILE_ID=fixture",
    "KEY_ID=app", "CHANNEL_KEY_ID=lease", "TRUST_EPOCH=1", "MIN_SEQUENCE=1", "MIN_APP_VERSION=1.0.0",
    "TRUST_NOT_AFTER=" + new Date(trustUntil).toISOString(),
    'PUBLIC_KEY="' + appKey + '"', 'CHANNEL_PUBLIC_KEY="' + channelKey + '"',
  ].join("\n"));
  async function signer(name, key) {
    const path = join(dir, name + ".mjs");
    await writeFile(path, "#!" + process.execPath + "\n"
      + 'import {sign} from "node:crypto"; import {readFileSync} from "node:fs";\n'
      + "process.stdout.write(sign(null,readFileSync(0)," + JSON.stringify(key.export({ type: "pkcs8", format: "pem" })) + "));\n", { mode: 0o700 });
    return path;
  }
  const appSigner = await signer("app", keys.privateKey);
  const leaseSigner = await signer("lease", httpKeys.privateKey);
  async function uploaded(leaseVersion, index, sequence, options) {
    const file = join(dir, leaseVersion + ".tgz");
    const created = await leaseFixture(file, leaseVersion, index, sequence, httpKeys.privateKey, options);
    remote.set(leaseVersion, await readFile(file));
    return created;
  }
  async function uploadIndex(releaseVersion) {
    const path = join(dir, "index-" + releaseVersion + ".tgz");
    const document = Buffer.from(JSON.stringify({
      schema_version: 1, key_id: "app", channel: "production", issued_at: new Date().toISOString(),
      version: releaseVersion, build_id: "sha256:" + "1".repeat(32), source_revision: "1".repeat(40),
      minimum_source_version: releaseVersion, source_range: ">=" + releaseVersion + " <" + releaseVersion,
      release_summary: "Fixture",
      artifacts: Object.fromEntries(Object.entries(ONLINE_RELEASE_ARTIFACT_NAMES).map(([role, name]) => [role, {
        name, version: releaseVersion, bytes: 100, sha256: "a".repeat(64),
        ...(role === "application" ? {} : { release_manifest_sha256: "b".repeat(64) }),
      }])),
    }));
    const index = await archiveFixture(path, ONLINE_RELEASE_INDEX_NAME, releaseVersion, [
      { path: "package/release.json", content: document },
      { path: "package/release.sig", content: sign(null, document, keys.privateKey) },
    ]);
    names.set(releaseVersion, index.name);
    remote.set(releaseVersion, await readFile(path));
    return index;
  }
  const snapshot = environmentSnapshot(readReleaseEnvironment({ envFile }), null);
  const key = CHANNEL_PACKAGE + "@pilot";
  const index = { name: ONLINE_RELEASE_INDEX_NAME, version, bytes: 100, sha256: "a".repeat(64) };
  const job = {
    schema_version: 1, status: "verified", version, source_revision: "1".repeat(40),
    ...snapshot, environment_fingerprint: sha256(JSON.stringify(snapshot)),
    artifacts: [index], index_sha256: "b".repeat(64), acceptance: { status: "accepted" },
  };
  const args = ["--env-file", envFile, "--release-root", release, "--authorize", job.index_sha256];
  const run = (phase, ...options) => runPrivateRelease([phase, ...args, ...options],
    { readSource: async () => ({ version, sourceRevision: job.source_revision }), openRegistry: async () => stub });
  const stub = {
    readTag: async () => pointer,
    readExact: async ({ version: v, dest, expectedBytes, sha256: digest }) => {
      const bytes = remote.get(v);
      if (!bytes) throw Object.assign(new Error("missing fixture"), { code: "RELEASE_REGISTRY_VERSION_MISSING" });
      if (expectedBytes) assert.equal(bytes.length, expectedBytes);
      if (digest) assert.equal(sha256(bytes), digest);
      await writeFile(dest, bytes, { flag: "wx" });
      return { bytes: bytes.length, sha256: sha256(bytes) };
    },
    publish: async (archive) => { remote.set(/channel-([\d.]+)\.tgz$/u.exec(archive)[1], await readFile(archive)); },
    setTag: async (name, tag, v) => { assert.equal(name + "@" + tag, key); writes.push(v); pointer = v; },
    close: async () => {},
  };
  return {
    job, key, index, uploaded, uploadIndex, writes,
    setPointer: (value) => { pointer = value; },
    setReadback: (value) => { readback = value; },
    save: (state) => writeReleaseJson(stateFile, { ...job, ...state }),
    read: () => readReleaseJson(stateFile),
    run: (phase, leaseVersion, sequence) => run(phase, "--channel-version", leaseVersion,
      "--sequence", String(sequence), "--signer", appSigner, "--channel-signer", leaseSigner),
    async deliver() {
      const evidence = join(dir, "delivery-evidence.json");
      await writeReleaseJson(evidence, journeyEvidence(await readReleaseJson(stateFile), "deliver", ["command", "marketplace"]));
      return run("deliver", "--evidence", evidence);
    },
  };
}

test("staged Folib renewal rebases a same-index active renewal, preserves prior acceptance and never moves a tag",
  { skip: process.platform === "win32" }, async (t) => {
    const f = await channelJobFixture(t);
    const original = { ...f.index, version: "1.20.0", sha256: "d".repeat(64) };
    await f.uploaded("1.0.0", original, 1);
    const expired = await f.uploaded("1.0.1", f.index, 2, { expired: true });
    await f.uploaded("1.0.2", original, 3);
    await f.uploaded("1.0.9", { ...original, sha256: "f".repeat(64) }, 9);
    f.setPointer("1.0.9");
    const oldProof = "e".repeat(64);
    await f.save({ before: { [f.key]: "1.0.0" }, channel_manifest: expired, candidate_authorization_sha256: oldProof });
    await assert.rejects(f.run("renew", "1.0.3", 4), { code: "RELEASE_TAGS_CHANGED" });
    f.setPointer("1.0.2");
    await assert.rejects(f.run("renew", "1.0.3", 3), { code: "RELEASE_CHANNEL_SEQUENCE_INVALID" });
    assert.equal((await f.run("renew", "1.0.3", 4)).status, "staged");
    const updated = await f.read();
    assert.equal(updated.before[f.key], "1.0.2");
    assert.equal(updated.channel_manifest.sequence, 4);
    assert.equal(updated.acceptance, null);
    assert.notEqual(updated.candidate_authorization_sha256, oldProof);
    assert.equal(updated.previous_candidates[0].candidate_authorization_sha256, oldProof);
    assert.deepEqual(updated.previous_candidates[0].acceptance, f.job.acceptance);
    assert.equal((await f.run("renew", "1.0.3", 4)).status, "staged");
    assert.deepEqual(f.writes, []);
  });

test("Folib reconciles its own active renewal before rolling back with a higher sequence",
  { skip: process.platform === "win32" }, async (t) => {
    const f = await channelJobFixture(t);
    const original = await f.uploadIndex("1.20.0");
    await f.uploaded("1.0.0", original, 1);
    const active = await f.uploaded("1.0.1", f.index, 2);
    f.setPointer("1.0.1");
    await f.save({ status: "promoted", before: { [f.key]: "1.0.0" }, channel_manifest: active,
      promoted_at: new Date().toISOString(), promotion: { after: { [f.key]: "1.0.1" } } });
    f.setReadback(false);
    await assert.rejects(f.run("renew", "1.0.2", 3));
    assert.deepEqual(f.writes, ["1.0.2"]);
    assert.equal((await f.read()).renewal_manifest.version, "1.0.2");
    f.setReadback(true);
    assert.equal((await f.run("renew", "1.0.2", 3)).status, "promoted");
    await assert.rejects(f.run("rollback", "1.0.3", 3), { code: "RELEASE_CHANNEL_SEQUENCE_INVALID" });
    assert.equal((await f.run("rollback", "1.0.3", 4)).status, "rolled_back");
    assert.deepEqual(f.writes, ["1.0.2", "1.0.3"]);
    const rolledBack = await f.read();
    assert.equal(rolledBack.rollback_manifest.sequence, 4);
    assert.equal(rolledBack.rollback.observed[f.key], "1.0.3");
  });

test("delivery rejects an expired active Folib lease and expired device trust before reading payloads",
  { skip: process.platform === "win32" }, async (t) => {
    for (const [expiredLease, expectedCode] of [
      [true, "RELEASE_CHANNEL_EXPIRED"],
      [false, "RELEASE_CHANNEL_TRUST_EXPIRED"],
    ]) {
      const f = await channelJobFixture(t, { trustUntil: Date.now() + (expiredLease ? 604_800_000 : -1000) });
      const active = await f.uploaded("1.0.1", f.index, 2, { expired: expiredLease });
      f.setPointer("1.0.1");
      await f.save({ status: "promoted", channel_manifest: active, promoted_at: new Date().toISOString(),
        promotion: { after: { [f.key]: "1.0.1" } } });
      await assert.rejects(f.deliver(), { code: expectedCode });
      assert.equal((await f.read()).delivered_at, undefined);
      assert.deepEqual(f.writes, []);
    }
  });

test("Folib replaces an expired pending renewal at a higher sequence and resumes the replacement after interruption",
  { skip: process.platform === "win32" }, async (t) => {
    const f = await channelJobFixture(t);
    const original = await f.uploaded("1.0.1", f.index, 2);
    f.setPointer("1.0.1");
    await f.save({ status: "promoted", before: { [f.key]: null }, channel_manifest: original,
      promoted_at: new Date().toISOString(), promotion: { after: { [f.key]: "1.0.1" } } });
    f.setReadback(false);
    await assert.rejects(f.run("renew", "1.0.2", 3), { code: "RELEASE_REGISTRY_HTTP_ERROR" });
    assert.deepEqual(f.writes, ["1.0.2"]);
    const first = await f.read();
    const pending = first.renewal_manifest;
    t.mock.method(Date, "now", () => Date.parse(pending.expires_at) + 1000);
    await f.uploaded("1.0.8", { ...f.index, sha256: "f".repeat(64) }, 8);
    f.setPointer("1.0.8");
    await assert.rejects(f.run("renew", "1.0.3", 4), { code: "RELEASE_TAGS_CHANGED" });
    assert.deepEqual(f.writes, ["1.0.2"]);
    f.setPointer("1.0.1");
    await assert.rejects(f.run("renew", "1.0.3", 4), { code: "RELEASE_TAGS_CHANGED" });
    assert.deepEqual((await f.read()).renewal_conflict, { status: "frozen", expected: ["1.0.2"], observed: "1.0.1" });
    f.setPointer("1.0.2");
    await assert.rejects(f.run("renew", "1.0.3", 3), { code: "RELEASE_CHANNEL_SEQUENCE_INVALID" });
    await assert.rejects(f.run("renew", "1.0.3", 4), { code: "RELEASE_REGISTRY_HTTP_ERROR" });
    const replacing = await f.read();
    assert.equal(replacing.renewal_manifest.version, "1.0.3");
    assert.equal(replacing.channel_manifest.version, "1.0.1");
    assert.deepEqual(replacing.previous_renewals.at(-1).after, pending);
    assert.deepEqual(replacing.previous_renewals.at(-1).movement, first.renewal);
    assert.deepEqual(f.writes, ["1.0.2", "1.0.3"]);
    f.setReadback(true);
    assert.equal((await f.run("renew", "1.0.3", 4)).status, "promoted");
    const settled = await f.read();
    assert.equal(settled.renewal_manifest, null);
    assert.equal(settled.channel_manifest.sequence, 4);
    assert.deepEqual(settled.acceptance, f.job.acceptance);
    assert.deepEqual(f.writes, ["1.0.2", "1.0.3"]);
  });

test("validateReleaseSourceFacts accepts uppercase V release-notes heading and rejects mismatched target or TODO", () => {
  const base = {
    application: { version: "1.22.1" },
    lock: { version: "1.22.1", packages: { "": { version: "1.22.1" } } },
    plugin: { name: "dsh-coremail", version: "1.22.1", dependencies: { zymail: "1.22.1" } },
  };
  assert.equal(
    validateReleaseSourceFacts({ ...base, notes: "# Zy-Mail 版本升级说明（V1.22.0 → V1.22.1）\n\n无占位符说明\n" }),
    "1.22.1",
  );
  assert.throws(
    () => validateReleaseSourceFacts({ ...base, notes: "# Zy-Mail 版本升级说明（V1.22.0 → V1.22.0）\n\n无占位符说明\n" }),
    { code: "RELEASE_VERSION_MISMATCH" },
  );
  assert.throws(
    () => validateReleaseSourceFacts({ ...base, notes: "# Zy-Mail 版本升级说明（V1.22.0 → V1.22.1）\n\nTODO 补齐\n" }),
    { code: "RELEASE_VERSION_MISMATCH" },
  );
});
