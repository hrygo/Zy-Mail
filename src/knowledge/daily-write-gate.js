import { hashCanonical } from '../workspace/canonical.js';
import { evidenceHash } from '../services/daily-source-context.js';
import { evaluateDailyKnowledge,completeDailyDedup,resolveDailyCaptureContext } from './daily-capture.js';
import { verifyMaintenanceGrant } from './maintenance-grants.js';
import { KnowledgeError } from './errors.js';
import { cstDateFromTimestamp } from '../util.js';

export function createDailyWriteGate({db,signer,accountNamespace,clock=()=>new Date(),loadState,search,trustPolicy}){
  return ({command,principal})=>{
    const capture=command.capture_context||{};
    if(!principal?.capabilities?.includes('knowledge_write')||!principal.scopes?.includes(command.scope_id))throw new KnowledgeError('CAPABILITY_DENIED');
    const accountKey=evidenceHash(accountNamespace);
    if(capture.maintenance_grant_ref){
      if(capture.capture_context_ref)throw new KnowledgeError('CAPABILITY_DENIED');
      verifyMaintenanceGrant({grantRef:capture.maintenance_grant_ref,command,principal,signer,clock});
      return {mode:'explicit_agent',accountKey,required:false};
    }
    if(!capture.capture_context_ref&&principal.authority==='local_session'&&principal.kind==='human'&&principal.authenticated){
      if(capture.mode&&capture.mode!=='human')throw new KnowledgeError('CAPABILITY_DENIED');
      return {mode:'human',accountKey,required:false};
    }
    if(!capture.capture_context_ref)throw new KnowledgeError('CAPABILITY_DENIED');
    const token=signer.verify('daily-capture-v1',capture.capture_context_ref);
    if(token.principal_id!==principal.principal_id||token.account_hash!==accountKey||token.scope_id!==command.scope_id
      ||token.request_id!==command.request_id||!['create','revise'].includes(command.action)
      ||capture.mode!=='daily'||capture.run_id!==token.run_id||capture.proposal_id!==token.proposal_id)throw new KnowledgeError('CAPABILITY_DENIED');
    const state=loadState(token.run_id,principal);resolveDailyCaptureContext({run:state,analysis:state.analysis,principal});
    const today = cstDateFromTimestamp(new Date(clock()).toISOString())
      || new Date(new Date(clock()).getTime()+8*3600000).toISOString().slice(0,10);
    const runDay = state.briefing.meta?.date
      || cstDateFromTimestamp(state.briefing.generated_at)
      || new Date(new Date(state.briefing.generated_at).getTime()+8*3600000).toISOString().slice(0,10);
    if(runDay!==today||evidenceHash(state.analysis)!==token.analysis_hash||state.evidence.run_fingerprint!==token.run_fingerprint)throw new KnowledgeError('CAPABILITY_DENIED');
    const proposal=state.analysis.knowledge_proposals.find(p=>p.proposal_id===token.proposal_id);
    if(!proposal||evidenceHash(proposal)!==token.proposal_hash)throw new KnowledgeError('CAPABILITY_DENIED');
    state.validateEvidence?.(proposal.evidence_refs);
    const candidateKey=evidenceHash([token.run_id,token.analysis_hash,token.proposal_id]);
    const previousOperation=db.prepare('SELECT * FROM workspace_operations WHERE capture_account_key=? AND capture_candidate_key=?').get(accountKey,candidateKey);
    if(previousOperation&&(previousOperation.principal_id!==principal.principal_id||previousOperation.scope_id!==command.scope_id
      ||previousOperation.action!==command.action||previousOperation.request_key!==command.request_id))throw new KnowledgeError('IDEMPOTENCY_CONFLICT');
    const eligibility=evaluateDailyKnowledge({proposal,evidence:state.evidence,trustPolicy:trustPolicy.read()});
    if(!eligibility.eligible)throw new KnowledgeError('DAILY_KNOWLEDGE_INELIGIBLE');
    const before=command.action==='revise'?db.prepare('SELECT * FROM knowledge_revisions WHERE revision_id=? AND entry_id=?').get(command.expected_revision_id,command.entry_id):null;
    const claim=command.action==='create'?command.claim:command.patch?.claim??before?.claim;
    if(claim!==proposal.claim)throw new KnowledgeError('CAPABILITY_DENIED');
    const citations=command.action==='create'?command.citations:command.patch?.citations;
    const previous=before?JSON.parse(before.citations_json):[];
    const supported=new Set();
    for(const citation of citations||[]){
      if(previous.some(p=>hashCanonical('stored-citation',1,p)===hashCanonical('stored-citation',1,citation)))continue;
      const source=citation.source_ref;
      if(!source?.run_source_ref)throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
      const raw=signer.verify('daily-source-v1',source.run_source_ref);
      const ref=state.evidence.refs.find(r=>r.message_id===raw.message_id
        &&(source.source_kind==='attachment'?r.attachment_id===raw.attachment_id:r.source_kind==='email'));
      if(raw.run_id!==token.run_id||raw.run_fingerprint!==token.run_fingerprint||!ref||!proposal.evidence_refs.includes(ref.ref_id)
        ||!citation.excerpt?.trim()||!ref.read_ranges.some(range=>range.text?.includes(citation.excerpt)))throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
      supported.add(ref.ref_id);
    }
    // Existing citations may stay unchanged, but every newly asserted support
    // must come from the current run's read evidence.
    if(!proposal.evidence_refs.every(id=>supported.has(id)))throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
    const dedup=completeDailyDedup({search,principal,proposal});
    if(!dedup.complete)throw new KnowledgeError('KNOWLEDGE_DEDUP_INCOMPLETE');
    const duplicate=command.action==='create'?dedup.items.find(item=>item.claim?.normalize('NFKC').trim()===proposal.claim.normalize('NFKC').trim()):null;
    const meaningful=command.action==='create'||Object.entries(command.patch||{}).some(([key,value])=>{
      if(!['title','claim','document','citations','kind','identity_key'].includes(key))return false;
      const old=key==='document'?JSON.parse(before?.document_json||'{}'):key==='citations'?previous:before?.[key];
      return JSON.stringify(old)!==JSON.stringify(value);
    });
    return {mode:'daily',accountKey,candidateKey,required:meaningful&&!duplicate,
      ...(duplicate?{duplicate:{entry_id:duplicate.entry_id,current_revision_id:duplicate.revision_id,version:duplicate.version,reason:'Same reusable claim is already stored'}}:{})};
  };
}
