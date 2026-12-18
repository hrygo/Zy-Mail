import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKnowledgeTrustPolicyService } from '../src/knowledge/trust-policy.js';
import Fastify from 'fastify';
import { workspaceRoutes } from '../src/webui/routes/workspace.js';
import { createLocalSessionService } from '../src/workspace/local-session.js';
import { createRuntimeSigner } from '../src/knowledge/runtime.js';
import { createDatabase } from '../src/db/driver.js';
import { initSchema } from '../src/db/index.js';
test('trust channels default to empty and updates require a real human and exact policy version',t=>{
  const root=mkdtempSync(join(tmpdir(),'knowledge-policy-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const service=createKnowledgeTrustPolicyService({accountNamespace:'test',path:join(root,'policy.json')});
  assert.deepEqual(service.read().channels,[]);
  const command={expected_version:0,channels:[{channel_id:'rule',source_match:{sender:'rules@example.test'},knowledge_types:['formal_rule'],scope:'personal',enabled:true}]};
  assert.throws(()=>service.update({...command,principal:{kind:'agent',authenticated:true}}));
  const principal={kind:'human',authenticated:true,authority:'local_session'};
  assert.equal(service.update({...command,principal}).version,1);
  assert.throws(()=>service.update({...command,principal}),e=>e.code==='REVISION_CONFLICT');
  assert.throws(()=>service.update({...command,expected_version:1,channels:[{...command.channels[0],source_match:{sender:''}}],principal}));
});
test('HTTP policy and maintenance grants require the protected same-origin human session',async t=>{
  const root=mkdtempSync(join(tmpdir(),'policy-http-')),db=createDatabase(':memory:');initSchema(db);
  const host='127.0.0.1:12345',sessionService=createLocalSessionService({allowedHosts:[host]});
  const service=createKnowledgeTrustPolicyService({accountNamespace:'test',path:join(root,'policy.json')});
  const app=Fastify();await app.register(workspaceRoutes,{db,sessionService,knowledgePolicyService:service,
    knowledgeSigner:createRuntimeSigner({keyPath:join(root,'key'),allowKeyCreation:true})});await app.ready();
  t.after(async()=>{await app.close();db.close();rmSync(root,{recursive:true,force:true});});
  const headers={host,'content-type':'application/json','x-zymail-ui':'1','sec-fetch-site':'same-origin',origin:`http://${host}`};
  assert.equal((await app.inject({method:'GET',url:'/api/workspace/knowledge-policy',headers:{host}})).statusCode,401);
  assert.equal((await app.inject({method:'GET',url:'/api/workspace/hindsight-status',headers:{host}})).statusCode,401);
  const {cookie}=sessionService.bootstrap({host,origin:`http://${host}`,fetchSite:'same-origin',contentType:'application/json',clientKind:'local',nonce:sessionService.issueBootstrapNonce(host)});
  const status=await app.inject({method:'GET',url:'/api/workspace/hindsight-status',headers:{host,cookie}});
  assert.equal(status.statusCode,200);assert.equal(status.json().state,'sync_deferred');
  const payload={expected_version:0,channels:[]};
  assert.equal((await app.inject({method:'PUT',url:'/api/workspace/knowledge-policy',headers:{host,cookie,'content-type':'application/json'},payload})).statusCode,403);
  const saved=await app.inject({method:'PUT',url:'/api/workspace/knowledge-policy',headers:{...headers,cookie},payload});
  assert.equal(saved.statusCode,200);assert.equal(saved.json().version,1);
  assert.equal((await app.inject({method:'PUT',url:'/api/workspace/knowledge-policy',headers:{...headers,cookie},payload})).statusCode,409);
  const command={request_id:'req_grant_http_123',scope_id:'personal',action:'create',title:'指定维护结论',claim:'维护已确认的说明',document:{schema_version:1,blocks:[]},
    citations:[],kind:'fact',sensitivity:'normal',capture_context:{mode:'explicit_agent'}};
  const issued=await app.inject({method:'POST',url:'/api/workspace/knowledge-maintenance-grants',headers:{...headers,cookie},payload:{command,target_principal_id:'local_cli'}});
  assert.equal(issued.statusCode,200,issued.body);assert.equal(issued.json().status,'issued');
});
