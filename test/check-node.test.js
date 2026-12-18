import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import {
  MIN_NODE_VERSION,
  RECOMMENDED_NODE_MAJOR,
  classify,
  probeSqliteRuntime,
  upgradeTarget,
  upgradePlan,
  upgradePlanCommandLines,
} from "../scripts/check-node.js";

describe("check-node: version classification tiers", () => {
  it("publishes the real node:sqlite floor and best-fit LTS major", () => {
    assert.deepEqual(MIN_NODE_VERSION, [22, 16, 0]);
    assert.equal(RECOMMENDED_NODE_MAJOR, 24);
  });

  it("latest Node 24 LTS line → recommended", () => {
    assert.equal(classify({ maj: 24, min: 15, patch: 0 }).tier, "recommended");
    assert.equal(classify({ maj: 24, min: 19, patch: 0 }).tier, "recommended");
  });

  it("Node 22.16+ and newer non-recommended lines remain supported", () => {
    assert.equal(classify({ maj: 22, min: 16, patch: 0 }).tier, "supported");
    assert.equal(classify({ maj: 24, min: 14, patch: 9 }).tier, "supported");
    assert.equal(classify({ maj: 26, min: 7, patch: 0 }).tier, "supported");
  });

  it("newer Node lines do not suggest switching back to Node 24", () => {
    const result = classify({ maj: 26, min: 7, patch: 0 });
    assert.equal(result.label, "高于推荐");
    assert.match(result.note, /无需切换或降级/);
    assert.doesNotMatch(result.note, /Node 24/);
  });

  it("Node below 22.16.0 is blocked", () => {
    assert.equal(classify({ maj: 22, min: 15, patch: 99 }).tier, "required");
    assert.equal(classify({ maj: 22, min: 16, patch: 0 }).exit, 0);
    assert.equal(classify({ maj: 20, min: 20, patch: 2 }).exit, 1);
  });
});

describe("check-node: node:sqlite functional probe", () => {
  it("opens an in-memory database and completes a transaction", async () => {
    const result = await probeSqliteRuntime();
    assert.deepEqual(result, { ok: true, code: "SQLITE_RUNTIME_READY" });
  });

  it("returns a stable failure instead of throwing", async () => {
    class BrokenDatabase {
      constructor() { throw new Error("unsupported option"); }
    }
    const result = await probeSqliteRuntime({ DatabaseSyncImpl: BrokenDatabase });
    assert.equal(result.ok, false);
    assert.equal(result.code, "SQLITE_RUNTIME_UNAVAILABLE");
    assert.match(result.message, /unsupported option/);
  });
});

describe("check-node: installed symlink entry", () => {
  it("runs the preflight when invoked through the current-version symlink", { skip: process.platform === "win32" }, () => {
    const temp = mkdtempSync(join(tmpdir(), "zymail-check-node-link-"));
    const linked = join(temp, "check-node.js");
    symlinkSync(resolve(import.meta.dirname, "../scripts/check-node.js"), linked);
    const result = spawnSync(process.execPath, [linked, "--check"], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    // The probe is proven by the exit status: a runtime without node:sqlite
    // exits non-zero here. The passing gate prints one quiet line instead of a
    // version manager and a command that rewrites the global Node.
    assert.match(result.stdout, /Node v\d+\./);
  });
});

describe("check-node: newer Node guidance", () => {
  it("does not print Node 24 downgrade guidance for a newer installed major", () => {
    const currentMajor = Number(process.versions.node.split(".")[0]);
    if (currentMajor <= RECOMMENDED_NODE_MAJOR) return;

    const result = spawnSync(process.execPath, [resolve(import.meta.dirname, "../scripts/check-node.js"), "--check"], {
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /高于推荐版本/);
    assert.doesNotMatch(result.stdout, /推荐切换命令|检测到的版本管理器|Node 24 LTS/);
  });

  it("uses where.exe for Windows version-manager discovery", () => {
    const source = readFileSync(resolve(import.meta.dirname, "../scripts/check-node.js"), "utf8");
    assert.match(source, /process\.platform === "win32"[\s\S]*where\.exe/);
  });

  it("does not rewrite native Windows version-manager binaries as command shims", () => {
    const source = readFileSync(resolve(import.meta.dirname, "../scripts/check-node.js"), "utf8");
    assert.doesNotMatch(source, /`\$\{command\}\.cmd`/);
  });
});

describe("check-node: upgrade target & plan", () => {
  it("all upgrade guidance targets the best-fit Node 24 LTS line", () => {
    assert.equal(upgradeTarget("required"), "24");
    assert.equal(upgradeTarget("supported"), "24");
  });

  it("fnm & volta are runnable in-process; nvm & brew are not", () => {
    assert.equal(upgradePlan("fnm", "22").runnable, true);
    assert.equal(upgradePlan("volta", "22").runnable, true);
    assert.equal(upgradePlan("nvm", "22").runnable, false);
    assert.equal(upgradePlan("brew", "22").runnable, false);
    assert.equal(upgradePlan(null, "22").runnable, false);
  });

  it("upgrade command embeds the target version", () => {
    assert.match(upgradePlan("fnm", "22").cmd, /fnm install 22/);
    assert.match(upgradePlan("volta", "24").cmd, /node@24/);
  });

  it("rejects non-numeric target defensively (no shell injection)", () => {
    const plan = upgradePlan("fnm", "22; rm -rf /");
    assert.equal(plan.runnable, false);
    assert.match(plan.cmd, /非法/);
  });

  it("linux guidance offers a tarball path instead of a distro package", () => {
    const plan = upgradePlan(null, "24", { platform: "linux", arch: "arm64" });
    assert.equal(plan.runnable, false);
    // Distro repos (UOS 20 / Debian 10 class) cap out far below the floor, so the
    // suggestion must be the official tarball, matched to the machine's arch.
    assert.match(plan.cmd, /nodejs\.org\/dist\/latest-v24\.x/);
    assert.match(plan.cmd, /linux-arm64/);
    assert.match(plan.cmd, /export PATH/);
    assert.match(upgradePlan(null, "24", { platform: "linux", arch: "x64" }).cmd, /linux-x64/);
    // Non-Linux hosts keep the generic pointer.
    assert.doesNotMatch(upgradePlan(null, "24", { platform: "darwin", arch: "arm64" }).cmd, /dist\/latest-v24\.x/);
  });

  it("prose-only plans expose no command lines, so guidance is not printed twice", () => {
    assert.deepEqual(upgradePlanCommandLines(upgradePlan(null, "24", { platform: "win32", arch: "x64" })), []);
    assert.deepEqual(upgradePlanCommandLines(upgradePlan(null, "24", { platform: "darwin", arch: "arm64" })), []);
    // Managers that do have a command still render it as exactly one line.
    assert.equal(upgradePlanCommandLines(upgradePlan("nvm", "24")).length, 1);
  });
});
