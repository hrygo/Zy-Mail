import { evidenceHash } from './daily-source-context.js';
import { workflowDateFromRun } from './daily-workflow-state.js';

const DEFAULT_MAX_SHARDS = 8;
export const DAILY_WORKFLOW_PREVIEW_CHARS = 800;

/** Plans only. No model transport or automatic delegation is introduced. */
export function planDailyAnalysisShards({pack,maxChars=48000,maxShards=DEFAULT_MAX_SHARDS,overlapChars=256}) {
  if (!Number.isSafeInteger(maxChars)||!Number.isSafeInteger(maxShards)||!Number.isSafeInteger(overlapChars)
    || maxChars<1||maxShards<1||overlapChars<0||overlapChars>=maxChars) throw new TypeError('Invalid shard budget');
  const shards=[];let current=[];
  const cost=parts=>Array.from(JSON.stringify({run_id:pack.run_id,parts})).length;
  const flush=()=>{if(current.length){shards.push({shard_id:`shard-${shards.length+1}`,parts:current,content_hash:evidenceHash(current)});current=[];}};
  const groups=[];
  pack.emails.forEach((email,index)=>{
    const part={message_id:email.message_id,mail_index:email.mail_index??index,global_index:index,thread_id:email.thread_id??null,
      start:0,end:Array.from(email.text||'').length,text:email.text||'',content_hash:evidenceHash(email.text||'')};
    const key=email.thread_id||email.message_id;
    if(groups.at(-1)?.key===key)groups.at(-1).parts.push(part);else groups.push({key,parts:[part]});
  });
  for(const {parts} of groups){
    if(cost(parts)<=maxChars){if(cost([...current,...parts])>maxChars)flush();current.push(...parts);continue;}
    for(const part of parts){
      if(cost([part])<=maxChars){if(cost([...current,part])>maxChars)flush();current.push(part);continue;}
      flush();const chars=Array.from(part.text);const overhead=cost([{...part,text:''}])+32;
      const width=maxChars-overhead;
      if(width<=overlapChars)return {state:'too_large',reason:'metadata_exceeds_budget',shards:[],uncovered_message_ids:pack.emails.map(e=>e.message_id)};
      for(let start=0;start<chars.length;){
        const end=Math.min(start+width,chars.length);
        current=[{...part,start,end,text:chars.slice(start,end).join('')}];flush();
        if(end===chars.length)break;start=end-overlapChars;
      }
    }
  }
  flush();
  return {state:shards.length>maxShards?'too_large':shards.length>1?'sharded':'single',required_shards:shards.length,
    max_chars:maxChars,overlap_chars:overlapChars,reduce_max_chars:16000,shards};
}

export function planDailyRunShards(pack) {
  const plan = planDailyAnalysisShards({ pack });
  if (!workflowDateFromRun(pack.run_id) || plan.state !== 'too_large' || !plan.shards.length)
    return plan;

  // Legacy shards bound the serialized bundle sent to the model. The current
  // CLI pages the same parts independently and can group neighbouring shards
  // for reduction without changing the original parts or their evidence ranges.
  const shards = Array.from({ length: DEFAULT_MAX_SHARDS }, (_, index) => {
    const start = Math.floor(index * plan.shards.length / DEFAULT_MAX_SHARDS);
    const end = Math.floor((index + 1) * plan.shards.length / DEFAULT_MAX_SHARDS);
    const parts = plan.shards.slice(start, end).flatMap(shard => shard.parts);
    return { shard_id: `shard-${index + 1}`, parts, content_hash: evidenceHash(parts) };
  });
  const maxChars = Math.max(...shards.map(({ parts }) =>
    Array.from(JSON.stringify({ run_id: pack.run_id, parts })).length));
  return { ...plan, state: 'sharded', required_shards: shards.length, max_chars: maxChars, shards };
}

export function requiredDailyShardSummaryCount(plan) {
  return plan.state === 'sharded' ? plan.required_shards : 0;
}

export function dailyWorkflowRequiredBodyReads(plan, maxChars) {
  if (plan.state !== 'sharded') return 0;
  return plan.shards.reduce((total, { parts }) => total + parts.reduce((count, { start, end }) =>
    count + Math.ceil(Math.max(0, end - Math.max(start, DAILY_WORKFLOW_PREVIEW_CHARS)) / maxChars), 0), 0);
}
