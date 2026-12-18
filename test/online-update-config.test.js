import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { readManagedUpdateConfig } from "../src/update/config.js";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const key = publicKey.export({ type: "spki", format: "pem" });
const disabled = { enabled: false, channel: null };
const invalid = { code: "UPDATE_CONFIG_INVALID" };
const untrusted = { code: "UPDATE_CONFIG_UNTRUSTED" };

function managedRecord() {
  return {
    enabled: true,
    channel: "development",
    index_tag: "dev",
    registry_url: "https://npm.example.invalid/repository/zymail",
    node_path: "/opt/managed/bin/node",
    npm_path: "/opt/managed/bin/npm",
    trusted_keys: { "dev-1": key },
    credential: { service: "zy-mail-update", account: "pilot-device" },
  };
}

function fixture(t, platform = "linux") {
  const trustRoot = mkdtempSync(join(tmpdir(), "zymail-update-config-"));
  t.after(() => rmSync(trustRoot, { force: true, recursive: true }));
  const configPath = join(trustRoot, "Zy-Mail", "updates.json");
  const parent = dirname(configPath);
  mkdirSync(parent, { mode: 0o755 });
  const options = { platform, configPath, trustRoot, administratorUid: process.getuid() };
  const write = (value) => writeFileSync(configPath, JSON.stringify(value), { mode: 0o644 });
  return { configPath, parent, trustRoot, write, read: (extra) => readManagedUpdateConfig({ ...options, ...extra }) };
}

test("a launcher's embedded source is considered only when protected policy is absent", { skip: !process.getuid }, (t) => {
  const local = fixture(t);
  const embedded = { enabled: true, channel: "production", indexTag: "stable" };
  const read = () => local.read({ readFallback: () => embedded });
  assert.equal(read(), embedded);
  local.write({ enabled: false });
  assert.deepEqual(read(), disabled);
  local.write(managedRecord());
  assert.equal(read().channel, "development");
  local.write({ enabled: "no" });
  assert.throws(read, invalid);
});

test("reads a managed HTTPS profile with normalized URLs and scoped credential references", { skip: !process.getuid }, (t) => {
  const local = fixture(t);
  const caFile = join(local.parent, "registry-ca.pem");
  writeFileSync(caFile, "example CA fixture", { mode: 0o644 });
  local.write({
    ...managedRecord(),
    ca_file: caFile,
    proxy: "https://proxy.example.invalid:8443",
    dependency_registry_url: "https://registry.example.invalid/npm",
    chromium_mirror_url: "https://browser.example.invalid",
  });
  assert.deepEqual(local.read(), {
    enabled: true,
    channel: "development",
    indexTag: "dev",
    registryUrl: "https://npm.example.invalid/repository/zymail/",
    nodePath: "/opt/managed/bin/node",
    npmPath: "/opt/managed/bin/npm",
    trustedKeys: { "dev-1": key },
    credential: { service: "zy-mail-update", account: "pilot-device" },
    caFile,
    proxy: "https://proxy.example.invalid:8443/",
    dependencyRegistryUrl: "https://registry.example.invalid/npm/",
    chromiumMirrorUrl: "https://browser.example.invalid/",
  });
});

test("missing and explicitly disabled profiles yield disabled configuration", { skip: !process.getuid }, (t) => {
  const local = fixture(t);
  assert.deepEqual(local.read(), disabled);
  local.write({ enabled: false });
  assert.deepEqual(local.read(), disabled);
  local.write({ ...managedRecord(), enabled: false });
  assert.deepEqual(local.read(), disabled);
});

test("unsafe managed locations and trust files fail closed", { skip: !process.getuid }, (t) => {
  const local = fixture(t);
  local.write(managedRecord());
  chmodSync(local.parent, 0o777);
  assert.throws(local.read, untrusted);
  chmodSync(local.parent, 0o755);
  chmodSync(local.configPath, 0o664);
  assert.throws(local.read, untrusted);
  chmodSync(local.configPath, 0o644);
  const actual = join(local.parent, "actual.json");
  writeFileSync(actual, JSON.stringify(managedRecord()), { mode: 0o644 });
  rmSync(local.configPath);
  symlinkSync(actual, local.configPath);
  assert.throws(local.read, untrusted);
  rmSync(local.configPath);
  local.write({ ...managedRecord(), ca_file: join(local.parent, "missing-ca.pem") });
  assert.throws(local.read, untrusted);
  local.write(managedRecord());
  assert.throws(() => readManagedUpdateConfig({
    platform: "linux", configPath: local.configPath, trustRoot: local.trustRoot,
    administratorUid: process.getuid() + 1,
  }), untrusted);
});

