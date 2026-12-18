import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { readReleaseUpdateProfile } from "../scripts/release-update-profile.js";
import { writePublicUpdateBinding } from "../src/update/channel-binding.js";
import { BUNDLED_UPDATE_PROFILE, readManagedUpdateConfig } from "../src/update/config.js";

const publicKey = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" });

function tempDir(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "zymail-enrollment-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function dotenv(name, tag) {
  return `REGISTRY_URL=https://${name}.example.test/npm/\nINDEX_TAG=${tag}\nKEY_ID=fixture\nPUBLIC_KEY="${publicKey}"\n`;
}

test("public releases default to latest and can explicitly select dev for self-testing", (t) => {
  const directory = tempDir(t);
  const dev = join(directory, "development.env");
  const enterprise = join(directory, ".env.enterprise");
  writeFileSync(dev, dotenv("megacube", "dev"));
  writeFileSync(join(directory, ".env.megacube-latest.example"), dotenv("megacube", "latest"));
  writeFileSync(enterprise, "REGISTRY_URL=\nINDEX_TAG=stable\nKEY_ID=\nPUBLIC_KEY=\n");
  const publicRelease = readReleaseUpdateProfile(directory);
  assert.equal(publicRelease.profile.channel, "development");
  assert.equal(publicRelease.profile.index_tag, "latest");
  assert.equal(publicRelease.profile.registry_url, "https://megacube.example.test/npm/");
  assert.equal(publicRelease.profile.credential, null);
  assert.equal(readReleaseUpdateProfile(directory, { envFile: dev }).profile.index_tag, "dev");
});

test("release packages select only the enterprise source when it is complete", (t) => {
  const directory = tempDir(t);
  const enterprise = join(directory, ".env.enterprise");
  writeFileSync(join(directory, ".env.megacube-latest.example"), dotenv("megacube", "latest"));

  writeFileSync(enterprise, dotenv("enterprise", "stable") + "NODE_MIRROR_URL=https://enterprise.example.test/toolchain/node/\n");
  const production = readReleaseUpdateProfile(directory);
  assert.equal(production.profile.channel, "production");
  assert.equal(production.profile.index_tag, "stable");
  assert.equal(production.profile.registry_url, "https://enterprise.example.test/npm/");
  assert.equal(production.profile.credential, null);
  assert.equal(production.nodeMirrorUrl, "https://enterprise.example.test/toolchain/node");
  assert.doesNotMatch(JSON.stringify(production), /megacube/);
});

test("a partial enterprise configuration and secret input cannot fall through to latest", (t) => {
  const directory = tempDir(t);
  writeFileSync(join(directory, ".env.megacube-latest.example"), dotenv("megacube", "latest"));
  const enterprise = join(directory, ".env.enterprise");
  writeFileSync(enterprise, "REGISTRY_URL=https://enterprise.example.test/npm\nINDEX_TAG=stable\n");
  assert.throws(() => readReleaseUpdateProfile(directory), { code: "UPDATE_CONFIG_INVALID" });
  writeFileSync(enterprise, dotenv("enterprise", "stable") + "TOKEN=fixture-secret\n");
  assert.throws(() => readReleaseUpdateProfile(directory), { code: "UPDATE_CONFIG_INVALID" });
  writeFileSync(enterprise, dotenv("enterprise", "stable") + "CREDENTIAL_ACCOUNT=fixture-reader\n");
  assert.throws(() => readReleaseUpdateProfile(directory), { code: "UPDATE_CONFIG_INVALID" });
  writeFileSync(enterprise, dotenv("enterprise", "stable") + "NODE_MIRROR_URL=https://other.example.test/toolchain/\n");
  assert.throws(() => readReleaseUpdateProfile(directory), { code: "UPDATE_CONFIG_INVALID" });
});

