/**
 * Registered draft attachment reference forms — pure.
 * A reference matching this form already exists in the attachment store and
 * must not be treated as a local path to import.
 */
const REGISTERED_REFERENCE = /^(?:rs_[A-Za-z0-9_-]+|email_attachment:\d+)$/u;

/** Identifier forms accepted by draft preparation without a local file import. */
export function isRegisteredDraftAttachmentReference(value) {
  return typeof value === "string" && REGISTERED_REFERENCE.test(value);
}
