/** Shared, lazy knowledge assembly. Read-only entry points never create a key. */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync,statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { paths } from '../paths.js';
import { KnowledgeError } from './errors.js';
import { createCursorService } from './cursor.js';
import { createSearchService } from './search.js';
import { createReadService } from './read.js';
import { createTermService } from './terms.js';
import { createWriteService } from './write.js';
import { createKnowledgeWriter } from './source-capture.js';
import { createOperationService, knowledgeWriteRetryAt } from './operations.js';
import { requestHash } from './canonical.js';
import { createSourceTextReader } from './source-text.js';
import { resolveDailySourceRef } from '../services/daily-source-context.js';
import { verifyDailyContext } from '../services/daily-analysis-context.js';
import { verifySubmittedEvidence,validateDailyEvidenceFreshness } from '../services/daily-analysis-submission.js';
import { createDailyWriteGate } from './daily-write-gate.js';
import { createKnowledgeTrustPolicyService } from './trust-policy.js';
import { createDailyCaptureQuota } from '../db/migrations/daily-capture-quota.js';
import { verifyMaintenanceGrant } from './maintenance-grants.js';

export function createRuntimeSigner({ keyPath = resolve(paths.workspaceCache, 'knowledge-signing-key'), allowKeyCreation = false } = {}) {
  function key() {
    let fd;
    try {
      fd = openSync(keyPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch (error) {
      if (error.code !== 'ENOENT' || !allowKeyCreation) throw new KnowledgeError('INDEX_UNAVAILABLE');
      mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
      try { writeFileSync(keyPath, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 }); }
      catch (createError) { if (createError.code !== 'EEXIST') throw createError; }
      fd = openSync(keyPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077))) throw new KnowledgeError('INDEX_UNAVAILABLE');
      const value = readFileSync(fd, 'utf8');
      if (!/^[a-f0-9]{64}$/.test(value)) throw new KnowledgeError('INDEX_UNAVAILABLE');
      return value;
    } finally { closeSync(fd); }
  }
  const mac = (domain, body) => createHmac('sha256', key()).update(`${domain}\0${body}`).digest('base64url');
  return Object.freeze({
    sign(domain, payload) {
      const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
      return `${body}.${mac(domain, body)}`;
    },
    verify(domain, token) {
      if (typeof token !== 'string' || token.length > 16384) throw new KnowledgeError('INVALID_ARGUMENT');
      const parts = token.split('.');
      if (parts.length !== 2) throw new KnowledgeError('INVALID_ARGUMENT');
      const [body, signature] = parts;
      const a = Buffer.from(signature), b = Buffer.from(mac(domain, body));
      if (a.length !== b.length || !timingSafeEqual(a, b)) throw new KnowledgeError('INVALID_ARGUMENT');
      try { return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); }
      catch { throw new KnowledgeError('INVALID_ARGUMENT'); }
    },
    cursorSecret() { return mac('knowledge-cursor-key', 'v1'); },
  });
}

