// Node >=22.16.0, builtin modules only. Does not touch user data.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';
import assert from 'node:assert/strict';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const db = new DatabaseSync(':memory:');
const tests=[];
const test=(name,fn)=>{ fn(); tests.push({name,status:'passed'}); };
const scalar=(sql,...v)=>Object.values(db.prepare(sql).get(...v))[0];
const n='2026-10-03T00:00:00.000Z';
const block={schema_version:1,blocks:[{id:'b1',kind:'paragraph',text:'Verified text',citation_ids:['c1']}]};
const cites=[{id:'c1',source_version_id:'sv_demo',excerpt:'Verified text'}];
const revision=(entry,id,num=1,doc=block,citations=cites,parent=null)=>db.prepare(`INSERT INTO knowledge_revisions
(revision_id,entry_id,revision_no,parent_revision_id,action,title,claim,document_json,citations_json,state_json,content_hash,revision_hash,created_by,created_at)
VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id,entry,num,parent,'create','Title','Claim',JSON.stringify(doc),JSON.stringify(citations),'{}','hash-content','hash-revision','human',n);
const entry=(id,revisionId)=>db.prepare(`INSERT INTO knowledge_entries
(entry_id,scope_id,kind,status,sensitivity,current_revision_id,version,created_at,updated_at)
VALUES (?,'personal','analysis','active','normal',?,1,?,?)`).run(id,revisionId,n,n);
const reject=(fn,re)=>assert.throws(fn,re);
db.exec(readFileSync(resolve(root,'sql/knowledge-v2.sql'),'utf8'));
test('exactly seven ordinary domain tables',()=>assert.equal(scalar("SELECT count(*) FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'"),7));
test('no virtual tables or FTS shadow tables',()=>assert.equal(scalar("SELECT count(*) FROM sqlite_schema WHERE type='table' AND (upper(sql) LIKE '%CREATE VIRTUAL TABLE%' OR name LIKE '%fts%')"),0));
db.prepare(`INSERT INTO knowledge_sources(source_version_id,source_key,source_kind,fingerprint,canonicalization_version,verification,sensitivity,locator_json,provenance_json,created_by,created_at)
VALUES ('sv_demo','mail:account:mid','email','sha256:demo','v1','reference_verified','normal','{}','{}','human',?)`).run(n);
test('deferred entry/current-revision cycle commits',()=>{ db.exec('BEGIN IMMEDIATE');entry('kn_a','kr_a');revision('kn_a','kr_a');db.exec('COMMIT'); });
test('current revision must belong to same entry',()=>{db.exec('BEGIN');entry('kn_b','kr_a');reject(()=>db.exec('COMMIT'),/FOREIGN KEY/);db.exec('ROLLBACK');});
test('revisions immutable on update',()=>reject(()=>db.exec("UPDATE knowledge_revisions SET claim='changed'"),/IMMUTABLE/));
test('revisions immutable on delete',()=>reject(()=>db.exec('DELETE FROM knowledge_revisions'),/IMMUTABLE/));
test('citation must reference an existing source version',()=>reject(()=>revision('kn_a','kr_bad1',2,block,[{id:'c1',source_version_id:'missing'}]),/CITATION_SOURCE_INVALID/));
test('citation IDs must be unique',()=>reject(()=>revision('kn_a','kr_bad2',2,block,[...cites,...cites]),/CITATION_ID_DUPLICATE/));
test('block IDs must be unique',()=>reject(()=>revision('kn_a','kr_bad3',2,{schema_version:1,blocks:[...block.blocks,...block.blocks]}),/BLOCK_ID_DUPLICATE/));
test('block citation must resolve within the revision',()=>reject(()=>revision('kn_a','kr_bad4',2,{schema_version:1,blocks:[{...block.blocks[0],citation_ids:['absent']}]}),/BLOCK_CITATION_INVALID/));
test('quote requires citation',()=>reject(()=>revision('kn_a','kr_bad5',2,{schema_version:1,blocks:[{id:'b1',kind:'quote',text:'q',citation_ids:[]}]}),/QUOTE_CITATION_REQUIRED/));
test('index accepts current revision',()=>db.prepare("INSERT INTO knowledge_terms VALUES ('verified','kn_a','kr_a','body',1)").run());
test('index rejects non-current revision',()=>{revision('kn_a','kr_a2',2,block,cites,'kr_a');reject(()=>db.prepare("INSERT INTO knowledge_terms VALUES ('obsolete','kn_a','kr_a2','body',1)").run(),/NOT_CURRENT/);});
test('invalid JSON rejected',()=>reject(()=>db.prepare("INSERT INTO workspace_events(event_id,aggregate_type,aggregate_id,event_type,actor,payload_hash,payload_json,created_at) VALUES ('ev_bad','knowledge','kn_a','x','human','h','bad',?)").run(n),/JSON|CHECK|malformed/i));
test('source identity immutable; sensitivity may rise but not fall',()=>{reject(()=>db.exec("UPDATE knowledge_sources SET fingerprint='x'"),/IMMUTABLE/);db.exec("UPDATE knowledge_sources SET sensitivity='restricted'");reject(()=>db.exec("UPDATE knowledge_sources SET sensitivity='normal'"),/DOWNGRADE/);});
test('entry sensitivity cannot be silently downgraded',()=>{db.exec("UPDATE knowledge_entries SET sensitivity='restricted'");reject(()=>db.exec("UPDATE knowledge_entries SET sensitivity='normal'"),/DOWNGRADE/);});
const op=()=>db.prepare(`INSERT INTO workspace_operations(operation_id,scope_id,principal_id,kind,action,request_key,request_hash,status,effect_state,request_json,created_at,updated_at)
VALUES ('op_1','personal','human','knowledge_write','create','req_repeat','hash','succeeded','applied','{}',?,?)`).run(n,n);
test('idempotency key namespace uniqueness',()=>{op();reject(()=>db.prepare(`INSERT INTO workspace_operations SELECT 'op_2',parent_operation_id,scope_id,principal_id,kind,action,request_key,request_hash,target_id,expected_version,status,effect_state,request_json,response_json,error_code,lease_token,lease_expires_at,attempt,max_attempts,next_run_at,retain_until,created_at,updated_at FROM workspace_operations WHERE operation_id='op_1'`).run(),/UNIQUE/);});
test('operation idempotency identity immutable',()=>reject(()=>db.exec("UPDATE workspace_operations SET request_hash='changed' WHERE operation_id='op_1'"),/OPERATION_IDENTITY_IMMUTABLE/));
test('resource content identity immutable',()=>{db.prepare(`INSERT INTO workspace_resources
(resource_id,kind,storage_class,object_hash,object_key,media_type,size_bytes,sensitivity,availability,lifecycle_state,created_at,updated_at)
VALUES ('rs_demo','attachment','object','sha256:demo','ab/demo.bin','application/octet-stream',8,'normal','available','active',?,?)`).run(n,n);reject(()=>db.exec("UPDATE workspace_resources SET object_hash='sha256:changed' WHERE resource_id='rs_demo'"),/RESOURCE_CONTENT_IMMUTABLE/);});
test('unknown external effect cannot be auto-marked succeeded',()=>reject(()=>db.exec("UPDATE workspace_operations SET effect_state='unknown',status='succeeded' WHERE operation_id='op_1'"),/CHECK/));
test('unknown external effect can require reconciliation',()=>db.exec("UPDATE workspace_operations SET effect_state='unknown',status='needs_action' WHERE operation_id='op_1'"));
test('audit events immutable',()=>{db.prepare("INSERT INTO workspace_events(event_id,aggregate_type,aggregate_id,event_type,actor,payload_hash,payload_json,created_at) VALUES ('ev_a','knowledge','kn_a','created','human','h','{}',?)").run(n);reject(()=>db.exec('DELETE FROM workspace_events'),/IMMUTABLE/);});
test('standalone domain foreign key check',()=>assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]));
db.exec(readFileSync(resolve(root,'sql/core-v2-baseline.sql'),'utf8'));
test('full baseline has exactly 51 ordinary application tables',()=>assert.equal(scalar("SELECT count(*) FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'"),51));
test('attachments reference source versions, not removed source heads',()=>{const fks=db.prepare('PRAGMA foreign_key_list(attachments)').all();assert(fks.some(x=>x.table==='knowledge_sources'&&x.from==='source_version_id'));assert(!fks.some(x=>x.table==='workspace_sources'));});
test('full baseline foreign key check',()=>assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]));
test('full baseline integrity check',()=>assert.equal(scalar('PRAGMA integrity_check'),'ok'));
const result={node:process.version,sqlite:scalar('SELECT sqlite_version()'),domain_tables:7,baseline_domain_tables:38,reduction_percent:100*(38-7)/38,full_application_tables:51,tests};
writeFileSync(resolve(root,'evidence/schema-smoke-results.json'),JSON.stringify(result,null,2)+'\n');
console.log(JSON.stringify(result,null,2));db.close();
