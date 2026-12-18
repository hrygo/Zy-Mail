import { hashCanonical } from '../workspace/canonical.js';
import { KnowledgeError } from './errors.js';

function unsignedCommand(command){
  if(!command?.capture_context)return command;
  const {maintenance_grant_ref,...capture_context}=command.capture_context;
  return Object.keys(capture_context).length?{...command,capture_context}:Object.fromEntries(Object.entries(command).filter(([k])=>k!=='capture_context'));
}
const commandHash=command=>hashCanonical('knowledge-maintenance-command',1,unsignedCommand(command));
export function issueMaintenanceGrant({humanPrincipal,targetPrincipalId,command,scopeId,expiresAt,signer,clock=()=>new Date()}) {
  const now=new Date(clock()).getTime(),expires=new Date(expiresAt).getTime();
  if(humanPrincipal?.authority!=='local_session'||humanPrincipal.kind!=='human'||!humanPrincipal.authenticated
    ||!humanPrincipal.scopes?.includes(scopeId)||!humanPrincipal.capabilities?.includes('knowledge_write'))throw new KnowledgeError('CAPABILITY_DENIED');
  if(typeof targetPrincipalId!=='string'||!targetPrincipalId||targetPrincipalId.length>256||!command?.request_id||command.scope_id!==scopeId
    ||!Number.isFinite(expires)||expires<=now||expires>now+15*60000||command.capture_context?.capture_context_ref)throw new KnowledgeError('INVALID_ARGUMENT');
  return signer.sign('knowledge-maintenance-v1',{scope_id:scopeId,principal_id:targetPrincipalId,request_id:command.request_id,
    command_hash:commandHash(command),expires_at:new Date(expires).toISOString(),issued_by:humanPrincipal.principal_id});
}

// A chat confirmation is asserted by the local agent host. The CLI cannot
// authenticate a chat participant; the local OS user and host are trusted.
// This token stays in the CLI process and is not a human LocalSession grant.
export function issueChatMaintenanceGrant({principal,command,expiresAt,signer,clock=()=>new Date()}) {
  const now=new Date(clock()).getTime(),expires=new Date(expiresAt).getTime();
  const capture=command?.capture_context;
  if(principal?.authority!=='local_process'||principal.principal_id!=='local_cli'
    ||!principal.scopes?.includes(command?.scope_id)||!principal.capabilities?.includes('knowledge_write'))
    throw new KnowledgeError('CAPABILITY_DENIED');
  if(!command?.request_id||capture?.mode!=='explicit_agent'
    ||Object.keys(capture).some(key=>key!=='mode')
    ||!Number.isFinite(expires)||expires<=now||expires>now+15*60000)
    throw new KnowledgeError('INVALID_ARGUMENT');
  return signer.sign('knowledge-maintenance-v1',{scope_id:command.scope_id,principal_id:principal.principal_id,
    request_id:command.request_id,command_hash:commandHash(command),expires_at:new Date(expires).toISOString(),
    issued_by:'agent_chat:local_cli'});
}
export function verifyMaintenanceGrant({grantRef,command,principal,signer,clock=()=>new Date()}) {
  const grant=signer.verify('knowledge-maintenance-v1',grantRef);
  if(grant.principal_id!==principal?.principal_id||grant.scope_id!==command.scope_id||grant.request_id!==command.request_id
    ||grant.command_hash!==commandHash(command)||Date.parse(grant.expires_at)<=new Date(clock()).getTime())throw new KnowledgeError('CAPABILITY_DENIED');
  return grant;
}
