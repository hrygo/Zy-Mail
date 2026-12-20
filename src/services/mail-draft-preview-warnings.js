/**
 * Legacy-compatible entry point for draft preview advisories.
 *
 * Implementation: `src/application/draft/draft-preview-warnings.js`
 */
import { collectDraftPreviewWarnings } from "../application/draft/draft-preview-warnings.js";
import { replySubjectDrift, subjectBreaksThreadWarning } from "./thread-subject-advisory.js";

export { collectDraftPreviewWarnings };

export function draftPreviewWarnings({ db, preview } = {}) {
  return collectDraftPreviewWarnings({ db, preview }, { replySubjectDrift, subjectBreaksThreadWarning });
}
