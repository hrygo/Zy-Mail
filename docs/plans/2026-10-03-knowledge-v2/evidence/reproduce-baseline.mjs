// Read-only against the uploaded source; all domain mutations use isolated in-memory databases.
// Targets the uploaded 1.17.12 source snapshot passed as SOURCE_ROOT, not the current
// repository HEAD: implementation-time paths such as src/services/knowledge-entries.js
// were retired by later code cleanups.
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
const root=resolve(process.argv[2] || '/mnt/data/zymail-source');
const load=p=>import(pathToFileURL(resolve(root,p)).href);
const { createDatabase }=await load('src/db/driver.js');
const { initSchema }=await load('src/db/index.js');
const { createKnowledgeService }=await load('src/workspace/knowledge.js');
const { createWorkspaceJobService }=await load('src/workspace/jobs.js');
const { createAuditService }=await load('src/workspace/audit.js');
const { createWorkspaceSearchService }=await load('src/workspace/search.js');
const { findKnowledgeCandidates }=await load('src/services/knowledge-find.js');
const { listDirectEntryPage }=await load('src/services/knowledge-entries.js');
let queries=[];
const raw=createDatabase(':memory:'); initSchema(raw);
const db={...raw,prepare(sql){const stmt=raw.prepare(sql);return new Proxy(stmt,{get(t,k){if(['get','all','run'].includes(k))return (...a)=>{queries.push({sql,method:k});return t[k](...a)};return t[k]}})}};
const jobs=createWorkspaceJobService({db}), audit=createAuditService({db});
const service=createKnowledgeService({db,jobService:jobs,audit,evidenceService:{}});
const search=createWorkspaceSearchService({db});
const base=(id,title)=>({request_id:id,actor:'test_agent',title,body_markdown:title+' body',source_refs:[]});
const out={source_root:root,tests:[]};
const record=(id,result)=>out.tests.push({id,...result});
let a=await service.createDirectEntry({...base('audit_same_request_01','original fact'),claim:'claim A'});
let replay=await service.createDirectEntry({...base('audit_same_request_01','original fact'),claim:'claim B'});
record('R01-idempotency-claim',{reproduced:replay.revision_id===a.revision_id && replay.current_revision.claim==='claim A',expected:'IDEMPOTENCY_CONFLICT',actual:replay.current_revision.claim});
let p=await service.createDirectEntry({...base('audit_paragraph_01','paragraph test'),claim:'curated claim',paragraphs:[{kind:'observation',text:'curated paragraph',source_indexes:[]}]});
let p2=await service.appendDirectRevision(p.entry_id,{...base('audit_paragraph_02','edited title'),expected_revision_id:p.revision_id});
record('R02-edit-omitted-fields',{reproduced:p2.current_revision.paragraphs.length===0 && p2.current_revision.claim==='edited title',before:{claim:p.current_revision.claim,paragraphs:p.current_revision.paragraphs.length},after:{claim:p2.current_revision.claim,paragraphs:p2.current_revision.paragraphs.length}});
let s=await service.createDirectEntry({...base('audit_sensitive_01','sensitive audit marker'),sensitivity:'restricted'});
let s2=await service.appendDirectRevision(s.entry_id,{...base('audit_sensitive_02','sensitive audit marker updated'),sensitivity:'normal',expected_revision_id:s.revision_id});
const indexRow=raw.prepare("SELECT sensitivity,title FROM workspace_index_documents WHERE document_id=?").get(s2.revision_id);
record('R03-index-sensitivity',{reproduced:s2.sensitivity==='restricted' && indexRow.sensitivity==='normal',entry_sensitivity:s2.sensitivity,index:indexRow,search:search.search({query:'sensitive audit marker'}).data});
record('R04-find-sensitivity',{reproduced:findKnowledgeCandidates(db,{title:'sensitive audit marker updated'}).candidates.some(x=>x.entry_id===s.entry_id),actual:findKnowledgeCandidates(db,{title:'sensitive audit marker updated'}).candidates.filter(x=>x.entry_id===s.entry_id)});
let old=await service.createDirectEntry(base('audit_stale_01','obsoleteword sharedkeyword'));
let cur=await service.appendDirectRevision(old.entry_id,{...base('audit_stale_02','replacementword sharedkeyword'),expected_revision_id:old.revision_id});
let hits=search.search({query:'sharedkeyword'}).data.filter(x=>x.entry_id===old.entry_id);
record('R05-stale-index',{reproduced:hits.length>1,index_rows:raw.prepare('SELECT COUNT(*) n FROM workspace_index_documents WHERE entity_id=?').get(old.entry_id).n,current_revision_id:cur.revision_id,hits});
queries=[]; let page=listDirectEntryPage(service,{limit:20,summary:true});
record('R06-summary-n-plus-one',{reproduced:queries.length>=2*page.entries.length,entries:page.entries.length,query_count:queries.length,body_reads:queries.filter(x=>x.sql.includes('body_markdown')).length,queries:queries.map(x=>x.sql)});
queries=[];findKnowledgeCandidates(db,{title:'audit'});
record('R07-find-fullscan',{reproduced:queries.some(x=>/body_markdown/.test(x.sql)&&!/(LIMIT|MATCH)/.test(x.sql)),query:queries[0]?.sql});
console.log(JSON.stringify(out,null,2));raw.close();
