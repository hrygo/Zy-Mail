import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync,writeFileSync,mkdirSync } from 'node:fs';
import { join,resolve } from 'node:path';
import { recordPipelineEvent } from '../src/services/pipeline-telemetry.js';
import { dailyValueFixture } from './helpers/daily-value-fixture.js';

for(const knowledgeFails of [false,true]) test(`v2 local flow deploys only admitted tasks, knowledge failure=${knowledgeFails}`,async t=>{
  const fx=await dailyValueFixture(t);
  writeFileSync(join(fx.root,'config.toml'),'[obsidian]\ndaily_digest = false\n');
  mkdirSync(fx.runtimePaths.obsidianOut,{recursive:true});
  writeFileSync(join(fx.runtimePaths.obsidianOut,'.briefing-snapshot.json'),JSON.stringify(fx.briefing));
  const command=knowledgeFails?{...fx.command,claim:'unbound claim'}:fx.command;
  const written=await fx.runtime.writer.execute({principal:fx.principal,commands:[command]});
  assert.equal(written.results[0].outcome,knowledgeFails?'failed':'created');
  if(!knowledgeFails) assert.equal(fx.runtime.operations.operationResult(written.results[0].operation_id).status,'succeeded');
  for(const eventName of ['daily_started','briefing_ready','analysis_started','analysis_completed']) recordPipelineEvent(fx.db,{runId:fx.briefing.run_id,eventName});
  const run=(args)=>{
    const result=spawnSync(process.execPath,['bin/zy-mail.js',...args,'--agent-json'],{cwd:resolve(import.meta.dirname,'..'),
      env:{...process.env,NODE_ENV:'test',ZYMAIL_HOME:fx.root},encoding:'utf8'});
    assert.equal(result.status,0,result.stdout+'\n'+result.stderr);
    return JSON.parse(result.stdout);
  };
  const deployed=run(['deploy']);
  assert.equal(deployed.status,'ready',JSON.stringify(deployed));
  const verified=run(['pipeline','verify','--run-id',fx.briefing.run_id,'--require-deploy']);
  assert.equal(verified.data.ok,true,JSON.stringify(verified));
  const tasks=fx.db.prepare('SELECT id,description,status,version FROM action_items ORDER BY id').all();
  assert.equal(tasks.length,2);
  assert.deepEqual({...tasks[0]},{id:1,description:'已有材料协调',status:'pending',version:0});
  assert.equal(tasks[1].description,'审核本次材料并确认结论');
  const manifest=JSON.parse(readFileSync(fx.runtimePaths.artifactManifest,'utf8'));
  assert.equal(manifest.analysis_contract,'agent-analysis-v2');assert.deepEqual(manifest.files.markdown,[]);
  const card=readFileSync(fx.runtimePaths.feishuCard,'utf8');
  assert.match(card,/2026-11-20/);assert.doesNotMatch(card,/knowledge_screening|CAPABILITY_DENIED|capture_context_ref/);
  assert.equal(deployed.data.steps.feishu?.status??'skipped','skipped');
});
test('distinct full outcomes survive a shared long description prefix and deploy replay',async t=>{
  const {submitDailyAnalysis}=await import('../src/services/daily-analysis-submission.js');const fx=await dailyValueFixture(t);
  const analysis={...fx.analysis,knowledge_proposals:[],actions:['甲','乙'].map(letter=>({...fx.analysis.actions[0],description:'本次材料核对'.repeat(120)+letter,outcome:`交付审查报告${letter}`}))};
  submitDailyAnalysis({db:fx.db,analysis,principal:fx.principal,signer:fx.runtime.signer,context:fx.context,pages:fx.context.pages,pack:fx.pack,
    runContext:{briefing:fx.briefing,accountNamespace:'test'},analysisPath:fx.runtimePaths.agentAnalysis,evidencePath:fx.runtimePaths.analysisEvidence,trustPolicyService:fx.policy});
  mkdirSync(fx.runtimePaths.obsidianOut,{recursive:true});writeFileSync(join(fx.runtimePaths.obsidianOut,'.briefing-snapshot.json'),JSON.stringify(fx.briefing));
  writeFileSync(join(fx.root,'config.toml'),'[obsidian]\ndaily_digest = false\n');
  for(const eventName of ['daily_started','briefing_ready','analysis_started','analysis_completed'])recordPipelineEvent(fx.db,{runId:fx.briefing.run_id,eventName});
  const run=()=>{
    const r=spawnSync(process.execPath,['bin/zy-mail.js','deploy','--agent-json'],{cwd:resolve(import.meta.dirname,'..'),env:{...process.env,NODE_ENV:'test',ZYMAIL_HOME:fx.root},encoding:'utf8'});
    assert.equal(r.status,0,r.stdout+'\n'+r.stderr);return JSON.parse(r.stdout);
  };
  assert.equal(run().status,'ready');const rows=fx.db.prepare('SELECT description,outcome,admission_key FROM action_items WHERE admission_key IS NOT NULL ORDER BY outcome').all();
  assert.equal(rows.length,2);assert.equal(rows[0].description.length,analysis.actions[0].description.length);
  assert.deepEqual(new Set(rows.map(r=>r.outcome)),new Set(['交付审查报告甲','交付审查报告乙']));assert.notEqual(rows[0].admission_key,rows[1].admission_key);
  assert.equal(run().code,'DEPLOY_ALREADY_DONE');assert.equal(fx.db.prepare('SELECT count(*) AS n FROM action_items').get().n,3);
});
