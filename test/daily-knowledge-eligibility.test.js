import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateDailyKnowledge } from '../src/knowledge/daily-capture.js';
const proposal={proposal_id:'proposal_rule',claim:'项目发布持续执行双人审核',type:'formal_rule',scope:'personal',evidence_refs:['mail:1'],
  validity:{expected_valid_days:null,valid_until:null,review_after:null,basis_refs:['mail:1'],basis:'制度持续执行直至被替代'},reuse_reason:'后续每次发布决定审核方式'};
const evidence={refs:[{ref_id:'mail:1',source_kind:'email',api_mid:'mid1',message_id:'m1',sender:'rules@example.test',original:true,source_date:'2026-11-01',thread_id:'t1',
  source_ref:{source_kind:'email',run_source_ref:'signed'},read_ranges:[{start:0,end:25,text:'本制度持续执行，直至正式替代。'}]}]};
const policy={channels:[{channel_id:'release',source_match:{sender:'rules@example.test'},knowledge_types:['formal_rule'],scope:'personal',enabled:true}]};
test('a trusted original continuing rule qualifies once; project/date alone do not disqualify',()=>{
  assert.equal(evaluateDailyKnowledge({proposal,evidence,trustPolicy:policy}).eligible,true);
  assert.equal(evaluateDailyKnowledge({proposal,evidence,trustPolicy:{channels:[]}}).eligible,false);
  assert.equal(evaluateDailyKnowledge({proposal,evidence:{refs:[{...evidence.refs[0],original:false}]},trustPolicy:policy}).eligible,false);
});
test('observations require independent original support; forwarded repetitions do not count',()=>{
  const p={...proposal,type:'observation',evidence_refs:['mail:1','mail:2'],validity:{...proposal.validity,expected_valid_days:90,basis_refs:['mail:1','mail:2']}};
  const second={...evidence.refs[0],ref_id:'mail:2',api_mid:'mid2',message_id:'m2',thread_id:'t2',source_date:'2026-11-04'};
  assert.equal(evaluateDailyKnowledge({proposal:p,evidence:{refs:[...evidence.refs,second]},trustPolicy:{channels:[]}}).eligible,true);
  assert.equal(evaluateDailyKnowledge({proposal:p,evidence:{refs:[...evidence.refs,{...second,thread_id:'t1',source_date:'2026-11-01'}]},trustPolicy:{channels:[]}}).eligible,false);
  assert.equal(evaluateDailyKnowledge({proposal:p,evidence:{refs:[{...evidence.refs[0],original:false},{...second,original:false}]},trustPolicy:policy}).eligible,false);
});
