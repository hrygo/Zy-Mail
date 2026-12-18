/**
 * Order the npm registries that can supply the installer's production
 * dependencies.
 *
 * The launcher provisions Node.js through a probed mirror ladder because users
 * in mainland China reach the official origins slowly. Dependencies had no such
 * ladder: a standalone install used the channel's anonymous registry or an
 * offline payload, so the fastest readable public mirror was never consulted.
 *
 * Every candidate here is an npm registry that answers `/-/ping`; the pick is
 * the lowest measured time-to-first-byte. The release package carries its
 * resolved dependency graph as `config/release-dependency-lock.json`; the
 * installer materializes that lock at the staging root and runs `npm ci`, so
 * every version and integrity hash is fixed before a registry is contacted.
 * Mirrors decide reachability and speed, not content: substituted bytes fail
 * npm's integrity check. When no public mirror answers, the channel's own
 * registry is used; when that is not configured either, the caller keeps its
 * offline payload path.
 */

/** Public registries, in the tie-break order used when probing is inconclusive. */
export const PUBLIC_DEPENDENCY_MIRRORS = Object.freeze([
  "https://registry.npmmirror.com/",
  "https://registry.npmjs.org/",
]);

export const DEPENDENCY_MIRROR_TIMEOUT_MS = 2_500;

const HTTPS_ORIGIN = /^https:\/\/[a-z0-9.-]+(?::\d{1,5})?(?:\/[A-Za-z0-9._~%!$&'()*+,;=:@/-]*)?$/iu;

/** Accept only a credential-free HTTPS registry and normalize the trailing slash. */
export function normalizeRegistry(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return null;
  const candidate = value.endsWith("/") ? value : `${value}/`;
  if (!HTTPS_ORIGIN.test(candidate)) return null;
  let parsed;
  try { parsed = new URL(candidate); }
  catch { return null; }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  return parsed.href;
}

async function defaultProbe(registry, { timeoutMs, fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== "function") throw new Error("fetch is unavailable");
  const started = performance.now();
  const response = await fetchImpl(`${registry}-/ping`, {
    method: "GET",
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
  });
  // Do not keep a probe connection that a large registry response could hold.
  try { await response.arrayBuffer(); } catch { /* status already decides */ }
  if (!response.ok) throw new Error(`registry probe returned ${response.status}`);
  return performance.now() - started;
}

/** Probe every candidate in parallel and return the readable ones, fastest first. */
export async function rankDependencyRegistries({
  candidates = PUBLIC_DEPENDENCY_MIRRORS,
  timeoutMs = DEPENDENCY_MIRROR_TIMEOUT_MS,
  probe = defaultProbe,
} = {}) {
  const scored = await Promise.all(candidates.map(async (candidate) => {
    const registry = normalizeRegistry(candidate);
    if (!registry) return null;
    try {
      const latencyMs = await probe(registry, { timeoutMs });
      return Number.isFinite(latencyMs) && latencyMs >= 0 ? { registry, latencyMs } : null;
    } catch {
      return null;
    }
  }));
  return scored.filter(Boolean).sort((left, right) => left.latencyMs - right.latencyMs);
}

/**
 * Resolve the registry a standalone install should hand to npm.
 *
 * `ZYMAIL_DEPENDENCY_REGISTRY` is an explicit operator override and always
 * wins. Otherwise the fastest reachable public mirror is used, then the
 * channel's anonymous registry, then the caller's offline payload.
 */
export async function selectDependencyRegistry({ config = null, env = process.env, ...options } = {}) {
  const explicit = normalizeRegistry(env?.ZYMAIL_DEPENDENCY_REGISTRY);
  if (explicit) return { registry: explicit, source: "explicit", latency_ms: null };

  const ranked = await rankDependencyRegistries(options);
  const channelRegistry = normalizeRegistry(config?.dependencyRegistryUrl);
  if (ranked.length > 0) {
    return { registry: ranked[0].registry, source: "public_mirror", latency_ms: Math.round(ranked[0].latencyMs) };
  }
  if (channelRegistry) return { registry: channelRegistry, source: "channel_registry", latency_ms: null };
  return { registry: null, source: "offline", latency_ms: null };
}
