import { randomUUID } from 'node:crypto';
import { constants,closeSync,lstatSync,mkdirSync,openSync,readFileSync,unlinkSync,writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { replacePath } from '../../install/atomic.js';
import { createOperationService } from '../../knowledge/operations.js';
import { createEventService } from '../../knowledge/events.js';
import { hashCanonical } from '../../workspace/canonical.js';
import { paths } from '../../paths.js';
import { resolveHindsightConfig } from './config.js';
import { buildHindsightKnowledgeProjection,hindsightAccountKey,hindsightDocumentId } from './projection.js';

const ITEM='hindsight_sync_item',BATCH='hindsight_retain_batch',DELETE='hindsight_delete_document';
const json=value=>{try{return JSON.parse(value??'null');}catch{return null;}};
const day=clock=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai'}).format(new Date(clock()));
function writeCheckpoint(path,value){
  mkdirSync(dirname(path),{recursive:true});
  const temporary=`${path}.tmp-${randomUUID()}`;
  try{writeFileSync(temporary,JSON.stringify(value)+'\n',{mode:0o600,flag:'wx'});replacePath(temporary,path,{platform:process.platform});}
  finally{try{unlinkSync(temporary);}catch{}}
}
export function readHindsightCheckpoint(path){
  let fd;
  try{
    const stat=lstatSync(path);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>65536)throw new Error('Invalid sync checkpoint');
    fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
    const state=JSON.parse(readFileSync(fd,'utf8'));
    if(state.schema_version!==1||!state.targets||typeof state.targets!=='object'||Array.isArray(state.targets))throw new Error('Invalid sync checkpoint');
    return state;
  }catch(error){if(error.code==='ENOENT')return {schema_version:1,targets:{}};throw error;}
  finally{if(fd!==undefined)closeSync(fd);}
}

