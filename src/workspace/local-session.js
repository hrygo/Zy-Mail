import { createHash, randomBytes as defaultRandomBytes, timingSafeEqual } from "node:crypto";

import { newPublicId } from "./ids.js";
import { WorkspaceError } from "./errors.js";
import { constantTimeEqualToken } from "../auth/runtime-handshake.js";

const COOKIE_NAME = "zymail_local_session";
const DEFAULT_IDLE_MS = 12 * 60 * 60 * 1000;
const DEFAULT_ABSOLUTE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_NONCE_TTL_MS = 5 * 60 * 1000;
const MAX_NONCES = 1024;
const MAX_BOOTSTRAP_ATTEMPTS = 20;

function secretHash(value) {
  return createHash("sha256").update(value, "utf8").digest();
}

function equalSecret(value, expected) {
  const actualHash = secretHash(value);
  const expectedHash = Buffer.isBuffer(expected) ? expected : Buffer.from(expected, "hex");
  return actualHash.length === expectedHash.length && timingSafeEqual(actualHash, expectedHash);
}

function fail(code, message, options = {}) {
  throw new WorkspaceError(code, `${code}: ${message}`, {
    ...options,
    status: options.status ?? 400,
  });
}

function isLoopbackHost(host) {
  return /^(?:127\.0\.0\.1|\[::1\]):(?:[1-9]\d{0,4})$/.test(host)
    && Number(host.match(/:(\d+)$/)?.[1]) <= 65535;
}

function asHostSet(hosts) {
  if (!Array.isArray(hosts)) throw new TypeError("allowedHosts must be an array");
  return new Set(hosts.filter((host) => typeof host === "string"));
}

function requestCookie(headers) {
  if (!headers) return "";
  if (typeof headers.get === "function") return headers.get("cookie") || "";
  return headers.cookie || headers.Cookie || "";
}

function extractCookie(cookieHeader) {
  for (const part of String(cookieHeader).split(";")) {
    const [name, ...valueParts] = part.trim().split("=");
    if (name === COOKIE_NAME) return valueParts.join("=");
  }
  return "";
}

function contentTypeIsJson(contentType) {
  return typeof contentType === "string" && contentType.split(";", 1)[0].trim().toLowerCase() === "application/json";
}

