import { createHindsightProvider } from '../../integrations/hindsight/client.js';
import { createHindsightSync } from '../../integrations/hindsight/sync.js';
import { createHindsightSyncWorker } from '../../integrations/hindsight/sync-worker.js';
import { createLocalCliPrincipal } from '../../knowledge/policy.js';
import { createKnowledgeRuntime } from "../../knowledge/runtime.js";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { pipeline } from "node:stream";
import { createGzip, gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { dirname, resolve, sep } from "node:path";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { healthRoutes } from "./routes/health.js";
import { runtimeSurfaceRoutes } from "./routes/runtime-surface.js";
import { authSessionImportRoutes } from "./routes/auth-session-import.js";
import { constantTimeEqualToken, getRuntimeHandshake, readRuntimeStdinHandshake } from "../../auth/runtime-handshake.js";
import { statusRoutes } from "./routes/status.js";
import { eventsRoutes } from "./routes/events.js";
import { agentsRoutes } from "./routes/agents.js";
import { agentRunsRoutes } from "./routes/agent-runs.js";
import { createAgentRuntimeManager } from "./services/agent-runtime/index.js";
import { createRealtimeBus } from "./realtime-bus.js";
import { createDesktopEventPublisher } from "./desktop-events.js";
import { updateStatusRoutes } from "./routes/update-status.js";
import { fileRoutes } from "./routes/files.js";
import { mailRoutes } from "./routes/mail.js";
import { dailyReportRoutes } from "./routes/daily-reports.js";
import { mailDraftRoutes } from "./routes/mail-drafts.js";
import { createSidecarUiContainer } from "./approval-container.js";
import { mailRecallApprovalRoutes } from "./routes/mail-recall-approvals.js";
import { composeSessionRoutes } from "./routes/compose-sessions.js";
import { emailTemplateRoutes } from "./routes/email-templates.js";
import { contactRoutes } from "./routes/contacts.js";
import { jobRoutes, createJobManager } from "./routes/jobs.js";
import { attachmentRoutes } from "./routes/attachments.js";
import { actionItemRoutes } from "./routes/action-items.js";
import { buildPriorityRuleRoutes } from "./routes/priority-rules.js";
import { buildProtectedRecipientRoutes } from "./routes/protected-recipients.js";
import { createSyncScheduler } from "./services/sync-scheduler.js";
import { createSearchIndexScheduler } from "./services/search-index-scheduler.js";
import { priorityRuleStore as defaultPriorityRuleStore } from "../../services/priority-rule-store.js";
import { closeDb, enterDataVersionTracking, getDb, initSchema } from "../../db/index.js";
import { createOperationService } from "../../knowledge/operations.js";
import { createReadService } from "../../knowledge/read.js";
import { createSearchService } from "../../knowledge/search.js";
import { createSourceTextReader } from "../../knowledge/source-text.js";
import { createTermService } from "../../knowledge/terms.js";
import { createWriteService } from "../../knowledge/write.js";
import { createLocalSessionService } from "../../workspace/local-session.js";
import { newPublicId } from "../../workspace/ids.js";
import { WorkspaceError } from "../../workspace/errors.js";
import { createObjectStore } from "../../workspace/object-store.js";
import { createAuditService } from "../../workspace/audit.js";
import { createSituationService } from "../../workspace/situations.js";
import { createSituationTodayService } from "../../workspace/situation-today.js";
import { createContextService } from "../../workspace/contexts.js";
import { createMailDraftService } from "../../services/mail-draft-service.js";
import { createMailDraftApprovalService } from "../../services/mail-draft-approval.js";
import { createMailDraftDeliveryService } from "../../services/mail-draft-delivery.js";
import { reconcileDraftDelivery, resolveUnverifiedDraft } from "../../services/mail-delivery-reconcile.js";
import { createMailApprovalGrantsService } from "../../services/mail-approval-grants.js";
import { createMailRecallApprovalService } from "../../services/mail-recall-approval.js";
import { createHumanComposeService } from "../../services/human-compose-service.js";
import { createHumanComposeSendService } from "../../services/human-compose-send-service.js";
import { emailTemplateStore as defaultEmailTemplateStore } from "../../services/email-template-profile.js";
import { MAX_SEND_ATTACHMENT_BYTES } from "../../services/send-attachments.js";
import { sanitizeDesktopBootstrapNext, withDesktopEmbedMode } from "./desktop-bootstrap-next.js";
import { paths } from "../../paths.js";
import { readManagedUpdateConfig } from "../../update/config.js";
import { readUpdateInstallation, resolveUpdateInstallPaths } from "../../update/installation.js";
import { readVersionedReleaseRuntime } from "../../update/install-source.js";
import { discoverUpdateRelease } from "../../update/service.js";
import { startUpdateScheduler } from "../../update/scheduler.js";
import { createPublicReleaseChecker } from "../../composition/update-public-release.js";
import { workspaceRoutes } from "./routes/workspace.js";
import { contextRoutes } from "./routes/contexts.js";
import { knowledgeRoutes } from "./routes/knowledge.js";
import { createKnowledgeWriter } from "../../knowledge/source-capture.js";
import { createResourceService } from "../../knowledge/resources.js";

import { existsSync } from "node:fs";
import { safeSpawnSync } from "../../install/process.js";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const MIN_GZIP_BYTES = 1024;
const DESKTOP_BOOTSTRAP_PATH = "/__zymail/desktop-bootstrap";
const DESKTOP_COOKIE_NAME = "zymail_desktop_token";
const DESKTOP_COOKIE_CONTEXT = "zymail-desktop-local-api-v1";
export const WEBUI_DIST = resolve(MODULE_DIR, "../../../webui/dist");

function desktopCookieValue(localApiToken) {
  return createHmac("sha256", localApiToken).update(DESKTOP_COOKIE_CONTEXT).digest("base64url");
}

function readCookieValue(cookieHeader, name) {
  for (const part of String(cookieHeader ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return "";
}

// A sandboxed email body or attachment-preview iframe is an opaque origin in
// Chromium, so it is treated as cross-site and does not attach SameSite=Strict
// cookies. These read-only media routes still require the loopback Host check
// above; every other API route keeps requiring the header token or the cookie.
const LOOPBACK_MEDIA_PATTERNS = [
  /^\/api\/proxy\/image$/,
  /^\/api\/emails\/\d+\/attachments\/[^/]+\/image$/,
  /^\/api\/emails\/\d+\/cid\/[^/]+\/image$/,
  /^\/api\/attachments\/\d+\/content$/,
];

function isLoopbackMediaRequest(method, pathname) {
  if (method !== "GET" && method !== "HEAD") return false;
  return LOOPBACK_MEDIA_PATTERNS.some((pattern) => pattern.test(pathname));
}

function isAgentApiPathname(pathname) {
  return pathname === "/api/agents"
    || pathname.startsWith("/api/agents/")
    || pathname === "/api/agent-runs"
    || pathname.startsWith("/api/agent-runs/");
}

const RUNNING_RUNTIME_IDENTITY = readVersionedReleaseRuntime(resolve(MODULE_DIR, "../../.."))?.identity ?? null;

export async function buildWebuiServer({
  distDir = WEBUI_DIST,
  fileRoots,
  jobManager,
  db,
  attachmentRoots,
  attachmentRoot,
  attachmentSessionFactory,
  backgroundSync = false,
  allowUpdateChecks = true,
  schedulerFactory = createSyncScheduler,
  hindsightProvider,
  hindsightConfig = () => config.hindsight,
  hindsightSyncFactory = createHindsightSync,
  hindsightWorkerFactory = createHindsightSyncWorker,
  searchIndexSchedulerFactory = createSearchIndexScheduler,
  priorityRuleStore = defaultPriorityRuleStore,
  protectedRecipientPolicyPaths = {},
  strictHost = false,
  localSessionService,
  localSessionHosts = ["127.0.0.1:12345", "[::1]:12345"],
  workspaceObjectStore,
  workspaceResourceService,
  accountNamespace = config.credentials.account,
  workspaceAuditService,
  workspaceSituationService,
  workspaceSituationTodayService,
  workspaceContextService,
  workspacePageTokens,
  mailDraftService,
  mailDraftApprovalService,
  mailDraftDeliveryService,
  mailDraftApprovalGrantsService,
  mailRecallApprovalService,
  humanComposeService,
  humanComposeSendService,
  emailTemplateStore = defaultEmailTemplateStore,
  todayFocusService,
  userEmail,
  onlineUpdates = {},
  realtimePollMs,
  realtimeHeartbeatMs,
  localApiToken,
  sessionImportToken,
  canonicalAccountEmail,
  agentRuntimeManager,
  zymailHome,
  env,
  agentTmpRoot,
  agentStreamHeartbeatMs,
} = {}) {
  // Ensure static assets exist; auto-build if index.html is missing but source is present
  if (!existsSync(resolve(distDir, "index.html"))) {
    const webuiSrc = resolve(MODULE_DIR, "../../../webui/src");
    if (existsSync(webuiSrc)) {
      try {
        console.log("Building missing WebUI static assets (npm run webui:build)...");
        const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
        const result = safeSpawnSync(
          npmCommand,
          ["run", "webui:build"],
          {
            cwd: resolve(MODULE_DIR, "../../.."),
            stdio: "inherit",
          },
        );
        if (result.error) throw result.error;
        if (result.status !== 0) throw new Error(`npm run webui:build exited with status ${result.status}`);
      } catch (e) {
        console.error("Warning: Failed to auto-build WebUI static assets:", e.message);
      }
    }
  }

  const app = Fastify({ logger: false, bodyLimit: MAX_SEND_ATTACHMENT_BYTES });
  app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_request, body, done) => done(null, body));
  const appDb=db||getDb();initSchema(appDb);
  try {
    appDb.prepare(`
      UPDATE emails
         SET is_read = 1, local_read_override = 1
       WHERE id IN (SELECT email_id FROM email_triage WHERE state = 'handled')
         AND (is_read = 0 OR COALESCE(local_read_override, 0) = 0)
    `).run();
  } catch {
    /* ignore if schema not yet initialized */
  }
  let realtimeBus = null;
  const desktopEvents = createDesktopEventPublisher({
    db: appDb,
    onEvent: (event) => realtimeBus?.publish("desktop_event", event),
  });
  realtimeBus = createRealtimeBus({
    db: appDb,
    ...(realtimePollMs !== undefined ? { pollIntervalMs: realtimePollMs } : {}),
    ...(realtimeHeartbeatMs !== undefined ? { heartbeatMs: realtimeHeartbeatMs } : {}),
    desktopSnapshot: () => desktopEvents.snapshot(),
    onDataChange: () => desktopEvents.poll(),
  });
  const manager = jobManager || createJobManager({
    db: appDb,
    onJobSettled: () => realtimeBus.notify("sync_status"),
  });
  const draftService = mailDraftService || createMailDraftService({ db: appDb });
  const effectiveLocalApiToken = localApiToken ?? getRuntimeHandshake()?.localApiToken ?? null;
  const expectedDesktopCookie = effectiveLocalApiToken ? desktopCookieValue(effectiveLocalApiToken) : null;
  const sessionService = localSessionService || createLocalSessionService({
    allowedHosts: localSessionHosts,
    localApiToken: effectiveLocalApiToken,
  });
  const ownsRuntimeManager = !agentRuntimeManager;
  const runtimeManager = agentRuntimeManager || createAgentRuntimeManager({
    db: appDb,
    zymailHome,
    attachmentRoot,
    env,
    realtimeBus,
    isDesktopShell: Boolean(effectiveLocalApiToken),
    validateSkillOnConnect: true,
    ...(agentTmpRoot !== undefined ? { tmpRoot: agentTmpRoot } : {}),
  });
  if (ownsRuntimeManager && !appDb.writesBlockedBy) {
    try {
      const hasAgentRuns = appDb.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_runs'",
      ).get();
      if (hasAgentRuns) {
        runtimeManager.init();
      }
    } catch {
      // Skip startup maintenance on read-only or partially initialized DBs.
    }
  }
  const {
    paths: updatePaths = resolveUpdateInstallPaths(),
    readConfig: readUpdateConfig = () => readManagedUpdateConfig({ installPaths: updatePaths }),
    readInstallation = readUpdateInstallation,
    readSource: readUpdateSource,
    discover: discoverUpdate = discoverUpdateRelease,
    now: updateClock,
    setTimer: setUpdateTimer,
    clearTimer: clearUpdateTimer,
    prepare: prepareUpdate,
    restore: restoreUpdate,
    launcher: launchUpdateInstaller,
    verify: verifyUpdateInstall,
    spawnWorker: spawnUpdateWorker,
  } = onlineUpdates;
  const objectStore = workspaceObjectStore || createObjectStore();
  const draftApprovalService = mailDraftApprovalService || createMailDraftApprovalService({ db: appDb });
  const draftApprovalGrantsService = mailDraftApprovalGrantsService
    || createMailApprovalGrantsService({ db: appDb, approvalService: draftApprovalService });
  // Protected UI composition root: assembles the ApproveDraft grant use case
  // for the protected approval route. It is built only here, in the sidecar.
  const uiContainer = createSidecarUiContainer({
    draftService,
    approvalGrantsService: draftApprovalGrantsService,
    draftApprovalService,
  });
  // Recall has its own approval chain and its own review surface: a recall has
  // no draft, so there is no draft route to hang these requests under.
  const recallApprovalService = mailRecallApprovalService
    || createMailRecallApprovalService({ db: appDb });
  const draftDeliveryService = mailDraftDeliveryService || createMailDraftDeliveryService({
    db: appDb,
    approvalService: draftApprovalService,
    objectStore,
  });
  const composeService = humanComposeService || createHumanComposeService({ db: appDb });
  const composeSendService = humanComposeSendService || createHumanComposeSendService({ db: appDb, composeService });
  const auditService = workspaceAuditService || createAuditService({ db: appDb });
  const situationService = workspaceSituationService || createSituationService({ db: appDb, audit: auditService });
  const contextService = workspaceContextService || createContextService({ db: appDb, audit: auditService });
  const situationTodayService = workspaceSituationTodayService || createSituationTodayService({ db: appDb });
  // The four knowledge routes go to the domain services in `src/knowledge/`,
  // not through any workspace graph. They are built without a cursor signing
  // key: search and read answer in full for everything inside their budget, but
  // a caller cannot page or continue a truncated document until a key is wired.
  // That gap is recorded rather than papered over with an unsigned cursor,
  // which would be forgeable.

  // Without a source reader the `source` view answers with an empty string,
  // which the citation drawer cannot tell apart from a source that has no
  // content. Captured bytes are on disk in the managed object store, so they
  // are read back from there rather than re-fetched from the mailbox.

  // Capturing a cited source is asynchronous; the write that records the
  // citation is a transaction and is not. So the two are sequenced here rather
  // than inside either service, and the route is handed a single `execute`.
  const knowledgeResources = workspaceResourceService || createResourceService({
    db: appDb,
    objects: objectStore,
    root: resolve(paths.workspace, "files"),
  });
  const knowledgeRuntime = createKnowledgeRuntime({ db: appDb, resources: knowledgeResources, accountNamespace, allowKeyCreation: true });
  const knowledgeSearch = knowledgeRuntime.search;
  const knowledgeRead = knowledgeRuntime.read;
  const knowledgeWrite = knowledgeRuntime.writer;
  const knowledgeOperations = createOperationService({ db: appDb });
  const memoryProvider = hindsightProvider ?? createHindsightProvider({config: hindsightConfig});
  const hindsightSync = hindsightSyncFactory({db:appDb,provider:memoryProvider,reader:knowledgeRead,principal:createLocalCliPrincipal(),
    accountNamespace,config:hindsightConfig});
  const hindsightWorker = hindsightWorkerFactory({sync:hindsightSync,isEnabled:()=>{
    const state=hindsightSync.status();return state.configured&&state.allow_write;
  }});
  app.decorate("localSessionService", sessionService);
  app.decorate("humanComposeService", composeService);
  app.decorate("agentRuntimeManager", runtimeManager);

  const indexPath = resolve(distDir, "index.html");
  let cachedIndexHtml = null;
  let cachedIndexMtimeMs = -1;
  async function loadIndexHtml() {
    const info = await stat(indexPath);
    if (cachedIndexHtml === null || info.mtimeMs !== cachedIndexMtimeMs) {
      cachedIndexHtml = await readFile(indexPath, "utf8");
      cachedIndexMtimeMs = info.mtimeMs;
    }
    return cachedIndexHtml;
  }

  app.get("/", async (request, reply) => {
    const host = request.headers.host;
    const hostResult = sessionService.validateHost(host);
    if (strictHost && !hostResult.ok) {
      return reply.code(403).header("Cache-Control", "no-store").send({
        code: "INVALID_HOST",
        message: "Request host is not an actual local listener",
        request_id: newPublicId("req"),
        retryable: false,
      });
    }
    let html = await loadIndexHtml();
    if (hostResult.ok) {
      const nonce = sessionService.issueBootstrapNonce(host);
      const meta = `<meta name="zymail-bootstrap-nonce" content="${nonce}">`;
      html = /<head\b[^>]*>/i.test(html)
        ? html.replace(/<head\b[^>]*>/i, (match) => `${match}${meta}`)
        : `${meta}${html}`;
    }
    return reply
      .type("text/html; charset=utf-8")
      .header("Cache-Control", "no-store")
      .header("Pragma", "no-cache")
      .header("X-Content-Type-Options", "nosniff")
      .send(html);
  });

  app.post("/api/local-session/bootstrap", async (request, reply) => {
    const body = request.body;
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 || typeof body.nonce !== "string") {
      return reply.code(400).header("Cache-Control", "no-store").send({
        code: "INVALID_BOOTSTRAP_REQUEST",
        message: "Bootstrap request shape or headers are invalid",
        request_id: newPublicId("req"),
        retryable: false,
      });
    }
    try {
      const result = sessionService.bootstrap({
        host: request.headers.host,
        origin: request.headers.origin,
        fetchSite: request.headers["sec-fetch-site"],
        contentType: request.headers["content-type"],
        nonce: body.nonce,
        clientKind: request.headers["x-zymail-ui"] === "1" ? "local" : undefined,
      });
      return reply
        .code(200)
        .header("Cache-Control", "no-store")
        .header("Set-Cookie", result.set_cookie)
        .header("X-Request-Id", result.request_id)
        .send({ authenticated: true, expires_at: result.expires_at, request_id: result.request_id });
    } catch (error) {
      const workspaceError = error instanceof WorkspaceError ? error : new WorkspaceError("LOCAL_SESSION_BOOTSTRAP_FAILED", "Local session bootstrap failed", { status: 503, retryable: true, cause: error });
      const requestId = newPublicId("req");
      return reply.code(workspaceError.status || 400).header("Cache-Control", "no-store").header("X-Request-Id", requestId).send(workspaceError.toPublic(requestId));
    }
  });

  if (effectiveLocalApiToken) {
    // The native Tauri shell cannot attach custom headers to the first WebView
    // navigation. It hands the ephemeral local API token to this bootstrap entry
    // point, which exchanges it for a host-only HttpOnly cookie and redirects
    // to the WebUI without leaving the token in the address bar. The navigation
    // starts on the tauri:// origin, so the cookie must be SameSite=Lax: WKWebView
    // stores a Strict cookie from this cross-site 303 but does not send it on the
    // immediate redirect to `/`, leaving the WebView on an INVALID_LOCAL_TOKEN page.
    app.get(DESKTOP_BOOTSTRAP_PATH, async (request, reply) => {
      const hostResult = sessionService.validateHost(request.headers.host);
      if (!hostResult.ok) {
        const requestId = newPublicId("req");
        return reply.code(403).header("Cache-Control", "no-store").header("X-Request-Id", requestId).send({
          code: "INVALID_HOST",
          message: "Request host is not an actual local listener",
          request_id: requestId,
          retryable: false,
        });
      }
      const providedToken = typeof request.query?.token === "string" ? request.query.token : "";
      if (!constantTimeEqualToken(providedToken, effectiveLocalApiToken)) {
        const requestId = newPublicId("req");
        return reply.code(403).header("Cache-Control", "no-store").header("X-Request-Id", requestId).send({
          code: "INVALID_LOCAL_TOKEN",
          message: "Missing or invalid local API token",
          request_id: requestId,
          retryable: false,
        });
      }
      // Deep links carry their webui route through the same bootstrap exchange so
      // the local API token never appears in a navigable target. Only the
      // canonical navigation shapes produced by the Rust parser are accepted.
      const nextLocation = sanitizeDesktopBootstrapNext(request.query?.next);
      // The Tauri main window is the only caller of this route: land it in the
      // desktop embed layout instead of the browser layout.
      const desktopLocation = withDesktopEmbedMode(nextLocation);
      return reply
        .code(303)
        .header("Location", desktopLocation)
        .header("Cache-Control", "no-store")
        .header("Referrer-Policy", "no-referrer")
        .header("Set-Cookie", `${DESKTOP_COOKIE_NAME}=${expectedDesktopCookie}; HttpOnly; SameSite=Lax; Path=/`)
        .send();
    });
  }

  if (strictHost || effectiveLocalApiToken) {
    app.addHook("onRequest", async (request, reply) => {
      const hostResult = sessionService.validateHost(request.headers.host);
      if (!hostResult.ok) {
        const requestId = newPublicId("req");
        return reply.code(403).header("Cache-Control", "no-store").header("X-Request-Id", requestId).send({
          code: "INVALID_HOST",
          message: "Request host is not an actual local listener",
          request_id: requestId,
          retryable: false,
        });
      }

      const pathname = new URL(request.raw.url || "/", "http://127.0.0.1").pathname;
      const isSessionImport = (pathname === "/api/auth/session-import" || pathname === "/api/auth/session-wake")
        && request.method === "POST";
      if (isSessionImport) return;

      if (effectiveLocalApiToken) {
        // The bootstrap route verifies its own query token and issues the cookie.
        if (pathname === DESKTOP_BOOTSTRAP_PATH && (request.method === "GET" || request.method === "HEAD")) return;

        const providedLocalToken = request.headers["x-coremail-local-token"];
        const providedDesktopCookie = readCookieValue(request.headers.cookie, DESKTOP_COOKIE_NAME);
        const tokenAccepted = constantTimeEqualToken(providedLocalToken, effectiveLocalApiToken)
          || constantTimeEqualToken(providedDesktopCookie, expectedDesktopCookie)
          || isLoopbackMediaRequest(request.method, pathname);
        if (!tokenAccepted) {
          const requestId = newPublicId("req");
          return reply.code(403).header("Cache-Control", "no-store").header("X-Request-Id", requestId).send({
            code: "INVALID_LOCAL_TOKEN",
            message: "Missing or invalid local API token",
            request_id: requestId,
            retryable: false,
          });
        }
      }

      if (!strictHost) return;
      if (pathname === "/api/health" || pathname === "/api/runtime/surface" || pathname === "/api/local-session/bootstrap") return;
      if (pathname !== "/api" && !pathname.startsWith("/api/")) return;

      // The WebUI is a single-user loopback application. Read-only APIs must
      // also work from sandboxed email HTML, whose iframe cannot send the
      // SameSite=Strict local-session cookie. Host validation above still
      // keeps these reads loopback-only; state-changing requests, the SSE
      // stream, and all agent handoff routes remain session-protected below.
      const isAgentRoute = isAgentApiPathname(pathname);
      if (pathname !== "/api/events" && !isAgentRoute && (request.method === "GET" || request.method === "HEAD")) return;
      // The native shell owns the ephemeral local API token and authenticates
      // its background SSE reader and agent API calls with that header instead
      // of a browser session cookie. No browser page can read or forge this token.
      if ((pathname === "/api/events" || isAgentRoute)
        && effectiveLocalApiToken
        && constantTimeEqualToken(request.headers["x-coremail-local-token"], effectiveLocalApiToken)) return;

      const sessionResult = sessionService.authenticate(request);
      if (sessionResult.ok) return;
      const requestId = newPublicId("req");
      return reply.code(401).header("Cache-Control", "no-store").header("X-Request-Id", requestId).send({
        code: "LOCAL_SESSION_REQUIRED",
        message: "A valid local session is required",
        request_id: requestId,
        retryable: false,
      });
    });
  }

  const assetsPrefix = `${resolve(distDir, "assets")}${sep}`;
  const COMPRESSIBLE_STATIC_ASSET = Symbol("compressibleStaticAsset");
  await app.register(fastifyStatic, {
    root: distDir,
    wildcard: false,
    index: false,
    setHeaders(reply, filePath, { size }) {
      if (!resolve(filePath).startsWith(assetsPrefix)) return;
      reply.header("Cache-Control", "public, max-age=31536000, immutable");
      if (size >= MIN_GZIP_BYTES && /\.(?:css|js)$/i.test(filePath)) {
        reply[COMPRESSIBLE_STATIC_ASSET] = true;
        varyOnAcceptEncoding(reply);
      }
    },
  });
  let syncScheduler = null;
  await app.register(healthRoutes, { db: appDb, runtimeIdentity: RUNNING_RUNTIME_IDENTITY });
  await app.register(runtimeSurfaceRoutes);
  await app.register(authSessionImportRoutes, {
    sessionService,
    sessionImportToken,
    canonicalAccountEmail,
    db: appDb,
    onSessionImported: () => syncScheduler?.notifySessionUpdated?.(),
    onSessionWake: () => syncScheduler?.wakeForRecovery?.(),
  });
  await app.register(eventsRoutes, { realtimeBus, sessionService, strictHost, localApiToken: effectiveLocalApiToken });
  await app.register(agentsRoutes, {
    agentRuntimeManager: runtimeManager,
    sessionService,
    localApiToken: effectiveLocalApiToken,
    expectedDesktopCookie,
  });
  await app.register(agentRunsRoutes, {
    agentRuntimeManager: runtimeManager,
    sessionService,
    localApiToken: effectiveLocalApiToken,
    expectedDesktopCookie,
    ...(agentStreamHeartbeatMs !== undefined ? { streamHeartbeatMs: agentStreamHeartbeatMs } : {}),
  });
  await app.register(statusRoutes, { db: appDb, agentRuntimeManager: runtimeManager });
  await app.register(updateStatusRoutes, {
    sessionService,
    checkPublicRelease: createPublicReleaseChecker(),
    paths: updatePaths,
    readConfig: readUpdateConfig,
    readInstallation,
    readSource: readUpdateSource,
    discover: discoverUpdate,
    now: updateClock,
    prepare: prepareUpdate,
    restore: restoreUpdate,
    launcher: launchUpdateInstaller,
    verify: verifyUpdateInstall,
    spawnWorker: spawnUpdateWorker,
  });
  await app.register(fileRoutes, { roots: fileRoots });
  await app.register(mailRoutes, {
    db: appDb,
    attachmentRoots,
    attachmentRoot,
    priorityRuleStore,
    situationTodayService,
    todayFocusService,
    agentRuntimeManager: runtimeManager,
  });
  await app.register(dailyReportRoutes, { db: appDb, sessionService });
  await app.register(mailDraftRoutes, {
    mailDraftService: draftService,
    approvalService: draftApprovalService,
    deliveryService: draftDeliveryService,
    approvalGrantsService: draftApprovalGrantsService,
    uiContainer,
    sessionService,
    reconcileDraftDelivery: ({ draftId }) => reconcileDraftDelivery({
      db: appDb,
      draftId,
      attachmentRoot,
      ...(typeof draftDeliveryService?.sessionFactory === "function"
        ? { sessionFactory: draftDeliveryService.sessionFactory }
        : {}),
    }),
    resolveUnverifiedDraft: ({ draftId, resolution }) => resolveUnverifiedDraft({
      db: appDb,
      draftId,
      resolution,
    }),
  });
  await app.register(mailRecallApprovalRoutes, {
    recallApprovalService,
    sessionService,
  });
  await app.register(composeSessionRoutes, {
    composeService,
    sendService: composeSendService,
    sessionService,
  });
  await app.register(emailTemplateRoutes, {
    templateStore: emailTemplateStore,
    sessionService,
  });
  await app.register(contactRoutes, { db: appDb, sessionService, userEmail });
  await app.register(attachmentRoutes, {
    db: appDb,
    roots: attachmentRoots,
    root: attachmentRoot,
    sessionFactory: attachmentSessionFactory,
  });
  await app.register(actionItemRoutes, { db:appDb });
  await app.register(jobRoutes, { jobManager:manager, db:appDb });
  await app.register(buildPriorityRuleRoutes({ store: priorityRuleStore, db: appDb }));
  await app.register(buildProtectedRecipientRoutes(protectedRecipientPolicyPaths));
  await app.register(workspaceRoutes, {
    hindsightStatus:()=>({...hindsightSync.status(),state:hindsightWorker.status().state,worker:hindsightWorker.status(),provider:memoryProvider.status()}),
    db: appDb,
    auditService,
    situationService,
    sessionService,
    pageTokens: workspacePageTokens,
  });
  await app.register(contextRoutes, {
    contextService,
    sessionService,
  });
  await app.register(knowledgeRoutes, {
    sessionService,
    searchService: knowledgeSearch,
    readService: knowledgeRead,
    writeService: knowledgeWrite,
    operationService: knowledgeOperations,
  });
  if (backgroundSync) {
    const contactSyncHours = Number(config.webui.contactSyncHours);
    const contactSyncInitialMinutes = Number(config.webui.contactSyncInitialMinutes);
    const contactsEnabled = !Number.isFinite(contactSyncHours) || contactSyncHours > 0;
    const scheduler = schedulerFactory({
      db: appDb,
      jobManager: manager,
      heartbeatMs: Math.max(10, config.webui.heartbeatSeconds) * 1000,
      inboxIntervalMs: Math.max(10, config.webui.inboxSyncSeconds) * 1000,
      sentIntervalMs: Math.max(10, config.webui.sentSyncSeconds) * 1000,
      contactsEnabled,
      contactsIntervalMs: (contactsEnabled ? contactSyncHours : 6) * 60 * 60_000,
      contactsInitialDelayMs: (Number.isFinite(contactSyncInitialMinutes) && contactSyncInitialMinutes > 0
        ? contactSyncInitialMinutes : 30) * 60_000,
    });
    syncScheduler = scheduler;
    const searchIndexScheduler = searchIndexSchedulerFactory({
      db: appDb,
      dbPath: appDb.path,
      jobManager: manager,
      isIdle: () => manager.current()?.status !== "running",
    });
    const workers = [scheduler, searchIndexScheduler, hindsightWorker];
    let running = false;
    let shuttingDown = false;
    function startWorkers() {
      if (running || shuttingDown || appDb.writesBlockedBy) return;
      running = true;
      for (const worker of workers) worker.start();
    }
    async function stopWorkers() {
      if (!running) return;
      running = false;
      await Promise.all(workers.map(worker => worker.stop()));
      await manager.stop?.({ scheduledOnly: true });
    }
    startWorkers();
    app.addHook("preClose", async () => {
      shuttingDown = true;
      await stopWorkers();
    });
  }

  let updateScheduler;
  app.addHook("onListen", async () => {
    if (!allowUpdateChecks) return;
    updateScheduler = startUpdateScheduler({
      paths: updatePaths,
      discover: discoverUpdate,
      now: updateClock,
      setTimer: setUpdateTimer,
      clearTimer: clearUpdateTimer,
      readContext() {
        const managed = readUpdateConfig();
        if (managed?.enabled !== true) return { config: managed };
        const { activeIdentity } = readInstallation();
        return {
          config: managed,
          activeIdentity,
          canCheck: () => {
            const current = readInstallation();
            return current.canCheck && current.activeIdentity?.version === activeIdentity?.version &&
              current.activeIdentity?.build_id === activeIdentity?.build_id;
          },
        };
      },
    });
  });
  const DATA_VERSION_TRACKER = Symbol("webuiDataVersionTracker");
  const isExcludedRealtimeMutation = (method, pathname) => (
    !pathname.startsWith("/api/")
    || pathname === "/api/local-session/bootstrap"
    || pathname === "/api/knowledge/search"
    || pathname === "/api/knowledge/read"
    || pathname === "/api/priority-rules/history/preview"
    || pathname === "/api/email-templates/render"
    || pathname === "/api/update/check"
    || pathname === "/api/update/apply"
    || isAgentApiPathname(pathname)
    || (method === "PATCH" && pathname.startsWith("/api/compose-sessions/"))
  );

  app.addHook("onRequest", (request, _reply, done) => {
    if (!["POST", "PATCH", "PUT", "DELETE"].includes(request.method)) {
      done();
      return;
    }
    const pathname = new URL(request.raw.url || "/", "http://127.0.0.1").pathname;
    if (isExcludedRealtimeMutation(request.method, pathname)) {
      done();
      return;
    }
    const tracker = { firstBefore: null, lastAfter: null, bumps: 0 };
    request[DATA_VERSION_TRACKER] = tracker;
    enterDataVersionTracking(tracker, done);
  });

  const COMPRESSIBLE_CONTENT_TYPE = /^(?:application\/json|application\/javascript|text\/(?!event-stream)|image\/svg\+xml|application\/xml)/i;
  app.addHook("onSend", async (request, reply, payload) => {
    const tracker = request[DATA_VERSION_TRACKER];
    if (
      reply.statusCode < 400
      && tracker
      && tracker.bumps > 0
      && typeof tracker.firstBefore === "number"
      && typeof tracker.lastAfter === "number"
      && tracker.lastAfter - tracker.firstBefore === tracker.bumps
    ) {
      reply.header("X-Zymail-Data-Version", String(tracker.lastAfter));
      reply.header("X-Zymail-Data-Version-Before", String(tracker.firstBefore));
    }
    if (reply[COMPRESSIBLE_STATIC_ASSET]) {
      // The static handler supplies a weak ETag for both representations.
      // A partial response keeps the byte offsets and length of the original file.
      if (reply.statusCode !== 200 || !acceptsGzip(request.headers["accept-encoding"])) return payload;
      reply.header("Content-Encoding", "gzip");
      reply.removeHeader("Content-Length");
      reply.removeHeader("Accept-Ranges");
      if (request.method === "HEAD") return payload;
      return pipeline(payload, createGzip(), () => {});
    }
    if (
      reply.statusCode >= 200
      && reply.statusCode < 300
      && !reply.getHeader("content-encoding")
      && COMPRESSIBLE_CONTENT_TYPE.test(String(reply.getHeader("content-type") || ""))
      && (typeof payload === "string" || Buffer.isBuffer(payload))
      && Buffer.byteLength(payload) >= MIN_GZIP_BYTES
    ) {
      varyOnAcceptEncoding(reply);
      if (acceptsGzip(request.headers["accept-encoding"])) {
        reply.header("Content-Encoding", "gzip");
        reply.removeHeader("content-length");
        return gzipSync(payload, { level: 6 });
      }
    }
    return payload;
  });

  app.addHook("onResponse", async (request, reply) => {
    if (reply.statusCode >= 400) return;
    if (!["POST", "PATCH", "PUT", "DELETE"].includes(request.method)) return;
    const pathname = new URL(request.raw.url || "/", "http://127.0.0.1").pathname;
    if (isExcludedRealtimeMutation(request.method, pathname)) {
      return;
    }
    const tracker = request[DATA_VERSION_TRACKER];
    if (pathname === "/api/priority-rules/history/apply" && !tracker?.bumps) return;
    const type = tracker && tracker.bumps > 0
      ? "data_version"
      : pathname.includes("draft") || pathname.includes("compose")
        ? "draft_changed"
        : pathname.includes("jobs") || pathname.includes("sync")
          ? "sync_status"
          : "data_version";
    realtimeBus.notify(type);
  });

  app.addHook("preClose", async () => {
    if (ownsRuntimeManager) {
      await runtimeManager.close({ graceMs: 1500 });
    }
    desktopEvents.close();
    realtimeBus.close();
    await updateScheduler?.stop();
    await manager.stop?.();
  });

  app.setNotFoundHandler(async (request, reply) => {
    const pathname = new URL(request.raw.url, "http://127.0.0.1").pathname;
    if (pathname === "/api" || pathname.startsWith("/api/")) {
      return reply.code(404).send({ code: "NOT_FOUND", message: "API route not found" });
    }
    const html = await loadIndexHtml();
    return reply
      .type("text/html; charset=utf-8")
      .header("Cache-Control", "no-store")
      .header("X-Content-Type-Options", "nosniff")
      .send(html);
  });

  return app;
}

