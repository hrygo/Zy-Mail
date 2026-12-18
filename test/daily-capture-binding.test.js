import test from 'node:test';
import assert from 'node:assert/strict';
import { dailyValueFixture } from './helpers/daily-value-fixture.js';
test('validated daily knowledge is captured once, quota-bound and immutable across retries',async t=>{
  const fx=await dailyValueFixture(t);
  assert.equal(fx.submitted.knowledge_screening[0].eligible,true);
  const result=await fx.runtime.writer.execute({principal:fx.principal,commands:[fx.command]});
  assert.equal(result.results[0].outcome,'created',JSON.stringify(result));
  const operation=fx.runtime.operations.operationResult(result.results[0].operation_id);
  assert.equal(operation.status,'succeeded');
  assert.equal(fx.db.prepare("SELECT count(*) AS n FROM workspace_operations WHERE quota_state='consumed'").get().n,1);
  assert.equal((await fx.runtime.writer.execute({principal:fx.principal,commands:[fx.command]})).results[0].outcome,'replayed');
  assert.equal((await fx.runtime.writer.execute({principal:fx.principal,commands:[{...fx.command,request_id:'req_changed_binding_123'}]})).results[0].error.code,'CAPABILITY_DENIED');
  assert.equal((await fx.runtime.writer.execute({principal:fx.principal,commands:[{...fx.command,capture_context:{...fx.command.capture_context,mode:'human'}}]})).results[0].error.code,'IDEMPOTENCY_CONFLICT');
});
test('substantive daily revision retains reader-projected citations regardless of JSON key order',async t=>{
  const {submitDailyAnalysis}=await import('../src/services/daily-analysis-submission.js');const fx=await dailyValueFixture(t);
  const created=(await fx.runtime.writer.execute({principal:fx.principal,commands:[fx.command]})).results[0];
  const previous=fx.runtime.read.read({principal:fx.principal,scope_id:'personal',items:[{entry_id:created.entry_id,view:'document'}]}).items[0];
  const claim='项目正式发布执行双人审核',analysis={...fx.analysis,knowledge_proposals:[{...fx.analysis.knowledge_proposals[0],proposal_id:'proposal_rule_revision',claim}]};
  const submitted=submitDailyAnalysis({db:fx.db,analysis,principal:fx.principal,signer:fx.runtime.signer,context:fx.context,pages:fx.context.pages,pack:fx.pack,
    runContext:{briefing:fx.briefing,accountNamespace:'test'},analysisPath:fx.runtimePaths.agentAnalysis,evidencePath:fx.runtimePaths.analysisEvidence,trustPolicyService:fx.policy});
  const grant=submitted.capture_contexts[0];
  const command={request_id:grant.request_id,scope_id:'personal',action:'revise',entry_id:created.entry_id,expected_revision_id:created.revision_id,
    patch:{claim,citations:[...previous.citations,{...fx.command.citations[0],id:'ct_new'}]},
    capture_context:{mode:'daily',run_id:fx.briefing.run_id,proposal_id:grant.proposal_id,capture_context_ref:grant.capture_context_ref}};
  const result=await fx.runtime.writer.execute({principal:fx.principal,commands:[command]});assert.equal(result.results[0].outcome,'revised',JSON.stringify(result));
});
