/**
 * Capture what a knowledge write cites -- before the write runs.
 *
 * The ordering is forced by two facts that do not negotiate. Capturing bytes
 * means writing to the object store, which is asynchronous. The write that
 * records the citation runs inside a transaction, which is synchronous and
 * cannot be awaited without losing atomicity. So the capture happens first and
 * arrives at the transaction as a lookup keyed by source key.
 *
 * Three things this module is careful about.
 *
 * The bytes and the fingerprint come from one object. `emailSnapshotPayload`
 * builds both; recomputing either one here would let a citation verify against
 * bytes that were never stored.
 *
 * A locator naming an account this installation does not own is not captured.
 * The local cache holds one account's mail, so an `api_mid` that arrived under
 * any other namespace names something whose bytes we do not have. Answering
 * `missing` is correct; answering with our bytes would file one account's mail
 * under another's name.
 *
 * A capture that fails does not fail the write. It leaves the citation
 * `missing`, which is the truth -- the bytes were not obtained -- and the reader
 * can see that. Failing the whole batch instead would turn one unobtainable
 * source into the failure of every command beside it.
 *
 * Resources are registered through the V2 resource service, not the retired
 * workspace catalog: the 51-table baseline carries `workspace_resources` and
 * none of the retired catalog's source or key/value tables.
 */
import { isAgentHandoffCaller } from "../domain/agent-handoff/cli-command-policy.js";
import { nonSpamEmailSqlPredicate } from "../infrastructure/sqlite/mail-query-sql.js";
import { KnowledgeError } from "./errors.js";
import { buildSourceKey, emailSnapshotPayload, EMAIL_SNAPSHOT_MEDIA_TYPE } from "./source-resolver.js";
import { readAttachmentText } from '../services/agent-attachment-read.js';

const RANK = Object.freeze({ normal: 0, sensitive: 1, restricted: 2 });

function moreRestrictive(left, right) {
  return (RANK[left] ?? 0) >= (RANK[right] ?? 0) ? left : right;
}

export function createKnowledgeSourceCapture({ db, resources, accountNamespace } = {}) {
  if (!db) throw new TypeError("Knowledge source capture needs a database");
  if (typeof resources?.registerObject !== "function") {
    throw new TypeError("Knowledge source capture needs a resource service");
  }
  // An absent account namespace is not a startup failure. This service is built
  // when the server boots, long before anybody cites anything, and a machine
  // whose credentials carry no account still has a working mailbox. What it
  // cannot do is claim any local source, so every email citation resolves to
  // `missing` -- which is the truth -- rather than the process refusing to run.
  const namespace = typeof accountNamespace === "string" ? accountNamespace : "";

  const emailByApiMid = db.prepare(
    `SELECT e.id, e.api_mid, e.message_id, e.subject, e.from_addr, e.from_name, e.to_addr, e.cc_addr,
            e.date, e.direction, e.to_list, e.cc_list, e.in_reply_to, e.references_hdr,
            e.thread_id, e.thread_source, e.thread_root_api_mid, e.thread_updated_at,
            e.text_body, e.html_body
       FROM emails e
      WHERE e.api_mid = ?
      LIMIT 2`,
  );

  const nonSpamEmailByApiMid = db.prepare(
    `SELECT e.id, e.api_mid, e.message_id, e.subject, e.from_addr, e.from_name, e.to_addr, e.cc_addr,
            e.date, e.direction, e.to_list, e.cc_list, e.in_reply_to, e.references_hdr,
            e.thread_id, e.thread_source, e.thread_root_api_mid, e.thread_updated_at,
            e.text_body, e.html_body
       FROM emails e
      WHERE e.api_mid = ?
        AND ${nonSpamEmailSqlPredicate("e")}
      LIMIT 2`,
  );

  function localEmail(apiMid) {
    const rows = isAgentHandoffCaller()
      ? nonSpamEmailByApiMid.all(apiMid)
      : emailByApiMid.all(apiMid);
    // Zero rows means the mail is not here (or filtered out as spam under agent handoff).
    // More than one means the api_mid is ambiguous locally, and picking one of them is how
    // a citation ends up naming a different mail than the writer meant.
    return rows.length === 1 ? rows[0] : null;
  }

  /**
   * Every distinct source the batch cites, at the most restrictive sensitivity
   * any command asked for.
   *
   * A source version is never less sensitive than the bytes behind it, so when
   * two commands cite the same mail at different sensitivities the capture
   * happens once, at the higher one.
   */
  function requestsFor(commands) {
    const requests = new Map();
    for (const command of Array.isArray(commands) ? commands : []) {
      const citations = command?.action === 'revise' ? command.patch?.citations : command?.citations;
      for (const citation of Array.isArray(citations) ? citations : []) {
        const ref = citation?.source_ref;
        if (!['email','attachment'].includes(ref?.source_kind)) continue;
        const locator = ref.locator;
        if (!locator || namespace === "" || locator.account_key !== namespace || typeof locator.api_mid !== "string") continue;
        const sourceKey = buildSourceKey(ref.source_kind, locator);
        const previous = requests.get(sourceKey);
        requests.set(sourceKey, {
          sourceKey,
          apiMid: locator.api_mid,
          sourceKind:ref.source_kind,remoteId:locator.remote_id,
          sensitivity: moreRestrictive(command.sensitivity ?? "normal", previous?.sensitivity ?? "normal"),
          createdBy: previous?.createdBy ?? "local_user",
        });
      }
    }
    return [...requests.values()];
  }

  async function captureEmail(request) {
    const row = localEmail(request.apiMid);
    if (!row) return null;
    const { snapshot, bytes } = emailSnapshotPayload(row, { api_mid: request.apiMid });
    const registered = await resources.registerObject({
      input: bytes,
      kind: "email",
      media_type: EMAIL_SNAPSHOT_MEDIA_TYPE,
      sensitivity: request.sensitivity,
      display_name: `${request.apiMid}.snapshot.json`,
    });
    const row2 = resources.get(registered.resource_id);
    return {
      // The same object the bytes were serialised from. Not a re-derivation.
      canonical: snapshot,
      resource_id: registered.resource_id,
      // Only ever the row's own creation time. A capture time invented here
      // would answer "when was this received?" with the day it was written.
      captured_at: row2?.created_at ?? null,
      sensitivity: request.sensitivity,
    };
  }

  async function captureAttachment(request){
    const spamClause = isAgentHandoffCaller() ? ` AND ${nonSpamEmailSqlPredicate("e")}` : "";
    const rows=db.prepare(`SELECT a.id FROM attachments a JOIN emails e ON e.id=a.email_id WHERE e.api_mid=? AND a.remote_id=?${spamClause} LIMIT 2`).all(request.apiMid,request.remoteId);
    if(rows.length!==1)return null;
    const result=readAttachmentText(db,{attachment_id:rows[0].id,max_chars:1},{includeFullText:true});
    if(result.availability!=='ready'||result.parse_complete===false)return null;
    const registered=await resources.registerObject({input:Buffer.from(result.snapshot_text,'utf8'),kind:'attachment',media_type:'text/plain',
      sensitivity:request.sensitivity,display_name:result.filename});
    return {canonical:{content_hash:result.text_hash??result.content_hash},resource_id:registered.resource_id,captured_at:resources.get(registered.resource_id)?.created_at??null,sensitivity:request.sensitivity};
  }

  /**
   * Capture what can be captured and return the lookup the write will use.
   *
   * `resolveLocal` is the synchronous function the transaction calls; anything
   * it does not know about resolves to `missing`, which is the correct answer
   * for a source this installation cannot produce bytes for.
   */
  async function prepare(commands) {
    const records = new Map();
    const failed = [];
    for (const request of requestsFor(commands)) {
      try {
        const record = await (request.sourceKind==='attachment'?captureAttachment(request):captureEmail(request));
        if (record) records.set(request.sourceKey, record);
      } catch (error) {
        // Left out of the map on purpose: the citation becomes `missing`.
        failed.push({
          source_key: request.sourceKey,
          code: error instanceof KnowledgeError ? error.code : "COMMAND_FAILED",
        });
      }
    }
    return {
      resolveLocal: (resolved) => records.get(resolved.source_key) ?? null,
      captured: [...records.values()].map((record) => ({ resource_id: record.resource_id })),
      failed,
      // Stated rather than thrown: a machine with no account namespace cannot
      // capture anything, and whoever reads this needs to be able to tell that
      // apart from "no source was cited".
      account_namespace: namespace || null,
    };
  }

  return Object.freeze({ prepare });
}

