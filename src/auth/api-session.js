/**
 * Coremail XT5 JSON API session — pure HTTP client.
 *
 * Zero Playwright imports. All data operations are plain fetch().
 *
 * Session lifecycle:
 *   1. Load persisted session (sid + cookies) from data/api-session.json
 *   2. Validate by calling mbox:listMessages (lightweight)
 *   3. If expired → delegate to browser-session.js (standalone module) for refresh
 *   4. After refresh, retry the original request
 *
 * The browser-session module is the ONLY place Playwright exists.
 * This file has zero knowledge of browsers, pages, or DOM.
 *
 * API methods:
 *   - listMessages(opts)       — inbox listing with flags/summary
 *   - getFolderStats()         — per-folder unread/total counts
 *   - readMessage(mid)         — full email: to/cc arrays, HTML body, attachments
 *   - downloadAttachment(mid, attachmentId) — binary attachment download
 *   - updateMessageInfos(mids, flags) — mark read/flag/todo
 *   - listThreads(opts)        — server-side thread aggregation
 *   - searchMessages(query)    — search by keyword, returns mid list
 *   - getThreadMessageInfos(id) — expand a server thread into members
 *   - getThreadMapDetailed(opts)— paginated server thread → root mapping + diagnostics
 *   - getThreadMap(opts)       — paginated thread → root mapping
 *   - sendMail(opts)           — send email or a threaded reply
 *   - recallMessage(mid, mboxa) — recall a sent email and return recipient statuses
 */
import { loadSession, saveSession, refreshSession } from "./browser-session.js";
import { htmlToText, findHeader, normalizeRecipientAddress } from "../constants.js";
import { pingSession } from "./session-health.js";
import { coremailFetch } from "./coremail-transport.js";
import { resolveSingleMessageThread } from "../services/thread-resolver.js";
import { analyzeReferenceQuotes } from "../services/reference-quote.js";
import { authoredSignatureBlocks } from "../services/mail-signature.js";
import { assertProductProfileAvailable } from "../product-profile.js";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, extname } from "node:path";

function apiBase() {
  return assertProductProfileAvailable().coremailApiBase;
}

function leafOrgUnit(location) {
  return String(location || "").split("/").map((segment) => segment.trim()).filter(Boolean).at(-1) || "";
}

/** Deterministic separator between a new reply and the original quote. */
export const REPLY_CONTENT_SEPARATOR = '<div data-zymail-reply-separator="true"><br></div>';

function replyComposeError(code, detail) {
  const error = new Error(code + (detail ? ": " + detail : ""));
  error.code = code;
  return error;
}

function normalizeMarkupForComparison(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .replace(/>\s+</g, "><")
    .trim()
    .toLowerCase();
}

function normalizeHmid(value) {
  const raw = String(value || "").trim();
  return /^<[^<>\r\n]+>$/.test(raw) ? raw : null;
}

function normalizeThreadMembers(data) {
  const root = data?.var ?? data;
  const members = Array.isArray(root)
    ? root
    : (root?.messages || root?.members || root?.threadMessages || root?.threadMessageInfos
      || root?.messageInfos || root?.list || root?.items || root?.var || root?.data || []);
  if (!Array.isArray(members)) return [];
  return members.map((member) => {
    if (typeof member === "string") return { id: member };
    return {
      ...member,
      id: member?.id || member?.mid || member?.api_mid || member?.messageId || null,
      hmid: member?.hmid || member?.messageId || member?.message_id || null,
    };
  }).filter((member) => member.id);
}

/**
 * Compose a reply from the saved draft and the original Coremail quote.
 * The draft supplies the complete authored body, including its signature.
 *
 * @param {string} userHtml - the user-confirmed new reply
 * @param {{content: string, isHtml: boolean}} initializedCompose
 * @returns {string} final content for attrs.content
 */
export function composeReplyContent(userHtml, initializedCompose) {
  if (typeof userHtml !== "string" || !userHtml.trim()) {
    throw replyComposeError("reply_user_content_missing", "user reply content is empty");
  }
  if (!initializedCompose || typeof initializedCompose !== "object") {
    throw replyComposeError("reply_init_content_missing", "Coremail reply compose state is missing");
  }
  if (typeof initializedCompose.content !== "string" || !initializedCompose.content.trim()) {
    throw replyComposeError("reply_init_content_missing", "Coremail reply compose content is empty");
  }
  if (typeof initializedCompose.isHtml !== "boolean") {
    throw replyComposeError("reply_init_mode_missing", "Coremail reply compose isHtml is missing or invalid");
  }
  // The CLI/API accepts HTML.  Silently converting it to plain text would
  // change user content and could damage Coremail's structured quote, so fail
  // closed when the server asks for a non-HTML compose.
  if (!initializedCompose.isHtml) {
    throw replyComposeError("reply_init_content_mode_unsupported", "cannot safely merge an HTML reply into a plain-text compose");
  }
  const initializedContent = initializedCompose.content;
  const quoteAnalysis = analyzeReferenceQuotes(initializedContent);
  const sourceQuote = quoteAnalysis.blocks.find((block) => block.referenceAncestorDepth === 0);
  if (!quoteAnalysis.balanced || quoteAnalysis.topLevel !== 1 || !sourceQuote) {
    throw replyComposeError("reply_init_content_missing", "Coremail reply compose ReferenceQuote is missing");
  }
  const quote = initializedContent.slice(sourceQuote.start, sourceQuote.end);

  // A legacy editor value can include the exact initialized compose body.
  // Retain only its quote and keep the saved draft's own signature.
  const content = userHtml.trim().replace(initializedContent, () => quote);
  if (authoredSignatureBlocks(content).length > 1) {
    throw replyComposeError("compose_signature_duplicate", "compose content has multiple signature blocks");
  }
  const currentQuote = analyzeReferenceQuotes(content);
  if (currentQuote.balanced && currentQuote.total === 0) return content + REPLY_CONTENT_SEPARATOR + quote;
  const existing = currentQuote.blocks.find((block) => block.referenceAncestorDepth === 0);
  if (currentQuote.balanced && currentQuote.topLevel === 1 && existing
    && normalizeMarkupForComparison(content.slice(existing.start, existing.end)) === normalizeMarkupForComparison(quote)) {
    return content.slice(0, existing.start) + quote + content.slice(existing.end);
  }
  throw replyComposeError("reply_user_quote_conflict", "compose content does not use the original quote");
}

/**
 * Thrown when session recovery fails after auto-retry.
 * @param {string} context - Operation description
 * @param {number} httpStatus - HTTP response status code
 * @param {string} sidPrefix - First 12 chars of sid for debugging
 */
export class SessionExpiredError extends Error {
  constructor(context, httpStatus, sidPrefix) {
    super("Session expired: context=" + context + " status=" + httpStatus + " sid=" + sidPrefix + "...");
    this.context = context;
    this.httpStatus = httpStatus;
    this.sidPrefix = sidPrefix;
  }
}

/**
 * Thrown when the health check could not determine whether the persisted
 * session is still good — a transport failure, an unparseable response, a
 * missing local profile. Distinct from SessionExpiredError on purpose: nothing
 * here proves the session died, so the caller must not open a browser to find
 * out. Retrying on connectivity is the caller's call, not a login storm.
 */
export class SessionHealthInconclusiveError extends Error {
  constructor(reason, detail, sidPrefix) {
    super(
      "Session health inconclusive: reason=" + reason +
      (detail ? " (" + detail + ")" : "") + " sid=" + sidPrefix + "...",
    );
    this.name = "SessionHealthInconclusiveError";
    this.reason = reason;
    this.detail = detail || null;
    this.sidPrefix = sidPrefix;
  }
}

/**
 * Signal returned from scanInboxPages' onPage to mean "stop paginating the
 * CURRENT folder, but continue to the next fid". Distinct from any truthy
 * value (which halts ALL folders). See scanInboxPages JSDoc.
 */
export const NEXT_FOLDER = Symbol("scanInboxPages:NEXT_FOLDER");

export class ApiSession {
  constructor() {
    this.sid = null;
    this.cookieString = null;
    this.auth = null;
    this._refreshPromise = null;
  }

  // ── Session lifecycle ──────────────────────────────────────

  /**
   * Mutex wrapper around refreshSession() — prevents multiple concurrent browser launches
   * when parallel requests all detect auth failure simultaneously.
   */
  async _safeRefresh() {
    if (this._refreshPromise) return this._refreshPromise;
    this._refreshPromise = this._refreshAndValidate().finally(() => { this._refreshPromise = null; });
    const session = await this._refreshPromise;
    this.sid = session.sid;
    this.cookieString = session.cookieString;
    this.auth = session.auth;
    return session;
  }

  /**
   * Refresh and PROVE the new session works before returning it.
   * A half-authenticated SID (2FA bypassed mid-flow, ISS-008) loads the UI but
   * fails every data API; without this gate the bad SID silently propagates and
   * each downstream retry triggers another browser login → another SMS.
   */
  async _refreshAndValidate() {
    const session = await refreshSession();
    this.sid = session.sid;
    this.cookieString = session.cookieString;
    this.auth = session.auth;
    if (!(await this._validate())) {
      throw new SessionExpiredError("refresh→_validate", 202, this.sid.slice(0, 12));
    }
    return session;
  }

