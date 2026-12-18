import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, open, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { addAbortSignal, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";

import { encodeUstarFileHeader } from "../install/offline.js";

export const MAX_UPDATE_ARCHIVE_BYTES = 200 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 400 * 1024 * 1024;
const MAX_FILES = 30_000;
const BLOCK = 512;
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])$/i;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function invalid(message) {
  return Object.assign(new Error(`UPDATE_ARCHIVE_INVALID: ${message}`), { code: "UPDATE_ARCHIVE_INVALID" });
}

function registerPath(path, seen) {
  if (typeof path !== "string" || Buffer.byteLength(path, "utf8") > 256) throw invalid("archive path is invalid");
  const parts = path.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || /[\x00-\x1f\x7f\\:*?"<>|]/u.test(part)
    || /[. ]$/u.test(part) || WINDOWS_DEVICE.test(part.split(".", 1)[0].trimEnd())
    || Buffer.byteLength(part, "utf8") > 255
    || !part.isWellFormed())) {
    throw invalid("unsafe archive path");
  }
  let prefix = "";
  for (const [i, part] of parts.entries()) {
    prefix = prefix ? `${prefix}/${part}` : part;
    const key = prefix.normalize("NFC").toLowerCase();
    const isFile = i === parts.length - 1;
    const previous = seen.get(key);
    if (previous && (previous.path !== prefix || previous.isFile || isFile)) throw invalid("colliding archive paths");
    if (!previous) seen.set(key, { path: prefix, isFile });
  }
}

function isZero(buffer) {
  return buffer.every((byte) => byte === 0);
}

function octal(buffer) {
  const text = buffer.toString("latin1").replace(/[\0 ]+$/u, "").trimStart();
  if (!/^[0-7]+$/u.test(text)) throw invalid("invalid tar number");
  return Number.parseInt(text, 8);
}

function nameField(buffer) {
  const index = buffer.indexOf(0);
  if (index === -1) return utf8.decode(buffer);
  if (!isZero(buffer.subarray(index))) throw invalid("invalid tar path padding");
  return utf8.decode(buffer.subarray(0, index));
}

function readHeader(header) {
  if (header.subarray(257, 265).toString("latin1") !== "ustar\x0000"
    || header[156] !== 0x30 || !isZero(header.subarray(157, 257))) {
    throw invalid("archive requires regular ustar files");
  }
  const checksum = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
  if (checksum !== octal(header.subarray(148, 156))) throw invalid("tar header checksum mismatch");
  const prefix = nameField(header.subarray(345, 500));
  const name = nameField(header.subarray(0, 100));
  const mode = octal(header.subarray(100, 108));
  if (!name || mode > 0o777 || !(mode & 0o400)) throw invalid("invalid archive mode or name");
  return { path: prefix ? `${prefix}/${name}` : name, mode, bytes: octal(header.subarray(124, 136)) };
}

const padding = (bytes) => (BLOCK - bytes % BLOCK) % BLOCK;

function tarReader(stream, maxExpandedBytes) {
  const input = stream[Symbol.asyncIterator]();
  let buffered = Buffer.alloc(0);
  let expandedBytes = 0;
  async function take(max) {
    while (!buffered.length) {
      const next = await input.next();
      if (next.done) return null;
      buffered = next.value;
      expandedBytes += buffered.length;
      if (expandedBytes > maxExpandedBytes) throw invalid("archive exceeds the expanded size limit");
    }
    const value = buffered.subarray(0, max);
    buffered = buffered.subarray(value.length);
    return value;
  }
  async function readExact(size) {
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const bytes = await take(size - offset);
      if (!bytes) throw invalid("archive is truncated");
      offset += bytes.copy(buffer, offset);
    }
    return buffer;
  }
  return { take, readExact };
}

/**
 * Online bundles use a regular-file-only subset of ustar. A fresh destination
 * and exclusive writes keep a failed archive out of the install handoff.
 */
