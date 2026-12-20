/**
 * Pure query validation for the mail-side read surfaces (Today / Focus /
 * Waiting candidates). Lifted out of routes/mail.js so validation is shared
 * and transport-free; callers receive plain options or a typed error code.
 */
export const TODAY_QUERY_FIELDS = new Set(["as_of", "timezone"]);

export function parseTodayQuery(query) {
  if (!query || typeof query !== "object" || Array.isArray(query)) {
    return { error: { code: "INVALID_QUERY", message: "Today query is invalid" } };
  }

  const options = {};
  for (const key of Object.keys(query)) {
    if (!TODAY_QUERY_FIELDS.has(key)) {
      return { error: { code: "INVALID_QUERY", message: "Today query contains an unknown parameter" } };
    }
    if (Array.isArray(query[key])) {
      return { error: { code: "INVALID_QUERY", message: "Today query does not allow duplicate parameters" } };
    }
    if (typeof query[key] !== "string") {
      return { error: { code: "INVALID_QUERY", message: "Today query parameter values must be strings" } };
    }
    options[key] = query[key];
  }
  return { options };
}

export const FOCUS_QUERY_FIELDS = new Set(["section", "page_size", "offset", "snapshot_version"]);
export const VALID_SECTIONS = new Set(["today", "upcoming", "review", "waiting", "tracking"]);

export function parseFocusQuery(query) {
  if (!query || typeof query !== "object" || Array.isArray(query)) {
    return { error: { code: "INVALID_QUERY", message: "Focus query is invalid" } };
  }
  for (const key of Object.keys(query)) {
    if (!FOCUS_QUERY_FIELDS.has(key)) {
      return { error: { code: "INVALID_QUERY", message: `Unknown query parameter: ${key}` } };
    }
    if (Array.isArray(query[key])) {
      return { error: { code: "INVALID_QUERY", message: `Duplicate query parameter: ${key}` } };
    }
  }

  const section = query.section ?? "today";
  if (!VALID_SECTIONS.has(section)) {
    return { error: { code: "INVALID_QUERY", message: "section must be today, upcoming, review, waiting, or tracking" } };
  }

  let pageSize = 20;
  if (query.page_size !== undefined) {
    const parsed = Number(query.page_size);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 50) {
      return { error: { code: "INVALID_QUERY", message: "page_size must be an integer between 1 and 50" } };
    }
    pageSize = parsed;
  }

  let offset = 0;
  if (query.offset !== undefined) {
    const parsed = Number(query.offset);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      return { error: { code: "INVALID_QUERY", message: "offset must be a non-negative integer" } };
    }
    offset = parsed;
  }

  const snapshotVersion = query.snapshot_version !== undefined ? String(query.snapshot_version) : undefined;

  return {
    options: {
      section,
      page_size: pageSize,
      offset,
      snapshot_version: snapshotVersion,
    },
  };
}

export const WAITING_CANDIDATES_QUERY_FIELDS = new Set(["limit", "as_of"]);

export function parseWaitingCandidatesQuery(query) {
  if (!query || typeof query !== "object" || Array.isArray(query)) {
    return { error: { code: "INVALID_QUERY", message: "Waiting candidates query is invalid" } };
  }
  for (const key of Object.keys(query)) {
    if (!WAITING_CANDIDATES_QUERY_FIELDS.has(key)) {
      return { error: { code: "INVALID_QUERY", message: `Unknown query parameter: ${key}` } };
    }
    if (Array.isArray(query[key])) {
      return { error: { code: "INVALID_QUERY", message: `Duplicate query parameter: ${key}` } };
    }
  }
  let limit = 20;
  if (query.limit !== undefined) {
    if (typeof query.limit !== "string" || query.limit.trim() === "") {
      return { error: { code: "INVALID_QUERY", message: "limit must be an integer between 1 and 50" } };
    }
    const parsed = Number(query.limit);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 50) {
      return { error: { code: "INVALID_QUERY", message: "limit must be an integer between 1 and 50" } };
    }
    limit = parsed;
  }
  let asOf;
  if (query.as_of !== undefined) {
    if (typeof query.as_of !== "string") {
      return { error: { code: "INVALID_QUERY", message: "as_of must be a valid timestamp" } };
    }
    const trimmed = query.as_of.trim();
    if (trimmed) {
      if (!Number.isFinite(Date.parse(trimmed))) {
        return { error: { code: "INVALID_QUERY", message: "as_of must be a valid timestamp" } };
      }
      asOf = trimmed;
    }
  }
  return { options: { limit, asOf } };
}
