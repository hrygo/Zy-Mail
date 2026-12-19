import { randomBytes } from "node:crypto";
import { addAbortListener } from "node:events";
import http from "node:http";
import { accessSync, constants, lstatSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { normalizeHostConfig } from "../../packages/dsh-mail/src/config.mjs";
import { readProductInfo } from "../../packages/dsh-mail/src/launch.mjs";
import { ENTRY_PROFILE, loadBundledSkill, SKILL_NAME } from "../../packages/dsh-mail/src/skill.mjs";
import { invokeGrantedCli } from "./dsh-granted-cli.js";
import { checkGrantReference, grantRequired, managedDshCall } from "./dsh-transport.js";
import { managedError } from "./lease.js";
import { exactObject, matches, pathInput, SHARED_PROTOCOL, SHA256 } from "./protocol.js";

export const name = "dsh-mail";
export const clientId = "dsh-coremail";
export const inject = ["agents", "profileContext"];
export const MOUNT_HEADER = "x-dsh-mail-mount";
const EMAIL_ROUTE = "/api/dsh-mail/email";
const CLIENT_ROUTE_PREFIX = "/api/dsh-mail/managed-client/";
const APP_ROUTE_PREFIX = "/api/dsh-mail/app";
const ALLOWED_APP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
const REGULAR_BODY_LIMIT_BYTES = 50 * 1024 * 1024;
const ATTACHMENT_BODY_LIMIT_BYTES = 512 * 1024 * 1024;
const HOP_BY_HOP_HEADERS = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade",
]);
const ADAPTER_ROOT = fileURLToPath(new URL("../..", import.meta.url));

function invalidConfig() {
  return managedError("MANAGED_DSH_CONFIG_INVALID", "Coremail requires the matching prepared DSH bundle and explicit runtime");
}

function canonicalPath(value, directory = false) {
  if (!pathInput(value)) throw invalidConfig();
  const expected = resolve(value);
  const actual = realpathSync(expected);
  const same = process.platform === "win32" ? actual.toLowerCase() === expected.toLowerCase() : actual === expected;
  const info = lstatSync(actual);
  if (!same || !(directory ? info.isDirectory() : info.isFile())) throw invalidConfig();
  return actual;
}

function readManifest(file) {
  const path = canonicalPath(file);
  if (lstatSync(path).size > 65536) throw invalidConfig();
  return JSON.parse(readFileSync(path, "utf8"));
}

function checkDshVersion(root, version) {
  const plugin = readManifest(join(root, "packages", name, "package.json"));
  if (plugin.name !== clientId || plugin.version !== version || plugin.dependencies?.zymail !== version
    || plugin.dsh?.bundle?.patch !== "./cordis.patch.yml" || plugin.dsh?.client?.platform !== "web") {
    throw invalidConfig();
  }
}

function validateConfig(value) {
  try {
    const fields = ["protocol", "install", "owner", "instance", "grant", "zyMailRoot", "nodePath"];
    if (value?.protocol === SHARED_PROTOCOL) fields.push("store_id");
    if (!exactObject(value, fields, ["clientSha256"])
      || (value.clientSha256 !== undefined && !matches(SHA256, value.clientSha256))) {
      throw invalidConfig();
    }
    const { zyMailRoot, nodePath, clientSha256, ...grant } = value;
    const paths = normalizeHostConfig({ zyMailRoot, nodePath });
    if (paths.issues.length || paths.zyMailRoot !== zyMailRoot || paths.nodePath !== nodePath) throw invalidConfig();
    const root = canonicalPath(zyMailRoot, true);
    const node = canonicalPath(nodePath);
    accessSync(node, constants.X_OK);
    const reference = checkGrantReference(grant);
    const manifest = canonicalPath(join(root, "package.json"));
    if (lstatSync(manifest).size > 65536) throw invalidConfig();
    const product = readProductInfo(root);
    if (!product.ok || product.version !== reference.install.version) throw invalidConfig();
    canonicalPath(product.cliPath);
    checkDshVersion(root, reference.install.version);
    checkDshVersion(ADAPTER_ROOT, reference.install.version);
    const skill = loadBundledSkill(join(root, "skill"));
    if (!skill.ok || skill.name !== SKILL_NAME) throw invalidConfig();
    return { node, reference, root, clientSha256 };
  } catch {
    throw invalidConfig();
  }
}

