import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_JS_PAYLOAD_BYTES, stageDesktopSidecar } from "../scripts/stage-desktop-sidecar.mjs";
import { assertViteBinaryReady, runDesktopDoctor } from "../scripts/desktop-local-build.mjs";

const ROOT = resolve(fileURLToPath(import.meta.url), "../..");

describe("Local desktop packaging toolkit", () => {
  it("stages zero-Playwright sidecar with bundled Node binary and keeps JS payload <= 15 MB", () => {
    const outDir = mkdtempSync(join(tmpdir(), "zymail-stage-node-test-"));
    try {
      const manifest = stageDesktopSidecar({
        rootDir: ROOT,
        outDir,
        assertBudget: true,
        bundleNode: true,
      });
      assert.equal(manifest.playwrightStripped, true);
      assert.ok(manifest.payloadBytes > 0 && manifest.payloadBytes <= MAX_JS_PAYLOAD_BYTES);
      assert.ok(manifest.bundledNode, "expected bundledNode metadata");
      assert.ok(manifest.bundledNode.bytes > 0);
      assert.match(manifest.bundledNode.version, /^v\d+\.\d+\.\d+/);
      assert.ok(manifest.nodeModulesBytes > 0, "expected staged production node_modules");
      assert.equal(existsSync(join(outDir, "scripts", "check-node.js")), true);
      assert.equal(existsSync(join(outDir, "node_modules", "playwright-core")), false);
      assert.equal(
        manifest.totalStagedBytes,
        manifest.payloadBytes + manifest.nodeModulesBytes + manifest.bundledNode.bytes,
      );
      assert.equal(manifest.smoke.ok, true);
      assert.equal(manifest.smoke.surface, "standalone-desktop");

      const stagedNodePath = join(outDir, manifest.bundledNode.fileName);
      assert.equal(existsSync(stagedNodePath), true);
      const ver = execFileSync(stagedNodePath, ["--version"], { encoding: "utf8" }).trim();
      assert.equal(ver, manifest.bundledNode.version);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it("desktop doctor returns structured prerequisite report with node/npm detected", () => {
    const report = runDesktopDoctor({ rootDir: ROOT });
    assert.equal(typeof report.readyToBuild, "boolean");
    assert.ok(Array.isArray(report.checks) && report.checks.length >= 5);
    const nodeCheck = report.checks.find((c) => c.id === "node");
    const npmCheck = report.checks.find((c) => c.id === "npm");
    assert.equal(nodeCheck?.ok, true);
    assert.equal(npmCheck?.ok, true);
    if (!report.readyToBuild) {
      assert.ok(report.remediation.length > 0, "expected actionable remediation commands");
    }
  });

  it("assertViteBinaryReady succeeds in repo with node_modules and throws actionable hint in empty worktree", () => {
    const viteBin = assertViteBinaryReady(ROOT);
    assert.equal(existsSync(viteBin), true);

    const emptyDir = mkdtempSync(join(tmpdir(), "zymail-empty-wt-"));
    try {
      assert.throws(
        () => assertViteBinaryReady(emptyDir),
        /Missing local Vite binary.*symlink node_modules/,
      );
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });
});
