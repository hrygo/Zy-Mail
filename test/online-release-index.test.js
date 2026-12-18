import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import {
  MAX_RELEASE_INDEX_BYTES,
  ONLINE_RELEASE_ARTIFACT_NAMES,
  ONLINE_RELEASE_INDEX_NAME,
  RELEASE_INDEX_SIGNATURE_BYTES,
  validateReleaseIndex,
  verifyReleaseIndex,
} from "../src/release/online-index.js";

function releaseIndex() {
  return {
    schema_version: 1,
    key_id: "development-1",
    channel: "development",
    issued_at: "2026-11-19T04:55:16.000Z",
    version: "1.18.23",
    build_id: "sha256:" + "a".repeat(32),
    source_revision: "b".repeat(40),
    minimum_source_version: "1.17.0",
    source_range: ">=1.17.0 <1.18.23",
    artifacts: {
      application: { name: "zymail", version: "1.18.23", bytes: 2048, sha256: "c".repeat(64) },
      macos_linux: {
        name: "@zymail-release/install-unix", version: "1.18.23",
        bytes: 4096, sha256: "d".repeat(64), release_manifest_sha256: "e".repeat(64),
      },
      windows: {
        name: "@zymail-release/install-windows", version: "1.18.23",
        bytes: 8192, sha256: "f".repeat(64), release_manifest_sha256: "0".repeat(64),
      },
    },
    release_summary: "安装器支持线上领取。\n升级过程保留本地数据。",
  };
}

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const INVALID = { code: "UPDATE_INDEX_INVALID" };
const UNTRUSTED = { code: "UPDATE_INDEX_UNTRUSTED" };

function releaseReceipt(index = releaseIndex()) {
  const json = Buffer.from(JSON.stringify(index, null, 2) + "\n");
  return {
    json,
    signature: sign(null, json, privateKey),
    trustedKeys: { [index.key_id]: publicKey },
    channel: "development",
  };
}

test("exposes the fixed index and release package names", () => {
  assert.equal(ONLINE_RELEASE_INDEX_NAME, "@zymail-release/index");
  assert.deepEqual(ONLINE_RELEASE_ARTIFACT_NAMES, {
    application: "zymail",
    macos_linux: "@zymail-release/install-unix",
    windows: "@zymail-release/install-windows",
  });
});

test("validates an index and verifies its exact UTF-8 bytes with an Ed25519 public key", () => {
  const index = releaseIndex();
  const receipt = releaseReceipt(index);
  assert.deepEqual(validateReleaseIndex(index), index);
  assert.equal(receipt.signature.length, RELEASE_INDEX_SIGNATURE_BYTES);
  assert.deepEqual(verifyReleaseIndex(receipt), index);
  assert.deepEqual(verifyReleaseIndex({
    ...receipt,
    json: new Uint8Array(receipt.json),
    signature: new Uint8Array(receipt.signature),
    trustedKeys: { [index.key_id]: publicKey.export({ type: "spki", format: "pem" }) },
  }), index);
});

test("rejects reserialized JSON and an altered signature", () => {
  const receipt = releaseReceipt();
  assert.throws(() => verifyReleaseIndex({
    ...receipt, json: Buffer.from(JSON.stringify(releaseIndex())),
  }), UNTRUSTED);
  const signature = Buffer.from(receipt.signature);
  signature[0] ^= 1;
  assert.throws(() => verifyReleaseIndex({ ...receipt, signature }), UNTRUSTED);
});

test("requires a locally trusted Ed25519 public key under the signed key id", () => {
  const receipt = releaseReceipt();
  const { publicKey: otherEd25519 } = generateKeyPairSync("ed25519");
  const { publicKey: ed448 } = generateKeyPairSync("ed448");
  for (const trustedKeys of [
    {},
    { unused: publicKey },
    { "development-1": otherEd25519 },
    { "development-1": ed448 },
    { "development-1": privateKey },
    { "development-1": privateKey.export({ type: "pkcs8", format: "pem" }) },
    Object.create({ "development-1": publicKey }),
  ]) {
    assert.throws(() => verifyReleaseIndex({ ...receipt, trustedKeys }), UNTRUSTED);
  }
});

