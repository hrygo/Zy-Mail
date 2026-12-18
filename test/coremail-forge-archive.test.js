import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readlink, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";

const sandbox = await mkdtemp(join(tmpdir(), "coremail-forge-archive-test-"));
process.env.HOME = sandbox;
process.env.ZYMAIL_HOME = join(sandbox, ".fixture");
test.after(() => rm(sandbox, { recursive: true, force: true }));

const { encodeUstarFileHeader } = await import("../src/install/offline.js");
const { readForgeTar } = await import("../scripts/lib/coremail-forge-archive.js");

function tarFile(path, content, mode = 0o644) {
  const header = encodeUstarFileHeader({ path, bytes: content.length, mode });
  return Buffer.concat([header, content, Buffer.alloc((512 - content.length % 512) % 512)]);
}

function tarLink(path, target) {
  const header = encodeUstarFileHeader({ path, bytes: 0, mode: 0o777 });
  header[156] = 0x32;
  header.write(target, 157, 100, "utf8");
  header.fill(0x20, 148, 156);
  const sum = header.reduce((accumulator, byte) => accumulator + byte, 0);
  header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return header;
}

async function fixture(entries) {
  const root = await mkdtemp(join(sandbox, "case-"));
  const archive = join(root, "payload.tgz");
  const stage = join(root, "stage");
  const data = gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
  await writeFile(archive, data);
  await mkdir(stage, { mode: 0o700 });
  const expected = { bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") };
  return { archive, stage, expected };
}

test("a verified tar streams regular files and modes, then links into the empty private directory", async (context) => {
  const { archive, stage, expected } = await fixture([
    tarLink("latest", "lib/file.bin"),
    tarFile("lib/file.bin", Buffer.from("Coremail fixture"), 0o755),
  ]);
  let rows;
  try {
    rows = await readForgeTar(archive, { extractTo: stage, expected, allowLinks: true });
  } catch (error) {
    if (process.platform !== "win32" || error.code !== "EPERM") throw error;
    context.skip("Windows user cannot create symlinks");
    return;
  }
  assert.deepEqual((await readdir(stage)).sort(), ["latest", "lib"]);
  assert.equal(await readFile(join(stage, "lib/file.bin"), "utf8"), "Coremail fixture");
  assert.equal((await readlink(join(stage, "latest"))).replaceAll("\\", "/"), "lib/file.bin");
  if (process.platform !== "win32") assert.equal((await lstat(join(stage, "lib/file.bin"))).mode & 0o777, 0o755);
  assert.equal(rows.get("lib/file.bin").mode, 0o755);
});

test("a digest mismatch leaves every link uncreated, and a nonempty destination preserves existing files", async () => {
  const { archive, stage, expected } = await fixture([
    tarFile("root.bin", Buffer.from("test")), tarLink("latest", "root.bin"),
  ]);
  await assert.rejects(readForgeTar(archive, {
    extractTo: stage, expected: { ...expected, sha256: "f".repeat(64) }, allowLinks: true,
  }), { code: "FORGE_ARCHIVE_INVALID" });
  assert.deepEqual(await readdir(stage), ["root.bin"]);
  const marker = Buffer.from("existing file");
  await writeFile(join(stage, "latest"), marker);
  await assert.rejects(readForgeTar(archive, { extractTo: stage, expected, allowLinks: true }), { code: "FORGE_ARCHIVE_INVALID" });
  assert.deepEqual(await readFile(join(stage, "latest")), marker);
});

test("a duplicate symlink fails without replacing an earlier regular file", async () => {
  const { archive, stage, expected } = await fixture([
    tarFile("root.bin", Buffer.from("test")),
    tarFile("latest", Buffer.from("earlier contents")),
    tarLink("latest", "root.bin"),
  ]);
  await assert.rejects(readForgeTar(archive, { extractTo: stage, expected, allowLinks: true }), { code: "FORGE_ARCHIVE_INVALID" });
  assert.equal(await readFile(join(stage, "latest"), "utf8"), "earlier contents");
});

test("cancelling a tar write closes the streams without creating its pending symlink", async () => {
  const { archive, stage, expected } = await fixture([
    tarLink("latest", "part.bin"), tarFile("part.bin", Buffer.alloc(8 * 1024 * 1024, 1)),
  ]);
  const controller = new AbortController();
  const partial = join(stage, "part.bin");
  let writing = true;
  const interrupt = (async () => {
    while (writing) {
      try {
        await lstat(partial);
        controller.abort();
        return;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  })();
  try {
    await assert.rejects(readForgeTar(archive, { extractTo: stage, expected, allowLinks: true, signal: controller.signal }),
      { name: "AbortError" });
    await assert.rejects(lstat(join(stage, "latest")), { code: "ENOENT" });
    assert.ok((await lstat(partial)).size < 8 * 1024 * 1024);
  } finally {
    writing = false;
    await interrupt;
  }
});
