const FORBIDDEN = Object.freeze({ code: "FORBIDDEN", message: "Local same-origin request required" });

export function isLoopbackOriginForHost(origin, host) {
  if (!origin) return true;
  if (!host) return false;
  try {
    const expected = `http://${host}`;
    const url = new URL(origin);
    return origin === expected && (url.hostname === "127.0.0.1" || url.hostname === "[::1]" || url.hostname === "::1");
  } catch {
    return false;
  }
}

/** Reject anything that cannot prove it came from the WebUI page itself. */
function fromWebuiPage(request, reply) {
  if (request.headers["x-zymail-ui"] !== "1") {
    reply.code(403).send(FORBIDDEN);
    return false;
  }
  const fetchSite = request.headers["sec-fetch-site"];
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    reply.code(403).send(FORBIDDEN);
    return false;
  }
  const origin = request.headers.origin;
  if (!origin) return true;
  if (!isLoopbackOriginForHost(origin, request.headers.host)) {
    reply.code(403).send(FORBIDDEN);
    return false;
  }
  return true;
}

/** Shared guard for the WebUI's state-changing requests. */
export function requireSameOriginMutation(request, reply) {
  if (!fromWebuiPage(request, reply)) return false;
  const contentType = String(request.headers["content-type"] || "").toLowerCase();
  if (!contentType.startsWith("application/json")) {
    reply.code(403).send({ code: "FORBIDDEN", message: "JSON request required" });
    return false;
  }
  return true;
}

/**
 * Guard for read-only APIs that return operator-only context. Ordinary reads stay
 * loopback-only so sandboxed email HTML can still load attachments as subresources,
 * but a response that exposes the protected-recipient list must come from the WebUI
 * itself: a custom header cannot be sent cross-origin without an approved CORS
 * preflight, so another page cannot read this response.
 */
export function requireSameOriginRead(request, reply) {
  return fromWebuiPage(request, reply);
}
