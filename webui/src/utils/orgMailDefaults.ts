/**
 * Build-time organization mail defaults for the standalone desktop login.
 *
 * The release WebUI build compiles `__ZYMAIL_ORG_WEBMAIL_URL__` and
 * `__ZYMAIL_ORG_EMAIL_SUFFIX__` from the GitHub Actions repository variables
 * ZYMAIL_DEFAULT_WEBMAIL_URL / ZYMAIL_DEFAULT_EMAIL_SUFFIX (see
 * webui/org-defaults.mjs). Both are empty in a public source build, which
 * keeps the two-field onboarding flow.
 */

export interface OrgMailDefaults {
  /** Fixed https Webmail login URL; the Coremail API base is derived from its origin. */
  webmailUrl: string;
  /** Fixed account suffix without the leading @, lowercased. */
  emailSuffix: string;
}

declare const __ZYMAIL_ORG_WEBMAIL_URL__: string | undefined;
declare const __ZYMAIL_ORG_EMAIL_SUFFIX__: string | undefined;

/** Normalize an account suffix to lowercase without a leading @. */
export function normalizeEmailSuffix(suffix: string): string {
  return suffix.trim().replace(/^@+/, "").toLowerCase();
}

/**
 * Read the organization defaults compiled into this build. Returns null unless
 * both values were present at build time.
 */
export function readBuildOrgMailDefaults(): OrgMailDefaults | null {
  const webmailUrl = typeof __ZYMAIL_ORG_WEBMAIL_URL__ === "string" ? __ZYMAIL_ORG_WEBMAIL_URL__.trim() : "";
  const emailSuffix = typeof __ZYMAIL_ORG_EMAIL_SUFFIX__ === "string" ? normalizeEmailSuffix(__ZYMAIL_ORG_EMAIL_SUFFIX__) : "";
  if (!webmailUrl || !emailSuffix) return null;
  return { webmailUrl, emailSuffix };
}

/** Local part the login input displays when the suffix is built in. */
export function localPartOfAccount(email: string, suffix: string): string {
  const trimmed = email.trim();
  if (!trimmed) return "";
  const normalizedSuffix = normalizeEmailSuffix(suffix);
  if (normalizedSuffix && trimmed.toLowerCase().endsWith("@" + normalizedSuffix)) {
    return trimmed.slice(0, trimmed.length - normalizedSuffix.length - 1);
  }
  const at = trimmed.indexOf("@");
  return at > 0 ? trimmed.slice(0, at) : trimmed;
}

/** Compose the canonical account email with the fixed built-in suffix. */
export function composeAccountEmail(input: string, suffix: string): string {
  const local = localPartOfAccount(input, suffix);
  const normalizedSuffix = normalizeEmailSuffix(suffix);
  if (!local) return "";
  if (!normalizedSuffix) return local;
  return `${local}@${normalizedSuffix}`.toLowerCase();
}