test("macOS rejects an extended ACL granting writes even if POSIX mode is 0644", {
  skip: process.platform !== "darwin",
}, (t) => {
  const local = fixture(t, "darwin");
  local.write(managedRecord());
  execFileSync("/bin/chmod", ["+a", "everyone allow read", local.configPath]);
  assert.equal(local.read().enabled, true);
  execFileSync("/bin/chmod", ["+a", "everyone allow write", local.configPath]);
  assert.throws(local.read, untrusted);
});

test("unsafe content is rejected without echoing configuration or secret values", { skip: !process.getuid }, (t) => {
  const local = fixture(t);
  for (const patch of [
    { token: "private-example" },
    { credential: { service: "coremail", account: "pilot-device" } },
    { credential: { service: "zy-mail-update", account: "pilot-device", password: "private-example" } },
    { registry_url: "http://npm.example.invalid/repo" },
    { registry_url: "https://user:private-example" + "@" + "npm.example.invalid/repo" },
    { registry_url: "https://npm.example.invalid/path/../repo" },
    { registry_url: "https://npm.example.invalid/path/%2f/repo" },
    { registry_url: "https://npm.example.invalid/path//repo" },
    { registry_url: "https://npm.example.invalid/repo?scope=a" },
    { proxy: "http://proxy.example.invalid/non-root" },
    { chromium_mirror_url: "http://browser.example.invalid" },
    { dependency_registry_url: "https://registry.example.invalid/repo#secret" },
    { index_tag: "stable" },
    { channel: "production", index_tag: "dev" },
    { node_path: "node" },
    { npm_path: "/opt/unsafe/../npm" },
    { trusted_keys: {} },
    { trusted_keys: { "dev-1": privateKey.export({ type: "pkcs8", format: "pem" }) } },
  ]) {
    local.write({ ...managedRecord(), ...patch });
    assert.throws(local.read, (error) => error.code === invalid.code && !error.message.includes("private-example"));
  }
});

test("invalid JSON and files over 32 KiB are rejected", { skip: !process.getuid }, (t) => {
  const local = fixture(t);
  for (const bytes of [Buffer.alloc(32 * 1024 + 1, 32), Buffer.from([0xff]), "unexpected"]) {
    writeFileSync(local.configPath, bytes, { mode: 0o644 });
    assert.throws(local.read, invalid);
  }
});

test("Windows reads the OS-managed folder and ACL result through the confined native helper", () => {
  const document = JSON.stringify({
    ...managedRecord(), channel: "production", index_tag: "pilot",
    node_path: "C:\\Program Files\\nodejs\\node.exe",
    npm_path: "C:\\Program Files\\nodejs\\npm.cmd",
  });
  const read = (output) => readManagedUpdateConfig({
    platform: "win32",
    realpath: (path) => {
      assert.ok(path.includes("GLOBALROOT"));
      return "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    },
    execFile: (command, args, options) => {
      assert.equal(command, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
      assert.ok(args.includes("-NoProfile"));
      assert.ok(args.includes("-NonInteractive"));
      assert.ok(args.includes("-EncodedCommand"));
      assert.equal(options.env.ProgramData, undefined);
      const script = Buffer.from(args.at(-1), "base64").toString("utf16le");
      assert.match(script, /CommonApplicationData/);
      assert.match(script, /GetAccessControl/);
      return output;
    },
  });
  assert.deepEqual(read("MISSING\r\n"), disabled);
  assert.equal(read("OK:" + Buffer.from(document).toString("base64")).indexTag, "pilot");
  assert.throws(() => read("UNSAFE\r\n"), untrusted);
  assert.throws(() => read("INVALID\r\n"), invalid);
});
