import { DatabaseSync, backup } from 'node:sqlite';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const source=resolve(process.argv[2]||'');
if(!process.argv[2]) throw new Error('Usage: node tests/source-compatibility.mjs /path/to/zymail-source');
const {createDatabase}=await import(pathToFileURL(join(source,'src/db/driver.js')));
const {initSchema}=await import(pathToFileURL(join(source,'src/db/index.js')));
const db=createDatabase(':memory:');
db.exec(readFileSync(join(root,'sql/knowledge-v2.sql'),'utf8'));
db.exec(readFileSync(join(root,'sql/core-v2-baseline.sql'),'utf8'));
let oldError;
try{ initSchema(db); }catch(e){oldError={code:e.code,message:e.message};}
assert.equal(oldError?.code,'UNKNOWN_MIGRATION');
const domainOld=db.prepare("SELECT name FROM sqlite_schema WHERE name='workspace_sources'").get();
assert.equal(domainOld,undefined);
db.close();
const dir=mkdtempSync(join(tmpdir(),'zymail-backup-test-'));
let a,b;
try{
 a=new DatabaseSync(':memory:');a.exec("CREATE TABLE ordinal_test(k TEXT PRIMARY KEY); INSERT INTO ordinal_test(rowid,k) VALUES (3,'c'),(8,'a'),(12,'b');");
 const before=a.prepare('SELECT rowid,k FROM ordinal_test ORDER BY rowid').all();
 await backup(a,join(dir,'backup.sqlite'));
 b=new DatabaseSync(join(dir,'backup.sqlite'),{readOnly:true});
 assert.deepEqual(b.prepare('SELECT rowid,k FROM ordinal_test ORDER BY rowid').all(),before);
 const result={node:process.version,old_binary_rejection:oldError,legacy_table_not_recreated:true,node_backup_available:true,backup_preserves_sample_rowids:true};
 writeFileSync(join(root,'evidence/source-compatibility-results.json'),JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify(result,null,2));
}finally{b?.close();a?.close();rmSync(dir,{recursive:true,force:true});}
