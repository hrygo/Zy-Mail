import { spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, realpathSync, writeSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);

function unsupported() {
  return Object.assign(new Error('Contained local attachment reading is unavailable on this platform'),
    { code: 'ATTACHMENT_LOCAL_PARSE_UNSUPPORTED' });
}

function componentsOf(value) {
  if (typeof value !== 'string' || !value || value.includes('\0') || isAbsolute(value)
      || /^[A-Za-z]:/.test(value) || value.startsWith('\\')) throw new Error('Invalid attachment path');
  const parts = value.replaceAll('\\', '/').split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) throw new Error('Invalid attachment path');
  return parts;
}

function inside(root, path) {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

// The isolated child has its own cwd. Each chdir pins a directory before its
// physical path is checked, and the final open is relative to that pinned cwd.
// This avoids resolving a parent path again between the check and the read.
function readInChild(request) {
  const { root, dev, ino, path, maxBytes } = request;
  const parts = componentsOf(path);
  if (typeof root !== 'string' || !Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('Invalid request');
  const rootFd = openSync('.', constants.O_RDONLY | constants.O_DIRECTORY);
  let rootStat;
  try { rootStat = fstatSync(rootFd, { bigint: true }); }
  finally { closeSync(rootFd); }
  if (rootStat.dev.toString() !== dev || rootStat.ino.toString() !== ino || process.cwd() !== root)
    throw new Error('Attachment root changed');
  for (const part of parts.slice(0, -1)) {
    process.chdir(part);
    if (!inside(root, process.cwd())) throw new Error('Attachment path outside root');
  }
  const fd = openSync(parts.at(-1), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!inside(root, process.cwd())) throw new Error('Attachment directory moved outside root');
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 1 || stat.size > maxBytes) throw new Error('Attachment size unavailable');
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) throw new Error('Attachment changed during read');
      offset += count;
    }
    if (readSync(fd, Buffer.alloc(1), 0, 1, offset) !== 0) throw new Error('Attachment changed during read');
    if (!inside(root, process.cwd())) throw new Error('Attachment directory moved outside root');
    for (let written = 0; written < bytes.length;) written += writeSync(1, bytes, written, bytes.length - written);
  } finally {
    closeSync(fd);
  }
}

/** Read a bounded snapshot without reopening a checked parent directory by path. */
export function readContainedAttachmentFile(root, path, maxBytes) {
  if (process.platform === 'win32' || !Number.isInteger(constants.O_NOFOLLOW)
      || !Number.isInteger(constants.O_DIRECTORY) || !Number.isInteger(constants.O_NONBLOCK)) throw unsupported();
  componentsOf(path);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('Invalid attachment limit');
  const canonicalRoot = realpathSync(root);
  const rootFd = openSync(canonicalRoot, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(rootFd, { bigint: true });
    const input = JSON.stringify({ root: canonicalRoot, dev: stat.dev.toString(), ino: stat.ino.toString(), path, maxBytes });
    const child = spawnSync(process.execPath, [SELF, '--child'], {
      cwd: canonicalRoot, input, encoding: null, maxBuffer: maxBytes + 65_536, timeout: 20_000,
      env: { NODE_NO_WARNINGS: '1' },
    });
    if (child.error || child.status !== 0 || !Buffer.isBuffer(child.stdout)) throw new Error('Contained attachment unavailable');
    return child.stdout;
  } finally {
    closeSync(rootFd);
  }
}

if (process.argv[1] === SELF && process.argv[2] === '--child') {
  try { readInChild(JSON.parse(readFileSync(0, 'utf8'))); }
  catch { process.exitCode = 1; }
}
