export const DEFAULT_WEBUI_HEALTH_TIMEOUT_MS = 20_000;
export const WINDOWS_WEBUI_HEALTH_TIMEOUT_MS = 90_000;

export async function waitForWebuiHealth({
  port,
  timeoutMs = DEFAULT_WEBUI_HEALTH_TIMEOUT_MS,
  expectedService = null,
  expectedIdentity = null,
  intervalMs = 500,
  requestTimeoutMs = 2_000,
  fetchImpl = globalThis.fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
} = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new TypeError("waitForWebuiHealth requires a valid port");
  }
  if (typeof fetchImpl !== "function") {
    throw new TypeError("waitForWebuiHealth requires fetch");
  }

  const url = `http://127.0.0.1:${port}/api/health`;
  const startedAt = now();
  let attempts = 0;
  let lastError = "WebUI health did not become ready";

  while (now() - startedAt < timeoutMs) {
    attempts += 1;
    try {
      const response = await fetchImpl(url, {
        signal: AbortSignal.timeout(requestTimeoutMs),
        ...(expectedIdentity && { redirect: "error", cache: "no-store" }),
      });
      if (response.ok) {
        const body = await response.json();
        if (body?.status !== "ok") {
          lastError = `health returned unexpected status: ${String(body?.status)}`;
        } else if (expectedService !== null && body.service !== expectedService) {
          lastError = `health service mismatch: ${String(body?.service)}`;
        } else if (expectedIdentity && (body.version !== expectedIdentity.version || body.build_id !== expectedIdentity.build_id)) {
          lastError = "health build identity mismatch";
        } else {
          return { ok: true, code: "OK", url, attempts, body };
        }
      } else {
        lastError = `health returned HTTP ${response.status}`;
      }
    } catch (error) {
      lastError = error?.message || String(error);
    }

    await sleep(intervalMs);
  }

  return {
    ok: false,
    code: "SERVICE_HEALTH_FAILED",
    url,
    attempts,
    error: lastError,
  };
}