function runtime(versionsDir, version, profile) {
  const versionDir = join(versionsDir, version);
  const packageRoot = join(versionDir, "node_modules", "zymail");
  const entry = "/* installed fixture */";
  mkdirSync(join(packageRoot, "bin"), { recursive: true });
  writeFileSync(join(packageRoot, "bin", "zy-mail.js"), entry);
  writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "zymail", version }));
  writeFileSync(join(versionDir, ".runtime-identity.json"), JSON.stringify({
    schema_version: 1, version, build_id: `sha256:${"a".repeat(32)}`, package_sha256: `sha256:${"b".repeat(64)}`,
    entry_sha256: `sha256:${createHash("sha256").update(entry).digest("hex")}`,
  }));
  if (profile) {
    const path = join(packageRoot, BUNDLED_UPDATE_PROFILE);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(profile));
  }
  return versionDir;
}

test("the installed update profile activates with either a new or an upgraded runtime", {
  skip: process.platform === "win32",
}, (t) => {
  const root = tempDir(t);
  const enterprise = join(root, ".env.enterprise");
  writeFileSync(enterprise, dotenv("enterprise", "stable"));
  const { profile } = readReleaseUpdateProfile(root);
  const paths = { currentLink: join(root, "current"), versionsDir: join(root, "versions") };
  const old = runtime(paths.versionsDir, "1.19.2");
  const target = runtime(paths.versionsDir, "1.19.3", profile);
  const configPath = join(root, "system", "updates.json");
  const read = () => readManagedUpdateConfig({
    installPaths: paths, configPath, trustRoot: root, administratorUid: process.getuid(),
  });

  assert.deepEqual(read(), { enabled: false, channel: null });
  symlinkSync(old, paths.currentLink);
  assert.deepEqual(read(), { enabled: false, channel: null });
  unlinkSync(paths.currentLink);
  symlinkSync(target, paths.currentLink);
  assert.equal(read().channel, "production");
  assert.equal(read().indexTag, "stable");
  assert.equal(read().nodePath, process.execPath);
  assert.equal(read().credential, null);

  mkdirSync(dirname(configPath));
  writeFileSync(configPath, '{"enabled":false}');
  assert.deepEqual(read(), { enabled: false, channel: null });
  writeFileSync(configPath, '{"enabled":"false"}');
  assert.throws(read, { code: "UPDATE_CONFIG_INVALID" });
});

test("an explicitly selected dev channel survives a latest-default runtime with the same trust", {
  skip: process.platform === "win32",
}, (t) => {
  const root = tempDir(t);
  writeFileSync(join(root, ".env.megacube-latest.example"), dotenv("megacube", "latest"));
  const { profile } = readReleaseUpdateProfile(root);
  const paths = { currentLink: join(root, "current"), versionsDir: join(root, "versions"), data: join(root, "data") };
  symlinkSync(runtime(paths.versionsDir, "1.19.3", profile), paths.currentLink);
  const configPath = join(root, "system", "updates.json");
  const read = () => readManagedUpdateConfig({
    installPaths: paths, configPath, trustRoot: root, administratorUid: process.getuid(),
  });

  mkdirSync(join(paths.data, "online-update"), { recursive: true, mode: 0o700 });
  const publicDefault = read();
  assert.equal(publicDefault.indexTag, "latest");
  writePublicUpdateBinding(paths, { ...publicDefault, indexTag: "dev" });
  assert.equal(read().indexTag, "dev");
  writePublicUpdateBinding(paths, publicDefault);
  assert.equal(read().indexTag, "latest");

  writePublicUpdateBinding(paths, { ...publicDefault, indexTag: "dev", registryUrl: "https://other.example.test/npm/" });
  assert.equal(read().indexTag, "latest");
  writePublicUpdateBinding(paths, { ...publicDefault, indexTag: "dev" });
  mkdirSync(dirname(configPath));
  writeFileSync(configPath, '{"enabled":false}');
  assert.equal(read().enabled, false);
});
