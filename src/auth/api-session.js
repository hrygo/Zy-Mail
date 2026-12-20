/**
 * Legacy-compatible entry point for the Coremail JSON API session.
 *
 * The implementation now lives in `src/infrastructure/coremail/coremail-gateway.js`
 * (CoremailGatewayPort). This module wires the legacy collaborators the gateway
 * needs (session store, health probe, mail helpers, product profile) and keeps
 * every previously exported symbol and behaviour stable for existing callers and
 * tests:
 *
 *   ApiSession, SessionExpiredError, SessionHealthInconclusiveError,
 *   NEXT_FOLDER, REPLY_CONTENT_SEPARATOR, composeReplyContent,
 *   parseContentDispositionFilename
 */
import { loadSession, saveSession, refreshSession } from "./browser-session.js";
import { htmlToText, findHeader, normalizeRecipientAddress } from "../constants.js";
import { pingSession } from "./session-health.js";
import { coremailFetch } from "./coremail-transport.js";
import { resolveSingleMessageThread } from "../services/thread-resolver.js";
import { analyzeReferenceQuotes } from "../services/reference-quote.js";
import { authoredSignatureBlocks } from "../services/mail-signature.js";
import { assertProductProfileAvailable } from "../product-profile.js";
import {
  configureCoremailGatewayDependencies,
  CoremailGateway,
  NEXT_FOLDER,
  parseContentDispositionFilename,
} from "../infrastructure/coremail/coremail-gateway.js";

export {
  SessionExpiredError,
  SessionHealthInconclusiveError,
} from "../domain/auth/errors.js";
export { NEXT_FOLDER, parseContentDispositionFilename };

function apiBase() {
  return assertProductProfileAvailable().coremailApiBase;
}

/** Deterministic separator between a new reply and the original quote. */
export const REPLY_CONTENT_SEPARATOR = '<div data-zymail-reply-separator="true"><br></div>';

function replyComposeError(code, detail) {
  const error = new Error(code + (detail ? ": " + detail : ""));
  error.code = code;
  return error;
}

function normalizeMarkupForComparison(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .replace(/>\s+</g, "><")
    .trim()
    .toLowerCase();
}

/**
 * Compose a reply from the saved draft and the original Coremail quote.
 * The draft supplies the complete authored body, including its signature.
 *
 * @param {string} userHtml - the user-confirmed new reply
 * @param {{content: string, isHtml: boolean}} initializedCompose
 * @returns {string} final content for attrs.content
 */
export function composeReplyContent(userHtml, initializedCompose) {
  if (typeof userHtml !== "string" || !userHtml.trim()) {
    throw replyComposeError("reply_user_content_missing", "user reply content is empty");
  }
  if (!initializedCompose || typeof initializedCompose !== "object") {
    throw replyComposeError("reply_init_content_missing", "Coremail reply compose state is missing");
  }
  if (typeof initializedCompose.content !== "string" || !initializedCompose.content.trim()) {
    throw replyComposeError("reply_init_content_missing", "Coremail reply compose content is empty");
  }
  if (typeof initializedCompose.isHtml !== "boolean") {
    throw replyComposeError("reply_init_mode_missing", "Coremail reply compose isHtml is missing or invalid");
  }
  // The CLI/API accepts HTML.  Silently converting it to plain text would
  // change user content and could damage Coremail's structured quote, so fail
  // closed when the server asks for a non-HTML compose.
  if (!initializedCompose.isHtml) {
    throw replyComposeError("reply_init_content_mode_unsupported", "cannot safely merge an HTML reply into a plain-text compose");
  }
  const initializedContent = initializedCompose.content;
  const quoteAnalysis = analyzeReferenceQuotes(initializedContent);
  const sourceQuote = quoteAnalysis.blocks.find((block) => block.referenceAncestorDepth === 0);
  if (!quoteAnalysis.balanced || quoteAnalysis.topLevel !== 1 || !sourceQuote) {
    throw replyComposeError("reply_init_content_missing", "Coremail reply compose ReferenceQuote is missing");
  }
  const quote = initializedContent.slice(sourceQuote.start, sourceQuote.end);

  // A legacy editor value can include the exact initialized compose body.
  // Retain only its quote and keep the saved draft's own signature.
  const content = userHtml.trim().replace(initializedContent, () => quote);
  if (authoredSignatureBlocks(content).length > 1) {
    throw replyComposeError("compose_signature_duplicate", "compose content has multiple signature blocks");
  }
  const currentQuote = analyzeReferenceQuotes(content);
  if (currentQuote.balanced && currentQuote.total === 0) return content + REPLY_CONTENT_SEPARATOR + quote;
  const existing = currentQuote.blocks.find((block) => block.referenceAncestorDepth === 0);
  if (currentQuote.balanced && currentQuote.topLevel === 1 && existing
    && normalizeMarkupForComparison(content.slice(existing.start, existing.end)) === normalizeMarkupForComparison(quote)) {
    return content.slice(0, existing.start) + quote + content.slice(existing.end);
  }
  throw replyComposeError("reply_user_quote_conflict", "compose content does not use the original quote");
}

configureCoremailGatewayDependencies({
  getApiBase: apiBase,
  loadSession,
  saveSession,
  refreshSession,
  pingSession,
  coremailFetch,
  htmlToText,
  findHeader,
  normalizeRecipientAddress,
  resolveSingleMessageThread,
  analyzeReferenceQuotes,
  authoredSignatureBlocks,
  composeReplyContent,
});

/**
 * Compatibility name for CoremailGateway (implements CoremailGatewayPort).
 * Aliasing (not subclassing) keeps the real method set on ApiSession.prototype
 * for callers that enumerate it (e.g. the agent-eval synthetic transport).
 */
export const ApiSession = CoremailGateway;