function connectionStatus(req, getConnection) {
  let connection;
  try {
    connection = getConnection();
  } catch {
    return 503;
  }
  // DSH 0.3 replaced requestRejection with admit, which returns a
  // PeerAdmission: { peer } when admitted, { rejection } when denied. Older
  // Hosts expose only requestRejection. Accept both contracts; a Promise or an
  // unusable connection is not an authorization result, so it fails closed.
  const request = { headers: req.headers ?? {} };
  const admits = typeof connection?.admit === "function";
  const rejects = typeof connection?.requestRejection === "function";
  if (!admits && !rejects) return 503;
  let rejection;
  try {
    if (admits) {
      const admission = connection.admit(request);
      if (admission !== null && typeof admission === "object" && typeof admission.then === "function") return 503;
      if (admission === null || typeof admission !== "object" || admission.rejection === undefined) return 0;
      rejection = admission.rejection;
    } else {
      rejection = connection.requestRejection(request);
      if (rejection !== null && typeof rejection === "object" && typeof rejection.then === "function") return 503;
      if (rejection === null || rejection === undefined) return 0;
    }
  } catch {
    return 503;
  }
  if (typeof rejection === "number") return rejection === 401 ? 401 : 403;
  return rejection?.status === 401 ? 401 : 403;
}

function respond(res, status, body) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-content-type-options", "nosniff");
  res.end(JSON.stringify(body));
}

function errorResponse(res, status, code) {
  respond(res, status, { error: { code } });
}

function sameOrigin(req) {
  const { origin, host, "sec-fetch-site": site } = req.headers ?? {};
  if (site !== undefined && site !== "same-origin" && site !== "none") return false;
  if (origin === undefined) return true;
  const parsed = typeof origin === "string" && URL.parse(origin);
  return Boolean(parsed && ["http:", "https:"].includes(parsed.protocol) && parsed.origin === origin && parsed.host === host);
}

function scriptResponse(res, body) {
  res.statusCode = 200;
  res.setHeader("content-type", "application/javascript; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("cross-origin-resource-policy", "same-origin");
  res.end(body);
}

function panelState(data) {
  return {
    schema_version: 1,
    runtime: { state: "ready", version: data.version },
    configuration: { state: "ready" },
    session: { state: data.mailbox === "authenticated" ? "ready" : "login_required" },
    webui: { state: "running", url: null },
    recent_mails: [],
    next_action: null,
  };
}

function isAttachmentStreamPath(upstreamPathname) {
  return upstreamPathname.startsWith("/api/attachments/")
    || /^\/api\/emails\/[^/]+\/attachments(?:\/|$)/.test(upstreamPathname)
    || upstreamPathname === "/api/files/content";
}

function filterZymailCookie(cookieHeader) {
  if (typeof cookieHeader !== "string" || !cookieHeader) return "";
  const kept = [];
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith("zymail_local_session=")) kept.push(trimmed);
  }
  return kept.join("; ");
}

function buildUpstreamHeaders(rawHeaders, targetPort, proxyToken, localApiToken = null) {
  const headers = {};
  for (const [key, value] of Object.entries(rawHeaders ?? {})) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    if (lower === "authorization" || lower === "x-api-key" || lower.startsWith("x-dsh-") || lower.startsWith("x-coremail-")) {
      continue;
    }
    if (lower === "cookie") {
      const filtered = filterZymailCookie(Array.isArray(value) ? value.join("; ") : String(value));
      if (filtered) headers.cookie = filtered;
      continue;
    }
    if (lower === "host" || lower === "origin" || lower === "referer") continue;
    headers[lower] = value;
  }
  headers.host = `127.0.0.1:${targetPort}`;
  if (rawHeaders?.origin !== undefined) {
    headers.origin = `http://127.0.0.1:${targetPort}`;
  }
  headers["x-coremail-proxy-prefix"] = APP_ROUTE_PREFIX;
  headers["x-coremail-proxy-token"] = proxyToken;
  // Only the Host may hold the upstream sidecar's ephemeral local API token.
  // The browser never sees it: forged client headers are stripped above and
  // the value is injected here on the server side.
  if (typeof localApiToken === "string" && localApiToken.length > 0) {
    headers["x-coremail-local-token"] = localApiToken;
  }
  return headers;
}

