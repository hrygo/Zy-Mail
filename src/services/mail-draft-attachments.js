/**
 * Legacy-compatible entry point for draft attachment staging.
 *
 * Adapter: `src/infrastructure/draft/draft-attachment-stage.js`
 *
 * The facade keeps the historical exports and the `paths.workspaceTmp`
 * default staging root, and injects the attachment-content-store
 * collaborators the infrastructure module must not import itself.
 */
import { paths } from "../paths.js";
import { RESOURCE_BLOCK_REASONS, resolveManagedResource, resourceReaderFor } from "./attachment-content-store.js";
import { stageDraftAttachments, cleanupDraftAttachmentStage } from "../infrastructure/draft/draft-attachment-stage.js";

export { stageDraftAttachments, cleanupDraftAttachmentStage };

export async function stageManagedDraftAttachments(options = {}) {
  return stageDraftAttachments({
    ...options,
    stagingRoot: options.stagingRoot ?? paths.workspaceTmp,
    resolveManagedResource,
    resourceReaderFor,
    RESOURCE_BLOCK_REASONS,
  });
}

export function cleanupManagedDraftAttachmentStage(stageDir, options = {}) {
  return cleanupDraftAttachmentStage(stageDir, {
    stagingRoot: paths.workspaceTmp,
    ...options,
  });
}
