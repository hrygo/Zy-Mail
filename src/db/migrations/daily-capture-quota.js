import { KnowledgeError } from '../../knowledge/errors.js';

export const DAILY_CAPTURE_QUOTA_SQL=`
ALTER TABLE workspace_operations ADD COLUMN capture_mode TEXT CHECK(capture_mode IN ('human','daily','explicit_agent') OR capture_mode IS NULL);
ALTER TABLE workspace_operations ADD COLUMN capture_account_key TEXT;
ALTER TABLE workspace_operations ADD COLUMN capture_candidate_key TEXT;
ALTER TABLE workspace_operations ADD COLUMN quota_day TEXT;
ALTER TABLE workspace_operations ADD COLUMN quota_state TEXT CHECK(quota_state IN ('reserved','consumed','released') OR quota_state IS NULL);
CREATE UNIQUE INDEX idx_daily_capture_candidate ON workspace_operations(capture_account_key,capture_candidate_key) WHERE capture_candidate_key IS NOT NULL;
CREATE INDEX idx_daily_capture_quota ON workspace_operations(capture_account_key,quota_state,quota_day);
CREATE TRIGGER daily_capture_identity_immutable BEFORE UPDATE ON workspace_operations
WHEN OLD.capture_mode IS NOT NULL AND (NEW.capture_mode IS NOT OLD.capture_mode
 OR NEW.capture_account_key IS NOT OLD.capture_account_key OR NEW.capture_candidate_key IS NOT OLD.capture_candidate_key)
BEGIN SELECT RAISE(ABORT,'CAPTURE_IDENTITY_IMMUTABLE'); END;
CREATE TRIGGER daily_capture_runtime_required BEFORE INSERT ON workspace_operations WHEN NEW.kind='knowledge_write'
BEGIN SELECT CASE WHEN zymail_capture_contract_v1()<>1 THEN RAISE(ABORT,'CAPTURE_CONTRACT_REQUIRED') END; END;
`;
export const dailyCaptureQuotaMigration=Object.freeze({id:'v2-001-daily-capture-quota',
  checksum:'sha256:71e977efda797841bc9cbc08db0576dd1a7a4c6541e4548181f9a3bb3b1e44a2',
  up:db=>db.exec(DAILY_CAPTURE_QUOTA_SQL),
  verify:db=>({ok:['capture_mode','capture_account_key','capture_candidate_key','quota_day','quota_state']
    .every(name=>db.prepare('PRAGMA table_info(workspace_operations)').all().some(c=>c.name===name))
    &&!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_daily_capture_candidate'").get()}),
});

export function createDailyCaptureQuota({db,clock=()=>new Date(),limit=3}) {
  const day=()=>{const value=clock();return new Date(new Date(value).getTime()+8*3600000).toISOString().slice(0,10);};
  function assertRoom(accountKey,operationId,quotaDay=day()){
    // A pre-cutover write without trustworthy capture metadata is not guessed
    // from its payload. Only that day's automatic capture is held back.
    const unknown=db.prepare(`SELECT 1 FROM workspace_operations WHERE kind='knowledge_write' AND capture_mode IS NULL
      AND operation_id<>? AND strftime('%Y-%m-%d',created_at,'+8 hours')=? LIMIT 1`).get(operationId,quotaDay);
    if(unknown)throw new KnowledgeError('DAILY_CAPTURE_LIMIT');
    const used=db.prepare(`SELECT count(*) AS n FROM workspace_operations WHERE capture_account_key=? AND operation_id<>?
      AND (quota_state='reserved' OR (quota_state='consumed' AND quota_day=?))`).get(accountKey,operationId,quotaDay).n;
    if(used>=limit)throw new KnowledgeError('DAILY_CAPTURE_LIMIT');
  }
  function reserve({operationId,accountKey,candidateKey=null,mode,required=true}){
    if(mode==='daily'&&required)assertRoom(accountKey,operationId);
    db.prepare(`UPDATE workspace_operations SET capture_mode=?,capture_account_key=?,capture_candidate_key=?,quota_day=?,quota_state=? WHERE operation_id=?`)
      .run(mode,accountKey,candidateKey,mode==='daily'?day():null,mode==='daily'?(required?'reserved':'released'):null,operationId);
  }
  function recheck(operationId){const row=db.prepare('SELECT * FROM workspace_operations WHERE operation_id=?').get(operationId);
    if(row?.quota_state==='reserved')assertRoom(row.capture_account_key,operationId);}
  function finish(operationId,{outcome,substantive=true}={}){
    const row=db.prepare('SELECT quota_state,capture_account_key FROM workspace_operations WHERE operation_id=?').get(operationId);
    if(row?.quota_state!=='reserved')return;
    if(['pending','needs_action','unknown'].includes(outcome))return;
    const consumed=['created','revised'].includes(outcome)&&substantive;
    const commitDay=day();
    if(consumed)assertRoom(row.capture_account_key,operationId,commitDay);
    db.prepare('UPDATE workspace_operations SET quota_state=?,quota_day=? WHERE operation_id=?')
      .run(consumed?'consumed':'released',commitDay,operationId);
  }
  return Object.freeze({reserve,recheck,finish,day});
}
