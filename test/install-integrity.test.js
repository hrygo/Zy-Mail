import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

import { packageSha256, verifyPackageIntegrity } from "../src/install/integrity.js";

test("bundled package checksum is accepted", () => {
  const dir = mkdtempSync(join(tmpdir(), "zymail-integrity-"));
  const packagePath = join(dir, "zymail-1.5.4.tgz");
  writeFileSync(packagePath, "release");
  writeFileSync(join(dir, "SHA256SUMS"), `${packageSha256(packagePath)}  ${basename(packagePath)}\n`);
  assert.equal(verifyPackageIntegrity({ packagePath }).ok, true);
});

test("tampered bundled package is rejected", () => {
  const dir = mkdtempSync(join(tmpdir(), "zymail-integrity-"));
  const packagePath = join(dir, "zymail-1.5.4.tgz");
  writeFileSync(packagePath, "tampered");
  writeFileSync(join(dir, "SHA256SUMS"), `${"0".repeat(64)}  ${basename(packagePath)}\n`);
  const result = verifyPackageIntegrity({ packagePath });
  assert.equal(result.ok, false);
  assert.equal(result.code, "PACKAGE_INTEGRITY_FAILED");
});
