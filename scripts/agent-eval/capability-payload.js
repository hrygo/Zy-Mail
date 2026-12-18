/**
 * Capability payload — the context an agent must accept before it can do
 * anything.
 *
 * Nothing is pushed to a CLI host: the agent fetches a command index and the
 * schemas it decides it needs, and every byte of that is context it paid for.
 * This module measures that fetch, because a capability cost that is never
 * measured is a cost that silently grows.
 *
 * The unit is bytes, not tokens. Bytes are exactly computable offline and do
 * not depend on which model answered; tokens are model-dependent, and this
 * harness knows what it requested, not what served the run. A token figure is
 * reported next to the byte figure, derived from it by a declared heuristic
 * and labelled as the estimate it is. The gate uses bytes.
 */
import { createHash } from "node:crypto";

import {
  introspectionEntries,
  schemaForSubcommand,
  schemaIndex,
} from "../../src/cli/command-schemas.js";

const JSON_INDENT = 2;

/**
 * Wire bytes, not rendered bytes.
 *
 * The command index reaches the agent as compact JSON on stdout, so compact is
 * what the transport costs. Pretty printing is what a host may render into the
 * model's context, and which of the two governs the token bill depends on the
 * host rather than on this product.
 *
 * Both are reported because the difference between them is close to a factor
 * of two — larger than most of the changes this harness exists to detect. A
 * single figure quoted without naming its form is wrong by that factor, and an
 * acceptance gate built on it would either wave through a regression or fail a
 * run that never cost anything. The compact form is `bytes` because it is the
 * one that is true regardless of host; `rendered_bytes` carries the other.
 */
function wireBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/**
 * Pretty-printed bytes, reported beside the wire figure and never instead of
 * it.
 *
 * Named for what it measures rather than for a serialisation, because the
 * mistake this harness made three times was reaching for whichever helper was
 * nearest: a pretty figure in one place, then a compact index added to pretty
 * schemas in another. Both produced a number roughly twice the truth and a
 * conclusion that looked reasonable while being wrong.
 */
function renderedBytes(value) {
  return Buffer.byteLength(`${JSON.stringify(value, null, JSON_INDENT)}\n`, "utf8");
}

function digest(text) {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * A deliberately crude conversion, kept in one place so a reader can see
 * exactly what the number is. Four characters per token is the usual rule of
 * thumb for English and JSON, and these payloads are descriptions and schemas,
 * so that is the right neighbourhood. It is an estimate and is labelled as one
 * everywhere it appears.
 */
export function estimateTokensFromBytes(bytes) {
  return {
    tokens: Math.ceil(bytes / 4),
    method: "chars_div_4_heuristic",
    exact: false,
  };
}

/**
 * The CLI counterpart: everything the agent may have to read to learn the
 * interface. The index is the floor — an agent that reads nothing else still
 * learns every command and subcommand that exists. Per-subcommand schemas are
 * counted separately because they are opt-in, and a real run usually fetches
 * only the two or three its task needs. Both numbers are reported so a reader
 * can see the floor, the ceiling and which one a given run actually paid.
 */
export function measureCliCapabilityPayload() {
  const index = schemaIndex();
  const indexWire = JSON.stringify({ index });
  const indexText = `${JSON.stringify({ index }, null, JSON_INDENT)}\n`;
  const perSchema = introspectionEntries().map((entry) => {
    const [command, subcommand] = entry.split(" ");
    return {
      entry,
      bytes: wireBytes(schemaForSubcommand(command, subcommand) ?? null),
      rendered_bytes: renderedBytes(schemaForSubcommand(command, subcommand) ?? null),
    };
  });
  const indexBytes = Buffer.byteLength(indexWire, "utf8");
  const schemaBytes = perSchema.reduce((sum, item) => sum + item.bytes, 0);
  return {
    entry: "cli",
    profile: "n/a",
    transport: "fetched_by_agent",
    commands: Object.keys(index).length,
    schemas: perSchema.length,
    index_bytes: indexBytes,
    index_sha256: digest(indexText),
    rendered_index_bytes: Buffer.byteLength(indexText, "utf8"),
    serialization: "compact_jsonrpc",
    // The floor: the index alone is enough to know the surface exists.
    bytes: indexBytes,
    // The ceiling: index plus every schema the agent could ask for.
    max_bytes: indexBytes + schemaBytes,
    per_schema: perSchema,
    token_estimate: estimateTokensFromBytes(indexBytes),
    max_token_estimate: estimateTokensFromBytes(indexBytes + schemaBytes),
  };
}

/**
 * The measured capability cost of the one entry, in the shape the measurement
 * coverage report consumes. A profile the harness cannot measure says so
 * instead of reporting zero.
 */
export function measureCapabilityPayload({ profile }) {
  if (profile === "cli") {
    return { status: "measured", ...measureCliCapabilityPayload() };
  }
  return {
    status: "unmeasurable",
    reason: `no capability payload is defined for profile ${String(profile)}`,
    bytes: null,
    token_estimate: null,
  };
}
