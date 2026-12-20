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
import { analyzeReferenceQuotes } from "../domain/draft/reference-quote.js";
import {
  REPLY_CONTENT_SEPARATOR,
  mergeReplyContent,
} from "../domain/draft/reply-merge.js";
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

/**
 * Compose a reply from the saved draft and the original Coremail quote.
 * The draft supplies the complete authored body, including its signature.
 *
 * @param {string} userHtml - the user-confirmed new reply
 * @param {{content: string, isHtml: boolean}} initializedCompose
 * @returns {string} final content for attrs.content
 */
/**
 * Legacy-compatible wrapper: the merge rules live in
 * `src/domain/draft/reply-merge.js`; the parse5-backed signature scanner is
 * injected from the adapter layer.
 */
export function composeReplyContent(userHtml, initializedCompose) {
  return mergeReplyContent(userHtml, initializedCompose, { authoredSignatureBlocks });
}

export { REPLY_CONTENT_SEPARATOR };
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