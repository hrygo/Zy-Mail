import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'zymail-pipeline-readonly-'));
  const env = { ...process.env, HOME: home, ZYMAIL_HOME: home, NO_COLOR: '1' };
  return { home, env, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}
function run(f, args, input) {
  const result = spawnSync(process.execPath, ['bin/zy-mail.js', 'pipeline', ...args, '--agent-json'], {
    env: f.env, input, encoding: 'utf8',
  });
  return { ...result, envelope: JSON.parse(result.stdout) };
}

test('read-only pipeline operations never initialize a missing mailbox', () => {
  const f = fixture();
  try {
    const cases = [
      { args: ['timeline', '--run-id', 'test-run'] },
      { args: ['verify', '--run-id', 'test-run'] },
      { args: ['analysis-read', '--input', '-'], input: JSON.stringify({ run_id: 'test-run', report_date: '2026-08-27' }) },
      { args: ['context-read', '--input', '-'], input: JSON.stringify({ run_id: 'test-run', section: 'tasks' }) },
      { args: ['evidence-read', '--input', '-'], input: JSON.stringify({ run_id: 'test-run', message_id: 'test-message' }) },
    ];
    for (const { args, input } of cases) {
      const result = run(f, args, input);
      assert.equal(result.envelope.code, 'DB_NOT_INITIALIZED', JSON.stringify(result.envelope));
      assert.equal(result.envelope.side_effects.local_write, false);
      assert.equal(existsSync(join(f.home, 'data', 'mail.db')), false);
    }
  } finally { f.cleanup(); }
});

test('phase timeline and verify reject malformed arguments before database access', () => {
  const f = fixture();
  try {
    for (const args of [
      ['phase', '--run-id', 'x', '--event', 'analysis_started', '--bogus'],
      ['phase', '--run-id', 'x', '--event', 'analysis_started', '--input-count', '-1'],
      ['phase', '--run-id', 'x', '--event', 'analysis_started', '--event', 'analysis_completed'],
      ['phase', '--run-id', 'x', '--event'],
      ['timeline', '--run-id', 'x', '--run-id', 'y'],
      ['timeline', '--run-id', 'x', '--require-deploy'],
      ['verify', '--run-id', 'x', '--require-deploy', '--require-deploy'],
      ['verify', '--run-id', 'x', '--event', 'analysis_started'],
    ]) {
      const result = run(f, args);
      assert.equal(result.envelope.code, 'INVALID_ARGUMENT', `${args.join(' ')}: ${result.stdout}`);
      assert.equal(result.envelope.side_effects.local_write, false);
      assert.equal(existsSync(join(f.home, 'data', 'mail.db')), false);
    }
  } finally { f.cleanup(); }
});

test('write paths report possible writes only after input validation', () => {
  const f = fixture();
  try {
    const malformed = run(f, ['analysis-submit', '--input', '-'], '{}');
    assert.equal(malformed.envelope.code, 'INVALID_ARGUMENT');
    assert.equal(malformed.envelope.side_effects.local_write, false);
    assert.equal(existsSync(join(f.home, 'data', 'mail.db')), false);
    const phase = run(f, ['phase', '--run-id', 'missing', '--event', 'analysis_started']);
    assert.equal(phase.envelope.status, 'failed');
    assert.equal(phase.envelope.side_effects.local_write, true);
    assert.equal(phase.envelope.retryable, false);
  } finally { f.cleanup(); }
});

test('analysis input diagnostics omit rejected values and property names', () => {
  const f = fixture();
  try {
    const result = run(f, ['analysis-submit', '--input', '-'], JSON.stringify({
      run_id: 'test-run', semantic: {
        summary: 'Synthetic', connections: [], actions: [], knowledge_proposals: [],
        context_fingerprint: 'synthetic', messages: [{
          mail_index: 1, facts: [], interpretation: 'Synthetic', action_state: 'private-value',
          knowledge_assessment: { decision: 'not_reusable', reason: 'Synthetic' },
          'private-property': 'private-content',
        }],
      },
    }));
    assert.equal(result.envelope.code, 'INVALID_ARGUMENT');
    assert.equal(result.envelope.side_effects.local_write, false);
    assert.deepEqual(result.envelope.data.validation_issues, [
      { path: '/semantic/messages/0', rule: 'additionalProperties' },
      { path: '/semantic/messages/0/action_state', rule: 'enum', allowed_values: ['required', 'optional', 'none', 'unknown'] },
    ]);
    assert.doesNotMatch(result.stdout + result.stderr, /private-/);
    assert.equal(existsSync(join(f.home, 'data', 'mail.db')), false);
  } finally { f.cleanup(); }
});

test('timeline and verify do not change a current isolated database', () => {
  const f = fixture();
  try {
    mkdirSync(join(f.home, 'data'));
    const source = `import { createDatabase } from './src/db/driver.js'; import { initSchema } from './src/db/index.js';
      import { join } from 'node:path'; const db=createDatabase(join(process.env.ZYMAIL_HOME,'data','mail.db')); initSchema(db); db.close();`;
    const seeded = spawnSync(process.execPath, ['--input-type=module', '-e', source], { env: f.env, encoding: 'utf8' });
    assert.equal(seeded.status, 0, seeded.stderr);
    const dbPath = join(f.home, 'data', 'mail.db');
    const before = readFileSync(dbPath);
    for (const command of ['timeline', 'verify']) {
      const result = run(f, [command, '--run-id', 'missing']);
      assert.equal(result.envelope.side_effects.local_read, true);
      assert.equal(result.envelope.side_effects.local_write, false);
      assert.deepEqual(readFileSync(dbPath), before);
    }
  } finally { f.cleanup(); }
});

test('read-only pipeline operations reject a legacy schema without migrating it', () => {
  const f = fixture();
  try {
    mkdirSync(join(f.home, 'data'));
    const source = `import { createDatabase } from './src/db/driver.js'; import { initLegacySchema } from './src/db/index.js';
      import { join } from 'node:path'; const db=createDatabase(join(process.env.ZYMAIL_HOME,'data','mail.db'));
      initLegacySchema(db, { appVersion: '1.17.14' }); db.close();`;
    const seeded = spawnSync(process.execPath, ['--input-type=module', '-e', source], { env: f.env, encoding: 'utf8' });
    assert.equal(seeded.status, 0, seeded.stderr);
    const dbPath = join(f.home, 'data', 'mail.db');
    const before = readFileSync(dbPath);
    const cases = [
      { args: ['timeline', '--run-id', 'test-run'] },
      { args: ['verify', '--run-id', 'test-run'] },
      { args: ['analysis-read', '--input', '-'], input: JSON.stringify({ run_id: 'test-run', report_date: '2026-08-27' }) },
      { args: ['context-read', '--input', '-'], input: JSON.stringify({ run_id: 'test-run', section: 'tasks' }) },
      { args: ['evidence-read', '--input', '-'], input: JSON.stringify({ run_id: 'test-run', message_id: 'test-message' }) },
    ];
    for (const { args, input } of cases) {
      const result = run(f, args, input);
      assert.equal(result.envelope.code, 'DB_SCHEMA_NOT_READY');
      assert.equal(result.envelope.side_effects.local_write, false);
      assert.deepEqual(readFileSync(dbPath), before);
    }
  } finally { f.cleanup(); }
});
