import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareDailyAnalysisContext,readDailyContextPage } from '../src/services/daily-analysis-context.js';
import { createRuntimeSigner } from '../src/knowledge/runtime.js';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertContract } from '../src/contracts/index.js';
test('empty windows perform no background calls; nonempty background is bounded and explicit',async()=>{
  let calls=0;
  const local={tasks:async()=>{calls++;return {items:Array.from({length:20},(_,i)=>({action_id:i+1,version:1,status:'pending',description:'审核'})),complete:true};},
    knowledge:async()=>{calls++;throw new Error('unavailable');}};
  const principal={principal_id:'test',scopes:['personal'],capabilities:['knowledge_read'],clearance:'restricted'};
  const briefing={pipeline:'daily',run_id:'run',cursor:{start_exclusive:0,end_inclusive:0},emails:[]};
  await prepareDailyAnalysisContext({briefing,principal,local});assert.equal(calls,0);
  const c=await prepareDailyAnalysisContext({briefing:{...briefing,emails:[{message_id:'m',text:'审核',subject:'流程'}]},principal,local});
  assert.equal(c.tasks.length,12);assert.equal(c.coverage.tasks.state,'truncated');
  assert.equal(c.coverage.local_knowledge.state,'unavailable');assert.equal(c.coverage.hindsight.state,'disabled');
  assert.ok(Buffer.byteLength(JSON.stringify(c))<16384);
});
test('continuations are frozen, signed and reject another run or principal',async t=>{
  const root=mkdtempSync(join(tmpdir(),'daily-context-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const signer=createRuntimeSigner({keyPath:join(root,'key'),allowKeyCreation:true});
  const principal={principal_id:'test',scopes:['personal'],capabilities:['knowledge_read'],clearance:'restricted'};
  const briefing={pipeline:'daily',run_id:'run',emails:[{message_id:'m',text:'正文'}]};
  const local={tasks:()=>({items:Array.from({length:15},(_,i)=>({action_id:i,version:1})),complete:true}),knowledge:()=>({items:[],complete:true})};
  const context=await prepareDailyAnalysisContext({briefing,principal,local,signer});
  assertContract('daily-analysis-context-v1',context);
  const input={run_id:'run',section:'tasks',cursor:context.next_refs.tasks};
  const args={context,pages:context.pages,briefing,principal,signer,input};
  assert.equal(readDailyContextPage(args).items.length,3);
  assert.throws(()=>readDailyContextPage({...args,principal:{...principal,principal_id:'other'}}));
  assert.throws(()=>readDailyContextPage({...args,briefing:{...briefing,run_id:'other'}}));
});
