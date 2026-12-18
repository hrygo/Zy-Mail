import assert from 'node:assert/strict';
import test from 'node:test';
import { planDailyAnalysisShards } from '../src/services/daily-analysis-shards.js';
test('shards preserve global identities, code-point offsets and bounded overlap',()=>{
  const pack={run_id:'run',emails:[{message_id:'a',thread_id:'t',text:'😀'.repeat(600)},{message_id:'b',text:'乙'.repeat(10)}]};
  const result=planDailyAnalysisShards({pack,maxChars:512,overlapChars:8});
  assert.equal(result.state,'sharded');
  assert.deepEqual([...new Set(result.shards.flatMap(s=>s.parts.map(p=>p.message_id)))],['a','b']);
  const parts=result.shards.flatMap(s=>s.parts).filter(p=>p.message_id==='a');
  assert.equal(parts[0].start,0);assert.equal(parts.at(-1).end,600);
  assert.equal(parts[0].end-parts[1].start,8);
  assert.equal(planDailyAnalysisShards({pack,maxChars:8,maxShards:2,overlapChars:1}).state,'too_large');
});
