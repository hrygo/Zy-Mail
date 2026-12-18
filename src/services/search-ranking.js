/**
 * Blended relevance ranking shared by every keyword search surface.
 *
 * A keyword hit scores as
 *
 *   score = SUM over fields of ( fieldWeight * saturation(tf) * idf ) * recency
 *
 * ordered descending, with date and id kept as the stable tiebreak.
 *
 * Three properties matter more than the individual constants:
 *
 * - Field weight is a soft prior. The previous implementation made the field
 *   hit a hard partition (level 1 always beat level 2 no matter how much
 *   stronger the level 2 hit was), so a stale sender match outranked a fresh
 *   subject match forever. Weights keep the useful part of that prior while
 *   letting strong evidence and recency actually move a result.
 *
 * - Cross-field evidence adds up. A mail matching in both subject and body now
 *   scores higher than one matching in subject only, instead of the body hit
 *   being discarded.
 *
 * - Recency is a bounded multiplier, never a hard filter, so old but important
 *   mail (contracts, legal, archives) is demoted rather than buried. The
 *   explicit "latest" sort stays the escape hatch for pure chronological order.
 *
 * The recency curve is linear rather than exponential on purpose: it uses
 * only julianday() and arithmetic, so it cannot break on a SQLite build
 * without math functions, and its shape is trivial to explain in a release
 * note ("full weight today, decaying to the floor over 45 days").
 */

/**
 * Field hit priority. The order is part of the product contract: sender hits
 * rank above subject hits, which rank above everything else. It is preserved
 * from the original strict ordering; only the strength of the prior changed,
 * not its direction.
 */
export const SEARCH_FIELD_PRIORITIES = Object.freeze([
  "sender",
  "subject",
  "body",
  "attachment_names",
  "attachment_summaries",
]);

/**
 * Defaults for every knob below. They are the values the design was tuned
 * against; a config.toml that omits a key gets exactly these.
 */
export const DEFAULT_SEARCH_RANKING = Object.freeze({
  fieldWeights: Object.freeze({
    1: 3.0, // sender
    2: 2.5, // subject
    3: 1.0, // body
    4: 1.5, // attachment_names
    5: 0.5, // attachment_summaries
  }),
  tfSaturation: 1.2,
  recencyHalfLifeDays: 45,
  recencyFloor: 0.35,
});

/** config.toml key -> priority level, for the flat [search] TOML section. */
const FIELD_CONFIG_KEYS = Object.freeze({
  rank_field_sender: 1,
  rank_field_subject: 2,
  rank_field_body: 3,
  rank_field_attachment_names: 4,
  rank_field_attachment_summaries: 5,
});

const SCALAR_CONFIG_KEYS = Object.freeze({
  rank_tf_saturation: "tfSaturation",
  rank_recency_half_life_days: "recencyHalfLifeDays",
  rank_recency_floor: "recencyFloor",
});

/**
 * Clamp a configured number into a range, ignoring anything that is not a
 * finite number. A typo in config.toml must degrade to the default rather than
 * produce a ranking nobody can reason about (or an SQL error).
 */
function boundedNumber(value, fallback, min, max) {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

/**
 * Merge a raw [search] config section over the defaults.
 *
 * Unknown keys are ignored and out-of-range values are clamped, so the worst
 * case is "your setting had no effect", never "search returns nonsense".
 */
export function resolveSearchRanking(overrides = {}) {
  const source = overrides && typeof overrides === "object" ? overrides : {};
  const fieldWeights = { ...DEFAULT_SEARCH_RANKING.fieldWeights };
  for (const [key, level] of Object.entries(FIELD_CONFIG_KEYS)) {
    fieldWeights[level] = boundedNumber(source[key], fieldWeights[level], 0, 100);
  }
  const resolved = { fieldWeights: Object.freeze(fieldWeights) };
  for (const [key, name] of Object.entries(SCALAR_CONFIG_KEYS)) {
    const [min, max] = name === "recencyFloor" ? [0, 1]
      : name === "recencyHalfLifeDays" ? [1, 3650]
        : [0.1, 100];
    resolved[name] = boundedNumber(source[key], DEFAULT_SEARCH_RANKING[name], min, max);
  }
  return Object.freeze(resolved);
}

/** Total documents used by the idf term. */
export const TOTAL_DOCS_SQL = "(SELECT COUNT(*) FROM emails)";

/** SQL expression mapping a priority level to its soft field weight. */
export function fieldWeightSql(prioritySql, ranking = DEFAULT_SEARCH_RANKING) {
  const branches = Object.entries(ranking.fieldWeights)
    .map(([level, weight]) => `WHEN ${level} THEN ${weight.toFixed(1)}`)
    .join(" ");
  return `(CASE ${prioritySql} ${branches} ELSE 0.0 END)`;
}

/**
 * BM25 inverse document frequency. COALESCE guards the unlikely case of a
 * SQLite build without math functions: a missing LN degrades to a flat idf
 * rather than a NULL score, which would silently break ordering.
 */
export function idfSql(docFreqSql) {
  return `COALESCE(LN(1.0 + ((${TOTAL_DOCS_SQL}) - (${docFreqSql}) + 0.5) / ((${docFreqSql}) + 0.5)), 1.0)`;
}

/** Diminishing-returns transform so a term repeated 50 times cannot dominate. */
export function tfSaturationSql(tfSql, ranking = DEFAULT_SEARCH_RANKING) {
  return `((${tfSql}) / ((${tfSql}) + ${ranking.tfSaturation}))`;
}

/**
 * Bounded recency multiplier: 1.0 for mail from today, decaying linearly to
 * recencyFloor at recencyHalfLifeDays and flat afterwards. Future-dated
 * mail is clamped to 1.0 rather than rewarded.
 *
 * `reference` exists for keyset pagination. Left at its default it is exactly
 * the previous behaviour. A paged search passes the instant frozen on page 1
 * instead, because a score that moves with the wall clock re-orders the result
 * set between pages and the continuation silently skips or repeats rows. The
 * expression is a fixed string chosen by the caller, never user input.
 */
export function recencySql(dateSql, ranking = DEFAULT_SEARCH_RANKING, reference = "julianday('now')") {
  const span = (1 - ranking.recencyFloor).toFixed(4);
  // An absent or unparseable date must not poison the whole score to NULL.
  // Such mail is treated as maximally old, so it lands on the recency floor
  // and still competes on relevance instead of silently sinking to the bottom
  // alongside every other NULL-score row.
  const ageDays = `COALESCE(${reference} - julianday(${dateSql}), 1.0e9)`;
  return `MAX(${ranking.recencyFloor}, 1 - ${span} * MIN(1.0, MAX(0.0, ${ageDays} / ${ranking.recencyHalfLifeDays}.0)))`;
}
