import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKnowledgeTestDb } from './helpers/knowledge-v2-fixtures.js';
import { createKnowledgeRuntime } from '../src/knowledge/runtime.js';
import { createLocalCliPrincipal, createLocalKnowledgePrincipal, createPrincipal } from '../src/knowledge/policy.js';
import { issueChatMaintenanceGrant } from '../src/knowledge/maintenance-grants.js';
import { createObjectStore } from '../src/workspace/object-store.js';
import { createResourceService } from '../src/knowledge/resources.js';
import { dailyCaptureQuotaMigration } from '../src/db/migrations/daily-capture-quota.js';

test('signing keys are lazy, stable across runtimes and separated by purpose',t=>{
  const dir=mkdtempSync(join(tmpdir(),'knowledge-key-')); t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const db=createKnowledgeTestDb(); t.after(()=>db.close()); const keyPath=join(dir,'key');
  const first=createKnowledgeRuntime({db,keyPath,allowKeyCreation:true});
  assert.equal(existsSync(keyPath),false);
  const token=first.signer.sign('source',{run_id:'test-run'});
  assert.equal(existsSync(keyPath),true);
  const second=createKnowledgeRuntime({db,keyPath});
  assert.deepEqual(second.signer.verify('source',token),{run_id:'test-run'});
  assert.throws(()=>second.signer.verify('maintenance',token));
  assert.throws(()=>second.signer.verify('source',token+'.extra'));
});
test('read-only runtime never creates a missing key',t=>{
  const dir=mkdtempSync(join(tmpdir(),'knowledge-readonly-')); t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const db=createKnowledgeTestDb(); t.after(()=>db.close()); const keyPath=join(dir,'key');
  const runtime=createKnowledgeRuntime({db,keyPath});
  assert.throws(()=>runtime.signer.sign('source',{}));
  assert.equal(existsSync(keyPath),false);
});

function citationWorld(t, accountNamespace = 'fixture-account') {
  const root = mkdtempSync(join(tmpdir(), 'knowledge-ui-citation-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db = createKnowledgeTestDb();
  dailyCaptureQuotaMigration.up(db);
  t.after(() => db.close());
  const objects = createObjectStore({ root: join(root, 'objects'), tmpRoot: join(root, 'tmp') });
  const resources = createResourceService({ db, objects, root: join(root, 'files') });
  db.prepare("INSERT INTO emails (api_mid,subject,text_body,direction) VALUES (?,?,?,'inbound')")
    .run('fixture-mail', '延期处置通知', '在平台处置并邮件反馈。');
  const runtime = createKnowledgeRuntime({ db, resources, accountNamespace, keyPath: join(root, 'key'), allowKeyCreation: true });
  const command = {
    request_id: 'req_ui_citation_0001', scope_id: 'personal', action: 'create',
    title: '延期项目处置规则', claim: '在平台处置并邮件反馈。', kind: 'rule', sensitivity: 'normal',
    document: { schema_version: 1, blocks: [{ id: 'bk_rule', kind: 'paragraph', text: '在平台处置并邮件反馈。', citation_ids: ['ct_rule'] }] },
    citations: [{ id: 'ct_rule', excerpt: '在平台处置并邮件反馈。', source_ref: { source_kind: 'email', locator: { api_mid: 'fixture-mail' } } }],
    capture_context: { mode: 'human' },
  };
  return { db, runtime, command };
}

test('authenticated local UI captures mail selected without an account field', async t => {
  const { db, runtime, command } = citationWorld(t);
  const result = await runtime.writer.execute({
    principal: createLocalKnowledgePrincipal({ session: { authenticated: true } }), commands: [command],
  });
  assert.equal(result.results[0].outcome, 'created', JSON.stringify(result.results[0].error));
  // The key carries U+0000 separators, which `node:sqlite` cannot return
  // through a TEXT read: it truncates at the first NUL. The stored bytes are
  // correct, so assert against the byte form.
  const source = db.prepare('SELECT CAST(source_key AS BLOB) AS source_key,verification,resource_id FROM knowledge_sources').get();
  assert.equal(Buffer.from(source.source_key).toString('utf8'), 'email\0fixture-account\0fixture-mail');
  assert.equal(source.verification, 'captured');
  assert.ok(source.resource_id);
  assert.equal(Object.hasOwn(command.citations[0].source_ref.locator, 'account_key'), false);
});

test('an exact in-process chat grant captures a local source without persisting the grant', async t => {
  const { db, runtime, command } = citationWorld(t);
  command.capture_context = { mode: 'explicit_agent' };
  const principal = createLocalCliPrincipal();
  const chatGrantRef = issueChatMaintenanceGrant({ principal, command, signer: runtime.signer,
    expiresAt: new Date(Date.now() + 600000).toISOString() });
  assert.throws(() => runtime.writer.execute({ principal, commands: [{...command, claim:'其他内容'}] }, { chatGrantRef }));
  assert.throws(() => runtime.writer.execute({ principal, commands: [command, command] }, { chatGrantRef }));
  const result = await runtime.writer.execute({ principal, commands: [command] }, { chatGrantRef });
  assert.equal(result.results[0].outcome, 'created', JSON.stringify(result.results[0].error));
  // The key carries U+0000 separators, which `node:sqlite` cannot return
  // through a TEXT read: it truncates at the first NUL. The stored bytes are
  // correct, so assert against the byte form.
  const source = db.prepare('SELECT CAST(source_key AS BLOB) AS source_key,verification,resource_id FROM knowledge_sources').get();
  assert.equal(Buffer.from(source.source_key).toString('utf8'), 'email\0fixture-account\0fixture-mail');
  assert.equal(source.verification, 'captured');
  assert.ok(source.resource_id);
  const ledger = JSON.stringify(db.prepare('SELECT * FROM workspace_operations').all());
  assert.equal(ledger.includes(chatGrantRef), false);
  assert.equal(ledger.includes('maintenance_grant_ref'), false);
});

test('UI account inference does not grant an agent human authority', async t => {
  const { db, runtime, command } = citationWorld(t);
  const result = await runtime.writer.execute({ principal: createPrincipal({
    principal_id: 'agent:fixture', scopes: ['personal'], capabilities: ['knowledge_read', 'knowledge_write'],
  }), commands: [command] });
  assert.equal(result.results[0].outcome, 'failed');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM knowledge_entries').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workspace_resources').get().n, 0);
});

