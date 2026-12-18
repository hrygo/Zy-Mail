import { createHash, randomBytes as defaultRandomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open as openFile, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { paths } from "../paths.js";
import { WorkspaceError } from "./errors.js";

const HASH_PATTERN = /^sha256:[a-f0-9]{64}$/;
function invalidHash() {
  return new WorkspaceError("INVALID_OBJECT_HASH", "Object hash is invalid", { status: 400 });
}

function assertObjectHash(value) {
  if (typeof value !== "string" || !HASH_PATTERN.test(value)) throw invalidHash();
  return value;
}

function hashHex(objectHash) {
  return assertObjectHash(objectHash).slice("sha256:".length);
}

function asReadable(input) {
  if (Buffer.isBuffer(input) || input instanceof Uint8Array) return Readable.from([input]);
  if (input && typeof input[Symbol.asyncIterator] === "function") return Readable.from(input);
  if (input && typeof input[Symbol.iterator] === "function") return Readable.from(input);
  throw new TypeError("Object input must be bytes or an iterable stream");
}

function resultFor(objectHash, size) {
  const hex = hashHex(objectHash);
  return {
    object_hash: objectHash,
    object_key: `sha256/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}`,
    size,
  };
}

function hashStream() {
  const digest = createHash("sha256");
  const canonicalDigest = createHash("sha256");
  canonicalDigest.update(Buffer.from("source-canonical\0v1\0", "utf8"));
  let size = 0;
  const transform = new Transform({
    transform(chunk, encoding, callback) {
      const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
      size += value.length;
      digest.update(value);
      canonicalDigest.update(value);
      callback(null, value);
    },
  });
  return {
    transform,
    finish() {
      return { objectHash: `sha256:${digest.digest("hex")}`, canonicalHash: `sha256:${canonicalDigest.digest("hex")}`, size };
    },
  };
}

async function syncFile(path) {
  const handle = await openFile(path, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function syncDirectory(path) {
  let handle;
  try {
    handle = await openFile(path, "r");
    await handle.sync();
  } catch {
    // Directory fsync is not available on every supported platform. The file
    // fsync above remains mandatory; a best-effort directory sync is safe.
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function hashFile(filePath) {
  const digest = createHash("sha256");
  const canonicalDigest = createHash("sha256");
  canonicalDigest.update(Buffer.from("source-canonical\0v1\0", "utf8"));
  let size = 0;
  const stream = createReadStream(filePath, { highWaterMark: 64 * 1024 });
  for await (const chunk of stream) {
    size += chunk.length;
    digest.update(chunk);
    canonicalDigest.update(chunk);
  }
  return { objectHash: `sha256:${digest.digest("hex")}`, canonicalHash: `sha256:${canonicalDigest.digest("hex")}`, size };
}

export function createObjectStore({
  root = paths.workspaceObjects,
  tmpRoot = paths.workspaceTmp,
  randomBytes = defaultRandomBytes,
} = {}) {
  const objectRoot = resolve(root);
  const temporaryRoot = resolve(tmpRoot);

  function objectPath(objectHash) {
    const hex = hashHex(objectHash);
    return resolve(objectRoot, "sha256", hex.slice(0, 2), hex.slice(2, 4), hex);
  }

  async function ensureDirectories(filePath) {
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
    await mkdir(temporaryRoot, { recursive: true, mode: 0o700 });
  }

  async function existingResult(objectHash, filePath) {
    try {
      const file = await stat(filePath);
      if (!file.isFile()) throw new WorkspaceError("OBJECT_CORRUPTED", "Managed object is not a regular file", { status: 500 });
      const actual = await hashFile(filePath);
      if (actual.objectHash !== objectHash) throw new WorkspaceError("OBJECT_CORRUPTED", "Managed object hash verification failed", { status: 500 });
      return { ...resultFor(objectHash, actual.size), canonical_hash: actual.canonicalHash, created: false };
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw error;
    }
  }

  async function put(input, { expectedHash } = {}) {
    if (expectedHash !== undefined) assertObjectHash(expectedHash);
    const hash = hashStream();
    await mkdir(temporaryRoot, { recursive: true, mode: 0o700 });
    const temporaryPath = resolve(temporaryRoot, `object-${randomBytes(16).toString("hex")}.tmp`);
    try {
      await pipeline(asReadable(input), hash.transform, createWriteStream(temporaryPath, { flags: "wx", mode: 0o600 }));
      const finished = hash.finish();
      if (expectedHash && finished.objectHash !== expectedHash) {
        throw new WorkspaceError("OBJECT_HASH_MISMATCH", "Object content does not match the expected hash", { status: 422 });
      }
      const destination = objectPath(finished.objectHash);
      await ensureDirectories(destination);
      const existing = await existingResult(finished.objectHash, destination);
      if (existing) return existing;
      await syncFile(temporaryPath);
      await rename(temporaryPath, destination);
      await syncDirectory(dirname(destination));
      return { ...resultFor(finished.objectHash, finished.size), canonical_hash: finished.canonicalHash, created: true };
    } finally {
      await rm(temporaryPath, { force: true }).catch(() => {});
    }
  }

  async function putBytes(bytes, options) {
    return put(bytes, options);
  }

  async function getStat(objectHash) {
    const value = assertObjectHash(objectHash);
    const filePath = objectPath(value);
    try {
      const file = await stat(filePath);
      if (!file.isFile()) throw new WorkspaceError("OBJECT_CORRUPTED", "Managed object is not a regular file", { status: 500 });
      return resultFor(value, file.size);
    } catch (error) {
      if (error?.code === "ENOENT") throw new WorkspaceError("OBJECT_NOT_FOUND", "Managed object is not available", { status: 404 });
      throw error;
    }
  }

  async function open(objectHash, { start = 0, end } = {}) {
    const value = assertObjectHash(objectHash);
    const descriptor = await getStat(value);
    if (descriptor.size === 0) {
      if (start !== 0 || (end !== undefined && end !== 0)) throw new WorkspaceError("OBJECT_RANGE_INVALID", "Requested object range is invalid", { status: 416 });
      return { ...descriptor, stream: Readable.from([]), start: 0, end: 0, length: 0 };
    }
    const rangeEnd = end === undefined ? descriptor.size - 1 : end;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(rangeEnd) || start < 0 || rangeEnd < start || rangeEnd >= descriptor.size) {
      throw new WorkspaceError("OBJECT_RANGE_INVALID", "Requested object range is invalid", { status: 416 });
    }
    const stream = createReadStream(objectPath(value), { start, end: rangeEnd, highWaterMark: 64 * 1024 });
    return { ...descriptor, stream, start, end: rangeEnd, length: rangeEnd - start + 1 };
  }

  async function verify(objectHash) {
    const value = assertObjectHash(objectHash);
    try {
      const actual = await hashFile(objectPath(value));
      return actual.objectHash === value;
    } catch (error) {
      if (error?.code === "ENOENT") return false;
      throw error;
    }
  }

  /**
   * Staged objects: bytes that were written but never committed.
   *
   * A temp file only outlives `put` if the process died between the write and
   * the rename, so this list is a crash report rather than a normal state. Each
   * entry is hashed on the way out, because a sweeper deciding whether these
   * bytes matter needs the identity and the temp file's random name does not
   * carry one.
   */
  async function listStaged({ older_than_ms = 0, now = Date.now() } = {}) {
    const cutoff = now - older_than_ms;
    const staged = [];
    let entries;
    try {
      entries = await readdir(temporaryRoot, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT") return staged;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".tmp")) continue;
      const stagedPath = resolve(temporaryRoot, entry.name);
      const stats = await stat(stagedPath).catch(() => null);
      if (!stats?.isFile() || stats.mtimeMs > cutoff) continue;
      const actual = await hashFile(stagedPath).catch(() => null);
      if (!actual) continue;
      staged.push({
        staged_path: stagedPath,
        object_hash: actual.objectHash,
        canonical_hash: actual.canonicalHash,
        size: actual.size,
        staged_at: new Date(stats.mtimeMs).toISOString(),
      });
    }
    return staged;
  }

  /**
   * Drop one staged file.
   *
   * Takes a path rather than a hash because that is what the sweep has, and
   * re-checks containment: a path arriving from a caller must not be able to
   * name something outside the temporary root.
   */
  async function discardStaged(stagedPath) {
    const target = resolve(String(stagedPath));
    if (target !== temporaryRoot && !target.startsWith(temporaryRoot + sep)) {
      throw new WorkspaceError("INVALID_OBJECT_PATH", "Staged object path is outside the temporary root", { status: 400 });
    }
    await rm(target, { force: true });
    return true;
  }

  return Object.freeze({
    put,
    putBytes,
    open,
    stat: getStat,
    verify,
    listStaged,
    discardStaged,
    objectKey: (value) => resultFor(value, 0).object_key,
  });
}

export { HASH_PATTERN };
