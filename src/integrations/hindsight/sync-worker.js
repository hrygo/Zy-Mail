/** One worker owned by the existing WebUI process. No daemon and no overlap. */
export function createHindsightSyncWorker({sync,isEnabled=()=>true,timers={setTimeout,clearTimeout},intervalMs=60_000}={}){
  let started=false,timer=null,controller=null,inFlight=null,last={state:'sync_deferred'};
  async function tick(){
    if(!started||!isEnabled())return;
    controller=new AbortController();
    const signal=controller.signal;
    inFlight=(async()=>{
      try{await sync.enqueueChanges();if(started&&!signal.aborted&&isEnabled())last=await sync.flush({signal});}
      catch{last={state:'needs_action',reason:'background_sync_unavailable'};}
    })();
    try{await inFlight;}finally{inFlight=null;controller=null;
      if(started){timer=timers.setTimeout(()=>{timer=null;void tick();},Math.max(60_000,intervalMs));timer?.unref?.();}}
  }
  function start(){if(started||!isEnabled())return;started=true;void tick();}
  async function stop(){started=false;if(timer!==null)timers.clearTimeout(timer);timer=null;controller?.abort();await inFlight;}
  return Object.freeze({start,stop,status:()=>({state:started?last.state:'sync_deferred',running:started,in_flight:Boolean(inFlight),last_result:last})});
}
