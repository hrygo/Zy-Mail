/**
 * Legacy-compatible entry point for draft review preparation (审阅准备).
 *
 * Use case: `src/application/draft/draft-preparation.js`
 *
 * The facade keeps the historical `prepareDraft` / `derivedRequestId` exports
 * and wires the filesystem import and operation-binding adapters.
 */
import { createOperationService } from "../knowledge/operations.js";
import { importLocalAttachment, readPreparedAttachmentImport } from "./local-attachment-resource.js";
import {
  prepareDraft as prepareDraftUseCase,
  derivedRequestId,
} from "../application/draft/draft-preparation.js";

export { prepareDraftUseCase, derivedRequestId };

export async function prepareDraft(options = {}) {
  return prepareDraftUseCase({
    ...options,
    importAttachment: options.importAttachment ?? importLocalAttachment,
    readPreparedAttachmentImport,
    createOperationService,
  });
}
