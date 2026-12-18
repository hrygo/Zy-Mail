import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { validateAnalysisAgainstBriefing } from '../contracts/index.js';
import { atomicWriteJson } from '../artifacts/builders.js';
import { paths } from '../paths.js';
import { KnowledgeError } from '../knowledge/errors.js';
import { htmlToText } from '../constants.js';
import { dailyEmailEvidenceFingerprint,dailyRunFingerprint,evidenceHash,resolveDailySourceRef } from './daily-source-context.js';
import { planDailyRunShards } from './daily-analysis-shards.js';
import { dailyEvidenceReceiptCapacity } from './daily-evidence-session.js';
import { buildAnalysisScaffold, buildDailyAnalysisPack } from './daily-analysis-pack.js';
import { verifyDailyContext } from './daily-analysis-context.js';
import { currentLocalAttachmentHash,readDailyEvidence,readDailyEvidenceWithLocalParse } from './daily-evidence-read.js';
import { readAttachmentText } from './agent-attachment-read.js';
import { attachmentParserFormat, isAttachmentParserFormat, parseAttachment } from '../parsers/index.js';
import { evaluateDailyKnowledge } from '../knowledge/daily-capture.js';
import { createKnowledgeTrustPolicyService } from '../knowledge/trust-policy.js';

// This capability never comes from a request JSON; only the asynchronous
// revalidation path below can supply its verified local read results.
const localReadResultsKey = Symbol('verified-local-read-results');

/** Assemble identity fields from the committed briefing, never from agent-authored text. */
export function assembleDailyAnalysis({ briefing, context, semantic }) {
  const scaffold = buildAnalysisScaffold(briefing);
  if (scaffold.schema_version !== 2 || semantic.context_fingerprint !== context?.fingerprint
    || semantic.messages.length !== scaffold.messages.length
    || semantic.messages.some((message, index) => message.mail_index !== scaffold.messages[index].mail_index)) {
    throw Object.assign(new Error('Analysis decisions do not match the current run and ordered mail indexes'),
      { code: 'ANALYSIS_IDENTITY_MISMATCH' });
  }
  const { summary, connections, actions, knowledge_proposals, context_fingerprint } = semantic;
  return { ...scaffold, summary, connections, actions, knowledge_proposals, context_fingerprint,
    messages: scaffold.messages.map((message, index) => {
      const { facts, interpretation, action_state, knowledge_assessment, risk, evidence_gaps } = semantic.messages[index];
      return { ...message, facts, interpretation, action_state, knowledge_assessment,
        ...(risk === undefined ? {} : { risk }), ...(evidence_gaps === undefined ? {} : { evidence_gaps }) };
    }) };
}

function normalizeLocalObservation(observation) {
  if (!observation || typeof observation !== 'object' || Array.isArray(observation))
    throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  const keys=Object.keys(observation).sort().join(',');
  const legacyKeys='email_id,format,kind,raw_sha256,remote_id,scope';
  const currentKeys=`${legacyKeys},snapshot_file_hash_bound`;
  if ((keys!==legacyKeys && keys!==currentKeys)
    || (keys===currentKeys && observation.snapshot_file_hash_bound!==false)
    || (keys===legacyKeys && observation.format!=='xlsx')
    || observation.kind!=='local_parse' || observation.scope!=='read_time_only' || !isAttachmentParserFormat(observation.format)
    || !Number.isSafeInteger(observation.email_id) || observation.email_id<1
    || typeof observation.remote_id!=='string' || !observation.remote_id
    || !(/^[a-f0-9]{64}$/).test(observation.raw_sha256))
    throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  // The older signed shape also described an observation at read time only.
  // Canonicalize that exact shape only after signature verification; the
  // caller still has to reparse and match the current bytes and both hashes.
  return {kind:'local_parse',scope:'read_time_only',snapshot_file_hash_bound:false,format:observation.format,
    email_id:observation.email_id,remote_id:observation.remote_id,raw_sha256:observation.raw_sha256};
}