function normalizeProxyPathname(rawPathname) {
  try {
    return decodeURIComponent(rawPathname).replace(/\/{2,}/g, "/");
  } catch {
    return null;
  }
}

function isBlockedSessionImportPath(pathname) {
  const normalized = normalizeProxyPathname(pathname);
  if (normalized === null) return true;
  return normalized === "/api/auth/session-import" || normalized.startsWith("/api/auth/session-import/");
}

async function proxyAppRequest(req, res, url, { targetPort, proxyToken, localApiToken = null, live, lifetimeSignal, requestImpl = http.request }) {
  if (!ALLOWED_APP_METHODS.has(req.method)) {
    errorResponse(res, 405, "MAIL_METHOD_NOT_ALLOWED");
    return;
  }
  const suffix = url.pathname.slice(APP_ROUTE_PREFIX.length) || "/";
  const upstreamPathname = suffix.startsWith("/") ? suffix : `/${suffix}`;
  if (isBlockedSessionImportPath(upstreamPathname)) {
    errorResponse(res, 403, "FORBIDDEN");
    return;
  }
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    errorResponse(res, 503, "MAIL_UPSTREAM_UNAVAILABLE");
    return;
  }
  const maxBodyBytes = isAttachmentStreamPath(upstreamPathname) ? ATTACHMENT_BODY_LIMIT_BYTES : REGULAR_BODY_LIMIT_BYTES;
  const rawContentLength = req.headers?.["content-length"];
  if (rawContentLength !== undefined) {
    const declared = Number(rawContentLength);
    if (!Number.isFinite(declared) || declared < 0 || declared > maxBodyBytes) {
      errorResponse(res, 413, "PAYLOAD_TOO_LARGE");
      return;
    }
  }

  const upstreamPath = `${upstreamPathname}${url.search}`;
  const upstreamHeaders = buildUpstreamHeaders(req.headers, targetPort, proxyToken, localApiToken);

  await new Promise((resolveDone) => {
    let settled = false;
    let upstreamClosed = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      lifetimeSignal?.removeEventListener?.("abort", onAbort);
      req.off?.("aborted", onReqAborted);
      res.off?.("close", onResponseClose);
      resolveDone();
    };

    const upstreamReq = requestImpl({
      hostname: "127.0.0.1",
      port: targetPort,
      path: upstreamPath,
      method: req.method,
      headers: upstreamHeaders,
      agent: false,
    }, (upstreamRes) => {
      if (!live()) {
        upstreamRes.destroy();
        if (!res.headersSent) errorResponse(res, 403, "MANAGED_GRANT_REQUIRED");
        else res.end();
        finish();
        return;
      }
      res.statusCode = upstreamRes.statusCode ?? 502;
      for (const [key, value] of Object.entries(upstreamRes.headers ?? {})) {
        if (value === undefined) continue;
        const lower = key.toLowerCase();
        if (HOP_BY_HOP_HEADERS.has(lower)) continue;
        res.setHeader(key, value);
      }
      const isSse = String(upstreamRes.headers?.["content-type"] ?? "").toLowerCase().includes("text/event-stream");
      if (isSse) res.flushHeaders?.();
      upstreamRes.on("data", (chunk) => {
        if (!live()) {
          upstreamRes.destroy();
          res.end();
          finish();
          return;
        }
        res.write(chunk);
      });
      upstreamRes.on("end", () => {
        res.end();
        finish();
      });
      upstreamRes.on("error", () => {
        if (!res.headersSent) errorResponse(res, 502, "MAIL_UPSTREAM_ERROR");
        else res.end();
        finish();
      });
    });

    const destroyUpstream = () => {
      upstreamClosed = true;
      upstreamReq.destroy();
    };

    const onAbort = () => {
      destroyUpstream();
      if (!res.headersSent) errorResponse(res, 403, "MANAGED_GRANT_REQUIRED");
      else res.end();
      finish();
    };
    const onReqAborted = () => {
      destroyUpstream();
      finish();
    };
    const onResponseClose = () => {
      if (!res.writableEnded) destroyUpstream();
      finish();
    };
    lifetimeSignal?.addEventListener?.("abort", onAbort, { once: true });
    req.on?.("aborted", onReqAborted);
    res.on?.("close", onResponseClose);

    upstreamReq.on("error", () => {
      upstreamClosed = true;
      if (!res.headersSent) errorResponse(res, 502, "MAIL_UPSTREAM_UNAVAILABLE");
      finish();
    });

    let bodyBytes = 0;
    if (typeof req.on === "function" && !req.readableEnded) {
      req.on("data", (chunk) => {
        if (upstreamClosed || upstreamReq.destroyed) return;
        const len = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk));
        bodyBytes += len;
        if (bodyBytes > maxBodyBytes) {
          destroyUpstream();
          req.pause?.();
          req.destroy?.();
          if (!res.headersSent) errorResponse(res, 413, "PAYLOAD_TOO_LARGE");
          finish();
          return;
        }
        upstreamReq.write(chunk);
      });
      req.on("end", () => {
        if (!upstreamClosed && !upstreamReq.destroyed) upstreamReq.end();
      });
      req.on("error", () => {
        destroyUpstream();
        if (!res.headersSent) errorResponse(res, 400, "MAIL_REQUEST_ABORTED");
        finish();
      });
    } else {
      upstreamReq.end();
    }
  });
}

