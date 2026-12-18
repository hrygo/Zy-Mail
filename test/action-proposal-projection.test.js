import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildActionItems,buildFeishuEnvelope } from '../src/artifacts/builders.js';
test('only admitted create proposals become formal actions; related and suggestions remain explanations',()=>{
  const briefing=JSON.parse(readFileSync(new URL('./fixtures/contracts/briefing-v2.json',import.meta.url),'utf8'));
  const context={run_id:briefing.run_id,fingerprint:'test',tasks:[{action_id:1,version:2,status:'done'}]};
  const ref=`mail:${briefing.emails[0].mail_index}`,evidence={run_id:briefing.run_id,refs:[{ref_id:ref,message_id:briefing.emails[0].message_id,read_ranges:[{start:0,end:1}]}]};
  const base={message_id:briefing.emails[0].message_id,description:'审核材料',priority:'normal',deadline:null,deadline_sources:[],disposition:'create',outcome:'审核结论',
    responsibility:{kind:'perform',evidence_refs:[ref]},evidence_refs:[ref],existing_action:null};
  const analysis={schema_version:2,pipeline:'daily',run_id:briefing.run_id,counts:{total:2,p0:1,p1:1,p2:0},summary:'包含期限核对与建议',context_fingerprint:'test',
    messages:briefing.emails.map(e=>({...e,facts:['事实'],interpretation:'解读',action_state:'none',knowledge_assessment:{decision:'not_reusable',reason:'一次性安排'}})),connections:[],knowledge_proposals:[],
    actions:[base,{...base,description:'已有关联任务',disposition:'relate',existing_action:{action_id:1,version:2}},
      {...base,description:'可选订阅',disposition:'suggest',responsibility:null,outcome:null,evidence_refs:[]}]};
  const result=buildActionItems({briefing,analysis,context,evidence});
  assert.equal(result[0].items.length,1);assert.equal(result[0].items[0].description,'审核材料');
  const card=JSON.stringify(buildFeishuEnvelope({briefing,analysis,context,evidence}));
  assert.match(card,/可选订阅/);assert.match(card,/已有关联任务/);
  assert.throws(()=>buildActionItems({briefing,analysis}));
});
