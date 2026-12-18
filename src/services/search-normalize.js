/**
 * Whitespace-insensitive search normalization shared by every server-side
 * search surface.
 *
 * The WebUI treats spaced and unspaced forms as equivalent: "AI网关" and
 * "AI 网关" must match the same documents, in both directions. We get that by
 * removing whitespace from the query and from the compared text before
 * matching, so the comparison is symmetric no matter which side carries the
 * space.
 *
 * Keep SEARCH_WHITESPACE_CHARS in sync with webui/src/search-text.ts.
 */
export const SEARCH_WHITESPACE_CHARS = Object.freeze([
  "\u0009", // tab
  "\u000a", // line feed
  "\u000b", // vertical tab
  "\u000c", // form feed
  "\u000d", // carriage return
  "\u0020", // space
  "\u00a0", // no-break space
  "\u3000", // ideographic space
]);

const SEARCH_WHITESPACE_RE = new RegExp(`[${SEARCH_WHITESPACE_CHARS.join("")}]+`, "g");

/** Remove whitespace so "AI网关" and "AI 网关" normalize to the same string. */
export function compactSearchText(value) {
  return String(value ?? "").replace(SEARCH_WHITESPACE_RE, "");
}

/**
 * Compact text plus a map from every compacted UTF-16 boundary back to the
 * original string. Search highlighting uses this to render excerpts from the
 * original text instead of the whitespace-normalized index document.
 */
export function compactSearchTextWithMap(value) {
  const original = String(value ?? "");
  const whitespace = new Set(SEARCH_WHITESPACE_CHARS);
  let compact = "";
  const originalStarts = [];
  for (let index = 0; index < original.length; index += 1) {
    const char = original[index];
    if (whitespace.has(char)) continue;
    compact += char;
    originalStarts.push(index);
  }
  return { compact, original, originalStarts };
}

/**
 * SQL mirror of compactSearchText for a stored column expression. The exact
 * same whitespace set is removed so the LIKE fallback and the FTS index agree
 * with the normalized query text.
 */
export function compactSqlExpression(expression) {
  return SEARCH_WHITESPACE_CHARS.reduce(
    (sql, char) => `REPLACE(${sql}, CHAR(${char.codePointAt(0)}), '')`,
    expression,
  );
}
