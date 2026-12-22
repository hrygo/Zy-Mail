import { createHash, timingSafeEqual } from "node:crypto";

const VALID_SHELL_IDS = new Set(["coremail-standalone"]);
const VALID_TRANSPORTS = new Set(["uds", "named-pipe", "loopback-http"]);

let activeHandshake = null;

function isLoopbackHttpUrl(value) {
  if (typeof value !== "string" || !value) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:"
      && (parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]")
      && /^\d{1,5}$/.test(parsed.port)
      && Number(parsed.port) >= 1
      && Number(parsed.port) <= 65535;
  } catch {
    return false;
  }
}

export function constantTimeEqualToken(actual, expected) {
  if (typeof actual !== "string" || typeof expected !== "string" || !actual || !expected) {
    return false;
  }
  const actualDigest = createHash("sha256").update(actual, "utf8").digest();
  const expectedDigest = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(actualDigest, expectedDigest);
}

export function validateRuntimeHandshake(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TypeError("RuntimeStdinHandshake must be a plain object");
  }
  if (!VALID_SHELL_IDS.has(raw.shellId)) {
    throw new TypeError(`Invalid shellId: ${String(raw.shellId)}`);
  }
  if (typeof raw.canonicalAccountEmail !== "string" || !raw.canonicalAccountEmail.trim()) {
    throw new TypeError("canonicalAccountEmail must be a non-empty string");
  }
  const canonicalAccountEmail = raw.canonicalAccountEmail.trim().toLowerCase();

  const broker = raw.authBroker;
  if (!broker || typeof broker !== "object" || Array.isArray(broker)) {
    throw new TypeError("authBroker must be an object");
  }
  if (!VALID_TRANSPORTS.has(broker.transport)) {
    throw new TypeError(`Invalid authBroker.transport: ${String(broker.transport)}`);
  }
  if (typeof broker.brokerToken !== "string" || !broker.brokerToken) {
    throw new TypeError("authBroker.brokerToken must be a non-empty string");
  }
  if ((broker.transport === "uds" || broker.transport === "named-pipe")
    && (typeof broker.socketPath !== "string" || !broker.socketPath.trim())) {
    throw new TypeError("authBroker.socketPath is required for uds/named-pipe transport");
  }
  if (broker.transport === "loopback-http" && !isLoopbackHttpUrl(broker.brokerUrl)) {
    throw new TypeError("authBroker.brokerUrl must be a valid loopback http URL");
  }

  if (typeof raw.sessionImportToken !== "string" || !raw.sessionImportToken) {
    throw new TypeError("sessionImportToken must be a non-empty string");
  }
  if (raw.localApiToken !== undefined && (typeof raw.localApiToken !== "string" || !raw.localApiToken)) {
    throw new TypeError("localApiToken must be a non-empty string when provided");
  }
  let sessionKeyBuffer = null;
  if (raw.sessionKey !== null && raw.sessionKey !== undefined) {
    if (typeof raw.sessionKey !== "string") {
      throw new TypeError("sessionKey must be a base64 string or null");
    }
    const decoded = Buffer.from(raw.sessionKey, "base64");
    if (decoded.length !== 32) {
      throw new TypeError("sessionKey must decode to exactly 32 bytes");
    }
    sessionKeyBuffer = decoded;
  }

  return Object.freeze({
    shellId: raw.shellId,
    canonicalAccountEmail,
    authBroker: Object.freeze({
      transport: broker.transport,
      ...(broker.socketPath ? { socketPath: broker.socketPath } : {}),
      ...(broker.brokerUrl ? { brokerUrl: broker.brokerUrl } : {}),
      brokerToken: broker.brokerToken,
    }),
    sessionImportToken: raw.sessionImportToken,
    ...(raw.localApiToken ? { localApiToken: raw.localApiToken } : {}),
    sessionKey: raw.sessionKey ?? null,
    sessionKeyBuffer,
  });
}

export function setRuntimeHandshake(raw) {
  activeHandshake = raw ? validateRuntimeHandshake(raw) : null;
  return activeHandshake;
}

export function getRuntimeHandshake() {
  return activeHandshake;
}

export function clearRuntimeHandshake() {
  activeHandshake = null;
}

/**
 * Serialize the active (already validated) handshake for an owned child
 * process. The child reads this single JSON line from stdin and installs it
 * with `readRuntimeStdinHandshake`, so it resolves the same managed encrypted
 * session store as its parent instead of falling back to the CLI plaintext
 * file. Returns `null` when the parent itself has no handshake (plain CLI).
 */
export function serializeRuntimeHandshake(handshake = activeHandshake) {
  if (!handshake) return null;
  return JSON.stringify({
    shellId: handshake.shellId,
    canonicalAccountEmail: handshake.canonicalAccountEmail,
    authBroker: {
      transport: handshake.authBroker.transport,
      ...(handshake.authBroker.socketPath ? { socketPath: handshake.authBroker.socketPath } : {}),
      ...(handshake.authBroker.brokerUrl ? { brokerUrl: handshake.authBroker.brokerUrl } : {}),
      brokerToken: handshake.authBroker.brokerToken,
    },
    sessionImportToken: handshake.sessionImportToken,
    ...(handshake.localApiToken ? { localApiToken: handshake.localApiToken } : {}),
    sessionKey: handshake.sessionKey ?? null,
  });
}

export async function readRuntimeStdinHandshake(stdin = process.stdin, { timeoutMs = 5000 } = {}) {
  if (!stdin || stdin.isTTY) return null;
  const chunks = [];
  let totalBytes = 0;
  const MAX_BYTES = 65_536;

  const rawText = await new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("RUNTIME_HANDSHAKE_TIMEOUT"));
    }, timeoutMs);
    timer.unref?.();

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      if (err) reject(err);
      else resolve(value);
    };

    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      totalBytes += buf.length;
      if (totalBytes > MAX_BYTES) {
        finish(new Error("RUNTIME_HANDSHAKE_TOO_LARGE"));
        return;
      }
      chunks.push(buf);
      const text = Buffer.concat(chunks).toString("utf8");
      const newline = text.indexOf("\n");
      if (newline !== -1) {
        finish(null, text.slice(0, newline));
      }
    };
    const onEnd = () => finish(null, Buffer.concat(chunks).toString("utf8"));
    const onError = (err) => finish(err);

    function cleanup() {
      stdin.off?.("data", onData);
      stdin.off?.("end", onEnd);
      stdin.off?.("error", onError);
    }

    stdin.on("data", onData);
    stdin.once("end", onEnd);
    stdin.once("error", onError);
  });

  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const parsed = JSON.parse(trimmed);
  return setRuntimeHandshake(parsed);
}
