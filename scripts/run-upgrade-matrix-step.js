#!/usr/bin/env node
/**
 * verify.js step wrapper: run the actual-package sources matrix against the
 * just-built dist artifacts. Resolves artifact paths from the working tree's
 * dist/ (never from caller argv), writes the report to a repository-external
 * output dir, and exits non-zero on any missing/failed source.
 * Never invokes `npm run verify`: matrix scripts have no verify dependency,
 * so no recursion is possible.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const manifestPath = join(ROOT, "dist", "release-manifest.json");
if (!existsSync(manifestPath)) {
  console.error("UPGRADE_MATRIX_FAILED: dist/release-manifest.json missing; run the release build first");
  process.exit(1);
}
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const pick = suffix => {
  const hit = (manifest.artifacts ?? []).find(({ file }) => file.endsWith(suffix))?.file;
  if (!hit) {
    console.error(`UPGRADE_MATRIX_FAILED: manifest has no artifact ending ${suffix}`);
    process.exit(1);
  }
  return join(ROOT, "dist", hit);
};
const artifact = pick(".tgz");
const userBundle = pick("-macos-linux.tar.gz");
for (const file of [artifact, manifestPath, userBundle]) {
  if (!existsSync(file)) {
    console.error(`SOURCE_FIXTURE_MISSING: expected artifact missing: ${file}`);
    process.exit(1);
  }
}
const output = mkdtempSync(join(tmpdir(), "zymail-upgrade-matrix-verify-"));
const npmCacheSeed = process.env.ZYMAIL_VERIFY_NPM_CACHE_SEED || "";
const child = spawnSync(process.execPath,
  [join(ROOT, "scripts", "verify-upgrade-matrix.js"),
   "--artifact", artifact, "--manifest", manifestPath,
   "--mode", "sources", "--output", output, "--user-bundle", userBundle,
   ...(npmCacheSeed ? ["--npm-cache-seed", npmCacheSeed] : [])],
  { stdio: "inherit", env: process.env });
if (child.status !== 0) {
  console.error(`UPGRADE_MATRIX_FAILED: sources matrix failed; report kept at ${output}`);
  process.exit(child.status ?? 1);
}
console.log(`Upgrade matrix passed; report kept at ${output}`);
