import test from 'node:test';
import assert from 'node:assert/strict';
import { createHindsightProvider } from '../src/integrations/hindsight/client.js';
import { resolveHindsightConfig } from '../src/integrations/hindsight/config.js';
import { hindsightConfig,hindsightSpec,hindsightFetch } from './helpers/hindsight-fixture.js';

for(const raw of [{},{mode:'off'},hindsightConfig({bank_id:''}),hindsightConfig({endpoint:'https://remote.example.test'}),hindsightConfig({endpoint:'http://user:password@127.0.0.1'}),hindsightConfig({scopes:['foreign']})]) {
  test('disabled or invalid Hindsight configuration performs no network or credential read',async()=>{
    const io=hindsightFetch();let credentials=0;
    const p=createHindsightProvider({config:raw,fetch:io.fetch,credentialReader:()=>{credentials++;}});
    assert.equal(io.calls.length,0);assert.equal((await p.recall({query:'发布',scope_id:'personal',account_key:'account'})).state,'disabled');
    await p.retainBatch({items:[],operation_id:'00000000-0000-4000-8000-000000000001'});
    await p.deleteDocument({document_id:'mail-doc'});
    assert.equal(io.calls.length,0);assert.equal(credentials,0);
  });
}
test('read-only readiness uses metadata and fixed bank, cached without a write probe',async()=>{
  const io=hindsightFetch();const p=createHindsightProvider({config:hindsightConfig(),fetch:io.fetch});
  assert.equal(p.status().state,'configured');assert.equal(io.calls.length,0);
  const caps=await p.capabilities();assert.equal(caps.recall,true);assert.equal(caps.async_retain,false);
  await p.capabilities();assert.equal(io.calls.length,2);
  assert.equal((await p.retainBatch({items:[{}],operation_id:'ignored'})).state,'disabled');
  const result=await p.recall({query:'审核',scope_id:'personal',account_key:'account'});
  assert.equal(result.state,'complete');assert.equal(io.calls.length,3);
  assert.equal(io.calls[2].body.tags_match,'all_strict');assert.equal(io.calls[2].redirect,'error');
  assert.equal(io.calls[2].body.max_tokens,1000);assert.equal(io.calls[2].body.include.source_facts.max_tokens,500);
  assert.equal(io.calls.every(c=>c.method!=='DELETE'),true);
});
test('Hindsight 1.2 readiness uses bank config when the removed profile endpoint returns 410',async()=>{
  const spec=hindsightSpec();
  spec.paths['/v1/default/banks/{bank_id}/config']={get:{operationId:'get_bank_config'}};
  spec.components.schemas.BankConfigResponse={properties:{bank_id:{type:'string'},config:{type:'object'}}};
  const calls=[];
  const p=createHindsightProvider({config:hindsightConfig({allow_write:true}),fetch:async(url,init={})=>{
    const path=new URL(url).pathname;calls.push({path,method:init.method});
    if(path==='/openapi.json')return Response.json(spec);
    if(path.endsWith('/profile'))return Response.json({detail:'Profile endpoint removed'},{status:410});
    if(path.endsWith('/config'))return Response.json({bank_id:'mail-fixture',config:{retain_extraction_mode:'concise'},overrides:{}});
    assert.fail('readiness must not perform another request');
  }});
  const caps=await p.capabilities();
  assert.equal(caps.state,'ready');assert.equal(caps.recall,true);assert.equal(caps.async_retain,true);
  assert.deepEqual(calls,[{path:'/openapi.json',method:'GET'},{path:'/v1/default/banks/mail-fixture/config',method:'GET'}]);
});
for(const bank_id of [undefined,'different-bank'])test('bank config readiness rejects absent or mismatched bank identity',async()=>{
  const spec=hindsightSpec();
  spec.paths['/v1/default/banks/{bank_id}/config']={get:{operationId:'get_bank_config'}};
  spec.components.schemas.BankConfigResponse={properties:{bank_id:{type:'string'},config:{type:'object'}}};
  const io=hindsightFetch({spec,reply:()=>({bank_id,config:{}})});
  const p=createHindsightProvider({config:hindsightConfig({allow_write:true}),fetch:io.fetch});
  const caps=await p.capabilities();
  assert.equal(caps.state,'degraded');assert.deepEqual(caps.reasons,['bank_mismatch']);
  assert.equal(caps.recall,false);assert.equal(caps.async_retain,false);
});
test('capability loss closes writes; metadata failure is unavailable, never an empty success',async()=>{
  const spec=hindsightSpec();delete spec.components.schemas.RetainRequest.properties.operation_id;
  const io=hindsightFetch({spec});const p=createHindsightProvider({config:hindsightConfig({allow_write:true}),fetch:io.fetch});
  assert.equal((await p.capabilities()).state,'read_only');
  assert.equal((await p.retainBatch({items:[],operation_id:'ignored'})).state,'disabled');
  const bad=createHindsightProvider({config:hindsightConfig(),fetch:async()=>new Response('',{status:401})});
  assert.equal((await bad.recall({query:'发布',scope_id:'personal',account_key:'account'})).state,'unavailable');
});
test('accepted retain preserves preselected UUID; timeout is unknown and does not retry',async()=>{
  const uuid='00000000-0000-4000-8000-000000000001';
  const io=hindsightFetch({reply:(path,init)=>path.endsWith('/memories')?{success:true,async:true,bank_id:'mail-fixture',operation_id:JSON.parse(init.body).operation_id}:{operation_id:uuid,status:'completed'}});
  const p=createHindsightProvider({config:hindsightConfig({allow_write:true}),fetch:io.fetch});
  const r=await p.retainBatch({items:[{content:'rule',document_id:'doc',metadata:{zymail_scope:'personal'},tags:['account','scope']}],operation_id:uuid});
  assert.equal(r.state,'accepted');assert.equal(r.usage,'unknown');assert.equal(io.calls.at(-1).body.operation_id,uuid);
  assert.equal((await p.readOperation({operation_id:uuid})).state,'verified');
  const failed=hindsightFetch({reply:()=>{throw new Error('sensitive network error');}});
  const q=createHindsightProvider({config:hindsightConfig({allow_write:true}),fetch:failed.fetch});
  const result=await q.retainBatch({items:[{content:'rule',document_id:'doc',metadata:{zymail_scope:'personal'}}],operation_id:uuid});
  assert.equal(result.effect_state,'unknown');assert.doesNotMatch(JSON.stringify(result),/sensitive network/);assert.equal(failed.calls.length,3);
});
test('budgets only decrease and credential values never enter results',async()=>{
  const r=resolveHindsightConfig(hindsightConfig({recall_timeout_ms:9999,recall_max_tokens:9000,sync_max_documents_per_day:30}));
  assert.equal(r.config.recall_timeout_ms,3000);assert.equal(r.config.recall_max_tokens,1500);assert.equal(r.config.sync_max_documents_per_day,10);
  const io=hindsightFetch();const p=createHindsightProvider({config:hindsightConfig({credential_service:'mail-memory',credential_account:'me'}),fetch:io.fetch,credentialReader:()=> 'private-fixture-key'});
  const caps=await p.capabilities();assert.equal(io.calls[0].headers.Authorization,'Bearer private-fixture-key');assert.doesNotMatch(JSON.stringify(caps),/private-fixture-key/);
});
test('redirect, bank loss and a bounded timeout each degrade once without a probe write',async()=>{
  for(const response of [new Response('',{status:302}),new Response('',{status:404})]){
    let calls=0;const p=createHindsightProvider({config:hindsightConfig(),fetch:async()=>{calls++;return response;}});
    assert.equal((await p.recall({query:'审核',scope_id:'personal',account_key:'account'})).state,'unavailable');assert.equal(calls,1);
  }
  let calls=0;const p=createHindsightProvider({config:hindsightConfig({recall_timeout_ms:20}),fetch:()=>{calls++;return new Promise(()=>{});}});
  assert.equal((await p.recall({query:'审核',scope_id:'personal',account_key:'account'})).state,'unavailable');assert.equal(calls,1);
  const invalid=resolveHindsightConfig(hindsightConfig({scopes:['foreign']})).config;
  assert.equal((await createHindsightProvider({config:invalid,fetch:()=>assert.fail('invalid resolved config must stay disabled')}).capabilities()).configured,false);
});
