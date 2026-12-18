// Read-only target schema verifier. Use on a staging/copy DB after implementing V2.
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
if(!process.argv[2]) {console.error('Usage: node tools/check-schema.mjs /path/to/staging.sqlite');process.exit(2);}
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const target=['knowledge_entries','knowledge_revisions','knowledge_sources','workspace_resources','workspace_operations','workspace_events','knowledge_terms'];
const core=JSON.parse(readFileSync(resolve(root,'evidence/retained-core-tables.json'),'utf8'));
const permittedMail=['emails_fts','emails_fts_data','emails_fts_idx','emails_fts_content','emails_fts_docsize','emails_fts_config'];
const expected=new Set([...target,...core]);
const old=JSON.parse(readFileSync(resolve(root,'evidence/table-reference-map.json'),'utf8')).domain_tables;
const db=new DatabaseSync(resolve(process.argv[2]),{readOnly:true,enableForeignKeyConstraints:true});
try{
 const names=db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(x=>x.name);
 const missing=[...expected].filter(x=>!names.includes(x));
 const unexpected=names.filter(x=>!expected.has(x)&&!permittedMail.includes(x));
 const revived=old.filter(x=>!target.includes(x)&&names.includes(x));
 const foreignKeys=db.prepare('PRAGMA foreign_key_check').all();
 const integrity=db.prepare('PRAGMA integrity_check').all();
 const epoch=db.prepare('PRAGMA user_version').get().user_version;
 const ok=missing.length===0&&unexpected.length===0&&revived.length===0&&foreignKeys.length===0&&integrity.length===1&&integrity[0].integrity_check==='ok'&&epoch===2000;
 const result={ok,domain_tables_found:target.filter(x=>names.includes(x)).length,ordinary_expected_tables:expected.size,optional_mail_fts_tables:names.filter(x=>permittedMail.includes(x)),missing,unexpected,revived,foreign_key_violations:foreignKeys,integrity,epoch_marker:epoch};
 console.log(JSON.stringify(result,null,2));if(!ok)process.exitCode=1;
}finally{db.close();}
