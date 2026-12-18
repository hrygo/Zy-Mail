import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";

const sandbox = mkdtempSync(join(realpathSync(tmpdir()), "zymail-managed-channel-test-"));
after(() => rmSync(sandbox, { recursive: true, force: true }));
process.env.HOME = process.env.USERPROFILE = sandbox;
process.env.ZYMAIL_HOME = join(sandbox, "zymail");
process.env.XDG_DATA_HOME = join(sandbox, "xdg");

const {
  CHANNEL_MANIFEST_FILENAME, CHANNEL_PACKAGE, CHANNEL_SIGNATURE_FILENAME,
  verifyChannelManifest,
} = await import("../src/release/channel-manifest.js");
const { ONLINE_RELEASE_ARTIFACT_NAMES, ONLINE_RELEASE_INDEX_NAME } = await import("../src/release/online-index.js");
const { writeUpdateArchive } = await import("../src/update/archive.js");
const { hasManagedHttpPolicy, managedHttpStatePath, parseBundledUpdateProfile, readManagedUpdateConfig } = await import("../src/update/config.js");
const { createUpdateRegistry } = await import("../src/update/registry.js");
const { createUpdateCandidate } = await import("../src/update/check.js");
const { discoverUpdateRelease, prepareBootstrapRelease } = await import("../src/update/service.js");

const channelKey = generateKeyPairSync("ed25519");
const indexKey = generateKeyPairSync("ed25519");
const asPem = ({ publicKey }) => publicKey.export({ type: "spki", format: "pem" });
const channelKeys = { "channel-1": asPem(channelKey) };
const indexKeys = { "index-1": asPem(indexKey) };
const now = () => Date.parse("2026-11-26T12:00:00Z");
const version = "1.18.25";
const fakeHash = "f".repeat(64);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function policy(registryUrl) {
  return {
    enabled: true, channel: "production", index_tag: "stable",
    registry_transport: "managed-http-readonly", registry_url: registryUrl, profile_id: "office-1",
    trusted_keys: indexKeys, channel_trusted_keys: channelKeys, trust_epoch: 1, min_sequence: 2,
    min_app_version: version, trust_not_after: "2026-12-01T00:00:00Z",
  };
}

