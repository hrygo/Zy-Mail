import { createHash } from 'node:crypto';
import { isAgentHandoffCaller } from '../domain/agent-handoff/cli-command-policy.js';
import { assertEmailNotSpam } from './agent-spam-guard.js';
import { describeAttachmentText, readAttachmentText, readAttachmentTextWithLocalParse } from './agent-attachment-read.js';
import { toPortableAttachmentPath } from './attachment-path.js';
import { readContainedAttachmentFile } from './contained-attachment-file.js';
import { paths } from '../paths.js';
import { dailyRunFingerprint, evidenceHash } from './daily-source-context.js';
import { KnowledgeError } from '../knowledge/errors.js';
import { htmlToText } from '../constants.js';
import { attachmentParserFormat, MAX_LOCAL_ATTACHMENT_BYTES, parseAttachment } from '../parsers/index.js';

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function storedSnapshotPath(description,root) {
  const path=toPortableAttachmentPath(description.parsed_path,{root});
  if(!path)throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  return path;
}

function readAttachmentSnapshot(root, storedPath) {
  const actualRoot = root ?? paths.attachments;
  const path = toPortableAttachmentPath(storedPath, { root: actualRoot });
  if (!path) throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  return readContainedAttachmentFile(actualRoot, path, MAX_LOCAL_ATTACHMENT_BYTES);
}

export function currentLocalAttachmentHash({db,attachmentId,root}) {
  try {
    const readSnapshot=storedPath=>readAttachmentSnapshot(root,storedPath);
    const before=describeAttachmentText(db,{attachment_id:attachmentId},{root,readSnapshot});
    if(before.text_state!=='raw_only'||!before.file_sha256)throw new KnowledgeError('SOURCE_FINGERPRINT_MISMATCH');
    const path=storedSnapshotPath(before,root);
    const digest=sha256(readAttachmentSnapshot(root,path));
    const after=describeAttachmentText(db,{attachment_id:attachmentId},{root,readSnapshot});
    if(before.file_sha256!==digest||after.text_state!=='raw_only'||after.file_sha256!==digest
      ||storedSnapshotPath(after,root)!==path||sha256(readAttachmentSnapshot(root,path))!==digest)
      throw new KnowledgeError('SOURCE_FINGERPRINT_MISMATCH');
    return digest;
  } catch (error) {
    if(error?.code==='ATTACHMENT_LOCAL_PARSE_UNSUPPORTED'||error?.code==='SPAM_BLOCKED')throw error;
    throw new KnowledgeError('SOURCE_FINGERPRINT_MISMATCH', { details: { attachment_id: attachmentId } });
  }
}

function localAttachmentIdentity(db, briefing, attachmentId) {
  const row = db.prepare(`SELECT a.email_id, a.remote_id, a.filename, e.message_id, e.api_mid
    FROM attachments a JOIN emails e ON e.id = a.email_id WHERE a.id = ?`).get(attachmentId);
  if (row && isAgentHandoffCaller() && row.email_id !== null && row.email_id !== undefined) {
    assertEmailNotSpam(db, row.email_id);
  }
  const email = briefing?.emails?.find(e => (e.mail_index ?? e.db_id) === row?.email_id);
  const attachment = email?.attachments?.find(a => a.attachment_id === attachmentId);
  if (!row || !email || !attachment || !attachment.remote_id || !row.remote_id
    || String(row.remote_id) !== String(attachment.remote_id)
    || row.message_id !== email.message_id || (email.api_mid && row.api_mid !== email.api_mid)
    || attachment.content_hash != null) throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  return { row, attachment };
}

/**
 * Attest a local attachment read as an observation made now, not as bytes known when
 * the briefing was committed. No text or attachment bytes enter the receipt.
 */
