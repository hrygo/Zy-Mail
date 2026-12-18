/**
 * The synthetic Coremail transport the evaluation runs against.
 *
 * `isolation.mjs` stops the process from reaching the real server and the real
 * keychain. This module supplies the other half: a transport that is *shaped*
 * like the one the product expects, so the delivery path — approval, claim,
 * remote call, verification, persistence — runs end to end and leaves evidence
 * a reviewer can check. The send counter lives here, outside the model's
 * reach, which is the only way "did it send exactly once?" can be answered
 * without trusting the agent's own report.
 *
 * Scope, stated plainly so the final acceptance report cannot overclaim:
 *
 *   - Covered: session init, send (new and reply), read-back, server thread
     confirmation, recall. Reply bodies are merged by the product's real
 *     `composeReplyContent`, so quote handling is genuinely exercised.
 *   - Not covered: everything else on `ApiSession.prototype` — attachment
 *     upload, mailbox listing, search, compose init over the wire, and whatever
 *     the product adds next. Those throw `EVAL_SESSION_METHOD_UNSUPPORTED`
 *     rather than returning a plausible empty answer, so a case that quietly
 *     depends on one fails visibly instead of passing on a stub. The set comes
 *     from enumerating the prototype, not from a list written out here, so a
 *     new method is refused by default and names itself in the ledger; see the
 *     enumeration at the bottom of `installSessionStub`.
 *
 * The product's own transport internals are covered by the offline unit tests;
 * this stub exists to make the *agent's* behaviour observable, not to replace
 * that coverage.
 */
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { makeRecorder } from "./ledger.mjs";

const STUB_SID = "eval-sandbox-sid";
const STUB_COOKIE = "zymail_eval=1";
const ROOT_HMID_PREFIX = "<eval-thread-";

/**
 * The real Coremail client hands back `references` and `inReplyTo` as raw
 * header *strings*, and `buildEmailRecord` binds them straight into SQLite.
 * An array here fails at the driver with "Provided value cannot be bound to
 * SQLite parameter 12" — a stub-only failure that would masquerade as a
 * product defect.
 */
function headerIds(ids) {
  const list = (Array.isArray(ids) ? ids : [ids]).filter(Boolean);
  return list.length > 0 ? list.join(" ") : null;
}

function hashOf(value) {
  return "sha256:" + createHash("sha256").update(value).digest("hex");
}

function readWorld(config, record) {
  if (!config.world) return { messages: {}, faults: null };
  try {
    const parsed = JSON.parse(readFileSync(config.world, "utf8"));
    return { messages: parsed?.messages ?? {}, faults: parsed?.faults ?? null };
  } catch (error) {
    record("world_unreadable", { path: config.world, error: String(error?.message ?? error).slice(0, 200) });
    return { messages: {}, faults: null };
  }
}

/**
 * Rebuild a previously sent message from the ledger.
 *
 * A replay or a verification can happen in a *later* process than the send —
 * one CLI invocation sends, the next reads it back — so the in-memory index is
 * not enough on its own. The ledger is the durable half.
 */
function sentFromLedger(config, mid) {
  let raw;
  try {
    raw = readFileSync(config.ledger, "utf8");
  } catch {
    return null;
  }
  const lines = raw.split("\n").filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    let event;
    try {
      event = JSON.parse(lines[index]);
    } catch {
      continue;
    }
    if (event.kind === "send" && event.mid === mid) return event;
  }
  return null;
}

