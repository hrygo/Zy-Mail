import assert from 'node:assert/strict';
import test from 'node:test';
import { createKnowledgeTestDb } from './helpers/knowledge-v2-fixtures.js';
import { createWriteService } from '../src/knowledge/write.js';
import { createSearchService } from '../src/knowledge/search.js';
import { createTermService } from '../src/knowledge/terms.js';
import { createCursorService } from '../src/knowledge/cursor.js';
import { createPrincipal } from '../src/knowledge/policy.js';

const principal = createPrincipal({ principal_id:'agent-test', kind:'agent', scopes:['personal'],
  capabilities:['knowledge_read','knowledge_write'], clearance:'normal' });
function fixture(t) {
  const db=createKnowledgeTestDb(); t.after(()=>db.close());
  const writes=createWriteService({db});
  for(let i=0;i<10;i++) {
    const result=writes.execute({principal:{...principal,clearance:'restricted'},commands:[{
      action:'create',request_id:`req_searchcase_${i}`,scope_id:'personal',kind:'rule',
      title:`部署规则${i}`,claim:'部署须经过验证',document:{schema_version:1,blocks:[]},citations:[],
      sensitivity:i<3?'restricted':'normal',capture_context:{mode:'explicit_agent'},
    }]}).results[0];
    assert.equal(result.outcome,'created');
  }
  return {db,search:createSearchService({db,index:createTermService({db}),
    cursors:createCursorService({db,secret:'synthetic-test-secret'})})};
}
for(const purpose of ['browse','deduplicate']) test(`${purpose} pages only visible results and terminates`,t=>{
  const {search}=fixture(t); let cursor=null,ids=[];
  for(let page=0;page<6;page++) {
    const r=search.search({principal,scope_id:'personal',purpose,query:purpose==='browse'?'':'部署',limit:2,cursor});
    ids.push(...r.items.map(x=>x.entry_id));
    if(!r.next_cursor) { assert.equal(r.search_complete,true); break; }
    assert.equal(r.search_complete,false); cursor=r.next_cursor;
  }
  assert.equal(ids.length,7); assert.equal(new Set(ids).size,7);
});
test('a query exceeding the token budget is never complete',t=>{
  const {search}=fixture(t);
  const r=search.search({principal,scope_id:'personal',purpose:'deduplicate',
    query:Array.from({length:140},(_,i)=>`word${i}`).join(' ')});
  assert.equal(r.search_complete,false); assert.equal(r.coverage,'query_truncated');
});
test('ordinary multiword Chinese deduplication searches the entire query and reports its budget',t=>{
  const {db,search}=fixture(t);
  createWriteService({db}).execute({principal,commands:[{
    action:'create',request_id:'req_search_tail',scope_id:'personal',kind:'rule',
    title:'齿轮制度',claim:'与其他词无关',document:{schema_version:1,blocks:[]},citations:[],
    sensitivity:'normal',capture_context:{mode:'explicit_agent'},
  }]});
  const r=search.search({principal,scope_id:'personal',purpose:'deduplicate',
    query:'企业级IT架构 白皮书 架构治理 架构原则 齿轮',limit:50});
  assert.equal(r.coverage,'complete'); assert.equal(r.search_complete,true);
  assert.ok(r.items.some(item=>item.title==='齿轮制度'));
  assert.ok(r.tokens_total>16); assert.equal(r.tokens_used,r.tokens_total); assert.ok(r.max_tokens>=r.tokens_total);
});
test('expired-filter changes invalidate a cursor',t=>{
  const {search}=fixture(t);
  const base={principal,scope_id:'personal',purpose:'browse',query:'',limit:2};
  const first=search.search(base);
  assert.throws(()=>search.search({...base,cursor:first.next_cursor,include_expired:true}),{code:'CURSOR_STALE'});
});