export async function readDailyEvidenceWithLocalParse({
  db, input, principal, runContext, signer, root, parse, boundResult, checkRawHash, checkTextHash,
}) {
  const briefing = runContext?.briefing;
  if (!principal?.principal_id || !briefing || input.run_id !== briefing.run_id || input.pages)
    throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  const { row, attachment } = localAttachmentIdentity(db, briefing, input.attachment_id);
  const format = attachmentParserFormat(row.filename);
  if (!format) {
    throw Object.assign(new Error('--local-parse cannot be combined with --run-id for this format'),
      { code: 'ATTACHMENT_TEXT_LOCAL_PARSE_CONFLICT' });
  }
  if (attachment.filename && attachmentParserFormat(attachment.filename) !== format)
    throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  const payloadKind = format === 'pdf' ? 'pdf' : 'ooxml';
  let preSnapshot = null;
  const readBeforeSnapshot = storedPath => {
    const bytes = readAttachmentSnapshot(root, storedPath);
    preSnapshot = { storedPath: toPortableAttachmentPath(storedPath, { root: root ?? paths.attachments }), bytes, hash: sha256(bytes) };
    return bytes;
  };
  const before = describeAttachmentText(db, { attachment_id: input.attachment_id }, { root, readSnapshot: readBeforeSnapshot });
  checkRawHash?.(before.text_state === 'raw_only' ? before.file_sha256 : null);
  if (before.text_state !== 'raw_only' || !before.file_sha256) throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  // Open the stored path relative to pinned directories, not the realpath
  // previously resolved by the metadata reader.
  const snapshotPath = storedSnapshotPath(before, root);
  const parseSnapshot = parse ?? parseAttachment;
  let snapshotHash = null;
  let snapshotError = null;
  let result;
  try { result = await readAttachmentTextWithLocalParse(db, input, { root, readSnapshot: readBeforeSnapshot,
    includePageSpans: Boolean(boundResult), parse: async (path, meta) => {
    try {
      const bytes = preSnapshot && preSnapshot.storedPath === snapshotPath
        ? preSnapshot.bytes
          : readAttachmentSnapshot(root, snapshotPath);
      snapshotHash = preSnapshot && preSnapshot.storedPath === snapshotPath ? preSnapshot.hash : sha256(bytes);
        if (snapshotHash !== before.file_sha256 || attachmentParserFormat(meta.filename) !== format)
          throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
        if (before.payload_kind !== payloadKind)
          return { text: '', source_sha256: snapshotHash, reason: 'attachment_format_mismatch' };
      const parsed = await parseSnapshot(bytes, meta);
      if (parsed?.source_sha256 !== snapshotHash) throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
        return parsed.error && !parsed.reason ? { ...parsed, reason: 'parse_failed' } : parsed;
    } catch (error) {
      snapshotError = error;
      throw error;
    }
  } }); } catch (error) {
    if (error?.code === 'ATTACHMENT_LOCAL_PARSE_UNSUPPORTED' || error?.code === 'SPAM_BLOCKED') throw error;
    throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  }
  if (snapshotError?.code === 'ATTACHMENT_LOCAL_PARSE_UNSUPPORTED' || snapshotError?.code === 'SPAM_BLOCKED') throw snapshotError;
  if (snapshotError || !snapshotHash || result.file_sha256 !== snapshotHash)
    throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  let postSnapshot = null;
  const readAfterSnapshot = storedPath => {
    const bytes = readAttachmentSnapshot(root, storedPath);
    postSnapshot = { storedPath: toPortableAttachmentPath(storedPath, { root: root ?? paths.attachments }), hash: sha256(bytes) };
    return bytes;
  };
  const after = describeAttachmentText(db, { attachment_id: input.attachment_id }, { root, readSnapshot: readAfterSnapshot });
  const identityAfter = localAttachmentIdentity(db, briefing, input.attachment_id);
  checkRawHash?.(after.text_state === 'raw_only' ? after.file_sha256 : null);
  let afterSnapshotHash;
  try {
    afterSnapshotHash = postSnapshot && postSnapshot.storedPath === snapshotPath
      ? postSnapshot.hash
      : sha256(readAttachmentSnapshot(root, snapshotPath));
  } catch (error) {
    if (error?.code === 'ATTACHMENT_LOCAL_PARSE_UNSUPPORTED') throw error;
    throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  }
  if (after.text_state !== 'raw_only' || after.file_sha256 !== snapshotHash
    || identityAfter.row.email_id !== row.email_id || String(identityAfter.row.remote_id) !== String(row.remote_id)
    || attachmentParserFormat(identityAfter.row.filename) !== format
    || storedSnapshotPath(after,root)!==snapshotPath || afterSnapshotHash!==snapshotHash)
    throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  const refId = `attachment:${input.attachment_id}`;
  const verifiedTextHash = result.text_state === 'parsed' && result.parse_complete === true ? result.text_hash : null;
  checkTextHash?.(verifiedTextHash ?? null);
  if (result.availability !== 'ready') {
    if (result.text_state !== 'raw_only' || result.parsed_via !== 'local_parse' || !result.reason)
      throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
    if (boundResult) result = boundResult(result, refId, null);
    return { ...result, evidence_ref: refId, read_receipt: null };
  }
  if (!verifiedTextHash || !result.text) throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  const observation = { kind: 'local_parse', scope: 'read_time_only', snapshot_file_hash_bound: false, format,
    email_id: row.email_id, remote_id: String(row.remote_id), raw_sha256: snapshotHash };
  if (boundResult) {
    const { page_spans: spans, ...visible } = result;
    result = boundResult(visible, refId, observation, spans);
  }
  const receipt = { run_id: briefing.run_id, run_fingerprint: dailyRunFingerprint(briefing),
    principal_id: principal.principal_id, ref_id: refId,
    content_hash: result.text_hash, start: Math.min(result.offset, result.total_chars),
    end: Math.min(result.offset, result.total_chars) + Array.from(result.text).length,
    text_hash: evidenceHash(result.text), source_observation: observation };
  return { ...result, evidence_ref: receipt.ref_id, source_observation: observation,
    read_receipt: signer.sign('daily-read-v1', receipt) };
}