export function createLocalSessionService({
  clock = () => Date.now(),
  randomBytes = defaultRandomBytes,
  idleMs = DEFAULT_IDLE_MS,
  absoluteMs = DEFAULT_ABSOLUTE_MS,
  nonceTtlMs = DEFAULT_NONCE_TTL_MS,
  allowedHosts = [],
  secure = false,
  proxyToken = null,
  localApiToken = null,
} = {}) {
  if (!Number.isSafeInteger(idleMs) || idleMs <= 0 || !Number.isSafeInteger(absoluteMs) || absoluteMs < idleMs) {
    throw new TypeError("Invalid LocalSession lifetime");
  }

  let listeningHosts = asHostSet(allowedHosts);
  let generation = randomBytes(16).toString("hex");
  let strictHost = true;
  const nonces = new Map();
  const sessions = new Map();
  const attempts = new Map();

  function bytes(length) {
    const value = randomBytes(length);
    if (!Buffer.isBuffer(value) || value.length < length) throw new TypeError("Random source returned too few bytes");
    return value.subarray(0, length);
  }

  function requestId() {
    return newPublicId("req", (length) => bytes(length));
  }

  function prune(now = clock()) {
    for (const [key, item] of nonces) if (item.expiresAt <= now || item.generation !== generation) nonces.delete(key);
    for (const [key, item] of sessions) if (item.absoluteExpiresAt <= now || item.generation !== generation) sessions.delete(key);
    for (const [host, item] of attempts) if (item.resetAt <= now) attempts.delete(host);
  }

  function validateHost(host) {
    const value = typeof host === "string" ? host : "";
    const ok = value.length > 0
      && value.length <= 255
      && !/[\s,\/\\@]/.test(value)
      && isLoopbackHost(value)
      && listeningHosts.has(value);
    return ok ? { ok: true, host: value } : { ok: false, code: "INVALID_HOST" };
  }

  function requireHost(host) {
    const result = validateHost(host);
    if (!result.ok) fail("INVALID_HOST", "Request host is not an actual local listener", { status: 403 });
    return result.host;
  }

  function issueBootstrapNonce(host) {
    const boundHost = requireHost(host);
    prune();
    if (nonces.size >= MAX_NONCES) fail("BOOTSTRAP_RATE_LIMITED", "Too many pending bootstrap attempts", { status: 429, retryable: true });
    const nonce = bytes(32).toString("base64url");
    nonces.set(secretHash(nonce).toString("hex"), {
      host: boundHost,
      generation,
      expiresAt: clock() + nonceTtlMs,
    });
    return nonce;
  }

  function checkOrigin(origin, host) {
    if (origin === undefined) return;
    const expected = `${secure ? "https" : "http"}://${host}`;
    if (origin !== expected) fail("INVALID_BOOTSTRAP_REQUEST", "Origin is not the local listener", { status: 403 });
  }

  function bootstrap({
    host,
    origin,
    fetchSite,
    contentType,
    nonce,
    clientKind,
    proxyPrefix,
    proxyToken: providedProxyToken,
    localApiToken: providedLocalToken,
  } = {}) {
    const boundHost = requireHost(host);
    const now = clock();
    prune(now);
    const attempt = attempts.get(boundHost) || { count: 0, resetAt: now + 60_000 };
    attempt.count += 1;
    attempts.set(boundHost, attempt);
    if (attempt.count > MAX_BOOTSTRAP_ATTEMPTS) fail("BOOTSTRAP_RATE_LIMITED", "Bootstrap rate limit exceeded", { status: 429, retryable: true });
    if (!contentTypeIsJson(contentType) || clientKind !== "local" || (fetchSite !== undefined && fetchSite !== "same-origin") || typeof nonce !== "string") {
      fail("INVALID_BOOTSTRAP_REQUEST", "Bootstrap request shape or headers are invalid", { status: 400 });
    }
    checkOrigin(origin, boundHost);

    let cookiePath = "/";
    if (proxyPrefix !== undefined) {
      if (proxyPrefix !== "/api/dsh-mail/app") {
        fail("INVALID_PROXY_TOKEN", "Proxy token or prefix is invalid", { status: 403 });
      }
      // The proxy token is authoritative whenever this service is configured
      // for one; a valid localApiToken never substitutes for a mismatched
      // proxy token. A service that only knows its own local API token (for
      // example a standalone desktop sidecar reached through a host proxy)
      // must prove that token instead. A tokenless loopback service relies on
      // strict Host validation plus the one-time bootstrap nonce.
      const hasProxyToken = typeof proxyToken === "string" && proxyToken.length > 0;
      const hasLocalToken = typeof localApiToken === "string" && localApiToken.length > 0;
      if (hasProxyToken) {
        if (!constantTimeEqualToken(providedProxyToken, proxyToken)) {
          fail("INVALID_PROXY_TOKEN", "Proxy token or prefix is invalid", { status: 403 });
        }
      } else if (hasLocalToken && !constantTimeEqualToken(providedLocalToken, localApiToken)) {
        fail("INVALID_PROXY_TOKEN", "Proxy token or prefix is invalid", { status: 403 });
      }
      cookiePath = "/api/dsh-mail/app";
    }

    const nonceKey = secretHash(nonce).toString("hex");
    const pending = nonces.get(nonceKey);
    if (!pending || pending.host !== boundHost || pending.generation !== generation || pending.expiresAt <= now || !equalSecret(nonce, nonceKey)) {
      fail("INVALID_BOOTSTRAP_NONCE", "Bootstrap nonce is invalid or already consumed", { status: 401 });
    }
    nonces.delete(nonceKey);

    const rawSession = bytes(32).toString("base64url");
    const sessionKey = secretHash(rawSession).toString("hex");
    const absoluteExpiresAt = now + absoluteMs;
    sessions.set(sessionKey, {
      generation,
      createdAt: now,
      lastSeenAt: now,
      absoluteExpiresAt,
      idleExpiresAt: now + idleMs,
    });
    const request_id = requestId();
    const maxAge = Math.floor(absoluteMs / 1000);
    const set_cookie = `${COOKIE_NAME}=${rawSession}; HttpOnly; SameSite=Strict; Path=${cookiePath}; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
    return {
      authenticated: true,
      expires_at: new Date(absoluteExpiresAt).toISOString(),
      request_id,
      cookie: `${COOKIE_NAME}=${rawSession};`,
      set_cookie,
    };
  }

  function authenticate(request = {}) {
    const host = request.host || request.headers?.host;
    const hostResult = validateHost(host);
    if (!hostResult.ok) return { ok: false, code: "INVALID_HOST" };
    prune();
    const rawSession = extractCookie(requestCookie(request.headers));
    if (!rawSession || !/^[A-Za-z0-9_-]{32,}$/.test(rawSession)) return { ok: false, code: "LOCAL_SESSION_REQUIRED" };
    const key = secretHash(rawSession).toString("hex");
    const session = sessions.get(key);
    const now = clock();
    if (!session || session.generation !== generation || session.absoluteExpiresAt <= now || session.idleExpiresAt <= now) {
      if (session) sessions.delete(key);
      return { ok: false, code: "LOCAL_SESSION_INVALID" };
    }
    session.lastSeenAt = now;
    session.idleExpiresAt = now + idleMs;
    return {
      ok: true,
      generation: session.generation,
      expires_at: new Date(session.absoluteExpiresAt).toISOString(),
    };
  }

  function rotateGeneration() {
    generation = bytes(16).toString("hex");
    nonces.clear();
    sessions.clear();
    attempts.clear();
    return generation;
  }

  return {
    get generation() { return generation; },
    get cookieName() { return COOKIE_NAME; },
    get strictHost() { return strictHost; },
    enableStrictHost() { strictHost = true; return strictHost; },
    disableStrictHostForTests() { strictHost = false; return strictHost; },
    setListeningHosts(hosts) { listeningHosts = asHostSet(hosts); return [...listeningHosts]; },
    validateHost,
    issueBootstrapNonce,
    bootstrap,
    authenticate,
    rotateGeneration,
  };
}
