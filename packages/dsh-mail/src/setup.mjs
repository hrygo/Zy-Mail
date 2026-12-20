/**
 * The setup state machine behind the mail entry and its routes.
 *
* This module does not install DSH plugins, read credentials, or start a
* browser. It only answers two questions: what is missing, and what is the one
* next action the user can take. Payload installation is deliberately gated on
* a confirmed configuration and login: an unauthenticated service must never
* be started as a side effect of opening a panel.
 */
import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";

import { abortable } from "./abortable.mjs";
import { discoverStandaloneAttach, readStandaloneControlChannel } from "./coexistence-attach.mjs";
import { desktopIpcClientFor } from "./desktop-ipc.mjs";
import {
  NATIVE_APP_DOWNLOAD_URL,
  deepLinkDraftApprove,
  deepLinkLogin,
  deepLinkMail,
  deepLinkOpen,
  deepLinkView,
} from "./native-app.mjs";
import { validateLoopbackUrl } from "./url.mjs";

const DOCTOR_TTL_MS = 10_000;
const DOCTOR_TIMEOUT_MS = 10_000;
const QUERY_TIMEOUT_MS = 8_000;
const CONFIGURE_TIMEOUT_MS = 30_000;
/** Allow the CLI's 15-minute download, 5-minute sign-in and cleanup budgets. */
const LOGIN_TIMEOUT_MS = 23 * 60_000;
const INSTALL_TIMEOUT_MS = 300_000;
const MARKETPLACE_TIMEOUT_MS = 720_000;
const MARKETPLACE_PENDING_TIMEOUT_MS = 8_000;
const START_TIMEOUT_MS = 180_000;

const NAME_MAX_LENGTH = 120;
const EMAIL_MAX_LENGTH = 254;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;
const CANDIDATE_ID = /^[a-f0-9]{64}$/u;
const MIGRATION_JOB_ID = /^up_[a-f0-9-]{1,64}$/u;
const HANDOFF_ID = /^mh_[0-9TZ-]+_[a-f0-9]{8}_[a-f0-9]{8}$/u;
const STABLE_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
const RECEIPT_CODE = /^[A-Z][A-Z0-9_]{1,79}$/u;
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const DRAFT_ID = /^dr_[A-Za-z0-9_-]{1,120}$/u;
const MAIL_ID = /^[1-9][0-9]{0,17}$/u;
const WORKBENCH_VIEWS = new Set(["today", "mail", "search", "compose", "mail-drafts", "actions", "knowledge-workbench"]);
const FALLBACK_NATIVE_APP = Object.freeze({
  state: "unknown", installed: false, running: false, holder: null, platform_supported: false,
  download_url: NATIVE_APP_DOWNLOAD_URL, install_guide_url: null,
});

/**
 * Only the two identity fields the panel owns. Nothing secret and nothing
 * path-like is accepted here: `configure --stdin-json` writes non-secret TOML
 * and rejects unknown fields, so the panel cannot widen its own capability.
 */
function normalizeIdentity({ name, email } = {}) {
  if (typeof name !== "string" || typeof email !== "string") return null;
  const cleanName = name.trim();
  const cleanEmail = email.trim();
  if (cleanName === "" || cleanName.length > NAME_MAX_LENGTH || CONTROL_CHARACTERS.test(cleanName)) return null;
  if (cleanEmail === "" || cleanEmail.length > EMAIL_MAX_LENGTH || CONTROL_CHARACTERS.test(cleanEmail)) return null;
  if (!EMAIL_SHAPE.test(cleanEmail)) return null;
  return { name: cleanName, email: cleanEmail };
}

const RUNTIME_STATES = new Set(["ready", "setup_required", "invalid", "unknown"]);
const WEBUI_STATES = new Set(["running", "degraded", "stopped", "not_installed", "unknown", "invalid"]);
const INVALID_RUNTIME_CODES = new Set(["VERSION_MISMATCH", "SETUP_INVALID", "NODE_VERSION", "NODE_UNAVAILABLE"]);

function result(state, code, message, extra = {}) {
  return { state, code, message, ...extra };
}

function error(code, message, extra = {}) {
  return result("error", code, message, extra);
}

function quoteArg(value, platform) {
  if (platform === "win32") return `"${String(value).replaceAll('"', '""')}"`;
  return `'${String(value).replaceAll("'", `'"'"'`)}'`;
}

function normalizeState(value, allowed) {
  return allowed.has(value) ? value : "unknown";
}

function statusOf(check) {
  return String(check?.status ?? "unknown");
}

function mapConfiguration(checks) {
  const file = checks.find((check) => check?.id === "configuration.file");
  const identity = checks.find((check) => check?.id === "configuration.identity");
  // Both checks are part of the configuration contract. A doctor that only
  // reports one of them has not observed enough to declare setup complete.
  if (!file || !identity) return "unknown";
  const selected = [file, identity];
  if (selected.some((check) => ["needs_action", "failed"].includes(statusOf(check)))) return "required";
  if (selected.every((check) => statusOf(check) === "healthy")) return "ready";
  return "unknown";
}

function mapSession(checks) {
  const check = checks.find((item) => item?.id === "session.file");
  if (!check) return "unknown";
  switch (statusOf(check)) {
    case "healthy": return "ready";
    case "needs_action":
    case "failed":
    case "unknown": return "login_required";
    case "stale": return "stale";
    default: return "unknown";
  }
}

function runtimeView(snapshot) {
  const raw = snapshot?.runtime ?? {};
  let state = normalizeState(raw.state, RUNTIME_STATES);
  if (INVALID_RUNTIME_CODES.has(String(raw.code ?? ""))) state = "invalid";
  return {
    state,
    version: typeof raw.product_version === "string" ? raw.product_version : null,
    code: typeof raw.code === "string" ? raw.code : null,
    // On a locked-version failure the loaded plugin and the on-disk product
    // differ: the panel has to show both instead of one opaque message.
    running_version: typeof raw.expected_version === "string" ? raw.expected_version : null,
    disk_version: typeof raw.product_version === "string" ? raw.product_version : null,
  };
}

/**
 * Project the native-app observation onto the 1.x `webui` workbench shape the
 * full panel already understands. The WebUI is no longer a background service:
 * "running" means the native app exposed its loopback API, and "stopped" means
 * the app is installed but not running yet (a deep link launch can start it).
 */
