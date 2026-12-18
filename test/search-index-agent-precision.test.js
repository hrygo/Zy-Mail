import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '..');
function run(home, args) {
  const result = spawnSync(process.execPath, [join(root, 'bin/zy-mail.js'), 'search-index', ...args, '--agent-json'], {
    cwd: root, encoding: 'utf8', env: { ...process.env, HOME: join(home, 'host'), ZYMAIL_HOME: join(home, 'zymail'), TMPDIR: home },
  });
  return { result, payload: JSON.parse(result.stdout) };
}

test('missing database returns its error without creating one', () => {
  const home = mkdtempSync(join(tmpdir(), 'zymail-index-empty-'));
  try {
    for (const args of [['status'], ['status', '--verify']]) {
      const { result, payload } = run(home, args);
      assert.equal(result.status, 1);
      assert.equal(payload.code, 'DB_NOT_INITIALIZED');
      assert.equal(payload.side_effects.local_write, false);
      assert.equal(existsSync(join(home, 'zymail', 'data', 'mail.db')), false);
    }
    const invalid = run(home, ['rebuild', '--unknown']);
    assert.equal(invalid.result.status, 1);
    assert.equal(invalid.payload.code, 'INVALID_ARGUMENT');
    assert.equal(invalid.payload.side_effects.local_write, false);
    assert.equal(existsSync(join(home, 'zymail', 'data', 'mail.db')), false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('an empty existing database is not migrated by status', () => {
  const home = mkdtempSync(join(tmpdir(), 'zymail-index-empty-db-'));
  try {
    const zymail = join(home, 'zymail');
    mkdirSync(join(zymail, 'data'), { recursive: true });
    const dbPath = join(zymail, 'data', 'mail.db');
    const seed = spawnSync(process.execPath, ['--input-type=module', '-e', `import { DatabaseSync } from 'node:sqlite'; new DatabaseSync(process.argv[1]).close();`, dbPath], {
      cwd: root, encoding: 'utf8', env: { ...process.env, HOME: join(home, 'host'), ZYMAIL_HOME: zymail },
    });
    assert.equal(seed.status, 0, seed.stderr);
    const digest = () => createHash('sha256').update(readFileSync(dbPath)).digest('hex');
    const before = digest();
    const { result, payload } = run(home, ['status']);
    assert.equal(result.status, 1);
    assert.equal(payload.code, 'DB_NOT_INITIALIZED');
    assert.equal(payload.side_effects.local_write, false);
    assert.equal(digest(), before);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('status returns data and verification reports its writable integrity check', () => {
  const home = mkdtempSync(join(tmpdir(), 'zymail-index-fixture-'));
  try {
    const rebuilt = run(home, ['rebuild']);
    assert.equal(rebuilt.result.status, 0);
    assert.equal(rebuilt.payload.data.ready, true);
    assert.equal(rebuilt.payload.side_effects.local_write, true);
    const plain = run(home, ['status']);
    assert.equal(plain.payload.data.ready, true);
    assert.equal(plain.payload.side_effects.local_read, true);
    assert.equal(plain.payload.side_effects.local_write, false);
    const verified = run(home, ['status', '--verify']);
    assert.equal(verified.result.status, 0);
    assert.equal(verified.payload.data.integrity.ok, true);
    assert.equal(verified.payload.side_effects.local_write, true);
    const disabled = run(home, ['disable']);
    assert.equal(disabled.result.status, 0);
    assert.equal(disabled.payload.data.status, 'disabled');
    assert.equal(disabled.payload.side_effects.local_write, true);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
