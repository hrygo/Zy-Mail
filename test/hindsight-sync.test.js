import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { dailyValueFixture } from './helpers/daily-value-fixture.js';
import { createHindsightSync } from '../src/integrations/hindsight/sync.js';
import { hindsightConfig } from './helpers/hindsight-fixture.js';
import { createOperationService } from '../src/knowledge/operations.js';
import { validateKnowledgeOutput } from '../src/knowledge/contracts.js';
import { spawnSync } from 'node:child_process';

async function fixture(t, options={}) {
  const fx=await dailyValueFixture(t),calls={retain:[],poll:[],delete:[],read:[]};let operationState='accepted';let fail=false;
  const provider={status:()=>({state:'ready',bank_id:'mail-fixture',fingerprint:'config'}),capabilities:async()=>({async_retain:true,document_delete:true,operation_read:true}),
    retainBatch:async input=>{calls.retain.push(input);return fail?{state:'unknown',effect_state:'unknown',operation_id:input.operation_id}:{state:'accepted',effect_state:'executing',operation_id:input.operation_id};},
    readOperation:async input=>{calls.poll.push(input);return {state:operationState,effect_state:operationState==='verified'?'applied':operationState==='accepted'?'executing':'unknown'};},
    deleteDocument:async input=>{calls.delete.push(input);return {state:'verified',effect_state:'applied'};},
    readDocument:async input=>{calls.read.push(input);return {state:'absent',effect_state:'none'};}};
  const config=hindsightConfig({allow_write:true});
  const input={db:fx.db,provider,reader:fx.runtime.read,principal:fx.principal,accountNamespace:'test',config,clock:fx.clock,
    statePath:join(fx.root,'data','hindsight-sync-state.json'),...options};
  const sync=createHindsightSync(input);await sync.enqueueChanges();
  const create=async(suffix='')=>{
    const command=suffix?{...fx.command,request_id:`req_human_${suffix}_fixture`,claim:`发布规则 ${suffix}`,capture_context:{mode:'human'}}:fx.command;
    const r=(await fx.runtime.writer.execute({principal:suffix?fx.human:fx.principal,commands:[command]})).results[0];
    assert.equal(r.outcome,'created',JSON.stringify(r));return r;
  };
  return {...fx,sync,create,input,provider,calls,config,setOperationState:value=>operationState=value,setFail:value=>fail=value};
}
test('incremental projection persists before send, accepted is not verified, restart reuses original operation',async t=>{
  const fx=await fixture(t);const created=await fx.create();
  assert.equal((await fx.sync.enqueueChanges()).queued,1);
  assert.equal((await fx.sync.enqueueChanges()).queued,0);
  const sent=await fx.sync.flush();assert.equal(sent.state,'accepted');assert.equal(fx.calls.retain.length,1);
  const id=fx.calls.retain[0].operation_id;
  assert.equal(fx.db.prepare("SELECT status FROM workspace_operations WHERE action='hindsight_retain_batch'").get().status,'pending');
  const restarted=createHindsightSync(fx.input);await restarted.flush();assert.equal(fx.calls.retain.length,1);assert.equal(fx.calls.poll[0].operation_id,id);
  fx.setOperationState('verified');await restarted.flush();
  assert.equal(fx.db.prepare("SELECT status FROM workspace_operations WHERE action='hindsight_sync_item'").get().status,'succeeded');
  assert.equal(fx.db.prepare('SELECT count(*) AS n FROM knowledge_entries WHERE entry_id=?').get(created.entry_id).n,1);
});
test('completed sync batch and member receipts remain readable through the shared contract and CLI',async t=>{
  const fx=await fixture(t),created=await fx.create(),ops=createOperationService({db:fx.db,clock:fx.clock});
  await fx.sync.enqueueChanges();
  const accepted=await fx.sync.flush();
  const pending=ops.operationResult(accepted.operation_id);
  assert.equal(pending.status,'pending');assert.equal(pending.result,null);
  assert.equal(validateKnowledgeOutput('knowledge_operation',pending).valid,true);
  fx.setOperationState('verified');await fx.sync.flush();
  const batch=ops.operationResult(accepted.operation_id);
  assert.equal(batch.status,'succeeded');assert.equal(batch.effect_state,'applied');
  assert.equal(batch.result.state,'verified');assert.equal(batch.result.remote_operation_id,accepted.remote_operation_id);
  assert.equal(validateKnowledgeOutput('knowledge_operation',batch).valid,true,JSON.stringify(validateKnowledgeOutput('knowledge_operation',batch).errors));
  const memberId=fx.db.prepare("SELECT operation_id FROM workspace_operations WHERE action='hindsight_sync_item'").get().operation_id;
  const member=ops.operationResult(memberId);
  assert.equal(member.result.batch_operation_id,accepted.operation_id);
  assert.equal(member.result.remote_operation_id,accepted.remote_operation_id);
  assert.equal(validateKnowledgeOutput('knowledge_operation',member).valid,true);
  const command=ops.operationResult(created.operation_id);
  assert.equal(command.result.outcome,'created');
  assert.equal(validateKnowledgeOutput('knowledge_operation',command).valid,true);
  const cli=spawnSync(process.execPath,['bin/zy-mail.js','knowledge','operation','--id',accepted.operation_id,'--agent-json'],{
    cwd:new URL('..',import.meta.url),env:{...process.env,ZYMAIL_HOME:fx.root},encoding:'utf8',timeout:10_000,
  });
  assert.equal(cli.status,0,cli.stdout||cli.stderr);
  const envelope=JSON.parse(cli.stdout);
  assert.equal(envelope.status,'ready');assert.deepEqual(envelope.data,batch);
  assert.equal(envelope.side_effects.local_write,false);assert.equal(envelope.side_effects.remote_read,false);
  assert.equal(envelope.side_effects.remote_write,false);
  ops.releasePayloads({now:'2100-01-01T00:00:00.000Z'});
  const expired=ops.operationResult(accepted.operation_id);
  assert.equal(expired.status,'succeeded');assert.equal(expired.result,null);
  assert.equal(validateKnowledgeOutput('knowledge_operation',expired).valid,true);
  assert.equal(fx.calls.retain.length,1);assert.equal(fx.calls.poll.length,1);assert.equal(fx.calls.delete.length,0);
});
test('sync receipt variants are bounded metadata and do not loosen knowledge write receipts',()=>{
  const receipt=result=>({schema_version:2,operation_id:'op_sync_fixture',status:'succeeded',effect_state:'applied',retry_after_ms:null,result,error:null});
  const valid=result=>validateKnowledgeOutput('knowledge_operation',receipt(result)).valid;
  for(const state of ['verified','unavailable','too_large'])assert.equal(valid({state}),true,state);
  assert.equal(valid({state:'verified',remote_operation_id:null,usage:'unknown'}),true);
  for(const result of [{},{state:'accepted'},{state:'unknown'},{state:'verified',content:'must not leak'},
    {state:'verified',remote_operation_id:'not-a-uuid'},{state:'verified',batch_operation_id:'../bad'},
    {state:'verified',quota_day:'not-a-date'},{state:'verified',usage:{tokens:1}},
    {outcome:'created',operation_id:'op_sync_fixture'}])assert.equal(valid(result),false,JSON.stringify(result));
});
test('unknown retain never resends; newer version waits, then replaces the same document',async t=>{
  const fx=await fixture(t);const created=await fx.create();await fx.sync.enqueueChanges();fx.setFail(true);await fx.sync.flush();
  fx.setOperationState('unknown');fx.setFail(false);
  const revise={request_id:'req_human_revise_fixture',scope_id:'personal',action:'revise',entry_id:created.entry_id,expected_revision_id:created.revision_id,
    patch:{claim:'发布规则补充'},capture_context:{mode:'human'}};
  assert.equal((await fx.runtime.writer.execute({principal:fx.human,commands:[revise]})).results[0].outcome,'revised');
  await fx.sync.enqueueChanges();await fx.sync.flush();assert.equal(fx.calls.retain.length,1);
  fx.setOperationState('verified');await fx.sync.flush();assert.equal(fx.calls.retain.length,2);
  assert.equal(fx.calls.retain[0].items[0].document_id,fx.calls.retain[1].items[0].document_id);
  assert.notEqual(fx.calls.retain[0].operation_id,fx.calls.retain[1].operation_id);
});
test('archive queues cleanup behind in-flight retain; off stops all external operations',async t=>{
  const fx=await fixture(t),created=await fx.create();await fx.sync.enqueueChanges();await fx.sync.flush();
  const archive={request_id:'req_archive_fixture',scope_id:'personal',action:'archive',entry_id:created.entry_id,expected_revision_id:created.revision_id,reason:'ended',capture_context:{mode:'human'}};
  assert.equal((await fx.runtime.writer.execute({principal:fx.human,commands:[archive]})).results[0].outcome,'archived');
  await fx.sync.enqueueChanges();await fx.sync.flush();assert.equal(fx.calls.delete.length,0);
  fx.config.mode='off';const n=JSON.stringify(fx.calls);await fx.sync.flush();await fx.sync.enqueueChanges();assert.equal(JSON.stringify(fx.calls),n);
  fx.config.mode='auto';fx.setOperationState('verified');await fx.sync.flush();assert.equal(fx.calls.delete.length,1);
});
test('no history backfill, daily cap and oversized knowledge do not block local commits',async t=>{
  const fx=await fixture(t);
  for(let i=0;i<11;i++) await fx.create(String(i));
  await fx.sync.enqueueChanges();await fx.sync.flush();assert.equal(fx.calls.retain[0].items.length,10);
  fx.setOperationState('verified');await fx.sync.flush();assert.equal(fx.calls.retain.length,1);
  const other=createHindsightSync({...fx.input,config:{...fx.config,bank_id:'another-bank'},statePath:join(fx.root,'data','other-sync.json')});
  assert.equal((await other.enqueueChanges()).queued,0);
});
test('checkpoint crash converges through immutable item keys and a persisted UUID',async t=>{
  const {writeFileSync}=await import('node:fs');let checkpoints=0;
  const fx=await fixture(t,{checkpointWriter:(path,value)=>{checkpoints++;if(checkpoints===2)throw Error('crash after enqueue');writeFileSync(path,JSON.stringify(value));}});
  await fx.create();await assert.rejects(fx.sync.enqueueChanges(),/crash/);
  const restarted=createHindsightSync({...fx.input,checkpointWriter:undefined});
  assert.equal((await restarted.enqueueChanges()).queued,0);
  fx.provider.retainBatch=async input=>{fx.calls.retain.push(input);
    const batch=fx.db.prepare("SELECT request_json,effect_state FROM workspace_operations WHERE action='hindsight_retain_batch'").get();
    assert.equal(batch.effect_state,'executing');assert.equal(JSON.parse(batch.request_json).operation_id,input.operation_id);
    return {state:'accepted',effect_state:'executing',operation_id:input.operation_id};};
  await restarted.flush();assert.equal(fx.calls.retain.length,1);
  fx.db.prepare("UPDATE workspace_operations SET status='running',effect_state='executing',lease_token='crashed',lease_expires_at='2000-01-01T00:00:00Z' WHERE action='hindsight_retain_batch'").run();
  await createHindsightSync(fx.input).flush();assert.equal(fx.calls.retain.length,1);assert.equal(fx.calls.poll.length,1);
});
test('only proven no-effect failures retry, using the same frozen batch at most three times',async t=>{
  let ms=Date.now();const fx=await fixture(t,{clock:()=>new Date(ms)});await fx.create();await fx.sync.enqueueChanges();
  fx.provider.retainBatch=async input=>{fx.calls.retain.push(input);return {state:'failed',effect_state:'none',retryable:true};};
  for(let i=0;i<4;i++){await fx.sync.flush();ms+=60_001;}
  assert.equal(fx.calls.retain.length,3);assert.equal(new Set(fx.calls.retain.map(x=>x.operation_id)).size,1);
  assert.deepEqual(fx.calls.retain[0].items,fx.calls.retain[2].items);
});
test('oversized versions remain local; capability loss blocks writes and response expiry preserves cleanup lineage',async t=>{
  const fx=await fixture(t),created=await fx.create();await fx.sync.enqueueChanges();
  fx.provider.capabilities=async()=>({async_retain:false,operation_read:true,document_delete:false});
  assert.equal((await fx.sync.flush()).state,'needs_action');assert.equal(fx.calls.retain.length,0);
  fx.provider.capabilities=async()=>({async_retain:true,operation_read:true,document_delete:true});await fx.sync.flush();
  fx.db.prepare("UPDATE workspace_operations SET response_json=NULL WHERE kind='projection'").run();
  const revise={request_id:'req_oversized_fixture',scope_id:'personal',action:'revise',entry_id:created.entry_id,expected_revision_id:created.revision_id,
    patch:{document:{schema_version:1,blocks:[{id:'bk_large',kind:'paragraph',text:'长'.repeat(9000),citation_ids:['ct_rule']}]}},capture_context:{mode:'human'}};
  assert.equal((await fx.runtime.writer.execute({principal:fx.human,commands:[revise]})).results[0].outcome,'revised');
  await fx.sync.enqueueChanges();fx.setOperationState('verified');await fx.sync.flush();
  assert.equal(fx.calls.retain.length,1);assert.equal(fx.calls.delete.length,1);
  assert.equal(fx.db.prepare("SELECT count(*) AS n FROM knowledge_entries WHERE entry_id=? AND status='active'").get(created.entry_id).n,1);
});