export function collectDailyReadEvidence({db,briefing,pack,principal,signer,accountNamespace='',read_receipts=[],root,
  observedPreviews=null,[localReadResultsKey]:localReadResults}) {
  if(read_receipts.length>dailyEvidenceReceiptCapacity(briefing.run_id))throw new KnowledgeError('INVALID_ARGUMENT');
  const refs=[];
  for(const email of briefing.emails){
    const refId=`mail:${email.mail_index??email.db_id??email.message_id}`;
    const declared=pack.evidence_refs?.find(r=>r.ref_id===refId);
    const row=db.prepare('SELECT * FROM emails WHERE id = ? AND message_id = ?').get(email.mail_index??email.db_id,email.message_id);
    if(!row)throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
    const currentFingerprint=dailyEmailEvidenceFingerprint(row);
    if(currentFingerprint&&email.api_mid&&accountNamespace&&!declared?.source_ref)throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
    if(declared?.source_ref){
      resolveDailySourceRef({sourceRef:declared.source_ref,runContext:{briefing,accountNamespace},principal,signer});
      const token=signer.verify('daily-source-v1',declared.source_ref.run_source_ref);
      if(token.run_id!==briefing.run_id||token.run_fingerprint!==dailyRunFingerprint(briefing)
        ||token.message_id!==email.message_id||token.expected_fingerprint!==currentFingerprint)throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
    }
    const fullText=row.text_body||htmlToText(row.html_body||'');
    if(!String(fullText).startsWith(String(email.text||'')))throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
    const preview=Array.from(email.text||'');
    const visibleEnd=observedPreviews ? observedPreviews[email.mail_index??email.db_id] : preview.length;
    if(!Number.isSafeInteger(visibleEnd)||visibleEnd<0||visibleEnd>preview.length)throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
    refs.push({ref_id:refId,message_id:email.message_id,api_mid:email.api_mid,email_id:row.id,
      source_kind:'email',source_ref:declared?.source_ref??null,source_fingerprint:currentFingerprint,
      source_date:row.date,thread_id:row.thread_id??null,sender:row.from_addr,subject:row.subject,
      original:!/(?:-{2,}\s*(?:Original Message|原始邮件)|Forwarded message|转发邮件)/i.test(fullText)&&!/^\s*(?:Fw|Fwd|转发)\s*[:：]/i.test(row.subject||''),
      content_hash:evidenceHash(fullText),read_ranges:visibleEnd>0?[{start:0,end:visibleEnd,text:preview.slice(0,visibleEnd).join('')}]:[]});
    for(const a of email.attachments||[])refs.push({ref_id:`attachment:${a.attachment_id}`,message_id:email.message_id,attachment_id:a.attachment_id,
      source_kind:'attachment',source_ref:pack.evidence_refs?.find(r=>r.attachment_id===a.attachment_id)?.source_ref??null,
      source_date:row.date,thread_id:row.thread_id??null,sender:row.from_addr,original:false,read_ranges:[]});
  }
  for(const signed of read_receipts){
    const receipt=signer.verify('daily-read-v1',signed),ref=refs.find(r=>r.ref_id===receipt.ref_id);
    if(!ref||receipt.principal_id!==principal.principal_id||receipt.run_id!==briefing.run_id
      ||receipt.run_fingerprint!==dailyRunFingerprint(briefing)||receipt.end<=receipt.start)throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
    const input={run_id:briefing.run_id,offset:receipt.start,max_chars:receipt.end-receipt.start,
      ...(ref.attachment_id?{attachment_id:ref.attachment_id}:{message_id:ref.message_id})};
    const result=receipt.source_observation
      ?localReadResults?.get(signed)
      :readDailyEvidence({db,input,principal,signer,root,runContext:{briefing}});
    const resultContentHash = result?.text_hash ?? result?.content_hash;
    if (!result || resultContentHash !== receipt.content_hash || evidenceHash(result.text) !== receipt.text_hash) {
      const details = observedPreviews && ref.attachment_id && !receipt.source_observation
        ? { reason_code: 'ATTACHMENT_CHANGED_AFTER_READ', attachment_id: ref.attachment_id, local_parse: false }
        : {};
      throw new KnowledgeError('SOURCE_NOT_AVAILABLE', { details });
    }
    if(receipt.source_observation){
      const observation=normalizeLocalObservation(receipt.source_observation);
      if(JSON.stringify(observation)!==JSON.stringify(result.source_observation)
        ||(ref.source_observation&&JSON.stringify(ref.source_observation)!==JSON.stringify(observation)))throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
      if(ref.content_hash&&ref.content_hash!==resultContentHash)throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
      ref.source_observation=observation;
    }
    ref.content_hash=resultContentHash;
    ref.read_ranges.push(receipt.source_observation
      ?{start:receipt.start,end:receipt.end,text_hash:receipt.text_hash}
      :{start:receipt.start,end:receipt.end,text:result.text});
  }
  return {schema_version:1,run_id:briefing.run_id,run_fingerprint:dailyRunFingerprint(briefing),refs};
}

