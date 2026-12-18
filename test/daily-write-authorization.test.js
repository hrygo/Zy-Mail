import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createDatabase } from '../src/db/driver.js';
import { createSchemaV2 } from '../src/db/schema-v2.js';
import { runV2Migrations } from '../src/upgrade/v2.js';
import { createKnowledgeRuntime } from '../src/knowledge/runtime.js';
import { createLocalCliPrincipal,createLocalAgentPrincipal,createLocalKnowledgePrincipal } from '../src/knowledge/policy.js';
import { issueMaintenanceGrant } from '../src/knowledge/maintenance-grants.js';
const command=i=>({request_id:`req_authorization_${i}`,scope_id:'personal',action:'create',title:`结论${i}`,claim:`可复用结论${i}`,
  document:{schema_version:1,blocks:[{id:'bk_test',kind:'paragraph',text:'可核对说明',citation_ids:[]}]},citations:[],kind:'rule',sensitivity:'normal',capture_context:{mode:'human'}});
test('process principals cannot impersonate human writes; scoped human and exact maintenance remain available',async t=>{
  const root=mkdtempSync(join(tmpdir(),'write-authorization-')),db=createDatabase(':memory:');createSchemaV2(db);runV2Migrations(db);
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  let captures=0;
  const runtime=createKnowledgeRuntime({db,accountNamespace:'test',keyPath:join(root,'key'),allowKeyCreation:true,
    runtimePaths:{workspaceCache:root,knowledgeTrustPolicy:join(root,'policy.json')},resources:{registerObject:()=>{captures++;throw new Error('unnecessary capture');}}});
  const agents=[createLocalCliPrincipal(),createLocalAgentPrincipal({actor:'test'}),{principal_id:'http-agent',kind:'agent',authority:'local_process',scopes:['personal'],capabilities:['knowledge_read','knowledge_write'],clearance:'restricted'}];
  for(const [i,principal] of agents.entries())for(const mode of ['human','daily','explicit_agent']){
    const c={...command(`${i}_${mode}`),capture_context:{mode}};
    assert.equal((await runtime.writer.execute({principal,commands:[c]})).results[0].error.code,'CAPABILITY_DENIED');
  }
  assert.equal(captures,0);
  const human=createLocalKnowledgePrincipal({session:{authenticated:true}});
  assert.equal((await runtime.writer.execute({principal:human,commands:[command('human')]})).results[0].outcome,'created');
  const c={...command('maintenance'),capture_context:{mode:'explicit_agent'}};
  const grantRef=issueMaintenanceGrant({humanPrincipal:human,targetPrincipalId:agents[0].principal_id,command:c,scopeId:'personal',expiresAt:new Date(Date.now()+60000).toISOString(),signer:runtime.signer});
  const granted={...c,capture_context:{...c.capture_context,maintenance_grant_ref:grantRef}};
  assert.equal((await runtime.writer.execute({principal:agents[0],commands:[granted]})).results[0].outcome,'created');
  assert.equal((await runtime.writer.execute({principal:agents[0],commands:[granted]})).results[0].outcome,'replayed');
  assert.equal((await runtime.writer.execute({principal:agents[0],commands:[{...granted,request_id:'req_changed_key_123'}]})).results[0].error.code,'CAPABILITY_DENIED');
  assert.equal(db.prepare("SELECT count(*) AS n FROM workspace_operations WHERE quota_state='consumed'").get().n,0);
});