test('read-only projection status distinguishes pending, synced, disabled and endpoint failure', async t=>{
  const {readHindsightProjectionStatus}=await import('../src/integrations/hindsight/status.js');
  const fx=await fixture(t),created=await fx.create();
  const status=()=>readHindsightProjectionStatus({db:fx.db,config:fx.config,accountNamespace:'test',statePath:fx.input.statePath,entryId:created.entry_id,clock:fx.clock});
  assert.equal(status().state,'pending');
  await fx.sync.enqueueChanges();
  fx.provider.capabilities=async()=>({state:'degraded',reasons:['request_failed'],async_retain:false,document_delete:false,operation_read:false});
  await fx.sync.flush();
  assert.equal(status().state,'deferred');
  assert.equal(status().reason,'endpoint_unavailable');
  fx.provider.capabilities=async()=>({state:'ready',async_retain:true,document_delete:true,operation_read:true});
  await fx.sync.flush();
  assert.equal(status().state,'pending');
  fx.setOperationState('verified');await fx.sync.flush();
  assert.equal(status().state,'synced');
  assert.ok(status().last_success_at);
  createOperationService({db:fx.db,clock:fx.clock}).releasePayloads({now:'2100-01-01T00:00:00.000Z'});
  assert.equal(status().state,'synced');
  const archive={request_id:'req_status_archive_fixture',scope_id:'personal',action:'archive',entry_id:created.entry_id,expected_revision_id:created.revision_id,reason:'ended',capture_context:{mode:'human'}};
  assert.equal((await fx.runtime.writer.execute({principal:fx.human,commands:[archive]})).results[0].outcome,'archived');
  assert.notEqual(status().state,'synced');
  fx.config.mode='off';
  assert.equal(status().state,'disabled');
  assert.ok(status().last_success_at);
});