  /** Load persisted session from disk (saved by browser-session module). */
  _load() {
    const saved = loadSession();
    if (!saved || !saved.sid || !saved.cookieString) return false;
    this.sid = saved.sid;
    this.cookieString = saved.cookieString;
    this.auth = saved.auth;
    return true;
  }

  /** Save current session to disk (called after browser refresh). */
  _save() {
    saveSession({ sid: this.sid, cookieString: this.cookieString, auth: this.auth });
  }

  /**
   * Load the persisted session from disk without validating, refreshing, or
   * launching a browser — no network or browser side effects, only a sync
   * disk read. Fast path for GET handlers that must never hang (e.g. the
   * WebUI image proxy on cache miss): a stale session simply fails fast and
   * the next keepalive/patrol rotation refreshes the session file for a
   * later retry.
   * Returns true when a persisted session is available.
   */
  loadPersisted() {
    return this._load();
  }

  /** Test if current session is valid by making a shared lightweight API call. */
  async _validate() {
    const health = await pingSession(this);
    if (!health.ok && health.errorMessage) {
      console.warn("[api-session] _validate fetch error (not auth failure):", health.errorMessage);
    }
    return health.ok;
  }

  /**
   * Ensure we have a valid session.
   * 1. Try persisted session
   * 2. If expired, call browser-session.refreshSession() (opens browser, does login/2FA)
   */
  async init({ ping = pingSession } = {}) {
    apiBase();
    if (this._load()) {
      const health = await ping(this);
      if (health?.ok) {
        console.log("[api-session] Persisted session valid (sid:" + this.sid.slice(0, 12) + "...)");
        return;
      }
      // Only an explicit Coremail rejection proves the session is dead. A
      // transport failure or an unparseable response proves nothing, and
      // refreshing on those opens a Playwright login on every attempt — the
      // same browser storm keepalive-runner refuses to create, and the reason
      // fetch-unread documents ("browser is ONLY used when the session
      // expires"). _validate() already logs these as "not auth failure"; the
      // decision now matches the log.
      if (health?.reason !== "api-rejected") {
        throw new SessionHealthInconclusiveError(
          health?.reason || "unknown",
          health?.errorMessage || "",
          this.sid.slice(0, 12),
        );
      }
    }

    console.log("[api-session] Session invalid or missing, delegating to browser-session...");
    const session = await this._safeRefresh();
    this.sid = session.sid;
    this.cookieString = session.cookieString;
    this.auth = session.auth;
    console.log("[api-session] Fresh session loaded (sid:" + this.sid.slice(0, 12) + "...)");
  }

  // ── Low-level fetch with auth auto-recovery ────────────────

