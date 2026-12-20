import { readSync } from "node:fs";

const DEFAULT_CHUNK_BYTES = 64 * 1024;

export class StdinInputTooLargeError extends Error {
  constructor() {
    super("standard input exceeds the size limit");
    this.name = "StdinInputTooLargeError";
    this.code = "INPUT_TOO_LARGE";
  }
}

/** Read a non-TTY stdin stream without buffering more than the caller's limit. */
export function readStdinBytesSync(maxBytes, { chunkBytes = DEFAULT_CHUNK_BYTES } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new TypeError("maxBytes must be a positive safe integer");
  }
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 1) {
    throw new TypeError("chunkBytes must be a positive safe integer");
  }

  const buffer = Buffer.allocUnsafe(Math.min(chunkBytes, maxBytes + 1));
  const chunks = [];
  let total = 0;
  while (true) {
    const bytesRead = readSync(0, buffer, 0, buffer.length, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) throw new StdinInputTooLargeError();
    chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
  }
  return Buffer.concat(chunks, total);
}
