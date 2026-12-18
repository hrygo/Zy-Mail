import { open } from "node:fs/promises";
import { Unzip, UnzipInflate, unzipSync, zipSync } from "fflate";

const MIB = 1024 * 1024;
export const MAX_OFFICE_COMPRESSED_BYTES = 25 * MIB;
const MAX_ENTRY_COUNT = 1000;
const MAX_ENTRY_BYTES = 8 * MIB;
const MAX_XLSX_ENTRY_BYTES = 32 * MIB;
const MAX_EXPANDED_BYTES = 64 * MIB;
const ZIP_CHUNK_BYTES = 4 * 1024;
const SUPPORTED_COMPRESSION = new Set([0, 8]);

class OfficeZipError extends Error {}

function fail(message) {
  throw new OfficeZipError(`Office ZIP ${message}`);
}

function assertEntrySupported(entry, maxEntryBytes) {
  if (!SUPPORTED_COMPRESSION.has(entry.compression)) {
    fail(`unsupported compression method ${entry.compression}: ${entry.name}`);
  }
  if (!Number.isSafeInteger(entry.originalSize) || entry.originalSize < 0) {
    fail("archive is malformed or unsupported");
  }
  if (entry.originalSize > maxEntryBytes) {
    fail(`entry expanded size exceeds ${maxEntryBytes / MIB} MiB: ${entry.name}`);
  }
}

function inspectArchive(buffer, maxEntryBytes) {
  let expandedBytes = 0;
  const entries = new Map();
  unzipSync(buffer, {
    filter(entry) {
      if (entries.size >= MAX_ENTRY_COUNT) fail("entry count exceeds 1000");
      assertEntrySupported(entry, maxEntryBytes);
      expandedBytes += entry.originalSize;
      if (!Number.isSafeInteger(expandedBytes) || expandedBytes > MAX_EXPANDED_BYTES) {
        fail("aggregate expanded size exceeds 64 MiB");
      }
      if (entries.has(entry.name)) fail("archive contains duplicate entry names");
      if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > buffer.length) {
        fail("archive is malformed or unsupported");
      }
      entries.set(entry.name, entry);
      return false;
    },
  });
  return entries;
}

function runArchiveOperation(operation) {
  try {
    return operation();
  } catch (error) {
    if (error instanceof OfficeZipError) throw error;
    throw new OfficeZipError("Office ZIP archive is malformed or unsupported", { cause: error });
  }
}

async function readOfficeZip(source) {
  if (source instanceof Uint8Array) {
    if (source.byteLength > MAX_OFFICE_COMPRESSED_BYTES) fail("compressed file size exceeds 25 MiB");
    return source;
  }

  const file = await open(source, "r");
  try {
    const { size } = await file.stat();
    if (size > MAX_OFFICE_COMPRESSED_BYTES) fail("compressed file size exceeds 25 MiB");
    const chunks = [];
    let bytes = 0;
    while (true) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, MAX_OFFICE_COMPRESSED_BYTES + 1 - bytes));
      const { bytesRead } = await file.read(chunk, 0, chunk.length, null);
      if (!bytesRead) break;
      bytes += bytesRead;
      if (bytes > MAX_OFFICE_COMPRESSED_BYTES) fail("compressed file size exceeds 25 MiB");
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, bytes);
  } finally {
    await file.close();
  }
}

function scanOfficeZip(buffer, maxEntryBytes, visitEntry) {
  const expected = inspectArchive(buffer, maxEntryBytes);
  const seen = new Set();
  const unzip = new Unzip((entry) => {
    const declared = expected.get(entry.name);
    if (!declared || seen.has(entry.name) || declared.compression !== entry.compression
      || (entry.size !== undefined && entry.size !== declared.size)
      || (entry.originalSize !== undefined && entry.originalSize !== declared.originalSize)) {
      fail("entry metadata mismatch or malformed archive");
    }
    seen.add(entry.name);
    visitEntry(entry, declared);
  });
  unzip.register(UnzipInflate);
  for (let offset = 0; offset < buffer.length; offset += ZIP_CHUNK_BYTES) {
    const end = Math.min(offset + ZIP_CHUNK_BYTES, buffer.length);
    unzip.push(buffer.subarray(offset, end), end === buffer.length);
  }
  if (seen.size !== expected.size) fail("archive is malformed or unsupported");
}

