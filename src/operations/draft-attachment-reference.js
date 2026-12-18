const REGISTERED_REFERENCE = /^(?:rs_[A-Za-z0-9_-]+|email_attachment:\d+)$/u;

/** Identifier forms accepted by draft preparation without a local file import. */
export function isRegisteredDraftAttachmentReference(value) {
  return typeof value === "string" && REGISTERED_REFERENCE.test(value);
}
