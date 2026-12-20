import { extractEmail, htmlToText, normalizeSubject } from "../constants.js";
import { createLocalCliPrincipal, authorizeRead, effectiveSensitivity } from "../knowledge/policy.js";
import { attachmentParserFormat, isRasterAttachment } from "../parsers/index.js";
import { paths } from "../paths.js";
import { projectAttachmentRow } from "./agent-attachment-read.js";
import { attachmentEligibility } from "./daily-workflow-semantic.js";
import { compactSearchText, compactSqlExpression } from "./search-normalize.js";
import { isPublicId } from "../workspace/ids.js";
import { configureAgentContextBundle } from "../infrastructure/sqlite/agent-context-bundle.js";

// Compatibility facade: the SQLite context bundle reader lives in the infrastructure layer.
configureAgentContextBundle({
  extractEmail, htmlToText, normalizeSubject, createLocalCliPrincipal, authorizeRead, effectiveSensitivity,
  attachmentParserFormat, isRasterAttachment, paths, projectAttachmentRow, attachmentEligibility,
  compactSearchText, compactSqlExpression, isPublicId,
});

export * from "../infrastructure/sqlite/agent-context-bundle.js";
