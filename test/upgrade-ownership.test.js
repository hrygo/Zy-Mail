import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { createFileLock } from "../src/services/maintenance-lock.js";
import { hashSourceValue } from "../src/upgrade/catalog.js";
import { createUpgradeLock } from "../src/upgrade/ownership.js";

function withLock(callback) {
  const home = fs.mkdtempSync(join(process.env.ZYMAIL_HOME, "ownership-"));
  const input = { paths: { home }, job_root: join(home, "data", "upgrade", "jobs", "up_owner") };
  fs.mkdirSync(join(home, "data"), { recursive: true });
  const path = join(home, "data", "migration-maintenance.lock");
  const owner = { schema_version: 1, job_id: "up_owner", job_root: input.job_root, input_hash: hashSourceValue(input) };
  try { callback({ input, path, owner }); } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

test("bound lock acquisition validates the actual file instead of trusting an earlier ownership check", () => {
  withLock(({ input, path, owner }) => {
    const known = `999999999\n2026-10-05T00:00:00Z\n${JSON.stringify(owner)}\n`;
    const foreign = "999999999\n2026-10-05T00:00:00Z\n";
    fs.writeFileSync(path, known);
    const original = fs.readFileSync;
    let replaced = false;
    fs.readFileSync = function(file, ...args) {
      const result = original.call(this, file, ...args);
      if (file === path && !replaced) {
        replaced = true;
        fs.writeFileSync(path, foreign);
      }
      return result;
    };
    syncBuiltinESMExports();
    try {
      assert.throws(() => createUpgradeLock(input, "migration-maintenance.lock").acquire(),
        error => error.code === "UPGRADE_LOCKED");
    } finally { fs.readFileSync = original; syncBuiltinESMExports(); }
    assert.equal(fs.readFileSync(path, "utf8"), foreign);
  });
});

test("bound release preserves a replaced file even when it reuses this process PID", () => {
  withLock(({ path, owner }) => {
    const lock = createFileLock(path, { name: "test", owner });
    lock.acquire();
    const foreign = `${process.pid}\n2026-10-05T00:00:00Z\n${JSON.stringify({ ...owner, job_id: "up_foreign" })}\n`;
    fs.writeFileSync(path, foreign);
    lock.release();
    assert.equal(fs.existsSync(path), true);
    assert.equal(fs.readFileSync(path, "utf8"), foreign);
  });
});

test("bound locks reclaim their own dead owner and preserve legacy lock format for ordinary callers", () => {
  withLock(({ input, path, owner }) => {
    fs.writeFileSync(path, `999999999\n2026-10-05T00:00:00Z\n${JSON.stringify(owner)}\n`);
    const lock = createUpgradeLock(input, "migration-maintenance.lock");
    assert.equal(lock.acquire(), true);
    assert.equal(JSON.parse(fs.readFileSync(path, "utf8").trim().split("\n")[2]).job_id, "up_owner");
    lock.release();
    const legacy = createFileLock(path, { name: "test" });
    legacy.acquire();
    assert.equal(fs.readFileSync(path, "utf8").trim().split("\n").length, 2);
    legacy.release();
  });
});