test('UI account inference preserves an explicitly named foreign account', async t => {
  const { db, runtime, command } = citationWorld(t);
  command.citations[0].source_ref.locator.account_key = 'another-account';
  const result = await runtime.writer.execute({
    principal: createLocalKnowledgePrincipal({ session: { authenticated: true } }), commands: [command],
  });
  assert.equal(result.results[0].outcome, 'created', JSON.stringify(result.results[0].error));
  // The key carries U+0000 separators, which `node:sqlite` cannot return
  // through a TEXT read: it truncates at the first NUL. The stored bytes are
  // correct, so assert against the byte form.
  const source = db.prepare('SELECT CAST(source_key AS BLOB) AS source_key,verification,resource_id FROM knowledge_sources').get();
  assert.equal(Buffer.from(source.source_key).toString('utf8'), 'email\0another-account\0fixture-mail');
  assert.equal(source.verification, 'missing');
  assert.equal(source.resource_id, null);
});

test('UI account inference requires an installation-owned account namespace', async t => {
  const { db, runtime, command } = citationWorld(t, '');
  const result = await runtime.writer.execute({
    principal: createLocalKnowledgePrincipal({ session: { authenticated: true } }), commands: [command],
  });
  assert.equal(result.results[0].outcome, 'failed');
  assert.equal(result.results[0].error.code, 'SOURCE_LOCATOR_INVALID');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workspace_resources').get().n, 0);
});

test('missing attachment locator fields are actionable and do not expose values', async t => {
  const {runtime,command} = citationWorld(t);
  command.citations[0].source_ref = {source_kind:'attachment',locator:{api_mid:'fixture-mail'}};
  const result = await runtime.writer.execute({principal:createLocalKnowledgePrincipal({session:{authenticated:true}}),commands:[command]});
  const error = result.results[0].error;
  assert.equal(error.code,'SOURCE_LOCATOR_INVALID');
  assert.equal(error.next_action,'fix_locator');
  assert.deepEqual(error.details.missing_fields,['remote_id']);
});

test('write receipts distinguish captured and missing citations', async t => {
  const {runtime,command} = citationWorld(t);
  command.citations.push({id:'ct_attachment',excerpt:'附件',source_ref:{source_kind:'attachment',locator:{api_mid:'fixture-mail',remote_id:'1'}}});
  const result = await runtime.writer.execute({principal:createLocalKnowledgePrincipal({session:{authenticated:true}}),commands:[command]});
  const item = result.results[0];
  assert.equal(item.outcome,'created');
  assert.equal(item.citations.find(c=>c.id==='ct_rule').verification,'captured');
  assert.equal(item.citations.find(c=>c.id==='ct_attachment').verification,'missing');
  assert.ok(item.warnings.some(w=>w.includes('ct_attachment')&&w.includes('missing')));
});

test('file source namespace is inferred and foreign namespaces are rejected', async t => {
  const {runtime,command} = citationWorld(t);
  command.citations[0].source_ref = {source_kind:'file',locator:{relative_path:'fixture/report.pdf'}};
  const principal=createLocalKnowledgePrincipal({session:{authenticated:true}});
  const first=await runtime.writer.execute({principal,commands:[command]});
  assert.equal(first.results[0].outcome,'created');
  assert.equal(first.results[0].citations[0].verification,'missing');
  const foreign=structuredClone(command);
  foreign.request_id='req_ui_citation_0002';
  foreign.title='另一条规则';
  foreign.citations[0].source_ref.locator.account_key='other-account';
  const second=await runtime.writer.execute({principal,commands:[foreign]});
  assert.equal(second.results[0].error.code,'SOURCE_LOCATOR_INVALID');
  assert.deepEqual(second.results[0].error.details.invalid_fields,['account_key']);
});