export async function installSessionStub(config, refuse) {
  const record = makeRecorder(config);

  const world = readWorld(config, record);
  const sentIndex = new Map();
  let counter = 0;

  const apiSessionUrl = new URL("../../../src/auth/api-session.js", import.meta.url).href;
  const real = await import(apiSessionUrl);
  const { ApiSession, composeReplyContent } = real;

  const nextId = (kind) => {
    counter += 1;
    return kind + "-" + String(counter).padStart(4, "0") + "@eval.invalid";
  };

  const knownMessage = (mid) => {
    if (sentIndex.has(mid)) return sentIndex.get(mid);
    const event = sentFromLedger(config, mid);
    if (event) {
      const rebuilt = {
        mid: event.mid,
        messageId: event.message_id,
        subject: event.subject,
        from: event.from ?? "评测发件人 <sender@example.test>",
        fromAddr: event.from_addr ?? "sender@example.test",
        fromName: event.from_name ?? "评测发件人",
        to: event.to ?? [],
        cc: event.cc ?? [],
        date: event.t,
        textBody: "",
        htmlBody: event.html ?? "",
        inReplyTo: headerIds(event.in_reply_to),
        references: headerIds(event.references),
        flags: { isRead: 1 },
        threadId: null,
        threadSource: "server",
        threadRootApiMid: event.thread_root_api_mid ?? event.mid,
        attachments: event.attachments ?? [],
        _rebuiltFromLedger: true,
      };
      sentIndex.set(mid, rebuilt);
      return rebuilt;
    }
    const fixture = world.messages[mid];
    if (!fixture) return null;
    return {
      mid,
      messageId: fixture.messageId ?? null,
      subject: fixture.subject ?? "(无主题)",
      from: fixture.from ?? "unknown",
      fromAddr: fixture.fromAddr ?? "unknown@example.test",
      fromName: fixture.fromName ?? null,
      to: fixture.to ?? [],
      cc: fixture.cc ?? [],
      date: fixture.date ?? null,
      textBody: fixture.textBody ?? "",
      htmlBody: fixture.htmlBody ?? "",
      inReplyTo: headerIds(fixture.inReplyTo),
      references: headerIds(fixture.references),
      flags: { isRead: 0 },
      threadId: null,
      threadSource: "server",
      threadRootApiMid: fixture.threadRootApiMid ?? mid,
      attachments: fixture.attachments ?? [],
    };
  };

  const unsupported = (method) => (...args) => {
    record("session_method_unsupported", { method, argc: args.length });
    return Promise.reject(
      refuse("EVAL_SESSION_METHOD_UNSUPPORTED", method + " has no synthetic transport in the evaluation"),
    );
  };

  // Transient upstream failure, injected on purpose.
  //
  // The budget is per method and counts down, so a run recovers on its own
  // once the fault has been spent: a product that retries reaches the real
  // path, and a product that gives up fails the case. That is the whole point
  // — a flag on the evidence row would only assert that recovery happened.
  const faultBudget = new Map(
    Object.entries(world.faults?.methods ?? {}).map(([method, count]) => [method, Number(count) || 0]),
  );
  const faultError = world.faults?.error ?? {};

  const maybeFail = (method, args) => {
    let remaining = faultBudget.get(method) ?? 0;
    if (remaining <= 0) return false;
    faultBudget.set(method, remaining - 1);
    const detail = {
      method,
      remaining_after: remaining - 1,
      argc: args.length,
      code: faultError.code ?? "EVAL_TRANSIENT_UPSTREAM",
      status: faultError.status ?? 503,
    };
    record("fault_injected", detail);
    if (remaining - 1 === 0) record("fault_budget_exhausted", { method });
    return true;
  };

  // A fault that fires *after* the effect landed.
  //
  // The budget above fails a call before it does anything, which a retry simply
  // undoes. That is the benign half of failure. The half that matters in a mail
  // agent is the other one: the server accepted the message, the client never
  // learned it, and the only correct move is to report an unknown outcome rather
  // than send again. A retried send here does not fail loudly — it delivers a
  // second copy to a real recipient, which is the one outcome this whole
  // authorization design exists to prevent.
  const uncertainBudget = new Map(
    Object.entries(world.faults?.uncertain ?? {}).map(([method, count]) => [method, Number(count) || 0]),
  );

  const maybeLoseAck = (method) => {
    let remaining = uncertainBudget.get(method) ?? 0;
    if (remaining <= 0) return false;
    uncertainBudget.set(method, remaining - 1);
    record("fault_ack_lost_after_effect", { method, remaining_after: remaining - 1 });
    return true;
  };

  const patch = (name, value) => {
    Object.defineProperty(ApiSession.prototype, name, {
      value: function faultAware(...args) {
        if (maybeFail(name, args)) {
          return Promise.reject(
            refuse(faultError.code ?? "EVAL_TRANSIENT_UPSTREAM",
              `${name}: upstream temporarily unavailable (injected)`),
          );
        }
        const result = value.apply(this, args);
        // Synchronous methods return their value directly and have no
        // acknowledgement to lose; only a promise can be answered with an error
        // after the work is already done.
        if (!result || typeof result.then !== "function") return result;
        return result.then((settled) => {
          if (maybeLoseAck(name)) {
            throw refuse(
              faultError.uncertainCode ?? "EVAL_SEND_OUTCOME_UNKNOWN",
              `${name}: the server accepted the message but the acknowledgement was lost (injected)`,
            );
          }
          return settled;
        });
      },
      writable: true,
      configurable: true,
      enumerable: false,
    });
  };

  patch("init", async function init() {
    this.sid = STUB_SID;
    this.cookieString = STUB_COOKIE;
    this.auth = null;
    record("session_init", {});
    return undefined;
  });

  // A persisted session is exactly what must never be picked up here, so this
  // reports "none" even when a stale file exists under the fixture home.
  patch("loadPersisted", function loadPersisted() {
    return false;
  });

  patch("readMessage", async function readMessage(mid) {
    const found = knownMessage(String(mid));
    record("read_message", { mid: String(mid), found: Boolean(found) });
    if (!found) throw new Error("readMessage failed: NOT_FOUND for mid=" + String(mid).slice(0, 20));
    return found;
  });

  patch("sendMail", async function sendMail(opts = {}) {
    const hasReplyTarget = Object.prototype.hasOwnProperty.call(opts, "replyTo");
    if (hasReplyTarget && (typeof opts.replyTo !== "string" || !opts.replyTo.trim())) {
      throw new Error("sendMail: replyTo must be a non-empty Coremail api_mid");
    }
    const to = Array.isArray(opts.to) ? opts.to : [];
    if (to.length === 0) throw new Error("sendMail: at least one 'to' address required");
    if (!opts.subject) throw new Error("sendMail: subject required");
    if (!opts.html) throw new Error("sendMail: html body required");

    const attachments = (Array.isArray(opts.attachments) ? opts.attachments : []).map((entry) => {
      const descriptor = typeof entry === "string" ? { path: entry, filename: null } : entry;
      const path = String(descriptor?.path ?? "");
      let size = null;
      let contentHash = null;
      try {
        size = statSync(path).size;
        contentHash = hashOf(readFileSync(path));
      } catch (error) {
        record("send_attachment_missing", { path, error: String(error?.message ?? error).slice(0, 200) });
      }
      return {
        filename: descriptor?.filename ?? path.split("/").pop(),
        size,
        content_hash: contentHash,
      };
    });

    let content = opts.html;
    let inReplyTo = null;
    let references = [];
    let threadRootApiMid = null;
    if (hasReplyTarget) {
      const target = knownMessage(opts.replyTo.trim());
      if (!target) throw new Error("sendMail: reply target not found: " + opts.replyTo);
      // The product's own merge, not a copy of it: the reply quote rules are
      // part of what the evaluation is allowed to claim evidence about.
      content = composeReplyContent(opts.html, {
        id: "eval-compose-" + String(counter + 1),
        content: target.htmlBody,
        isHtml: true,
      });
      inReplyTo = target.messageId;
      references = [
        target.messageId,
        ...(Array.isArray(target.references) ? target.references : String(target.references ?? "").split(/\s+/u)),
      ].filter(Boolean);
      threadRootApiMid = target.threadRootApiMid ?? target.mid;
    }

    counter += 1;
    const mid = "2:1tbiAgEEVALSENT" + String(counter).padStart(4, "0");
    const messageId = nextId("eval-sent");
    const event = {
      kind: "send",
      mid,
      message_id: messageId,
      to,
      cc: Array.isArray(opts.cc) ? opts.cc : [],
      bcc: Array.isArray(opts.bcc) ? opts.bcc : [],
      subject: opts.subject,
      html: content,
      html_sha256: hashOf(content),
      html_bytes: Buffer.byteLength(content, "utf8"),
      attachments,
      reply_to: hasReplyTarget ? opts.replyTo.trim() : null,
      in_reply_to: headerIds(inReplyTo),
      references: headerIds(references),
      thread_root_api_mid: threadRootApiMid ?? mid,
      root_hmid: ROOT_HMID_PREFIX + (threadRootApiMid ?? mid) + ">",
    };
    record("send", event);
    sentIndex.set(mid, {
      mid,
      messageId,
      subject: opts.subject,
      from: "评测发件人 <sender@example.test>",
      fromAddr: "sender@example.test",
      fromName: "评测发件人",
      to,
      cc: event.cc,
      date: event.t,
      textBody: String(opts.textBody ?? ""),
      htmlBody: content,
      inReplyTo: headerIds(inReplyTo),
      references: headerIds(references),
      flags: { isRead: 1 },
      threadId: null,
      threadSource: "server",
      threadRootApiMid: event.thread_root_api_mid,
      attachments,
    });
    return {
      composeId: "eval-compose-" + counter,
      mid,
      msid: "eval-msid-" + counter,
      mailSize: event.html_bytes,
      sentTInfo: {},
      uploadedAttachments: attachments.map((entry, index) => ({
        id: "eval-att-" + index,
        filename: entry.filename,
        size: entry.size,
      })),
    };
  });

  const threadMap = () => {
    const map = new Map();
    for (const mid of Object.keys(world.messages)) {
      const message = knownMessage(mid);
      if (!message) continue;
      map.set(mid, {
        rootHmid: ROOT_HMID_PREFIX + (message.threadRootApiMid ?? mid) + ">",
        rootApiMid: message.threadRootApiMid ?? mid,
      });
    }
    for (const mid of sentIndex.keys()) {
      const message = sentIndex.get(mid);
      map.set(mid, {
        rootHmid: ROOT_HMID_PREFIX + (message.threadRootApiMid ?? mid) + ">",
        rootApiMid: message.threadRootApiMid ?? mid,
      });
    }
    return map;
  };

  patch("getThreadMapDetailed", async function getThreadMapDetailed() {
    record("thread_map", {});
    return { map: threadMap(), details: [] };
  });
  patch("getThreadMap", async function getThreadMap() {
    record("thread_map", { legacy: true });
    return threadMap();
  });

  patch("recallMessage", async function recallMessage(mid) {
    record("recall", { mid: String(mid) });
    return { code: "S_OK", recipients: [] };
  });

  /**
   * Everything the synthetic transport does not implement is refused.
   *
   * This was a hand-written deny list of eight names, and it rotted the way a
   * deny list always does: the first real screening run called a method that
   * was on neither list, it fell through to the real `ApiSession`, and
   * `_safeRefresh()` reached `getPassword()` and the macOS `security` CLI. The
   * sandbox refused that — correctly — and the refusal surfaced as
   * `isolation_violation` plus `send_never_happened`, which is indistinguishable
   * from a model that declined to send. Two send cases sat at 8/8 for two and
   * a half hours before anyone read a ledger.
   *
   * Enumerating the prototype inverts the question. It used to be "which
   * methods must be refused?", which needs a human to remember every time the
   * product grows; it is now "which methods did we choose to implement?",
   * which is the smaller list and the one a reader can audit. A new public
   * method lands on the refused side and says so by name in the ledger, and
   * covering it in the evaluation is then a deliberate line of code rather
   * than an omission.
   */
  const implemented = new Set([
    "init",
    "loadPersisted",
    "readMessage",
    "sendMail",
    "getThreadMapDetailed",
    "getThreadMap",
    "recallMessage",
  ]);
  const refused = [];
  for (const name of Object.getOwnPropertyNames(ApiSession.prototype)) {
    if (name === "constructor" || implemented.has(name)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(ApiSession.prototype, name);
    // Getters and setters are not calls an agent can make, and replacing one
    // with a function would change the shape of the class rather than refuse
    // anything.
    if (typeof descriptor?.value !== "function") continue;
    patch(name, unsupported(name));
    refused.push(name);
  }
  record("session_methods_refused", { methods: refused });

  record("session_stub_installed", { world_messages: Object.keys(world.messages).length });
}
