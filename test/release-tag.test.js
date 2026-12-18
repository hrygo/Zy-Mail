import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { validateReleaseTag } from "../scripts/check-release-tag.js";

const packageVersion = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

test("release tag validation accepts the package version", () => {
  assert.deepEqual(validateReleaseTag({ tag: `v${packageVersion}`, packageVersion }), {
    ok: true,
    tag: `v${packageVersion}`,
    version: packageVersion,
  });
});

test("release tag validation accepts matching prerelease and build metadata", () => {
  assert.equal(validateReleaseTag({ tag: "v2.3.4-rc.1", packageVersion: "2.3.4-rc.1" }).ok, true);
  assert.equal(validateReleaseTag({ tag: "v2.3.4+build.7", packageVersion: "2.3.4+build.7" }).ok, true);
});

test("release tag validation fails closed for malformed or mismatched input", () => {
  assert.equal(validateReleaseTag({ tag: "release-1.2.3", packageVersion: "1.2.3" }).code, "RELEASE_TAG_INVALID");
  assert.equal(validateReleaseTag({ tag: "v1.2.4", packageVersion: "1.2.3" }).code, "RELEASE_TAG_VERSION_MISMATCH");
  assert.equal(validateReleaseTag({ tag: "", packageVersion: "1.2.3" }).code, "RELEASE_TAG_MISSING");
  assert.equal(validateReleaseTag({ tag: "v1.2.3", packageVersion: "not-semver" }).code, "PACKAGE_VERSION_INVALID");
});

test("release tag CLI uses GITHUB_REF_NAME and returns machine-readable success", () => {
  const result = spawnSync(process.execPath, ["scripts/check-release-tag.js"], {
    env: { ...process.env, GITHUB_REF_NAME: `v${packageVersion}` },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { ok: true, tag: `v${packageVersion}`, version: packageVersion });
});

test("release tag CLI rejects a tag that cannot publish this package", () => {
  const result = spawnSync(process.execPath, ["scripts/check-release-tag.js", "v0.0.0"], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /RELEASE_TAG_VERSION_MISMATCH/);
});
