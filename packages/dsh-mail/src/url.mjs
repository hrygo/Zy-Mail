/**
 * The URL shape this plugin accepts from another process.
 *
 * A receipt is data from a command that ran elsewhere, so a loopback address it
 * prints is re-validated here rather than trusted: scheme, numeric loopback
 * host, explicit port, root path only, no credentials, no query, no fragment.
 * Anything else is refused rather than trimmed into something that looks
 * acceptable.
 *
 * Only validation lives here. This host never opens, proxies or embeds the
 * WebUI: the browser surface belongs to Zy-Mail and is opened by the client.
 */
const LOOPBACK_HOSTS = Object.freeze(["127.0.0.1", "[::1]"]);

function reject(code, detail) {
  return { ok: false, code, detail };
}

/**
 * Validate a candidate WebUI base URL.
 *
 * @param raw - the URL from the service status receipt.
 * @returns `{ ok: true, href }` with a canonical URL, or `{ ok: false, code }`.
 */
export function validateLoopbackUrl(raw) {
  if (typeof raw !== "string" || raw.trim() === "") return reject("URL_MISSING");
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return reject("URL_INVALID");
  }
  if (url.protocol !== "http:") return reject("URL_SCHEME");
  if (url.username !== "" || url.password !== "") return reject("URL_CREDENTIALS");
  if (!LOOPBACK_HOSTS.includes(url.hostname)) return reject("URL_HOST");
  if (!/^\d{1,5}$/u.test(url.port)) return reject("URL_PORT");
  const port = Number(url.port);
  if (port < 1 || port > 65535) return reject("URL_PORT");
  if (url.search !== "") return reject("URL_QUERY");
  if (url.hash !== "") return reject("URL_FRAGMENT");
  if (url.pathname !== "/" && url.pathname !== "") return reject("URL_PATH");
  return { ok: true, href: `http://${url.hostname}:${port}/` };
}
