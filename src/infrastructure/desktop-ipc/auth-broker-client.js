import { randomUUID } from "node:crypto";
import http from "node:http";

const STATUS_ERROR_CODES = new Map([
  [401, "AUTH_BROKER_UNAUTHORIZED"],
  [409, "AUTH_INTERACTIVE_REQUIRED"],
  [499, "AUTH_CANCELLED"],
  [503, "AUTH_NETWORK_UNREACHABLE"],
  [504, "AUTH_TIMEOUT"],
]);

function brokerError(code, message, status = null) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  if (status !== null) err.status = status;
  return err;
}

export function sendHttpRequest(options, bodyString, { timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(brokerError("AUTH_CANCELLED", "AuthBroker request aborted"));
      return;
    }

    const req = http.request(options, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode ?? 500, text });
      });
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy(brokerError("AUTH_TIMEOUT", "AuthBroker request timed out", 504));
    });

    const onAbort = () => {
      req.destroy(brokerError("AUTH_CANCELLED", "AuthBroker request aborted", 499));
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });

    req.on("error", (err) => {
      signal?.removeEventListener?.("abort", onAbort);
      if (err?.code && String(err.code).startsWith("AUTH_")) {
        reject(err);
      } else {
        reject(brokerError("AUTH_NETWORK_UNREACHABLE", err?.message || "AuthBroker unreachable", 503));
      }
    });

    req.on("close", () => {
      signal?.removeEventListener?.("abort", onAbort);
    });

    req.end(bodyString);
  });
}

/**
 * Low-level `POST /internal/coremail-auth` client for a resolved desktop
 * AuthBroker descriptor (uds / named-pipe / loopback-http). The caller resolves
 * the descriptor from the runtime handshake, instance-lock attach info or a
 * test override; this infrastructure module has no legacy dependency.
 */
export async function requestBrokerAuth({
  mode = "silent",
  accountHint,
  coremailUrl,
  reason = "session_refresh",
  requestId = randomUUID(),
  broker = null,
  timeoutMs = mode === "interactive" ? 300_000 : 35_000,
  signal,
  requestImpl = sendHttpRequest,
} = {}) {
  if (!broker) {
    throw brokerError("AUTH_BROKER_UNAVAILABLE", "AuthBroker is not configured");
  }
  if (mode !== "silent" && mode !== "interactive") {
    throw brokerError("AUTH_INVALID_MODE", `Unsupported AuthBroker mode: ${String(mode)}`);
  }

  const payload = JSON.stringify({
    mode,
    ...(typeof accountHint === "string" && accountHint.trim() ? { accountHint: accountHint.trim() } : {}),
    ...(typeof coremailUrl === "string" && coremailUrl.trim() ? { coremailUrl: coremailUrl.trim() } : {}),
    ...(typeof reason === "string" && reason.trim() ? { reason: reason.trim() } : {}),
    requestId,
  });

  const headers = {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(payload, "utf8")),
    "x-coremail-auth-broker-token": broker.brokerToken,
  };

  let requestOptions;
  if (broker.transport === "uds" || broker.transport === "named-pipe") {
    requestOptions = {
      socketPath: broker.socketPath,
      path: "/internal/coremail-auth",
      method: "POST",
      headers,
    };
  } else if (broker.transport === "loopback-http") {
    const url = new URL("/internal/coremail-auth", broker.brokerUrl);
    const hostname = url.hostname.startsWith("[") && url.hostname.endsWith("]")
      ? url.hostname.slice(1, -1)
      : url.hostname;
    requestOptions = {
      hostname,
      port: Number(url.port),
      path: url.pathname,
      method: "POST",
      headers: {
        ...headers,
        host: url.host,
      },
    };
  } else {
    throw brokerError("AUTH_BROKER_UNAVAILABLE", `Unsupported transport: ${String(broker.transport)}`);
  }

  const { status, text } = await requestImpl(requestOptions, payload, { timeoutMs, signal });

  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }

  if (status !== 200) {
    const code = parsed?.code || parsed?.error?.code || STATUS_ERROR_CODES.get(status) || "AUTH_BROKER_ERROR";
    const msg = parsed?.message || parsed?.error?.message || `AuthBroker returned HTTP ${status}`;
    throw brokerError(code, msg, status);
  }

  if (!parsed?.ok || typeof parsed.sid !== "string" || !parsed.sid.trim()
    || typeof parsed.cookieString !== "string" || !parsed.cookieString.trim()
    || typeof parsed.finalUrl !== "string" || !parsed.finalUrl.trim()) {
    throw brokerError("AUTH_SESSION_INVALID", "AuthBroker returned an incomplete session payload", 502);
  }

  return {
    ok: true,
    sid: parsed.sid,
    cookieString: parsed.cookieString,
    auth: parsed.auth ?? null,
    finalUrl: parsed.finalUrl,
    ...(typeof parsed.extractedAccount === "string" && parsed.extractedAccount.trim()
      ? { extractedAccount: parsed.extractedAccount.trim().toLowerCase() }
      : {}),
  };
}
