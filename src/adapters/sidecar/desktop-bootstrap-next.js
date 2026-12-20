/**
 * Safe redirect target for the desktop bootstrap route.
 *
 * The Tauri shell appends `next=<webui_path>` for a whitelisted zy-mail://
 * deep-link route. The bootstrap path still requires the ephemeral local API
 * token, but the redirect target is constrained to the canonical, navigation-
 * only query shapes produced by the Rust deep-link parser: it can never be an
 * absolute/protocol-relative URL, carry a fragment, or smuggle an auth token.
 * Anything else falls back to `/`.
 */
const DESKTOP_BOOTSTRAP_NEXT_PATTERNS = [
  /^\/\?view=mail&mail_id=[1-9]\d{0,17}$/,
  /^\/\?mail_draft_id=dr_[A-Za-z0-9_-]{1,120}$/,
  /^\/\?view=(?:today|mail|search|compose|mail-drafts|actions|knowledge-workbench)$/,
];

export function sanitizeDesktopBootstrapNext(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 256) return "/";
  if (!DESKTOP_BOOTSTRAP_NEXT_PATTERNS.some((pattern) => pattern.test(raw))) return "/";
  if (raw.startsWith("/?view=mail&mail_id=")) {
    const mailId = Number(raw.slice("/?view=mail&mail_id=".length));
    // Match the Rust parser: mail ids must round-trip as a JS safe integer.
    if (!Number.isSafeInteger(mailId)) return "/";
  }
  let parsed;
  try {
    parsed = new URL(raw, "http://127.0.0.1");
  } catch {
    return "/";
  }
  if (parsed.origin !== "http://127.0.0.1" || parsed.hash) return "/";
  return `${parsed.pathname}${parsed.search}`;
}

/**
 * The Tauri main window is the only caller of the desktop bootstrap route, so
 * its redirect always marks the WebUI as the embedded desktop surface
 * (`html[data-embed="desktop"]`): the desktop shell gap, the header window
 * drag region, and the compact version badge instead of the web-only
 * software-update trigger.
 */
export function withDesktopEmbedMode(nextLocation) {
  const separator = nextLocation.includes("?") ? "&" : "?";
  return `${nextLocation}${separator}embed=desktop`;
}
