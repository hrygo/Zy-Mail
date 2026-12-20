/**
 * The state machine behind the mail entry and its panel actions.
 *
 * The plugin no longer starts a WebUI or a long-running service and never opens
 * an external browser workbench. It reports:
 *   - is the native Zy-Mail app installed / running;
 *   - is the plugin's own CLI runtime usable;
 *   - what does the local mailbox summary look like (versioned CLI only);
 *   - which single action should the user take next.
 *
 * Panel actions (open workbench, log in, review a draft) go to the native app
 * through desktop-ipc first and fall back to the fixed zy-mail:// deep link.
 * When the app is missing they return installation guidance instead. No action
 * ever approves or sends a draft: the deep link only opens the protected review
 * screen.
 */
import { homedir } from "node:os";

import { abortable } from "./abortable.mjs";
import { discoverStandaloneAttach, readStandaloneControlChannel } from "./coexistence-attach.mjs";
import { desktopIpcClientFor } from "./desktop-ipc.mjs";
import {
  NATIVE_APP_DOWNLOAD_URL,
  createNativeAppService,
  deepLinkDraftApprove,
  deepLinkLogin,
  deepLinkMail,
  deepLinkOpen,
} from "./native-app.mjs";

const DOCTOR_TTL_MS = 10_000;
const DOCTOR_TIMEOUT_MS = 10_000;
const QUERY_TIMEOUT_MS = 8_000;
const QUERY_TTL_MS = 8_000;
const REVIEW_DRAFT_LIMIT = 3;
const DRAFT_LIST_LIMIT = 50;
const DRAFT_ID = /^dr_[A-Za-z0-9_-]{1,120}$/u;
const MAIL_ID = /^[1-9][0-9]{0,17}$/u;

const RUNTIME_STATES = new Set(["ready", "setup_required", "invalid", "unknown"]);
const INVALID_RUNTIME_CODES = new Set(["VERSION_MISMATCH", "SETUP_INVALID", "NODE_VERSION", "NODE_UNAVAILABLE"]);

function normalizeState(value, allowed) {
  return allowed.has(value) ? value : "unknown";
}

function statusOf(check) {
  return String(check?.status ?? "unknown");
}

export function mapConfiguration(checks) {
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

export function mapSession(checks) {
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
    running_version: typeof raw.expected_version === "string" ? raw.expected_version : null,
    disk_version: typeof raw.product_version === "string" ? raw.product_version : null,
  };
}

const FALLBACK_NATIVE_APP = Object.freeze({
  state: "unknown",
  installed: false,
  running: false,
  holder: null,
  platform_supported: false,
  deep_links: { open: "zy-mail://open", login: "zy-mail://auth/login" },
  download_url: NATIVE_APP_DOWNLOAD_URL,
  install_guide_url: null,
});

function safeNativeApp(value) {
  if (!value || typeof value !== "object" || typeof value.state !== "string") return { ...FALLBACK_NATIVE_APP };
  return {
    state: value.state,
    installed: value.installed === true,
    running: value.running === true,
    holder: typeof value.holder === "string" ? value.holder : null,
    platform_supported: value.platform_supported === true,
    deep_links: { open: deepLinkOpen(), login: deepLinkLogin() },
    download_url: typeof value.download_url === "string" ? value.download_url : NATIVE_APP_DOWNLOAD_URL,
    install_guide_url: typeof value.install_guide_url === "string" ? value.install_guide_url : null,
  };
}

