/**
 * Build-time organization mail defaults for the standalone desktop onboarding.
 *
 * The release WebUI build reads two GitHub Actions repository variables:
 *   ZYMAIL_DEFAULT_WEBMAIL_URL   fixed https Webmail login URL (mail server)
 *   ZYMAIL_DEFAULT_EMAIL_SUFFIX  fixed account suffix, with or without the leading @
 *
 * They are compiled into the WebUI bundle by webui/vite.config.ts, so a build
 * made from the organization repository does not ask the user for the server
 * address or the @suffix. A source build without these variables keeps the
 * public two-field onboarding flow unchanged.
 */

export const ORG_WEBMAIL_URL_ENV = "ZYMAIL_DEFAULT_WEBMAIL_URL";
export const ORG_EMAIL_SUFFIX_ENV = "ZYMAIL_DEFAULT_EMAIL_SUFFIX";

const EMAIL_SUFFIX_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Normalize a fixed email suffix to lowercase without the leading @. */
export function normalizeOrgEmailSuffix(value) {
  const trimmed = String(value ?? "").trim().replace(/^@+/, "").toLowerCase();
  if (!trimmed || !EMAIL_SUFFIX_PATTERN.test(trimmed)) {
    throw new Error(`${ORG_EMAIL_SUFFIX_ENV} must be an email domain such as example.com`);
  }
  return trimmed;
}

/** Validate and canonicalize the fixed https Webmail login URL. */
export function normalizeOrgWebmailUrl(value) {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) return "";
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error(`${ORG_WEBMAIL_URL_ENV} must not contain whitespace or control characters`);
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${ORG_WEBMAIL_URL_ENV} must be a valid https URL`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`${ORG_WEBMAIL_URL_ENV} must use https://`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${ORG_WEBMAIL_URL_ENV} must not include credentials`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`${ORG_WEBMAIL_URL_ENV} must not include a query or fragment`);
  }
  if (!parsed.hostname) {
    throw new Error(`${ORG_WEBMAIL_URL_ENV} must include a hostname`);
  }
  return parsed.toString();
}

/**
 * Read the organization mail defaults from the build environment.
 * Returns null when neither variable is configured (public/default build).
 * A half-configured build fails fast so a release can never silently lose one
 * of the two built-ins.
 */
export function readOrgMailDefaultsFromEnv(env = process.env) {
  const rawUrl = String(env?.[ORG_WEBMAIL_URL_ENV] ?? "").trim();
  const rawSuffix = String(env?.[ORG_EMAIL_SUFFIX_ENV] ?? "").trim();
  if (!rawUrl && !rawSuffix) return null;
  if (!rawUrl || !rawSuffix) {
    throw new Error(
      `Incomplete organization mail defaults: set both ${ORG_WEBMAIL_URL_ENV} and ${ORG_EMAIL_SUFFIX_ENV}, or neither`,
    );
  }
  return {
    webmailUrl: normalizeOrgWebmailUrl(rawUrl),
    emailSuffix: normalizeOrgEmailSuffix(rawSuffix),
  };
}

/** Vite `define` literals consumed by webui/src/utils/orgMailDefaults.ts. */
export function orgMailDefaultsDefineMap(defaults) {
  return {
    __ZYMAIL_ORG_WEBMAIL_URL__: JSON.stringify(defaults?.webmailUrl ?? ""),
    __ZYMAIL_ORG_EMAIL_SUFFIX__: JSON.stringify(defaults?.emailSuffix ?? ""),
  };
}