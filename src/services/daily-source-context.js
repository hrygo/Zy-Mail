import { createHash } from 'node:crypto';
import { KnowledgeError } from '../knowledge/errors.js';
import { canonicalFingerprint, emailSnapshotPayload } from '../knowledge/source-resolver.js';

export const evidenceHash = value => `sha256:${createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex')}`;
export function dailyRunFingerprint(briefing) {
  return evidenceHash({ pipeline:briefing.pipeline, run_id:briefing.run_id, cursor:briefing.cursor,
    emails:briefing.emails.map(e=>[e.message_id,e.mail_index??e.db_id,e.api_mid,e.level,e.subject,e.text,
      (e.attachments||[]).map(a=>[a.attachment_id,a.remote_id,a.content_hash])]) });
}

export function dailyEmailEvidenceFingerprint(row) {
  if (![row?.text_body, row?.html_body].some(value => typeof value === 'string' && value.trim())) return null;
  return canonicalFingerprint('email', emailSnapshotPayload(row, { api_mid: row.api_mid }).snapshot);
}

export function issueDailySourceContext({ briefing, accountNamespace, signer, loadEmail = null }) {
  if (!briefing?.run_id || briefing.pipeline !== 'daily' || !Array.isArray(briefing.emails)) throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  const fingerprint=dailyRunFingerprint(briefing);
  const accountHash=evidenceHash(accountNamespace);
  const items=briefing.emails.flatMap(email=>{
    const body=String(email.text??'');
    const row=email.api_mid ? loadEmail?.(email.api_mid) : null;
    const expected=dailyEmailEvidenceFingerprint(row);
    const payload={account_hash:accountHash,run_id:briefing.run_id,run_fingerprint:fingerprint,
      message_id:email.message_id,api_mid:email.api_mid,scope_id:'personal',content_hash:evidenceHash(body),
      expected_fingerprint:expected};
    const mail={ref_id:`mail:${email.mail_index??email.db_id??email.message_id}`,message_id:email.message_id,
      content_hash:payload.content_hash,availability:'available',
      read_ranges:[{start:0,end:Array.from(body).length}],
      source_ref:email.api_mid&&accountNamespace&&(expected||!loadEmail)
        ? {source_kind:'email',run_source_ref:signer.sign('daily-source-v1',payload)} : null};
    return [mail,...(email.attachments||[]).map(a=>({ref_id:`attachment:${a.attachment_id}`,message_id:email.message_id,
      attachment_id:a.attachment_id,content_hash:a.content_hash??null,availability:a.availability,read_ranges:[],
      source_ref:email.api_mid&&accountNamespace&&a.remote_id ? {source_kind:'attachment',run_source_ref:signer.sign('daily-source-v1',{
        ...payload,attachment_id:a.attachment_id,remote_id:a.remote_id,content_hash:a.content_hash??null,expected_fingerprint:null})}:null}))];
  });
  return {schema_version:1,run_id:briefing.run_id,pipeline:briefing.pipeline,run_fingerprint:fingerprint,account_hash:accountHash,items};
}

export function resolveDailySourceRef({ sourceRef, runContext, principal, signer }) {
  const fail=()=>{throw new KnowledgeError('SOURCE_NOT_AVAILABLE');};
  if (!principal?.scopes?.includes('personal') || !principal.capabilities?.includes('knowledge_write')) fail();
  if (!sourceRef || Object.keys(sourceRef).some(k=>!['source_kind','run_source_ref'].includes(k)) || !['email','attachment'].includes(sourceRef.source_kind)) fail();
  let token; try {token=signer.verify('daily-source-v1',sourceRef.run_source_ref);} catch {fail();}
  const briefing=runContext?.briefing;
  if (!briefing || token.account_hash!==evidenceHash(runContext.accountNamespace)
    || token.run_id!==briefing.run_id || token.run_fingerprint!==dailyRunFingerprint(briefing)) fail();
  const email=briefing.emails.find(e=>e.message_id===token.message_id&&e.api_mid===token.api_mid);
  if (!email) fail();
  if(sourceRef.source_kind==='attachment'){
    const a=email.attachments?.find(a=>a.attachment_id===token.attachment_id&&a.remote_id===token.remote_id);
    if(!a||!token.remote_id)fail();
    const read=runContext.evidence?.refs?.find(r=>r.attachment_id===a.attachment_id);
    return {source_kind:'attachment',locator:{account_key:runContext.accountNamespace,api_mid:email.api_mid,remote_id:token.remote_id},
      ...(read?.content_hash?{expected_fingerprint:canonicalFingerprint('attachment',{content_hash:read.content_hash})}:{})};
  }
  if(token.attachment_id||token.content_hash!==evidenceHash(String(email.text??'')))fail();
  return {source_kind:'email',locator:{account_key:runContext.accountNamespace,api_mid:email.api_mid},
    ...(token.expected_fingerprint?{expected_fingerprint:token.expected_fingerprint}:{})};
}
