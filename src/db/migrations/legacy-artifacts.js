import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { assertContract } from "../../contracts/index.js";

const KNOWN_ARTIFACT = /^(?:agent-briefing|patrol-briefing|patrol-state|agent-analysis|feishu-card|action-items|\.briefing-snapshot|briefing-snapshot|unread-.+|sent-.+)\.json$/i;
const compareText = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

function isKnownArtifact(path) {
  return KNOWN_ARTIFACT.test(basename(String(path || "")));
}

function isCurrentV2(name, value) {
  if (value?.schema_version !== 2) return false;
  if (name === "agent-briefing.json" || name === "patrol-briefing.json") {
    assertContract("briefing-v2", value);
    return true;
  }
  if (name === ".briefing-snapshot.json" || name === "briefing-snapshot.json") {
    assertContract("briefing-v2", value);
    return true;
  }
  // Current snapshots/cards carry a v2 schema marker and are validated by
  // their producer. Unknown v2-shaped known artifacts are still retained.
  return ["feishu-card.json", "action-items.json"].includes(name)
    || name.startsWith("unread-")
    || name.startsWith("sent-");
}

/** Classify without modifying or deleting the supplied artifact. */
export function classifyLegacyArtifact(path, value) {
  const name = basename(String(path || "")).toLowerCase();
  if (!isKnownArtifact(path)) return "invalid";
  try {
    if (isCurrentV2(name, value)) return "v2";
    if (value && typeof value === "object" && (value.schema_version === 1 || Array.isArray(value.emails)
      || name === "patrol-state.json")) return "legacy";
  } catch {
    return "invalid";
  }
  return "invalid";
}

function estimatedRows(value) {
  if (Array.isArray(value?.emails)) return value.emails.length;
  if (Array.isArray(value?.messages)) return value.messages.length;
  return 0;
}

/**
 * Inspect known local snapshots. The report is intentionally read-only:
 * patrol-state.json remains available for audit and no cursor is inferred from
 * a remote api_mid or from an old file.
 */
export function scanLegacyArtifacts({ dataDir } = {}) {
  const artifacts = [];
  if (!dataDir || !existsSync(dataDir)) {
    return {
      schema_version: 1,
      artifacts,
      preserved: [],
      legacy_count: 0,
      v2_count: 0,
      invalid_count: 0,
      estimated_rows: 0,
    };
  }
  for (const entry of readdirSync(dataDir, { withFileTypes: true })) {
    if (!entry.isFile() || !isKnownArtifact(entry.name)) continue;
    const path = join(dataDir, entry.name);
    let value;
    let parseError = null;
    try {
      value = JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      parseError = String(error?.message || error).slice(0, 200);
    }
    const classification = parseError ? "invalid" : classifyLegacyArtifact(entry.name, value);
    const preserved = entry.name.toLowerCase() === "patrol-state.json";
    artifacts.push({
      name: entry.name,
      classification,
      estimated_rows: parseError ? 0 : estimatedRows(value),
      preserved,
      parse_error: parseError,
    });
  }
  artifacts.sort((left, right) => compareText(left.name, right.name));
  return {
    schema_version: 1,
    artifacts,
    preserved: artifacts.filter((artifact) => artifact.preserved).map((artifact) => artifact.name),
    legacy_count: artifacts.filter((artifact) => artifact.classification === "legacy").length,
    v2_count: artifacts.filter((artifact) => artifact.classification === "v2").length,
    invalid_count: artifacts.filter((artifact) => artifact.classification === "invalid").length,
    estimated_rows: artifacts.reduce((total, artifact) => total + artifact.estimated_rows, 0),
  };
}