export function createRoute({ mount, clientSha256, root, call, live, getConnection, proxyToken, getUpstreamPort, getUpstreamLocalApiToken, lifetimeSignal, requestImpl }) {
  return async function route(req, res) {
    const rejected = connectionStatus(req, getConnection);
    if (rejected) {
      errorResponse(res, rejected, rejected === 503 ? "MAIL_CONNECTION_UNAVAILABLE" : "MAIL_REQUEST_REJECTED");
      return;
    }
    if (!live() || !sameOrigin(req)) {
      errorResponse(res, 403, "MANAGED_GRANT_REQUIRED");
      return;
    }
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      if (!req.url.startsWith("/") || req.url.startsWith("//")) {
        errorResponse(res, 404, "MAIL_NOT_FOUND");
        return;
      }
      if (isBlockedSessionImportPath(url.pathname)) {
        errorResponse(res, 403, "FORBIDDEN");
        return;
      }
      if (url.pathname === APP_ROUTE_PREFIX || url.pathname.startsWith(`${APP_ROUTE_PREFIX}/`)) {
        const targetPort = typeof getUpstreamPort === "function" ? getUpstreamPort() : null;
        const localApiToken = typeof getUpstreamLocalApiToken === "function" ? await getUpstreamLocalApiToken() : null;
        await proxyAppRequest(req, res, url, { targetPort, proxyToken, localApiToken, live, lifetimeSignal, requestImpl });
        return;
      }
      if (req.method !== "GET") {
        errorResponse(res, 405, "MAIL_METHOD_NOT_ALLOWED");
        return;
      }
      if (url.pathname.startsWith(CLIENT_ROUTE_PREFIX)) {
        if (!mount.client_url || req.url !== mount.client_url) {
          errorResponse(res, 403, "MANAGED_GRANT_REQUIRED");
          return;
        }
        await call("status");
        if (!live()) throw grantRequired();
        const { renderManagedDshClient } = await import("./dsh-client.js");
        if (!live()) throw grantRequired();
        const body = renderManagedDshClient({ runtimeRoot: root, mountId: mount.mount_id, clientSha256 });
        if (!live()) throw grantRequired();
        scriptResponse(res, body);
        return;
      }
      if (url.pathname !== EMAIL_ROUTE) {
        errorResponse(res, 404, "MAIL_NOT_FOUND");
        return;
      }
      if (req.headers?.[MOUNT_HEADER] !== mount.mount_id) {
        errorResponse(res, 403, "MANAGED_GRANT_REQUIRED");
        return;
      }
      const search = url.searchParams.get("q");
      const body = search
        ? { recent_mails: (await call("search", { query: search })).matches }
        : panelState(await call("status"));
      if (!live()) throw grantRequired();
      respond(res, 200, body);
    } catch (error) {
      const code = live() ? error?.code : "MANAGED_GRANT_REQUIRED";
      if (code === "MANAGED_GRANT_REQUIRED") errorResponse(res, 403, code);
      else if (code === "MANAGED_LOGIN_REQUIRED") errorResponse(res, 409, code);
      else if (code === "INPUT_INVALID") errorResponse(res, 400, code);
      else errorResponse(res, 503, "MAIL_STATE_FAILED");
    }
  };
}

