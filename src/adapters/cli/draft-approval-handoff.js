import { draftApprovalDeepLink } from "./native-app.js";

export function draftApprovalHandoff(approval, { pendingCode = "DRAFT_APPROVAL_REQUIRED" } = {}) {
  if (approval.blocking_delivery && approval.status !== "consumed") {
    return {
      code: "DRAFT_DELIVERY_ALREADY_ATTEMPTED",
      message: "This draft already has a delivery record. Read the original delivery before taking another action.",
      nextAction: { code: "READ_DELIVERY_STATUS", args: approval.blocking_delivery },
    };
  }
  if (approval.actionable === true) {
    const deepLink = draftApprovalDeepLink(approval.draft_id);
    return {
      code: pendingCode,
      message: "Approve this draft in the native Zy-Mail App (or its protected approval page)",
      nextAction: {
        code: "AWAIT_HUMAN_APPROVAL",
        instruction: deepLink
          ? "Share the review URL and the zy-mail:// deep link with the user, then end this turn. Approval happens only in the native App or its protected approval page; after approval, the user returns to this chat to confirm continuation."
          : "Share the review URL and end this turn. After approval in the protected approval page, the user returns to this chat to confirm continuation.",
        ...(deepLink ? { deep_link: deepLink } : {}),
      },
    };
  }
  if (approval.status === "approved" && approval.binding_current && !approval.expired) {
    return {
      code: "DRAFT_APPROVAL_GRANTED",
      message: "The UI has approved this revision. Continue in the original chat after the user confirms.",
      nextAction: { code: "CONTINUE_AFTER_USER_CONFIRMATION" },
    };
  }
  if (approval.status === "consumed") {
    return {
      code: "DRAFT_APPROVAL_CONSUMED",
      message: "This approval has been used. Read the original delivery record.",
      nextAction: {
        code: "READ_DELIVERY_STATUS",
        args: approval.consumed_delivery_id ? { delivery_id: approval.consumed_delivery_id } : { draft_id: approval.draft_id },
      },
    };
  }
  return {
    code: "DRAFT_APPROVAL_INACTIVE",
    message: "This approval no longer applies. Recheck the current revision and request fresh approval only for an authorized send.",
    nextAction: { code: "READ_CURRENT_REVISION_FIRST", args: { draft_id: approval.draft_id } },
  };
}