export function submitDailyAnalysis({db,analysis,read_receipts=[],shard_results=[],runContext,principal,signer,context,pages,pack,
  analysisPath=paths.agentAnalysis,evidencePath=paths.analysisEvidence,root,trustPolicyService=null,
  onWriteStart=null,observedPreviews=null,validateReadEvidence=null,[localReadResultsKey]:localReadResults}) {
  const briefing=runContext.briefing;
  if(briefing.pipeline!=='daily'||briefing.cursor?.committed!==true||!briefing.emails.length||runContext.analysis_only
    ||!principal?.capabilities?.includes('knowledge_write')||!principal.capabilities.includes('knowledge_read'))throw new KnowledgeError('CAPABILITY_DENIED');
  verifyDailyContext({context,pages,principal,signer,briefing});
  const storedRun=db.prepare('SELECT status FROM pipeline_runs WHERE run_id=?').get(briefing.run_id);
  if(storedRun?.status==='completed'){
    let previous,evidence;
    try{previous=JSON.parse(readFileSync(analysisPath,'utf8'));evidence=JSON.parse(readFileSync(evidencePath,'utf8'));
      verifySubmittedEvidence({analysis:previous,briefing,context,evidence,signer});
    }catch{throw new KnowledgeError('SOURCE_NOT_AVAILABLE');}
    if(evidenceHash(previous)!==evidenceHash(analysis))throw new KnowledgeError('REVISION_CONFLICT');
    return {run_id:briefing.run_id,analysis_contract:'agent-analysis-v2',analysis_hash:evidenceHash(previous),analysis_path:analysisPath,
      evidence_path:evidencePath,knowledge_screening:[],capture_contexts:[],replayed:true};
  }
  const plan=planDailyRunShards(buildDailyAnalysisPack(briefing));
  if(pack.run_id!==briefing.run_id||plan.state==='too_large')throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  if(plan.state==='sharded'){
    const shards=plan.shards;
    const reduction = observedPreviews ? shard_results.map(result => result?.summary) : shard_results;
    const actualChars = Array.from(JSON.stringify(reduction)).length;
    if (actualChars > plan.reduce_max_chars) {
      const details = observedPreviews ? { validation_issues: [{ path: '/analysis/shards',
        reason: 'SHARD_SUMMARY_BUDGET_EXCEEDED', limit: plan.reduce_max_chars, actual_chars: actualChars }] } : {};
      throw new KnowledgeError('INVALID_ARGUMENT', { details });
    }
    if(shard_results.length!==shards.length
      ||shards.some((shard,i)=>shard_results[i]?.shard_id!==shard.shard_id||shard_results[i]?.input_hash!==shard.content_hash
        ||JSON.stringify(shard_results[i]?.message_ids)!==JSON.stringify([...new Set(shard.parts.map(p=>p.message_id))])))
      throw new KnowledgeError('INVALID_ARGUMENT');
  }
  const evidence=collectDailyReadEvidence({db,briefing,pack,principal,signer,accountNamespace:runContext.accountNamespace,read_receipts,root,
    observedPreviews,[localReadResultsKey]:localReadResults});
  validateReadEvidence?.(evidence);
  validateAnalysisAgainstBriefing(analysis,briefing,{context,evidence});
  const analysisHash=evidenceHash(analysis);
  evidence.analysis_hash=analysisHash;evidence.context_fingerprint=context.fingerprint;
  evidence.seal=signer.sign('daily-submission-v1',{run_id:briefing.run_id,run_fingerprint:evidence.run_fingerprint,
    analysis_hash:analysisHash,context_fingerprint:context.fingerprint,evidence_hash:evidenceHash(evidence)});
  let policy;
  try{policy=(trustPolicyService??createKnowledgeTrustPolicyService({accountNamespace:runContext.accountNamespace})).read();}catch{policy=null;}
  const screening=analysis.knowledge_proposals.map(proposal=>{
    const hasUnmaterializedAttachment=proposal.evidence_refs.some(refId=>evidence.refs.some(ref=>ref.ref_id===refId&&ref.source_observation?.kind==='local_parse'));
    return {proposal_id:proposal.proposal_id,...(hasUnmaterializedAttachment
      ?{eligible:false,reasons:['attachment_not_materialized'],verified_source_ids:[]}
      :policy?evaluateDailyKnowledge({proposal,evidence,trustPolicy:policy})
        :{eligible:false,reasons:['trust_policy_unavailable'],verified_source_ids:[]})};
  });
  const captures=analysis.knowledge_proposals.filter(proposal=>screening.find(s=>s.proposal_id===proposal.proposal_id)?.eligible).map(proposal=>{
    const proposalHash=evidenceHash(proposal),request_id=`req_daily_${evidenceHash([runContext.accountNamespace,briefing.run_id,proposal.proposal_id,proposalHash]).slice(7,55)}`;
    return {proposal_id:proposal.proposal_id,request_id,capture_context_ref:signer.sign('daily-capture-v1',{
      account_hash:evidenceHash(runContext.accountNamespace),run_id:briefing.run_id,run_fingerprint:evidence.run_fingerprint,
      analysis_hash:analysisHash,principal_id:principal.principal_id,proposal_id:proposal.proposal_id,proposal_hash:proposalHash,
      request_id,scope_id:proposal.scope})};
  });
  // Everything before this point is a read-only validation of the request and
  // its evidence. The callback lets the caller report the exact failure stage.
  const result={run_id:briefing.run_id,analysis_contract:'agent-analysis-v2',analysis_hash:analysisHash,
    analysis_path:analysisPath,evidence_path:evidencePath,knowledge_screening:screening,capture_contexts:captures};
  if(typeof onWriteStart==='function')onWriteStart(result);
  atomicWriteJson(evidencePath,evidence);
  atomicWriteJson(analysisPath,analysis);
  return result;
}