export function readDailyEvidence({db,input,principal,runContext,signer,root,boundResult}) {
  const briefing=runContext?.briefing;
  if(!principal?.principal_id||!briefing||input.run_id!==briefing.run_id)throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
  let result,refId;
  if(input.attachment_id){
    const row=db.prepare('SELECT email_id FROM attachments WHERE id = ?').get(input.attachment_id);
    if(row && isAgentHandoffCaller() && row.email_id !== null && row.email_id !== undefined){
      assertEmailNotSpam(db, row.email_id);
    }
    if(!row||!briefing.emails.some(e=>(e.mail_index??e.db_id)===row.email_id
      && e.attachments?.some(a=>a.attachment_id===input.attachment_id)))throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
    result=readAttachmentText(db,input,{root});refId=`attachment:${input.attachment_id}`;
  }else{
    const email=briefing.emails.find(e=>e.message_id===input.message_id);
    const row=email&&db.prepare('SELECT id, text_body,html_body FROM emails WHERE id = ? AND message_id = ?').get(email.mail_index??email.db_id,email.message_id);
    if(!row)throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
    if(isAgentHandoffCaller()){
      assertEmailNotSpam(db, row.id);
    }
    const text=String(row.text_body||htmlToText(row.html_body||'')),chars=Array.from(text),offset=input.offset??0,max=input.max_chars??8000;
    if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(max)||max<1||max>20000)throw new KnowledgeError('INVALID_ARGUMENT');
    const start = Math.min(offset, chars.length), end = Math.min(offset + max, chars.length);
    result={availability:'ready',text:chars.slice(start,end).join(''),offset,total_chars:chars.length,
      start_offset:start,end_offset:end,next_offset:end<chars.length?end:null,truncated:end<chars.length,content_hash:evidenceHash(text)};
    refId=`mail:${email.mail_index??email.db_id??email.message_id}`;
  }
  if (boundResult) result = boundResult(result, refId);
  if(result.availability!=='ready')return {...result,evidence_ref:refId,read_receipt:null};
  const contentHash=result.text_hash??result.content_hash;
  const receipt={run_id:briefing.run_id,run_fingerprint:dailyRunFingerprint(briefing),principal_id:principal.principal_id,
    ref_id:refId,content_hash:contentHash,start:Math.min(result.offset,result.total_chars),
    end:Math.min(result.offset,result.total_chars)+Array.from(result.text).length,text_hash:evidenceHash(result.text)};
  return {...result,evidence_ref:refId,read_receipt:signer.sign('daily-read-v1',receipt)};
}
