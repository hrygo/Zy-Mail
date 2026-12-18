import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { createDatabase } from '../src/db/driver.js';
import { createCurrentSchemaV2 } from './helpers/v2-current.js';

const root = resolve(import.meta.dirname, '..');
function cli(home, args, { agentJson = true } = {}) {
  const argv = [join(root, 'bin/zy-mail.js'), ...args];
  if (agentJson) argv.push('--agent-json');
  const result = spawnSync(process.execPath, argv, {
    cwd: root, encoding: 'utf8', env: { ...process.env, HOME: join(home, 'host'), ZYMAIL_HOME: join(home, 'zymail'), TMPDIR: home },
  });
  return { result, payload: JSON.parse(result.stdout) };
}

test('workspace read commands refuse missing database without creating it', () => {
  const home = mkdtempSync(join(tmpdir(), 'zymail-workspace-read-'));
  try {
    const searchInput = join(root, 'test/knowledge-v2/fixtures/T01/search-input.json');
    const readInput = join(root, 'test/knowledge-v2/fixtures/T01/read-input.json');
    const invocations = [
      ['draft', 'list'], ['draft', 'show', `dr_${'a'.repeat(26)}`], ['draft', 'revision', `dv_${'a'.repeat(26)}`], ['draft', 'events', `dr_${'a'.repeat(26)}`],
      ['topic', 'list'], ['topic', 'show', `ctx_${'a'.repeat(26)}`], ['topic', 'timeline', `ctx_${'a'.repeat(26)}`],
      ['situation', 'list'], ['situation', 'show', `sit_${'a'.repeat(26)}`],
      ['knowledge', 'search', '--input', searchInput], ['knowledge', 'read', '--input', readInput], ['knowledge', 'operation', '--id', `op_${'a'.repeat(26)}`],
    ];
    for (const args of invocations) {
      const { result, payload } = cli(home, args);
      assert.equal(result.status, 1, args.join(' '));
      assert.equal(payload.code, 'DB_NOT_INITIALIZED', args.join(' '));
      assert.equal(payload.side_effects.local_write, false, args.join(' '));
      assert.equal(existsSync(join(home, 'zymail', 'data', 'mail.db')), false, args.join(' '));
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('invalid knowledge input is refused before database or key creation', () => {
  const home = mkdtempSync(join(tmpdir(), 'zymail-knowledge-input-'));
  try {
    for (const command of ['search', 'read', 'write']) {
      for (const contents of ['{invalid', '{}']) {
        const input = join(home, 'request.json');
        writeFileSync(input, contents);
        const { result, payload } = cli(home, ['knowledge', command, '--input', input]);
        assert.equal(result.status, 2);
        assert.equal(payload.code, 'INVALID_ARGUMENT');
        assert.equal(payload.side_effects.local_read, true);
        assert.equal(payload.side_effects.local_write, false);
        assert.equal(existsSync(join(home, 'zymail')), false);
      }
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('workspace reads reject a legacy schema without migrating it', () => {
  const home = mkdtempSync(join(tmpdir(), 'zymail-workspace-legacy-'));
  try {
    const zymail = join(home, 'zymail');
    mkdirSync(join(zymail, 'data'), { recursive: true });
    const dbPath = join(zymail, 'data', 'mail.db');
    const seed = spawnSync(process.execPath, ['--input-type=module', '-e', `import { createDatabase } from './src/db/driver.js'; import { initLegacySchema } from './src/db/index.js'; const db=createDatabase(process.argv[1]); initLegacySchema(db, { appVersion: '1.17.14' }); db.close();`, dbPath], {
      cwd: root, encoding: 'utf8', env: { ...process.env, HOME: join(home, 'host'), ZYMAIL_HOME: zymail },
    });
    assert.equal(seed.status, 0, seed.stderr);
    for (const args of [['draft', 'list'], ['topic', 'list'], ['situation', 'list'], ['knowledge', 'operation', '--id', `op_${'a'.repeat(26)}`]]) {
      const { result, payload } = cli(home, args);
      assert.equal(result.status, args[0] === 'knowledge' ? 2 : 1, args.join(' '));
      assert.equal(payload.code, args[0] === 'knowledge' ? 'MIGRATION_REQUIRED' : 'DB_SCHEMA_NOT_READY', args.join(' '));
      assert.equal(payload.side_effects.local_write, false, args.join(' '));
    }
    const legacyDb = readFileSync(dbPath);
    const writeInput = join(root, 'test/knowledge-v2/fixtures/T01/write-input.json');
    const { result, payload } = cli(home, ['knowledge', 'write', '--input', writeInput]);
    assert.equal(result.status, 2);
    assert.equal(payload.code, 'MIGRATION_REQUIRED');
    assert.deepEqual(payload.next_action, { code: 'run_migration' });
    assert.deepEqual(readFileSync(dbPath), legacyDb);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

for (const [code, changeLedger] of [
  ['UNKNOWN_MIGRATION', (db) => db.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?, ?)')
    .run('v2-9999-fixture', '2026-11-21', 'sha256:fixture', 'test')],
  ['MIGRATION_CHECKSUM_MISMATCH', (db) => db.exec("UPDATE schema_migrations SET checksum = 'sha256:fixture'")],
]) {
  test(`knowledge and topic refuse ${code} without writing data or signing keys`, async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'zymail-workspace-migrations-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const zymail = join(home, 'zymail');
    const dbPath = join(zymail, 'data', 'mail.db');
    mkdirSync(join(zymail, 'data'), { recursive: true });
    writeFileSync(join(zymail, 'config.toml'), '[user]\nemail="fixture@example.test"\n');
    const db = createDatabase(dbPath);
    createCurrentSchemaV2(db);
    changeLedger(db);
    const migrations = db.prepare('SELECT * FROM schema_migrations ORDER BY id').all();
    db.close();
    const before = readFileSync(dbPath);

    const searchInput = join(root, 'test/knowledge-v2/fixtures/T01/search-input.json');
    const readInput = join(root, 'test/knowledge-v2/fixtures/T01/read-input.json');
    const writeInput = join(home, 'knowledge.json');
    writeFileSync(writeInput, JSON.stringify({ commands: [{
      request_id: 'req_fixturemigration1',
      scope_id: 'personal',
      action: 'create',
      title: '合成知识',
      claim: '合成结论',
      document: { schema_version: 1, blocks: [{ id: 'bk_1', kind: 'paragraph', text: '合成正文', citation_ids: [] }] },
      citations: [],
      kind: 'rule',
      sensitivity: 'normal',
      capture_context: { mode: 'explicit_agent' },
    }] }));
    const topicInput = join(home, 'topic.json');
    writeFileSync(topicInput, JSON.stringify({
      request_id: `req_${'a'.repeat(26)}`,
      actor: 'external_agent',
      kind: 'topic',
      title: '合成主题',
    }));
    for (const args of [
      ['knowledge', 'write-confirmed', '--input', writeInput],
      ['knowledge', 'write', '--input', writeInput],
      ['knowledge', 'search', '--input', searchInput],
      ['knowledge', 'read', '--input', readInput],
      ['knowledge', 'operation', '--id', `op_${'a'.repeat(26)}`],
      ['knowledge', 'projection', '--entry', `ke_${'a'.repeat(26)}`],
      ['topic', 'list'],
      ['topic', 'create', '--input', topicInput],
      ['migrate', '--dry-run'],
    ]) {
      await t.test(args.slice(0, 2).join(' '), () => {
        const { result, payload } = cli(home, args);
        assert.equal(payload.code, code, result.stdout);
        assert.equal(result.status, 10);
        assert.equal(payload.status, 'needs_user_action');
        assert.equal(payload.retryable, false);
        assert.deepEqual(payload.next_action, {
          code: 'INSPECT_MIGRATION_STATE',
          command: 'zy-mail migrate --dry-run',
          interactive: false,
          secret: false,
        });
        assert.equal(payload.side_effects.local_write, false);
        assert.deepEqual(payload.data, {});
        assert.doesNotMatch(result.stdout, /v2-9999-fixture|sha256:fixture/);
        if (args[0] === 'knowledge') assert.deepEqual(readFileSync(dbPath), before);
      });
    }

    const bare = cli(home, ['knowledge', 'search', '--input', searchInput], { agentJson: false });
    assert.equal(bare.result.status, 10);
    assert.equal(bare.payload.code, code);
    assert.equal(bare.payload.next_action.command, 'zy-mail migrate --dry-run');

    const after = createDatabase(dbPath, { readonly: true });
    try {
      assert.deepEqual(after.prepare('SELECT * FROM schema_migrations ORDER BY id').all(), migrations);
      assert.equal(after.prepare('SELECT COUNT(*) AS total FROM knowledge_entries').get().total, 0);
      assert.equal(after.prepare('SELECT COUNT(*) AS total FROM office_contexts').get().total, 0);
      assert.equal(after.prepare('SELECT COUNT(*) AS total FROM workspace_operations').get().total, 0);
    } finally {
      after.close();
    }
    assert.equal(existsSync(join(zymail, 'data', 'workspace', 'cache', 'knowledge-signing-key')), false);
  });
}
