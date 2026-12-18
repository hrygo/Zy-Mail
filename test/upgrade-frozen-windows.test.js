import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { historicalUpgradeRelease, historicalUpgradeSkipReason } from "./helpers/historical-upgrade-release.js";
import { withFrozenSource, withUpgradeSource } from "./helpers/upgrade-source-fixtures.js";

const skip = historicalUpgradeSkipReason();

test("frozen historical runtime extracts without developer symlinks or newline conversion", { skip }, async () => {
  const { catalog } = historicalUpgradeRelease();
  const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const release = catalog.releases.find((item) => item.version === "1.18.15");
  assert.ok(release);
  const temporaryRoot = mkdtempSync(join(tmpdir(), "zymail-frozen-cross-platform-"));
  const clonedRepository = join(temporaryRoot, "repository");
  try {
    execFileSync("git", ["clone", "--shared", "--no-checkout", repository, clonedRepository], { stdio: "pipe" });
    execFileSync("git", ["-C", clonedRepository, "config", "--local", "core.autocrlf", "true"]);
    await withFrozenSource(release, ({ runtimeDir, dbPath }) => {
      assert.ok(existsSync(dbPath), "the historical database was created");
      assert.equal(existsSync(join(runtimeDir, "CLAUDE.md")), false, "developer-only symlink is not runtime input");
      const migrationPath = "src/db/migrations/definitions.js";
      const committedBytes = execFileSync("git", ["-C", clonedRepository, "show", `${release.revision}:${migrationPath}`]);
      assert.deepEqual(readFileSync(join(runtimeDir, ...migrationPath.split("/"))), committedBytes,
        "historical migration bytes match the committed blob");
    }, { repository: clonedRepository });
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test("the earliest V1 source in the 1.18 window creates its historical database", { skip }, async () => {
  const { catalog } = historicalUpgradeRelease();
  await withUpgradeSource({ catalog, version: "1.17.0", variant: "legacy" }, ({ dbPath, profile }) => {
    assert.ok(existsSync(dbPath));
    assert.equal(profile.epoch, 1);
  });
});