  /** Low-level authenticated fetch to Coremail JSON API. */
  async _rawFetch(func, body, signal, { redirect } = {}) {
    const base = apiBase();
    const url = base + "/s/json?sid=" + encodeURIComponent(this.sid) + "&func=" + encodeURIComponent(func);
    return coremailFetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Cookie": this.cookieString,
        "Referer": base + "/XT5/index.jsp?sid=" + encodeURIComponent(this.sid),
      },
      body: JSON.stringify(body),
      signal,
      redirect,
    });
  }

  /** Check if a JSON API response indicates auth failure. */
  _isJsonAuthFailure(data) {
    if (!data || !data.code) return false;
    const c = data.code;
    return c !== "S_OK" && (c.includes("AUTH") || c.includes("SESSION") || c.includes("EXPIRED") || c.includes("DENIED"));
  }

  /** Check explicit HTTP-level authentication failures. */
  _isHttpAuthFailure(resp) {
    return resp.status === 302 || resp.status === 401 || resp.status === 403;
  }

  _isHtmlResponse(resp) {
    const contentType = resp.headers?.get?.("content-type") || "";
    return contentType.toLowerCase().includes("text/html");
  }

  _looksLikeLoginHtml(resp, html) {
    const finalUrl = String(resp.url || "").toLowerCase();
    const body = String(html || "");
    const loginUrl = /\/(?:login|auth)(?:[./?]|$)/i.test(finalUrl) ||
      (/\/coremail\/index\.jsp(?:[?#]|$)/i.test(finalUrl) && !/\/xt5\/index\.jsp/i.test(finalUrl));
    const loginForm = /<form[^>]*(?:login|signin|登录)/i.test(body);
    const passwordField = /name\s*=\s*["'](?:password|passwd)["']/i.test(body);
    const userField = /name\s*=\s*["'](?:uid|user|username)["']/i.test(body);
    return loginUrl || loginForm || (passwordField && userField);
  }

  /** Distinguish a followed login page from an unrelated HTML server response. */
  async _isLoginHtmlResponse(resp, html, signal) {
    if (!this._isHtmlResponse(resp) || resp.status >= 500) return false;
    if (this._looksLikeLoginHtml(resp, html)) return true;
    if (signal || resp.status !== 200) return false;
    try {
      return !(await this._validate());
    } catch {
      return false;
    }
  }

  /**
   * Detect a followed login redirect without rejecting JSP endpoints that
   * legitimately label JSON as text/html. Clone the real Response so callers
   * can still consume its body.
   */
  async _isJspAuthFailure(resp, signal) {
    if (this._isHttpAuthFailure(resp)) return true;
    if (!this._isHtmlResponse(resp)) return false;
    if (typeof resp.clone !== "function") {
      return this._looksLikeLoginHtml(resp, "");
    }
    const jsonProbe = resp.clone();
    const textProbe = resp.clone();
    try {
      await jsonProbe.json();
      return false;
    } catch {
      let html = "";
      try { html = await textProbe.text(); } catch { /* URL markers can still identify login. */ }
      return this._isLoginHtmlResponse(resp, html, signal);
    }
  }

  /** Build a JSP request from the current session so retries never reuse a stale SID. */
  _rawJspFetch(path, formBody, query = {}, signal) {
    const base = apiBase();
    const params = new URLSearchParams({ sid: this.sid });
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null) params.set(key, String(value));
    }
    const sid = encodeURIComponent(this.sid);
    return coremailFetch(base + path + "?" + params.toString(), {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Cookie": this.cookieString,
        "Referer": base + "/XT5/index.jsp?sid=" + sid,
      },
      body: formBody,
      signal,
    });
  }

  /** Refresh the session and copy returned credentials even when _safeRefresh is test-stubbed. */
  async _refreshForRetry(context, reason) {
    console.log("[api-session] Auth failure on " + context + ": " + reason + ", refreshing session...");
    const session = await this._safeRefresh();
    this.sid = session.sid;
    this.cookieString = session.cookieString;
    this.auth = session.auth;
  }

  /**
   * Execute a JSON-returning request and retry once after HTTP, HTML-login,
   * or JSON-level authentication failure. The request callback must construct
   * its URL and headers from the current session on every invocation.
   * A deadline signal opts into bounded reads without browser auth recovery.
   */
  async _jsonRequestWithAuthRetry(request, context, signal) {
    for (let attempt = 0; attempt < 2; attempt++) {
      signal?.throwIfAborted();
      const resp = await request();
      let data;
      let authReason = null;

      if (this._isHttpAuthFailure(resp)) {
        authReason = "HTTP " + resp.status;
      } else {
        const htmlProbe = this._isHtmlResponse(resp) && typeof resp.clone === "function"
          ? resp.clone()
          : null;
        try {
          data = await resp.json();
        } catch (error) {
          signal?.throwIfAborted();
          if (!this._isHtmlResponse(resp)) throw error;
          let html = "";
          try { html = await htmlProbe?.text?.() || ""; } catch { /* URL markers can still identify login. */ }
          if (await this._isLoginHtmlResponse(resp, html, signal)) {
            authReason = "login HTML (HTTP " + resp.status + ")";
          } else {
            throw new Error(
              context + " returned non-JSON HTML (HTTP " + resp.status + ")",
              { cause: error },
            );
          }
        }
        if (this._isJsonAuthFailure(data)) authReason = data.code;
      }

      signal?.throwIfAborted();
      if (!authReason) return data;
      if (signal || attempt === 1) {
        if (!resp.bodyUsed) void resp.body?.cancel?.().catch(() => {});
        throw new SessionExpiredError(context, resp.status, this.sid?.slice(0, 12) ?? "");
      }
      await this._refreshForRetry(context, authReason);
    }

    throw new SessionExpiredError(context, 0, this.sid.slice(0, 12));
  }

  /**
   * Execute a JSON API call with auto-recovery on session expiry.
   * On auth failure: calls browser-session.refreshSession() → retry once.
   */
  async _jsonCall(func, body, context, signal, fetchOptions) {
    return this._jsonRequestWithAuthRetry(
      () => this._rawFetch(func, body, signal, fetchOptions),
      context,
      signal,
    );
  }

  /**
   * Execute a JSP endpoint call with auto-recovery.
   * On auth failure: calls browser-session.refreshSession() → retry once.
   */
  async _jspCall(path, formBody, context, query = {}, signal) {
    signal?.throwIfAborted();
    let resp = await this._rawJspFetch(path, formBody, query, signal);
    const authFailure = await this._isJspAuthFailure(resp, signal);
    signal?.throwIfAborted();

    if (authFailure) {
      if (signal) {
        void resp.body?.cancel?.().catch(() => {});
        throw new SessionExpiredError(context, resp.status, this.sid?.slice(0, 12) ?? "");
      }
      const reason = this._isHtmlResponse(resp)
        ? "login HTML (HTTP " + resp.status + ")"
        : "HTTP " + resp.status;
      await this._refreshForRetry(context, reason);
      resp = await this._rawJspFetch(path, formBody, query);
      if (await this._isJspAuthFailure(resp)) {
        throw new SessionExpiredError(context, resp.status, this.sid.slice(0, 12));
      }
    }

    return resp;
  }

  /** Execute a JSON-returning JSP endpoint with one complete auth retry. */
  async _jspJsonCall(path, formBody, context, query = {}) {
    return this._jsonRequestWithAuthRetry(
      () => this._rawJspFetch(path, formBody, query),
      context,
    );
  }

  // ── Public API methods ─────────────────────────────────────

  /**
   * Send an email via Coremail XT5 compose.jsp API.
   *
   * Two-step process (discovered from XT5 webmail JS reverse-engineering):
   *   1. Direct mail uses mbox:compose; replies use
   *      mail.jsp?func=getInitCompose with ctype=reply and the original mid
   *   2. /common/mbox/compose.jsp (JSON POST) with {action:'deliver', id, attrs}
   *
   * Key field names (from XT5 bundle C.a94d7.js → function Ie):
   *   - attrs.to     = ["addr@domain"]    (array of address strings)
   *   - attrs.cc     = [...]               (optional)
   *   - attrs.bcc    = [...]               (optional)
   *   - attrs.subject = "..."
  *   - attrs.content = "<html>..."        (HTML body — NOT "lettercontent")
  *   - attrs.isHtml  = true
   *
   * Replies:
   *   - opts.replyTo is the original Coremail api_mid
   *   - the reply compose is initialized through getInitCompose(ctype=reply)
   *     so Coremail carries the original thread metadata into delivery
  *
  * Common pitfalls:
  *   - "lettercontent" is ONLY for SMIME/CA encrypted MIME — leaves body empty
  *   - mbox:compose with action:'deliver' returns FA_NO_RECEIPT — must use compose.jsp
  *   - Recipients must be address strings in an array, not objects
  *
   * Attachments:
   *   - Uploaded via /XT5/jsp/upload.jsp?func=directData (multipart/form-data)
   *   - Referenced in attrs.attachments as [{id, name}]
   *   - The upload returns an attachmentId that must be included in the send payload
   *
   * @param {object} opts
   * @param {string[]} opts.to - Recipient email addresses
   * @param {string[]} [opts.cc] - CC addresses
   * @param {string[]} [opts.bcc] - BCC addresses
   * @param {string} opts.subject - Email subject
   * @param {string} opts.html - HTML body content
   * @param {string[]} [opts.attachments] - File paths to attach (local files)
   * @param {string} [opts.replyTo] - Original Coremail api_mid for a threaded reply
   * @returns {Promise<object>} { mid, msid, mailSize, uploadedAttachments, ... } on success
  */
  async sendMail(opts) {
    const { to, cc, bcc, subject, html, attachments, replyTo } = opts;
    const hasReplyTarget = Object.prototype.hasOwnProperty.call(opts, "replyTo");
    if (hasReplyTarget && (typeof replyTo !== "string" || !replyTo.trim())) {
      throw new Error("sendMail: replyTo must be a non-empty Coremail api_mid");
    }
    const replyMid = hasReplyTarget ? replyTo.trim() : null;

    if (!Array.isArray(to) || to.length === 0) {
      throw new Error("sendMail: at least one 'to' address required");
    }
    const normalizeRecipients = (list) => (Array.isArray(list) ? list : []).map((addr) => {
      const email = normalizeRecipientAddress(addr);
      if (email === null) {
        throw new Error("sendMail: invalid recipient address: " + addr);
      }
      return email;
    });
    const toList = normalizeRecipients(to);
    const ccList = normalizeRecipients(cc);
    const bccList = normalizeRecipients(bcc);
    if (toList.length === 0) {
      throw new Error("sendMail: at least one 'to' address required");
    }
    if (!subject) throw new Error("sendMail: subject required");
    if (!html) throw new Error("sendMail: html body required");
    if (!replyMid && authoredSignatureBlocks(html).length > 1) {
      throw replyComposeError("compose_signature_duplicate", "compose content has multiple signature blocks");
    }

    let composeId;
    let finalContent = html;
    let finalIsHtml = true;
    if (replyMid) {
      // Threaded reply: let Coremail initialize the compose context from the
      // original message. The returned compose ID carries the server-side
      // In-Reply-To/References context into the later deliver call.
      const replyInitBody = new URLSearchParams({
        ctype: "reply",
        mid: replyMid,
        returnInfo: "true",
      }).toString();
      const replyData = await this._jspJsonCall(
        "/XT5/jsp/mail.jsp",
        replyInitBody,
        "sendMail:replyInit(mid=" + replyMid.slice(0, 32) + ")",
        { func: "getInitCompose" },
      );
      if (replyData.code !== "S_OK") {
        throw new Error("sendMail: reply compose init failed: " + replyData.code);
      }
      if (!replyData.var || typeof replyData.var !== "object") {
        throw replyComposeError("reply_init_content_missing", "Coremail reply compose state is not an object");
      }
      if (typeof replyData.var.id !== "string" || !replyData.var.id.trim()) {
        throw new Error("sendMail: reply compose init failed: missing compose id");
      }
      composeId = replyData.var.id;
      // Keep the complete initialization state long enough to construct the
      // delivery body.  Only the allow-listed attrs below are sent; the
      // server response is never spread into the delivery payload.
      finalContent = composeReplyContent(html, replyData.var);
      finalIsHtml = replyData.var.isHtml;
    } else {
      // Direct new mail: retain the existing new-compose JSON API path.
      const initData = await this._jsonCall("mbox:compose", {}, "sendMail:init");
      if (initData.code !== "S_OK") {
        throw new Error("sendMail: compose init failed: " + initData.code);
      }
      composeId = initData.var;
    }

    // Step 2: Upload attachments (if any) via upload.jsp
    const MAX_ATTACHMENT_SIZE = 25 * 1024 * 1024; // 25 MB
    const attachmentRefs = [];
    const uploadedAttachments = [];
    if (attachments?.length) {
      const MIME_TYPES = {
        ".pdf": "application/pdf", ".doc": "application/msword", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ".xls": "application/vnd.ms-excel", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        ".ppt": "application/vnd.ms-powerpoint", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        ".txt": "text/plain", ".csv": "text/csv", ".html": "text/html",
        ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".zip": "application/zip",
      };

      for (const [sourceIndex, attachment] of attachments.entries()) {
        // A staged attachment may arrive as a plain path or as a descriptor
        // that carries the caller's filename and declared media type. The
        // descriptor exists because compose storage uses opaque `ha_<id>`
        // names; deriving the name and MIME from the path would then ship an
        // unopenable attachment.
        const descriptor = typeof attachment === "string"
          ? { path: attachment, filename: null, mediaType: null }
          : {
            path: String(attachment?.path || ""),
            filename: attachment?.filename ?? null,
            mediaType: attachment?.mediaType ?? attachment?.media_type ?? null,
          };
        const filePath = descriptor.path;
        if (!existsSync(filePath)) {
          throw new Error("sendMail: attachment not found: " + filePath);
        }
        // C3: Size guard
        const stat = statSync(filePath);
        if (stat.size > MAX_ATTACHMENT_SIZE) {
          throw new Error(
            "sendMail: attachment too large (" + (descriptor.filename || basename(filePath)) + ": " +
            Math.round(stat.size / 1048576) + "MB, max 25MB)"
          );
        }
        const fileName = descriptor.filename ? basename(String(descriptor.filename)) : basename(filePath);
        if (!fileName || fileName === "." || fileName === "..") {
          throw new Error("sendMail: attachment has an unusable filename");
        }
        const ext = extname(fileName).toLowerCase();
        // A caller-declared media type wins over extension inference so known
        // types outside the table (e.g. image/svg+xml) are not degraded to
        // application/octet-stream. Reject values that could inject headers.
        const declared = typeof descriptor.mediaType === "string" ? descriptor.mediaType.trim() : "";
        const contentType = (declared && /^[\w.+-]+\/[\w.+-]+(?:\s*;[^,;]+)*$/.test(declared))
          ? declared
          : (MIME_TYPES[ext] || "application/octet-stream");
        const fileBuffer = readFileSync(filePath);

        const formData = new FormData();
        formData.append("file", new Blob([fileBuffer], { type: contentType }), fileName);

        const uploadData = await this._jsonRequestWithAuthRetry(
          () => coremailFetch(
            apiBase() + "/XT5/jsp/upload.jsp?func=directData&sid=" + encodeURIComponent(this.sid) + "&composeId=" + composeId,
            {
              method: "POST",
              headers: {
                "Cookie": this.cookieString,
                "Referer": apiBase() + "/XT5/index.jsp?sid=" + encodeURIComponent(this.sid),
              },
              body: formData,
            },
          ),
          "sendMail:upload:" + fileName,
        );
        if (uploadData.code !== "S_OK") {
          throw new Error("sendMail: attachment upload failed (" + fileName + "): " + JSON.stringify(uploadData));
        }
        attachmentRefs.push({
          id: uploadData.var.attachmentId,
          type: "upload",
          name: uploadData.var.fileName,
          size: uploadData.var.size,
        });
        uploadedAttachments.push({
          id: uploadData.var.attachmentId,
          filename: uploadData.var.fileName || fileName,
          size: uploadData.var.size ?? stat.size,
          sourceIndex,
        });
      }
    }

    // Submit the prepared message exactly once.
    const attrs = { to: toList, subject, isHtml: finalIsHtml, content: finalContent };
    if (ccList.length) attrs.cc = ccList;
    if (bccList.length) attrs.bcc = bccList;
    if (attachmentRefs.length) attrs.attachments = attachmentRefs;

    const deliverBody = JSON.stringify({ action: "deliver", id: composeId, returnInfo: true, attrs });
    const deliverySignal = AbortSignal.timeout(30_000);
    const sendData = await this._jsonRequestWithAuthRetry(
      () => coremailFetch(
        apiBase() + "/common/mbox/compose.jsp?sid=" + encodeURIComponent(this.sid) + "&func=mbox:compose",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Cookie": this.cookieString,
            "Referer": apiBase() + "/XT5/index.jsp?sid=" + encodeURIComponent(this.sid),
          },
          body: deliverBody,
          signal: deliverySignal,
          redirect: "error",
        },
      ),
      "sendMail:deliver",
      deliverySignal,
    );
    if (sendData.code !== "S_OK") {
      throw new Error("sendMail: deliver failed: " + JSON.stringify(sendData));
    }

    return {
      composeId,
      mid: sendData.savedSent?.mid,
      msid: sendData.savedSent?.msid,
      mailSize: sendData.savedSent?.mailSize,
      sentTInfo: sendData.sentTInfo,
      uploadedAttachments,
    };
  }

  /**
   * Recall a sent email through Coremail XT5's webmail JSON API.
   *
   * Coremail returns a map of recipient address → numeric recall result.
   * The numeric status is intentionally preserved because the server-side
   * values differ from the UI's localized labels and can vary by deployment.
   *
   * @param {string} mid - Coremail message ID; accepts an optional `1:` prefix
   * @param {string} [mboxa=""] - Coremail mailbox context, usually empty for Sent
   * @returns {Promise<{code: string, recipients: Array<{emailAddress: string, status: unknown}>}>}
   */
  async recallMessage(mid, mboxa = "") {
    if (!mid || typeof mid !== "string") {
      throw new Error("recallMessage: mid required");
    }

    const normalizedMid = mid.startsWith("1:") ? mid.slice(2) : mid;
    // A consumed approval authorizes one submission. A redirect or auth
    // recovery cannot establish that Coremail never processed the first POST.
    const signal = AbortSignal.timeout(30_000);
    const data = await this._jsonCall(
      "mbox:recallMessage2",
      { mid: normalizedMid, mboxa: mboxa || "" },
      "recallMessage",
      signal,
      { redirect: "error" },
    );

    if (data.code !== "S_OK") {
      throw new Error("recallMessage failed: " + data.code);
    }

    const resultMap = data.var && typeof data.var === "object" && !Array.isArray(data.var)
      ? data.var
      : {};
    const recipients = Object.entries(resultMap).map(([emailAddress, status]) => ({
      emailAddress,
      status,
    }));

    return { code: data.code, recipients };
  }

  /**
   * List messages from inbox.
   * @param {object} opts
   * @param {number} [opts.fid=1] - Folder ID
   * @param {number} [opts.limit=20] - Max messages to return
   * @param {number} [opts.start=0] - Offset
   * @param {object} [opts.filter={}] - Coremail filter object
   * @returns {Promise<object>} Parsed API response with .var array
   */
  async listMessages(opts = {}) {
    const { fid = 1, limit = 20, start = 0, filter = {} } = opts;
    const data = await this._jsonCall("mbox:listMessages", {
      fid, start, limit, mode: "count",
      order: "receivedDate", desc: true, returnTotal: true,
      summaryWindowSize: limit, skipLockedFolders: false,
      mboxa: "", topFirst: true, filter, filterFlags: {},
    }, "listMessages");
    if (data.code !== "S_OK") {
      throw new Error("listMessages failed: " + data.code + " " + JSON.stringify(data.messages));
    }
    return data;
  }

  /**
   * Get folder stats (unread count etc).
   * @param {number} [fid=1] - Folder ID
   * @returns {Promise<object>}
   */
  async getFolderStats(fid = 1) {
    return this._jsonCall("mbox:getFolderStats", { fid }, "getFolderStats");
  }

  /**
   * List all folders visible to the current user.
   * @returns {Promise<Array<{id: number, name: string, flags: object, children?: Array}>}
   */
  async getAllFolders() {
    const data = await this._jsonCall("mbox:getAllFolders", {}, "getAllFolders");
    if (data.code !== "S_OK") {
      throw new Error("getAllFolders failed: " + data.code);
    }
    return data.var || [];
  }

  /**
   * Discover all folder IDs belonging to the inbox (fid=1) and its children.
   * Coremail "收件箱分组" creates child folders under the inbox.
   * @returns {Promise<{fids: number[], folders: Array<{id: number, name: string}>}>}
   */
  async getInboxFids() {
    const allFolders = await this.getAllFolders();
    const inbox = allFolders.find(f => f.id === 1);
    const children = (inbox && inbox.children) || [];
    const folders = [
      { id: 1, name: inbox ? inbox.name : "收件箱" },
      ...children.map(c => ({ id: c.id, name: c.name })),
    ];
    const fids = folders.map(f => f.id);
    return { fids, folders };
  }

  /**
   * Scan inbox sub-folders page by page, invoking onPage for each batch.
   * Centralizes the pagination skeleton shared by fetch/patrol/backfill/sync-read-state
   * so the page-cap and termination logic live in one place (ISS-010 review #6).
   *
   * onPage receives (msgs, fid) and handles per-site concerns (filtering, dedup,
   * stale matching, time-window). Its return value controls pagination:
   *   - undefined / false:       continue to the next page of THIS folder.
   *   - NEXT_FOLDER (exported):  stop the CURRENT folder's remaining pages and
   *                              move to the next fid. Use this when the rest
   *                              of this folder is known to be out of range
   *                              (e.g. oldest visible date predates --since) —
   *                              peer folders may still hold in-range messages.
   *   - any other truthy value:  HALT — stop scanning ALL remaining folders.
   *                              Use this only when work is globally complete
   *                              (e.g. all needed ids matched). Returning
   *                              `true` from an older caller still means halt-all.
   *
   * The helper handles: per-folder start pagination, folder-exhausted termination
   * (msgs.length < pageSize), and a maxPages per-folder safety cap.
   *
   * If onPage throws, the error is re-thrown with the fid/page appended so a
   * single malformed page surfaces visibly instead of aborting the scan silently.
   *
   * @param {object} opts
   * @param {number[]} opts.fids - folder IDs (from getInboxFids)
   * @param {number} [opts.pageSize=50]
   * @param {number} [opts.maxPages=40] - safety cap per folder
   * @param {(msgs: Array, fid: number) => (boolean|undefined|Promise<boolean>)} onPage
   */
  async scanInboxPages({ fids, pageSize = 50, maxPages = 40 }, onPage) {
    for (const fid of fids) {
      let start = 0;
      for (let page = 0; page < maxPages; page++) {
        const result = await this.listMessages({ fid, limit: pageSize, start });
        const msgs = result.var || [];
        let signal;
        try {
          signal = await onPage(msgs, fid);
        } catch (err) {
          throw new Error("scanInboxPages onPage threw at fid=" + fid + " page=" + page + ": " + (err && err.message ? err.message : err), { cause: err });
        }
        if (signal === NEXT_FOLDER) break;   // this folder done; peer folders may still have hits
        if (signal) return;                   // HALT all folders
        if (msgs.length < pageSize) break;    // folder exhausted
        start += pageSize;
      }
    }
  }

  /**
   * Read a single email's full content via readMessage.jsp.
   * Returns complete to/cc arrays (not truncated), HTML body, attachment list.
   * @param {string} mid - Coremail message ID
   * @param {object} [opts]
   * @param {boolean} [opts.includeEmlFallback=true] - Whether to fetch raw .eml headers when headers are omitted
   * @returns {Promise<ReadMessageResponse>}
   */
  async readMessage(mid, { includeEmlFallback = true, signal } = {}) {
    const formBody = "mid=" + encodeURIComponent(mid) + "&mode=html&showImages=true";
    const resp = await this._jspCall("/XT5/jsp/readMessage.jsp", formBody, "readMessage(mid=" + mid.slice(0, 20) + ")", undefined, signal);

    let data;
    try { data = await resp.json(); }
    catch {
      signal?.throwIfAborted();
      throw new Error("readMessage returned non-JSON for mid=" + mid.slice(0, 20));
    }
    signal?.throwIfAborted();

    if (data.code !== "S_OK") {
      const code = data.code || data.errorCode || data.result || "UNKNOWN";
      const detail = data.errorMsg || data.message || "";
      throw new Error(
        "readMessage failed: " + code + (detail ? " (" + detail + ")" : "") +
        " for mid=" + mid.slice(0, 20),
      );
    }

    const mail = data.var?.mail || {};
    const info = data.var?.mailInfo || {};

    // Parse "Name <addr>" strings into structured objects
    const parseAddrs = (arr) => (Array.isArray(arr) ? arr : []).map(s => {
      const m = String(s).match(/^"?(.+?)"?\s*<([^>]+)>/);
      return m ? { name: m[1].trim(), address: m[2].trim() } : { name: "", address: String(s).trim() };
    });

    // mail.to = full array (NOT mailInfo.to which is truncated)
    const toAddrs = parseAddrs(mail.to);
    const ccAddrs = parseAddrs(mail.cc);
    const fromArr = parseAddrs(mail.from);

    const fromStr = fromArr[0] ? (fromArr[0].name ? fromArr[0].name + " <" + fromArr[0].address + ">" : fromArr[0].address) : "";
    const fromAddr = fromArr[0]?.address || "";
    const fromName = fromArr[0]?.name || "";

    const htmlBody = mail.mainPartData?.content || "";
    const textBody = htmlToText(htmlBody);

    const attachments = [];
    const seenAttachmentIds = new Set();
    const pushAttachment = (attachment) => {
      if (!attachment) return;
      if (attachment.id && seenAttachmentIds.has(attachment.id)) return;
      if (attachment.id) seenAttachmentIds.add(attachment.id);
      attachments.push(attachment);
    };
    for (const a of (mail.attachments || [])) {
      pushAttachment({
        filename: a.filename || "unknown",
        contentType: a.contentType || "",
        contentLength: a.contentLength || a.estimateSize || 0,
        id: a.id,
      });
    }
    // Coremail returns inline images in a separate collection. They are still
    // attachment parts and must be persisted for CID/image preview and
    // historical metadata backfill.
    for (const a of (mail.inlineAttachments || [])) {
      const inlineExt = {
        "image/jpeg": "jpg",
        "image/png": "png",
        "image/gif": "gif",
        "image/bmp": "bmp",
        "image/svg+xml": "svg",
        "image/webp": "webp",
        "image/x-icon": "ico",
      }[a.contentType] || "";
      pushAttachment({
        filename: a.filename || a.name || (a.id ? "inline-" + a.id + (inlineExt ? "." + inlineExt : "") : "unknown"),
        contentType: a.contentType || "application/octet-stream",
        contentLength: a.contentLength || a.estimateSize || 0,
        id: a.id,
      });
    }
    for (const a of (mail.trsAttachments || [])) {
      pushAttachment({
        filename: a.name || "unknown",
        contentType: "application/octet-stream",
        contentLength: a.size || 0,
        id: `trs:key=${encodeURIComponent(a.key)}&code=${encodeURIComponent(a.code)}`,
      });
    }

    const flags = {
      read: !!info.flags?.read,
      attached: !!info.flags?.attached || !!info.flags?.linkAttached || !!info.flags?.inlineAttached,
      archived: !!info.flags?.archived,
    };

    const sentDate = info.sentDate ? info.sentDate.replace(" ", "T") + "+08:00" : "";
    const date = info.receivedDate ? info.receivedDate.replace(" ", "T") + "+08:00" : sentDate;

    // Extract References/In-Reply-To from mail.headers
    const headers = mail.headers || {};
    let references = Array.isArray(headers) ? findHeader(headers, "references") : null;
    let inReplyTo = Array.isArray(headers) ? findHeader(headers, "in-reply-to") : null;
    if (typeof headers === "object" && !Array.isArray(headers)) {
      for (const [k, v] of Object.entries(headers)) {
        const kl = String(k || "").toLowerCase();
        if (kl === "references") references = v;
        if (kl === "in-reply-to") inReplyTo = v;
      }
    }

    // Fallback: fetch raw .eml headers if References/In-Reply-To missing
    if (includeEmlFallback && !references && !inReplyTo) {
      try {
        const emlHeaders = await this._fetchEmlHeaders(mid, signal);
        references = emlHeaders.references;
        inReplyTo = emlHeaders.inReplyTo;
      } catch { signal?.throwIfAborted(); }
    }

    const resolvedThread = resolveSingleMessageThread({
      message_id: info.hmid || null,
      api_mid: mid,
      in_reply_to: inReplyTo,
      references_hdr: references,
    });

    return {
      mid,
      messageId: info.hmid || null,
      subject: mail.subject || "(无主题)",
      from: fromStr,
      fromAddr,
      fromName,
      to: toAddrs.map(a => a.name ? a.name + " <" + a.address + ">" : a.address),
      cc: ccAddrs.map(a => a.name ? a.name + " <" + a.address + ">" : a.address),
      date,
      htmlBody,
      textBody,
      attachments,
      flags,
      threadId: resolvedThread.threadId,
      threadSource: resolvedThread.threadSource,
      threadRootApiMid: resolvedThread.threadRootApiMid,
      inReplyTo,
      references,
    };
  }

  /**
   * Fetch raw .eml headers via mbox-data?mode=text for References/In-Reply-To.
   * Streams only until the header/body blank-line boundary so multi-MB base64
   * attachments are never downloaded when only MIME headers are needed.
   * Fallback only — called when readMessage.jsp doesn't provide these headers.
   */
  async _fetchEmlHeaders(mid, signal) {
    const url = apiBase() + "/mbox-data?sid=" + encodeURIComponent(this.sid)
      + "&mid=" + encodeURIComponent(mid) + "&mode=text";
    const controller = new AbortController();
    const resp = await coremailFetch(url, {
      headers: {
        "Cookie": this.cookieString,
        "Referer": apiBase() + "/XT5/index.jsp?sid=" + encodeURIComponent(this.sid),
      },
      signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    });
    const ct = resp.headers?.get?.("content-type") || "";
    if (resp.status !== 200 || ct.includes("text/html")) {
      await resp.body?.cancel?.().catch(() => {});
      return { references: null, inReplyTo: null };
    }

    const headerSection = await readEmlHeaderSection(resp, controller);
    signal?.throwIfAborted();

    // Fold continuation lines
    const lines = headerSection.split(/\r?\n/);
    const unfolded = [];
    for (const line of lines) {
      if (/^\s/.test(line) && unfolded.length > 0) {
        unfolded[unfolded.length - 1] += " " + line.trim();
      } else {
        unfolded.push(line);
      }
    }

    let references = null;
    let inReplyTo = null;
    for (const line of unfolded) {
      const match = line.match(/^([^:]+):\s*(.*)/);
      if (!match) continue;
      const name = match[1].trim().toLowerCase();
      const value = match[2].trim();
      if (name === "references") references = value;
      if (name === "in-reply-to") inReplyTo = value;
    }
    return { references, inReplyTo };
  }

  /**
   * Download a single attachment as binary data.
  * @param {string} mid - Coremail message ID
   * @param {string} attachmentId - Attachment ID (from readMessage response, att.id)
   * @returns {Promise<{buffer: ArrayBuffer, contentType: string, filename: string}>}
   */
  async downloadAttachment(mid, attachmentId) {
    if (!attachmentId || attachmentId === "undefined") {
      throw new Error("downloadAttachment: attachmentId is required (got '" + attachmentId + "' for mid=" + (mid || "").slice(0, 20) + ")");
    }

    if (attachmentId.startsWith("trs:")) {
      const params = new URLSearchParams(attachmentId.slice(4));
      const key = params.get("key");
      const code = params.get("code");
      return this.downloadLargeAttachment(key, code);
    }

    const MAX_ATTEMPTS = 3;
    const RETRY_DELAYS = [1000, 3000]; // delay before attempt 2 and 3

    let lastError = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        return await this._downloadAttachmentOnce(mid, attachmentId);
      } catch (e) {
        lastError = e;
        // Session expiry — _downloadAttachmentOnce already refreshed once internally
        if (e instanceof SessionExpiredError) throw e;

        // Transient server error (5xx, HTML error page with valid session) — retry
        if (attempt < MAX_ATTEMPTS) {
          const delay = RETRY_DELAYS[attempt - 1];
          console.log(`[api-session] downloadAttachment attempt ${attempt}/${MAX_ATTEMPTS} failed (${e.message}), retrying in ${delay}ms...`);
          await new Promise(r => setTimeout(r, delay));
        }
      }
    }
    throw lastError;
  }

  /**
   * Download a single large (TRS) attachment as binary data.
   * @param {string} key - TRS attachment key
   * @param {string} code - TRS attachment extraction code
   * @returns {Promise<{buffer: ArrayBuffer, contentType: string, filename: string}>}
   */
  async downloadLargeAttachment(key, code) {
    const MAX_ATTEMPTS = 3;
    const RETRY_DELAYS = [1000, 3000];

    let lastError = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        return await this._downloadLargeAttachmentOnce(key, code);
      } catch (e) {
        lastError = e;
        if (e instanceof SessionExpiredError) throw e;

        if (attempt < MAX_ATTEMPTS) {
          const delay = RETRY_DELAYS[attempt - 1];
          console.log(`[api-session] downloadLargeAttachment attempt ${attempt}/${MAX_ATTEMPTS} failed (${e.message}), retrying in ${delay}ms...`);
          await new Promise(r => setTimeout(r, delay));
        }
      }
    }
    throw lastError;
  }

  /**
   * Single attempt to download a large attachment. Handles session refresh on auth.
   * @private
   */
  async _downloadLargeAttachmentOnce(key, code) {
    const host = apiBase().replace(/\/coremail$/, "");

    const buildViewUrl = () => `${host}/coremail/viewDownloadFile.jsp?sid=${encodeURIComponent(this.sid)}&key=${encodeURIComponent(key)}&code=${encodeURIComponent(code)}&locale=zh_CN`;
    const buildViewHeaders = () => ({
      "Cookie": this.cookieString,
      "Referer": `${apiBase()}/XT5/index.jsp?sid=${this.sid}`,
    });

    let viewResp = await coremailFetch(buildViewUrl(), { headers: buildViewHeaders() });
    let viewHtml = "";
    if (viewResp.status === 200) {
      viewHtml = await viewResp.clone().text();
    }

    if (viewResp.status !== 200 || viewHtml.includes("location.href") || viewHtml.includes("login")) {
      const isValid = await this._validate();
      if (!isValid) {
        console.log("[api-session] Auth failure on viewDownloadFile, refreshing session...");
        const session = await this._safeRefresh();
        this.sid = session.sid;
        this.cookieString = session.cookieString;
        this.auth = session.auth;
        await new Promise(r => setTimeout(r, 1000));

        viewResp = await coremailFetch(buildViewUrl(), { headers: buildViewHeaders() });
        if (viewResp.status !== 200) {
          throw new SessionExpiredError("viewDownloadFile(" + key.slice(0, 10) + ")", viewResp.status, this.sid.slice(0, 12));
        }
      } else {
        if (viewResp.status !== 200) {
          throw new Error("viewDownloadFile failed with status " + viewResp.status);
        }
      }
    }

    const setCookies = viewResp.headers.getSetCookie 
      ? viewResp.headers.getSetCookie() 
      : [viewResp.headers.get("set-cookie")].filter(Boolean);

    let combinedCookies = this.cookieString;
    for (const cookie of setCookies) {
      const parts = cookie.split(";")[0].trim();
      combinedCookies += "; " + parts;
    }

    const buildDownloadUrl = () => `${host}/coremail/downloadFile.jsp?code=${encodeURIComponent(code)}&key=${encodeURIComponent(key)}&drct=`;
    const buildDownloadHeaders = () => ({
      "Cookie": combinedCookies,
      "Referer": buildViewUrl(),
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    });

    let dlResp = await coremailFetch(buildDownloadUrl(), { headers: buildDownloadHeaders() });
    let ct = dlResp.headers.get("content-type") || "";

    if (ct.includes("text/html")) {
      const htmlText = await dlResp.text();
      if (htmlText.includes("FA_TRS_DLKEY_NOT_FOUND") || htmlText.includes("Key丢失") || htmlText.includes("cookie")) {
        throw new Error("Coremail large attachment download key authorization failed: " + (htmlText.match(/id="ErrorMsg"[^>]*>([\s\S]+?)<\/p>/)?.[1]?.trim() || "TrsDLKey not found"));
      }
      throw new Error("downloadFile.jsp returned HTML page instead of binary data (status: " + dlResp.status + ")");
    }

    if (dlResp.status !== 200) {
      throw new Error("downloadFile.jsp failed with status " + dlResp.status);
    }

    const cd = dlResp.headers.get("content-disposition") || "";
    const filename = parseContentDispositionFilename(cd);

    const buffer = await dlResp.arrayBuffer();
    return { buffer, contentType: ct, filename };
  }

  /**
   * Single attempt to download an attachment. Handles session refresh on auth
   * failure internally. Throws on any error (caller handles retry).
   * @private
   */
  async _downloadAttachmentOnce(mid, attachmentId) {
    const buildUrl = () => apiBase() + "/mbox-data?sid=" + encodeURIComponent(this.sid)
      + "&mid=" + encodeURIComponent(mid) + "&part=" + encodeURIComponent(attachmentId);
    const buildHeaders = () => ({
      "Cookie": this.cookieString,
      "Referer": apiBase() + "/XT5/index.jsp?sid=" + encodeURIComponent(this.sid),
    });

    let resp = await coremailFetch(buildUrl(), { headers: buildHeaders() });
    let ct = resp.headers.get("content-type") || "";

    // Auth failure: got HTML login page instead of binary
    if (ct.includes("text/html")) {
      const isValid = await this._validate();
      if (!isValid) {
        console.log("[api-session] Auth failure on downloadAttachment, refreshing session...");
        const session = await this._safeRefresh();
        this.sid = session.sid;
        this.cookieString = session.cookieString;
        this.auth = session.auth;
        await new Promise(r => setTimeout(r, 1000));
        // Rebuild URL with fresh sid
        resp = await coremailFetch(buildUrl(), { headers: buildHeaders() });
        ct = resp.headers.get("content-type") || "";
        if (ct.includes("text/html")) {
          if (await this._validate()) {
            if (resp.status !== 200) {
              throw new Error("downloadAttachment failed with status " + resp.status + " (content-type: text/html)");
            }
          } else {
            throw new SessionExpiredError("downloadAttachment(mid=" + mid.slice(0, 20) + ",part=" + attachmentId + ")", resp.status, this.sid.slice(0, 12));
          }
        }
      } else {
        if (resp.status !== 200) {
          throw new Error("downloadAttachment failed with status " + resp.status + " (content-type: text/html)");
        }
      }
    }

    // Non-200 but not HTML (e.g. 500 with JSON error) — throw for outer retry
    if (resp.status !== 200) {
      throw new Error("downloadAttachment failed with status " + resp.status + " (content-type: " + ct.slice(0, 40) + ")");
    }

    // Extract filename from Content-Disposition
    const cd = resp.headers.get("content-disposition") || "";
    const filename = parseContentDispositionFilename(cd);

    const buffer = await resp.arrayBuffer();
    return { buffer, contentType: ct, filename };
  }

  /**
   * Update message flags (mark read, flag, etc).
   * @param {string[]} mids - Array of Coremail message IDs
   * @param {Record<string, boolean>} flags - Flags to set
   */
  async updateMessageInfos(mids, flags) {
    const data = await this._jsonCall("mbox:updateMessageInfos", { mids, flags }, "updateMessageInfos(" + mids.length + " mids)");
    if (data.code !== "S_OK") {
      throw new Error("updateMessageInfos failed: " + data.code);
    }
  }

  /**
   * List thread groups from server-side thread aggregation.
   * @param {object} opts
   * @param {number} [opts.fid=1] - Folder ID
   * @param {number} [opts.start=0] - Offset
   * @param {number} [opts.limit=50] - Max threads per page
   * @returns {Promise<ThreadInfo[]>}
   */
  async listThreads(opts = {}) {
    const { fid = 1, start = 0, limit = 50, signal } = opts;
    const data = await this._jsonCall("mbox:listThreads", { fid, start, limit }, "listThreads(fid=" + fid + ")", signal);
    if (data.code !== "S_OK") {
      throw new Error("listThreads failed: " + data.code);
    }
    return data.var || [];
  }

  /**
   * Expand one server thread into its message members.
   *
   * `listThreads` is only a summary endpoint on the deployed XT5 build.  The
   * member list lives behind mbox:getThreadMessageInfos and uses Coremail
   * api_mid (`id`) plus RFC Message-ID (`hmid`) fields.
   */
  async getThreadMessageInfos(threadId, mboxa = "", signal) {
    if (threadId === undefined || threadId === null || !String(threadId).trim()) {
      throw new Error("getThreadMessageInfos: threadId required");
    }
    const data = await this._jsonCall(
      "mbox:getThreadMessageInfos",
      { id: threadId, mboxa: mboxa || "" },
      "getThreadMessageInfos(" + String(threadId).slice(0, 32) + ")",
      signal,
    );
    if (data.code !== "S_OK") {
      throw new Error("getThreadMessageInfos failed: " + data.code);
    }
    return normalizeThreadMembers(data);
  }

  /**
   * Build a server-authoritative api_mid → root hmid map.
   *
   * Unlike the legacy getThreadMap implementation this method does not rely
   * on rootid being populated or on listThreads embedding a messages array.
   * Multi-message threads on a page are expanded in bounded parallel waves
   * and committed in page order so diagnostics stay deterministic; callers
   * seeking specific members may pass `targetMidGroups` to stop as soon as all
   * required groups appear in `map`.
   */
  async getThreadMapDetailed(opts = {}) {
    const { signal } = opts;
    const fids = Array.isArray(opts.fids) && opts.fids.length
      ? opts.fids
      : [opts.fid ?? 1];
    const limit = opts.limit ?? 50;
    const maxPages = opts.maxPages ?? 100;
    const concurrency = normalizeThreadConcurrency(opts.concurrency);
    const targetGroups = normalizeTargetMidGroups(opts.targetMidGroups);
    const mboxa = opts.mboxa || "";
    const map = new Map();
    const seenBareMids = new Set();
    const details = [];
    const diagnostics = {
      foldersScanned: fids.length,
      threadEntries: 0,
      expanded: 0,
      expandFailures: [],
      missingThreadIds: [],
      missingHmid: [],
      conflictingMappings: [],
      duplicateMembers: [],
      pages: 0,
    };

    const allTargetsFound = () => targetGroups.length > 0 && targetGroups.every((group) => {
      for (const bare of group) {
        if (seenBareMids.has(bare)) return true;
      }
      return false;
    });

    let stoppedEarly = false;
    for (const fid of fids) {
      if (stoppedEarly) break;
      let start = 0;
      for (let page = 0; page < maxPages; page++) {
        if (stoppedEarly) break;
        signal?.throwIfAborted();
        const threads = await this.listThreads({ fid, start, limit, ...(signal ? { signal } : {}) });
        diagnostics.pages++;
        if (!threads.length) break;
        diagnostics.threadEntries += threads.length;

        const tasks = [];
        for (const thread of threads) {
          const count = Number(thread.threadMessageCount ?? thread.messageCount ?? thread.count ?? 0);
          if (!Number.isFinite(count) || count <= 1) continue;
          const threadId = thread.id || thread.threadId || thread.rootid;
          if (!threadId) {
            tasks.push({ missing: true, entryId: thread.id || null });
            continue;
          }
          tasks.push({ missing: false, thread, threadId });
        }

        for (let i = 0; i < tasks.length; i += concurrency) {
          signal?.throwIfAborted();
          const wave = tasks.slice(i, i + concurrency);
          const outcomes = await Promise.all(wave.map(async (task) => {
            if (task.missing) return task;
            try {
              const members = await this.getThreadMessageInfos(task.threadId, mboxa, signal);
              return { ...task, ok: true, members };
            } catch (error) {
              signal?.throwIfAborted();
              return { ...task, ok: false, error };
            }
          }));
          for (const outcome of outcomes) {
            recordExpandedThreadOutcome({ fid, outcome, map, seenBareMids, details, diagnostics });
          }
          if (allTargetsFound()) {
            stoppedEarly = true;
            break;
          }
        }

        if (stoppedEarly || threads.length < limit) break;
        start += limit;
      }
    }

    return { map, details, diagnostics };
  }

  /**
   * Search messages by keyword. Returns array of mid strings.
   * @param {string} query - Search query
   * @param {object} [opts]
   * @param {number} [opts.fid=1] - Folder ID
   * @param {number} [opts.limit=20] - Max results
   * @returns {Promise<string[]>}
   */
  /**
   * Search Coremail personal address book (PAB) for contacts.
   * Returns ALL PAB contacts (server does not filter by keyword);
   * caller should filter client-side by name/email.
   *
   * @returns {Promise<Array<{name, email}>>} All PAB contacts
   */
  async searchContacts() {
    const data = await this._jsonCall("pab:searchContacts", {
      returnAttrs: ["id", "FN", "EMAIL;PREF"],
      fullPY: true,
    }, "searchContacts");
    if (data.code !== "S_OK" || !Array.isArray(data.var)) return [];
    return data.var
      .filter(c => c["EMAIL;PREF"])
      .map(c => ({ name: c.FN || "", email: c["EMAIL;PREF"] }));
  }

  /**
   * Search the OAB (enterprise address book) by name or email keyword.
   * Uses the contact.jsp endpoint (not /s/json) which supports server-side
   * keyword filtering and returns structured contact data with names.
   *
   * @param {string} keyword - Name (CJK) or email fragment to search
   * @param {object} [opts]
   * @param {number} [opts.limit=100] - Max results
   * @param {boolean} [opts.readOnly=false] - Use the loaded session without auth recovery
   * @returns {Promise<Array<{name, email, mobile, duty, dept, id, type}>>}
   */
  async searchOAB(keyword, opts = {}) {
    const { limit = 100, readOnly = false } = opts;
    // Build form-urlencoded body — this endpoint does NOT accept JSON
    const params = new URLSearchParams();
    params.append("dn", "a");
    params.append("recursive", "true");
    params.append("action", "quickSearch");
    params.append("general", keyword);
    params.append("limit", String(limit));

    // Build URL: the private profile base already includes the Coremail prefix.
    // _jspCall appends "?sid=" only, so we embed func in the query string manually.
    const path = "/XT5/jsp/contact.jsp";
    const buildUrl = () => apiBase() + path + "?sid=" + encodeURIComponent(this.sid) + "&func=oab%3Asearch";
    const buildHeaders = () => ({
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      "Cookie": this.cookieString,
      "Referer": apiBase() + "/XT5/index.jsp?sid=" + encodeURIComponent(this.sid),
    });

    const request = (options) => coremailFetch(buildUrl(), {
      method: "POST", headers: buildHeaders(), body: params.toString(), ...options,
    });
    let data;
    if (readOnly) {
      if (!this.sid || !this.cookieString) throw new SessionExpiredError("searchOAB", 0, "");
      const signal = AbortSignal.timeout(10000);
      // A deadline opts out of auth recovery. Keep redirects manual so a
      // rejected session cannot turn this directory read into a login request.
      data = await this._jsonRequestWithAuthRetry(async () => {
        const response = await request({ signal, redirect: "manual" });
        if (!response.ok && !this._isHttpAuthFailure(response)) {
          void response.body?.cancel().catch(() => {});
          throw new Error("Directory HTTP request failed");
        }
        return response;
      }, "searchOAB", signal);
      if (!Array.isArray(data?.list) || (data.code && data.code !== "S_OK")) {
        throw new Error("Invalid directory response");
      }
    } else {
      let response = await request();
      if (this._isHttpAuthFailure(response)) {
        const session = await this._safeRefresh();
        this.sid = session.sid;
        this.cookieString = session.cookieString;
        this.auth = session.auth;
        await new Promise(r => setTimeout(r, 1000));
        response = await request();
      }
      data = await response.json();
      if (!Array.isArray(data.list)) return [];
    }
    return data.list.map(c => ({
      name: c.true_name || "",
      email: c.email || "",
      mobile: c.mobile_number || "",
      duty: c.duty || "",
      dept: leafOrgUnit(c["@location"]),
      location: c["@location"] || "",
      id: c["@id"] || "",
      type: c["@type"] || "",
    }));
  }

  /**
   * List all members under a specific OAB department node (DN).
   * Uses the JSON API with text/x-json content type (required for returnAttrs).
   * Supports recursive traversal and pagination for bulk-syncing.
   *
   * @param {string} [dn="a"] - Department DN (e.g. "a" for entire org)
   * @param {object} [opts]
   * @param {boolean} [opts.recursive=true] - Include all sub-departments
   * @param {number} [opts.start=0] - Pagination offset
   * @param {number} [opts.limit=500] - Page size (max 500)
   * @returns {Promise<{members: Array, total: number}>}
   */
  async listOABMembers(dn = "a", opts = {}) {
    const { recursive = true, start = 0, limit = 500 } = opts;
    // oab:listEx requires text/x-json (not application/json) for returnAttrs to work
    const buildUrl = () => apiBase() + "/s/json?sid=" + encodeURIComponent(this.sid) + "&func=oab%3AlistEx";
    const body = JSON.stringify({
      dn, recursive,
      returnAttrs: ["@id", "@type", "@location", "true_name", "email", "mobile_number", "duty", "gender"],
      start, limit, defaultReturnMeetingRoom: false,
    });
    const buildHeaders = () => ({
      "Content-Type": "text/x-json",
      "Cookie": this.cookieString,
      "Referer": apiBase() + "/XT5/index.jsp?sid=" + encodeURIComponent(this.sid),
    });

    let resp = await coremailFetch(buildUrl(), { method: "POST", headers: buildHeaders(), body });
    if (resp.status === 302 || resp.status === 401 || resp.status === 403) {
      const session = await this._safeRefresh();
      this.sid = session.sid;
      this.cookieString = session.cookieString;
      this.auth = session.auth;
      await new Promise(r => setTimeout(r, 1000));
      resp = await coremailFetch(buildUrl(), { method: "POST", headers: buildHeaders(), body });
    }
    const data = await resp.json();
    if (data.code !== "S_OK" || !Array.isArray(data.var)) return { members: [], total: 0 };
    const members = data.var
      .filter(c => c["@type"] === "U" && c.email)
      .map(c => ({
        name: c.true_name || "",
        email: c.email || "",
        mobile: c.mobile_number || "",
        duty: c.duty || "",
        dept: leafOrgUnit(c["@location"]),
        location: c["@location"] || "",
        id: c["@id"] || "",
      }));
    return { members, total: data.total || members.length };
  }

  /**
   * Get the OAB directory tree (department hierarchy).
   * @returns {Promise<object|null>} Directory tree object
   */
  async getOABDirectories() {
    const data = await this._jsonCall("oab:getDirectories", {
      attrIds: ["email"],
    }, "getOABDirectories");
    if (data.code !== "S_OK") return null;
    return data.var;
  }

  async searchMessages(query, opts = {}) {
    const { fid = 1, limit = 20 } = opts;
    const data = await this._jsonCall("mbox:searchMessages", {
      fid, query, limit, mode: "count", order: "receivedDate", desc: true,
    }, "searchMessages(" + query.slice(0, 20) + ")");
    if (data.code !== "S_OK") {
      throw new Error("searchMessages failed: " + data.code);
    }
    return (data.var || []).map(e => e.id || e);
  }

  /**
   * Get a map of mid → thread root mid for all threads in a folder.
   * @param {object} opts
   * @param {number} [opts.fid=1] - Folder ID
   * @returns {Promise<Map<string, string>>}
   */
  async getThreadMap(opts = {}) {
    const result = await this.getThreadMapDetailed(opts);
    const map = new Map();
    for (const [apiMid, value] of result.map) map.set(apiMid, value.rootHmid);
    return map;
  }

  /** Check if auth token is close to expiry (within N days). */
  isExpiringSoon(days = 5) {
    if (!this.auth?.expires) return true;
    return (this.auth.expires - Date.now()) < days * 86400000;
  }
}