function acceptsGzip(header) {
  const weights = new Map();
  for (const entry of String(header ?? "").split(",")) {
    const match = /^\s*(gzip|x-gzip|identity|\*)\s*(?:;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/i.exec(entry);
    if (match) weights.set(match[1].toLowerCase(), Number(match[2] ?? 1));
  }
  const gzip = weights.get("gzip") ?? weights.get("x-gzip") ?? weights.get("*") ?? 0;
  return gzip > 0 && gzip >= (weights.get("identity") ?? 0);
}

function varyOnAcceptEncoding(reply) {
  const vary = String(reply.getHeader("Vary") ?? "");
  if (!vary.split(",").some((field) => ["*", "accept-encoding"].includes(field.trim().toLowerCase()))) {
    reply.header("Vary", vary ? `${vary}, Accept-Encoding` : "Accept-Encoding");
  }
}

import { config } from "../../config.js";

function openLocalUrl(url) {
  const command = process.platform === "darwin"
    ? ["open", [url]]
    : process.platform === "win32"
      ? ["cmd", ["/c", "start", "", url]]
      : ["xdg-open", [url]];
  const child = spawn(command[0], command[1], { detached: true, stdio: "ignore" });
  child.unref();
}

export async function startWebui({
  port = config.webui?.port ?? 12345,
  openBrowser = config.webui?.openBrowser ?? true,
  serverFactory = buildWebuiServer,
  stdinHandshake = false,
  localApiToken,
} = {}) {
  if (stdinHandshake) {
    const handshake = await readRuntimeStdinHandshake(process.stdin);
    if (!handshake) {
      throw new Error("RUNTIME_STDIN_HANDSHAKE_REQUIRED: --stdin-handshake requires a valid JSON handshake on stdin");
    }
  }
  let app;
  let closing;
  let signalReceived = false;

  function removeSignalListeners() {
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
  }

  function stop() {
    removeSignalListeners();
    closing ??= app.close();
    return closing;
  }

  function onSignal() {
    signalReceived = true;
    removeSignalListeners();
    if (app) {
      void stop().catch(() => {});
    }
  }

  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);

  try {
    app = await serverFactory({
      distDir: WEBUI_DIST,
      backgroundSync: config.webui.backgroundSync,
      allowUpdateChecks: true,
      strictHost: true,
      localApiToken,
    });
    app.addHook("onClose", async () => {
      removeSignalListeners();
    });
    if (signalReceived) {
      await stop().catch(() => {});
      return app;
    }
    await app.listen({ host: "127.0.0.1", port });
    if (signalReceived) {
      await stop().catch(() => {});
      return app;
    }

    const address = app.server.address();
    const listeningPort = typeof address === "object" && address ? address.port : port;
    if (app.localSessionService) {
      app.localSessionService.setListeningHosts([`127.0.0.1:${listeningPort}`]);
      app.localSessionService.enableStrictHost();
    }
    if (app.humanComposeService) {
      void app.humanComposeService.reconcileStagedMaterial().catch(() => {});
    }
    const url = `http://127.0.0.1:${listeningPort}`;
    console.log(`ZyMail WebUI is available at ${url}`);
    if (openBrowser) openLocalUrl(url);
    return app;
  } catch (error) {
    removeSignalListeners();
    if (app) await stop().catch(() => {});
    throw error;
  }
}