/**
 * The write path a route actually calls.
 *
 * Two service calls with an order that matters, and nothing else: capture the
 * sources the batch cites, then run the write with that capture in hand. The
 * route sees one `execute` and does not learn that the first step exists -- a
 * route that had to remember to capture would eventually forget, and the failure
 * would be citations quietly claiming bytes nobody stored.
 *
 * The receipt comes back exactly as the write service produced it.
 * `write-result.schema.json` closes its top level to three fields, so attaching
 * a capture report here would turn every write touching an unobtainable source
 * into a schema failure at the HTTP boundary -- the opposite of surfacing it. A
 * citation reading `verification: "missing"` is already the honest signal.
 */
export function createKnowledgeWriter({ db, resources, writeService, accountNamespace, resolveSourceRef = null, preflight = null } = {}) {
  if (!writeService?.execute) throw new TypeError("Knowledge writer needs a write service");
  const capture = createKnowledgeSourceCapture({ db, resources, accountNamespace });
  return Object.freeze({
    async execute({ commands = [], ...rest } = {}) {
      const resolveRef = resolveSourceRef ? ref => resolveSourceRef({sourceRef:ref,principal:rest.principal}) : null;
      const toCapture = commands.map(command => {
        try {
          if(preflight?.(command,rest.principal)===false)return {...command,citations:[],...(command.action==='revise'?{patch:{...command.patch,citations:[]}}:{})};
          if (!resolveRef) return command;
          const map = citations => citations?.map(citation => citation.source_ref
            ? {...citation,source_ref:resolveRef(citation.source_ref)} : citation);
          return command.action === 'revise' ? {...command,patch:{...command.patch,citations:map(command.patch?.citations)}}
            : {...command,citations:map(command.citations)};
        }
        catch { return {...command,citations:[],...(command.action==='revise'?{patch:{...command.patch,citations:[]}}:{})}; }
      });
      const prepared = await capture.prepare(toCapture);
      const result=writeService.execute({ ...rest, commands, resolveLocal: prepared.resolveLocal, resolveSourceRef:resolveRef });
      if(prepared.captured.length)result.side_effects.local_write=true;
      return result;
    },
    prepare: capture.prepare,
  });
}
