/**
 * Legacy-compatible entry point for the human compose session service.
 *
 * Orchestration: `src/application/draft/human-compose-use-case.js`
 * Pure intent rules: `src/domain/draft/compose-intent.js`
 *
 * The facade supplies the configuration/path defaults and the I/O adapters the
 * use case must not import itself, preserving the historical factory options.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { MY_EMAIL, MY_NAME } from "../constants.js";
import { config } from "../config.js";
import { paths } from "../paths.js";
import { createOperationIdempotencyAdapter } from "../workspace/operation-idempotency.js";
import { MAX_SEND_ATTACHMENT_BYTES } from "./send-attachments.js";
import { sanitizeHumanComposeHtml } from "./human-compose-html.js";
import { withInstalledMailSignature } from "./mail-signature.js";
import { resolveExistingAttachmentPath } from "./attachment-path.js";
import { createHumanComposeUseCase } from "../application/draft/human-compose-use-case.js";

export { createHumanComposeUseCase };

export function createHumanComposeService(options = {}) {
  return createHumanComposeUseCase({
    storageRoot: join(paths.data, "human-compose"),
    attachmentRoot: paths.attachments,
    sender: { name: MY_NAME, email: MY_EMAIL },
    draftTtlDays: config.compose?.draftTtlDays ?? 30,
    trivialDraftTtlDays: config.compose?.trivialDraftTtlDays ?? 3,
    ephemeralDraftTtlHours: config.compose?.ephemeralDraftTtlHours ?? 24,
    emptyDraftTtlDays: config.compose?.emptyDraftTtlDays ?? Math.max(1, Math.round((config.compose?.ephemeralDraftTtlHours ?? 24) / 24)),
    existsSync,
    mkdir,
    readFile,
    rm,
    writeFile,
    createOperationIdempotencyAdapter,
    MAX_SEND_ATTACHMENT_BYTES,
    sanitizeHumanComposeHtml,
    withInstalledMailSignature,
    resolveExistingAttachmentPath,
    ...options,
  });
}
