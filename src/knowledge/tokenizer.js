/**
 * One tokenizer, one version, one answer.
 *
 * The version is not decoration. Every entry records the tokenizer version its
 * terms were built with, and a search that meets a different number says the
 * entry is unavailable rather than falling back to reading every body in the
 * database -- a silent full scan is how an index quietly stops being an index.
 *
 * The rules are chosen so that the same text always produces the same tokens,
 * on any machine, which is what makes a rebuild verifiable:
 *
 * - NFKC first, so a full-width "Ａ" and an "A" are the same query. Half-width
 *   and full-width forms of the same character are a typing accident, not two
 *   different words.
 * - Lower case, so case is not a distinction a search can fail on.
 * - Chinese contributes unigrams *and* bigrams. Unigrams keep a single
 *   character findable; bigrams are what actually make Chinese searchable
 *   without a dictionary segmenter.
 * - Bigrams never cross punctuation, because a run of Han characters is the
 *   unit they come from. "知识，模块" must not produce "识模".
 * - An email address is one token. Splitting it into "someone", "example" and
 *   "com" throws away the only part that identifies anybody.
 * - A token longer than the cap is dropped rather than stored: an unbounded key
 *   in a WITHOUT ROWID table is an unbounded row.
 */
export const TOKENIZER_VERSION = 1;
export const MAX_TOKEN_LENGTH = 64;

// Han runs first so they are not broken apart by the word rule; the address
// rule before the plain word rule so an address is never read as three words.
const TOKEN_PATTERN = /[\p{Script=Han}]+|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|[A-Za-z0-9]+/gu;

function addToken(counts, token) {
  if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) return;
  counts.set(token, (counts.get(token) ?? 0) + 1);
}

/**
 * Split text into indexable tokens with their frequencies.
 *
 * Returns objects sorted by token, so two calls on equal text produce equal
 * arrays -- including their key order, which is what a rebuild diff compares.
 */
export function tokenizeText(text) {
  if (typeof text !== "string" || text.length === 0) return [];
  const normalized = text.normalize("NFKC").toLowerCase();
  const counts = new Map();
  for (const match of normalized.matchAll(TOKEN_PATTERN)) {
    const run = match[0];
    if (run.includes("@")) {
      addToken(counts, `email:${run}`);
      continue;
    }
    if (/^[\p{Script=Han}]+$/u.test(run)) {
      for (let index = 0; index < run.length; index += 1) {
        addToken(counts, run[index]);
        if (index + 1 < run.length) addToken(counts, run.slice(index, index + 2));
      }
      continue;
    }
    addToken(counts, run);
  }
  return Object.freeze(
    [...counts.entries()]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([token, tf]) => Object.freeze({ token, tf })),
  );
}