function managedSkill(mountId) {
  const description = "通过当前 Coremail 受管 Host 查看状态和搜索邮件摘要。";
  const content = [
    "---",
    "name: " + SKILL_NAME,
    "description: " + description,
    "metadata:",
    "  entry-profile: " + ENTRY_PROFILE,
    "---",
    "",
    '# Coremail',
    "",
    '调用 `zymail_cli`，传入 `action: "status"` 和 `mount_id: "' + mountId + '"` 查看当前状态。',
    '搜索时使用 `action: "search"`、同一个 `mount_id`，并在 `query` 中传入关键词。',
    '授权已撤回时停止操作，由宿主重新启用。',
    "",
  ].join("\n");
  return {
    name: SKILL_NAME, description, source: "runtime", content,
    invocation: { modelInvocable: true, userInvocable: true },
  };
}

function findOwner(ctx, owner) {
  try {
    if (ctx.get("profileContext")?.name !== owner.profile_id) return null;
    const agent = ctx.get("agents")?.get(owner.session_id);
    if (agent?.session?.header?.id !== owner.session_id || agent.lifetimeSignal?.aborted) return null;
    return agent;
  } catch {
    return null;
  }
}

function currentGrant(isActive) {
  if (!isActive) return true;
  try {
    const active = isActive();
    if (active instanceof Promise) void active.catch(() => {});
    return active === true;
  } catch {
    return false;
  }
}

