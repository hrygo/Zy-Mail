import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hashSourceValue } from "../src/upgrade/catalog.js";
import { createUpgradeLock, upgradeProcessAlive } from "../src/upgrade/ownership.js";

async function withJob(callback) {
  const home = mkdtempSync(join(tmpdir(), "zymail-upgrade-stale-"));
  const jobRoot = join(home, "data", "upgrade", "jobs", "up_stale");
  mkdirSync(join(home, "data"), { recursive: true });
  const input = { paths: { home }, job_root: jobRoot,
    policy_hash: "stable", package_sha256: "stable" };
  const owner = { schema_version: 1, job_id: "up_stale", job_root: jobRoot,
    input_hash: hashSourceValue(input) };
  const path = join(home, "data", "migration-maintenance.lock");
  try { await callback({ input, path, owner }); }
  finally { rmSync(home, { recursive: true, force: true }); }
}

const DEAD_PID = 999999999;
const lockText = (pid, owner) => `${pid}\n2026-10-05T00:00:00.000Z\n${JSON.stringify(owner)}\n`;

test("a dead own owner is reclaimed without touching unrelated files", async () => {
  await withJob(({ input, path, owner }) => {
    assert.equal(upgradeProcessAlive(DEAD_PID), false);
    writeFileSync(path, lockText(DEAD_PID, owner));
    const lock = createUpgradeLock(input, "migration-maintenance.lock");
    assert.equal(lock.acquire(), true);
    assert.equal(JSON.parse(readFileSync(path, "utf8").trim().split("\n")[2]).job_id, "up_stale");
    lock.release();
    assert.equal(existsSync(path), false);
  });
});

test("an unknown owner is preserved and reported LOCKED, never reclaimed by age", async () => {
  await withJob(({ input, path }) => {
    const foreign = "not a lock file at all\n";
    writeFileSync(path, foreign);
    assert.throws(() => createUpgradeLock(input, "migration-maintenance.lock").acquire(),
      error => error.code === "UPGRADE_LOCKED");
    assert.equal(readFileSync(path, "utf8"), foreign);
    const wrongOwner = lockText(DEAD_PID, { schema_version: 1, job_id: "up_foreign",
      job_root: input.job_root, input_hash: hashSourceValue(input) });
    writeFileSync(path, wrongOwner);
    assert.throws(() => createUpgradeLock(input, "migration-maintenance.lock").acquire(),
      error => error.code === "UPGRADE_LOCKED");
    assert.equal(readFileSync(path, "utf8"), wrongOwner);
  });
});

test("a live owner is reported LOCKED and reclaimed only after its process dies", async () => {
  await withJob(async ({ input, path, owner }) => {
    const child = spawn(process.execPath, ["-e", "setInterval(()=>{}, 100000)"],
      { stdio: "ignore" });
    try {
      assert.equal(upgradeProcessAlive(child.pid), true);
      writeFileSync(path, lockText(child.pid, owner));
      assert.throws(() => createUpgradeLock(input, "migration-maintenance.lock").acquire(),
        error => error.code === "UPGRADE_LOCKED");
      assert.equal(readFileSync(path, "utf8"), lockText(child.pid, owner));
    } finally {
      child.kill("SIGKILL");
    }
    // Wait for the child to exit, then reap it so the pid is observable dead.
    await new Promise(resolve => child.on("exit", resolve));
    try { process.kill(child.pid, 0); assert.fail("reaped child pid must be dead"); }
    catch (error) { assert.equal(error.code, "ESRCH"); }
    const lock = createUpgradeLock(input, "migration-maintenance.lock");
    assert.equal(lock.acquire(), true);
    lock.release();
    assert.equal(existsSync(path), false);
  });
});
