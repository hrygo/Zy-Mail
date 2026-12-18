import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntimeSigner } from '../src/knowledge/runtime.js';
import { issueDailySourceContext, resolveDailySourceRef } from '../src/services/daily-source-context.js';
import { createDatabase } from '../src/db/driver.js';
import { createSchemaV2 } from '../src/db/schema-v2.js';
import { createKnowledgeRuntime } from '../src/knowledge/runtime.js';
import { createObjectStore } from '../src/workspace/object-store.js';
import { createResourceService } from '../src/knowledge/resources.js';
import { runV2Migrations } from '../src/upgrade/v2.js';

test('source references are scoped to the submitted local run and account',t=>{
  const root=mkdtempSync(join(tmpdir(),'daily-source-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const signer=createRuntimeSigner({keyPath:join(root,'key'),allowKeyCreation:true});
  const briefing={pipeline:'daily',run_id:'daily-test',cursor:{start_exclusive:0,end_inclusive:1},
    emails:[{message_id:'mail-test',api_mid:'api-test',mail_index:1,level:'P0',subject:'规则',text:'每次发布需要审查'}]};
  const evidence=issueDailySourceContext({briefing,accountNamespace:'test-account',signer});
  const sourceRef=evidence.items[0].source_ref;
  const principal={principal_id:'test',scopes:['personal'],capabilities:['knowledge_write']};
  const runContext={briefing,accountNamespace:'test-account'};
  assert.deepEqual(resolveDailySourceRef({sourceRef,runContext,principal,signer}).locator,
    {account_key:'test-account',api_mid:'api-test'});
  for(const altered of [{...runContext,accountNamespace:'another'},
    {...runContext,briefing:{...briefing,run_id:'another'}},
    {...runContext,briefing:{...briefing,emails:[{...briefing.emails[0],text:'changed'}]}}])
    assert.throws(()=>resolveDailySourceRef({sourceRef,runContext:altered,principal,signer}));
  assert.throws(()=>resolveDailySourceRef({sourceRef,runContext,principal:null,signer}));
  assert.throws(()=>resolveDailySourceRef({sourceRef:{...sourceRef,locator:{account_key:'another'}},runContext,principal,signer}));
});

test('a run reference captures an immutable source without changing the replay request',async t=>{
  const root=mkdtempSync(join(tmpdir(),'daily-capture-'));
  const db=createDatabase(':memory:'); createSchemaV2(db,{appVersion:'test'});
  runV2Migrations(db);
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  db.prepare("INSERT INTO emails (id,api_mid,message_id,subject,text_body,direction) VALUES (1,'api-test','mail-test','规则','每次发布需要审查','inbound')").run();
  const briefing={pipeline:'daily',run_id:'daily-test',cursor:{start_exclusive:0,end_inclusive:1},
    emails:[{message_id:'mail-test',api_mid:'api-test',mail_index:1,level:'P0',subject:'规则',text:'每次发布需要审查'}]};
  const objects=createObjectStore({root:join(root,'objects'),tmpRoot:join(root,'tmp')});
  const resources=createResourceService({db,objects,root:join(root,'resources')});
  const runtime=createKnowledgeRuntime({db,resources,accountNamespace:'test-account',keyPath:join(root,'key'),allowKeyCreation:true,
    loadRunContext:()=>({briefing,accountNamespace:'test-account'})});
  const evidence=issueDailySourceContext({briefing,accountNamespace:'test-account',signer:runtime.signer,
    loadEmail:()=>db.prepare('SELECT * FROM emails WHERE id=1').get()});
  const principal={principal_id:'test',kind:'human',authority:'local_session',authenticated:true,scopes:['personal'],capabilities:['knowledge_write','knowledge_read'],clearance:'restricted'};
  const command={request_id:'req_daily_source_test',scope_id:'personal',action:'create',title:'发布审查规则',claim:'每次发布需要审查',
    kind:'fact',sensitivity:'normal',capture_context:{mode:'human'},
    document:{schema_version:1,blocks:[{id:'bk_test',kind:'paragraph',text:'每次发布需要审查',citation_ids:['ct_test']}]},
    citations:[{id:'ct_test',excerpt:'每次发布需要审查',source_ref:evidence.items[0].source_ref}]};
  const written=await runtime.writer.execute({principal,commands:[command]});
  assert.equal(written.results[0].outcome,'created',JSON.stringify(written));
  assert.equal(runtime.operations.get(written.results[0].operation_id).status,'succeeded');
  const citation=JSON.parse(db.prepare('SELECT citations_json FROM knowledge_revisions WHERE entry_id = ?').get(written.results[0].entry_id).citations_json)[0];
  const source=runtime.read.read({principal,scope_id:'personal',items:[{source_version_id:citation.source_version_id,view:'source'}]});
  assert.equal(source.items[0].verification,'captured');
  assert.equal((await runtime.writer.execute({principal,commands:[command]})).results[0].outcome,'replayed');
});
