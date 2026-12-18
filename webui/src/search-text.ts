/**
 * Whitespace-insensitive client-side search normalization.
 *
 * This mirrors the server contract in `src/services/search-normalize.js` so the
 * WebUI treats spaced and unspaced forms as equivalent: "AI网关" and "AI 网关"
 * must match the same items, in both directions.
 *
 * The whitespace set is identical to the server's SEARCH_WHITESPACE_CHARS and is
 * expressed as an explicit character class — never `\s`, so the set cannot drift
 * from the server (which does not treat every Unicode space as whitespace).
 */

const SEARCH_WHITESPACE_CHARS = [
  "\u0009",
  "\u000a",
  "\u000b",
  "\u000c",
  "\u000d",
  "\u0020",
  "\u00a0",
  "\u3000",
];
const SEARCH_WHITESPACE_RE = new RegExp(`[${SEARCH_WHITESPACE_CHARS.join("")}]+`, "g");

/**
 * Remove the shared whitespace set, then lower-case, so "AI网关" and "AI 网关"
 * normalize to the same string while punctuation stays significant.
 */
export function compactSearchText(value: string | null | undefined): string {
  return String(value ?? "").replace(SEARCH_WHITESPACE_RE, "").toLowerCase();
}

/**
 * True when `query` is empty/whitespace-only, otherwise whether the compacted
 * `haystack` contains the compacted `query`.
 */
export function matchesSearchText(
  haystack: string | null | undefined,
  query: string,
): boolean {
  if (!compactSearchText(query)) return true;
  return compactSearchText(haystack).includes(compactSearchText(query));
}

/**
 * True when the query is empty/whitespace-only, otherwise whether ANY of the
 * fields contains the compacted query.
 */
export function matchesAnySearchText(
  fields: Array<string | null | undefined>,
  query: string,
): boolean {
  if (!compactSearchText(query)) return true;
  const compactQuery = compactSearchText(query);
  return fields.some((field) => compactSearchText(field).includes(compactQuery));
}