function createEntryInflater(maxEntryBytes) {
  let actualExpanded = 0;
  return function inflate(entry, declared, complete) {
    if (declared.originalSize > maxEntryBytes) {
      fail(`entry expanded size exceeds ${maxEntryBytes / MIB} MiB: ${entry.name}`);
    }
    const chunks = [];
    let actualSize = 0;
    entry.ondata = (error, chunk, final) => {
      if (error) throw error;
      actualSize += chunk.length;
      actualExpanded += chunk.length;
      if (actualSize > declared.originalSize || actualSize > maxEntryBytes
        || actualExpanded > MAX_EXPANDED_BYTES) {
        fail("entry expanded size exceeds its declared size or resource limit");
      }
      chunks.push(chunk);
      if (final) {
        if (actualSize !== declared.originalSize) fail("entry expanded size does not match its declared size");
        complete(Buffer.concat(chunks, actualSize));
      }
    };
    entry.start();
  };
}

/** Check local and central headers and expand only selected parts. */
export async function inflateOfficeZipEntries(source, shouldInflate, { maxEntryBytes = MAX_ENTRY_BYTES } = {}) {
  const buffer = await readOfficeZip(source);
  return runArchiveOperation(() => {
    const files = Object.create(null);
    const inflate = createEntryInflater(maxEntryBytes);
    let expectedFiles = 0;
    scanOfficeZip(buffer, maxEntryBytes, (entry, declared) => {
      if (!shouldInflate(entry.name)) return;
      expectedFiles += 1;
      inflate(entry, declared, (file) => { files[entry.name] = file; });
    });
    if (Object.keys(files).length !== expectedFiles) fail("archive is malformed or unsupported");
    return files;
  });
}

/** Expose bounded reads for a parser that selects parts by OPC relationships. */
export async function openOfficeZipForReading(source) {
  const buffer = await readOfficeZip(source);
  const entries = new Map();
  // Check the whole archive's declared total. Apply the smaller per-part
  // limit only when the parser needs the part's expanded bytes.
  runArchiveOperation(() => scanOfficeZip(buffer, MAX_EXPANDED_BYTES, (entry, declared) => {
    if (!entry.name.endsWith("/")) entries.set(entry.name, { entry, declared, bytes: null });
  }));
  const inflate = createEntryInflater(MAX_ENTRY_BYTES);
  return {
    exists: (name) => entries.has(name),
    async read(name, encoding) {
      const part = entries.get(name);
      if (!part) fail("archive part is missing");
      if (part.bytes === null) {
        runArchiveOperation(() => inflate(part.entry, part.declared, (bytes) => { part.bytes = bytes; }));
        if (part.bytes === null) fail("archive is malformed or unsupported");
      }
      return encoding ? new TextDecoder(encoding).decode(part.bytes) : part.bytes;
    },
  };
}

export async function rebuildOfficeZip(source, shouldInflate, limits) {
  const files = await inflateOfficeZipEntries(source, shouldInflate, limits);
  // Store the checked parts without recompressing them. The result is
  // bounded by the checked 64 MiB aggregate plus ZIP metadata.
  return runArchiveOperation(() => Buffer.from(zipSync(files, { level: 0 })));
}

export function preflightXlsxZip(source) {
  return rebuildOfficeZip(source, (name) => name.endsWith(".xml") || name.endsWith(".xml.rels"), {
    maxEntryBytes: MAX_XLSX_ENTRY_BYTES,
  });
}
