import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, open, readdir, symlink } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { createGunzip } from "node:zlib";
import { unzipSync } from "fflate";
import { matches, positiveInteger, readBoundedFile, requireCondition, SHA256, sha256 } from "./coremail-forge-common.js";

const BLOCK = 512;
const SMALL_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 30_000;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const invalid = "FORGE_ARCHIVE_INVALID";

export function safeMember(value) {
  return typeof value === "string" && Buffer.byteLength(value) <= 512
    && value.split("/").every((part) => part && part !== "." && part !== ".."
      && !/[\x00-\x1f\x7f\\:*?"<>|]|[. ]$/u.test(part)
      && !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:\.|$)/iu.test(part));
}

function memberPath(value, directory = false) {
  if (directory && value === "./") return null;
  const unrooted = value.replace(/^\.\//u, "");
  const path = directory ? unrooted.replace(/\/$/u, "") : unrooted;
  requireCondition(safeMember(path), invalid);
  return path;
}

function validateLinks(names, entries) {
  const links = [];
  for (const [path, entry] of entries) {
    if (!entry.link) continue;
    let parts = posix.dirname(path).split("/").filter((part) => part !== ".");
    let pending = entry.link.split("/");
    let expansions = 0;
    while (pending.length) {
      const [part, ...rest] = pending;
      pending = rest;
      if (!part || part === ".") continue;
      if (part === "..") {
        requireCondition(parts.length > 0, invalid);
        parts.pop();
        continue;
      }
      const resolved = [...parts, part].join("/");
      requireCondition(safeMember(resolved) && names.get(resolved.normalize("NFC").toLowerCase())?.path === resolved, invalid);
      const nextLink = entries.get(resolved)?.link;
      if (nextLink) {
        requireCondition(expansions < 40, invalid);
        expansions += 1;
        pending = [...nextLink.split("/"), ...pending];
      } else {
        parts = [...parts, part];
        requireCondition(!pending.length || names.get(resolved.normalize("NFC").toLowerCase()).directory, invalid);
      }
    }
    requireCondition(parts.length > 0, invalid);
    links.push({ path, target: entry.link, type: names.get(parts.join("/").normalize("NFC").toLowerCase()).directory ? "dir" : "file" });
  }
  return links;
}

function addMember(names, path, directory = false) {
  let prefix = "";
  const parts = path.split("/");
  for (const [index, part] of parts.entries()) {
    prefix = prefix ? `${prefix}/${part}` : part;
    const key = prefix.normalize("NFC").toLowerCase();
    const isDirectory = directory || index < parts.length - 1;
    const known = names.get(key);
    requireCondition(!known || (isDirectory && known.directory && known.path === prefix), invalid);
    if (!known) names.set(key, { path: prefix, directory: isDirectory });
  }
}

function field(buffer) {
  const end = buffer.indexOf(0);
  return utf8.decode(end < 0 ? buffer : buffer.subarray(0, end));
}

function octal(buffer) {
  const value = field(buffer).trim();
  requireCondition(/^[0-7]+$/.test(value), invalid);
  return Number.parseInt(value, 8);
}

function readHeader(header) {
  const sum = header.reduce((result, byte, index) => result + (index >= 148 && index < 156 ? 32 : byte), 0);
  const magic = header.subarray(257, 263).toString("latin1");
  requireCondition(octal(header.subarray(148, 156)) === sum && ["ustar\0", "ustar "].includes(magic), invalid);
  const prefix = magic === "ustar\0" ? field(header.subarray(345, 500)) : "";
  const name = field(header.subarray(0, 100));
  const bytes = octal(header.subarray(124, 136));
  requireCondition(Number.isSafeInteger(bytes), invalid);
  return {
    path: prefix ? `${prefix}/${name}` : name,
    type: header[156] ? String.fromCharCode(header[156]) : "0",
    mode: octal(header.subarray(100, 108)),
    bytes, link: field(header.subarray(157, 257)),
  };
}

function parsePax(data) {
  const changes = {};
  for (let start = 0; start < data.length;) {
    const space = data.indexOf(32, start);
    requireCondition(space > start && space - start < 10, invalid);
    const count = data.subarray(start, space).toString("ascii");
    const end = start + Number(count);
    requireCondition(/^[1-9][0-9]*$/.test(count) && end > space + 2 && end <= data.length && data[end - 1] === 10, invalid);
    const row = utf8.decode(data.subarray(space + 1, end - 1));
    const equals = row.indexOf("=");
    const key = row.slice(0, equals);
    requireCondition(equals > 0 && ["path", "linkpath", "mtime", "atime", "ctime", "uid", "gid",
      "uname", "gname", "charset", "hdrcharset"].includes(key), invalid);
    if (key === "path" || key === "linkpath") {
      requireCondition(!Object.hasOwn(changes, key), invalid);
      changes[key] = row.slice(equals + 1);
    }
    start = end;
  }
  return changes;
}

function reader(stream, expandedLimit, signal) {
  const iterator = stream[Symbol.asyncIterator]();
  let current = Buffer.alloc(0);
  let expanded = 0;
  async function take(count) {
    signal?.throwIfAborted();
    if (!current.length) {
      const next = await iterator.next();
      if (next.done) return null;
      current = next.value;
      expanded += current.length;
      requireCondition(expanded <= expandedLimit, invalid);
    }
    const chunk = current.subarray(0, count);
    current = current.subarray(chunk.length);
    return chunk;
  }
  async function entry(bytes, retainBytes = 0, write) {
    const output = Buffer.alloc(Math.min(bytes, retainBytes));
    const hash = createHash("sha256");
    for (let offset = 0; offset < bytes;) {
      const part = await take(bytes - offset);
      requireCondition(part, invalid);
      hash.update(part);
      if (write) await write(part);
      if (offset < output.length) part.copy(output, offset, 0, output.length - offset);
      offset += part.length;
    }
    return { content: output, sha256: hash.digest("hex") };
  }
  return { take, entry };
}

async function writeRegularEntry(input, record, retainBytes, target, signal) {
  requireCondition(record.mode <= 0o777 && (record.mode & 0o400) !== 0, invalid);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  signal?.throwIfAborted();
  const handle = await open(target, "wx", 0o600);
  try {
    const result = await input.entry(record.bytes, retainBytes, (part) => handle.writeFile(part, { signal }));
    signal?.throwIfAborted();
    if (process.platform !== "win32") await handle.chmod(record.mode);
    const written = await handle.stat();
    requireCondition(written.size === record.bytes
      && (process.platform === "win32" || (written.mode & 0o777) === record.mode), invalid);
    return result;
  } finally {
    await handle.close();
  }
}

export async function readForgeTar(path, {
  compressedLimit = SMALL_ARCHIVE_BYTES, expandedLimit = 160 * 1024 * 1024,
  retain = () => 0, allowLinks = false, expected, extractTo, signal,
} = {}) {
  signal?.throwIfAborted();
  const info = await lstat(path);
  requireCondition(info.isFile() && info.size > 0 && info.size <= compressedLimit, invalid);
  if (expected) {
    requireCondition(positiveInteger(expected.bytes) && info.size === expected.bytes && matches(expected.sha256, SHA256), invalid);
  }
  if (extractTo !== undefined) {
    requireCondition(typeof extractTo === "string" && extractTo.length > 0 && expected, invalid);
    const destination = await lstat(extractTo);
    requireCondition(destination.isDirectory()
      && (process.platform === "win32" || (destination.mode & 0o077) === 0)
      && (await readdir(extractTo)).length === 0, invalid);
  }
  signal?.throwIfAborted();
  const file = createReadStream(path, { signal });
  const tar = createGunzip();
  const compressedHash = expected ? createHash("sha256") : null;
  let compressedBytes = 0;
  if (compressedHash) file.on("data", (chunk) => {
    compressedBytes += chunk.length;
    compressedHash.update(chunk);
    if (compressedBytes > expected.bytes) file.destroy(new Error(invalid));
  });
  file.on("error", (error) => tar.destroy(error)).pipe(tar);
  const names = new Map();
  const entries = new Map();
  const input = reader(tar, expandedLimit, signal);
  let pax = null;
  try {
    for (;;) {
      const header = (await input.entry(BLOCK, BLOCK)).content;
      if (header.every((byte) => byte === 0)) break;
      const record = readHeader(header);
      requireCondition(record.bytes <= expandedLimit, invalid);
      const padded = (BLOCK - record.bytes % BLOCK) % BLOCK;
      if (record.type === "x" || record.type === "L" || record.type === "K") {
        requireCondition(record.bytes > 0 && record.bytes <= 8 * 1024, invalid);
        const data = (await input.entry(record.bytes, record.bytes)).content;
        const overrides = record.type === "x" ? parsePax(data)
          : { [record.type === "L" ? "path" : "linkpath"]: field(data) };
        requireCondition(!pax || Object.keys(overrides).every((key) => !Object.hasOwn(pax, key)), invalid);
        pax = { ...pax, ...overrides };
      } else {
        const directory = record.type === "5";
        const isLink = record.type === "2";
        const name = memberPath(pax?.path ?? record.path, directory);
        const link = pax?.linkpath ?? record.link;
        pax = null;
        requireCondition(record.type === "0" || (directory && record.bytes === 0)
          || (allowLinks && isLink && record.bytes === 0), invalid);
        if (name) addMember(names, name, directory);
        if (directory) {
          if (extractTo && name) await mkdir(join(extractTo, name), { recursive: true, mode: 0o700 });
        } else {
          requireCondition(entries.size < MAX_FILES, invalid);
          if (isLink) {
            const target = posix.normalize(posix.join(posix.dirname(name), link));
            requireCondition(link && !link.startsWith("/") && !link.includes("\\") && safeMember(target), invalid);
            entries.set(name, { link });
          } else {
            const retainBytes = retain(name);
            const checked = extractTo
              ? await writeRegularEntry(input, record, retainBytes, join(extractTo, name), signal)
              : await input.entry(record.bytes, retainBytes);
            entries.set(name, { bytes: record.bytes, mode: record.mode, ...checked });
          }
        }
      }
      requireCondition((await input.entry(padded, padded)).content.every((byte) => byte === 0), invalid);
    }
    requireCondition(!pax && (await input.entry(BLOCK, BLOCK)).content.every((byte) => byte === 0), invalid);
    for (let trailing = await input.take(BLOCK); trailing; trailing = await input.take(BLOCK)) {
      requireCondition(trailing.every((byte) => byte === 0), invalid);
    }
    const links = allowLinks ? validateLinks(names, entries) : [];
    if (compressedHash) {
      requireCondition(compressedBytes === expected.bytes && compressedHash.digest("hex") === expected.sha256, invalid);
    }
    if (extractTo) {
      for (const { path: name, target, type } of links) {
        signal?.throwIfAborted();
        const destination = join(extractTo, name);
        await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
        await symlink(target, destination, type);
      }
    }
    signal?.throwIfAborted();
    return entries;
  } finally {
    file.destroy();
    tar.destroy();
  }
}

export async function readForgeZip(path, retain, expected) {
  const data = await readBoundedFile(path, SMALL_ARCHIVE_BYTES);
  requireCondition(!expected || (data.length === expected.bytes && sha256(data) === expected.sha256), invalid);
  const entries = new Map();
  const names = new Map();
  let expanded = 0;
  const files = unzipSync(data, { filter({ name, originalSize }) {
    const directory = name.endsWith("/");
    const relative = memberPath(name, directory);
    if (relative) addMember(names, relative, directory);
    expanded += originalSize;
    requireCondition(names.size < MAX_FILES && expanded <= 160 * 1024 * 1024, invalid);
    if (!directory) entries.set(name, originalSize);
    return !directory;
  } });
  return new Map([...entries].map(([name, expectedBytes]) => {
    const content = Buffer.from(files[name]);
    requireCondition(expectedBytes === content.length, invalid);
    return [memberPath(name), { bytes: content.length, sha256: sha256(content), content: content.subarray(0, retain(name)) }];
  }));
}
