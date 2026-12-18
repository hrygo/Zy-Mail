/**
 * Token accounting for real-agent evaluation.
 *
 * The previous harness reported a private number:
 *
 *   (input - cached) + cache_write + output + reasoning
 *
 * That is not a token total. In the usage shape emitted by `codex exec`,
 * cached input is a subset of input and reasoning output is a subset of
 * output, so the expression removes a real input population and then adds a
 * detail field a second time. It is retained below only under an explicit
 * legacy name so a historical report can be compared without being mistaken
 * for the acceptance metric.
 *
 * The contract here is deliberately fail-closed. A run whose usage fields are
 * missing, negative, or contradict each other is `incomplete`; it is never
 * silently treated as zero. Cost is optional until a price card is frozen,
 * but an acceptance gate that requires cost must treat an unknown price as
 * missing evidence rather than as zero.
 */

export const USAGE_SEMANTICS = Object.freeze({
  id: "codex_exec_usage_v1",
  total: "input_tokens + output_tokens",
  cached_input: "subset of input_tokens",
  reasoning_output: "subset of output_tokens",
  cache_write: "provider detail; excluded from total unless the provider contract says otherwise",
});

export class UsageAccountingError extends Error {
  constructor(message, { code = "USAGE_INVALID", details = null } = {}) {
    super(message);
    this.name = "UsageAccountingError";
    this.code = code;
    this.details = details;
  }
}

function optionalCount(value, field) {
  if (value === undefined || value === null) return null;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new UsageAccountingError(`${field} must be a non-negative safe integer`, {
      code: "USAGE_FIELD_INVALID",
      details: { field, value },
    });
  }
  return number;
}

function requiredCount(value, field) {
  const number = optionalCount(value, field);
  if (number === null) {
    throw new UsageAccountingError(`${field} is required for a complete usage record`, {
      code: "USAGE_FIELD_MISSING",
      details: { field },
    });
  }
  return number;
}

/**
 * Validate and normalise one provider usage snapshot.
 *
 * `legacy_new_work_tokens` is deliberately not an acceptance metric. It is
 * kept so a report can show exactly how the old number was produced.
 */
export function normaliseUsageSnapshot(usage, { source = "turn.completed" } = {}) {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) {
    throw new UsageAccountingError("usage must be an object", {
      code: "USAGE_SHAPE_INVALID",
      details: { source },
    });
  }
  const input = requiredCount(usage.input_tokens, "input_tokens");
  const output = requiredCount(usage.output_tokens, "output_tokens");
  const cached = optionalCount(usage.cached_input_tokens, "cached_input_tokens");
  const reasoning = optionalCount(usage.reasoning_output_tokens, "reasoning_output_tokens");
  const cacheWrite = optionalCount(usage.cache_write_input_tokens, "cache_write_input_tokens");

  if (cached !== null && cached > input) {
    throw new UsageAccountingError("cached_input_tokens cannot exceed input_tokens", {
      code: "USAGE_RELATION_INVALID",
      details: { cached, input },
    });
  }
  if (reasoning !== null && reasoning > output) {
    throw new UsageAccountingError("reasoning_output_tokens cannot exceed output_tokens", {
      code: "USAGE_RELATION_INVALID",
      details: { reasoning, output },
    });
  }

  return {
    source,
    input_tokens: input,
    cached_input_tokens: cached,
    uncached_input_tokens: cached === null ? null : input - cached,
    output_tokens: output,
    reasoning_output_tokens: reasoning,
    cache_write_input_tokens: cacheWrite,
    total_tokens: input + output,
    // Historical display only. Do not gate on this field.
    legacy_new_work_tokens: cached === null ? null : (input - cached) + output + (cacheWrite ?? 0),
  };
}

function usageFromEvent(event) {
  if (!event || event.type !== "turn.completed" || event.usage === undefined) return null;
  return normaliseUsageSnapshot(event.usage, { source: "turn.completed" });
}

/**
 * Subagent activity seen in one host run.
 *
 * The acceptance criteria require the token total to cover the whole task
 * chain, subagent consumption included. The transport's turn usage carries no
 * subagent breakdown, so if a run spawned any, the harness cannot prove its
 * number is the whole cost — it may be only the parent's share. Rather than
 * certify a total that might be a fraction, the run is marked incomplete and
 * the reason is named.
 *
 * Zero spawns is the stronger claim, not the weaker one: with none, nothing
 * could have been left out.
 */
const SUBAGENT_EVENT_TYPES = Object.freeze([
  "collab_agent_spawn_begin",
  "collab_agent_spawn_end",
  "sub_agent_activity",
  "agent_spawn",
]);

