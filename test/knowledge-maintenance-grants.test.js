import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntimeSigner } from '../src/knowledge/runtime.js';
import { issueChatMaintenanceGrant,issueMaintenanceGrant,verifyMaintenanceGrant } from '../src/knowledge/maintenance-grants.js';
import { createLocalCliPrincipal } from '../src/knowledge/policy.js';
test('only protected human sessions can issue one-command, one-principal maintenance grants',t=>{
  const root=mkdtempSync(join(tmpdir(),'maintenance-grant-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const signer=createRuntimeSigner({keyPath:join(root,'key'),allowKeyCreation:true}),clock=()=>new Date('2026-11-05T01:00:00Z');
  const command={request_id:'req_maintenance_test',scope_id:'personal',action:'archive',entry_id:'kn_test',expected_revision_id:'kr_test'};
  const humanPrincipal={principal_id:'user',kind:'human',authenticated:true,authority:'local_session',scopes:['personal'],capabilities:['knowledge_write']};
  const args={humanPrincipal,targetPrincipalId:'agent',command,scopeId:'personal',expiresAt:'2026-11-05T01:10:00Z',signer,clock};
  const grantRef=issueMaintenanceGrant(args);
  assert.equal(verifyMaintenanceGrant({grantRef,command,principal:{principal_id:'agent'},signer,clock}).scope_id,'personal');
  assert.throws(()=>issueMaintenanceGrant({...args,humanPrincipal:{...humanPrincipal,authority:'local_process'}}));
  assert.throws(()=>verifyMaintenanceGrant({grantRef,command:{...command,request_id:'req_another_test'},principal:{principal_id:'agent'},signer,clock}));
  assert.throws(()=>verifyMaintenanceGrant({grantRef,command,principal:{principal_id:'other'},signer,clock}));
});

test('chat grants bind one local CLI principal, command and short expiry',t=>{
  const root=mkdtempSync(join(tmpdir(),'chat-grant-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const signer=createRuntimeSigner({keyPath:join(root,'key'),allowKeyCreation:true});
  const clock=()=>new Date('2026-11-05T01:00:00Z');
  const command={request_id:'req_chat_test',scope_id:'personal',action:'archive',entry_id:'kn_test',
    expected_revision_id:'kr_test',capture_context:{mode:'explicit_agent'}};
  const principal=createLocalCliPrincipal();
  const args={principal,command,expiresAt:'2026-11-05T01:10:00Z',signer,clock};
  const grantRef=issueChatMaintenanceGrant(args);
  assert.equal(verifyMaintenanceGrant({grantRef,command,principal,signer,clock}).issued_by,'agent_chat:local_cli');
  for(const changed of [
    {...command,entry_id:'kn_other'},
    {...command,request_id:'req_other'},
    {...command,scope_id:'other'},
  ]) assert.throws(()=>verifyMaintenanceGrant({grantRef,command:changed,principal,signer,clock}));
  assert.throws(()=>verifyMaintenanceGrant({grantRef,command,principal,signer,clock:()=>new Date('2026-11-05T01:10:00Z')}));
  for(const bad of [
    {...args,principal:{...principal,principal_id:'other'}},
    {...args,principal:{...principal,authority:'local_session'}},
    {...args,principal:{...principal,capabilities:['knowledge_read']}},
    {...args,command:{...command,capture_context:{mode:'human'}}},
    {...args,command:{...command,capture_context:{mode:'explicit_agent',maintenance_grant_ref:'fake'}}},
    {...args,expiresAt:'2026-11-05T01:15:01Z'},
    {...args,expiresAt:'2026-11-05T01:00:00Z'},
  ]) assert.throws(()=>issueChatMaintenanceGrant(bad));
});
