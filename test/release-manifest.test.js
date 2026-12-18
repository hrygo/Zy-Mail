import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildReleaseManifest, verifyReleaseManifest } from "../src/release/manifest.js";

function tree() {
  const root = mkdtempSync(join(tmpdir(), "zymail-release-manifest-"));
  for (const directory of ["bin", "skill", "contracts"]) mkdirSync(join(root, directory));
  writeFileSync(join(root, "bin", "zy-mail.js"), "#!/usr/bin/env node\n");
  writeFileSync(join(root, "skill", "SKILL.md"), "skill\n");
  writeFileSync(join(root, "contracts", "command-result.json"), "{}\n");
  return root;
}

test("release manifest lists versioned per-file hashes for CLI, Skill, and contracts", () => {
  const root = tree();
  const manifest = buildReleaseManifest({
    cliVersion: "1.6.0",
    skillVersion: "1.6.0",
    contractVersion: "1.0",
    minimumCliVersion: "1.6.0",
    root,
  });
  assert.equal(manifest.product, "zy-mail");
  assert.equal(manifest.files.length, 3);
  assert.ok(manifest.files.some((entry) => entry.path === "bin/zy-mail.js" && entry.sha256.length === 64));
  assert.equal(verifyReleaseManifest({ root, manifest }).ok, true);
  writeFileSync(join(root, "skill", "SKILL.md"), "changed\n");
  const check = verifyReleaseManifest({ root, manifest });
  assert.equal(check.ok, false);
  assert.equal(check.mismatches.some((item) => item.type === "hash" && item.path === "skill/SKILL.md"), true);
});

test("release verification rejects duplicate and unsafe manifest paths", () => {
  const root = tree();
  const manifest = buildReleaseManifest({ cliVersion: "1.6.0", skillVersion: "1.6.0", contractVersion: "1.0", root });
  manifest.files.push({ ...manifest.files[0] });
  manifest.files.push({ path: "../outside", bytes: 0, sha256: "0".repeat(64) });
  const result = verifyReleaseManifest({ root, manifest });
  assert.equal(result.ok, false);
  assert.equal(result.mismatches.some((item) => item.type === "duplicate"), true);
  assert.equal(result.mismatches.some((item) => item.type === "unsafe"), true);
});

test("release verification rejects invalid version metadata", () => {
  const root = tree();
  const manifest = buildReleaseManifest({ cliVersion: "1.6.0", skillVersion: "1.6.0", contractVersion: "1.0", root });
  manifest.contract_version = "legacy";
  const result = verifyReleaseManifest({ root, manifest });
  assert.equal(result.ok, false);
  assert.equal(result.mismatches.some((item) => item.type === "metadata" && item.field === "contract_version"), true);
});

test("release verification allows only an explicitly selected private sidecar", () => {
  const root = tree();
  const manifest = buildReleaseManifest({ cliVersion: "1.6.0", skillVersion: "1.6.0", contractVersion: "1.0", root });
  mkdirSync(join(root, "packages"));
  writeFileSync(join(root, "packages", "zymail-private-policy-1.2.0.zip"), "private-sidecar");
  writeFileSync(join(root, "packages", "unrelated.txt"), "unexpected");

  const checked = verifyReleaseManifest({
    root,
    manifest,
    allowedExtraPaths: ["packages/zymail-private-policy-1.2.0.zip"],
  });
  assert.equal(checked.ok, false);
  assert.deepEqual(checked.mismatches.filter((item) => item.type === "extra"), [
    { type: "extra", path: "packages/unrelated.txt" },
  ]);
});

test("release manifest ignores OS metadata files like .DS_Store, Thumbs.db, desktop.ini and ._*", () => {
  const root = tree();
  // Simulate Finder, Explorer and archivers creating noise in root and subdirectories
  writeFileSync(join(root, ".DS_Store"), "finder-metadata");
  writeFileSync(join(root, "skill", ".DS_Store"), "finder-metadata");
  writeFileSync(join(root, "contracts", "Thumbs.db"), "windows-thumbnail-cache");
  // Explorer writes desktop.ini the first time anyone opens the folder; a user
  // who extracted the bundle and had a look around must not break their install.
  writeFileSync(join(root, "desktop.ini"), "[.ShellClassInfo]");
  writeFileSync(join(root, "skill", "._SKILL.md"), "appledouble-metadata");

  const manifest = buildReleaseManifest({
    cliVersion: "1.6.0",
    skillVersion: "1.6.0",
    contractVersion: "1.0",
    minimumCliVersion: "1.6.0",
    root,
  });

  // Manifest should only include real release files
  assert.equal(manifest.files.length, 3);
  assert.equal(manifest.files.some((entry) => entry.path.includes(".DS_Store") || entry.path.includes("Thumbs.db") || entry.path.includes("._") || entry.path === "desktop.ini"), false);

  // Verification should pass even with OS metadata files present on disk
  const verification = verifyReleaseManifest({ root, manifest });
  assert.equal(verification.ok, true);
  assert.equal(verification.mismatches.length, 0);
});

test("an optional Chromium offline bundle dropped into packages/ does not invalidate the release", () => {
  const root = tree();
  const manifest = buildReleaseManifest({
    cliVersion: "1.6.0",
    skillVersion: "1.6.0",
    contractVersion: "1.0",
    root,
  });
  mkdirSync(join(root, "packages"));
  const bundle = "zymail-1.6.0-chromium-darwin-arm64.tgz";
  writeFileSync(join(root, "packages", bundle), "large optional archive");
  writeFileSync(join(root, "packages", `${bundle}.sha256`), "hash  filename\n");
  // The bundle is added AFTER the manifest was signed, which is exactly what an
  // operator does when a machine turns out to have no route to the CDN.
  const check = verifyReleaseManifest({ root, manifest });
  assert.equal(check.ok, true, JSON.stringify(check.mismatches));
  assert.equal(check.mismatches.length, 0);

  // Building the manifest with the bundle already present must also leave it
  // out, so the two orders produce the same signed inventory.
  const rebuilt = buildReleaseManifest({
    cliVersion: "1.6.0",
    skillVersion: "1.6.0",
    contractVersion: "1.0",
    root,
  });
  assert.equal(rebuilt.files.length, 3);
  assert.equal(rebuilt.files.some((entry) => entry.path.includes("chromium")), false);
  assert.equal(verifyReleaseManifest({ root, manifest: rebuilt }).ok, true);
});
