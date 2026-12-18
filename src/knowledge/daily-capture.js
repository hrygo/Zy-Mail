import { KnowledgeError } from './errors.js';
import { looksLikeInstruction } from './capture-policy.js';
import { boundedKnowledgeQuery } from './query-budget.js';
import { matchingTrustChannels } from './trust-policy.js';
import { cstDateFromTimestamp } from '../util.js';

export const DAILY_CAPTURE_REASON_LABELS = Object.freeze({
  verifiable_source_required: '缺少可核验的已读原文范围（需绑定本轮已读邮件或附件摘录）',
  explicit_scope_required: '缺少明确的个人适用范围（personal）或结论表述为空',
  long_lived_basis_required: '缺少至少约 30 天有效期或明确持续生效依据（如“长期执行”“直至正式替代”）',
  future_decision_value_required: '缺少可改变后续同类判断的复用价值，或结论包含指令式文本',
  trusted_original_channel_required: '未命中已启用的可信发件渠道，或邮件属于转发而非原始邮件',
  independent_original_support_required: '日常观察需至少 2 封跨线程或跨日期的独立原始邮件支持（重复转发不计独立依据）',
  knowledge_type_invalid: '候选知识类型不在允许范围内（仅支持 formal_rule、decision、observation）',
});

export function evaluateDailyKnowledge({proposal,evidence,trustPolicy}) {
  const reasons=[],refs=proposal.evidence_refs.map(id=>evidence.refs.find(r=>r.ref_id===id));
  const verified=refs.filter(r=>r?.source_ref&&r.read_ranges?.some(range=>range.text?.trim()&&range.end>range.start));
  if(!refs.length||verified.length!==refs.length)reasons.push('verifiable_source_required');
  if(proposal.scope!=='personal'||!proposal.claim?.trim())reasons.push('explicit_scope_required');
  const validity=proposal.validity||{};
  const basisRefs=validity.basis_refs||[];
  const basisRead=basisRefs.length&&basisRefs.every(id=>verified.some(r=>r.ref_id===id));
  const continuing=['formal_rule','decision'].includes(proposal.type)&&verified.some(r=>r.read_ranges.some(range=>/持续|长期|直至.{0,12}(?:替代|废止)|until superseded|permanent/i.test(range.text)));
  if(!basisRead||!validity.basis?.trim()||!((Number.isFinite(validity.expected_valid_days)&&validity.expected_valid_days>=30)||continuing))reasons.push('long_lived_basis_required');
  if(!proposal.reuse_reason?.trim()||looksLikeInstruction(proposal.claim))reasons.push('future_decision_value_required');
  if(['formal_rule','decision'].includes(proposal.type)){
    const trusted=verified.some(ref=>matchingTrustChannels(ref,trustPolicy).some(channel=>channel.scope===proposal.scope&&channel.knowledge_types.includes(proposal.type)));
    if(!trusted)reasons.push('trusted_original_channel_required');
  }else if(proposal.type==='observation'){
    const originals=verified.filter(r=>r.original&&r.source_kind==='email');
    const independent=originals.some((a,i)=>originals.slice(i+1).some(b=>a.message_id!==b.message_id
      &&((a.thread_id&&b.thread_id&&a.thread_id!==b.thread_id)||(cstDateFromTimestamp(a.source_date)||String(a.source_date||'').slice(0,10))!==(cstDateFromTimestamp(b.source_date)||String(b.source_date||'').slice(0,10)))));
    if(!independent)reasons.push('independent_original_support_required');
  }else reasons.push('knowledge_type_invalid');
  return {eligible:reasons.length===0,reasons,verified_source_ids:verified.map(r=>r.ref_id)};
}

export function completeDailyDedup({search,principal,proposal,maxPages=10}) {
  let cursor=null;const items=[];
  for(let page=0;page<maxPages;page++){
    const result=search.search({principal,scope_id:proposal.scope,purpose:'deduplicate',query:boundedKnowledgeQuery(proposal.claim),limit:50,...(cursor?{cursor}:{})});
    items.push(...result.items);
    if(result.search_complete)return {complete:true,items};
    if(!result.next_cursor||result.coverage!=='complete')return {complete:false,items,reason:result.coverage};
    cursor=result.next_cursor;
  }
  return {complete:false,items,reason:'page_budget'};
}

export function resolveDailyCaptureContext({run,analysis,principal}) {
  if(!run||run.briefing?.pipeline!=='daily'||run.analysis_only||!principal?.capabilities?.includes('knowledge_write')
    ||analysis.schema_version!==2||analysis.run_id!==run.briefing.run_id)throw new KnowledgeError('CAPABILITY_DENIED');
  return {run_id:analysis.run_id,accountNamespace:run.accountNamespace,principal_id:principal.principal_id,analysis};
}
