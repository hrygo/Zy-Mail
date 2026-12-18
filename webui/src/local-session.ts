import { resolveAppPath } from "./embed-mode";
import { isTauriShellOrigin as isTauriWebviewOrigin } from "./utils/hostSurface";

type LocalSessionResponse = {
  authenticated: boolean;
  expires_at: string;
  request_id: string;
};

const BOOTSTRAP_PATH = "/api/local-session/bootstrap";
const NONCE_META_NAME = "zymail-bootstrap-nonce";

/**
 * The startup page is the only place a fresh nonce can be read. Both attribute orders are
 * accepted so the reader does not depend on how the server renders the meta tag.
 */
const NONCE_PATTERNS = [
  /<meta\b[^>]*\bname=["']zymail-bootstrap-nonce["'][^>]*\bcontent=["']([^"']+)["'][^>]*>/i,
  /<meta\b[^>]*\bcontent=["']([^"']+)["'][^>]*\bname=["']zymail-bootstrap-nonce["'][^>]*>/i,
];

/** A failed exchange is retried at most once per second, so a broken server cannot be hammered. */
const RECOVERY_COOLDOWN_MS = 1000;

function bootstrapNonceMeta(): HTMLMetaElement | null {
  return document.querySelector(`meta[name="${NONCE_META_NAME}"]`);
}

/** Read a one-time nonce out of a startup page body; the CLI LocalClient uses the same shape. */
export function extractBootstrapNonce(html: string): string | null {
  for (const pattern of NONCE_PATTERNS) {
    const match = String(html).match(pattern);
    if (match) return match[1];
  }
  return null;
}

async function postBootstrapNonce(fetchImpl: typeof fetch, nonce: string): Promise<boolean> {
  const response = await fetchImpl(resolveAppPath(BOOTSTRAP_PATH), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-zymail-ui": "1",
      "sec-fetch-site": "same-origin",
    },
    body: JSON.stringify({ nonce }),
    credentials: "same-origin",
    cache: "no-store",
  });
  if (!response.ok) return false;
  const result = (await response.json().catch(() => null)) as LocalSessionResponse | null;
  return Boolean(result?.authenticated);
}

async function readStartupPageNonce(fetchImpl: typeof fetch): Promise<string | null> {
  const response = await fetchImpl(resolveAppPath("/"), {
    method: "GET",
    headers: { "sec-fetch-site": "same-origin" },
    credentials: "same-origin",
    cache: "no-store",
  });
  if (!response.ok) return null;
  return extractBootstrapNonce(await response.text());
}

function isReplayable(init?: RequestInit): boolean {
  const body = init?.body;
  if (body === undefined || body === null || typeof body === "string") return true;
  if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) return true;
  if (typeof Blob !== "undefined" && body instanceof Blob) return true;
  if (typeof FormData !== "undefined" && body instanceof FormData) return true;
  if (typeof ArrayBuffer !== "undefined" && (body instanceof ArrayBuffer || ArrayBuffer.isView(body))) return true;
  // A stream body can only be sent once, so such a request is never replayed.
  return false;
}

export type LocalSessionRecovery = {
  /** Exchange a startup-page nonce for a session when the tab does not have a live one yet. */
  ensure: () => Promise<boolean>;
  /** Fetch wrapper that keeps every request inside the local session lifecycle. */
  request: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  readonly established: boolean;
};

/**
 * Keep the tab's LocalSession alive without asking the user to reload.
 *
 * The resident WebUI rotates its session generation on every restart (upgrade, crash, manual
 * restart) and expires idle sessions after 12 hours, while the browser keeps sending the stale
 * cookie. Every session-protected endpoint then answers `401 LOCAL_SESSION_REQUIRED` until the
 * page is reloaded, which is what made 知识/工作台 look broken. This helper exchanges the
 * one-time nonce again on demand and replays the rejected request once.
 */
