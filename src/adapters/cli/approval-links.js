/**
 * Protected approval-page links for the headless one-time WebUI rail.
 *
 * These URLs stay loopback-only. The native App deep link is additive: it
 * opens the same draft review inside the App and never grants approval.
 */
import { config } from "../../config.js";
import { draftApprovalDeepLink, loginDeepLink, openAppDeepLink } from "./native-app.js";

export function webuiOrigin(port = config.webui?.port ?? 12345) {
  return "http://127.0.0.1:" + port;
}

export function draftReviewPath(draftId, approvalRequestId) {
  return "/?mail_draft_id=" + encodeURIComponent(draftId) + "&mail_approval_request_id=" + encodeURIComponent(approvalRequestId);
}

export function draftReviewUrl(draftId, approvalRequestId, options = {}) {
  return new URL(draftReviewPath(draftId, approvalRequestId), webuiOrigin(options.port) + "/").toString();
}

export function recallReviewUrl(approvalRequestId) {
  const url = new URL(webuiOrigin());
  url.searchParams.set("mail_recall_approval_request_id", approvalRequestId);
  return url.toString();
}

export { draftApprovalDeepLink, loginDeepLink, openAppDeepLink };