function webuiFromNative(native, attached) {
  if (attached && attached.attached === true && typeof attached.origin === "string") {
    const checked = validateLoopbackUrl(attached.origin);
    if (checked.ok) return { state: "running", url: checked.href, attached_standalone: true };
    return { state: "invalid", url: null };
  }
  if (native?.state === "installed") return { state: "stopped", url: null };
  if (native?.state === "missing") return { state: "not_installed", url: null };
  return { state: "unknown", url: null };
}

/**
 * @param {object} options
 * @param {object} options.runner - Host CLI runner with `runAgentJson(argv, options)`.
 * @param {object} options.status - status service with `snapshot()` and `invalidate()`.
 * @param {Function} options.resolveProduct - returns the current launch result.
 * @param {Function} [options.getRegistry] - optional internal npm registry.
 * @param {Function} [options.getOfflinePackage] - optional absolute path to an
 *   embedded, prebuilt offline runtime bundle; takes priority over the registry.
 * @param {string|Function} [options.guideUrl] - absolute URL, or a getter for it.
 */
export function createSetupService({
  runner,
  resolveProduct,
  loginRunner = runner,
  marketRunner = runner,
  resolveMarketProduct = resolveProduct,
  offlineRunner,
  resolveOfflineProduct,
  status,
  getRegistry = async () => null,
  getOfflinePackage = async () => null,
  requireOfflinePackage = false,
  guideUrl = null,
  wrapperPath = null,
  platform = process.platform,
  home = process.env.HOME || process.env.USERPROFILE,
  env = process.env,
  now = Date.now,
  discoverStandalone = discoverStandaloneAttach,
  nativeApp = null,
  readChannel = readStandaloneControlChannel,
  ipcClientFor = desktopIpcClientFor,
  openDeepLink = null,
} = {}) {
  if (!runner || typeof runner.runAgentJson !== "function") throw new TypeError("setup.runner is required");
  if (!status || typeof status.snapshot !== "function") throw new TypeError("setup.status is required");

  const doctorCache = { at: 0, value: null };
  let doctorInflight = null;
  let doctorGeneration = 0;
  let pendingAction = null;

  function runAction(kind, run) {
    if (pendingAction !== null) {
      if (pendingAction.kind === kind && kind !== "identity") return pendingAction.promise;
      return Promise.resolve(error("EMAIL_SETUP_BUSY", "another setup action is in progress"));
    }
    const promise = run().finally(() => { pendingAction = null; });
    pendingAction = { kind, promise };
    return promise;
  }

  function guideLink() {
    let value = guideUrl;
    try {
      if (typeof value === "function") value = value();
    } catch {
      return null;
    }
    return typeof value === "string" && value !== "" ? value : null;
  }

  function clearCache() {
    // Invalidate both the TTL cache and any probe that started before the
    // identity/login/service change. Its late answer must not re-enter either.
    doctorGeneration += 1;
    doctorCache.at = 0;
    doctorCache.value = null;
    doctorInflight = null;
  }

  function absoluteCommand(action) {
    try {
      const resolved = resolveProduct?.();
      if (resolved?.ok && resolved.executable && resolved.product?.cliPath) {
        return [
          quoteArg(resolved.executable, platform),
          quoteArg(resolved.product.cliPath, platform),
          action,
        ].join(" ");
      }
    } catch {
      // Fall through to the wrapper, if one was actually written.
    }
    if (typeof wrapperPath === "string" && wrapperPath !== "" && existsSync(wrapperPath)) {
      return `${quoteArg(wrapperPath, platform)} ${action}`;
    }
    return null;
  }

  async function readDoctor({ signal, fresh = false } = {}) {
    if (!fresh && doctorCache.value !== null && now() - doctorCache.at < DOCTOR_TTL_MS) {
      return abortable(Promise.resolve(doctorCache.value), signal);
    }
    if (!fresh && doctorInflight !== null) return abortable(doctorInflight, signal);
    const startedGeneration = doctorGeneration;
    const run = (async () => {
      let value;
      try {
        // The shared probe is bounded by its own timeout. A closing panel must
        // not cancel the doctor call that another caller is awaiting.
        const resultRun = await runner.runAgentJson(["doctor", "--setup-status"], { timeoutMs: DOCTOR_TIMEOUT_MS });
        const receipt = resultRun?.envelope;
        const checks = resultRun?.exitCode === 0 && receipt?.status === "ready" && receipt.code === "SETUP_STATUS_READY"
          && Array.isArray(receipt.data?.checks) ? receipt.data.checks : null;
        value = checks === null ? { configuration: "unknown", session: "unknown" } : {
          configuration: mapConfiguration(checks),
          session: mapSession(checks),
        };
      } catch {
        value = { configuration: "unknown", session: "unknown" };
      }
      // Failed or incomplete observations are retried on the next poll rather
      // than being served as a 10-second "not configured" answer.
      if (startedGeneration === doctorGeneration
          && value.configuration !== "unknown" && value.session !== "unknown") {
        doctorCache.at = now();
        doctorCache.value = value;
      }
      return value;
    })().finally(() => {
      if (doctorInflight === run) doctorInflight = null;
    });
    if (!fresh) doctorInflight = run;
    return abortable(run, signal);
  }

  async function readConfigurationAndSession(snapshot, signal, fresh) {
    const remote = String(snapshot?.remote_session?.state ?? "unknown");
    const doctor = await readDoctor({ signal, fresh });
    const session = ["ready", "login_required", "stale"].includes(remote) ? remote : doctor.session;
    return { configuration: doctor.configuration, session };
  }

  /**
   * The one next step. `action` is what the panel executes; `command` and
   * `absolute_command` are retained only for the diagnostics fold-out. Keeping
   * them out of the primary path is what removes the copy-to-terminal handoff.
   */
  function nextAction({ runtime, configuration, session, webui, pending, nativeApp: app }) {
    if (pending?.migration_handoff) return { code: "MIGRATION", action: "review_migration", command: null, absolute_command: null };
    if (pending?.upstream_code === "UPDATE_MIGRATION_HANDOFF" || pending?.upstream_code === "UPDATE_MIGRATION_HANDOFF_UNVERIFIED") {
      return { code: "MIGRATION_UNVERIFIED", action: "retry", command: null, absolute_command: null };
    }
    if (webui.attached_standalone === true && webui.state === "running") {
      return { code: "OPEN", action: "open", command: null, absolute_command: null };
    }
    if (runtime.state !== "ready") {
      if (pending?.candidate_id || packagedUpgrade(runtime)) {
        return { code: "SETUP", action: "prepare", command: null, absolute_command: null };
      }
      if (runtime.code === "NODE_UNAVAILABLE") {
        return { code: "NODE_UNAVAILABLE", action: "upgrade_host", command: null, absolute_command: null };
      }
      return { code: "RETRY", action: "retry", command: null, absolute_command: null };
    }
    // No native app means the panel shows download/installation guidance; it
    // never installs or starts anything on its own.
    if (webui.state === "not_installed") {
      return {
        code: "INSTALL_APP", action: "install_guide",
        download_url: app?.download_url ?? NATIVE_APP_DOWNLOAD_URL,
        install_guide_url: app?.install_guide_url ?? guideLink(),
        command: null, absolute_command: null,
      };
    }
    if (configuration === "unknown" || session === "unknown") {
      return { code: "RETRY", action: "retry", command: null, absolute_command: null };
    }
    if (configuration === "required") {
      return {
        code: "ONBOARD", action: "identity_form", fields: ["name", "email"],
        command: "zy-mail onboard", absolute_command: absoluteCommand("onboard"),
      };
    }
    if (session !== "ready") {
      return {
        code: "LOGIN", action: "native_login",
        command: null, absolute_command: null,
      };
    }
    if (pending && !pending.candidate_id) return { code: "RETRY", action: "retry", command: null, absolute_command: null };
    if (pending?.candidate_id || ["stopped", "degraded"].includes(webui.state)) {
      return { code: "SETUP", action: "prepare", command: null, absolute_command: null };
    }
    if (webui.state === "running") return { code: "OPEN", action: "open", command: null, absolute_command: null };
    return { code: "RETRY", action: "retry", command: null, absolute_command: null };
  }

  async function readNotifications(webuiUrl, signal, localApiToken = null) {
    if (!webuiUrl) return null;
    try {
      const base = new URL(webuiUrl);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error("timeout")), QUERY_TIMEOUT_MS);
      const forward = () => controller.abort(signal?.reason ?? new Error("aborted"));
      if (signal?.aborted) forward();
      else signal?.addEventListener("abort", forward, { once: true });
      const headers = {
        accept: "application/json",
        ...(typeof localApiToken === "string" && localApiToken ? { "x-coremail-local-token": localApiToken } : {}),
      };
      try {
        const [dashRes, sumRes] = await Promise.all([
          fetch(new URL("/api/dashboard", base).href, {
            redirect: "error",
            cache: "no-store",
            signal: controller.signal,
            headers,
          }).catch(() => null),
          fetch(new URL("/api/today/work-summary", base).href, {
            redirect: "error",
            cache: "no-store",
            signal: controller.signal,
            headers,
          }).catch(() => null),
        ]);
        let unread = null;
        let priorityMail = null;
        let drafts = null;
        let approvedDrafts = null;
        let actions = null;
        let hasData = false;

        if (dashRes && dashRes.ok) {
          const dash = await dashRes.json().catch(() => null);
          if (dash && typeof dash === "object") {
            hasData = true;
            unread = Number.isInteger(dash.unreadTotal) ? Math.max(0, dash.unreadTotal) : null;
            priorityMail = Number.isInteger(dash.priorityMail) ? Math.max(0, dash.priorityMail) : null;
            drafts = Number.isInteger(dash.awaitingDraftsCount) ? Math.max(0, dash.awaitingDraftsCount) : null;
            approvedDrafts = Number.isInteger(dash.approvedDraftsCount) ? Math.max(0, dash.approvedDraftsCount) : null;
          }
        }
        if (sumRes && sumRes.ok) {
          const sum = await sumRes.json().catch(() => null);
          if (sum && typeof sum === "object") {
            hasData = true;
            actions = Number.isInteger(sum.pending_actions_total) ? Math.max(0, sum.pending_actions_total) : null;
          }
        }
        if (!hasData) return null;
        return {
          mail: unread,
          priority_mail: priorityMail,
          action: actions,
          draft: drafts,
          approved_draft: approvedDrafts,
        };
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", forward);
      }
    } catch {
      return null;
    }
  }

  function sanitizeCandidateMail(item) {
    const id = Number(item?.id);
    if (!Number.isSafeInteger(id) || id < 1) return null;
    const level = ["P0", "P1", "P2"].includes(item?.level) ? item.level : null;
    const rawSubject = String(item?.subject ?? "").replace(/\s+/gu, " ").trim();
    const subject = rawSubject !== "" ? rawSubject.slice(0, 72) : "（无主题）";
    const rawFromName = String(item?.from_name ?? "").replace(/[<>"]/gu, "").trim();
    const rawFromLocal = String(item?.from_addr ?? "").split("@")[0].replace(/[<>"]/gu, "").trim();
    const sender = (rawFromName || rawFromLocal || "未知发件人").slice(0, 28);
    const unread = item?.is_read === 0 || item?.is_read === false;
    const rawApiMid = typeof item?.api_mid === "string" ? item.api_mid.trim() : "";
    const api_mid = /^[A-Za-z0-9@._:+<>=-]{1,128}$/u.test(rawApiMid) ? rawApiMid : null;
    const hasAttachment = item?.has_attachment === 1
      || item?.has_attachment === true
      || item?.has_attachments === 1
      || item?.has_attachments === true
      || (Number.isInteger(item?.attachment_count) && item.attachment_count > 0);
    const rawDate = typeof item?.date === "string" ? item.date.trim() : "";
    const date = rawDate !== "" && Number.isFinite(Date.parse(rawDate)) ? rawDate : null;
    const pendingActions = Number.isInteger(item?.pending_action_count) && item.pending_action_count > 0
      ? Math.min(item.pending_action_count, 99)
      : 0;
    const out = { id, level, subject, sender, unread };
    if (api_mid) out.api_mid = api_mid;
    if (hasAttachment) out.has_attachment = true;
    if (date) out.date = date;
    if (pendingActions > 0) out.pending_actions = pendingActions;
    return out;
  }

  async function readRecentMails(webuiUrl, signal, query = "", localApiToken = null) {
    if (!webuiUrl) return [];
    try {
      const base = new URL(webuiUrl);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error("timeout")), QUERY_TIMEOUT_MS);
      const forward = () => controller.abort(signal?.reason ?? new Error("aborted"));
      if (signal?.aborted) forward();
      else signal?.addEventListener("abort", forward, { once: true });
      const headers = {
        accept: "application/json",
        ...(typeof localApiToken === "string" && localApiToken ? { "x-coremail-local-token": localApiToken } : {}),
      };
      try {
        const trimmedQuery = typeof query === "string" ? query.trim().slice(0, 80) : "";
        if (trimmedQuery !== "") {
          const idMatch = /^#?(\d+)$/u.exec(trimmedQuery);
          const modeParam = /\s/u.test(trimmedQuery) ? "&keyword_mode=all_words" : "";
          const searchUrl = new URL(`/api/emails?keyword=${encodeURIComponent(trimmedQuery)}${modeParam}&limit=8`, base).href;
          const [idRes, searchRes] = await Promise.all([
            idMatch
              ? fetch(new URL(`/api/emails/${idMatch[1]}`, base).href, {
                  redirect: "error",
                  cache: "no-store",
                  signal: controller.signal,
                  headers,
                }).catch(() => null)
              : Promise.resolve(null),
            fetch(searchUrl, {
              redirect: "error",
              cache: "no-store",
              signal: controller.signal,
              headers,
            }).catch(() => null),
          ]);
          const rows = [];
          if (idRes && idRes.ok) {
            const idBody = await idRes.json().catch(() => null);
            if (idBody?.email && typeof idBody.email === "object") {
              const pendingActionCount = Array.isArray(idBody.actions)
                ? idBody.actions.filter((a) => a?.status === "pending").length
                : Number(idBody.email.pending_action_count) || 0;
              rows.push({ ...idBody.email, pending_action_count: pendingActionCount });
            }
          }
          if (searchRes && searchRes.ok) {
            const body = await searchRes.json().catch(() => null);
            if (Array.isArray(body?.results)) rows.push(...body.results);
          }
          const seenSearchIds = new Set();
          const deduped = [];
          for (const item of rows) {
            const cleaned = sanitizeCandidateMail(item);
            if (cleaned && !seenSearchIds.has(cleaned.id)) {
              seenSearchIds.add(cleaned.id);
              deduped.push(cleaned);
            }
          }
          return deduped.slice(0, 8);
        }
        const [openRes, unreadRes] = await Promise.all([
          fetch(new URL("/api/emails?direction=inbound&triage_state=open&sort=attention&limit=8", base).href, {
            redirect: "error",
            cache: "no-store",
            signal: controller.signal,
            headers,
          }).catch(() => null),
          fetch(new URL("/api/emails?direction=inbound&read_status=unread&sort=attention&limit=8", base).href, {
            redirect: "error",
            cache: "no-store",
            signal: controller.signal,
            headers,
          }).catch(() => null),
        ]);
        let openRows = [];
        if (openRes && openRes.ok) {
          const body = await openRes.json().catch(() => null);
          if (Array.isArray(body?.results)) openRows = body.results;
        }
        let unreadRows = [];
        if (unreadRes && unreadRes.ok) {
          const body = await unreadRes.json().catch(() => null);
          if (Array.isArray(body?.results)) {
            unreadRows = body.results.filter((r) => !["handled", "snoozed", "spam"].includes(r?.triage_state));
          }
        }
        const seenIds = new Set();
        const merged = [];
        for (const row of [...openRows, ...unreadRows]) {
          const id = Number(row?.id);
          if (Number.isSafeInteger(id) && id > 0 && !seenIds.has(id)) {
            seenIds.add(id);
            merged.push(row);
          }
        }
        const levelWeight = (lvl) => (lvl === "P0" ? 3 : lvl === "P1" ? 2 : lvl === "P2" ? 1 : 0);
        merged.sort((a, b) => {
          const lw = levelWeight(b?.level) - levelWeight(a?.level);
          if (lw !== 0) return lw;
          const ua = (a?.is_read === 0 || a?.is_read === false) ? 1 : 0;
          const ub = (b?.is_read === 0 || b?.is_read === false) ? 1 : 0;
          if (ub !== ua) return ub - ua;
          const pa = Number(a?.pending_action_count) || 0;
          const pb = Number(b?.pending_action_count) || 0;
          if (pb !== pa) return pb - pa;
          const ta = Date.parse(String(a?.date ?? ""));
          const tb = Date.parse(String(b?.date ?? ""));
          if (Number.isFinite(ta) && Number.isFinite(tb) && tb !== ta) return tb - ta;
          return 0;
        });
        let rows = merged;
        if (rows.length === 0) {
          const fallbackUrl = new URL("/api/emails?direction=inbound&sort=attention&limit=8", base).href;
          const fbRes = await fetch(fallbackUrl, {
            redirect: "error",
            cache: "no-store",
            signal: controller.signal,
            headers,
          }).catch(() => null);
          if (fbRes && fbRes.ok) {
            const fbBody = await fbRes.json().catch(() => null);
            if (Array.isArray(fbBody?.results)) rows = fbBody.results;
          }
        }
        return rows.map(sanitizeCandidateMail).filter(Boolean).slice(0, 8);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", forward);
      }
    } catch {
      return [];
    }
  }

  async function state({ signal, fresh = false, query = "" } = {}, marketplace) {
    if (fresh) {
      status.invalidate?.();
      clearCache();
    }
    let snapshot = null;
    try {
      snapshot = await status.snapshot({ signal });
    } catch {
      snapshot = null;
    }
    const runtime = runtimeView(snapshot);
    let attachedStandalone = await Promise.resolve().then(() => discoverStandalone({ env })).catch(() => null);
    if (!(attachedStandalone && attachedStandalone.attached === true && typeof attachedStandalone.origin === "string")) {
      attachedStandalone = null;
    }
    let nativeView = snapshot && snapshot.native_app && typeof snapshot.native_app === "object"
      ? snapshot.native_app : null;
    if (nativeView === null && nativeApp && typeof nativeApp.probe === "function") {
      try { nativeView = await nativeApp.probe({ signal }); } catch { nativeView = null; }
    }
    nativeView = { ...FALLBACK_NATIVE_APP, ...(nativeView ?? {}) };
    const webui = webuiFromNative(nativeView, attachedStandalone);
    // A runtime that cannot be resolved makes every later probe meaningless:
    // do not ask doctor or expose a configuration/login command the subsequent
    // setup could not execute.
    const { configuration, session } = runtime.state === "ready"
      ? await readConfigurationAndSession(snapshot, signal, fresh)
      : { configuration: "unknown", session: "unknown" };
    const delivery = marketplace !== undefined ? marketplace
      : requireOfflinePackage ? offlineMarketplace()
        : webui.state === "running" || packagedUpgrade(runtime) ? await onlineMarketplace() : null;
    const pending = delivery ? await readMarketplacePending(delivery, signal) : null;
    const action = nextAction({ runtime, configuration, session, webui, pending, nativeApp: nativeView });
    const localApiToken = attachedStandalone?.localApiToken ?? null;
    const [notifications, recentMails] = webui.state === "running"
      ? await Promise.all([
          readNotifications(webui.url, signal, localApiToken),
          readRecentMails(webui.url, signal, query, localApiToken),
        ])
      : [null, []];
    // The Skill winner and Agent command environment are separate observations.
    const agent = snapshot ? {
      config_issues: Array.isArray(snapshot.configuration_issues) ? snapshot.configuration_issues : [],
      skill_effective: snapshot.skill?.effective ?? null,
      skill_shadowed: snapshot.skill?.shadowed ?? false,
      skill_in_sync: snapshot.skill?.in_sync ?? null,
      cli: snapshot.agent_cli ?? { state: "unverified", host_path: "unknown" },
    } : null;
    return {
      schema_version: 1,
      observed_at: new Date(now()).toISOString(),
      runtime,
      configuration: { state: configuration },
      session: { state: session },
      webui,
      native_app: nativeView,
      download_url: nativeView.download_url ?? NATIVE_APP_DOWNLOAD_URL,
      agent,
      notifications,
      recent_mails: recentMails,
      guide_url: guideLink(),
      next_action: action,
      ...(pending && { pending_install: pending }),
    };
  }

  function actionResult(code, state, message, extra = {}) {
    const command = code === "ONBOARD" ? "zy-mail onboard" : null;
    return result(state, `EMAIL_${code}_REQUIRED`, message, {
      command,
      absolute_command: command === null ? null : absoluteCommand("onboard"),
      ...extra,
    });
  }

  /**
   * Panel-first onboarding: write name/email through the CLI's non-secret
   * `configure --stdin-json` channel. No credentials, paths, URLs or arbitrary
   * fields cross this boundary, and the CLI re-validates the same document.
   */
  async function runApplyIdentity({ name, email, signal } = {}) {
    const identity = normalizeIdentity({ name, email });
    if (identity === null) {
      return error("EMAIL_IDENTITY_INVALID", "a valid name and email address are required");
    }
    let current;
    try {
      current = await state({ signal, fresh: true });
    } catch {
      return error("EMAIL_STATE_FAILED", "could not read the current setup state");
    }
    if (current.runtime.state !== "ready") {
      return error("EMAIL_RUNTIME_INVALID", current.runtime.code === "NODE_UNAVAILABLE"
        ? "the DSH host did not provide a usable Node"
        : "the Zy-Mail runtime is not usable; repair it first");
    }
    if (current.configuration.state === "unknown") {
      return error("EMAIL_STATE_UNKNOWN", "identity configuration could not be checked");
    }
    if (current.configuration.state === "ready") {
      return error("EMAIL_IDENTITY_ALREADY_CONFIGURED", "Zy-Mail already has an identity");
    }
    let run;
    try {
      run = await runner.runAgentJson(["configure", "--stdin-json"], {
        signal,
        timeoutMs: CONFIGURE_TIMEOUT_MS,
        stdinText: JSON.stringify(identity),
      });
    } catch {
      return error("EMAIL_IDENTITY_FAILED", "could not write the identity configuration");
    }
    const code = String(run?.envelope?.code ?? "");
    if (run?.exitCode !== 0 || run.envelope?.status !== "ready" || code !== "CONFIGURED") {
      return error("EMAIL_IDENTITY_FAILED", "the identity configuration was not accepted", {
        upstream_code: code || null,
      });
    }
    status.invalidate?.();
    clearCache();
    return result("ready", "EMAIL_IDENTITY_SAVED", "Identity saved", { next_action: "LOGIN" });
  }

  /**
   * Panel-first login: the CLI opens a headed browser and the user types the
   * password and 2FA there. The plugin never sees either, never supplies a
   * password, and never inherits the terminal's stdin for a "done" prompt.
   */
  /**
   * Panel-first login: the CLI's native-app handoff opens the protected login
   * screen in the Zy-Mail native App. When the App is running and exposes its
   * AuthBroker the CLI completes the flow directly; otherwise it returns the
   * fixed zy-mail://auth/login link, which this host opens for the user. No
   * browser workbench or Playwright sign-in window is ever started here.
   */
  async function runStartLogin({ signal } = {}) {
    let current;
    try {
      current = await state({ signal, fresh: true });
    } catch {
      return error("EMAIL_STATE_FAILED", "could not read the current setup state");
    }
    if (current.runtime.state !== "ready") {
      return error("EMAIL_RUNTIME_INVALID", "the Zy-Mail runtime is not usable; repair it first");
    }
    if (current.configuration.state === "unknown") {
      return error("EMAIL_STATE_UNKNOWN", "identity configuration could not be checked; check again before logging in");
    }
    if (current.configuration.state === "required") {
      return actionResult("ONBOARD", "onboard_required", "Zy-Mail configuration is required");
    }
    if (current.webui.state === "not_installed") {
      return error("EMAIL_APP_NOT_INSTALLED", "Zy-Mail native app is not installed", {
        download_url: current.download_url ?? NATIVE_APP_DOWNLOAD_URL,
        install_guide_url: current.native_app?.install_guide_url ?? guideLink(),
      });
    }
    let run;
    try {
      // --agent-json (added by runAgentJson) selects the native-app handoff /
      // AuthBroker route. No request signal: the app-side login continues after
      // the panel closes.
      run = await loginRunner.runAgentJson(["login"], { timeoutMs: LOGIN_TIMEOUT_MS });
    } catch {
      status.invalidate?.();
      clearCache();
      return error("EMAIL_LOGIN_FAILED", "the native-app login handoff failed");
    }
    status.invalidate?.();
    clearCache();
    const envelope = run?.envelope ?? null;
    const code = String(envelope?.code ?? "");
    if (run?.exitCode === 0 && envelope?.status === "ready" && code === "LOGIN_READY") {
      const after = await state({ signal, fresh: true });
      if (after.session.state === "ready") {
        return result("ready", "EMAIL_LOGIN_READY", "Zy-Mail login is ready", { next_action: "SETUP" });
      }
    }
    if (envelope?.status === "needs_user_action" && code === "LOGIN_IN_NATIVE_APP") {
      const link = typeof envelope.data?.deep_link === "string" ? envelope.data.deep_link : deepLinkLogin();
      if (envelope.data?.via === "desktop-ipc") {
        return result("ready", "EMAIL_LOGIN_HANDOFF", "Continue sign-in in the Zy-Mail native app", {
          next_action: "LOGIN", via: "desktop-ipc", deep_link: link,
        });
      }
      const opener = typeof openDeepLink === "function"
        ? openDeepLink
        : (runner && typeof runner.openDeepLink === "function" ? (url) => runner.openDeepLink(url) : null);
      if (opener === null) {
        return error("EMAIL_DEEP_LINK_UNAVAILABLE", "no deep-link opener is configured", { deep_link: link });
      }
      let opened = null;
      try { opened = await opener(link); } catch { opened = null; }
      if (opened === null || opened === undefined || (typeof opened === "object" && opened.ok === false)) {
        return error("EMAIL_DEEP_LINK_OPEN_FAILED", "could not open the native app for login", { deep_link: link });
      }
      return result("ready", "EMAIL_LOGIN_HANDOFF", "Continue sign-in in the Zy-Mail native app", {
        next_action: "LOGIN", via: "deep-link", deep_link: link,
      });
    }
    if (code === "PROFILE_UNAVAILABLE" || code === "PROFILE_INVALID") {
      return error("EMAIL_PROFILE_UNAVAILABLE", "the organization profile is missing or invalid; use your organization's Zy-Mail package");
    }
    return error("EMAIL_LOGIN_FAILED", "the native-app login did not produce a usable session", {
      upstream_code: code || null,
      session_state: current.session.state,
    });
  }

const PAYLOAD_ERRORS = Object.freeze({
  OFFLINE_PACKAGE_MISSING: ["EMAIL_OFFLINE_BUNDLE_MISSING", "the embedded offline runtime bundle is missing; reinstall the plugin"],
  OFFLINE_PACKAGE_INVALID: ["EMAIL_OFFLINE_BUNDLE_INVALID", "the embedded offline runtime bundle failed verification; reinstall the plugin"],
  OFFLINE_PACKAGE_TOO_LARGE: ["EMAIL_OFFLINE_BUNDLE_INVALID", "the embedded offline runtime bundle exceeds the size limit; reinstall the plugin"],
  OFFLINE_VERSION_MISMATCH: ["EMAIL_OFFLINE_VERSION_MISMATCH", "the offline runtime version does not match this plugin; update the plugin"],
  PAYLOAD_UPGRADE_REQUIRED: ["EMAIL_UPGRADE_REQUIRED", "complete the standard Zy-Mail upgrade before preparing WebUI"],
});

function mapInstallCode(code) {
  if (code === "INSTALL_IN_PROGRESS") return "EMAIL_SETUP_BUSY";
  if (["VERSION_MISMATCH", "SETUP_INVALID", "NODE_VERSION", "NODE_UNAVAILABLE"].includes(code)) return "EMAIL_RUNTIME_INVALID";
  if (Object.hasOwn(PAYLOAD_ERRORS, code)) return PAYLOAD_ERRORS[code][0];
  return "EMAIL_PAYLOAD_FAILED";
}

  function marketplaceEntry(resolved, source, commandRunner) {
    if (resolved?.ok !== true || resolved.rootSource !== source || typeof resolved.product?.root !== "string" ||
        typeof commandRunner?.runNode !== "function") return null;
    const entry = join(resolved.product.root, "src", "update", "marketplace.js");
    return existsSync(entry) ? { entry, commandRunner, version: resolved.product.version, args: [] } : null;
  }

  function marketDelivery() {
    return marketplaceEntry(resolveMarketProduct?.(), "dependency", marketRunner);
  }

  async function onlineMarketplace(marketplace = marketDelivery()) {
    if (!marketplace) return null;
    const registry = await Promise.resolve().then(getRegistry).catch(() => null);
    return { ...marketplace, args: ["--registry", typeof registry === "string" ? registry : ""] };
  }

  function offlineMarketplace() {
    const marketplace = marketplaceEntry(resolveOfflineProduct?.(), "bootstrap", offlineRunner);
    return marketplace ? { ...marketplace, args: ["--offline-install"], offline: true } : null;
  }

  function packagedUpgrade(runtime) {
    if (runtime.code !== "VERSION_MISMATCH" || !runtime.running_version || !runtime.disk_version) return null;
    if (!STABLE_VERSION.test(runtime.running_version) || !STABLE_VERSION.test(runtime.disk_version)) return null;
    const a = runtime.running_version.split(".").map(Number);
    const b = runtime.disk_version.split(".").map(Number);
    if (!a.every(Number.isSafeInteger) || !b.every(Number.isSafeInteger)) return null;
    for (let index = 0; index < 3; index += 1) {
      if (a[index] === b[index]) continue;
      if (!(a[index] > b[index])) return null;
      const market = requireOfflinePackage ? offlineMarketplace() : marketDelivery();
      return market?.version === runtime.running_version ? market : null;
    }
    return null;
  }

  async function runMarketplace(marketplace, extraArgs = [], { signal, timeoutMs = MARKETPLACE_TIMEOUT_MS } = {}) {
    try {
      const run = await marketplace.commandRunner.runNode([marketplace.entry, ...marketplace.args, ...extraArgs], {
        signal, timeoutMs,
      });
      const receipt = JSON.parse(run.stdout);
      if (receipt?.status === "ready" && (run.exitCode !== 0 || receipt.data?.target_version !== marketplace.version ||
          receipt.data?.migration_handoff)) return null;
      return receipt && typeof receipt === "object" ? receipt : null;
    } catch { return null; }
  }

  function marketplaceHandoff(receipt, marketplace) {
    const data = receipt?.data;
    if (data?.target_version !== marketplace.version || typeof data.candidate_id !== "string" ||
        !CANDIDATE_ID.test(data.candidate_id)) return null;
    const candidate = data.candidate_id;
    const setup = typeof data.setup_url === "string" && data.setup_url.endsWith("/setup")
      ? validateLoopbackUrl(data.setup_url.slice(0, -"/setup".length)) : null;
    return {
      candidate_id: candidate,
      ...(setup?.ok && { setup_url: `${setup.href}setup` }),
      ...(data.continue_command === `zy-mail update apply --candidate ${candidate}` && { continue_command: data.continue_command }),
      next_actions: Array.isArray(data.next_actions) ? data.next_actions.slice(0, 12)
        .filter(action => typeof action?.code === "string" && RECEIPT_CODE.test(action.code))
        .map(action => ({ code: action.code, interactive: action.interactive === true })) : [],
    };
  }

  function migrationHandoff(receipt, marketplace) {
    if (receipt?.status !== "needs_user_action" || receipt.code !== "UPDATE_MIGRATION_HANDOFF") return null;
    const data = receipt.data;
    const handoff = data?.migration_handoff;
    const safePath = value => typeof value === "string" && value.length <= 4096 &&
      isAbsolute(value) && normalize(value) === value && !/\p{Cc}/u.test(value);
    if ((!marketplace.offline && !CANDIDATE_ID.test(data?.candidate_id ?? "")) ||
        !MIGRATION_JOB_ID.test(data?.job_id ?? "") || handoff?.status !== "pending" ||
        !HANDOFF_ID.test(handoff.handoff_id ?? "") || data.target_version !== marketplace.version ||
        handoff.target_version !== marketplace.version || !STABLE_VERSION.test(handoff.source_version) ||
        handoff.source_version === marketplace.version || !safePath(handoff.handoff_path) ||
        basename(handoff.handoff_path) !== "handoff.json" || basename(dirname(handoff.handoff_path)) !== handoff.handoff_id ||
        !safePath(handoff.guide_path) || handoff.guide_path !== join(dirname(handoff.handoff_path), "MIGRATION_GUIDE.md") ||
        !Array.isArray(data.next_actions) || !data.next_actions.some(action => action?.code === "HANDOFF_MIGRATION_TO_AGENT")) return null;
    return {
      ...(!marketplace.offline && CANDIDATE_ID.test(data.candidate_id ?? "") && { candidate_id: data.candidate_id }),
      migration_handoff: {
        status: handoff.status, job_id: data.job_id, handoff_id: handoff.handoff_id,
        source_version: handoff.source_version, target_version: handoff.target_version,
        handoff_path: handoff.handoff_path, guide_path: handoff.guide_path,
      },
      next_actions: [{ code: "HANDOFF_MIGRATION_TO_AGENT", interactive: false }],
    };
  }

  function migrationResult(handoff) {
    return result("migration_required", "EMAIL_MIGRATION_REQUIRED",
      "Review the existing migration handoff and use its staged Zy-Mail runtime", handoff);
  }

  async function readMarketplacePending(marketplace, signal) {
    const receipt = marketplace.offline
      ? await runMarketplace({ ...marketplace, args: ["--offline-pending"] }, [], { signal, timeoutMs: MARKETPLACE_PENDING_TIMEOUT_MS })
      : await runMarketplace(marketplace, ["--pending"], { signal, timeoutMs: MARKETPLACE_PENDING_TIMEOUT_MS });
    if (receipt?.status === "ready" && receipt.code === "MARKETPLACE_NO_PENDING_INSTALL") return null;
    const migration = migrationHandoff(receipt, marketplace);
    if (migration) return migration;
    if (receipt?.status === "needs_user_action" && receipt.code === "MARKETPLACE_INSTALL_PENDING") {
      const handoff = marketplaceHandoff(receipt, marketplace);
      if (handoff) return handoff;
    }
    return { upstream_code: typeof receipt?.code === "string" && RECEIPT_CODE.test(receipt.code) ? receipt.code : null };
  }

  async function finishMarketplace(marketplace, offline = false, candidate = null) {
    const receipt = await runMarketplace(marketplace, candidate ? ["--continue", candidate] : []);
    status.invalidate?.();
    clearCache();
    const url = validateLoopbackUrl(receipt?.data?.webui_url);
    const matchingCandidate = candidate === null || receipt?.data?.candidate_id === candidate;
    if (receipt?.status === "ready" && matchingCandidate && url.ok) {
      return result("ready", "EMAIL_READY", "Zy-Mail WebUI is ready", { url: url.href });
    }
    const code = typeof receipt?.code === "string" && RECEIPT_CODE.test(receipt.code) ? receipt.code : null;
    const migration = matchingCandidate ? migrationHandoff(receipt, marketplace) : null;
    if (migration) return migrationResult(migration);
    if (code === "UPDATE_MIGRATION_HANDOFF" || code === "UPDATE_MIGRATION_HANDOFF_UNVERIFIED") {
      return error("EMAIL_MIGRATION_UNVERIFIED", "Review the original migration handoff from its installation entry", { upstream_code: code });
    }
    const handoff = matchingCandidate ? marketplaceHandoff(receipt, marketplace) : null;
    if (receipt?.status === "needs_user_action" && handoff) {
      const actions = handoff.next_actions.map(action => action.code);
      if (actions.includes("CONFIG_REQUIRED") || actions.includes("STORE_CREDENTIALS")) {
        return actionResult("ONBOARD", "onboard_required", "Zy-Mail configuration is required", handoff);
      }
      if (actions.includes("COMPLETE_2FA")) {
        return actionResult("LOGIN", "login_required", "Zy-Mail login is required", handoff);
      }
    }
    return error("EMAIL_UPGRADE_REQUIRED", offline
      ? "Use the same software center delivery to continue the verified offline upgrade"
      : "The marketplace installation did not finish; retry the same version or continue from Workbench",
    { upstream_code: code, ...handoff });
  }

  function appNotInstalled(app) {
    return {
      state: "app_required",
      code: "EMAIL_APP_NOT_INSTALLED",
      message: "Zy-Mail native app is not installed",
      download_url: app?.download_url ?? NATIVE_APP_DOWNLOAD_URL,
      install_guide_url: app?.install_guide_url ?? guideLink(),
    };
  }

  /** Hand one fixed navigation action to the native app (IPC first, deep link fallback). */
  async function invokeNative(action, targetId = null) {
    let app = null;
    if (nativeApp && typeof nativeApp.probe === "function") {
      try { app = await nativeApp.probe(); } catch { app = null; }
    }
    const view = app && typeof app === "object" ? app : FALLBACK_NATIVE_APP;
    if (view.installed !== true) return appNotInstalled(view);
    let channel = null;
    try { channel = readChannel(); } catch { channel = null; }
    if (action !== "open_mail" && action !== "open_view" && channel !== null && channel !== undefined) {
      const client = ipcClientFor(channel);
      if (client && typeof client.invoke === "function") {
        const ipcAction = action === "open" ? "focus_window"
          : action === "login" ? "login_request" : "draft_open_review";
        try {
          const result = await client.invoke(ipcAction, action === "review_draft" ? { params: { draft_id: targetId } } : {});
          if (result?.ok === true) return { state: "ready", code: "EMAIL_ACTION_READY", action, via: "desktop-ipc" };
        } catch {
          // Fall through to the deep link.
        }
      }
    }
    const link = action === "open" ? deepLinkOpen()
      : action === "login" ? deepLinkLogin()
      : action === "review_draft" ? deepLinkDraftApprove(targetId)
      : action === "open_view" ? deepLinkView(targetId)
      : deepLinkMail(targetId);
    if (link === null) {
      if (action === "review_draft") return error("EMAIL_DRAFT_ID_INVALID", "draft_id is invalid");
      if (action === "open_view") return error("EMAIL_VIEW_INVALID", "view is invalid");
      return error("EMAIL_MESSAGE_ID_INVALID", "message_id is invalid");
    }
    const opener = typeof openDeepLink === "function"
      ? openDeepLink
      : (runner && typeof runner.openDeepLink === "function" ? (url) => runner.openDeepLink(url) : null);
    if (opener === null) return error("EMAIL_DEEP_LINK_UNAVAILABLE", "no deep-link opener is configured", { deep_link: link });
    let opened = null;
    try { opened = await opener(link); } catch { opened = null; }
    if (opened === null || opened === undefined || (typeof opened === "object" && opened.ok === false)) {
      return error("EMAIL_DEEP_LINK_OPEN_FAILED", "could not open the native app", { deep_link: link });
    }
    return { state: "ready", code: "EMAIL_ACTION_READY", action, via: "deep-link", deep_link: link };
  }

  async function dispatchAction(action, options = {}) {
    if (action === "open") return invokeNative("open");
    if (action === "review_draft") {
      const draftId = options?.draft_id;
      if (typeof draftId !== "string" || !DRAFT_ID.test(draftId)) {
        return error("EMAIL_DRAFT_ID_INVALID", "draft_id is invalid");
      }
      return invokeNative("review_draft", draftId);
    }
    if (action === "open_mail") {
      const messageId = options?.message_id;
      if (typeof messageId !== "string" || !MAIL_ID.test(messageId)) {
        return error("EMAIL_MESSAGE_ID_INVALID", "message_id is invalid");
      }
      return invokeNative("open_mail", messageId);
    }
    if (action === "open_view") {
      const view = options?.view;
      if (typeof view !== "string" || !WORKBENCH_VIEWS.has(view)) {
        return error("EMAIL_VIEW_INVALID", "view is invalid");
      }
      return invokeNative("open_view", view);
    }
    return error("EMAIL_ACTION_INVALID", "unknown action");
  }

  /**
   * Open the native app (or its login screen) from the 1.x full panel. Opening
   * is confirmation-free only because it is navigation: no install, no service
   * start, and no credential crosses this boundary.
   */
  async function runEnsureWebui({ signal } = {}) {
    if (!status || typeof status.snapshot !== "function") {
      return error("EMAIL_STATE_FAILED", "could not read the current setup state");
    }
    let current;
    try {
      current = await state({ signal, fresh: true });
    } catch {
      return error("EMAIL_STATE_FAILED", "could not read the current setup state");
    }
    const code = current.next_action?.code;
    if (code === "OPEN") {
      return result("ready", "EMAIL_READY", "Zy-Mail native app is ready", { deep_link: deepLinkOpen(), via: "native-app" });
    }
    if (code === "INSTALL_APP") {
      return error("EMAIL_APP_NOT_INSTALLED", "Zy-Mail native app is not installed", {
        download_url: current.download_url ?? NATIVE_APP_DOWNLOAD_URL,
        install_guide_url: current.native_app?.install_guide_url ?? guideLink(),
      });
    }
    if (code === "ONBOARD") return actionResult("ONBOARD", "onboard_required", "Zy-Mail configuration is required");
    if (code === "LOGIN") return actionResult("LOGIN", "login_required", "Zy-Mail login is required");
    if (code === "SETUP" && current.webui.state === "stopped") {
      const opened = await invokeNative("open");
      if (opened?.state === "ready") {
        status.invalidate?.();
        clearCache();
        return result("ready", "EMAIL_READY", "Zy-Mail native app was asked to open", {
          deep_link: opened.deep_link ?? deepLinkOpen(),
          via: opened.via,
        });
      }
      return opened;
    }
    return error("EMAIL_STATE_UNKNOWN", "the native app state could not be determined; check again before opening");
  }

  /**
   * Run one fixed panel action. Only one action may be in flight; every branch
   * returns a value (never throws) so the HTTP route can map it to a status.
   */
  function performAction(action, options = {}) {
    if (action === "identity") return runAction("identity", () => runApplyIdentity(options));
    if (action === "login") return runAction("login", () => runStartLogin(options));
    if (["open", "review_draft", "open_mail", "open_view"].includes(action)) {
      return runAction(action, () => dispatchAction(action, options));
    }
    return Promise.resolve(error("EMAIL_ACTION_INVALID", "unknown action"));
  }

  return {
    state,
    clearCache,
    performAction,
    applyIdentity(options) {
      return runAction("identity", () => runApplyIdentity(options));
    },
    startLogin(options) {
      return runAction("login", () => runStartLogin(options));
    },
    ensureWebui({ confirmed, signal } = {}) {
      if (confirmed !== true) return Promise.resolve(error("EMAIL_CONFIRM_REQUIRED", "setup requires explicit confirmation"));
      return runAction("setup", () => runEnsureWebui({ signal }));
    },
  };
}