export function createLocalSessionRecovery(
  fetchImpl: typeof fetch = fetch,
  { now = () => Date.now() }: { now?: () => number } = {},
): LocalSessionRecovery {
  let established = false;
  let inflight: Promise<boolean> | null = null;
  let cooldownUntil = 0;

  async function exchange(): Promise<boolean> {
    const meta = bootstrapNonceMeta();
    const documentNonce = meta?.content;
    try {
      if (documentNonce && await postBootstrapNonce(fetchImpl, documentNonce)) {
        meta?.remove();
        return true;
      }
      // The nonce is one-time and the startup page issues a new one per navigation, so a fresh
      // page read is the only way back in after a restart invalidated the current session.
      const pageNonce = await readStartupPageNonce(fetchImpl);
      if (!pageNonce) return false;
      if (!await postBootstrapNonce(fetchImpl, pageNonce)) return false;
      meta?.remove();
      return true;
    } catch {
      return false;
    }
  }

  async function ensure(): Promise<boolean> {
    if (established) return true;
    if (inflight) return inflight;
    if (now() < cooldownUntil) return false;
    inflight = exchange()
      .then((ok) => {
        established = ok;
        if (!ok) cooldownUntil = now() + RECOVERY_COOLDOWN_MS;
        return ok;
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  }

  async function request(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    if (!established) await ensure();
    const response = await fetchImpl(input, init);
    if (response.status !== 401 || !isReplayable(init)) return response;
    // Without a session and without an exchange in flight the rejection is already the answer.
    if (!established && !inflight) return response;
    // A 401 is rejected before any handler runs, so replaying the request is side-effect free.
    established = false;
    cooldownUntil = 0;
    if (!await ensure()) return response;
    const replay = await fetchImpl(input, init);
    if (replay.status === 401) established = false;
    return replay;
  }

  return {
    ensure,
    request,
    get established() {
      return established;
    },
  };
}

export type LocalSessionFetchTarget = { fetch: typeof fetch };

let activeSessionRecovery: LocalSessionRecovery | null = null;
const dataVersionListeners = new Set<(version: number, beforeVersion?: number) => void>();

/** Subscribe to authoritative `X-Zymail-Data-Version` headers returned by mutating API calls. */
export function subscribeMutationDataVersion(listener: (version: number, beforeVersion?: number) => void): () => void {
  dataVersionListeners.add(listener);
  return () => {
    dataVersionListeners.delete(listener);
  };
}

function parseNonNegativeHeaderInt(response: Response, headerName: string): number | undefined {
  const raw = response.headers?.get?.(headerName);
  if (!raw || !/^\d+$/.test(raw.trim())) return undefined;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function isSameOriginApiMutation(input: RequestInfo | URL, init?: RequestInit): boolean {
  const method = (
    init?.method
    ?? (typeof Request !== "undefined" && input instanceof Request ? input.method : "GET")
  ).toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return false;
  const rawUrl = typeof input === "string"
    ? input
    : input instanceof URL
      ? input.href
      : input.url;
  if (rawUrl.startsWith("/api/")) return true;
  if (typeof window !== "undefined" && window.location?.origin) {
    try {
      const parsed = new URL(rawUrl, window.location.origin);
      return parsed.origin === window.location.origin && parsed.pathname.startsWith("/api/");
    } catch {
      return false;
    }
  }
  return false;
}

function notifyMutationDataVersion(input: RequestInfo | URL, init: RequestInit | undefined, response: Response): void {
  if (dataVersionListeners.size === 0 || !response.ok || !isSameOriginApiMutation(input, init)) return;
  const version = parseNonNegativeHeaderInt(response, "x-zymail-data-version");
  if (version === undefined) return;
  const rawBefore = parseNonNegativeHeaderInt(response, "x-zymail-data-version-before");
  const beforeVersion = rawBefore !== undefined && rawBefore < version ? rawBefore : undefined;
  for (const listener of dataVersionListeners) {
    try {
      listener(version, beforeVersion);
    } catch {
      // Listener errors must never break fetch callers.
    }
  }
}

/** Ensure the current tab has exchanged its bootstrap nonce before opening credentials-bound channels. */
export async function ensureLocalSession(): Promise<boolean> {
  if (!activeSessionRecovery) return true;
  return activeSessionRecovery.ensure();
}

function resolveFetchInput(input: RequestInfo | URL): RequestInfo | URL {
  if (typeof input === "string") return resolveAppPath(input);
  if (typeof window === "undefined" || !window.location?.origin) return input;
  if (input instanceof URL) {
    if (input.origin !== window.location.origin) return input;
    const resolvedPath = resolveAppPath(input.pathname);
    if (resolvedPath === input.pathname) return input;
    const next = new URL(input.href);
    next.pathname = resolvedPath;
    return next;
  }
  if (typeof Request !== "undefined" && input instanceof Request) {
    try {
      const parsed = new URL(input.url, window.location.origin);
      if (parsed.origin !== window.location.origin) return input;
      const resolvedPath = resolveAppPath(parsed.pathname);
      if (resolvedPath === parsed.pathname) return input;
      parsed.pathname = resolvedPath;
      return new Request(parsed.href, input);
    } catch {
      return input;
    }
  }
  return input;
}

/**
 * Route every app request through the session lifecycle and start the initial exchange right
 * away, so no view can issue a session-protected request before the tab owns a session.
 */
export function installLocalSessionRecovery(
  { fetchImpl, target = globalThis as unknown as LocalSessionFetchTarget }:
    { fetchImpl?: typeof fetch; target?: LocalSessionFetchTarget } = {},
): () => void {
  const original = fetchImpl ?? target.fetch;
  if (typeof original !== "function") throw new TypeError("A fetch implementation is required");
  const callOriginal = ((input: RequestInfo | URL, init?: RequestInit) =>
    Reflect.apply(original, target, [input, init])) as typeof fetch;
  const recovery = createLocalSessionRecovery(callOriginal);
  activeSessionRecovery = recovery;

  const isTauriIpcRequest = (input: RequestInfo | URL): boolean => {
    const rawUrl = typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
    return /^(?:ipc:|tauri:|https?:\/\/ipc\.localhost\b)/i.test(rawUrl);
  };
  const isTauriCustomSchemeOrigin = (): boolean => isTauriWebviewOrigin();

  target.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (isTauriIpcRequest(input) || isTauriCustomSchemeOrigin()) {
      return callOriginal(input, init);
    }
    const resolvedInput = resolveFetchInput(input);
    const response = await recovery.request(resolvedInput, init);
    notifyMutationDataVersion(resolvedInput, init, response);
    return response;
  }) as typeof fetch;
  if (!isTauriCustomSchemeOrigin()) {
    void recovery.ensure();
  }

  return () => {
    if (activeSessionRecovery === recovery) activeSessionRecovery = null;
    target.fetch = original;
  };
}
