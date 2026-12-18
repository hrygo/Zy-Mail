import { hashCanonical } from '../../workspace/canonical.js';
import { authorizeRead } from '../../knowledge/policy.js';

export const hindsightAccountKey = account => hashCanonical('hindsight-account', 1, String(account)).slice(7);
export function hindsightDocumentId({accountNamespace,bank_id,scope_id,entry_id}) {
  return `zymail-${hashCanonical('hindsight-document',1,{account:accountNamespace,bank_id,scope_id,entry_id}).slice(7)}`;
}
/** Export only current, fully readable local knowledge, never raw mail or attachment bytes. */
export function buildHindsightKnowledgeProjection({db,reader,principal,accountNamespace,bank_id,entry_id,revision_id=null,clock=()=>new Date()}) {
  const row=db.prepare('SELECT scope_id,status,current_revision_id,valid_until,sensitivity FROM knowledge_entries WHERE entry_id=?').get(entry_id);
  if(!row||row.status!=='active'||!principal.scopes.includes(row.scope_id)||row.scope_id!=='personal'
    ||(revision_id&&revision_id!==row.current_revision_id)|| (row.valid_until&&Date.parse(row.valid_until)<=+new Date(clock())))return {state:'unavailable'};
  try {authorizeRead(principal,row);}catch{return {state:'unavailable'};}
  const item=reader.read({principal,scope_id:row.scope_id,items:[{entry_id,view:'document'}],max_chars:60000}).items[0];
  if(!item?.document||item.truncated||item.warnings.length||item.summary.revision_id!==row.current_revision_id)return {state:'unavailable'};
  const refs=[];
  for(const citation of item.citations){
    const source=db.prepare('SELECT s.*,r.sensitivity AS resource_sensitivity,r.availability AS resource_availability,r.lifecycle_state AS resource_lifecycle FROM knowledge_sources s LEFT JOIN workspace_resources r ON r.resource_id=s.resource_id WHERE s.source_version_id=?').get(citation.source_version_id);
    if(!source||!['captured','reference_verified'].includes(source.verification)||(source.resource_id&&(source.resource_availability!=='available'||source.resource_lifecycle!=='active')))return {state:'unavailable'};
    try{authorizeRead(principal,{scope_id:row.scope_id,sensitivity:source.sensitivity});
      if(source.resource_sensitivity)authorizeRead(principal,{scope_id:row.scope_id,sensitivity:source.resource_sensitivity});
    }catch{return {state:'unavailable'};}
    refs.push(citation.source_version_id);
  }
  if(!refs.length)return {state:'unavailable'};
  const content=[item.summary.title,item.summary.claim,...item.document.blocks.map(b=>b.text),
    ...item.citations.map(c=>`[${c.source_version_id}] ${c.excerpt}`)].join('\n');
  if(Array.from(content).length>8000)return {state:'too_large'};
  const payload_hash=hashCanonical('hindsight-knowledge-payload',1,{content,revision_id:row.current_revision_id,source_refs:refs});
  const account_key=hindsightAccountKey(accountNamespace);
  const document_id=hindsightDocumentId({accountNamespace,bank_id,scope_id:row.scope_id,entry_id});
  return {state:'available',entry_id,revision_id:row.current_revision_id,scope_id:row.scope_id,claim:item.summary.claim,title:item.summary.title,
    source_refs:refs,document_id,payload_hash,item:{content,document_id,tags:[`zymail-account:${account_key}`,`zymail-scope:${row.scope_id}`],
      metadata:{zymail_account:account_key,zymail_scope:row.scope_id,zymail_entry:entry_id,zymail_revision:row.current_revision_id,
        zymail_payload_hash:payload_hash,zymail_protocol:'1'}}};
}
