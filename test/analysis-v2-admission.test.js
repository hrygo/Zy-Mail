import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateAnalysisAgainstBriefing } from '../src/contracts/index.js';
export const briefing=JSON.parse(readFileSync(new URL('./fixtures/contracts/briefing-v2.json',import.meta.url),'utf8'));
export const context={run_id:briefing.run_id,fingerprint:'context-test',tasks:[]};
export const evidence={run_id:briefing.run_id,refs:briefing.emails.map(e=>({ref_id:`mail:${e.mail_index}`,message_id:e.message_id,read_ranges:[{start:0,end:10}],text:'可核对的事实'}))};
export const analysis={schema_version:2,pipeline:'daily',run_id:briefing.run_id,counts:{total:2,p0:1,p1:1,p2:0},
  context_fingerprint:context.fingerprint,summary:'需要审核；抄送邮件仍保留风险和期限。',
  messages:briefing.emails.map(e=>({message_id:e.message_id,mail_index:e.mail_index,level:e.level,subject:e.subject,
    facts:['可核对的事实'],interpretation:'本次判断',action_state:'optional',knowledge_assessment:{decision:'not_reusable',reason:'一次性安排'}})),connections:[],knowledge_proposals:[],
  actions:[{message_id:briefing.emails[0].message_id,description:'审核本次材料并确认结论',priority:'high',deadline:null,deadline_sources:[],disposition:'create',
    outcome:'审核结论',responsibility:{kind:'perform',evidence_refs:[evidence.refs[0].ref_id]},evidence_refs:[evidence.refs[0].ref_id],existing_action:null}]};
test('v2 admits concrete responsibility and preserves suggestions without task admission',()=>{
  assert.equal(validateAnalysisAgainstBriefing(analysis,briefing,{context,evidence}),analysis);
  const suggestion={...analysis,actions:[{...analysis.actions[0],disposition:'suggest',responsibility:null,outcome:null,evidence_refs:[]}]};
  assert.doesNotThrow(()=>validateAnalysisAgainstBriefing(suggestion,briefing,{context,evidence}));
});
test('v2 rejects missing responsibility, unread evidence, wrong order, P2 actions and omitted assessments',()=>{
  for(const change of [a=>a.actions[0].responsibility=null,a=>a.actions[0].evidence_refs=['attachment:unread'],
    a=>a.messages.reverse(),a=>delete a.messages[1].knowledge_assessment]){
    const a=structuredClone(analysis);change(a);assert.throws(()=>validateAnalysisAgainstBriefing(a,briefing,{context,evidence}));
  }
  const p2={...briefing,emails:briefing.emails.map((e,i)=>i?e:{...e,level:'P2'})};
  const a=structuredClone(analysis);a.counts={total:2,p0:0,p1:1,p2:1};a.messages[0].level='P2';
  assert.throws(()=>validateAnalysisAgainstBriefing(a,p2,{context,evidence}));
});
