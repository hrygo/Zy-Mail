import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/db/driver.js';
import { createSchemaV2,KNOWLEDGE_V2_TABLES } from '../src/db/schema-v2.js';
import { createOperationService } from '../src/knowledge/operations.js';
import { dailyCaptureQuotaMigration,createDailyCaptureQuota,DAILY_CAPTURE_QUOTA_SQL } from '../src/db/migrations/daily-capture-quota.js';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
test('daily reservations are cross-scope, durable for unknown effects and roll over by actual CST commit day',t=>{
  const db=createDatabase(':memory:');createSchemaV2(db,{appVersion:'test'});t.after(()=>db.close());
  dailyCaptureQuotaMigration.up(db);assert.equal(dailyCaptureQuotaMigration.verify(db).ok,true);
  assert.equal(`sha256:${createHash('sha256').update(DAILY_CAPTURE_QUOTA_SQL).digest('hex')}`,dailyCaptureQuotaMigration.checksum);
  assert.equal(KNOWLEDGE_V2_TABLES.every(name=>db.prepare('SELECT 1 FROM sqlite_master WHERE type=\'table\' AND name=?').get(name)),true);
  let now=new Date('2026-11-05T15:59:59Z');const clock=()=>now;
  const operations=createOperationService({db,clock}),quota=createDailyCaptureQuota({db,clock});
  const begin=(i,scope='personal')=>operations.begin({scope_id:scope,principal_id:'agent',kind:'knowledge_write',action:'create',request_key:`req_test_${i}`,request:{i}}).operation.operation_id;
  const reserve=(i,scope)=>db.transaction(()=>{const id=begin(i,scope);quota.reserve({operationId:id,accountKey:'account',candidateKey:`candidate-${i}`,mode:'daily'});return id;})();
  const a=reserve(1),b=reserve(2,'another'),c=reserve(3);quota.finish(a,{outcome:'created'});quota.finish(b,{outcome:'revised'});
  assert.throws(()=>reserve(4),e=>e.code==='DAILY_CAPTURE_LIMIT');
  quota.finish(c,{outcome:'no_change'});const d=reserve(5);
  now=new Date('2026-11-05T16:00:01Z');quota.finish(d,{outcome:'created'});
  assert.equal(db.prepare('SELECT quota_day FROM workspace_operations WHERE operation_id=?').get(d).quota_day,'2026-11-06');
  reserve(6);reserve(7);assert.throws(()=>reserve(8),e=>e.code==='DAILY_CAPTURE_LIMIT');
});
test('an old connection without the runtime contract cannot start a knowledge write',t=>{
  const root=mkdtempSync(join(tmpdir(),'quota-fence-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const path=join(root,'mail.db'),db=createDatabase(path);createSchemaV2(db);dailyCaptureQuotaMigration.up(db);db.close();
  const old=new DatabaseSync(path);t.after(()=>old.close());
  assert.throws(()=>old.prepare(`INSERT INTO workspace_operations(operation_id,scope_id,principal_id,kind,action,request_key,request_hash,status,effect_state,request_json,created_at,updated_at)
    VALUES ('op_old','personal','old','knowledge_write','create','req_old','hash','pending','none','{}','2026-11-05','2026-11-05')`).run(),/zymail_capture_contract_v1/);
});