test('projection status reports exhausted daily quota for a pending entry', async t=>{
  const {readHindsightProjectionStatus}=await import('../src/integrations/hindsight/status.js');
  const fx=await fixture(t), created=[];
  for(let i=0;i<11;i++) created.push(await fx.create(`q${i}`));
  await fx.sync.enqueueChanges();await fx.sync.flush();
  fx.setOperationState('verified');await fx.sync.flush();
  const remaining=created.find(item=>fx.db.prepare("SELECT status FROM workspace_operations WHERE action='hindsight_sync_item' AND json_extract(request_json,'$.entry_id')=?").get(item.entry_id)?.status==='pending');
  assert.ok(remaining);
  const status=readHindsightProjectionStatus({db:fx.db,config:fx.config,accountNamespace:'test',statePath:fx.input.statePath,entryId:remaining.entry_id,clock:fx.clock});
  assert.equal(status.state,'deferred');assert.equal(status.reason,'quota_exhausted');
});

test('projection CLI reads the selected entry without remote calls or local writes', async t=>{
  const {writeFileSync}=await import('node:fs');
  const fx=await fixture(t),created=await fx.create();await fx.sync.enqueueChanges();await fx.sync.flush();
  fx.setOperationState('verified');await fx.sync.flush();
  writeFileSync(join(fx.root,'config.toml'),`[credentials]\naccount = "test"\n[hindsight]\nmode = "auto"\nendpoint = "http://127.0.0.1:9899"\nbank_id = "mail-fixture"\nallow_write = true\n`);
  const cli=spawnSync(process.execPath,['bin/zy-mail.js','knowledge','projection','--entry',created.entry_id,'--agent-json'],{
    cwd:new URL('..',import.meta.url),env:{...process.env,ZYMAIL_HOME:fx.root},encoding:'utf8',timeout:10_000,
  });
  assert.equal(cli.status,0,cli.stdout||cli.stderr);
  const envelope=JSON.parse(cli.stdout);
  assert.equal(envelope.data.state,'synced');assert.equal(envelope.data.entry_id,created.entry_id);
  assert.equal(envelope.side_effects.local_write,false);assert.equal(envelope.side_effects.remote_read,false);
});
