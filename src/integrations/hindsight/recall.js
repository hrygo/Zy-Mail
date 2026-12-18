import { dailyRunFingerprint } from '../../services/daily-source-context.js';
import { dailyContextQuery } from '../../services/daily-analysis-context.js';
import { buildHindsightKnowledgeProjection,hindsightAccountKey } from './projection.js';

export function createHindsightMemoryProvider({provider,db,reader,accountNamespace,clock=()=>new Date()}={}) {
  const runs=new Map();
  return {fingerprint:provider.status().fingerprint,
    recall({briefing,principal,budget={},signal}) {
      if(!briefing.emails.length||budget.maxItems===0||budget.maxBytes===0)return Promise.resolve({state:'disabled',items:[],reason:'no_budget'});
      const key=briefing.run_id;
      const binding=JSON.stringify({run:dailyRunFingerprint(briefing),principal:principal.principal_id,scopes:principal.scopes,clearance:principal.clearance,config:provider.status().fingerprint});
      const previous=runs.get(key);
      if(previous)return previous.binding===binding?previous.result.then(result=>revalidate(result,{db,reader,accountNamespace,principal,provider,clock})):Promise.resolve({state:'unavailable',items:[],reason:'context_changed'});
      const result=prepareHindsightContext({provider,db,reader,accountNamespace,briefing,principal,budget,clock,signal});
      runs.set(key,{binding,result});if(runs.size>8)runs.delete(runs.keys().next().value);
      return result.then(result=>revalidate(result,{db,reader,accountNamespace,principal,provider,clock}));
    }};
}
export async function prepareHindsightContext({provider,db,reader,accountNamespace,briefing,principal,budget={},clock=()=>new Date(),signal}={}) {
  const available=Math.min(3,budget.maxItems??3);
  if(!available||!briefing.emails.length)return {state:'disabled',items:[],reason:'no_budget'};
  const query=dailyContextQuery(briefing);
  if(!query)return {state:'disabled',items:[],reason:'no_query'};
  const result=await provider.recall({query,scope_id:'personal',account_key:hindsightAccountKey(accountNamespace),signal,
    query_timestamp:briefing.meta?.date?`${briefing.meta.date}T09:00:00+08:00`:briefing.generated_at});
  if(result.state!=='complete')return {state:result.state,items:[],reason:result.reason??result.warnings?.[0]??'provider_unavailable'};
  const bank_id=provider.bankId?.()??provider.status().bank_id;
  const cache=new Map();
  function resolveFact(fact){
    const m=fact?.metadata;
    if(!m||m.zymail_account!==hindsightAccountKey(accountNamespace)||m.zymail_scope!=='personal'||m.zymail_protocol!=='1'
      ||typeof m.zymail_entry!=='string'||typeof m.zymail_revision!=='string')return null;
    const key=`${m.zymail_entry}/${m.zymail_revision}`;
    let local=cache.get(key);
    if(!local){local=buildHindsightKnowledgeProjection({db,reader,principal,accountNamespace,bank_id,entry_id:m.zymail_entry,revision_id:m.zymail_revision,clock});cache.set(key,local);}
    return local.state==='available'&&fact.document_id===local.document_id&&m.zymail_payload_hash===local.payload_hash?local:null;
  }
  const items=[],seen=new Set();let filtered=0;
  for(const fact of result.items){
    let sources;
    if(fact.type==='observation'){
      if(!Array.isArray(fact.source_fact_ids)||!fact.source_fact_ids.length||fact.source_fact_ids.length>10){filtered++;continue;}
      sources=fact.source_fact_ids.map(id=>resolveFact(result.source_facts?.[id]));
      if(sources.some(s=>!s)){filtered++;continue;}
    } else if(['world','experience'].includes(fact.type)) sources=[resolveFact(fact)];
    else {filtered++;continue;}
    if(sources.some(s=>!s)){filtered++;continue;}
    for(const local of sources){
      if(seen.has(local.entry_id))continue;
      // The local current claim is authoritative; remote synthesis is never promoted to a fact.
      items.push({provider:'hindsight',source:'local_knowledge',scope_id:local.scope_id,entry_id:local.entry_id,revision_id:local.revision_id,
        claim:local.claim,title:local.title,source_refs:local.source_refs,as_of:briefing.generated_at??null});seen.add(local.entry_id);
      if(items.length>=available)break;
    }
    if(items.length>=available)break;
  }
  return {state:filtered?'truncated':'complete',reason:filtered?'unmapped_or_stale_sources':null,items,usage:result.usage??'unknown'};
}

function revalidate(result,{db,reader,accountNamespace,principal,provider,clock}) {
  const items=result.items.filter(item=>buildHindsightKnowledgeProjection({db,reader,principal,accountNamespace,bank_id:provider.status().bank_id,
    entry_id:item.entry_id,revision_id:item.revision_id,clock}).state==='available');
  return items.length===result.items.length?result:{...result,items,state:'truncated',reason:'local_authorization_changed'};
}
