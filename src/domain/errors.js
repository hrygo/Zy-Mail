/**
 * Shared structured errors for domain rules and application use cases.
 *
 * Pure module: zero imports. The legacy `src/workspace/errors.js` re-exports
 * this class so existing `instanceof WorkspaceError` checks keep working.
 */
const PRIVATE_DETAIL_KEYS = new Set([
  "absolute_path",
  "api_mid",
  "cause",
  "cookie",
  "cookie_name",
  "file_path",
  "object_key",
  "password",
  "path",
  "secret",
  "sid",
  "stack",
  "token",
]);

function publicDetails(value) {
  if (Array.isArray(value)) return value.map(publicDetails);
  if (!value || typeof value !== "object") return value;

  const result = {};
  for (const [key, child] of Object.entries(value)) {
    if (PRIVATE_DETAIL_KEYS.has(key.toLowerCase())) continue;
    result[key] = publicDetails(child);
  }
  return result;
}

export class WorkspaceError extends Error {
  constructor(code, message, detailsOrOptions, status = 400, retryable = false) {
    const isOptions = detailsOrOptions && typeof detailsOrOptions === "object" && (
      Object.hasOwn(detailsOrOptions, "details")
      || Object.hasOwn(detailsOrOptions, "retryable")
      || Object.hasOwn(detailsOrOptions, "status")
      || Object.hasOwn(detailsOrOptions, "cause")
    );
    const options = isOptions ? detailsOrOptions : { details: detailsOrOptions, status, retryable };
    const { details, cause } = options;
    super(message, { cause });
    this.name = "WorkspaceError";
    this.code = code;
    this.status = options.status ?? status;
    this.retryable = Boolean(options.retryable ?? retryable);
    this.details = details === undefined ? undefined : publicDetails(details);
  }

  toPublic(requestId) {
    const payload = {
      code: this.code,
      message: this.message,
    };
    if (this.details !== undefined) payload.details = publicDetails(this.details);
    if (requestId) payload.request_id = requestId;
    payload.retryable = this.retryable;
    return payload;
  }

  toPublicError(requestId) {
    return this.toPublic(requestId);
  }
}

export function workspaceError(error, fallback = {}) {
  if (error instanceof WorkspaceError) return error;
  return new WorkspaceError(
    fallback.code || "WORKSPACE_INTERNAL_ERROR",
    fallback.message || "Workspace operation failed",
    {
      details: fallback.details,
      retryable: fallback.retryable || false,
      status: fallback.status || 500,
      cause: error,
    },
  );
}
