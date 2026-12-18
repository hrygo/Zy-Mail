import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { createDatabase } from '../src/db/driver.js';

const root = resolve(import.meta.dirname, '..');
function query(home, args) {
  const result = spawnSync(process.execPath, [join(root, 'bin/zy-mail.js'), 'query', ...args, '--agent-json'], {
    cwd: root, encoding: 'utf8', env: { ...process.env, HOME: join(home, 'host'), ZYMAIL_HOME: home },
  });
  assert.equal(result.status, 1, result.stderr);
  return JSON.parse(result.stdout);
}

test('invalid queries fail before opening an uninitialized database', () => {
  const home = mkdtempSync(join(tmpdir(), 'zymail-query-errors-'));
  try {
    for (const args of [['stats', '--bad'], ['search', '--limit', '0'], ['show'], ['thread', 'no'], ['related', '0'], ['actions', '--status', 'bad'], ['senders', '--unknown'], ['contacts', '--all', '--limit', '3']]) {
      const result = query(home, args);
      assert.equal(result.code, 'INVALID_ARGUMENT', args.join(' '));
      assert.equal(result.data.error, 'INVALID_ARGUMENT');
      assert.equal(result.side_effects.local_read, false);
      assert.equal(result.side_effects.remote_read, false);
    }
    assert.equal(existsSync(join(home, 'data', 'mail.db')), false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('missing mailbox reports its precise code and a real diagnostic command', () => {
  const home = mkdtempSync(join(tmpdir(), 'zymail-query-empty-'));
  try {
    for (const args of [['search'], ['delivery', 'req_aaaaaaaaaaaaaaaaaaaaaaaaaa']]) {
      const result = query(home, args);
      assert.equal(result.code, 'DB_NOT_INITIALIZED');
      assert.equal(result.data.error, 'DB_NOT_INITIALIZED');
      assert.match(result.message, /zy-mail doctor/);
      assert.doesNotMatch(result.message, /zy-mail sync/);
    }
    assert.equal(existsSync(join(home, 'data', 'mail.db')), false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('an existing empty SQLite database reports DB_NOT_INITIALIZED without migration', () => {
  const home = mkdtempSync(join(tmpdir(), 'zymail-query-empty-db-'));
  try {
    mkdirSync(join(home, 'data'));
    const dbPath = join(home, 'data', 'mail.db');
    createDatabase(dbPath).close();
    const result = query(home, ['search']);
    assert.equal(result.code, 'DB_NOT_INITIALIZED');
    assert.equal(result.data.error, 'DB_NOT_INITIALIZED');
    assert.match(result.message, /zy-mail doctor/);
    const db = createDatabase(dbPath, { readonly: true });
    try {
      assert.equal(db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type = 'table'").get().count, 0);
    } finally { db.close(); }
  } finally { rmSync(home, { recursive: true, force: true }); }
});
