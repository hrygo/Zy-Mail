import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import Ajv from 'ajv/dist/2020.js';
import { mailQueryInputSchema } from '../src/operations/mail-query-spec.js';

const seed = `import { join } from 'node:path';
import { createDatabase } from './src/db/driver.js';
import { initSchema } from './src/db/index.js';
const db = createDatabase(join(process.env.ZYMAIL_HOME, 'data', 'mail.db')); initSchema(db); db.close();`;

test('query schemas match selector and contact argument validation', () => {
  const home = mkdtempSync(join(tmpdir(), 'zymail-query-schema-'));
  mkdirSync(join(home, 'data'));
  const env = { ...process.env, ZYMAIL_HOME: home, NO_COLOR: '1' };
  try {
    const init = spawnSync(process.execPath, ['--input-type=module', '-e', seed], { env, encoding: 'utf8' });
    assert.equal(init.status, 0, init.stderr);
    const ajv = new Ajv({ strict: false });
    const cases = [
      ...['show', 'thread', 'related'].flatMap(command => [
        { command, input: {}, args: [], valid: false },
        { command, input: { email_id: 1 }, args: ['1'], valid: true },
        { command, input: { email_id: 1 }, args: ['--id', '1'], valid: true },
        { command, input: { email_id: 0 }, args: ['0'], valid: false },
        { command, input: { email_id: 9007199254740992 }, args: ['9007199254740992'], valid: false },
      ]),
      { command: 'contacts', input: {}, args: [], valid: false },
      { command: 'contacts', input: { name: '  ' }, args: ['  '], valid: false },
      { command: 'contacts', input: { name: '甲' }, args: ['甲'], valid: true },
      { command: 'contacts', input: { q: '甲' }, args: ['--q', '甲'], valid: true },
      { command: 'contacts', input: { name: '', q: '甲' }, args: ['--name=', '--q', '甲'], valid: true },
      { command: 'contacts', input: { name: '  ', q: '甲' }, args: ['--name', '  ', '--q', '甲'], valid: false },
      { command: 'contacts', input: { name: '甲', q: '乙' }, args: ['--name', '甲', '--q', '乙'], valid: true },
      { command: 'contacts', input: { name: '甲', all: false, limit: 1 }, args: ['甲', '--all=false', '--limit', '1'], valid: false },
      { command: 'contacts', input: { name: '甲', all: true }, args: ['甲', '--all'], valid: true },
      { command: 'delivery', input: {}, args: [], valid: false },
      { command: 'delivery', input: { delivery_id: `req_${'a'.repeat(26)}` }, args: [`req_${'a'.repeat(26)}`], valid: true },
      ...['req_a-B_0123', `req_${'A'.repeat(128)}`].map(key => ({
        command: 'delivery', input: { request_id: key }, args: ['--request-id', key], valid: true,
      })),
      ...['req_x', `req_${'a'.repeat(129)}`].map(key => ({
        command: 'delivery', input: { request_id: key }, args: ['--request-id', key], valid: false,
      })),
      { command: 'delivery', input: { request_id: `req_${'a'.repeat(26)}`, draft_id: `dr_${'a'.repeat(26)}` }, args: ['--request-id', `req_${'a'.repeat(26)}`, '--draft-id', `dr_${'a'.repeat(26)}`], valid: false },
      { command: 'search', input: {}, args: [], valid: true },
      { command: 'search', input: { read_status: 'unread' }, args: ['--read-status', 'unread'], valid: true },
      { command: 'search', input: { read_status: 'all' }, args: ['--read-status', 'all'], valid: true },
      { command: 'search', input: { read_status: 'read', has_attachment: true }, args: ['--read-status', 'read', '--has-attachment'], valid: true },
      { command: 'search', input: { read_status: 'bogus' }, args: ['--read-status', 'bogus'], valid: false },
      { command: 'search', input: { triage_state: 'open', reply_status: 'unreplied' }, args: ['--triage-state', 'open', '--reply-status', 'unreplied'], valid: true },
      { command: 'search', input: { triage_state: 'snoozed', fields: 'id,subject' }, args: ['--triage-state', 'snoozed', '--fields', 'id,subject'], valid: true },
      { command: 'search', input: { triage_state: 'bogus' }, args: ['--triage-state', 'bogus'], valid: false },
      { command: 'search', input: { reply_status: 'maybe' }, args: ['--reply-status', 'maybe'], valid: false },
      { command: 'threads', input: {}, args: [], valid: true },
      { command: 'threads', input: { read_status: 'unread', limit: 5 }, args: ['--read-status', 'unread', '--limit', '5'], valid: true },
      // A thread row has no body: the rendering knobs are not part of its contract.
      { command: 'threads', input: { full: true }, args: ['--full'], valid: false },
      { command: 'actions', input: {}, args: [], valid: true },
      { command: 'actions', input: { status: 'all', priority: 'high' }, args: ['--status', 'all', '--priority', 'high'], valid: true },
      { command: 'actions', input: { priority: 'bogus' }, args: ['--priority', 'bogus'], valid: false },
      { command: 'senders', input: {}, args: [], valid: true },
      { command: 'stats', input: {}, args: [], valid: true },
    ];
    for (const item of cases) {
      const valid = ajv.validate(mailQueryInputSchema(item.command), item.input);
      const result = spawnSync(process.execPath, ['bin/zy-mail.js', 'query', item.command, ...item.args, '--agent-json'], { env, encoding: 'utf8' });
      const envelope = JSON.parse(result.stdout);
      const rejected = envelope.code === 'INVALID_ARGUMENT' || envelope.data?.error === 'INVALID_ARGUMENT';
      assert.equal(!rejected, item.valid, `CLI ${item.command} ${JSON.stringify(item.args)}: ${result.stdout}`);
      assert.equal(valid, item.valid, `schema ${item.command} ${JSON.stringify(item.input)}: ${ajv.errorsText()}`);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
