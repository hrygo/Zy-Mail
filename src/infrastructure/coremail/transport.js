/**
 * Coremail HTTP transport primitives: TLS compatibility negotiation and the
 * origin-scoped dispatcher. The base-URL provider is injected by the caller so
 * this infrastructure module never reaches into legacy configuration modules.
 */

// Some Coremail routes reset connections when newer OpenSSL versions
// advertise a longer signature list. This list preserves protocol negotiation
// and certificate verification in the TLS connector.
const COMPATIBLE_SIGNATURES = [
  "ecdsa_secp256r1_sha256", "ecdsa_secp384r1_sha384", "ecdsa_secp521r1_sha512",
  "ed25519", "ed448",
  "rsa_pss_rsae_sha256", "rsa_pss_rsae_sha384", "rsa_pss_rsae_sha512",
  "rsa_pss_pss_sha256", "rsa_pss_pss_sha384", "rsa_pss_pss_sha512",
  "rsa_pkcs1_sha256", "rsa_pkcs1_sha384", "rsa_pkcs1_sha512",
].join(":");
const HANDSHAKE_ERRORS = new Set([
  "ECONNRESET",
  "ERR_SSL_TLS_ALERT_HANDSHAKE_FAILURE",
  "ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE",
]);
const COMPATIBILITY_TTL_MS = 15 * 60 * 1000;

export function createCoremailConnector({ normal, compatible, now = () => performance.now() }) {
  let compatibleUntil = 0;
  return (options, callback) => {
    const preferCompatible = now() < compatibleUntil;
    const first = preferCompatible ? compatible : normal;
    const second = preferCompatible ? normal : compatible;
    return first(options, (error, socket) => {
      if (!HANDSHAKE_ERRORS.has(error?.code)) return callback(error, socket);

      // The connector has not handed a socket to HTTP, so there is no
      // application request to replay. Certificate errors never enter here.
      if (preferCompatible) compatibleUntil = 0;
      return second(options, (nextError, nextSocket) => {
        if (!nextError && !preferCompatible) compatibleUntil = now() + COMPATIBILITY_TTL_MS;
        callback(nextError, nextSocket);
      });
    });
  };
}

/**
 * Build a fetch bound to the configured Coremail origin. Only requests to that
 * origin use the compatibility dispatcher; everything else keeps the global
 * dispatcher (and Node's explicit proxy handling stays in control).
 *
 * @param {{ getApiBase: () => string }} options
 */
export function createCoremailFetch({ getApiBase }) {
  let transport;

  async function dispatcherFor(origin) {
    if (transport?.origin === origin) return transport.dispatcher;
    const { Pool, buildConnector, getGlobalDispatcher } = await import("undici");
    if (transport?.origin === origin) return transport.dispatcher;
    const pool = new Pool(origin, {
      connect: createCoremailConnector({
        normal: buildConnector({ rejectUnauthorized: true }),
        compatible: buildConnector({ rejectUnauthorized: true, sigalgs: COMPATIBLE_SIGNATURES }),
      }),
    });
    const dispatcher = {
      dispatch(options, handler) {
        // Fetch follows redirects with the same dispatcher. Keep compatibility
        // and its cached preference confined to the managed Coremail origin.
        const destination = String(options.origin) === origin ? pool : getGlobalDispatcher();
        return destination.dispatch(options, handler);
      },
    };
    const previous = transport;
    transport = { origin, pool, dispatcher };
    previous?.pool.close().catch(() => {});
    return dispatcher;
  }

  return async function coremailFetch(url, options) {
    // Keep Node's explicitly enabled proxy and its routing rules in control.
    if (process.env.NODE_USE_ENV_PROXY === "1" || process.execArgv.includes("--use-env-proxy")
        || process.env.NODE_OPTIONS?.includes("--use-env-proxy")) {
      return globalThis.fetch(url, options);
    }

    const origin = new URL(getApiBase()).origin;
    if (new URL(url).origin !== origin) return globalThis.fetch(url, options);
    return globalThis.fetch(url, { ...options, dispatcher: await dispatcherFor(origin) });
  };
}
