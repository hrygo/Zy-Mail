/**
 * The bundled public guide page.
 *
 * This is the one route that is intentionally reachable without a DSH
 * connection: a top-level browser navigation cannot carry an RPC credential.
 * It is therefore strictly static — package HTML, no request parsing, no
 * dynamic state, no paths, no secrets — and locked down with a strict CSP.
 */
import { readFileSync } from "node:fs";

export const GUIDE_PATH = "/dsh-mail/install-guide";
const GUIDE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** Read once at module load; a missing asset must fail plugin loading, not serve an empty page. */
export const guideHtml = readFileSync(new URL("../assets/install-guide.html", import.meta.url), "utf8");

const GUIDE_HEADERS = Object.freeze({
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": GUIDE_CSP,
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
});

/** A `webServer` exact resource. GET/HEAD only; no request data is read. */
export function createGuideRoute({ html = guideHtml, path = GUIDE_PATH } = {}) {
  return {
    kind: "exact",
    path,
    async resource(req) {
      const method = String(req?.method ?? "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        return new Response("Method Not Allowed", {
          status: 405,
          headers: { ...GUIDE_HEADERS, allow: "GET, HEAD", "content-type": "text/plain; charset=utf-8" },
        });
      }
      return new Response(html, { status: 200, headers: GUIDE_HEADERS });
    },
  };
}

/** The public guide URL, or null when this Host has no web server/origin. */
export function guideUrlFor(webServer) {
  try {
    const origin = webServer?.getOrigin?.();
    const href = origin instanceof URL ? origin.href : origin;
    if (typeof href !== "string" || href === "") return null;
    return new URL(GUIDE_PATH, href).href;
  } catch {
    // getOrigin() throws before listen; the guide link appears on a later probe.
    return null;
  }
}