test("rejects a valid signature on an index for a different channel", () => {
  const receipt = releaseReceipt({ ...releaseIndex(), channel: "production" });
  assert.throws(() => verifyReleaseIndex(receipt), UNTRUSTED);
  assert.equal(verifyReleaseIndex({ ...receipt, channel: "production" }).channel, "production");
});

test("enforces bounds on index bytes and on raw signatures before verifying", () => {
  const receipt = releaseReceipt();
  for (const json of [receipt.json.toString(), Buffer.alloc(0), Buffer.alloc(MAX_RELEASE_INDEX_BYTES + 1)]) {
    assert.throws(() => verifyReleaseIndex({ ...receipt, json }), INVALID);
  }
  for (const signature of [receipt.signature.toString("base64"), receipt.signature.subarray(1), Buffer.alloc(65)]) {
    assert.throws(() => verifyReleaseIndex({ ...receipt, signature }), INVALID);
  }
});

test("requires strict JSON and UTF-8 even if malformed bytes were signed", () => {
  const receipt = releaseReceipt();
  for (const json of [
    Buffer.from("not JSON"),
    Buffer.concat([receipt.json.subarray(0, -1), Buffer.from([0xff])]),
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), receipt.json]),
  ]) {
    assert.throws(() => verifyReleaseIndex({ ...receipt, json, signature: sign(null, json, privateKey) }), INVALID);
  }
});

test("a valid signature does not authorize an invalid index or ambiguous artifact identity", async (t) => {
  const invalidCases = {
    "unsupported schema": (index) => { index.schema_version = 2; },
    "unknown property": (index) => { index.tarball_url = "https://example.invalid/package.tgz"; },
    "unknown channel": (index) => { index.channel = "pilot"; },
    "invalid key id": (index) => { index.key_id = "../development-1"; },
    "invalid issued date": (index) => { index.issued_at = "2026-02-29T12:00:00Z"; },
    "invalid build identity": (index) => { index.build_id = "a".repeat(32); },
    "invalid source revision": (index) => { index.source_revision = "not-a-revision"; },
    "prerelease version": (index) => { index.version = "1.18.23-beta.1"; },
    "unsafe version number": (index) => { index.version = "1.18.9007199254740992"; },
    "inconsistent upgrade range": (index) => { index.source_range = ">=1.16.0 <1.18.23"; },
    "reversed upgrade range": (index) => {
      index.minimum_source_version = "1.19.0";
      index.source_range = ">=1.19.0 <1.18.23";
    },
    "missing platform artifact": (index) => { delete index.artifacts.windows; },
    "unexpected platform artifact": (index) => { index.artifacts.linux = index.artifacts.macos_linux; },
    "wrong package name": (index) => { index.artifacts.application.name = "alternate-install-package"; },
    "wrong platform package": (index) => { index.artifacts.windows.name = "@zymail-release/install-unix"; },
    "different artifact version": (index) => { index.artifacts.macos_linux.version = "1.18.22"; },
    "empty artifact": (index) => { index.artifacts.application.bytes = 0; },
    "unsafe byte count": (index) => { index.artifacts.application.bytes = 2 ** 53; },
    "invalid package hash": (index) => { index.artifacts.application.sha256 = "C".repeat(64); },
    "missing platform manifest hash": (index) => { delete index.artifacts.macos_linux.release_manifest_sha256; },
    "unexpected app manifest hash": (index) => { index.artifacts.application.release_manifest_sha256 = "f".repeat(64); },
    "empty summary": (index) => { index.release_summary = " "; },
    "oversized summary": (index) => { index.release_summary = "😀".repeat(4097); },
    "control character in summary": (index) => { index.release_summary = "unsafe\u0000"; },
  };
  for (const [name, mutate] of Object.entries(invalidCases)) {
    await t.test(name, () => {
      const index = releaseIndex();
      mutate(index);
      assert.throws(() => validateReleaseIndex(index), INVALID);
      assert.throws(() => verifyReleaseIndex(releaseReceipt(index)), INVALID);
    });
  }
});