/**
 * Parse the filename out of a Content-Disposition header.
 *
 * Coremail (zh_CN) emits GBK-encoded filenames in plain `filename="..."`
 * (and sometimes `filename*=UTF-8''...` whose payload is GBK bytes
 * URL-encoded). The HTTP layer decodes header bytes as latin1, so the raw
 * string carries U+0080..U+00FF for every GBK byte — the mojibake signature
 * (`AI+ÍâºôÖÜ±¨...`). When that signature is present we round-trip
 * latin1 -> GBK via TextDecoder (Node ships full-ICU), which restores the
 * original name. RFC 2047 encoded-words (`=?GBK?B?...`) honor their charset
 * instead of assuming UTF-8. Properly-decoded names (pure ASCII or already
 * UTF-8) never match the latin1 signature and pass through untouched.
 *
 * @param {string} cd - raw content-disposition header value
 * @returns {string} decoded filename (fallback "attachment")
 */
export function parseContentDispositionFilename(cd) {
  let filename = "attachment";
  const fnUtf8 = cd.match(/filename\*?=(?:UTF-8''|=\?UTF-8\?B\?)([^";\s]+)/i);
  const fnLatin = cd.match(/filename="([^"]+)"/);
  if (fnUtf8) {
    try { filename = decodeURIComponent(fnUtf8[1]); } catch { filename = fnUtf8[1]; }
  } else if (fnLatin) {
    filename = fnLatin[1];
    if (filename.includes("=?")) {
      try {
        filename = filename.replace(/=\?([^?]+)\?([BQ])\?([^?]+)\?=/gi, (_, charset, enc, payload) => {
          const decodeBytes = (buf) => {
            const normalized = charset.toLowerCase().replace(/[^a-z0-9-]/g, "");
            try {
              if (["gbk", "gb2312", "gb18030"].includes(normalized)) return new TextDecoder("gbk").decode(buf);
            } catch { /* fall through to utf-8 */ }
            return buf.toString("utf-8");
          };
          if (enc.toUpperCase() === "B") return decodeBytes(Buffer.from(payload, "base64"));
          return decodeURIComponent(payload.replace(/_/g, " "));
        });
      } catch { /* keep mojibake; decodeGbFilename may still recover it */ }
    }
  }
  return decodeGbFilename(filename);
}

/**
 * Recover GBK filenames that the HTTP layer latin1-decoded.
 * Only latin1-high-byte strings (the GBK-as-latin1 signature) are retried;
 * lossy round-trips (U+FFFD introduced) are rejected.
 */
function decodeGbFilename(value) {
  if (typeof value !== "string" || !/[\u0080-\u00ff]/.test(value)) return value;
  try {
    const decoded = new TextDecoder("gbk").decode(Buffer.from(value, "latin1"));
    if (!decoded.includes("\uFFFD")) return decoded;
  } catch { /* keep original */ }
  return value;
}

/**
 * Record one expanded thread outcome into the aggregate thread map and diagnostics.
 */
function recordExpandedThreadOutcome({ fid, outcome, map, seenBareMids, details, diagnostics }) {
  if (outcome.missing) {
    diagnostics.missingThreadIds.push({ fid, entryId: outcome.entryId });
    return;
  }
  const { thread, threadId } = outcome;
  if (!outcome.ok) {
    diagnostics.expandFailures.push({
      fid,
      threadId: String(threadId),
      error: String(outcome.error?.message || outcome.error).slice(0, 300),
    });
    details.push({ fid, threadId: String(threadId), failed: true, members: [] });
    return;
  }
  diagnostics.expanded++;
  const members = outcome.members;
  if (!Array.isArray(members) || members.length < 2) {
    details.push({ fid, threadId: String(threadId), failed: false, members: [] });
    return;
  }

  const memberByApiMid = new Map();
  for (const member of members) {
    const apiMid = String(member.id || member.mid || member.api_mid || "").trim();
    if (!apiMid) continue;
    if (memberByApiMid.has(apiMid)) {
      diagnostics.duplicateMembers.push({ fid, threadId: String(threadId), apiMid });
      continue;
    }
    memberByApiMid.set(apiMid, member);
  }
  const uniqueMembers = [...memberByApiMid.entries()];
  const rootMember = (thread.rootid && memberByApiMid.get(String(thread.rootid)))
    || memberByApiMid.get(String(thread.id || ""))
    || uniqueMembers[0]?.[1];
  const rootHmid = normalizeHmid(rootMember?.hmid || rootMember?.messageId || rootMember?.message_id);
  if (!rootHmid) {
    diagnostics.missingHmid.push({
      fid,
      threadId: String(threadId),
      memberCount: uniqueMembers.length,
    });
    details.push({ fid, threadId: String(threadId), failed: true, members: uniqueMembers.map(([id]) => id) });
    return;
  }
  const rootApiMid = String(rootMember?.id || rootMember?.mid || rootMember?.api_mid || "").trim() || null;
  details.push({
    fid,
    threadId: String(threadId),
    rootApiMid,
    rootHmid,
    members: uniqueMembers.map(([apiMid, member]) => ({
      apiMid,
      hmid: normalizeHmid(member.hmid || member.messageId || member.message_id),
      fid: member.fid ?? fid,
    })),
  });

  for (const [apiMid] of uniqueMembers) {
    const prior = map.get(apiMid);
    if (prior && (prior.rootHmid !== rootHmid || prior.rootApiMid !== rootApiMid)) {
      diagnostics.conflictingMappings.push({
        apiMid,
        roots: [prior.rootHmid, rootHmid],
        threadIds: [prior.threadId, String(threadId)],
      });
      continue;
    }
    map.set(apiMid, { rootHmid, rootApiMid, threadId: String(threadId) });
    seenBareMids.add(stripMidPrefix(apiMid));
  }
}

const MAX_EML_HEADER_BYTES = 256 * 1024;
const EML_HEADER_BOUNDARY_PATTERN = /\r?\n\r?\n/;

/**
 * Stream raw .eml bytes only until the header/body blank line so large base64
 * attachment bodies are never transferred when reading RFC headers.
 */
async function readEmlHeaderSection(resp, controller, maxBytes = MAX_EML_HEADER_BYTES) {
  if (typeof resp.body?.getReader !== "function") {
    const text = await resp.text();
    const match = EML_HEADER_BOUNDARY_PATTERN.exec(text);
    return match ? text.slice(0, match.index) : text;
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let accumulated = "";
  let totalBytes = 0;
  let headerSection = null;
  let stoppedEarly = false;
  let hitByteCap = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += typeof value === "string" ? value.length : (value?.byteLength || value?.length || 0);
      accumulated += typeof value === "string" ? value : decoder.decode(value, { stream: true });
      const match = EML_HEADER_BOUNDARY_PATTERN.exec(accumulated);
      if (match) {
        headerSection = accumulated.slice(0, match.index);
        stoppedEarly = true;
        break;
      }
      if (totalBytes >= maxBytes) {
        stoppedEarly = true;
        hitByteCap = true;
        break;
      }
    }
    if (!stoppedEarly || hitByteCap) {
      accumulated += decoder.decode();
    }
  } finally {
    if (stoppedEarly) {
      // Abort the HTTP request first so reader.cancel() does not wait for a slow server FIN.
      try { controller?.abort(); } catch { /* ignore */ }
      await reader.cancel().catch(() => {});
    }
    try { reader.releaseLock(); } catch { /* already released or canceled */ }
  }

  if (headerSection !== null) return headerSection;
  const match = EML_HEADER_BOUNDARY_PATTERN.exec(accumulated);
  return match ? accumulated.slice(0, match.index) : accumulated;
}

function stripMidPrefix(value) {
  return String(value || "").trim().replace(/^\d+:/, "");
}

function normalizeThreadConcurrency(value) {
  const numeric = Number(value ?? 8);
  if (!Number.isFinite(numeric) || numeric < 1) return 8;
  return Math.min(16, Math.trunc(numeric));
}

function normalizeTargetMidGroups(groups) {
  if (!Array.isArray(groups) || groups.length === 0) return [];
  const normalized = [];
  for (const group of groups) {
    const items = Array.isArray(group) ? group : [group];
    const bareSet = new Set(items.map(stripMidPrefix).filter(Boolean));
    if (bareSet.size > 0) normalized.push(bareSet);
  }
  return normalized;
}
