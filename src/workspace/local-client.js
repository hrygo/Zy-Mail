import { WorkspaceError } from "./errors.js";

function clientError(code, message, status = 400) {
  return new WorkspaceError(code, `${code}: ${message}`, { status });
}

function assertLocalOrigin(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw clientError("LOCAL_ORIGIN_REQUIRED", "A valid local origin is required");
  }
  if (!(["http:", "https:"].includes(url.protocol)
    && ["127.0.0.1", "[::1]", "::1"].includes(url.hostname)
    && !url.username
    && !url.password)) {
    throw clientError("LOCAL_ORIGIN_REQUIRED", "Only loopback HTTP origins are supported");
  }
  return url;
}

function headerValue(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") return headers.get(name) || "";
  return headers[name] || headers[name.toLowerCase()] || "";
}

function extractNonce(html) {
  const patterns = [
    /<meta\b[^>]*\bname=["']zymail-bootstrap-nonce["'][^>]*\bcontent=["']([^"']+)["'][^>]*>/i,
    /<meta\b[^>]*\bcontent=["']([^"']+)["'][^>]*\bname=["']zymail-bootstrap-nonce["'][^>]*>/i,
  ];
  for (const pattern of patterns) {
    const match = String(html).match(pattern);
    if (match) return match[1];
  }
  throw clientError("BOOTSTRAP_NONCE_MISSING", "The local bootstrap nonce is missing", 503);
}

export function createLocalClient({ baseUrl, fetchImpl = globalThis.fetch } = {}) {
  const origin = assertLocalOrigin(baseUrl).origin;
  if (typeof fetchImpl !== "function") throw new TypeError("fetchImpl must be callable");
  let cookieHeader = "";

  function localUrl(path) {
    if (typeof path !== "string" || !path.startsWith("/")) throw clientError("LOCAL_ORIGIN_REQUIRED", "Only local relative paths are allowed");
    let url;
    try {
      url = new URL(path, origin);
    } catch {
      throw clientError("LOCAL_ORIGIN_REQUIRED", "Only local relative paths are allowed");
    }
    if (url.origin !== origin) throw clientError("LOCAL_ORIGIN_REQUIRED", "Cross-origin requests are not allowed");
    return url;
  }

  async function bootstrap() {
    const page = await fetchImpl(`${origin}/`, {
      method: "GET",
      headers: { "cache-control": "no-cache", "sec-fetch-site": "same-origin" },
      credentials: "same-origin",
    });
    if (!page.ok) throw clientError("BOOTSTRAP_PAGE_FAILED", "The local bootstrap page could not be read", 503);
    const nonce = extractNonce(await page.text());
    const response = await fetchImpl(`${origin}/api/local-session/bootstrap`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-zymail-ui": "1",
        "sec-fetch-site": "same-origin",
      },
      body: JSON.stringify({ nonce }),
      credentials: "same-origin",
    });
    if (!response.ok) throw clientError("LOCAL_SESSION_BOOTSTRAP_FAILED", "Local session bootstrap failed", response.status);
    const result = await response.json();
    const setCookie = headerValue(response.headers, "set-cookie");
    const cookie = setCookie.split(";", 1)[0].trim();
    if (!cookie) throw clientError("LOCAL_SESSION_COOKIE_MISSING", "Local session cookie was not issued", 503);
    cookieHeader = cookie;
    return result;
  }

  async function request(path, options = {}) {
    const url = localUrl(path);
    if (!cookieHeader) throw clientError("LOCAL_SESSION_REQUIRED", "Bootstrap the local session before requesting workspace data", 401);
    const headers = { ...(options.headers || {}), "sec-fetch-site": "same-origin", cookie: cookieHeader };
    return fetchImpl(url, { ...options, headers, credentials: "same-origin" });
  }

  return Object.freeze({ bootstrap, request });
}

export { extractNonce };