/** Reparse read-time attachment observations; receipts for stored text remain synchronous. */
export async function submitDailyAnalysisWithLocalParse(args) {
  const { db,runContext,principal,signer,root,read_receipts=[],parse }=args;
  const briefing=runContext?.briefing;
  if(!briefing||read_receipts.length>(args.observedPreviews?dailyEvidenceReceiptCapacity(briefing.run_id):64))throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  const storedRun=db.prepare('SELECT status FROM pipeline_runs WHERE run_id=?').get(briefing.run_id);
  if(storedRun?.status==='completed')return submitDailyAnalysis(args);
  const localReadResults=new Map();
  let lastParseKey=null,lastParse=null;
  const parseOnce=async(bytes,meta)=>{
    const key=`${createHash('sha256').update(bytes).digest('hex')}\0${meta.filename}\0${meta.mimeType}`;
    if(key===lastParseKey)return lastParse;
    const result=await (parse??parseAttachment)(bytes,meta);
    lastParseKey=key;lastParse=result;
    return result;
  };
  for(const signed of read_receipts){
    const receipt=signer.verify('daily-read-v1',signed);
    if(!receipt.source_observation)continue;
    const observation=normalizeLocalObservation(receipt.source_observation);
    if(!Object.hasOwn(receipt.source_observation,'snapshot_file_hash_bound')
      &&Object.keys(receipt).sort().join(',')!=='content_hash,end,principal_id,ref_id,run_fingerprint,run_id,source_observation,start,text_hash')
      throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
    const match=/^attachment:([1-9]\d*)$/.exec(receipt.ref_id||'');
    const id=Number(match?.[1]);
    if(!Number.isSafeInteger(id)
      ||receipt.run_id!==briefing.run_id||receipt.run_fingerprint!==dailyRunFingerprint(briefing)
      ||receipt.principal_id!==principal?.principal_id||!Number.isSafeInteger(receipt.start)
      ||!Number.isSafeInteger(receipt.end)||receipt.start<0||receipt.end<=receipt.start||receipt.end-receipt.start>20000)
      throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
    const input={run_id:briefing.run_id,attachment_id:id,local_parse:true,offset:receipt.start,max_chars:receipt.end-receipt.start};
    const changed = () => new KnowledgeError('SOURCE_NOT_AVAILABLE', {
      details: args.observedPreviews ? { reason_code: 'ATTACHMENT_CHANGED_AFTER_READ', attachment_id: id } : {},
    });
    const checkRawHash = args.observedPreviews ? rawSha256 => {
      if (rawSha256 !== observation.raw_sha256) throw changed();
    } : undefined;
    const result=await readDailyEvidenceWithLocalParse({db,input,principal,runContext,signer,root,parse:parseOnce,checkRawHash});
    if (!result.read_receipt) throw changed();
    const current=signer.verify('daily-read-v1',result.read_receipt);
    if(current.ref_id!==receipt.ref_id||current.start!==receipt.start||current.end!==receipt.end
      ||current.content_hash!==receipt.content_hash||current.text_hash!==receipt.text_hash
      ||JSON.stringify(current.source_observation)!==JSON.stringify(observation))
      throw changed();
    localReadResults.set(signed,result);
  }
  return submitDailyAnalysis({...args,[localReadResultsKey]:localReadResults});
}

