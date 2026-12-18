import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { packageSha256 } from "./integrity.js";
import { BUILD_INFO_FILE, parseBuildInfo, parseBuildSummary } from "../release/build-info.js";

const INVALID = "BUILD_INFO_INVALID";

/**
 * Which build the thing being installed actually is.
 *
 * Three layouts reach this installer, and only one of them used to say what it
 * was installing:
 *
 * - a build tree, whose `release-manifest.json` the caller has already verified
 *   and passed in;
 * - the delivered archive, which carries `release-manifest.json` too;
 * - an install run from the repository, where `dist/` holds the package next to
 *   the manifest the same build produced. That run recorded a version with no
 *   build identity at all, so two different builds of one version looked
 *   identical to the same-version guard that exists to refuse replacing one
 *   with the other.
 *
 * A sibling manifest is trusted only when it demonstrably describes the bytes
 * being installed: its `artifacts` entry must name this exact package digest.
 * Anything else is left as "unknown build" rather than guessed, and a manifest
 * that claims this version while describing a different package is an
 * integrity failure, not a reason to install silently.
 */
export function resolveBundleBuild({ root, version, manifest = null, packagePath = "" } = {}) {
  if (manifest?.build) return { build: manifest.build, code: null };

  const sibling = siblingManifestBuild({ version, packagePath });
  if (sibling.code) return { build: null, code: sibling.code };
  if (sibling.build) return { build: sibling.build, code: null };

  return bundleFileBuild({ root, version });
}

function siblingManifestBuild({ version, packagePath }) {
  if (!packagePath) return { build: null, code: null };
  const path = join(dirname(packagePath), "release-manifest.json");
  if (!existsSync(path)) return { build: null, code: null };
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { build: null, code: INVALID };
  }
  // A manifest for another version sits in a directory that has since been
  // rebuilt; it says nothing about this package.
  if (manifest?.version !== version) return { build: null, code: null };
  const digest = packageSha256(packagePath);
  const described = Array.isArray(manifest.artifacts)
    && manifest.artifacts.some((artifact) => artifact?.sha256 === digest);
  if (!described) return { build: null, code: INVALID };
  try {
    return { build: parseBuildSummary(manifest.build, { version }), code: null };
  } catch {
    return { build: null, code: INVALID };
  }
}

function bundleFileBuild({ root, version }) {
  const path = join(root, BUILD_INFO_FILE);
  if (!existsSync(path)) return { build: null, code: null };
  let declared;
  try {
    declared = parseBuildInfo(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return { build: null, code: INVALID };
  }
  // The archive's own package.json decides which version is being installed; a
  // build-info naming a different one describes a different release.
  if (declared.version !== version) return { build: null, code: INVALID };
  // The installer records the release-level summary, which drops `build_kind`:
  // the same release's bundles differ in kind, not in build.
  try {
    const build = parseBuildSummary({
      build_id: declared.build_id,
      source_revision: declared.source_revision,
      schema_max: declared.schema_max,
      schema_fingerprint: declared.schema_fingerprint,
      schema_target: declared.schema_target,
      upgrade: declared.upgrade,
    }, { version });
    return { build, code: null };
  } catch {
    return { build: null, code: INVALID };
  }
}
