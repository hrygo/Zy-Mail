import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { resolveBundleBuild } from "../src/install/bundle-build.js";
import { computeBuildIdentity } from "../src/release/build-identity.js";

const ROOT = resolve(fileURLToPath(new URL("../", import.meta.url)));
const VERSION = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8")).version;
const IDENTITY = await computeBuildIdentity({
  version: VERSION,
  sourceRevision: "0123456789abcdef0123456789abcdef01234567",
  buildKind: "user",
  runtimeRoot: ROOT,
});
const SUMMARY = {
  build_id: IDENTITY.build_id,
  source_revision: IDENTITY.source_revision,
  schema_max: IDENTITY.schema_max,
  schema_fingerprint: IDENTITY.schema_fingerprint,
  schema_target: IDENTITY.schema_target,
  upgrade: IDENTITY.upgrade,
};
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function workspace() {
  return mkdtempSync(join(tmpdir(), "zy-mail-bundle-"));
}

/** An install run from the repository: `dist/` holds package + its manifest. */
function dist({ packageBytes = "package bytes", manifest = {}, version = VERSION } = {}) {
  const root = workspace();
  const packagePath = join(root, "zymail.tgz");
  writeFileSync(packagePath, packageBytes);
  const document = {
    version,
    build: SUMMARY,
    artifacts: [{ file: "zymail.tgz", sha256: sha256(packageBytes) }],
    ...manifest,
  };
  writeFileSync(join(root, "release-manifest.json"), JSON.stringify(document));
  return { root, packagePath };
}

test("a bundle that carries build-info.json states its own build", () => {
  // The delivered archive can arrive without a usable manifest; the file inside
  // it is then the only statement of which bytes these are.
  const root = workspace();
  writeFileSync(join(root, "build-info.json"), JSON.stringify(IDENTITY));
  try {
    const resolved = resolveBundleBuild({ root, version: VERSION });
    assert.equal(resolved.code, null);
    assert.equal(resolved.build.build_id, IDENTITY.build_id);
    assert.equal(resolved.build.source_revision, IDENTITY.source_revision);
    // The summary drops `build_kind`: one release, several artifact kinds.
    assert.equal("build_kind" in resolved.build, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a manifest beside the package identifies the build when it describes that package", () => {
  const { root, packagePath } = dist();
  try {
    const resolved = resolveBundleBuild({ root, version: VERSION, packagePath });
    assert.equal(resolved.code, null);
    assert.equal(resolved.build.build_id, IDENTITY.build_id);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a manifest describing a different package is refused, not read as this one", () => {
  // Stale `dist/` contents are common; taking their build would record the
  // identity of a package that is not the one being installed.
  const { root, packagePath } = dist({ manifest: { artifacts: [{ file: "zymail.tgz", sha256: "f".repeat(64) }] } });
  try {
    assert.equal(resolveBundleBuild({ root, version: VERSION, packagePath }).code, "BUILD_INFO_INVALID");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a manifest for another version is ignored rather than borrowed", () => {
  const { root, packagePath } = dist({ version: "0.0.1" });
  try {
    const resolved = resolveBundleBuild({ root, version: VERSION, packagePath });
    assert.equal(resolved.code, null);
    assert.equal(resolved.build, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a verified manifest outranks every file on disk", () => {
  const { root, packagePath } = dist();
  const verified = { build: { ...SUMMARY, build_id: `sha256:${"b".repeat(32)}` } };
  try {
    const resolved = resolveBundleBuild({ root, version: VERSION, manifest: verified, packagePath });
    assert.equal(resolved.build.build_id, verified.build.build_id);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a bundle whose identity names another version is refused, not ignored", () => {
  const root = workspace();
  writeFileSync(join(root, "build-info.json"), JSON.stringify(IDENTITY));
  try {
    assert.equal(resolveBundleBuild({ root, version: "0.0.1" }).code, "BUILD_INFO_INVALID");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an edited identity no longer matches its own digest", () => {
  const root = workspace();
  writeFileSync(join(root, "build-info.json"),
    JSON.stringify({ ...IDENTITY, source_revision: "fedcba9876543210fedcba9876543210fedcba98" }));
  try {
    assert.equal(resolveBundleBuild({ root, version: VERSION }).code, "BUILD_INFO_INVALID");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("nothing on disk installs as before, with no identity invented", () => {
  const root = workspace();
  try {
    const resolved = resolveBundleBuild({ root, version: VERSION });
    assert.equal(resolved.build, null);
    assert.equal(resolved.code, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
