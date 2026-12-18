import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { once } from "node:events";
import test from "node:test";

import { createObjectStore } from "../src/workspace/object-store.js";

async function collect(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

test("stores content-addressed objects atomically and reads them as streams", async () => {
  const root = await mkdtemp(join(tmpdir(), "zy-workspace-objects-"));
  const store = createObjectStore({ root: join(root, "objects"), tmpRoot: join(root, "tmp") });
  const value = Buffer.from("hello workspace\n", "utf8");

  const first = await store.put(Readable.from([value.subarray(0, 5), value.subarray(5)]));
  const second = await store.putBytes(value);
  const different = await store.putBytes(Buffer.from("different workspace bytes", "utf8"));

  assert.match(first.object_hash, /^sha256:[a-f0-9]{64}$/);
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(different.created, true);
  assert.equal(first.object_hash, second.object_hash);
  assert.notEqual(first.object_hash, different.object_hash);
  assert.match(first.object_key, /^sha256\/[a-f0-9]{2}\/[a-f0-9]{2}\/[a-f0-9]{64}$/);
  assert.equal(first.size, value.length);
  assert.deepEqual(await collect((await store.open(first.object_hash)).stream), value);
  assert.deepEqual(await collect((await store.open(first.object_hash, { start: 6, end: 14 })).stream), Buffer.from("workspace"));
});

test("rejects invalid hashes and expected hash mismatches without replacing an existing object", async () => {
  const root = await mkdtemp(join(tmpdir(), "zy-workspace-objects-"));
  const store = createObjectStore({ root: join(root, "objects"), tmpRoot: join(root, "tmp") });
  const value = Buffer.from("stable bytes");
  const stored = await store.putBytes(value);

  await assert.rejects(() => store.open("/private/file"), (error) => error.code === "INVALID_OBJECT_HASH");
  await assert.rejects(
    () => store.put(Readable.from([Buffer.from("different")]), { expectedHash: stored.object_hash }),
    (error) => error.code === "OBJECT_HASH_MISMATCH",
  );
  assert.deepEqual(await collect((await store.open(stored.object_hash)).stream), value);
});

test("fails closed when a stream is interrupted and leaves no temporary file", async () => {
  const root = await mkdtemp(join(tmpdir(), "zy-workspace-objects-"));
  const store = createObjectStore({ root: join(root, "objects"), tmpRoot: join(root, "tmp") });
  const source = new Readable({
    read() {
      this.push(Buffer.from("partial"));
      this.destroy(new Error("source interrupted"));
    },
  });

  await assert.rejects(() => store.put(source), /source interrupted/);
  const entries = await (await import("node:fs/promises")).readdir(join(root, "tmp"));
  assert.deepEqual(entries, []);
});