function finiteCount(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function envelopeData(run) {
  if (!run || run.exitCode !== 0 || run.timedOut === true) return null;
  const envelope = run.envelope;
  if (!envelope || envelope.schema_version !== 1 || envelope.status !== "ready") return null;
  const data = envelope.data;
  return data && typeof data === "object" && !Array.isArray(data) ? data : null;
}

function truncateText(value, max) {
  return String(value ?? "").replace(/\s+/gu, " ").trim().slice(0, max);
}

/**
 * Reduce one CLI search/show row to the bounded summary fields the panel can
 * render. This is the same whitelist the old HTTP implementation used: no
 * recipient address, no body, no attachment path.
 */
export function sanitizeCandidateMail(item) {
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
  const rawPending = Number.isInteger(item?.pending_action_count) ? item.pending_action_count
    : Number.isInteger(item?.action_count) ? item.action_count : 0;
  const pendingActions = rawPending > 0 ? Math.min(rawPending, 99) : 0;
  const out = { id, level, subject, sender, unread };
  if (api_mid) out.api_mid = api_mid;
  if (hasAttachment) out.has_attachment = true;
  if (date) out.date = date;
  if (pendingActions > 0) out.pending_actions = pendingActions;
  return out;
}

function reviewDraftView(draft) {
  if (!draft || typeof draft !== "object" || typeof draft.draft_id !== "string" || !DRAFT_ID.test(draft.draft_id)) return null;
  const to = Array.isArray(draft.to) && draft.to.length > 0 ? draft.to[0] : null;
  const recipient = typeof to === "string"
    ? to
    : to && typeof to === "object"
      ? (to.address ?? to.email ?? to.addr ?? to.name ?? "")
      : "";
  const subject = truncateText(draft.subject, 72) || "（无主题）";
  const toText = truncateText(recipient, 80);
  return {
    draft_id: draft.draft_id,
    subject,
    ...(toText === "" ? {} : { to: toText }),
    status: typeof draft.status === "string" ? draft.status : null,
    updated_at: typeof draft.updated_at === "string" ? draft.updated_at : null,
  };
}

function draftCounts(draftsData) {
  if (!draftsData || !Array.isArray(draftsData.drafts)) return { awaiting: null, approved: null, review: [] };
  let awaiting = 0;
  let approved = 0;
  const review = [];
  for (const draft of draftsData.drafts) {
    if (!draft || typeof draft !== "object") continue;
    const approvedAt = draft.approval_confirmed_at;
    if (typeof approvedAt === "string" && approvedAt !== "") approved += 1;
    else awaiting += 1;
    if (!(typeof approvedAt === "string" && approvedAt !== "")) {
      const view = reviewDraftView(draft);
      if (view !== null) review.push(view);
    }
  }
  review.sort((left, right) => {
    const a = Date.parse(String(left.updated_at ?? ""));
    const b = Date.parse(String(right.updated_at ?? ""));
    return (Number.isFinite(b) ? b : 0) - (Number.isFinite(a) ? a : 0);
  });
  return { awaiting, approved, review: review.slice(0, REVIEW_DRAFT_LIMIT) };
}

/**
 * @param {object} options
 * @param {object} options.runner - Host CLI runner with runAgentJson(argv, options).
 * @param {object} options.status - status service with snapshot() and invalidate().
 * @param {Function} options.resolveProduct - returns the current launch result.
 * @param {Function|string} [options.guideUrl] - absolute guide URL, or a getter.
 */
export function createSetupService({
  runner,
  status,
  resolveProduct,
  guideUrl = null,
  platform = process.platform,
  home = homedir(),
  env = process.env,
  now = Date.now,
  nativeApp = null,
  discover = discoverStandaloneAttach,
  readChannel = () => readStandaloneControlChannel({ env }),
  ipcClientFor = (channel) => desktopIpcClientFor(channel),
  openDeepLink = null,
  queryTtlMs = QUERY_TTL_MS,
} = {}) {
  if (!runner || typeof runner.runAgentJson !== "function") throw new TypeError("setup.runner is required");
  if (!status || typeof status.snapshot !== "function") throw new TypeError("setup.status is required");

  const appService = nativeApp ?? createNativeAppService({ platform, home, env, guideUrl, discover });

  const doctorCache = { at: 0, value: null };
  let doctorInflight = null;
  let doctorGeneration = 0;
  const queryCache = new Map();
  const queryInflight = new Map();
  let pendingAction = null;

  function clearCache() {
    doctorGeneration += 1;
    doctorCache.at = 0;
    doctorCache.value = null;
    doctorInflight = null;
    queryCache.clear();
    queryInflight.clear();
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

  async function runData(args) {
    try {
      const run = await runner.runAgentJson(args, { timeoutMs: QUERY_TIMEOUT_MS });
      return envelopeData(run);
    } catch {
      return null;
    }
  }

  async function readQueryMails(trimmedQuery) {
    const idMatch = /^#?(\d+)$/u.exec(trimmedQuery);
    const searchArgs = ["query", "search", "--keyword", trimmedQuery, "--limit", "8", "--total"];
    if (/\s/u.test(trimmedQuery)) searchArgs.push("--keyword-mode", "all_words");
    const [show, search] = await Promise.all([
      idMatch ? runData(["query", "show", idMatch[1]]) : null,
      runData(searchArgs),
    ]);
    const rows = [];
    if (show && show.email && typeof show.email === "object") {
      const pendingActions = Array.isArray(show.actions)
        ? show.actions.filter((action) => action?.status === "pending").length
        : Number(show.email.action_count) || 0;
      rows.push({ ...show.email, pending_action_count: pendingActions });
    }
    if (search && Array.isArray(search.results)) rows.push(...search.results);
    const seen = new Set();
    const out = [];
    for (const row of rows) {
      const cleaned = sanitizeCandidateMail(row);
      if (cleaned !== null && !seen.has(cleaned.id)) {
        seen.add(cleaned.id);
        out.push(cleaned);
      }
    }
    return out.slice(0, 8);
  }

  async function readDefaultMails() {
    const [openData, unreadData] = await Promise.all([
      runData(["query", "search", "--direction", "inbound", "--triage-state", "open", "--limit", "8"]),
      runData(["query", "search", "--direction", "inbound", "--read-status", "unread", "--limit", "8"]),
    ]);
    const openRows = Array.isArray(openData?.results) ? openData.results : [];
    const unreadRows = (Array.isArray(unreadData?.results) ? unreadData.results : [])
      .filter((row) => !["handled", "snoozed", "spam"].includes(row?.triage_state));
    const seen = new Set();
    const merged = [];
    for (const row of [...openRows, ...unreadRows]) {
      const id = Number(row?.id);
      if (Number.isSafeInteger(id) && id > 0 && !seen.has(id)) {
        seen.add(id);
        merged.push(row);
      }
    }
    const levelWeight = (level) => (level === "P0" ? 3 : level === "P1" ? 2 : level === "P2" ? 1 : 0);
    merged.sort((a, b) => {
      const lw = levelWeight(b?.level) - levelWeight(a?.level);
      if (lw !== 0) return lw;
      const ua = (a?.is_read === 0 || a?.is_read === false) ? 1 : 0;
      const ub = (b?.is_read === 0 || b?.is_read === false) ? 1 : 0;
      if (ub !== ua) return ub - ua;
      const pa = Number(a?.action_count ?? a?.pending_action_count) || 0;
      const pb = Number(b?.action_count ?? b?.pending_action_count) || 0;
      if (pb !== pa) return pb - pa;
      const ta = Date.parse(String(a?.date ?? ""));
      const tb = Date.parse(String(b?.date ?? ""));
      if (Number.isFinite(ta) && Number.isFinite(tb) && tb !== ta) return tb - ta;
      return 0;
    });
    let rows = merged;
    if (rows.length === 0) {
      const fallback = await runData(["query", "search", "--direction", "inbound", "--limit", "8"]);
      if (Array.isArray(fallback?.results)) rows = fallback.results;
    }
    return rows.map(sanitizeCandidateMail).filter(Boolean).slice(0, 8);
  }

  async function readSummary() {
    const [stats, actions, draftsData, p0, p1] = await Promise.all([
      runData(["query", "stats"]),
      runData(["query", "actions", "--status", "pending", "--limit", "1"]),
      runData(["draft", "list", "--status", "awaiting_confirmation", "--limit", "50"]),
      runData(["query", "search", "--direction", "inbound", "--read-status", "unread", "--level", "P0", "--total", "--limit", "1"]),
      runData(["query", "search", "--direction", "inbound", "--read-status", "unread", "--level", "P1", "--total", "--limit", "1"]),
    ]);
    const byRead = Array.isArray(stats?.byReadState) ? stats.byReadState : null;
    const unread = byRead === null ? null : byRead
      .filter((row) => row?.direction === "inbound")
      .reduce((sum, row) => sum + (Number.isFinite(Number(row?.unread)) ? Number(row.unread) : 0), 0);
    const pendingActions = finiteCount(actions?.total);
    const draft = draftCounts(draftsData);
    const priority = Number.isInteger(p0?.total) && Number.isInteger(p1?.total) ? p0.total + p1.total : null;
    const hasData = stats !== null || actions !== null || draftsData !== null || p0 !== null || p1 !== null;
    if (!hasData) return { notifications: null, review_drafts: [] };
    return {
      notifications: {
        mail: unread,
        priority_mail: priority,
        action: pendingActions,
        draft: draft.awaiting,
        approved_draft: draft.approved,
      },
      review_drafts: draft.review,
    };
  }

  async function readCliView({ query = "", fresh = false } = {}) {
    const trimmed = typeof query === "string" ? query.trim().slice(0, 80) : "";
    const key = trimmed;
    const cached = queryCache.get(key);
    if (!fresh && cached && now() - cached.at < queryTtlMs) return cached.value;
    if (!fresh && queryInflight.has(key)) return queryInflight.get(key);
    const promise = (async () => {
      try {
        const [mails, summary] = await Promise.all([
          trimmed !== "" ? readQueryMails(trimmed) : readDefaultMails(),
          readSummary(),
        ]);
        return { recent_mails: mails, notifications: summary.notifications, review_drafts: summary.review_drafts };
      } catch {
        return { recent_mails: [], notifications: null, review_drafts: [] };
      }
    })().then((value) => {
      if (queryInflight.get(key) === promise) queryInflight.delete(key);
      queryCache.set(key, { at: now(), value });
      return value;
    });
    queryInflight.set(key, promise);
    return promise;
  }

  /** The one next step, in the native-app world. */
  function nextAction({ runtime, configuration, session, native_app: app }) {
    if (runtime.state !== "ready") {
      if (runtime.code === "NODE_UNAVAILABLE") return { code: "NODE_UNAVAILABLE", action: "retry" };
      return { code: "RETRY", action: "retry" };
    }
    if (app.state === "missing") {
      return {
        code: "INSTALL_APP",
        action: "install_guide",
        download_url: app.download_url,
        install_guide_url: app.install_guide_url ?? guideLink(),
      };
    }
    // An unknown app observation is a failed probe, not permission to assume the
    // app is there (or that it must be installed): retry the read.
    if (app.state === "unknown") return { code: "RETRY", action: "retry" };
    if (configuration === "unknown" || session === "unknown") return { code: "RETRY", action: "retry" };
    if (configuration === "required") return { code: "ONBOARD", action: "open" };
    if (session !== "ready") return { code: "LOGIN", action: "login" };
    return { code: "OPEN", action: "open" };
  }

  async function state({ signal, fresh = false, query = "" } = {}) {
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
    let native = snapshot?.native_app ? safeNativeApp(snapshot.native_app) : null;
    if (native === null) {
      try {
        native = safeNativeApp(await appService.probe());
      } catch {
        native = { ...FALLBACK_NATIVE_APP };
      }
    }
    // A runtime that cannot be resolved makes every later probe meaningless:
    // do not ask doctor or expose a CLI summary this host could not read.
    const { configuration, session } = runtime.state === "ready"
      ? await readConfigurationAndSession(snapshot, signal, fresh)
      : { configuration: "unknown", session: "unknown" };
    const action = nextAction({ runtime, configuration, session, native_app: native });
    const cli = runtime.state === "ready"
      ? await readCliView({ query, fresh })
      : { notifications: null, recent_mails: [], review_drafts: [] };
    // The Skill winner and Agent command environment are separate observations.
    const agent = snapshot ? {
      config_issues: Array.isArray(snapshot.configuration_issues) ? snapshot.configuration_issues : [],
      skill_effective: snapshot.skill?.effective ?? null,
      skill_shadowed: snapshot.skill?.shadowed ?? false,
      skill_in_sync: snapshot.skill?.in_sync ?? null,
      cli: snapshot.agent_cli ?? { state: "unverified", host_path: "unknown" },
    } : null;
    return {
      schema_version: 2,
      observed_at: new Date(now()).toISOString(),
      runtime,
      configuration: { state: configuration },
      session: { state: session },
      native_app: native,
      agent,
      notifications: cli.notifications,
      recent_mails: cli.recent_mails,
      review_drafts: cli.review_drafts,
      guide_url: guideLink(),
      download_url: native.download_url ?? NATIVE_APP_DOWNLOAD_URL,
      next_action: action,
    };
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

  async function invokeNative(action, draftId = null) {
    let app;
    try {
      app = await appService.probe();
    } catch {
      app = { ...FALLBACK_NATIVE_APP };
    }
    if (app.installed !== true) return appNotInstalled(app);
    // desktop-ipc first: same control socket and token as attach-info.
    let channel = null;
    try {
      channel = readChannel();
    } catch {
      channel = null;
    }
    if (action !== "open_mail" && channel !== null && channel !== undefined) {
      const client = ipcClientFor(channel);
      if (client && typeof client.invoke === "function") {
        const ipcAction = action === "open" ? "focus_window"
          : action === "login" ? "login_request" : "draft_open_review";
        try {
          const result = await client.invoke(ipcAction, action === "review_draft" ? { params: { draft_id: draftId } } : {});
          if (result?.ok === true) {
            return { state: "ready", code: "EMAIL_ACTION_READY", action, via: "desktop-ipc" };
          }
        } catch {
          // Fall through to the deep link.
        }
      }
    }
    const link = action === "open" ? deepLinkOpen()
      : action === "login" ? deepLinkLogin()
      : action === "review_draft" ? deepLinkDraftApprove(draftId)
      : deepLinkMail(draftId);
    if (link === null) {
      return action === "review_draft"
        ? { state: "error", code: "EMAIL_DRAFT_ID_INVALID", message: "draft_id is invalid" }
        : { state: "error", code: "EMAIL_MESSAGE_ID_INVALID", message: "message_id is invalid" };
    }
    if (typeof openDeepLink !== "function") {
      return { state: "error", code: "EMAIL_DEEP_LINK_UNAVAILABLE", message: "no deep-link opener is configured", deep_link: link };
    }
    let opened = null;
    try {
      opened = await openDeepLink(link);
    } catch {
      opened = null;
    }
    if (opened === null || opened === undefined || (typeof opened === "object" && opened.ok === false)) {
      return { state: "error", code: "EMAIL_DEEP_LINK_OPEN_FAILED", message: "could not open the native app", deep_link: link };
    }
    return { state: "ready", code: "EMAIL_ACTION_READY", action, via: "deep-link", deep_link: link };
  }

  async function runAction(action, options) {
    if (action === "open") return invokeNative("open");
    if (action === "login") return invokeNative("login");
    if (action === "review_draft") {
      const draftId = options?.draft_id;
      if (typeof draftId !== "string" || !DRAFT_ID.test(draftId)) {
        return { state: "error", code: "EMAIL_DRAFT_ID_INVALID", message: "draft_id is invalid" };
      }
      return invokeNative("review_draft", draftId);
    }
    if (action === "open_mail") {
      const messageId = options?.message_id;
      if (typeof messageId !== "string" || !MAIL_ID.test(messageId)) {
        return { state: "error", code: "EMAIL_MESSAGE_ID_INVALID", message: "message_id is invalid" };
      }
      return invokeNative("open_mail", messageId);
    }
    return { state: "error", code: "EMAIL_ACTION_INVALID", message: "unknown action" };
  }

  /**
   * Run one fixed panel action. Only one action may be in flight; every branch
   * returns a value (never throws) so the HTTP route can map it to a status.
   */
  function performAction(action, options = {}) {
    if (pendingAction !== null) {
      return Promise.resolve({ state: "error", code: "EMAIL_SETUP_BUSY", message: "another setup action is in progress" });
    }
    const promise = runAction(action, options).catch(() => ({
      state: "error", code: "EMAIL_ACTION_FAILED", message: "action failed",
    })).finally(() => { pendingAction = null; });
    pendingAction = promise;
    return promise;
  }

  return { state, performAction, clearCache };
}