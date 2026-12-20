/**
 * Application-layer error carrying the same public shape the sidecar already
 * emits for WorkspaceError (code / message / details / retryable / status).
 * HTTP status is carried as data here; the adapter decides the response code.
 */
export class ApplicationError extends Error {
  constructor(code, message, { status = 400, details, retryable = false } = {}) {
    super(message);
    this.name = "ApplicationError";
    this.code = code;
    this.status = status;
    this.retryable = Boolean(retryable);
    this.details = details;
  }

  toPublic(requestId) {
    const payload = { code: this.code, message: this.message };
    if (this.details !== undefined) payload.details = this.details;
    if (requestId) payload.request_id = requestId;
    payload.retryable = this.retryable;
    return payload;
  }
}

export function applicationError(code, message, status = 400, details, retryable = false) {
  return new ApplicationError(code, message, { status, details, retryable });
}