export function createKnowledgeRuntime({ db, resources, accountNamespace = '', clock = () => new Date(), keyPath, allowKeyCreation = false, run = {}, loadRunContext = null, runtimePaths = paths } = {}) {
  if (!db) throw new TypeError('Knowledge runtime needs a database');
  const signer = createRuntimeSigner({ keyPath:keyPath??resolve(runtimePaths.workspaceCache,'knowledge-signing-key'), allowKeyCreation });
  const cursors = () => {
    try { return createCursorService({ db, clock, secret: signer.cursorSecret() }); }
    catch (error) { if (error.code === 'INDEX_UNAVAILABLE') return null; throw error; }
  };
  const index = createTermService({ db });
  const readJson=path=>JSON.parse(readFileSync(path,'utf8'));
  return Object.freeze({
    signer,
    get cursors() { return cursors(); },
    search: Object.freeze({ search: input => createSearchService({ db, index, clock, cursors: cursors() }).search(input) }),
    read: Object.freeze({ read: input => createReadService({ db, clock, cursors: cursors(), readSourceText: createSourceTextReader({ db }) }).read(input) }),
    writer: Object.freeze({ execute(input, { chatGrantRef = null } = {}) {
      // The CLI supplies an ephemeral grant separately from the request. This
      // keeps the signed reference out of the operation ledger and request hash.
      const chatCommand = chatGrantRef && input.commands?.length === 1 ? input.commands[0] : null;
      if (chatGrantRef) {
        if (!chatCommand || chatCommand.capture_context?.mode !== 'explicit_agent'
          || chatCommand.capture_context?.maintenance_grant_ref
          || input.principal?.authority !== 'local_process' || input.principal?.principal_id !== 'local_cli')
          throw new KnowledgeError('CAPABILITY_DENIED');
        const grant=verifyMaintenanceGrant({grantRef:chatGrantRef,command:chatCommand,principal:input.principal,signer,clock});
        if(grant.issued_by!=='agent_chat:local_cli')throw new KnowledgeError('CAPABILITY_DENIED');
      }
      const contexts=new Map(),gates=new WeakMap();
      const loadState=(runId,principal)=>{
        if(contexts.has(runId))return contexts.get(runId);
        const state=loadRunContext?loadRunContext(runId):loadCurrentRunContext(db,runId,accountNamespace,runtimePaths);
        const analysis=readJson(runtimePaths.agentAnalysis),context=readJson(runtimePaths.analysisContext),pages=readJson(runtimePaths.analysisContextPages),evidence=readJson(runtimePaths.analysisEvidence);
        verifyDailyContext({context,pages,principal,signer,briefing:state.briefing});
        verifySubmittedEvidence({analysis,context,evidence,signer,briefing:state.briefing});
        const result={...state,analysis,context,evidence,...run};contexts.set(runId,result);return result;
      };
      const search={search:args=>createSearchService({db,index,clock,cursors:cursors()}).search(args)};
      const gate=createDailyWriteGate({db,signer,accountNamespace,clock,loadState:(runId,principal)=>{
        const state=loadState(runId,principal);
        return {...state,validateEvidence:refIds=>validateDailyEvidenceFreshness({db,evidence:state.evidence,refIds,root:runtimePaths.attachments})};
      },search,trustPolicy:createKnowledgeTrustPolicyService({accountNamespace,path:runtimePaths.knowledgeTrustPolicy})});
      const cachedGate=({command,principal})=>{
        if(chatGrantRef){
          const signedCommand={...command,capture_context:{...command.capture_context,maintenance_grant_ref:chatGrantRef}};
          return gate({command:signedCommand,principal});
        }
        if(!command.capture_context?.capture_context_ref)return gate({command,principal});
        const files=command.capture_context?.capture_context_ref
          ?[runtimePaths.agentAnalysis,runtimePaths.analysisContext,runtimePaths.analysisEvidence,runtimePaths.knowledgeTrustPolicy]:[];
        const stamp=JSON.stringify([db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM workspace_events').get().seq,
          ...files.map(file=>{try{const s=statSync(file);return [s.ino,s.mtimeMs,s.size];}catch{return null;}})]);
        if(gates.get(command)?.stamp!==stamp){contexts.clear();try{gates.set(command,{stamp,value:gate({command,principal})});}catch(error){gates.set(command,{stamp,error});}}
        const result=gates.get(command);if(result.error)throw result.error;return result.value;
      };
      const writer=createKnowledgeWriter({ db, resources, accountNamespace,
        preflight(command, principal) {
          const existing = db.prepare(`SELECT * FROM workspace_operations
            WHERE scope_id=? AND principal_id=? AND kind='knowledge_write' AND action=? AND request_key=?`)
            .get(command.scope_id, principal.principal_id, command.action, command.request_id);
          if (existing) {
            const retryAt = knowledgeWriteRetryAt(existing);
            if (!retryAt || Date.parse(retryAt) > new Date(clock()).getTime() || existing.attempt >= existing.max_attempts
                || existing.request_hash !== requestHash(command, { scopeId: command.scope_id, principalId: principal.principal_id })) return false;
          }
          return !cachedGate({ command, principal }).duplicate;
        },
        writeService: createWriteService({ db, clock, run,captureGate:cachedGate,quota:createDailyCaptureQuota({db,clock}) }),
        resolveSourceRef({sourceRef,principal}) {
          if (!sourceRef?.run_source_ref) {
            // A local UI edit or a verified in-process chat grant can select
            // a mail by api_mid; the account comes from this installation.
            const locator = sourceRef?.locator;
            if (((principal?.authority === 'local_session' && principal.kind === 'human' && principal.authenticated)
              || (chatGrantRef && principal?.authority === 'local_process' && principal.principal_id === 'local_cli'))
              && typeof accountNamespace === 'string' && accountNamespace.trim() !== ''
              && ['email', 'attachment', 'file'].includes(sourceRef?.source_kind)
              && locator && typeof locator === 'object' && !Array.isArray(locator)
              && !Object.hasOwn(locator, 'account_key')) {
              return {...sourceRef, locator: {...locator, account_key: accountNamespace}};
            }
            if (sourceRef?.source_kind === 'file' && locator && typeof locator === 'object'
              && Object.hasOwn(locator, 'account_key')
              && (typeof accountNamespace !== 'string' || !accountNamespace.trim() || locator.account_key !== accountNamespace)) {
              throw new KnowledgeError('SOURCE_LOCATOR_INVALID', { details: { invalid_fields: ['account_key'] } });
            }
            return sourceRef;
          }
          const token=signer.verify('daily-source-v1',sourceRef.run_source_ref);
          const context=input.commands?.some(c=>c.capture_context?.capture_context_ref)?loadState(token.run_id,principal)
            :loadRunContext ? loadRunContext(token.run_id) : loadCurrentRunContext(db,token.run_id,accountNamespace,runtimePaths);
          return resolveDailySourceRef({sourceRef,principal,signer,runContext:context});
        } });
      return writer.execute(input);
    } }),
    operations: createOperationService({ db, clock }),
  });
}

export function loadCurrentRunContext(db, runId, accountNamespace, runtimePaths=paths) {
  const briefing=JSON.parse(readFileSync(runtimePaths.agentBrief,'utf8'));
  const row=db.prepare('SELECT * FROM pipeline_runs WHERE run_id = ?').get(runId);
  if (!row || !['ready','completed'].includes(row.status) || briefing.run_id!==runId
    || briefing.pipeline!=='daily' || briefing.cursor?.committed!==true
    || row.start_index!==briefing.cursor.start_exclusive || row.end_index!==briefing.cursor.end_inclusive) {
    throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  }
  return {briefing,accountNamespace};
}