/** Local event projection only. Neither construction nor enqueue contacts Hindsight. */
export function createHindsightSync({db,provider,reader,principal,accountNamespace,config,clock=()=>new Date(),
  statePath=paths.hindsightSyncState,checkpointWriter=writeCheckpoint}={}){
  const operations=createOperationService({db,clock}),events=createEventService({db,clock});
  let inFlight=null,lastResult={state:'sync_deferred'};
  const iso=()=>new Date(clock()).toISOString();
  const settings=()=>resolveHindsightConfig(typeof config==='function'?config():config);
  function context(){
    const r=settings(),c=r.config;
    const target=hashCanonical('hindsight-sync-target',1,{account:accountNamespace,endpoint:c.endpoint,bank_id:c.bank_id});
    return {...r,target,actor:`hindsight-sync:${target.slice(7)}`,enabled:c.enabled&&c.allow_write};
  }
  const stillEnabled=ctx=>context().enabled&&context().target===ctx.target;
  function ownRows(ctx,action,where='',params=[],limit=100){
    return db.prepare(`SELECT * FROM workspace_operations WHERE kind='projection' AND principal_id=? AND action=? ${where}
      ORDER BY created_at,operation_id LIMIT ?`).all(ctx.actor,action,...params,limit);
  }
  function checkpoint(ctx){
    const file=readHindsightCheckpoint(statePath);let state=file.targets[ctx.target];
    if(!state){
      if(Object.keys(file.targets).length>=64)throw new Error('Too many sync targets');
      const prior=db.prepare(`SELECT MIN(CAST(json_extract(request_json,'$.enable_seq') AS INTEGER)) AS n FROM workspace_operations
        WHERE kind='projection' AND principal_id=? AND action=?`).get(ctx.actor,ITEM).n;
      const baseline=prior??db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM workspace_events').get().n;
      state={enable_seq:baseline,after_seq:baseline,lifecycle_after:'',config_fingerprint:ctx.fingerprint};
      file.targets[ctx.target]=state;checkpointWriter(statePath,file);
    }
    if(!Number.isSafeInteger(state.enable_seq)||!Number.isSafeInteger(state.after_seq)||state.enable_seq<0||state.after_seq<state.enable_seq)throw new Error('Invalid sync cursor');
    return {file,state};
  }
  function projection(ctx,entry_id,revision_id=null){
    return buildHindsightKnowledgeProjection({db,reader,principal,accountNamespace,bank_id:ctx.config.bank_id,entry_id,revision_id,clock});
  }
  function begin(ctx,action,key,request,target_id){
    return operations.begin({scope_id:'personal',principal_id:ctx.actor,kind:'projection',action,
      request_key:key,request,target_id});
  }
  function finishUnsent(operation,state){
    const lease=operations.claimLease(operation.operation_id);
    operations.succeed(operation.operation_id,lease.lease_token,{effect_state:'none',result:{state}});
  }
  function queueDelete(ctx,entry_id,document_id,revision_id,enable_seq){
    const exported=db.prepare(`SELECT 1 FROM workspace_operations p,json_each(p.request_json,'$.members') m
      WHERE p.kind='projection' AND p.principal_id=? AND p.action=? AND p.effect_state IN ('executing','applied','unknown')
        AND json_extract(m.value,'$.document_id')=? LIMIT 1`).get(ctx.actor,BATCH,document_id);
    if(!exported)return 0;
    const request={protocol:1,target:ctx.target,entry_id,document_id,revision_id,enable_seq};
    const result=begin(ctx,DELETE,hashCanonical('hindsight-delete-job',1,request),request,document_id);
    return result.status==='new'?1:0;
  }
  function enqueueOne(ctx,entry_id,enable_seq){
    const row=db.prepare('SELECT scope_id,current_revision_id FROM knowledge_entries WHERE entry_id=?').get(entry_id);
    if(!row||row.scope_id!=='personal')return 0;
    const p=projection(ctx,entry_id),document_id=hindsightDocumentId({accountNamespace,bank_id:ctx.config.bank_id,scope_id:row.scope_id,entry_id});
    const request={protocol:1,target:ctx.target,account_key:hindsightAccountKey(accountNamespace),bank_id:ctx.config.bank_id,
      entry_id,revision_id:row.current_revision_id,document_id,enable_seq,availability:p.state,
      payload_hash:p.payload_hash??null,item:p.item??null};
    const key=hashCanonical('hindsight-sync-item',1,{target:ctx.target,scope:row.scope_id,entry_id,revision_id:row.current_revision_id,payload_hash:request.payload_hash});
    const queued=begin(ctx,ITEM,key,request,document_id);
    if(queued.status==='new'&&p.state!=='available')finishUnsent(queued.operation,p.state);
    if(p.state!=='available')queueDelete(ctx,entry_id,document_id,row.current_revision_id,enable_seq);
    return queued.status==='new'?1:0;
  }
  async function enqueueChanges({after_seq,limit=50}={}){
    const ctx=context();if(!ctx.enabled)return {state:'disabled',queued:0};
    if(!Number.isSafeInteger(limit)||limit<1||limit>100)throw new TypeError('Invalid event limit');
    const {file,state}=checkpoint(ctx);
    if(after_seq!==undefined&&after_seq!==state.after_seq)throw new TypeError('Explicit sync cursor mismatch');
    const changes=events.projectionChanges({after_seq:state.after_seq,limit});let queued=0;
    db.transaction(()=>{for(const entry_id of new Set(changes.map(e=>e.aggregate_id)))queued+=enqueueOne(ctx,entry_id,state.enable_seq);})();
    if(changes.length){state.after_seq=changes.at(-1).seq;state.config_fingerprint=ctx.fingerprint;checkpointWriter(statePath,file);}
    return {state:'queued',queued,after_seq:state.after_seq};
  }
  function lifecycleAudit(ctx){
    const {file,state}=checkpoint(ctx);
    // Only this provider's exported object references, never mailbox/history scans.
    const rows=db.prepare(`SELECT json_extract(m.value,'$.document_id') AS target_id,json_extract(m.value,'$.entry_id') AS entry_id
      FROM workspace_operations p,json_each(p.request_json,'$.members') m
      WHERE p.kind='projection' AND p.principal_id=? AND p.action=? AND p.effect_state IN ('executing','applied','unknown')
        AND json_extract(m.value,'$.document_id')>? GROUP BY target_id ORDER BY target_id LIMIT 50`)
      .all(ctx.actor,BATCH,state.lifecycle_after||'');
    db.transaction(()=>{for(const row of rows){if(projection(ctx,row.entry_id).state!=='available'){
      const head=db.prepare('SELECT current_revision_id FROM knowledge_entries WHERE entry_id=?').get(row.entry_id);
      queueDelete(ctx,row.entry_id,row.target_id,head?.current_revision_id??null,state.enable_seq);
    }}})();
    state.lifecycle_after=rows.length===50?rows.at(-1).target_id:'';checkpointWriter(statePath,file);
  }
  const pendingForDocument=(ctx,id)=>Boolean(db.prepare(`SELECT 1 FROM workspace_operations p,json_each(p.request_json,'$.members') m
    WHERE p.kind='projection' AND p.principal_id=? AND p.action=? AND p.status IN ('pending','running','needs_action')
      AND json_extract(m.value,'$.document_id')=? LIMIT 1`).get(ctx.actor,BATCH,id));
  function cancelUnsent(ctx,op,state='superseded'){
    db.prepare(`UPDATE workspace_operations SET status='cancelled',effect_state='none',response_json=?,updated_at=?
      WHERE operation_id=? AND kind='projection' AND principal_id=? AND status='pending' AND effect_state='none' AND json_extract(response_json,'$.batch_operation_id') IS NULL`)
      .run(JSON.stringify({state}),iso(),op.operation_id,ctx.actor);
  }
  function capUsage(ctx){
    return db.prepare(`SELECT COALESCE(SUM(CAST(json_extract(request_json,'$.document_count') AS INTEGER)),0) AS n FROM workspace_operations
      WHERE kind='projection' AND principal_id=? AND action=? AND (
        status IN ('pending','running','needs_action') OR (status='succeeded' AND (COALESCE(json_extract(response_json,'$.quota_day'),json_extract(request_json,'$.quota_day'))=? OR substr(datetime(updated_at,'+8 hours'),1,10)=?)))`)
      .get(ctx.actor,BATCH,day(clock),day(clock)).n;
  }
  function prepareBatch(ctx,maxDocuments){
    return db.transaction(()=>{
      const remaining=Math.min(maxDocuments,ctx.config.sync_max_documents_per_day-capUsage(ctx));if(remaining<=0)return null;
      const members=[],documents=new Set();
      for(const op of ownRows(ctx,ITEM,"AND status='pending' AND effect_state='none' AND json_extract(response_json,'$.batch_operation_id') IS NULL",[],100)){
        const r=json(op.request_json),p=projection(ctx,r.entry_id,r.revision_id);
        if(p.state!=='available'||p.payload_hash!==r.payload_hash){cancelUnsent(ctx,op);continue;}
        if(op.retain_until<=iso()){db.prepare("UPDATE workspace_operations SET status='needs_action',error_code='OBJECT_NOT_AVAILABLE' WHERE operation_id=? AND status='pending'").run(op.operation_id);continue;}
        if(documents.has(op.target_id)||pendingForDocument(ctx,op.target_id))continue;
        if(db.prepare("SELECT 1 FROM workspace_operations WHERE principal_id=? AND action=? AND target_id=? AND status IN ('pending','running','needs_action') LIMIT 1").get(ctx.actor,DELETE,op.target_id))continue;
        members.push(op);documents.add(op.target_id);if(members.length>=remaining)break;
      }
      if(!members.length)return null;
      const operation_id=randomUUID();
      const request={protocol:1,target:ctx.target,operation_id,document_count:members.length,quota_day:day(clock),
        members:members.map(op=>({operation_id:op.operation_id,document_id:op.target_id,entry_id:json(op.request_json).entry_id,
          revision_id:json(op.request_json).revision_id,payload_hash:json(op.request_json).payload_hash,item:json(op.request_json).item}))};
      const batch=begin(ctx,BATCH,`batch-${operation_id}`,request,`batch-${operation_id}`).operation;
      for(const op of members)db.prepare("UPDATE workspace_operations SET response_json=?,effect_state='prepared',updated_at=? WHERE operation_id=? AND json_extract(response_json,'$.batch_operation_id') IS NULL AND status='pending'").run(JSON.stringify({state:'prepared',batch_operation_id:batch.operation_id}),iso(),op.operation_id);
      return batch;
    })();
  }
  function verifyMembers(batch){
    const request=json(batch.request_json);
    for(const member of request.members)db.prepare(`UPDATE workspace_operations SET status='succeeded',effect_state='applied',response_json=?,
      lease_token=NULL,lease_expires_at=NULL,updated_at=? WHERE operation_id=? AND kind='projection' AND status IN ('pending','running','needs_action')`)
      .run(JSON.stringify({state:'verified',batch_operation_id:batch.operation_id,remote_operation_id:request.operation_id}),iso(),member.operation_id);
  }
  function cancelPreparedBatch(ctx,batch){
    return db.transaction(()=>{
      const changed=db.prepare("UPDATE workspace_operations SET status='cancelled',response_json=?,updated_at=? WHERE operation_id=? AND status='pending' AND effect_state='none'")
        .run(JSON.stringify({state:'superseded_before_send'}),iso(),batch.operation_id).changes;
      if(changed)for(const member of json(batch.request_json).members)db.prepare("UPDATE workspace_operations SET response_json=NULL,effect_state='none',updated_at=? WHERE operation_id=? AND status='pending' AND effect_state='prepared'").run(iso(),member.operation_id);
      return Boolean(changed);
    })();
  }
  async function reconcile(ctx,signal){
    const candidates=db.prepare(`SELECT * FROM workspace_operations WHERE kind='projection' AND principal_id=? AND action IN (?,?)
      AND effect_state IN ('executing','unknown') AND status IN ('pending','running','needs_action')
      AND (lease_expires_at IS NULL OR lease_expires_at<=?) ORDER BY updated_at,operation_id LIMIT 2`).all(ctx.actor,BATCH,DELETE,iso());
    let verified=0;
    for(const op of candidates){
      if(!stillEnabled(ctx)||signal?.aborted)break;
      const r=json(op.request_json),old=json(op.response_json)||{};
      let result;
      try{result=op.action===BATCH?await provider.readOperation({operation_id:r.operation_id,signal}):await provider.readDocument({document_id:r.document_id,signal});}
      catch{result={state:'unknown',effect_state:'unknown'};}
      const done=result.state==='verified'||(op.action===DELETE&&result.state==='absent');
      db.transaction(()=>{
        if(operations.reconcileProjection(op,{verified:done,accepted:result.state==='accepted',result:{...old,state:done?'verified':result.state,remote_operation_id:r.operation_id??null,usage:result.usage??'unknown'}})&&done){
          verified++;if(op.action===BATCH)verifyMembers(op);
        }
      })();
    }
    return verified;
  }
  async function flushOnce({max_documents=10,signal}={}){
    const ctx=context();if(!ctx.enabled)return {state:'disabled'};
    if(!Number.isSafeInteger(max_documents)||max_documents<0||max_documents>10)throw new TypeError('Invalid sync document budget');
    lifecycleAudit(ctx);
    const queued=ownRows(ctx,BATCH,"AND status IN ('pending','running','needs_action')",[],1).length
      ||ownRows(ctx,ITEM,"AND status='pending'",[],1).length||ownRows(ctx,DELETE,"AND status IN ('pending','running','needs_action')",[],1).length;
    if(!queued)return {state:'idle',verified:0}; // No health/metadata request when there is no work.
    const caps=await provider.capabilities({signal});
    if(!caps.async_retain||!caps.document_delete||!caps.operation_read)return {state:'needs_action',
      reason:caps.state==='degraded'&&['request_failed','timeout'].includes(caps.reasons?.[0])?'endpoint_unavailable':'write_capability_unavailable'};
    if(!stillEnabled(ctx)||signal?.aborted)return {state:'disabled'};
    const verified=await reconcile(ctx,signal);
    let deleted=0;
    for(const op of ownRows(ctx,DELETE,"AND status='pending' AND effect_state='none'",[],50)){
      if(pendingForDocument(ctx,op.target_id))continue;
      if(!stillEnabled(ctx)||signal?.aborted)break;
      const r=json(op.request_json),lease=operations.claimLease(op.operation_id);
      operations.projectionProgress(op.operation_id,lease.lease_token,{keep_running:true,result:{state:'submitted'}});
      let result;try{result=await provider.deleteDocument({document_id:r.document_id,signal});}catch{result={state:'unknown',effect_state:'unknown'};}
      if(result.state==='verified'){operations.succeed(op.operation_id,lease.lease_token,{result:{state:'verified'},effect_state:'applied'});deleted++;}
      else if(result.effect_state==='none'&&result.state==='failed')operations.fail(op.operation_id,lease.lease_token,{code:'COMMAND_FAILED',retryable:result.retryable===true,effect_state:'none'});
      else operations.projectionProgress(op.operation_id,lease.lease_token,{effect_state:'unknown',result:{state:result.state??'unknown'}});
      break;
    }
    if(!stillEnabled(ctx)||signal?.aborted)return {state:'disabled',verified,deleted};
    if(max_documents===0)return {state:deleted||verified?'verified':'deferred',verified,deleted};
    // Resume a persisted but definitely unsent batch before freezing new membership.
    let batch=ownRows(ctx,BATCH,"AND status='pending' AND effect_state='none' AND attempt<max_attempts AND (next_run_at IS NULL OR next_run_at<=?)",[iso()],1)[0];
    if(batch){
      const request=json(batch.request_json);
      if(request.members.some(m=>projection(ctx,m.entry_id,m.revision_id).payload_hash!==m.payload_hash)){
        cancelPreparedBatch(ctx,batch);batch=null;
      }
    }
    if(!batch)batch=prepareBatch(ctx,Math.max(0,Math.min(10,max_documents)));
    if(!batch)return {state:deleted||verified?'verified':'deferred',verified,deleted,
      ...(capUsage(ctx)>=ctx.config.sync_max_documents_per_day?{reason:'quota_exhausted'}:{})};
    const request=json(batch.request_json);
    if(batch.retain_until<=iso())return {state:'needs_action',reason:'payload_expired',verified,deleted};
    if(!stillEnabled(ctx)||signal?.aborted)return {state:'disabled',verified,deleted};
    const lease=operations.claimLease(batch.operation_id),quota_day=day(clock);
    operations.projectionProgress(batch.operation_id,lease.lease_token,{keep_running:true,result:{state:'submitted',quota_day,remote_operation_id:request.operation_id}});
    let result;
    try{result=await provider.retainBatch({items:request.members.map(m=>m.item),operation_id:request.operation_id,signal});}
    catch{result={state:'unknown',effect_state:'unknown'};}
    if(result.state==='accepted')operations.projectionProgress(batch.operation_id,lease.lease_token,{result:{state:'accepted',quota_day,remote_operation_id:request.operation_id,usage:result.usage??'unknown'}});
    else if(['failed','disabled'].includes(result.state)&&result.effect_state==='none'){
      const failed=operations.fail(batch.operation_id,lease.lease_token,{code:'COMMAND_FAILED',retryable:result.retryable===true,effect_state:'none',retry_after_ms:60_000});
      if(failed.status==='failed')for(const member of request.members)db.prepare("UPDATE workspace_operations SET status='failed',effect_state='none',error_code='COMMAND_FAILED',updated_at=? WHERE operation_id=? AND status='pending'").run(iso(),member.operation_id);
    }else operations.projectionProgress(batch.operation_id,lease.lease_token,{effect_state:'unknown',result:{state:result.state??'unknown',quota_day,remote_operation_id:request.operation_id,usage:result.usage??'unknown'}});
    const warning=result.warnings?.[0];
    const reason=warning==='http_429'?'quota_exhausted':['request_failed','timeout'].includes(warning)?'endpoint_unavailable':undefined;
    return {state:result.state??'unknown',operation_id:batch.operation_id,remote_operation_id:request.operation_id,verified,deleted,usage:result.usage??'unknown',...(reason?{reason}:{})};
  }
  function flush(input){
    if(inFlight)return inFlight;
    inFlight=flushOnce(input).then(result=>{
      lastResult=result;
      const ctx=context();
      if(ctx.enabled){
        try{
          const {file,state}=checkpoint(ctx);
          state.last_observation={state:result.state,reason:result.reason??null,at:iso()};
          checkpointWriter(statePath,file);
        }catch{ /* Diagnostics must not change a committed remote operation. */ }
      }
      return result;
    }).finally(()=>{inFlight=null;});return inFlight;
  }
  function status(){const ctx=context();return {state:ctx.enabled?lastResult.state:'disabled',configured:ctx.config.enabled,
    allow_write:ctx.config.allow_write,last_result:lastResult,usage:'unknown'};}
  return Object.freeze({enqueueChanges,flush,status});
}