export async function extractUpdateArchive(archive, destination, {
  allowPaths, maxArchiveBytes = MAX_UPDATE_ARCHIVE_BYTES, maxExpandedBytes = MAX_EXPANDED_BYTES, signal,
} = {}) {
  const source = await lstat(archive);
  if (!source.isFile() || source.size > maxArchiveBytes) throw invalid("archive is not a bounded regular file");
  await mkdir(destination, { mode: 0o700 });
  const fileStream = createReadStream(archive);
  const tar = createGunzip();
  if (signal) {
    addAbortSignal(signal, fileStream);
    addAbortSignal(signal, tar);
  }
  fileStream.on("error", (error) => tar.destroy(error)).pipe(tar);
  try {
    const entries = new Map();
    const names = new Map();
    const reader = tarReader(tar, maxExpandedBytes);
    for (let header = await reader.readExact(BLOCK); !isZero(header); header = await reader.readExact(BLOCK)) {
      const entry = readHeader(header);
      registerPath(entry.path, names);
      if (entries.size >= MAX_FILES || (allowPaths && !allowPaths.has(entry.path))) throw invalid("undeclared archive entry");
      const target = join(destination, entry.path);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      const output = await open(target, "wx", 0o600);
      try {
        let remaining = entry.bytes;
        while (remaining > 0) {
          const bytes = await reader.take(remaining);
          if (!bytes) throw invalid("archive is truncated");
          await output.writeFile(bytes);
          remaining -= bytes.length;
        }
        if (process.platform !== "win32") await output.chmod(entry.mode);
      } finally {
        await output.close();
      }
      if (!isZero(await reader.readExact(padding(entry.bytes)))) throw invalid("invalid tar entry padding");
      entries.set(entry.path, entry);
    }
    if (!isZero(await reader.readExact(BLOCK))) throw invalid("invalid tar terminator");
    for (let bytes = await reader.take(BLOCK); bytes; bytes = await reader.take(BLOCK)) {
      if (!isZero(bytes)) throw invalid("archive contains data after the terminator");
    }
    if (allowPaths && entries.size !== allowPaths.size) throw invalid("archive is missing a required entry");
    return entries;
  } catch (error) {
    await rm(destination, { recursive: true, force: true });
    if (error?.code === "UPDATE_ARCHIVE_INVALID" || signal?.aborted) throw error;
    throw invalid("archive could not be extracted");
  } finally {
    fileStream.destroy();
    tar.destroy();
  }
}

/** Produce the same restricted format without loading all file data at once. */
export async function writeUpdateArchive(archive, files, { signal } = {}) {
  if (!Array.isArray(files) || files.length === 0 || files.length > MAX_FILES) throw invalid("invalid file count");
  const names = new Map();
  const checked = [];
  let expandedBytes = BLOCK * 2;
  for (const entry of files) {
    registerPath(entry.path, names);
    const file = entry.file ? await lstat(entry.file) : null;
    if (file ? !file.isFile() || entry.content !== undefined : !Buffer.isBuffer(entry.content)) {
      throw invalid("archive can only contain regular files");
    }
    const bytes = file ? file.size : entry.content.length;
    const mode = entry.mode ?? (file ? file.mode & 0o777 : 0o644);
    if (!Number.isInteger(mode) || mode < 0 || mode > 0o777 || !(mode & 0o400)) throw invalid("invalid archive file mode");
    expandedBytes += BLOCK + bytes + padding(bytes);
    if (expandedBytes > MAX_EXPANDED_BYTES) throw invalid("archive exceeds the expanded size limit");
    let header;
    try { header = encodeUstarFileHeader({ path: entry.path, bytes, mode }); }
    catch { throw invalid("archive path does not fit ustar"); }
    checked.push({ ...entry, bytes, header });
  }
  async function* body() {
    for (const entry of checked) {
      signal?.throwIfAborted();
      yield entry.header;
      if (entry.file) {
        let bytes = 0;
        for await (const chunk of createReadStream(entry.file, { signal })) {
          bytes += chunk.length;
          if (bytes > entry.bytes) throw invalid("archive input changed");
          yield chunk;
        }
        if (bytes !== entry.bytes) throw invalid("archive input changed");
      } else {
        yield entry.content;
      }
      yield Buffer.alloc(padding(entry.bytes));
    }
    yield Buffer.alloc(BLOCK * 2);
  }
  let output;
  try {
    output = await open(archive, "wx", 0o600);
    await pipeline(Readable.from(body()), createGzip(), createWriteStream(archive, { fd: output.fd, autoClose: false }), { signal });
    await output.close();
    if ((await lstat(archive)).size > MAX_UPDATE_ARCHIVE_BYTES) throw invalid("archive exceeds the compressed size limit");
  } catch (error) {
    if (output) {
      await output.close().catch(() => {});
      await rm(archive, { force: true });
    }
    throw error;
  }
}
