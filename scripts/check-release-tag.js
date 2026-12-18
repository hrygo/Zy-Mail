#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const TAG = /^v\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

export function validateReleaseTag({ tag, packageVersion } = {}) {
  const normalizedTag = typeof tag === "string" ? tag.trim() : "";
  const normalizedVersion = typeof packageVersion === "string" ? packageVersion.trim() : "";
  if (!normalizedTag) {
    return { ok: false, code: "RELEASE_TAG_MISSING", message: "a release tag is required" };
  }
  if (!SEMVER.test(normalizedVersion)) {
    return { ok: false, code: "PACKAGE_VERSION_INVALID", message: "package.json contains an invalid release version" };
  }
  if (!TAG.test(normalizedTag)) {
    return { ok: false, code: "RELEASE_TAG_INVALID", message: "release tags must use the v<major>.<minor>.<patch> format" };
  }
  if (normalizedTag !== `v${normalizedVersion}`) {
    return { ok: false, code: "RELEASE_TAG_VERSION_MISMATCH", message: `tag ${normalizedTag} does not match package version ${normalizedVersion}` };
  }
  return { ok: true, tag: normalizedTag, version: normalizedVersion };
}

function main() {
  let metadata;
  try {
    metadata = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  } catch (error) {
    console.error(`[release] PACKAGE_METADATA_INVALID: ${error.message}`);
    process.exitCode = 1;
    return;
  }

  const result = validateReleaseTag({
    tag: process.argv[2] ?? process.env.GITHUB_REF_NAME,
    packageVersion: metadata.version,
  });
  if (!result.ok) {
    console.error(`[release] ${result.code}: ${result.message}`);
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify(result));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