export function verifySubmittedEvidence({analysis,briefing,context,evidence,signer}) {
  const {seal,...body}=evidence;
  const signed=signer.verify('daily-submission-v1',seal);
  if(signed.run_id!==briefing.run_id||signed.run_fingerprint!==dailyRunFingerprint(briefing)
    ||signed.analysis_hash!==evidenceHash(analysis)||signed.context_fingerprint!==context.fingerprint
    ||signed.evidence_hash!==evidenceHash(body))throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  return evidence;
}

export function validateDailyEvidenceFreshness({db,evidence,refIds,root}){
  for(const ref of evidence.refs.filter(ref=>refIds.includes(ref.ref_id))){
    if(ref.source_kind==='email'){
      const row=db.prepare('SELECT * FROM emails WHERE id=? AND message_id=?').get(ref.email_id,ref.message_id);
      if(!row||dailyEmailEvidenceFingerprint(row)!==ref.source_fingerprint)throw new KnowledgeError('SOURCE_FINGERPRINT_MISMATCH');
    }else{
      if(ref.source_observation?.kind==='local_parse'){
        const observed=ref.source_observation;
        const mismatch = () => new KnowledgeError('SOURCE_FINGERPRINT_MISMATCH', { details: { attachment_id: ref.attachment_id } });
        const row=db.prepare(`SELECT a.email_id,a.remote_id,a.filename,e.message_id FROM attachments a
          JOIN emails e ON e.id=a.email_id WHERE a.id=?`).get(ref.attachment_id);
        if(observed.scope!=='read_time_only'||observed.snapshot_file_hash_bound!==false||!isAttachmentParserFormat(observed.format)||!(/^[a-f0-9]{64}$/).test(observed.raw_sha256)
          ||!row||row.email_id!==observed.email_id||String(row.remote_id)!==observed.remote_id
          ||row.message_id!==ref.message_id||attachmentParserFormat(row.filename)!==observed.format
          ||typeof ref.content_hash!=='string'||!(/^sha256:[a-f0-9]{64}$/).test(ref.content_hash)
          ||!Array.isArray(ref.read_ranges)||!ref.read_ranges.length
          ||ref.read_ranges.some(range=>!Number.isSafeInteger(range.start)||!Number.isSafeInteger(range.end)
            ||range.start<0||range.end<=range.start||range.end-range.start>20000
            ||typeof range.text_hash!=='string'||!(/^sha256:[a-f0-9]{64}$/).test(range.text_hash)
            ||(Object.hasOwn(range,'text')&&(typeof range.text!=='string'||Array.from(range.text).length!==range.end-range.start
              ||evidenceHash(range.text)!==range.text_hash))))throw mismatch();
        if(currentLocalAttachmentHash({db,attachmentId:ref.attachment_id,root})!==observed.raw_sha256)
          throw mismatch();
        continue;
      }
      const current=readAttachmentText(db,{attachment_id:ref.attachment_id,max_chars:1},{root});
      const currentHash=current.text_hash??current.content_hash;
      if(current.availability!=='ready'||currentHash!==ref.content_hash)throw new KnowledgeError('SOURCE_FINGERPRINT_MISMATCH');
    }
  }
}
