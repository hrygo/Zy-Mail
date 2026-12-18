#!/usr/bin/env node
import { getDb, initSchema, closeDb, recordVerifiedSessionState } from "../../src/db/index.js";
import { syncMailbox } from "../../src/services/mailbox-sync.js";
import { ensureBackgroundSession } from "../../src/auth/session-maintainer.js";
import { ApiSession } from "../../src/auth/api-session.js";
const args=process.argv.slice(2),kind=args.includes("--outbound")?"outbound":"inbound",i=args.indexOf("--lookback-hours"),n=i>=0?Number.parseInt(args[i+1],10):72,lookbackHours=Number.isFinite(n)&&n>0?n:72;
const db=getDb();initSchema(db);try{
  const health=await ensureBackgroundSession();
  if(!health.ok)throw new Error("Session unavailable: "+health.status+(health.error?" ("+health.error+")":""));
  recordVerifiedSessionState(db,{attemptedAt:health.attemptedAt||new Date().toISOString()});
  const session=new ApiSession();
  if(!session.loadPersisted())throw new Error("Validated session was not persisted");
  console.log(JSON.stringify(await syncMailbox({db,kind,lookbackHours,session,initializeSession:false}),null,2));
}finally{closeDb();}
