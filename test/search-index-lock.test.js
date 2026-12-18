import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSearchIndexLock } from "../src/services/search-index-lock.js";

test("search index lock serializes owners, reclaims dead PIDs, and releases on failure", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-search-lock-"));
  const lockPath = join(root, "search-index.lock");
  try {
    const first = createSearchIndexLock({
      lockPath,
      processId: 101,
      isProcessAlive: (pid) => pid === 101,
    });
    const second = createSearchIndexLock({
      lockPath,
      processId: 202,
      isProcessAlive: (pid) => pid === 101,
    });

    first.acquire({ label: "test" });
    assert.ok(existsSync(lockPath));
    assert.throws(() => second.acquire({ label: "contended" }), /another process/);
    first.acquire({ label: "nested" });
    first.release();
    assert.ok(existsSync(lockPath));
    first.release();
    assert.equal(existsSync(lockPath), false);

    writeFileSync(lockPath, `${999999}\n${new Date().toISOString()}\n`, { mode: 0o600 });
    assert.throws(() => second.acquire({ label: "fresh-dead-owner" }), /TTL has not expired/);
    writeFileSync(lockPath, "999999\n2020-01-01T00:00:00.000Z\n", { mode: 0o600 });
    assert.throws(
      () => second.withLock(() => { throw new Error("expected"); }, { label: "recover" }),
      /expected/,
    );
    assert.equal(existsSync(lockPath), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