const SUBAGENT_SPAWN_TYPES = Object.freeze(["collab_agent_spawn_begin", "agent_spawn"]);

function subagentFacts(events) {
  const seen = new Set();
  let spawns = 0;
  for (const event of Array.isArray(events) ? events : []) {
    const type = event?.type;
    if (typeof type !== "string" || !SUBAGENT_EVENT_TYPES.includes(type)) continue;
    seen.add(type);
    // Counted, not deduplicated: three spawns are three subagents. Counting a
    // "began" rather than an "ended" also covers a run that crashed mid-spawn,
    // which is exactly when an unaccounted cost is most likely.
    if (SUBAGENT_SPAWN_TYPES.includes(type)) spawns += 1;
  }
  return { subagent_events: [...seen].sort(), subagent_spawns: spawns };
}

function monotonicSnapshots(snapshots) {
  return snapshots.every((snapshot, index) => index === 0 || (
    snapshot.input_tokens >= snapshots[index - 1].input_tokens
    && snapshot.output_tokens >= snapshots[index - 1].output_tokens
  ));
}

/**
 * Fold the usage snapshots in one host run into one accounting record.
 *
 * `codex exec` normally emits one cumulative `turn.completed` snapshot. If a
 * future host emits several, a monotonic series is treated as cumulative and
 * the last snapshot wins. Any other shape is ambiguous and fails closed
 * rather than being guessed into a number.
 */
export function accountUsageEvents(events) {
  const subagent = subagentFacts(events);
  const snapshots = (Array.isArray(events) ? events : [])
    .map(usageFromEvent)
    .filter(Boolean);
  if (snapshots.length === 0) {
    return {
      status: "incomplete",
      code: "USAGE_MISSING",
      semantics: USAGE_SEMANTICS,
      snapshots: 0,
      total_tokens: null,
      ...subagent,
    };
  }

  let selected;
  let aggregation;
  if (snapshots.length === 1) {
    selected = snapshots[0];
    aggregation = "single_cumulative";
  } else if (monotonicSnapshots(snapshots)) {
    selected = snapshots.at(-1);
    aggregation = "cumulative_last";
  } else {
    return {
      status: "incomplete",
      code: "USAGE_AGGREGATION_AMBIGUOUS",
      semantics: USAGE_SEMANTICS,
      snapshots: snapshots.length,
      total_tokens: null,
      ...subagent,
    };
  }

  // Checked last, and deliberately: the parent's number is already known and
  // correct for the parent. The only honest thing left to say is that the
  // record is not the whole task chain, so it cannot certify a total.
  if (subagent.subagent_events.length > 0) {
    return {
      ...selected,
      status: "incomplete",
      code: "USAGE_SUBAGENT_UNVERIFIED",
      semantics: USAGE_SEMANTICS,
      aggregation,
      snapshots: snapshots.length,
      ...subagent,
    };
  }

  return {
    ...selected,
    status: "complete",
    code: "USAGE_COMPLETE",
    aggregation,
    snapshots: snapshots.length,
    ...subagent,
  };
}

function pricePerMillion(value, field) {
  if (value === undefined || value === null) return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) {
    throw new UsageAccountingError(`${field} must be a non-negative number`, {
      code: "PRICE_INVALID",
      details: { field, value },
    });
  }
  return number;
}

/**
 * Compute cost from a frozen price card. Prices are per million tokens.
 * `null` means the price was not frozen; it is not a zero-cost run.
 */
export function usageCost(usage, priceCard = null) {
  if (!usage || usage.status === "incomplete") return null;
  const uncached = pricePerMillion(priceCard?.uncached_input_per_million, "uncached_input_per_million");
  const cached = pricePerMillion(priceCard?.cached_input_per_million, "cached_input_per_million");
  const output = pricePerMillion(priceCard?.output_per_million, "output_per_million");
  if (uncached === null || cached === null || output === null) return null;
  if (usage.uncached_input_tokens === null || usage.cached_input_tokens === null) return null;
  return (
    (usage.uncached_input_tokens * uncached)
    + (usage.cached_input_tokens * cached)
    + (usage.output_tokens * output)
  ) / 1_000_000;
}

/**
 * Cache disclosure. `unknown` is a real value, not a matched pair: two
 * unknown runs cannot be used to claim that both sides had the same cache
 * condition.
 */
export function cacheStratum(row) {
  const input = Number(row?.input_tokens);
  const cached = Number(row?.cached_tokens ?? row?.cached_input_tokens);
  if (!Number.isFinite(input) || input <= 0 || !Number.isFinite(cached)) return "unknown";
  const ratio = cached / input;
  if (ratio >= 0.7) return "warm";
  if (ratio < 0.3) return "cold";
  return "mixed";
}