export async function apply(ctx, config, lifecycle = {}) {
  if (!lifecycle || typeof lifecycle !== "object") throw invalidConfig();
  const { signal, isActive } = lifecycle;
  if ((signal !== undefined && !(signal instanceof AbortSignal))
    || (isActive !== undefined && typeof isActive !== "function")) throw invalidConfig();
  const { node, reference, root, clientSha256 } = validateConfig(config);
  const owner = reference.owner;
  const agent = findOwner(ctx, owner);
  if (typeof agent?.ctx?.plugin !== "function") throw grantRequired();
  const mountId = randomBytes(24).toString("hex");
  const proxyToken = randomBytes(24).toString("hex");
  const revocation = AbortSignal.any([signal, agent.lifetimeSignal].filter(input => input instanceof AbortSignal));
  const lifetime = new AbortController();
  const withdrawn = Promise.withResolvers();
  const cleanup = [];
  let fiber, disposal;
  const release = callback => {
    try { void Promise.resolve(callback()).catch(() => {}); }
    catch { /* Continue withdrawing the other Host effects. */ }
  };
  const own = disposer => {
    if (typeof disposer !== "function") return;
    if (lifetime.signal.aborted) release(disposer);
    else cleanup.push(disposer);
  };
  const withdraw = () => {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    withdrawn.resolve();
    while (cleanup.length) release(cleanup.pop());
  };
  const dispose = () => {
    withdraw();
    if (fiber && !disposal) disposal = Promise.resolve().then(() => fiber.dispose());
    return disposal;
  };
  const cancel = () => { void dispose()?.catch(() => {}); };
  const live = () => {
    if (lifetime.signal.aborted) return false;
    if (revocation.aborted || !currentGrant(isActive)) {
      cancel();
      return false;
    }
    return !lifetime.signal.aborted && findOwner(ctx, owner) === agent;
  };
  const requireLive = () => { if (!live()) throw grantRequired(); };
  const toolOutput = {
    schema: { type: "object" },
    render(_args, value) {
      requireLive();
      return [{ type: "text", text: JSON.stringify(value) }];
    },
  };
  const mount = Object.freeze({
    mount_id: mountId, client_id: clientId, header: MOUNT_HEADER,
    ...clientSha256 ? { client_url: CLIENT_ROUTE_PREFIX + mountId + ".js" } : {},
  });
  const requireCaller = execution => { if (!live() || execution?.agent !== agent) throw grantRequired(); };
  const operation = async (invoke, signal) => {
    requireLive();
    const active = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
    try {
      active.throwIfAborted();
      const result = await invoke(active);
      requireLive();
      active.throwIfAborted();
      return result;
    } catch (error) {
      requireLive();
      if (signal?.aborted) {
        throw managedError("MANAGED_CANCELED", "The Coremail request was canceled");
      }
      throw error;
    }
  };
  const call = (action, { query, signal } = {}) => operation(active => managedDshCall(reference, action, { query, signal: active }), signal);

  const subscription = addAbortListener(revocation, cancel);
  own(() => subscription[Symbol.dispose]());
  if (!live()) {
    cancel();
    throw grantRequired();
  }
  try {
    own(ctx.effect(() => dispose));
    requireLive();
    let mounted = false;
    fiber = agent.ctx.plugin({ name: "coremail-managed-agent", inject: ["tools", "skills"], apply(scoped) {
      requireLive();
      scoped.effect(() => withdraw);
      requireLive();
      own(scoped.tools.register({
        name: "zymail_status",
        description: "报告当前 Coremail 受管实例的版本、健康和邮箱会话状态。",
        parameters: { type: "object", properties: {}, additionalProperties: false },
        output: toolOutput,
        async execute(_args, execution) {
          requireCaller(execution);
          const result = await call("status", { signal: execution.signal });
          requireCaller(execution);
          return result;
        },
      }));
      requireLive();
      own(scoped.tools.register({
        name: "zymail_cli",
        description: "在当前 DSH 会话内执行 Coremail 状态或邮件摘要查询命令。",
        parameters: { type: "object", required: ["action", "mount_id"], additionalProperties: false, properties: {
          action: { enum: ["status", "search"] }, mount_id: { type: "string", pattern: "^[a-f0-9]{48}$" },
          query: { type: "string", maxLength: 80 },
        } },
        output: toolOutput,
        async execute(args, execution) {
          requireCaller(execution);
          if (args?.mount_id !== mountId) throw grantRequired();
          const { mount_id: _mount, ...command } = args;
          const result = await operation(signal => invokeGrantedCli(node, reference, command, signal), execution.signal);
          requireCaller(execution);
          return result;
        },
      }));
      requireLive();
      own(scoped.skills.register(managedSkill(mountId)));
      requireLive();
      mounted = true;
    } });
    requireLive();
    await Promise.race([fiber.await(), withdrawn.promise]);
    if (!mounted || fiber.error) throw grantRequired();
    requireLive();
    own(ctx.provide("zymail", Object.freeze({ managedMount: () => live() ? mount : null })));
    requireLive();
    own(ctx.inject(["webServer", "connection"], webCtx => {
      if (!live()) return;
      // admit() reads the connection.authentication sub-service, which Cordis
      // only exposes to a fiber that declares it. Resolve the handle from a
      // scope that declares both; a host without the sub-service keeps the
      // plain handle for the legacy requestRejection fallback.
      let admitted = null;
      webCtx.inject(["connection", "connection.authentication"], connectionCtx => {
        admitted = connectionCtx.connection;
      });
      try {
        const web = webCtx.webServer ?? webCtx.get?.("webServer");
        if (!live()) return;
        own(web.register({
          kind: "prefix", path: "/api/dsh-mail",
          handler: createRoute({
            mount,
            clientSha256,
            root,
            call,
            live,
            getConnection: () => admitted ?? webCtx.get?.("connection"),
            proxyToken,
            getUpstreamPort: () => reference?.instance?.port ?? null,
            lifetimeSignal: lifetime.signal,
          }),
        }));
      } catch (error) {
        cancel();
        throw error;
      }
    }));
    requireLive();
  } catch {
    if (lifetime.signal.aborted) cancel();
    else await Promise.resolve(dispose()).catch(() => {});
    throw managedError("MANAGED_DSH_MOUNT_FAILED", "Coremail could not register the managed Host effects");
  }
  return Object.freeze({ ...mount, dispose });
}

export default { name, inject, apply };
