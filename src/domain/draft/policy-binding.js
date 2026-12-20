/**
 * Policy binding for a mail draft approval.
 *
 * Pure rule: the fingerprint covers the revision id, its content hash, the
 * redacted send-request digest and whether the recipient policy still requires
 * explicit force confirmation. Changing the recipient policy changes
 * `forceRequired` (or the digest), which changes the fingerprint, which
 * invalidates any approval granted under the old policy.
 */
import { hashCanonical } from "../canonical.js";

export const MAIL_DRAFT_POLICY_BINDING_DOMAIN = "mail-draft-policy";
export const MAIL_DRAFT_POLICY_BINDING_VERSION = 2;

export function draftPolicyFingerprint({ revisionId, contentHash, contentDigest, forceRequired }) {
  return hashCanonical(MAIL_DRAFT_POLICY_BINDING_DOMAIN, MAIL_DRAFT_POLICY_BINDING_VERSION, {
    revision_id: revisionId,
    content_hash: contentHash,
    content_digest: contentDigest,
    force_required: Boolean(forceRequired),
  });
}
