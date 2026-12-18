import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '..');
function call(home, args) {
  const run = spawnSync(process.execPath, [join(root, 'bin/zy-mail.js'), 'attachment', ...args, '--agent-json'], {
    cwd: root, encoding: 'utf8', env: { ...process.env, HOME: join(home, 'host'), ZYMAIL_HOME: join(home, 'zymail') },
  });
  return { run, receipt: JSON.parse(run.stdout) };
}

test('invalid registration selectors fail before creating a database', () => {
  const home = mkdtempSync(join(tmpdir(), 'zymail-register-invalid-'));
  try {
    const cases = [
      ['unknown'], ['register'], ['register', '0'], ['register', '-1'], ['register', '1oops'],
      ['register', '1', '2'], ['register', '--id', '1', '--id', '2'],
      ['register', '1', '--id', '1'], ['register', '--email', '1', '--all'],
      ['register', '--all', '--all'], ['register', '--id', '1', '--unknown'],
      ['--all', '--all'], ['register', '--email', '0'],
    ];
    for (const args of cases) {
      const { run, receipt } = call(home, args);
      assert.equal(run.status, 1, args.join(' '));
      assert.notEqual(receipt.code, 'COMMAND_FAILED', args.join(' '));
      assert.equal(receipt.status, 'failed');
      assert.equal(receipt.side_effects.local_write, false);
      assert.equal(receipt.side_effects.remote_write, false);
      assert.equal(existsSync(join(home, 'zymail', 'data', 'mail.db')), false, args.join(' '));
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('invalid repair selectors fail before creating a database', () => {
  const home = mkdtempSync(join(tmpdir(), 'zymail-repair-invalid-'));
  try {
    for (const args of [['repair'], ['repair', '1'], ['repair', '--id', '0'], ['repair', '--id', '1', '--id', '2'], ['repair', '--unknown']]) {
      const { run, receipt } = call(home, args);
      assert.equal(run.status, 1, args.join(' '));
      assert.equal(receipt.status, 'failed');
      assert.equal(receipt.code, 'ATTACHMENT_REPAIR_INPUT_INVALID');
      assert.equal(receipt.side_effects.local_write, false);
      assert.equal(existsSync(join(home, 'zymail', 'data', 'mail.db')), false, args.join(' '));
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('positional ID registers the same attachment idempotently as --id', () => {
  const home = mkdtempSync(join(tmpdir(), 'zymail-register-valid-'));
  try {
    const zymail = join(home, 'zymail');
    mkdirSync(join(zymail, 'data', 'attachments', 'email-1'), { recursive: true });
    writeFileSync(join(zymail, 'data', 'attachments', 'email-1', 'a.txt'), 'fixture bytes');
    const script = `import { getDb, initSchema, closeDb } from './src/db/index.js';
const db = getDb(); initSchema(db);
db.prepare("INSERT INTO emails (id, message_id, subject, from_addr, date, direction) VALUES (1, 'fixture@example.invalid', 'fixture', 'a@example.invalid', '2026-09-01', 'inbound')").run();
db.prepare("INSERT INTO attachments (id, email_id, filename, mime_type, size, parsed_path) VALUES (21, 1, 'a.txt', 'text/plain', 13, 'email-1/a.txt')").run(); closeDb();`;
    const seed = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root, encoding: 'utf8', env: { ...process.env, HOME: join(home, 'host'), ZYMAIL_HOME: zymail } });
    assert.equal(seed.status, 0, seed.stderr);
    const first = call(home, ['register', '21']);
    assert.equal(first.run.status, 0, first.run.stderr);
    assert.equal(first.receipt.data.registered[0].attachment_id, 21);
    assert.equal(first.receipt.data.registered[0].already_registered, false);
    const second = call(home, ['register', '--id', '21']);
    assert.equal(second.run.status, 0, second.run.stderr);
    assert.equal(second.receipt.data.registered[0].resource_id, first.receipt.data.registered[0].resource_id);
    assert.equal(second.receipt.data.registered[0].already_registered, true);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
