import { config } from '../config.js';
import { htmlToText } from '../constants.js';
import { createHindsightProvider } from '../integrations/hindsight/client.js';
import { hashCanonical } from '../workspace/canonical.js';
import { hindsightAccountKey } from '../integrations/hindsight/projection.js';
import { createHindsightMemoryProvider } from '../integrations/hindsight/recall.js';
import { readFileSync } from 'node:fs';
import { paths } from '../paths.js';
import { dailyActionCandidates } from './action-item-service.js';
import { createKnowledgeRuntime } from '../knowledge/runtime.js';
import { prepareDailyAnalysisContext,readDailyContextPage,contextFingerprint,verifyDailyContext } from './daily-analysis-context.js';
import { dailyRunFingerprint } from './daily-source-context.js';
import { authorizeRead } from '../knowledge/policy.js';
import { createKnowledgeTrustPolicyService,matchingTrustChannels } from '../knowledge/trust-policy.js';

export async function prepareLocalDailyContext({db,briefing,principal,signer,memoryProvider=null,accountNamespace='',hindsightProvider=null,runtimePaths=paths}) {
  let knowledgePolicy={state:'unavailable',version:null,matches:[]};
  try{
    const policy=createKnowledgeTrustPolicyService({accountNamespace,path:runtimePaths.knowledgeTrustPolicy}).read();
    const mailIds = [...new Set(briefing.emails.map(email => email.mail_index ?? email.db_id).filter(id => id !== null && id !== undefined))];
    const rowById = new Map();
    if (mailIds.length > 0) {
      const rows = db.prepare(`SELECT id,from_addr,subject,text_body,html_body FROM emails WHERE id IN (${mailIds.map(() => '?').join(',')})`).all(...mailIds);
      for (const row of rows) rowById.set(row.id, row);
    }
    knowledgePolicy={state:'available',version:policy.version,matches:briefing.emails.flatMap(email=>{
      const row=rowById.get(email.mail_index??email.db_id);
      if(!row)return [];
      const bodyText = row.text_body || htmlToText(row.html_body || '');
      const ref={source_kind:'email',sender:row.from_addr,subject:row.subject,original:!/(?:Forwarded message|Original Message|原始邮件|转发邮件)/i.test(bodyText)&&!/^(?:Fw|Fwd|转发)\s*[:：]/i.test(row.subject||'')};
      return matchingTrustChannels(ref,policy).map(c=>({ref_id:`mail:${email.mail_index??email.db_id}`,channel_id:c.channel_id,knowledge_types:c.knowledge_types}));
    })};
  }catch{/* Eligibility remains unavailable while tasks and the report can proceed. */}
  const provider=hindsightProvider??createHindsightProvider({config:()=>config.hindsight});
  const backgroundBinding={memory_fingerprint:hashCanonical('hindsight-context-binding',1,{provider:provider.status().fingerprint,account:hindsightAccountKey(accountNamespace),principal:principal.principal_id}),hindsight_sync:'sync_deferred',authorization_version:db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM workspace_events').get().n};
  let sameRunContext=false;
  try{
    const cached=JSON.parse(readFileSync(runtimePaths.analysisContext,'utf8'));
    const pages=JSON.parse(readFileSync(runtimePaths.analysisContextPages,'utf8'));
    if(cached.run_id===briefing.run_id&&cached.run_fingerprint===dailyRunFingerprint(briefing)){verifyDailyContext({context:cached,pages,principal,signer,briefing});sameRunContext=true;}
    if(cached.diagnostics?.memory_fingerprint===backgroundBinding.memory_fingerprint&&cached.diagnostics?.authorization_version===backgroundBinding.authorization_version&&cached.run_id===briefing.run_id&&cached.run_fingerprint===dailyRunFingerprint(briefing)&&cached.fingerprint===contextFingerprint(cached)
      && pages.run_id===cached.run_id&&cached.knowledge_policy?.version===knowledgePolicy.version&&cached.knowledge_policy?.state===knowledgePolicy.state){verifyDailyContext({context:cached,pages,principal,signer,briefing});Object.defineProperty(cached,'pages',{value:pages});return cached;}
  }catch{/* A different run is replaced only after a fresh snapshot is prepared. */}
  const runtime=createKnowledgeRuntime({db,accountNamespace,runtimePaths});
  memoryProvider??=sameRunContext?{recall:async()=>({state:'unavailable',items:[],reason:'context_changed_recall_not_repeated'})}
    :createHindsightMemoryProvider({provider,db,reader:runtime.read,accountNamespace});
  return prepareDailyAnalysisContext({briefing,principal,signer,memoryProvider,knowledgePolicy,backgroundBinding,local:{
    tasks:input=>dailyActionCandidates(db,input),
    knowledge:({query})=>{
      const mids=briefing.emails.map(e=>e.api_mid).filter(Boolean);
      const exact=mids.length?db.prepare(`SELECT DISTINCT e.entry_id,e.current_revision_id AS revision_id,e.version,e.scope_id,e.sensitivity,
          r.title,r.claim,e.kind,e.status
        FROM knowledge_entries e JOIN knowledge_revisions r ON r.revision_id=e.current_revision_id
        JOIN json_each(r.citations_json) c JOIN knowledge_sources s ON s.source_version_id=json_extract(c.value,'$.source_version_id')
        WHERE e.scope_id='personal' AND e.status='active' AND (e.valid_until IS NULL OR julianday(e.valid_until)>julianday('now'))
          AND json_extract(s.locator_json,'$.api_mid') IN (${mids.map(()=>'?').join(',')}) ORDER BY e.entry_id LIMIT 31`).all(...mids):[];
      const visible=exact.filter(item=>{try{authorizeRead(principal,item);return true;}catch{return false;}});
      const result=query?runtime.search.search({principal,scope_id:'personal',purpose:'recall',query,limit:30}):{items:[],search_complete:true,coverage:'complete'};
      const items=[...new Map([...visible,...result.items].map(item=>[item.entry_id,item])).values()];
      return {items:items.slice(0,30).map(item=>({...item,source:'local_knowledge',scope_id:'personal',as_of:briefing.generated_at??null})),
        complete:result.search_complete&&exact.length<=30&&items.length<=30,reason:result.coverage};},
  }});
}
export function readLocalDailyContext({input,principal,signer,briefing,db=null,runtimePaths=paths}) {
  return readDailyContextPage({input,principal,signer,briefing,db,
    context:JSON.parse(readFileSync(runtimePaths.analysisContext,'utf8')),pages:JSON.parse(readFileSync(runtimePaths.analysisContextPages,'utf8'))});
}