function setup(t) {
  const directory = mkdtempSync(join(sandbox, "device-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const managed = join(directory, "policy");
  mkdirSync(managed, { mode: 0o700 });
  const data = join(directory, "data");
  const configPath = join(managed, "updates.json");
  function readConfig(record, options = {}) {
    if (record) writeFileSync(configPath, JSON.stringify(record), { mode: 0o600 });
    return readManagedUpdateConfig({
      platform: "linux", trustRoot: managed, configPath, administratorUid: process.getuid(),
      installPaths: { data }, ...options,
    });
  }
  return { directory, data, readConfig };
}

function channelManifest(index, patch) {
  return {
    schema_version: 1, key_id: "channel-1", profile_id: "office-1", channel: "production",
    index_tag: "stable", trust_epoch: 1, sequence: 2, issued_at: "2026-11-26T00:00:00Z",
    expires_at: "2026-11-28T00:00:00Z", min_app_version: version, index, ...patch,
  };
}

function contents(object, key) {
  const json = Buffer.from(JSON.stringify(object) + "\n");
  return { json, signature: sign(null, json, key.privateKey) };
}

async function archive(directory, name, revision, jsonName, sigName, { json, signature }) {
  const path = join(directory, revision + "-" + jsonName + ".tgz");
  await writeUpdateArchive(path, [
    { path: "package/package.json", content: Buffer.from(JSON.stringify({ name, version: revision })) },
    { path: "package/" + jsonName, content: json },
    { path: "package/" + sigName, content: signature },
  ]);
  return readFileSync(path);
}

async function indexFixture(directory) {
  const artifacts = Object.fromEntries(Object.entries(ONLINE_RELEASE_ARTIFACT_NAMES).map(([role, name]) => [
    role, { name, version, bytes: 123, sha256: fakeHash, ...(role !== "application" && { release_manifest_sha256: fakeHash }) },
  ]));
  const index = {
    schema_version: 1, key_id: "index-1", channel: "production", version,
    issued_at: "2026-11-26T00:00:00Z", build_id: "sha256:" + "a".repeat(32), source_revision: "b".repeat(40),
    minimum_source_version: "0.0.0", source_range: ">=0.0.0 <" + version, artifacts, release_summary: "Fixture",
  };
  const proof = contents(index, indexKey);
  const tarball = await archive(directory, ONLINE_RELEASE_INDEX_NAME, version, "release.json", "release.sig", proof);
  return { proof, tarball, descriptor: { name: ONLINE_RELEASE_INDEX_NAME, version, bytes: tarball.length, sha256: sha256(tarball) } };
}

function packument(name, selected, tarball, tagVersion = selected, tag = "stable") {
  return JSON.stringify({
    name, "dist-tags": { [tag]: tagVersion },
    versions: { [selected]: { name, version: selected, dist: { tarball } } },
  });
}

async function registryFixture(t, directory) {
  const index = await indexFixture(directory);
  const logs = [];
  const state = { indexTarball: index.tarball, channel: null, redirect: null, status: null, holdIndex: null };
  const base = "/repositories/zymail/";
  const packagePath = (name, version) => base + name + "/-/" + version + ".tgz";
  const server = createServer((req, res) => {
    logs.push({ method: req.method, url: req.url, headers: req.headers });
    const path = decodeURIComponent(req.url);
    const channel = state.channel;
    if (path === base + CHANNEL_PACKAGE) {
      if (state.status) res.writeHead(state.status).end();
      else res.end(packument(CHANNEL_PACKAGE, channel.version, packagePath(CHANNEL_PACKAGE, channel.version), channel.version, channel.tag));
    } else if (path === base + ONLINE_RELEASE_INDEX_NAME) {
      // A mutable index tag chooses an unrelated value. Only the signed
      // manifest's exact version is usable on managed HTTP.
      res.end(packument(ONLINE_RELEASE_INDEX_NAME, version, packagePath(ONLINE_RELEASE_INDEX_NAME, version), "9.9.9"));
    } else if (path === packagePath(CHANNEL_PACKAGE, channel.version)) {
      if (state.redirect) res.writeHead(302, { Location: state.redirect }).end();
      else res.end(channel.tarball);
    } else if (path === packagePath(ONLINE_RELEASE_INDEX_NAME, version)) {
      const hold = state.holdIndex;
      state.holdIndex = null;
      if (hold) hold(() => res.end(state.indexTarball));
      else res.end(state.indexTarball);
    } else {
      res.writeHead(404).end();
    }
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const origin = "http://127.0.0.1:" + server.address().port;
  async function publish(packageVersion, patch, signer = channelKey) {
    const manifest = channelManifest(index.descriptor, patch);
    const proof = contents(manifest, signer);
    state.channel = { version: packageVersion, tag: manifest.index_tag, tarball: await archive(
      directory, CHANNEL_PACKAGE, packageVersion, CHANNEL_MANIFEST_FILENAME, CHANNEL_SIGNATURE_FILENAME, proof,
    ) };
    return { ...proof, manifest };
  }
  return { registryUrl: origin + base, index, state, logs, publish };
}

test("device policy alone can authorize HTTP, with paired or inherited tools and independent keys", {
  skip: !process.getuid,
}, (t) => {
  const { readConfig } = setup(t);
  const valid = policy("http://127.0.0.1:1/repositories/zymail");
  const bundled = parseBundledUpdateProfile({
    schema_version: 1, channel: valid.channel, index_tag: valid.index_tag, registry_url: valid.registry_url,
    registry_transport: valid.registry_transport, profile_id: valid.profile_id, trusted_keys: indexKeys, custom_ca: false,
  });
  const fallback = () => ({ enabled: true, ...bundled });
  assert.equal(readConfig(null, { readFallback: fallback }).enabled, false);
  assert.throws(() => createUpdateRegistry({ config: fallback() }), { code: "UPDATE_REGISTRY_INVALID_INPUT" });
  assert.throws(() => readConfig({ ...valid, channel_trusted_keys: { "different-id": asPem(indexKey) } }), { code: "UPDATE_CONFIG_INVALID" });
  for (const fields of [
    { credential: { service: "zy-mail-update", account: "fixture" } },
    { proxy: "http://127.0.0.1:2" }, { registry_url: "http://@127.0.0.1:1/repositories/zymail" },
    { ca_file: "/opt/test-ca.pem" }, { node_path: "/opt/bin/node" }, { npm_path: "/opt/bin/npm" },
    { trust_not_after: "2026-02-30T00:00:00Z" }, { trust_epoch: 0 }, { min_sequence: 0 },
  ]) {
    assert.throws(() => readConfig({ ...valid, ...fields }), { code: "UPDATE_CONFIG_INVALID" });
  }
  const config = readConfig(valid);
  assert.ok(hasManagedHttpPolicy(config));
  assert.equal(config.nodePath, process.execPath);
  assert.throws(() => createUpdateRegistry({ config: { ...config } }), { code: "UPDATE_REGISTRY_INVALID_INPUT" });
  assert.equal(readConfig({ ...valid, node_path: "/opt/bin/node", npm_path: "/opt/bin/npm" }).npmPath, "/opt/bin/npm");
  const https = readConfig({
    enabled: true, channel: "development", index_tag: "latest", registry_url: "https://example.invalid/npm",
    trusted_keys: indexKeys,
  });
  assert.equal(https.indexTag, "latest");
  assert.ok(createUpdateRegistry({ config: https }));
});

test("signed channel schema rejects duplicate fields, malformed UTC/leases and index identities", () => {
  const descriptor = { name: ONLINE_RELEASE_INDEX_NAME, version, bytes: 123, sha256: fakeHash };
  const manifest = channelManifest(descriptor);
  assert.deepEqual(verifyChannelManifest({ ...contents(manifest, channelKey), trustedKeys: channelKeys }), manifest);
  const duplicate = Buffer.from(JSON.stringify(manifest).replace('"sequence":2', '"sequence":1,"sequen\\u0063e":2'));
  assert.throws(() => verifyChannelManifest({
    json: duplicate, signature: sign(null, duplicate, channelKey.privateKey), trustedKeys: channelKeys,
  }), { code: "UPDATE_CHANNEL_INVALID" });
  for (const patch of [
    { expires_at: "2026-12-03T00:00:00.001Z" }, { expires_at: "2026-11-28T02:00:00+02:00" },
    { issued_at: "2026-11-31T00:00:00Z" }, { index: { ...descriptor, name: "zymail" } },
    { min_app_version: "99.1.2" }, { sequence: 1.5 }, { unknown: 1 },
  ]) {
    assert.throws(() => verifyChannelManifest({
      ...contents({ ...manifest, ...patch }, channelKey), trustedKeys: channelKeys,
    }), { code: "UPDATE_CHANNEL_INVALID" });
  }
  assert.throws(() => verifyChannelManifest({
    ...contents(manifest, indexKey), trustedKeys: channelKeys,
  }), { code: "UPDATE_CHANNEL_UNTRUSTED" });
});

test("managed HTTP reads anonymous GETs, binds precise raw index bytes, and retains signed monotonic state", {
  skip: !process.getuid,
}, async (t) => {
  const { directory, readConfig } = setup(t);
  const fixture = await registryFixture(t, directory);
  const managedPolicy = policy(fixture.registryUrl);
  const config = readConfig(managedPolicy);
  const registry = createUpdateRegistry({ config, getCredential: () => assert.fail("keyring access") });
  const discover = (overrides) => discoverUpdateRelease({ config, registry, now, ...overrides });
  const first = await fixture.publish("1.0.1");
  const signed = await discover();
  assert.deepEqual(signed.channelProof.json, first.json);
  assert.deepEqual(signed.channelProof.signature, first.signature);
  assert.deepEqual(signed.indexJson, fixture.index.proof.json);
  assert.deepEqual(signed.indexSignature, fixture.index.proof.signature);
  assert.equal(signed.indexSha256, sha256(fixture.index.proof.json));
  assert.deepEqual((await discover()).channelProof.manifest, first.manifest);
  await fixture.publish("1.0.2", { expires_at: "2026-11-28T03:00:00Z" });
  await assert.rejects(discover(), { code: "UPDATE_CHANNEL_COLLISION" });
  const renewal = await fixture.publish("1.0.3", { sequence: 3, expires_at: "2026-11-29T00:00:00Z" });
  const renewed = await discover();
  assert.equal(renewed.indexSha256, signed.indexSha256);
  assert.equal(renewed.channelProof.manifestSha256, sha256(renewal.json));
  await fixture.publish("1.0.4");
  // A separately read config still observes the on-disk sequence.
  await assert.rejects(discover({ config: readConfig(managedPolicy) }), { code: "UPDATE_CHANNEL_REPLAY" });
  await fixture.publish("1.0.5", { trust_epoch: 2 });
  await assert.rejects(discover(), { code: "UPDATE_CHANNEL_UNTRUSTED" });
  const nextEpoch = readConfig({ ...managedPolicy, trust_epoch: 2 });
  const nextRegistry = createUpdateRegistry({ config: nextEpoch });
  assert.equal((await discover({ config: nextEpoch, registry: nextRegistry })).channelProof.manifest.trust_epoch, 2);
  const mutated = Buffer.from(fixture.index.tarball);
  mutated[mutated.length - 1] ^= 1;
  fixture.state.indexTarball = mutated;
  await assert.rejects(discover({ config: nextEpoch, registry: nextRegistry }), { code: "UPDATE_REGISTRY_DIGEST_MISMATCH" });
  assert.ok(fixture.logs.every(({ method, headers }) => method === "GET"
    && !headers.authorization && !headers.cookie && !headers["proxy-authorization"]));
  assert.ok(fixture.logs.some(({ url }) => url.endsWith("/index/-/" + version + ".tgz")));
});

test("managed HTTP fails closed on trust limits, authorization and redirects out of the approved package path", {
  skip: !process.getuid,
}, async (t) => {
  const { directory, readConfig } = setup(t);
  const fixture = await registryFixture(t, directory);
  const valid = policy(fixture.registryUrl);
  const config = readConfig(valid);
  const run = (config = readConfig(valid), options) => discoverUpdateRelease({ config, now, ...options });
  const current = await fixture.publish("1.0.1");
  for (const [patch, code] of [
    [{ revoked_key_ids: ["channel-1"] }, "UPDATE_CHANNEL_UNTRUSTED"],
    [{ revoked_index_sha256: [current.manifest.index.sha256] }, "UPDATE_CHANNEL_UNTRUSTED"],
    [{ revoked_index_sha256: [sha256(fixture.index.proof.json)] }, "UPDATE_CHANNEL_UNTRUSTED"],
    [{ min_sequence: 3 }, "UPDATE_CHANNEL_UNTRUSTED"],
    [{ min_app_version: "9.0.0" }, "UPDATE_CHANNEL_UNTRUSTED"],
    [{ trust_not_after: "2026-11-26T12:00:00Z" }, "UPDATE_CHANNEL_EXPIRED"],
  ]) await assert.rejects(run(readConfig({ ...valid, ...patch })), { code });
  await assert.rejects(run(config, { now: () => Date.parse("2026-11-25T00:00:00Z") }), { code: "UPDATE_CHANNEL_EXPIRED" });
  await assert.rejects(run(config, { now: () => Date.parse("2026-11-28T00:00:00Z") }), { code: "UPDATE_CHANNEL_EXPIRED" });
  fixture.state.status = 401;
  await assert.rejects(run(config), { code: "UPDATE_REGISTRY_AUTH_REQUIRED" });
  fixture.state.status = null;
  for (const location of [
    "/repositories/other/@zymail-release/channel/-/1.0.1.tgz",
    "/repositories/zymail/@zymail-release/index/-/1.0.1.tgz",
    "/repositories/zymail/@zymail-release/channel/../channel/-/1.0.1.tgz",
    "/repositories/zymail/@zymail-release/channel/%2e%2e/channel/-/1.0.1.tgz",
    "/repositories/zymail/@zymail-release/channel/-/1.0.1.tgz?credential=fixture",
    "http://127.0.0.1:1/repositories/zymail/@zymail-release/channel/-/1.0.1.tgz",
    fixture.registryUrl.replace("://", "://@") + "@zymail-release/channel/-/1.0.1.tgz",
  ]) {
    fixture.state.redirect = location;
    const start = fixture.logs.length;
    await assert.rejects(run(config), { code: "UPDATE_REGISTRY_INVALID_URL" });
    assert.equal(fixture.logs.length - start, 2);
  }
  const client = createUpdateRegistry({ config });
  await assert.rejects(client.resolveIndexVersion(), { code: "UPDATE_REGISTRY_INVALID_INPUT" });
  await assert.rejects(client.downloadPackage({
    name: ONLINE_RELEASE_INDEX_NAME, version, destination: join(directory, "unsigned.tgz"), maxBytes: 4096,
  }), { code: "UPDATE_REGISTRY_INVALID_INPUT" });
});

test("managed HTTP tracks stable and pilot sequences independently on the same device", {
  skip: !process.getuid,
}, async (t) => {
  const { directory, readConfig } = setup(t);
  const fixture = await registryFixture(t, directory);
  const stable = policy(fixture.registryUrl);
  const read = (index_tag) => discoverUpdateRelease({ config: readConfig({ ...stable, index_tag }), now });

  await fixture.publish("1.0.1", { index_tag: "pilot", sequence: 8 });
  assert.equal((await read("pilot")).channelProof.manifest.sequence, 8);
  await fixture.publish("1.0.2", { sequence: 2 });
  assert.equal((await read("stable")).channelProof.manifest.sequence, 2);
  await fixture.publish("1.0.3", { index_tag: "pilot", sequence: 7 });
  await assert.rejects(read("pilot"), { code: "UPDATE_CHANNEL_REPLAY" });
  await fixture.publish("1.0.4", { sequence: 2, expires_at: "2026-11-28T03:00:00Z" });
  await assert.rejects(read("stable"), { code: "UPDATE_CHANNEL_COLLISION" });
});

test("legacy sequence state is assigned to a tag only by the same signed bytes", {
  skip: !process.getuid,
}, async (t) => {
  const { directory, readConfig } = setup(t);
  const fixture = await registryFixture(t, directory);
  const stable = policy(fixture.registryUrl);
  const accepted = await fixture.publish("1.0.1", { index_tag: "pilot", sequence: 8 });
  const statePath = managedHttpStatePath(readConfig(stable));
  mkdirSync(dirname(statePath), { recursive: true });
  const db = new DatabaseSync(statePath);
  try {
    db.exec(`CREATE TABLE accepted_channel (
      profile_id TEXT NOT NULL, trust_epoch INTEGER NOT NULL, sequence INTEGER NOT NULL,
      digest TEXT NOT NULL, PRIMARY KEY (profile_id, trust_epoch)
    ) STRICT`);
    db.prepare("INSERT INTO accepted_channel VALUES (?, ?, ?, ?)").run(stable.profile_id, stable.trust_epoch, 8, sha256(accepted.json));
  } finally {
    db.close();
  }
  const read = (index_tag) => discoverUpdateRelease({ config: readConfig({ ...stable, index_tag }), now });

  await fixture.publish("1.0.2", { sequence: 2 });
  await assert.rejects(read("stable"), { code: "UPDATE_CHANNEL_REPLAY" });
  await fixture.publish("1.0.3", { sequence: 8 });
  await assert.rejects(read("stable"), { code: "UPDATE_CHANNEL_COLLISION" });
  await fixture.publish("1.0.4", { index_tag: "pilot", sequence: 8 });
  assert.equal((await read("pilot")).channelProof.manifestSha256, sha256(accepted.json));
  await fixture.publish("1.0.5", { index_tag: "pilot", sequence: 9 });
  assert.equal((await read("pilot")).channelProof.manifest.sequence, 9);
  await fixture.publish("1.0.6", { sequence: 2 });
  assert.equal((await read("stable")).channelProof.manifest.sequence, 2);
  await fixture.publish("1.0.7", { index_tag: "pilot", sequence: 8 });
  await assert.rejects(read("pilot"), { code: "UPDATE_CHANNEL_REPLAY" });
});

test("a newer verified sequence wins even when the older index download finishes last", {
  skip: !process.getuid,
}, async (t) => {
  const { directory, readConfig } = setup(t);
  const fixture = await registryFixture(t, directory);
  const config = readConfig(policy(fixture.registryUrl));
  const pending = Promise.withResolvers();
  fixture.state.holdIndex = pending.resolve;
  await fixture.publish("1.0.1");
  const older = assert.rejects(discoverUpdateRelease({ config, now }), { code: "UPDATE_CHANNEL_REPLAY" });
  const finish = await pending.promise;
  try {
    await fixture.publish("1.0.2", { sequence: 3 });
    assert.equal((await discoverUpdateRelease({ config, now })).channelProof.manifest.sequence, 3);
  } finally {
    finish();
  }
  await older;
});

test("pins signed evidence before artifact transfers and detects a same-version application conflict", {
  skip: !process.getuid,
}, async (t) => {
  const { directory, readConfig } = setup(t);
  const fixture = await registryFixture(t, directory);
  const config = readConfig(policy(fixture.registryUrl));
  await fixture.publish("1.0.1");
  const args = { config, stagingDir: directory, platform: "linux", now };
  let pinned;
  await assert.rejects(prepareBootstrapRelease({
    ...args, onAuthorization({ signed, archiveDir }) {
      assert.equal(signed.channelProof.manifest.sequence, 2);
      pinned = archiveDir;
    },
  }), { code: "UPDATE_REGISTRY_NOT_FOUND" });
  assert.ok(existsSync(join(pinned, "channel.tgz")));
  assert.ok(existsSync(join(pinned, "index.tgz")));

  const signed = await discoverUpdateRelease({ config, now });
  const source = { version, build_id: signed.index.build_id, package_sha256: "sha256:" + fakeHash };
  await assert.rejects(prepareBootstrapRelease({ ...args, allowAlreadyCurrent: true, source }), {
    code: "UPDATE_ALREADY_CURRENT",
  });
  const conflicting = { ...source, package_sha256: "sha256:" + "a".repeat(64) };
  await assert.rejects(prepareBootstrapRelease({ ...args, allowAlreadyCurrent: true, source: conflicting }), {
    code: "UPDATE_BUILD_CONFLICT",
  });
  assert.equal(createUpdateCandidate({ ...signed, activeIdentity: source }), null);
  assert.throws(() => createUpdateCandidate({ ...signed, activeIdentity: conflicting }), { code: "UPDATE_BUILD_CONFLICT" });
});
