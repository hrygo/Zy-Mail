/**
 * Pure text/recipient normalisation rules shared by the domain draft rules,
 * the application use cases and the legacy mail helpers.
 *
 * Zero I/O, zero configuration: `src/constants.js` re-exports these so the
 * historical import sites keep the exact same behaviour.
 */

/**
 * Convert HTML to plain text (lightweight, no dependency).
 * Preserves block structure, strips tags, decodes entities.
 */
export function htmlToText(html) {
  if (!html || typeof html !== "string") return "";
  return html
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<\/div>/gi, "\n")
    .replace(/<\/li>/gi, "\n")
    .replace(/<\/tr>/gi, "\n")
    .replace(/<\/h[1-6]>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n)))
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Extract a header value from postal-mime v2 headers (array of {key, value}).
 * Returns null if not found.
 */
export function findHeader(headers, name) {
  if (!headers) return null;
  const lower = name.toLowerCase();
  for (let i = 0; i < headers.length; i++) {
    const entry = headers[i];
    if (entry && entry.key && entry.key.toLowerCase() === lower) return entry.value;
  }
  return null;
}

/**
 * Normalize email subject for thread matching.
 * Strips Re/Fw/回复/转发 prefixes recursively, collapses whitespace.
 */
export function normalizeSubject(subject) {
  return displayThreadSubject(subject).toLowerCase();
}

/**
 * Prepare a case-preserving subject for thread display.
 * Repeated reply/forward prefixes are removed and whitespace is normalized.
 */
export function displayThreadSubject(subject) {
  let value = String(subject || "").trim();
  let previous;
  do {
    previous = value;
    value = value.replace(/^(Re|回复|答复|Fw|转发|Fwd)\s*[:：]\s*/i, "");
  } while (value !== previous);
  return value.replace(/\s+/g, " ").trim();
}

/**
 * Extract email address from a recipient string.
 * Handles "Name <email@domain>" display-name format and bare "email@domain".
 * @param {string} addr - recipient string, possibly with display name
 * @returns {string} lowercase email address
 */
export function extractEmail(addr) {
  const m = String(addr).match(/<([^>]+)>/);
  return (m ? m[1] : addr).toLowerCase().trim();
}

/**
 * Bare email address shape accepted by the Coremail delivery API. Recipient
 * strings must be reduced to this form before they are sent.
 */
export const BARE_EMAIL_PATTERN = /^\S+@\S+\.\S+$/;

/**
 * Normalize a recipient string to a bare, lowercase email address.
 * Accepts "Name <email@domain>" display-name format and bare "email@domain".
 * Returns null when the input cannot be reduced to a valid email address,
 * so callers can reject it with a clear, early error instead of failing at
 * delivery time.
 * @param {string} addr - recipient string, possibly with display name
 * @returns {string|null} lowercase email address, or null if invalid
 */
export function normalizeRecipientAddress(addr) {
  const email = extractEmail(addr);
  return BARE_EMAIL_PATTERN.test(email) ? email : null;
}
