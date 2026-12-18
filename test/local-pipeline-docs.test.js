import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (relativePath) => readFileSync(resolve(root, relativePath), 'utf8');

test('public docs describe local cursor-driven patrol and daily pipelines', () => {
  const architecture = read('docs/ARCHITECTURE.md');
  const userGuide = read('docs/USER_GUIDE.md');

  assert.match(architecture, /pipeline_cursors/);
  assert.match(architecture, /MAX\(emails\.id\)/);
  assert.match(architecture, /40 封入站邮件/);
  assert.match(architecture, /next_batch_action/);
  assert.match(architecture, /committed_index/);
  assert.match(architecture, /--fetch/);
  assert.match(userGuide, /daily_notes_dir/);
  assert.match(userGuide, /上一次游标/);
  assert.doesNotMatch(userGuide, /日报默认[^\n]*未读/);
});

test('changelog records the local cursor migration and baseline semantics', () => {
  const changelog = read('CHANGELOG.md');

  assert.match(changelog, /本地 SQLite 游标/);
  assert.match(changelog, /当前最大邮件 index/);
});
