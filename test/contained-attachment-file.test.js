import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readContainedAttachmentFile } from '../src/services/contained-attachment-file.js';

test('contained attachment reader opens a nested regular file with an exact byte limit', t => {
  const base = mkdtempSync(join(tmpdir(), 'zymail-contained-file-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'attachments');
  mkdirSync(join(root, 'folder'), { recursive: true });
  writeFileSync(join(root, 'folder', 'data.xlsx'), 'PK-test');
  if (process.platform === 'win32') {
    assert.throws(() => readContainedAttachmentFile(root, 'folder/data.xlsx', 16),
      error => error.code === 'ATTACHMENT_LOCAL_PARSE_UNSUPPORTED');
    return;
  }
  assert.equal(readContainedAttachmentFile(root, 'folder/data.xlsx', 7).toString(), 'PK-test');
  assert.throws(() => readContainedAttachmentFile(root, 'folder/data.xlsx', 6));
  assert.throws(() => readContainedAttachmentFile(root, '../data.xlsx', 16));
});

test('contained attachment reader rejects symlinks that resolve outside its root', { skip: process.platform === 'win32' }, t => {
  const base = mkdtempSync(join(tmpdir(), 'zymail-contained-links-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'attachments');
  const outside = join(base, 'outside');
  mkdirSync(root);
  mkdirSync(outside);
  writeFileSync(join(outside, 'data.xlsx'), 'PK-test');
  symlinkSync(outside, join(root, 'folder'));
  assert.throws(() => readContainedAttachmentFile(root, 'folder/data.xlsx', 16));
  symlinkSync(join(outside, 'data.xlsx'), join(root, 'data.xlsx'));
  assert.throws(() => readContainedAttachmentFile(root, 'data.xlsx', 16));
});

test('contained attachment reader rejects a named pipe without waiting for a writer', { skip: process.platform === 'win32' }, t => {
  const root = mkdtempSync(join(tmpdir(), 'zymail-contained-pipe-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('mkfifo', [join(root, 'pipe')]);
  const started = Date.now();
  assert.throws(() => readContainedAttachmentFile(root, 'pipe', 16));
  assert.ok(Date.now() - started < 5_000);
});
