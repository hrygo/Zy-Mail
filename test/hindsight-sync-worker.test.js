import test from 'node:test';
import assert from 'node:assert/strict';
import { createHindsightSyncWorker } from '../src/integrations/hindsight/sync-worker.js';

test('worker is opt-in, serialized, runs at most once per minute and aborts on close',async()=>{
  let enabled=false,enqueues=0,flushes=0,aborted=false,scheduled=[],cleared=[];
  const sync={enqueueChanges:async()=>{enqueues++;},flush:({signal})=>{flushes++;return new Promise(resolve=>signal.addEventListener('abort',()=>{aborted=true;resolve({state:'unknown'});},{once:true}));}};
  const timers={setTimeout:(fn,ms)=>{scheduled.push({fn,ms});return scheduled.length;},clearTimeout:id=>cleared.push(id)};
  const worker=createHindsightSyncWorker({sync,isEnabled:()=>enabled,timers});worker.start();assert.equal(enqueues,0);
  enabled=true;worker.start();worker.start();await Promise.resolve();await Promise.resolve();assert.equal(enqueues,1);assert.equal(flushes,1);
  await worker.stop();assert.equal(aborted,true);assert.equal(scheduled.length,0);assert.equal(worker.status().state,'sync_deferred');
  const fast=createHindsightSyncWorker({sync:{enqueueChanges:async()=>{},flush:async()=>({state:'accepted'})},timers});fast.start();
  await new Promise(resolve=>setImmediate(resolve));assert.equal(scheduled[0].ms,60_000);await fast.stop();assert.deepEqual(cleared,[1]);
});
