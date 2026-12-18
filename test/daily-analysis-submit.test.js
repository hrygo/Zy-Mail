import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync,mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDatabase } from '../src/db/driver.js';
import { createSchemaV2 } from '../src/db/schema-v2.js';
import { createRuntimeSigner } from '../src/knowledge/runtime.js';
import { issueDailySourceContext } from '../src/services/daily-source-context.js';
import { buildDailyAnalysisPack } from '../src/services/daily-analysis-pack.js';
import { prepareDailyAnalysisContext } from '../src/services/daily-analysis-context.js';
import { submitDailyAnalysis,verifySubmittedEvidence } from '../src/services/daily-analysis-submission.js';
test('submission atomically persists verified evidence, stable candidate bindings and refuses forged receipts',async t=>{
  const root=mkdtempSync(join(tmpdir(),'daily-submit-')),db=createDatabase(':memory:');createSchemaV2(db,{appVersion:'test'});
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  const briefing=JSON.parse(readFileSync(new URL('./fixtures/contracts/briefing-v2.json',import.meta.url),'utf8'));
  for(const email of briefing.emails){email.api_mid=`api-${email.mail_index}`;db.prepare('INSERT INTO emails (id,message_id,api_mid,subject,date,text_body,direction) VALUES (?,?,?,?,?,?,?)')
    .run(email.mail_index,email.message_id,email.api_mid,email.subject,email.date,email.text,'inbound');}
  const principal={principal_id:'test',scopes:['personal'],capabilities:['knowledge_read','knowledge_write'],clearance:'restricted'};
  const signer=createRuntimeSigner({keyPath:join(root,'key'),allowKeyCreation:true});
  const context=await prepareDailyAnalysisContext({briefing,principal,signer,local:{tasks:()=>({items:[],complete:true}),knowledge:()=>({items:[],complete:true})}});
  const source=issueDailySourceContext({briefing,accountNamespace:'test',signer,loadEmail:mid=>db.prepare('SELECT * FROM emails WHERE api_mid=?').get(mid)});
  const pack=buildDailyAnalysisPack(briefing,{evidence:source});
  const analysis={schema_version:2,pipeline:'daily',run_id:briefing.run_id,counts:{total:2,p0:1,p1:1,p2:0},context_fingerprint:context.fingerprint,
    summary:'本次事务',messages:briefing.emails.map(e=>({...e,facts:['事实'],interpretation:'一次性安排',action_state:'none',knowledge_assessment:{decision:'not_reusable',reason:'一次性'}})),
    actions:[],connections:[],knowledge_proposals:[]};
  const args={db,analysis,runContext:{briefing,accountNamespace:'test'},principal,signer,context,pages:context.pages,pack,
    analysisPath:join(root,'analysis.json'),evidencePath:join(root,'evidence.json')};
  assert.throws(()=>submitDailyAnalysis({...args,read_receipts:['forged']}));
  const result=submitDailyAnalysis(args);assert.equal(result.analysis_contract,'agent-analysis-v2');
  const evidence=JSON.parse(readFileSync(args.evidencePath,'utf8'));
  assert.equal(verifySubmittedEvidence({...args,evidence,briefing}),evidence);
  assert.throws(()=>verifySubmittedEvidence({...args,evidence:{...evidence,refs:[]},briefing}));
  assert.equal(submitDailyAnalysis(args).analysis_hash,result.analysis_hash);
});
test('authorized MCP can consume CLI-issued context and submit v2 that the CLI builder verifies',async t=>{
  const {dailyValueFixture}=await import('./helpers/daily-value-fixture.js');
  const {createLocalAgentPrincipal}=await import('../src/knowledge/policy.js');
  const {readDailyContextPage}=await import('../src/services/daily-analysis-context.js');
  const {loadDeclaredAnalysisContext}=await import('../src/services/pipeline-artifacts.js');
  const fx=await dailyValueFixture(t),principal=createLocalAgentPrincipal({actor:'fixture-host'});
  const base={context:fx.context,pages:fx.context.pages,briefing:fx.briefing,principal,signer:fx.runtime.signer};
  assert.equal(readDailyContextPage({...base,input:{run_id:fx.briefing.run_id,section:'tasks'}}).items.length,1);
  const result=submitDailyAnalysis({...base,db:fx.db,analysis:fx.analysis,pack:fx.pack,runContext:{briefing:fx.briefing,accountNamespace:'test'},
    analysisPath:fx.runtimePaths.agentAnalysis,evidencePath:fx.runtimePaths.analysisEvidence,trustPolicyService:fx.policy});
  assert.equal(result.analysis_contract,'agent-analysis-v2');
  assert.equal(loadDeclaredAnalysisContext({paths:fx.runtimePaths,runId:fx.briefing.run_id,analysis:fx.analysis,briefing:fx.briefing}).context.run_id,fx.briefing.run_id);
  assert.throws(()=>readDailyContextPage({...base,principal:{...principal,scopes:[]},input:{run_id:fx.briefing.run_id,section:'tasks'}}));
});
test('signed fixed continuation candidates can be related in submit and restored builder validation',async t=>{
  const {dailyValueFixture}=await import('./helpers/daily-value-fixture.js');
  const {prepareDailyAnalysisContext,readDailyContextPage}=await import('../src/services/daily-analysis-context.js');
  const {writeFileSync}=await import('node:fs');
  const {loadDeclaredAnalysisContext}=await import('../src/services/pipeline-artifacts.js');
  const {buildActionItems}=await import('../src/artifacts/builders.js');
  const fx=await dailyValueFixture(t);
  const context=await prepareDailyAnalysisContext({briefing:fx.briefing,principal:fx.principal,signer:fx.runtime.signer,
    local:{tasks:()=>({items:Array.from({length:15},(_,i)=>({action_id:i+1,version:0})),complete:true}),knowledge:()=>({items:[],complete:true})}});
  const page=readDailyContextPage({context,pages:context.pages,briefing:fx.briefing,principal:fx.principal,signer:fx.runtime.signer,input:{run_id:fx.briefing.run_id,section:'tasks',cursor:context.next_refs.tasks}});
  assert.deepEqual(page.items.map(i=>i.action_id),[13,14,15]);
  const {createLocalAgentPrincipal}=await import('../src/knowledge/policy.js');const mcp=createLocalAgentPrincipal({actor:'fixture-host'});
  const request={context,pages:context.pages,briefing:fx.briefing,principal:mcp,signer:fx.runtime.signer};
  assert.throws(()=>readDailyContextPage({...request,input:{run_id:fx.briefing.run_id,section:'tasks',cursor:context.next_refs.tasks}}));
  const first=readDailyContextPage({...request,input:{run_id:fx.briefing.run_id,section:'tasks'}});
  assert.deepEqual(readDailyContextPage({...request,input:{run_id:fx.briefing.run_id,section:'tasks',cursor:first.next_cursor}}).items.map(i=>i.action_id),[13,14,15]);
  const analysis={...fx.analysis,context_fingerprint:context.fingerprint,actions:[{...fx.analysis.actions[1],existing_action:{action_id:13,version:0}}],knowledge_proposals:[]};
  const args={db:fx.db,analysis,principal:fx.principal,signer:fx.runtime.signer,context,pages:context.pages,pack:fx.pack,
    runContext:{briefing:fx.briefing,accountNamespace:'test'},analysisPath:fx.runtimePaths.agentAnalysis,evidencePath:fx.runtimePaths.analysisEvidence,trustPolicyService:fx.policy};
  assert.doesNotThrow(()=>submitDailyAnalysis(args));
  writeFileSync(fx.runtimePaths.analysisContext,JSON.stringify(context));writeFileSync(fx.runtimePaths.analysisContextPages,JSON.stringify(context.pages));
  const options=loadDeclaredAnalysisContext({paths:fx.runtimePaths,runId:fx.briefing.run_id,analysis,briefing:fx.briefing});
  assert.deepEqual(buildActionItems({briefing:fx.briefing,analysis,...options}),[]);
  assert.throws(()=>submitDailyAnalysis({...args,analysis:{...analysis,actions:[{...analysis.actions[0],existing_action:{action_id:99,version:0}}]}}));
});
test('completed runs freeze submitted analysis and replay without rewriting or new capture grants',async t=>{
  const {dailyValueFixture}=await import('./helpers/daily-value-fixture.js');const {statSync}=await import('node:fs');
  const fx=await dailyValueFixture(t),analysisBefore=statSync(fx.runtimePaths.agentAnalysis).mtimeMs,evidenceBefore=statSync(fx.runtimePaths.analysisEvidence).mtimeMs;
  fx.db.prepare("UPDATE pipeline_runs SET status='completed' WHERE run_id=?").run(fx.briefing.run_id);
  const input={db:fx.db,analysis:fx.analysis,principal:fx.principal,signer:fx.runtime.signer,context:fx.context,pages:fx.context.pages,pack:fx.pack,
    runContext:{briefing:fx.briefing,accountNamespace:'test'},analysisPath:fx.runtimePaths.agentAnalysis,evidencePath:fx.runtimePaths.analysisEvidence};
  assert.throws(()=>submitDailyAnalysis({...input,analysis:{...fx.analysis,summary:'Changed after deployment'}}),e=>e.code==='REVISION_CONFLICT');
  const replay=submitDailyAnalysis(input);assert.equal(replay.replayed,true);assert.deepEqual(replay.capture_contexts,[]);
  assert.equal(statSync(fx.runtimePaths.agentAnalysis).mtimeMs,analysisBefore);assert.equal(statSync(fx.runtimePaths.analysisEvidence).mtimeMs,evidenceBefore);
});
