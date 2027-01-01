import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";

import { MailDraftsPanel, type MailDraftsApi, type MailDraftsNavigationState } from "./MailDraftsPanel";
import { WorkspaceApiError } from "../workspace/api";
import type { MailDetailData } from "../types";
import type {
  AttachmentCandidate,
  AttachmentCandidateSearchResponse,
  HumanComposeSession,
  MailDraft,
  MailDraftApprovalRequest,
  MailDraftApprovalSummary,
  MailDraftDeliveryResponse,
  MailDraftPreview,
  MailDraftSummary,
  MailRecallApprovalRequest,
} from "../workspace/types";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

const revision = {
  schema_version: 1 as const,
  revision_id: "dv_1",
  draft_id: "dr_1",
  revision_no: 1,
  content_hash: "hash_1",
  to: ["alice@example.com"],
  cc: [],
  bcc: [],
  subject: "项目进展",
  html_body: "<p>请查看最新进展。</p>",
  mode: "new" as const,
  reply_to_api_mid: null,
  reply_target_rfc_message_id: null,
  attachments: [
    { resource_id: "res_1", filename: "计划.pdf", media_type: "application/pdf", size: 1024, content_hash: "sha256:abc" },
  ],
  created_by: "local_user",
  created_at: "2026-09-05T09:00:00+08:00",
};

const draft: MailDraft = {
  schema_version: 1,
  draft_id: "dr_1",
  version: 1,
  status: "draft",
  current_revision_id: revision.revision_id,
  current_revision: revision,
  approved_revision_id: null,
  approved_content_hash: null,
  approval_expires_at: null,
  approval_confirmed_at: null,
  sent_api_mid: null,
  sent_rfc_message_id: null,
  last_error_code: null,
  last_error_at: null,
  created_at: revision.created_at,
  updated_at: revision.created_at,
};

const secondRevision = { ...revision, revision_id: "dv_2", draft_id: "dr_2", subject: "另一个草稿" };
const secondDraft: MailDraft = { ...draft, draft_id: "dr_2", current_revision_id: secondRevision.revision_id, current_revision: secondRevision };

const draftWithStatus = (
  draftId: string,
  status: MailDraft["status"],
  subject: string,
  updatedAt: string,
): MailDraft => {
  const nextRevision = { ...revision, revision_id: `dv_${draftId}`, draft_id: draftId, subject };
  return {
    ...draft,
    draft_id: draftId,
    status,
    current_revision_id: nextRevision.revision_id,
    current_revision: nextRevision,
    created_at: updatedAt,
    updated_at: updatedAt,
  };
};

const replyRevision = {
  ...revision,
  revision_id: "dv_reply",
  draft_id: "dr_reply",
  subject: "线程回复",
  mode: "reply" as const,
  reply_to_api_mid: "api_mid_target",
  reply_target_rfc_message_id: "<target@example.com>",
};
const replyDraft: MailDraft = {
  ...draft,
  draft_id: "dr_reply",
  current_revision_id: replyRevision.revision_id,
  current_revision: replyRevision,
};

const summary = (item: MailDraft): MailDraftSummary => ({
  schema_version: 1,
  draft_id: item.draft_id,
  version: item.version,
  status: item.status,
  current_revision_id: item.current_revision_id,
  subject: item.current_revision?.subject || null,
  to: item.current_revision?.to || [],
  cc: item.current_revision?.cc || [],
  bcc: item.current_revision?.bcc || [],
  mode: item.current_revision?.mode || null,
  reply_to_api_mid: item.current_revision?.reply_to_api_mid || null,
  reply_target_rfc_message_id: item.current_revision?.reply_target_rfc_message_id || null,
  content_hash: item.current_revision?.content_hash || null,
  attachment_count: item.current_revision?.attachments.length || 0,
  approved_revision_id: item.approved_revision_id,
  approved_content_hash: item.approved_content_hash,
  approval_expires_at: item.approval_expires_at,
  approval_confirmed_at: item.approval_confirmed_at,
  sent_api_mid: item.sent_api_mid,
  sent_rfc_message_id: item.sent_rfc_message_id,
  last_error_code: item.last_error_code,
  last_error_at: item.last_error_at,
  created_at: item.created_at,
  updated_at: item.updated_at,
});

const preview: MailDraftPreview = {
  draft_id: draft.draft_id,
  status: "awaiting_confirmation",
  revision_id: revision.revision_id,
  content_hash: revision.content_hash,
  content_digest: "digest_1",
  approval_token: "approval-token-should-stay-private",
  expires_at: "2026-09-05T10:00:00+08:00",
  approval_expires_at: "2026-09-05T10:00:00+08:00",
  force_required: false,
  preview: {
    to: revision.to,
    cc: revision.cc,
    bcc: revision.bcc,
    subject: revision.subject,
    html: revision.html_body,
    attachments: revision.attachments.map(({ filename, media_type, size }) => ({ filename, media_type, size })),
    mode: revision.mode,
  },
};

const delivery = (status: MailDraftDeliveryResponse["status"]): MailDraftDeliveryResponse => ({
  draft_id: draft.draft_id,
  revision_id: revision.revision_id,
  status,
  sent_api_mid: status === "sent" ? "api_mid_1" : null,
  sent_rfc_message_id: status === "sent" ? "<message-1@example.com>" : null,
  last_error_code: status === "sent_unverified" ? "readback_unverified" : null,
  verification: { ok: status === "sent", attempts: 1, failures: status === "sent" ? [] : ["readback_unverified"] },
  attachment_materialization: {
    status: status === "sent" ? "ready" : "pending",
    total: 1,
    materialized: status === "sent" ? 1 : 0,
    pending_count: status === "sent" ? 0 : 1,
    error_count: status === "sent" ? 0 : 1,
    reasons: status === "sent_unverified" ? ["SERVER_READBACK_MISSING"] : [],
  },
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function createApi(overrides: Partial<MailDraftsApi> = {}): MailDraftsApi {
  const mailDrafts = vi.fn().mockResolvedValue({ data: [summary({ ...draft, status: "awaiting_confirmation" })], next_after: null });
  const mailDraft = vi.fn().mockResolvedValue(draft);
  const createMailDraft = vi.fn().mockResolvedValue({ ...draft, revision_id: revision.revision_id, revision_no: 1, event_id: "event_1", request_id: "req_1" });
  const reviseMailDraft = vi.fn().mockResolvedValue({ ...draft, revision_id: "dv_2", revision_no: 2, event_id: "event_2", request_id: "req_2" });
  const previewMailDraft = vi.fn().mockResolvedValue(preview);
  const sendMailDraft = vi.fn().mockResolvedValue(delivery("sent"));
  const cancelMailDraft = vi.fn().mockResolvedValue({ ...draft, status: "cancelled" as const });
  return { mailDrafts, mailDraft, createMailDraft, reviseMailDraft, previewMailDraft, sendMailDraft, cancelMailDraft, ...overrides };
}

const APPROVAL_REQUEST_ID = "req_approval_1";

const approvalSummary = (overrides: Partial<MailDraftApprovalSummary> = {}): MailDraftApprovalSummary => ({
  approval_request_id: APPROVAL_REQUEST_ID,
  draft_id: draft.draft_id,
  revision_id: revision.revision_id,
  content_hash: revision.content_hash,
  requested_actor: "agent:mcp",
  purpose: "mcp_send",
  status: "pending",
  created_at: "2026-09-05T09:30:00+08:00",
  expires_at: "2026-09-05T10:00:00+08:00",
  approved_at: null,
  approved_by: null,
  force_approved: false,
  consumed_delivery_id: null,
  binding_current: true,
  expired: false,
  actionable: true,
  ...overrides,
});

const approvalRequest = (overrides: Partial<MailDraftApprovalRequest> = {}): MailDraftApprovalRequest => ({
  ...approvalSummary(),
  content_digest: "digest_1",
  force_required: false,
  confirmation_channel: "webui",
  preview: {
    to: revision.to,
    cc: revision.cc,
    bcc: revision.bcc,
    subject: revision.subject,
    html: revision.html_body,
    attachments: revision.attachments.map(({ filename, media_type, size }) => ({ filename, media_type, size })),
    mode: revision.mode,
  },
  ...overrides,
});

/**
 * The API an agent-driven deployment actually has: the legacy human
 * preview/send pair plus the approval routes.
 */
function createApprovalApi(
  overrides: Partial<MailDraftsApi> = {},
  request: MailDraftApprovalRequest = approvalRequest(),
  summary: MailDraftApprovalSummary = approvalSummary(),
): MailDraftsApi {
  return createApi({
    mailDraftApprovalRequests: vi.fn().mockResolvedValue({ data: [summary] }),
    mailDraftApprovalRequest: vi.fn().mockResolvedValue(request),
    approveMailDraftApprovalRequest: vi.fn().mockResolvedValue({
      ...approvalSummary({ status: "approved", approved_at: "2026-09-05T09:40:00+08:00", approved_by: "local_user", actionable: false }),
      sent: false as const,
      next_action: "The draft is approved. Return to the original chat and confirm that the agent should send it.",
    }),
    rejectMailDraftApprovalRequest: vi.fn().mockResolvedValue(approvalSummary({ status: "rejected", approved_by: "local_user" })),
    revokeMailDraftApprovals: vi.fn().mockResolvedValue({ draft_id: draft.draft_id, revoked: 1 }),
    ...overrides,
  });
}

function approvalButton(label: string): HTMLButtonElement | undefined {
  return Array.from(container?.querySelectorAll<HTMLButtonElement>("button") || [])
    .find((candidate) => candidate.textContent?.includes(label));
}

async function mount(api: MailDraftsApi, extraProps?: Partial<import("./MailDraftsPanel").MailDraftsPanelProps>) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<MailDraftsPanel api={api} {...extraProps} />);
    await Promise.resolve();
    await Promise.resolve();
  });
}

function button(label: string): HTMLButtonElement | undefined {
  return Array.from(container?.querySelectorAll<HTMLButtonElement>("button") || []).find((candidate) => candidate.textContent?.includes(label));
}

function draftItem(label: string): HTMLButtonElement | undefined {
  return Array.from(container?.querySelectorAll<HTMLButtonElement>("[data-testid='mail-draft-select']") || []).find((candidate) => candidate.textContent?.includes(label));
}

test("loads the draft list and selected detail with safe metadata", async () => {
  const api = createApi();
  await mount(api);

  expect(api.mailDrafts).toHaveBeenCalledTimes(1);
  expect(api.mailDraft).toHaveBeenCalledWith("dr_1");
  expect(container?.textContent).toContain("项目进展");
  expect(container?.textContent).toContain("草稿");
  expect(container?.textContent).toContain("计划.pdf");
  expect(container?.textContent).toContain("alice@example.com");
});

test("opens no draft when the active filter has no matching draft", async () => {
  const sentDraft = draftWithStatus("dr_sent", "sent", "已发送草稿", "2026-09-06T10:00:00+08:00");
  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(sentDraft)], next_after: null }),
  });
  await mount(api);

  expect(api.mailDraft).not.toHaveBeenCalled();
  expect(container?.textContent).toContain("这里还没有邮件。");
  expect(container?.textContent).toContain("选择一封邮件查看");
  expect(container?.querySelector(".mail-draft-detail-body")).toBeNull();
});

test("offers a human-friendly visual body editor with a live preview", async () => {
  const api = createApi();
  await mount(api);

  await act(async () => button("编辑内容")?.click());

  const visualEditor = container?.querySelector<HTMLElement>("[contenteditable='true']");
  expect(container?.textContent).toContain("编辑邮件");
  expect(container?.textContent).toContain("实时预览");
  expect(visualEditor).not.toBeNull();
  expect(visualEditor?.getAttribute("aria-label")).toBe("正文内容");
  expect(container?.querySelector("iframe[title='正文实时预览']")).not.toBeNull();
});

test("allows a pending confirmation draft to be revised before sending", async () => {
  const awaitingDraft = draftWithStatus("dr_awaiting", "awaiting_confirmation", "待确认邮件", "2026-09-06T10:00:00+08:00");
  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(awaitingDraft)], next_after: null }),
    mailDraft: vi.fn().mockResolvedValue(awaitingDraft),
  });
  await mount(api);

  await act(async () => button("编辑内容")?.click());

  expect(container?.querySelector("[data-testid='mail-draft-body-editor']")).not.toBeNull();
  expect(button("保存修改")).toBeDefined();
});

test("defaults to awaiting drafts and sorts them before other drafts by newest update", async () => {
  const awaitingOlder = draftWithStatus("dr_awaiting-old", "awaiting_confirmation", "较早的待确认", "2026-09-05T10:00:00+08:00");
  const awaitingNewer = draftWithStatus("dr_awaiting-new", "awaiting_confirmation", "较新的待确认", "2026-09-06T10:00:00+08:00");
  const ordinaryDraft = draftWithStatus("dr_ordinary", "draft", "普通草稿", "2026-09-07T10:00:00+08:00");
  const draftsById = new Map([
    [awaitingOlder.draft_id, awaitingOlder],
    [awaitingNewer.draft_id, awaitingNewer],
    [ordinaryDraft.draft_id, ordinaryDraft],
  ]);
  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({
      data: [summary(ordinaryDraft), summary(awaitingOlder), summary(awaitingNewer)],
      next_after: null,
    }),
    mailDraft: vi.fn().mockImplementation((draftId: string) => Promise.resolve(draftsById.get(draftId))),
  });
  await mount(api);

  const items = Array.from(container?.querySelectorAll<HTMLButtonElement>("[data-testid='mail-draft-select']") || []);
  expect(button("待确认")?.className).toContain("active");
  expect(items).toHaveLength(2);
  expect(items[0]?.textContent).toContain("较新的待确认");
  expect(items[1]?.textContent).toContain("较早的待确认");
  expect(api.mailDraft).toHaveBeenCalledWith("dr_awaiting-new");
});

test("preview requests confirmation without sending or exposing the approval token", async () => {
  const api = createApi();
  await mount(api);

  await act(async () => {
    button("准备发送")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(api.previewMailDraft).toHaveBeenCalledWith("dr_1", {});
  expect(api.sendMailDraft).not.toHaveBeenCalled();
  expect(container?.querySelector("[data-testid='mail-draft-action-dock']")?.textContent).toContain("核对无误后，点击右侧「确认发送」");
  expect(container?.textContent).not.toContain(preview.approval_token);
});

test("maps a conflicting draft status preview error to a reload message", async () => {
  const api = createApi({
    previewMailDraft: vi.fn().mockRejectedValue(
      new WorkspaceApiError("DRAFT_APPROVAL_NOT_PENDING", "conflict", 409, null, false),
    ),
  });
  await mount(api);

  await act(async () => {
    button("准备发送")?.click();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container?.textContent).toContain("这封邮件的状态有变化，请刷新后再试。");
});

test("maps an invalid approval token preview error to a re-preview message", async () => {
  const api = createApi({
    previewMailDraft: vi.fn().mockRejectedValue(
      new WorkspaceApiError("APPROVAL_TOKEN_INVALID", "token already used", 409, null, false),
    ),
  });
  await mount(api);

  await act(async () => {
    button("准备发送")?.click();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container?.textContent).toContain("发送确认已失效，请重新核对后再发送。");
});

test("keeps a still-valid prior preview when a later preview request fails", async () => {
  const previewMailDraft = vi.fn()
    .mockResolvedValueOnce(preview)
    .mockRejectedValueOnce(new WorkspaceApiError("DRAFT_APPROVAL_NOT_PENDING", "conflict", 409, null, false));
  const api = createApi({ previewMailDraft });
  await mount(api);

  await act(async () => {
    button("准备发送")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(button("确认发送")).toBeDefined();

  await act(async () => {
    button("先不发送")?.click();
    await Promise.resolve();
  });
  expect(button("确认发送")).toBeUndefined();

  await act(async () => {
    button("准备发送")?.click();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(previewMailDraft).toHaveBeenCalledTimes(2);
  expect(container?.textContent).toContain("这封邮件的状态有变化，请刷新后再试。");
  expect(button("确认发送")).toBeUndefined();
  expect(button("准备发送")).toBeDefined();
});

test("keeps the selected draft while preview is pending and clears approval only after switching", async () => {
  const pendingPreview = deferred<MailDraftPreview>();
  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(draft), summary(secondDraft)], next_after: null }),
    mailDraft: vi.fn().mockImplementation((draftId: string) => Promise.resolve(draftId === "dr_1" ? draft : secondDraft)),
    previewMailDraft: vi.fn().mockImplementation((draftId: string) => draftId === "dr_1" ? pendingPreview.promise : Promise.resolve(preview)),
  });
  await mount(api);
  await act(async () => {
    button("全部提案")?.click();
    await Promise.resolve();
    draftItem("项目进展")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  await act(async () => {
    button("准备发送")?.click();
    await Promise.resolve();
  });
  const second = Array.from(container?.querySelectorAll<HTMLButtonElement>("[data-testid='mail-draft-select']") || [])
    .find((candidate) => candidate.textContent?.includes("另一个草稿"));
  await act(async () => {
    second?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container?.querySelector(".mail-draft-item.active")?.textContent).toContain("项目进展");
  expect(container?.textContent).toContain("操作正在进行，请稍后再离开");

  await act(async () => {
    pendingPreview.resolve(preview);
    await pendingPreview.promise;
    await Promise.resolve();
  });

  expect(button("确认发送")).toBeDefined();
  await act(async () => second?.click());
  expect(container?.querySelector(".mail-draft-item.active")?.textContent).toContain("另一个草稿");
  expect(container?.textContent).not.toContain("发送预览");
  expect(button("确认发送")).toBeUndefined();
});

test("sends only after the user clicks the explicit confirmation button", async () => {
  const api = createApi();
  await mount(api);

  await act(async () => {
    button("准备发送")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(api.sendMailDraft).not.toHaveBeenCalled();

  await act(async () => {
    button("确认发送")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(api.sendMailDraft).toHaveBeenCalledWith("dr_1", { approval_token: preview.approval_token });
  expect(container?.textContent).toContain("邮件已发送");
});

test("keeps the selected draft until sending finishes and does not leak its result to another draft", async () => {
  const pendingSend = deferred<MailDraftDeliveryResponse>();
  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(draft), summary(secondDraft)], next_after: null }),
    mailDraft: vi.fn().mockImplementation((draftId: string) => Promise.resolve(draftId === "dr_1" ? draft : secondDraft)),
    sendMailDraft: vi.fn().mockReturnValue(pendingSend.promise),
  });
  await mount(api);
  await act(async () => {
    button("全部提案")?.click();
    await Promise.resolve();
    draftItem("项目进展")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  await act(async () => {
    button("准备发送")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    button("确认发送")?.click();
    await Promise.resolve();
  });
  const second = Array.from(container?.querySelectorAll<HTMLButtonElement>("[data-testid='mail-draft-select']") || [])
    .find((candidate) => candidate.textContent?.includes("另一个草稿"));
  await act(async () => {
    second?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container?.querySelector(".mail-draft-item.active")?.textContent).toContain("项目进展");
  expect(container?.textContent).toContain("操作正在进行，请稍后再离开");

  await act(async () => {
    pendingSend.resolve(delivery("sent"));
    await pendingSend.promise;
    await Promise.resolve();
  });

  expect(container?.textContent).toContain("邮件已发送");
  await act(async () => second?.click());
  expect(container?.querySelector(".mail-draft-item.active")?.textContent).toContain("另一个草稿");
  expect(container?.textContent).not.toContain("发送结果");
  expect(container?.textContent).not.toContain("邮件已发送并完成回读核验");
});

test("shows reply API and RFC targets in the confirmation preview", async () => {
  const replyPreview: MailDraftPreview = {
    ...preview,
    draft_id: replyDraft.draft_id,
    revision_id: replyRevision.revision_id,
    preview: {
      ...preview.preview,
      subject: replyRevision.subject,
      mode: replyRevision.mode,
      reply_to: replyRevision.reply_to_api_mid,
    },
  };
  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(replyDraft)], next_after: null }),
    mailDraft: vi.fn().mockResolvedValue(replyDraft),
    previewMailDraft: vi.fn().mockResolvedValue(replyPreview),
  });
  await mount(api);
  await act(async () => {
    button("全部提案")?.click();
    await Promise.resolve();
    draftItem("线程回复")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  await act(async () => {
    button("准备发送")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container?.textContent).toContain("原邮件编号");
  expect(container?.textContent).toContain(replyRevision.reply_to_api_mid);
  expect(container?.textContent).toContain("原邮件序列号");
  expect(container?.textContent).toContain(replyRevision.reply_target_rfc_message_id);
});

test("renders the thread anchor as a real disclosure with api_mid and RFC targets", async () => {
  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(replyDraft)], next_after: null }),
    mailDraft: vi.fn().mockResolvedValue(replyDraft),
  });
  await mount(api);
  await act(async () => {
    button("全部提案")?.click();
    await Promise.resolve();
    draftItem("线程回复")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  const anchor = container?.querySelector("details.mail-draft-thread-anchor");
  expect(anchor).not.toBeNull();
  expect(anchor?.tagName).toBe("DETAILS");

  const anchorSummary = anchor?.querySelector(":scope > summary");
  expect(anchorSummary).not.toBeNull();
  expect(anchorSummary?.textContent).toContain("回复的原邮件");
  expect(anchorSummary?.textContent).toContain("点击查看");
  expect(anchorSummary?.querySelector("code")).toBeNull();

  const openRegion = anchor?.querySelector(".mail-draft-thread-anchor-open");
  expect(openRegion).not.toBeNull();
  expect(openRegion?.textContent).toContain("原邮件编号");
  expect(openRegion?.textContent).toContain(replyRevision.reply_to_api_mid);
  expect(openRegion?.textContent).toContain(replyRevision.reply_target_rfc_message_id);
});

test("requires an explicit force confirmation and sends force only after checking it", async () => {
  const forcePreview: MailDraftPreview = { ...preview, force_required: true };
  const sendMailDraft = vi.fn().mockResolvedValue(delivery("sent"));
  const api = createApi({ previewMailDraft: vi.fn().mockResolvedValue(forcePreview), sendMailDraft });
  await mount(api);

  await act(async () => {
    button("准备发送")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  const confirm = button("确认发送");
  const forceCheckbox = container?.querySelector<HTMLInputElement>("#mail-draft-dock-force-confirm");
  expect(container?.querySelector("[data-testid='mail-draft-action-dock']")?.textContent).toContain("受保护名单");
  expect(forceCheckbox).not.toBeNull();
  expect(confirm?.disabled).toBe(true);

  await act(async () => {
    forceCheckbox?.click();
    await Promise.resolve();
  });
  expect(confirm?.disabled).toBe(false);
  await act(async () => {
    confirm?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(sendMailDraft).toHaveBeenCalledWith("dr_1", { approval_token: preview.approval_token, force: true });
});

test("keeps the preview available after a send failure for a retry", async () => {
  const sendMailDraft = vi.fn()
    .mockRejectedValueOnce(new Error("temporary failure"))
    .mockResolvedValueOnce(delivery("sent"));
  const api = createApi({ sendMailDraft });
  await mount(api);

  await act(async () => {
    button("准备发送")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    button("确认发送")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container?.textContent).toContain("发送失败，请稍后再试。");
  expect(button("确认发送")).toBeDefined();

  await act(async () => {
    button("确认发送")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(sendMailDraft).toHaveBeenNthCalledWith(2, "dr_1", { approval_token: preview.approval_token });
  expect(container?.textContent).toContain("邮件已发送");
});

test("clears the in-memory approval when switching drafts or creating a revision", async () => {
  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(draft), summary(secondDraft)], next_after: null }),
    mailDraft: vi.fn().mockImplementation((draftId: string) => Promise.resolve(draftId === "dr_1" ? draft : secondDraft)),
  });
  await mount(api);
  await act(async () => {
    button("全部提案")?.click();
    await Promise.resolve();
    draftItem("项目进展")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  await act(async () => {
    button("准备发送")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(button("确认发送")).toBeDefined();

  const second = Array.from(container?.querySelectorAll<HTMLButtonElement>("[data-testid='mail-draft-select']") || []).find((candidate) => candidate.textContent?.includes("另一个草稿"));
  await act(async () => {
    second?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(button("确认发送")).toBeUndefined();

  await act(async () => {
    button("编辑内容")?.click();
  });
  await act(async () => {
    button("保存修改")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(api.reviseMailDraft).toHaveBeenCalledWith("dr_2", expect.objectContaining({ expected_revision_id: secondRevision.revision_id }));
  expect(button("确认发送")).toBeUndefined();
});

test("shows sent_unverified as a read-only review result without a resend action", async () => {
  const api = createApi({ sendMailDraft: vi.fn().mockResolvedValue(delivery("sent_unverified")) });
  await mount(api);

  await act(async () => {
    button("准备发送")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    button("确认发送")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container?.textContent).toContain("暂时无法确认这封邮件是否已经发出");
  expect(container?.textContent).toContain("请不要重发");
  expect(container?.querySelector("[data-testid='mail-draft-materialization-reasons']")?.textContent)
    .toContain("SERVER_READBACK_MISSING");
  expect(button("处理记录")).toBeDefined();
  expect(button("重发")).toBeUndefined();
  expect(button("再次发送")).toBeUndefined();
});

test("flags an awaiting_confirmation draft whose approval window already closed", async () => {
  const expired = summary({
    ...draft,
    status: "awaiting_confirmation",
    approval_expires_at: "2026-09-05T10:00:00+08:00",
  });
  const current = summary({
    ...draft,
    status: "awaiting_confirmation",
    approval_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
  });

  await mount(createApi({ mailDrafts: vi.fn().mockResolvedValue({ data: [expired], next_after: null }) }));
  expect(container?.querySelector("[data-testid='mail-draft-approval-expired']")?.textContent)
    .toContain("确认已超时，请重新确认");

  await act(() => root?.unmount());
  container?.remove();
  await mount(createApi({ mailDrafts: vi.fn().mockResolvedValue({ data: [current], next_after: null }) }));
  expect(container?.querySelector("[data-testid='mail-draft-approval-expired']")).toBeNull();
});

test("polishes an existing draft and saves a new revision", async () => {
  const api = createApi();
  await mount(api);

  await act(async () => button("编辑内容")?.click());
  const subject = container?.querySelector<HTMLInputElement>("#mail-draft-subject");
  const body = container?.querySelector<HTMLElement>("[contenteditable='true']");
  expect(subject).not.toBeNull();
  expect(body).not.toBeNull();
  await act(async () => {
    if (subject && body) {
      const inputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      inputSetter?.call(subject, "润色后的主题");
      subject.dispatchEvent(new Event("input", { bubbles: true }));
      body.innerHTML = "<p>已补充细节的正文</p>";
      body.dispatchEvent(new Event("input", { bubbles: true }));
    }
    await Promise.resolve();
  });
  await act(async () => {
    button("保存修改")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(api.reviseMailDraft).toHaveBeenCalledWith(
    "dr_1",
    expect.objectContaining({
      expected_revision_id: revision.revision_id,
      subject: "润色后的主题",
      html_body: "<p>已补充细节的正文</p>",
    }),
  );
  expect(container?.textContent).toContain("修改已保存");
});

test("keeps routine draft review free of persistent HITL banner and shows next step in the dock", async () => {
  const api = createApi();
  await mount(api);

  const focus = container?.querySelector<HTMLElement>(".mail-draft-focus-card");
  expect(focus).toBeNull();
  const dock = container?.querySelector<HTMLElement>("[data-testid='mail-draft-action-dock']");
  expect(dock?.textContent).toContain("准备发送");
  expect(container?.querySelector(".mail-draft-stepper")).toBeNull();
  expect(container?.querySelector(".mail-draft-progress")).toBeNull();
});

test("keeps both editor and preview panels mounted after switching to the preview pane", async () => {
  const api = createApi();
  await mount(api);

  await act(async () => button("编辑内容")?.click());

  const previewRadio = container?.querySelector<HTMLInputElement>("#mail-draft-body-pane-preview");
  expect(previewRadio).not.toBeNull();
  await act(async () => {
    previewRadio?.click();
    await Promise.resolve();
  });

  expect(previewRadio?.checked).toBe(true);
  expect(container?.querySelector(".mail-draft-body-editor-panel")).not.toBeNull();
  expect(container?.querySelector(".mail-draft-body-preview-panel")).not.toBeNull();
  expect(container?.querySelector("[data-testid='mail-draft-body-editor']")).not.toBeNull();
  expect(container?.querySelector("iframe[title='正文实时预览']")).not.toBeNull();
});

test("selecting the preview pane radio does not change the saved html_body", async () => {
  const api = createApi();
  await mount(api);

  await act(async () => button("编辑内容")?.click());
  await act(async () => {
    container?.querySelector<HTMLInputElement>("#mail-draft-body-pane-preview")?.click();
    await Promise.resolve();
  });
  await act(async () => {
    button("保存修改")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(api.reviseMailDraft).toHaveBeenCalledWith(
    "dr_1",
    expect.objectContaining({
      expected_revision_id: revision.revision_id,
      html_body: revision.html_body,
    }),
  );
});

test("surfaces a failed revision save inside the open editor", async () => {
  const api = createApi({
    reviseMailDraft: vi.fn().mockRejectedValueOnce(new Error("boom")),
  });
  await mount(api);

  await act(async () => button("编辑内容")?.click());
  await act(async () => {
    button("保存修改")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container?.querySelector("[contenteditable='true']")).not.toBeNull();
  expect(container?.querySelector(".mail-draft-editor-notice")).not.toBeNull();
  expect(container?.querySelector(".mail-draft-error")).not.toBeNull();
  expect(container?.textContent).toContain("保存修改失败。");
});

test("surfaces a validation failure inside the open editor", async () => {
  const api = createApi();
  await mount(api);

  await act(async () => button("编辑内容")?.click());
  const body = container?.querySelector<HTMLElement>("[contenteditable='true']");
  await act(async () => {
    if (body) {
      body.innerHTML = "";
      body.dispatchEvent(new Event("input", { bubbles: true }));
    }
    await Promise.resolve();
  });
  await act(async () => {
    button("保存修改")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(api.reviseMailDraft).not.toHaveBeenCalled();
  expect(container?.querySelector("[contenteditable='true']")).not.toBeNull();
  expect(container?.querySelector(".mail-draft-message")).not.toBeNull();
  expect(container?.textContent).toContain("请填写至少一个收件人、主题和正文");
});

test("renders no editor notice while the editor is clean", async () => {
  const api = createApi();
  await mount(api);

  await act(async () => button("编辑内容")?.click());

  expect(container?.querySelector(".mail-draft-editor-notice")).toBeNull();
});

test("hides the delete action while a draft is sending", async () => {
  const sendingDraft = draftWithStatus("dr_sending", "sending", "发送中草稿", "2026-09-07T10:00:00+08:00");
  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(sendingDraft)], next_after: null }),
    mailDraft: vi.fn().mockResolvedValue(sendingDraft),
  });
  await mount(api);
  await act(async () => {
    button("已发送")?.click();
    await Promise.resolve();
    draftItem("发送中草稿")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container?.textContent).toContain("发送中草稿");
  expect(container?.querySelector("[data-testid='mail-draft-cancel']")).toBeNull();
});

test("shows the delete action for drafts that are not sending", async () => {
  const api = createApi();
  await mount(api);

  expect(container?.querySelector("[data-testid='mail-draft-cancel']")).not.toBeNull();
});

test("deletes a draft through the inline two-step confirmation", async () => {
  const cancelMailDraft = vi.fn().mockResolvedValue({ ...draft, status: "cancelled" as const });
  const api = createApi({ cancelMailDraft });
  await mount(api);

  await act(async () => {
    container?.querySelector<HTMLButtonElement>("[data-testid='mail-draft-cancel']")?.click();
    await Promise.resolve();
  });
  expect(cancelMailDraft).not.toHaveBeenCalled();
  expect(container?.textContent).toContain("确认删除？");

  await act(async () => {
    container?.querySelector<HTMLButtonElement>("[data-testid='mail-draft-cancel-confirm']")?.click();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(cancelMailDraft).toHaveBeenCalledWith("dr_1", { actor: "local_user" });
});

test("cancels the inline delete confirmation without calling the api", async () => {
  const cancelMailDraft = vi.fn().mockResolvedValue({ ...draft, status: "cancelled" as const });
  const api = createApi({ cancelMailDraft });
  await mount(api);

  await act(async () => {
    container?.querySelector<HTMLButtonElement>("[data-testid='mail-draft-cancel']")?.click();
    await Promise.resolve();
  });
  await act(async () => {
    container?.querySelector<HTMLButtonElement>("[data-testid='mail-draft-cancel-dismiss']")?.click();
    await Promise.resolve();
  });

  expect(cancelMailDraft).not.toHaveBeenCalled();
  expect(container?.querySelector("[data-testid='mail-draft-cancel']")).not.toBeNull();
});

test("header count follows the selected filter and search results", async () => {
  const drafts = [
    draftWithStatus("await_1", "awaiting_confirmation", "待确认一", "2026-09-06T10:00:00+08:00"),
    draftWithStatus("await_2", "awaiting_confirmation", "待确认二", "2026-09-06T11:00:00+08:00"),
    draftWithStatus("regular", "draft", "普通草稿", "2026-09-06T12:00:00+08:00"),
    draftWithStatus("sent", "sent", "已发送邮件", "2026-09-06T13:00:00+08:00"),
    draftWithStatus("cancelled", "cancelled", "已删除", "2026-09-06T14:00:00+08:00"),
  ];
  const personal = [mockPersonalDraft("compose_1", "个人一", "正文"), mockPersonalDraft("compose_2", "个人二", "正文")];
  await mount(createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: drafts.map(summary), next_after: null }),
    humanComposeSessions: vi.fn().mockResolvedValue({ items: personal, total: personal.length }),
  }));
  const count = () => container?.querySelector(".mail-drafts-count")?.textContent;
  expect(count()).toBe("当前查询 2 封草稿");
  for (const [label, expected] of [["未完成", 1], ["已发送", 1], ["我写的", 2], ["待确认", 2]] as const) {
    await act(async () => { button(label)?.click(); await Promise.resolve(); });
    const unit = label === "已发送" ? "封邮件" : "封草稿";
    expect(count()).toBe(`${label === "我写的" ? "已加载" : "当前查询"} ${expected} ${unit}`);
  }
});

test("keeps cancelled drafts out of every list filter", async () => {
  const cancelledDraft = draftWithStatus("dr_cancelled", "cancelled", "已删除草稿", "2026-09-07T12:00:00+08:00");
  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(draft), summary(cancelledDraft)], next_after: null }),
    mailDraft: vi.fn().mockImplementation((draftId: string) =>
      Promise.resolve(draftId === "dr_1" ? draft : cancelledDraft)
    ),
  });
  await mount(api);
  await act(async () => {
    button("未完成")?.click();
    await Promise.resolve();
    draftItem("项目进展")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  const items = Array.from(container?.querySelectorAll<HTMLButtonElement>("[data-testid='mail-draft-select']") || []);
  expect(items).toHaveLength(1);
  expect(items[0]?.textContent).toContain("项目进展");
  expect(container?.textContent).not.toContain("已删除草稿");
  expect(container?.querySelector(".mail-drafts-count")?.textContent).toBe("当前查询 1 封草稿");
});

test("deselects draft when switching to a tab that does not have it, but keeps selected if present", async () => {
  const awaitingDraft = draftWithStatus("dr_awaiting", "awaiting_confirmation", "待确认事项", "2026-09-08T10:00:00+08:00");
  const regularDraft = draftWithStatus("dr_regular", "draft", "普通草稿", "2026-09-08T09:00:00+08:00");
  const draftsById = new Map<string, MailDraft>([
    [awaitingDraft.draft_id, awaitingDraft],
    [regularDraft.draft_id, regularDraft],
  ]);
  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({
      data: [summary(awaitingDraft), summary(regularDraft)],
      next_after: null,
    }),
    mailDraft: vi.fn().mockImplementation((draftId: string) => Promise.resolve(draftsById.get(draftId))),
  });
  await mount(api);

  // 1. Switch to '未完成' tab and select '普通草稿'
  await act(async () => {
    button("未完成")?.click();
    await Promise.resolve();
  });
  await act(async () => {
    draftItem("普通草稿")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container?.textContent).toContain("普通草稿");
  expect(container?.querySelector(".mail-draft-item.active")?.textContent).toContain("普通草稿");

  // 2. Switch to '待确认' tab (which does NOT have '普通草稿')
  await act(async () => {
    button("待确认")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  // It should DESELECT the draft (no draft selected, active item cleared)
  expect(container?.querySelector(".mail-draft-item.active")).toBeNull();
  expect(container?.textContent).toContain("选择一封邮件查看");
  expect(container?.textContent).not.toContain("普通草稿");

  // 3. Select '待确认事项' and click '待确认' again — keeps selection intact
  await act(async () => {
    draftItem("待确认事项")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container?.querySelector(".mail-draft-item.active")?.textContent).toContain("待确认事项");
  await act(async () => {
    button("待确认")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container?.querySelector(".mail-draft-item.active")?.textContent).toContain("待确认事项");
});

const emailCandidate: AttachmentCandidate = {
  attachment_id: 5,
  filename: "季度报表.pdf",
  media_type: "application/pdf",
  size: 2048,
  resource_id: "res_candidate_5",
  email_id: 9,
  email_subject: "季度报表",
  from_addr: "alice@example.com",
  email_date: "2026-09-05T09:00:00+08:00",
  registered: false,
};

function candidateResponse(candidates: AttachmentCandidate[]): AttachmentCandidateSearchResponse {
  return { schema_version: 1, query: "", candidates, total: candidates.length, request_id: "req_candidates" };
}

test("names both accepted attachment reference forms in the editor", async () => {
  const api = createApi();
  await mount(api);

  await act(async () => button("编辑内容")?.click());

  const attachmentField = container?.querySelector("#mail-draft-attachments")?.closest(".mail-draft-form-label");
  const hint = attachmentField?.querySelector(".mail-draft-field-hint");
  expect(hint?.textContent).toContain("rs_…");
  expect(hint?.textContent).toContain("email_attachment:");
});

test("renders the attachment picker in the editor without expanding the advanced disclosure", async () => {
  const api = createApi();
  await mount(api);

  await act(async () => button("编辑内容")?.click());

  const advanced = container?.querySelector("details.mail-draft-advanced-fields");
  expect(advanced).not.toBeNull();
  expect(advanced?.hasAttribute("open")).toBe(false);
  expect(advanced?.querySelector(":scope > summary")?.textContent).not.toContain("附件");

  const picker = container?.querySelector(".mail-draft-attachment-picker");
  expect(picker).not.toBeNull();
  expect(picker?.closest("details.mail-draft-advanced-fields")).toBeNull();
  expect(container?.querySelector("#mail-draft-attachments")).not.toBeNull();
  expect(button("从已收邮件选择附件")).toBeDefined();
});

test("opens the inbound attachment picker and appends the chosen email_attachment reference", async () => {
  const attachmentCandidates = vi.fn().mockResolvedValue(candidateResponse([emailCandidate]));
  const api = createApi({ attachmentCandidates });
  await mount(api);

  await act(async () => button("编辑内容")?.click());
  const trigger = button("从已收邮件选择附件");
  expect(trigger).toBeDefined();
  expect(trigger?.getAttribute("aria-expanded")).toBe("false");

  await act(async () => {
    trigger?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(attachmentCandidates).toHaveBeenCalledWith("", 50);
  expect(trigger?.getAttribute("aria-expanded")).toBe("true");
  expect(container?.querySelector("#mail-draft-attachment-picker")).not.toBeNull();
  expect(container?.textContent).toContain("季度报表.pdf");
  expect(container?.textContent).toContain("alice@example.com");

  await act(async () => {
    button("添加")?.click();
    await Promise.resolve();
  });

  const textarea = container?.querySelector<HTMLTextAreaElement>("#mail-draft-attachments");
  expect(textarea?.value).toBe("res_1\nemail_attachment:5");
});

test("de-duplicates a picked attachment and keeps the add action disabled", async () => {
  const attachmentCandidates = vi.fn().mockResolvedValue(candidateResponse([emailCandidate]));
  const api = createApi({ attachmentCandidates });
  await mount(api);
  await act(async () => button("编辑内容")?.click());
  await act(async () => {
    button("从已收邮件选择附件")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    button("添加")?.click();
    await Promise.resolve();
  });

  expect(button("添加")?.disabled).toBe(true);
  const textarea = container?.querySelector<HTMLTextAreaElement>("#mail-draft-attachments");
  const lines = (textarea?.value ?? "").split("\n");
  expect(lines.filter((line) => line.trim() === "email_attachment:5")).toHaveLength(1);
  expect(lines[0]).toBe("res_1");
});

test("treats a candidate whose rs_ resource is already listed as present", async () => {
  const already = { ...emailCandidate, attachment_id: 7, resource_id: "res_1" };
  const attachmentCandidates = vi.fn().mockResolvedValue(candidateResponse([already]));
  const api = createApi({ attachmentCandidates });
  await mount(api);
  await act(async () => button("编辑内容")?.click());
  await act(async () => {
    button("从已收邮件选择附件")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  const row = container?.querySelector(".mail-draft-candidate-item--added");
  expect(row).not.toBeNull();
  const addButton = row?.querySelector<HTMLButtonElement>("button");
  expect(addButton?.disabled).toBe(true);
  expect(addButton?.textContent).toContain("已添加");

  await act(async () => {
    addButton?.click();
    await Promise.resolve();
  });
  const textarea = container?.querySelector<HTMLTextAreaElement>("#mail-draft-attachments");
  expect(textarea?.value).toBe("res_1");
});

test("treats a candidate already referenced by email_attachment id as present", async () => {
  const attachmentCandidates = vi.fn().mockResolvedValue(candidateResponse([{ ...emailCandidate, resource_id: null }]));
  const api = createApi({ attachmentCandidates });
  await mount(api);
  await act(async () => button("编辑内容")?.click());

  const textarea = container?.querySelector<HTMLTextAreaElement>("#mail-draft-attachments");
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(textarea, "email_attachment:5");
    textarea?.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });

  await act(async () => {
    button("从已收邮件选择附件")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  const row = container?.querySelector(".mail-draft-candidate-item--added");
  expect(row).not.toBeNull();
  const addButton = row?.querySelector<HTMLButtonElement>("button");
  expect(addButton?.disabled).toBe(true);

  await act(async () => {
    addButton?.click();
    await Promise.resolve();
  });
  expect(textarea?.value).toBe("email_attachment:5");
});

test("loads inbound attachment candidates without a picker search box", async () => {
  const attachmentCandidates = vi.fn().mockResolvedValue(candidateResponse([emailCandidate]));
  const api = createApi({ attachmentCandidates });
  await mount(api);
  await act(async () => button("编辑内容")?.click());
  await act(async () => {
    button("从已收邮件选择附件")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container?.querySelector(".mail-draft-attachment-picker-search")).toBeNull();
  expect(container?.querySelector('input[type="search"]')).toBeNull();
  expect(attachmentCandidates).toHaveBeenLastCalledWith("", 50);
});

test("shows an empty state when no inbound attachments match", async () => {
  const api = createApi({ attachmentCandidates: vi.fn().mockResolvedValue(candidateResponse([])) });
  await mount(api);
  await act(async () => button("编辑内容")?.click());
  await act(async () => {
    button("从已收邮件选择附件")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container?.textContent).toContain("没有找到匹配的已收邮件附件。");
});

test("shows a picker error when candidate loading fails", async () => {
  const api = createApi({ attachmentCandidates: vi.fn().mockRejectedValue(new Error("boom")) });
  await mount(api);
  await act(async () => button("编辑内容")?.click());
  await act(async () => {
    button("从已收邮件选择附件")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container?.querySelector(".mail-draft-error")?.textContent).toContain("无法加载候选附件");
});

test("allows composing and creating a brand new mail draft via createMailDraft", async () => {
  const createdDraft: MailDraft = {
    schema_version: 1,
    draft_id: "dr_brand_new",
    version: 1,
    status: "draft",
    current_revision_id: "dv_new_1",
    current_revision: {
      schema_version: 1,
      revision_id: "dv_new_1",
      draft_id: "dr_brand_new",
      revision_no: 1,
      content_hash: "hash_new",
      to: ["bob@example.com"],
      cc: [],
      bcc: [],
      subject: "全新项目立项报告",
      html_body: "<p>立项正文内容</p>",
      mode: "new",
      reply_to_api_mid: null,
      reply_target_rfc_message_id: null,
      attachments: [],
      created_by: "local_user",
      created_at: "2026-09-11T12:00:00+08:00",
    },
    approved_revision_id: null,
    approved_content_hash: null,
    approval_expires_at: null,
    approval_confirmed_at: null,
    sent_api_mid: null,
    sent_rfc_message_id: null,
    last_error_code: null,
    last_error_at: null,
    created_at: "2026-09-11T12:00:00+08:00",
    updated_at: "2026-09-11T12:00:00+08:00",
  };

  const createMailDraftMock = vi.fn().mockResolvedValue({
    ...createdDraft,
    request_id: "req_1",
    revision_id: "dv_new_1",
    revision_no: 1,
    event_id: "evt_1",
  });

  const api: MailDraftsApi = {
    mailDrafts: vi.fn().mockResolvedValue({ data: [], next_after: null }),
    mailDraft: vi.fn().mockResolvedValue(createdDraft),
    reviseMailDraft: vi.fn(),
    previewMailDraft: vi.fn(),
    sendMailDraft: vi.fn(),
    cancelMailDraft: vi.fn(),
    createMailDraft: createMailDraftMock,
  };

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<MailDraftsPanel api={api} initialComposeNew />);
    await Promise.resolve();
    await Promise.resolve();
  });

  // Form should now show "撰写新邮件"
  expect(container.textContent).toContain("撰写新邮件");
  expect(container.textContent).toContain("保存草稿");

  const toInput = container.querySelector<HTMLInputElement>("#mail-draft-to");
  const subjectInput = container.querySelector<HTMLInputElement>("#mail-draft-subject");
  const bodyEditor = container.querySelector<HTMLDivElement>('[data-testid="mail-draft-body-editor"]');

  expect(toInput).not.toBeNull();
  expect(subjectInput).not.toBeNull();
  expect(bodyEditor).not.toBeNull();
  expect(container.querySelector(".mail-draft-attachment-picker")).not.toBeNull();
  expect(container.querySelector<HTMLTextAreaElement>("#mail-draft-attachments")).not.toBeNull();

  const setInputValue = (input: HTMLInputElement, value: string) => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  };

  // Fill in inputs
  await act(async () => {
    if (toInput) setInputValue(toInput, "bob@example.com");
    if (subjectInput) setInputValue(subjectInput, "全新项目立项报告");
    if (bodyEditor) {
      bodyEditor.innerHTML = "<p>立项正文内容</p>";
      bodyEditor.dispatchEvent(new Event("input", { bubbles: true }));
    }
    await Promise.resolve();
  });

  // Click submit button
  const submitBtn = Array.from(container.querySelectorAll("button")).find(
    (b) => b.textContent?.includes("保存草稿")
  );
  expect(submitBtn).toBeDefined();

  await act(async () => {
    submitBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(createMailDraftMock).toHaveBeenCalledWith(
    expect.objectContaining({
      to: ["bob@example.com"],
      subject: "全新项目立项报告",
      mode: "new",
    })
  );

  expect(container.textContent).toContain("草稿已创建，核对后点击「准备发送」。");
});


test("renders mailbox pagination and supports page navigation, jumping, limit change, and filter reset", async () => {
  const draftsList: MailDraftSummary[] = Array.from({ length: 35 }, (_, i) => ({
    ...summary(draft),
    draft_id: `dr_${i + 1}`,
    subject: `草稿主题 ${i + 1}`,
    status: "draft",
    updated_at: `2026-09-05T09:${String(i).padStart(2, "0")}:00+08:00`,
  }));

  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: draftsList, next_after: null }),
    mailDraft: vi.fn().mockImplementation((draftId: string) => {
      return Promise.resolve({
        ...draft,
        draft_id: draftId,
        subject: `草稿主题 ${draftId}`,
      });
    }),
  });

  await mount(api);

  // Switch to "draft" tab so all 35 drafts are visible
  const draftFilterChip = Array.from(
    container?.querySelectorAll<HTMLButtonElement>(".mail-drafts-filter-chip") || []
  ).find((chip) => chip.textContent?.includes("未完成"));
  expect(draftFilterChip).toBeDefined();

  await act(async () => {
    draftFilterChip?.click();
    await Promise.resolve();
  });

  // Verify pagination footer presence
  const footer = container?.querySelector(".mailbox-panel__footer");
  expect(footer).not.toBeNull();

  // Range info on default limit (30): 1-30 / 35 封
  expect(footer?.textContent).toContain("1-30");
  expect(footer?.textContent).toContain("35 封");

  // Page input jump box
  const pageInput = container?.querySelector<HTMLInputElement>(".pagination-page-input");
  expect(pageInput).not.toBeNull();
  expect(pageInput?.value).toBe("1");
  expect(footer?.textContent).toContain("/2");

  // Check buttons
  const buttons = Array.from(
    container?.querySelectorAll<HTMLButtonElement>(".mailbox-pagination button") || []
  );
  expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual(["首页", "上一页", "下一页", "末页"]);
  expect(buttons[0].disabled).toBe(true);
  expect(buttons[1].disabled).toBe(true);
  expect(buttons[2].disabled).toBe(false);
  expect(buttons[3].disabled).toBe(false);

  // Currently on page 1: should render 30 draft items
  let renderedItems = container?.querySelectorAll(".mail-draft-item") || [];
  expect(renderedItems.length).toBe(30);

  // Click next page
  await act(async () => {
    buttons[2].click();
    await Promise.resolve();
  });

  // Now on page 2: 31-35 / 35 封, remaining 5 draft items
  expect(footer?.textContent).toContain("31-35");
  expect(footer?.textContent).toContain("35 封");
  renderedItems = container?.querySelectorAll(".mail-draft-item") || [];
  expect(renderedItems.length).toBe(5);
  expect(buttons[0].disabled).toBe(false);
  expect(buttons[1].disabled).toBe(false);
  expect(buttons[2].disabled).toBe(true);
  expect(buttons[3].disabled).toBe(true);

  // Direct page input jump back to page 1
  await act(async () => {
    if (pageInput) {
      const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      nativeSetter?.call(pageInput, "1");
      pageInput.dispatchEvent(new Event("input", { bubbles: true }));
      pageInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    }
    await Promise.resolve();
  });
  expect(footer?.textContent).toContain("1-30");
  renderedItems = container?.querySelectorAll(".mail-draft-item") || [];
  expect(renderedItems.length).toBe(30);

  // Change page size to 10
  const limitSelect = container?.querySelector<HTMLSelectElement>(".mailbox-limit-select select");
  expect(limitSelect).not.toBeNull();

  await act(async () => {
    if (limitSelect) {
      limitSelect.value = "10";
      limitSelect.dispatchEvent(new Event("change", { bubbles: true }));
    }
    await Promise.resolve();
  });

  expect(footer?.textContent).toContain("1-10");
  expect(footer?.textContent).toContain("/4");
  renderedItems = container?.querySelectorAll(".mail-draft-item") || [];
  expect(renderedItems.length).toBe(10);
});

const awaitingApprovalDraft: MailDraft = {
  ...draft,
  status: "awaiting_confirmation",
  approved_revision_id: revision.revision_id,
  approved_content_hash: revision.content_hash,
  approval_expires_at: "2026-09-05T10:00:00+08:00",
};

function approvalPanelApi(
  overrides: Partial<MailDraftsApi> = {},
  request = approvalRequest(),
  requestSummary = approvalSummary(),
) {
  return createApprovalApi(
    {
      mailDrafts: vi.fn().mockResolvedValue({
        data: [summary(awaitingApprovalDraft)],
        next_after: null,
      }),
      mailDraft: vi.fn().mockResolvedValue(awaitingApprovalDraft),
      ...overrides,
    },
    request,
    requestSummary,
  );
}

for (const [purpose, label] of [
  ["mcp_send", "AI 助手想发送这封邮件"],
  ["cli_send", "AI 助手想发送这封邮件"],
] as const) {
test(`lists a ${purpose} request and shows the exact revision before approving`, async () => {
  const actor = purpose === "cli_send" ? "agent:cli" : "agent:mcp";
  const api = approvalPanelApi(
    {}, approvalRequest({ purpose, requested_actor: actor }),
    approvalSummary({ purpose, requested_actor: actor }),
  );
  await mount(api);

  const list = api.mailDraftApprovalRequests as ReturnType<typeof vi.fn>;
  expect(list).toHaveBeenCalledWith("dr_1");
  // Collapsed by default so the draft body stays unobstructed.
  expect(container?.querySelector("[data-testid='mail-draft-agent-approval']")).toBeNull();
  const toggle = container?.querySelector<HTMLButtonElement>("[data-testid='mail-draft-approval-toggle']");
  expect(toggle).not.toBeNull();
  await act(async () => {
    toggle?.click();
    await Promise.resolve();
  });
  expect(container?.querySelector("[data-testid='mail-draft-agent-approval']")).not.toBeNull();
  expect(container?.textContent).toContain("等你确认");
  expect(container?.textContent).toContain("AI 助手想发送这封邮件");
  // Pending requests must never show 撤回同意 before approval is granted.
  expect(container?.textContent).not.toContain("撤回同意");

  await act(async () => {
    container?.querySelector<HTMLButtonElement>(`[data-testid='mail-draft-approval-open-${APPROVAL_REQUEST_ID}']`)?.click();
    await Promise.resolve();
  });

  const detail = container?.querySelector("[data-testid='mail-draft-approval-detail']");
  expect(detail?.textContent).toContain("这次请求针对的内容");
  expect(detail?.textContent).toContain("alice@example.com");
  expect(detail?.textContent).toContain("项目进展");
  expect(detail?.textContent).toContain(revision.revision_id);
  expect(detail?.textContent).toContain(actor);
  expect(container?.querySelector("[data-testid='mail-draft-agent-approval']")?.textContent).toContain("本页面不会发送任何邮件");
  expect(container?.querySelector("iframe[title='草稿正文预览']")).not.toBeNull();
  expect(approvalButton("同意由 AI 助手发送")).toBeDefined();
});
}

test("approving an agent request grants permission without sending anything", async () => {
  const api = approvalPanelApi();
  await mount(api);

  await act(async () => {
    container?.querySelector<HTMLButtonElement>("[data-testid='mail-draft-approval-toggle']")?.click();
    await Promise.resolve();
  });
  await act(async () => {
    container?.querySelector<HTMLButtonElement>(`[data-testid='mail-draft-approval-open-${APPROVAL_REQUEST_ID}']`)?.click();
    await Promise.resolve();
  });
  await act(async () => {
    container?.querySelector<HTMLButtonElement>("[data-testid='mail-draft-agent-approval-approve']")?.click();
    await Promise.resolve();
  });

  const approve = api.approveMailDraftApprovalRequest as ReturnType<typeof vi.fn>;
  expect(approve).toHaveBeenCalledWith("dr_1", APPROVAL_REQUEST_ID, {
    expected_revision_id: revision.revision_id,
    expected_content_hash: revision.content_hash,
    force_approved: false,
  });
  // The one thing this button must never do.
  expect(api.sendMailDraft).not.toHaveBeenCalled();
  expect(container?.textContent).toContain("邮件还没有发出");
});

test("only offers 撤回同意 for approved requests and never for pending requests", async () => {
  const pendingApi = approvalPanelApi();
  await mount(pendingApi);
  await act(async () => {
    container?.querySelector<HTMLButtonElement>("[data-testid='mail-draft-approval-toggle']")?.click();
    await Promise.resolve();
  });
  expect(container?.querySelector("[data-testid='mail-draft-agent-approval']")?.textContent).not.toContain("撤回同意");

  await act(async () => root?.unmount());
  const approvedApi = approvalPanelApi(
    {},
    approvalRequest({ status: "approved", actionable: false }),
    approvalSummary({ status: "approved", actionable: false }),
  );
  await mount(approvedApi);
  await act(async () => {
    container?.querySelector<HTMLButtonElement>("[data-testid='mail-draft-approval-toggle']")?.click();
    await Promise.resolve();
  });
  expect(container?.querySelector("[data-testid='mail-draft-agent-approval']")?.textContent).toContain("撤回同意");
});

test("a protected recipient needs its own explicit force control", async () => {
  const request = approvalRequest({ force_required: true });
  const api = approvalPanelApi({}, request);
  await mount(api);

  await act(async () => {
    container?.querySelector<HTMLButtonElement>("[data-testid='mail-draft-approval-toggle']")?.click();
    await Promise.resolve();
  });
  await act(async () => {
    container?.querySelector<HTMLButtonElement>(`[data-testid='mail-draft-approval-open-${APPROVAL_REQUEST_ID}']`)?.click();
    await Promise.resolve();
  });

  const approveButton = container?.querySelector<HTMLButtonElement>("[data-testid='mail-draft-agent-approval-approve']");
  const force = container?.querySelector<HTMLInputElement>("[data-testid='mail-draft-agent-approval-force']");
  expect(force).not.toBeNull();
  expect(approveButton?.disabled).toBe(true);

  await act(async () => {
    if (force) force.click();
    await Promise.resolve();
  });
  expect(container?.querySelector<HTMLButtonElement>("[data-testid='mail-draft-agent-approval-approve']")?.disabled).toBe(false);

  await act(async () => {
    container?.querySelector<HTMLButtonElement>("[data-testid='mail-draft-agent-approval-approve']")?.click();
    await Promise.resolve();
  });
  expect(api.approveMailDraftApprovalRequest).toHaveBeenCalledWith("dr_1", APPROVAL_REQUEST_ID, {
    expected_revision_id: revision.revision_id,
    expected_content_hash: revision.content_hash,
    force_approved: true,
  });
});

test("a request the agent has since revised cannot be approved from the page", async () => {
  const request = approvalRequest({
    binding_current: false,
    actionable: false,
    preview: undefined,
  });
  const api = approvalPanelApi({}, request, approvalSummary({ binding_current: false, actionable: false }));
  await mount(api);

  await act(async () => {
    container?.querySelector<HTMLButtonElement>("[data-testid='mail-draft-approval-toggle']")?.click();
    await Promise.resolve();
  });
  expect(container?.textContent).toContain("邮件内容有变化，这条请求已失效");
  await act(async () => {
    container?.querySelector<HTMLButtonElement>(`[data-testid='mail-draft-approval-open-${APPROVAL_REQUEST_ID}']`)?.click();
    await Promise.resolve();
  });

  expect(container?.textContent).toContain("请让 AI 助手重新发起请求");
  expect(container?.querySelector("[data-testid='mail-draft-agent-approval-approve']")).toBeNull();
  expect(api.approveMailDraftApprovalRequest).not.toHaveBeenCalled();
});

test("rejecting an agent request stops the send and says so", async () => {
  const api = approvalPanelApi();
  await mount(api);

  await act(async () => {
    container?.querySelector<HTMLButtonElement>("[data-testid='mail-draft-approval-toggle']")?.click();
    await Promise.resolve();
  });
  await act(async () => {
    container?.querySelector<HTMLButtonElement>(`[data-testid='mail-draft-approval-open-${APPROVAL_REQUEST_ID}']`)?.click();
    await Promise.resolve();
  });
  await act(async () => {
    container?.querySelector<HTMLButtonElement>("[data-testid='mail-draft-agent-approval-reject']")?.click();
    await Promise.resolve();
  });

  expect(api.rejectMailDraftApprovalRequest).toHaveBeenCalledWith("dr_1", APPROVAL_REQUEST_ID);
  expect(container?.textContent).toContain("AI 助手不会发送这封邮件");
  expect(api.sendMailDraft).not.toHaveBeenCalled();
});

test("drafts needing no human decision never load the approval list", async () => {
  const api = createApprovalApi();
  await mount(api);

  expect(api.mailDraftApprovalRequests).not.toHaveBeenCalled();
  expect(container?.querySelector("[data-testid='mail-draft-agent-approval']")).toBeNull();
});

test("a deep link opens the request for reading and never approves it", async () => {
  window.history.replaceState(
    {},
    "",
    `?mail_draft_id=${draft.draft_id}&mail_approval_request_id=${APPROVAL_REQUEST_ID}`,
  );
  try {
    const api = approvalPanelApi();
    await mount(api);
    await act(async () => {
      await Promise.resolve();
    });

    expect(api.mailDraftApprovalRequest).toHaveBeenCalledWith(draft.draft_id, APPROVAL_REQUEST_ID);
    expect(container?.textContent).toContain("本页面不会发送任何邮件");
    // Following a link is reading. The grant still takes a deliberate click.
    expect(api.approveMailDraftApprovalRequest).not.toHaveBeenCalled();
    expect(api.rejectMailDraftApprovalRequest).not.toHaveBeenCalled();
  } finally {
    window.history.replaceState({}, "", "/");
  }
});

test("a draft-only deep link opens the draft review list without auto-approving", async () => {
  window.history.replaceState({}, "", `?mail_draft_id=${draft.draft_id}`);
  try {
    const api = approvalPanelApi();
    await mount(api);
    await act(async () => {
      await Promise.resolve();
    });

    expect(api.mailDraft).toHaveBeenCalledWith(draft.draft_id);
    expect(api.mailDraftApprovalRequests).toHaveBeenCalledWith(draft.draft_id);
    // Draft-only deep link loads approval metadata without forcing the HITL card open above body.
    expect(container?.querySelector("[data-testid='mail-draft-agent-approval']")).toBeNull();
    const toggle = container?.querySelector<HTMLButtonElement>("[data-testid='mail-draft-approval-toggle']");
    expect(toggle).not.toBeNull();
    await act(async () => {
      toggle?.click();
      await Promise.resolve();
    });
    expect(container?.querySelector("[data-testid='mail-draft-agent-approval']")).not.toBeNull();
    // The locator selects the review surface only: no request detail is opened
    // and no grant is recorded until the user explicitly clicks approve.
    expect(api.mailDraftApprovalRequest).not.toHaveBeenCalled();
    expect(api.approveMailDraftApprovalRequest).not.toHaveBeenCalled();
    expect(api.sendMailDraft).not.toHaveBeenCalled();
  } finally {
    window.history.replaceState({}, "", "/");
  }
});

test("renders lock header and 5-check horizontal safety preflight strip accurately across states", async () => {
  const request = approvalRequest({
    content_hash: "sha256:9f2c8b1e4a7d6c5f3b0a1d2e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5eb81a",
    force_required: true,
    preview: {
      to: ["vip@example.com"],
      cc: [],
      bcc: [],
      subject: "合同评审确认",
      html: "<p>请审阅。</p>",
      attachments: [{ filename: "plan.pdf", media_type: "application/pdf", size: 1024 }],
      mode: "reply",
      reply_to: "1:mid-1",
      reply_target_resolved: true,
    },
  });
  const api = approvalPanelApi({}, request);
  await mount(api);

  await act(async () => {
    container?.querySelector<HTMLButtonElement>("[data-testid='mail-draft-approval-toggle']")?.click();
    await Promise.resolve();
  });
  await act(async () => {
    container?.querySelector<HTMLButtonElement>(`[data-testid='mail-draft-approval-open-${APPROVAL_REQUEST_ID}']`)?.click();
    await Promise.resolve();
  });

  const lockbar = container?.querySelector("[data-testid='mail-draft-approval-lockbar']");
  expect(lockbar?.textContent).toContain("sha256:9f2c8b1e…b81a");
  expect(lockbar?.textContent).not.toContain("sha256:sha256:");
  expect(lockbar?.textContent).not.toContain("剩 剩");

  const items = () => Array.from(container?.querySelectorAll("[data-testid='mail-draft-approval-preflight'] li") || []);
  expect(items()).toHaveLength(5);
  expect(items().map((el) => [el.getAttribute("data-check-id"), el.getAttribute("data-check-state")])).toEqual([
    ["binding", "pass"],
    ["recipients", "warn"],
    ["thread", "pass"],
    ["signature", "pass"],
    ["validity", "pass"],
  ]);
  expect(items()[3].textContent).toContain("正文与签名已核验");
  expect(items()[4].textContent).toContain("1 个附件已锁定");

  const force = container?.querySelector<HTMLInputElement>("[data-testid='mail-draft-agent-approval-force']");
  expect(force?.closest("label")?.textContent).toContain("vip@example.com");
  await act(async () => {
    force?.click();
    await Promise.resolve();
  });
  expect(items()[1].getAttribute("data-check-state")).toBe("pass");
  expect(container?.textContent).toContain("仅授予本次修订发送许可，不会立即发出");
  expect(container?.querySelector("[data-testid='mail-draft-agent-approval-return-edit']")).not.toBeNull();
});

test("marks binding and reply-target failures in the approval preflight strip", async () => {
  const request = approvalRequest({
    binding_current: false,
    actionable: false,
    expired: true,
    preview: {
      to: ["peer@example.com"],
      cc: [],
      bcc: [],
      subject: "未定位回复",
      html: "<p>测试。</p>",
      attachments: [],
      mode: "reply",
      reply_to: "1:missing",
      reply_target_resolved: false,
    },
  });
  const api = approvalPanelApi({}, request, approvalSummary({ binding_current: false, actionable: false, expired: true }));
  await mount(api);

  await act(async () => {
    container?.querySelector<HTMLButtonElement>("[data-testid='mail-draft-approval-toggle']")?.click();
    await Promise.resolve();
  });
  await act(async () => {
    container?.querySelector<HTMLButtonElement>(`[data-testid='mail-draft-approval-open-${APPROVAL_REQUEST_ID}']`)?.click();
    await Promise.resolve();
  });

  const items = Array.from(container?.querySelectorAll("[data-testid='mail-draft-approval-preflight'] li") || []);
  expect(items.map((el) => [el.getAttribute("data-check-id"), el.getAttribute("data-check-state")])).toEqual([
    ["binding", "fail"],
    ["recipients", "pass"],
    ["thread", "fail"],
    ["signature", "neutral"],
    ["validity", "fail"],
  ]);
});

test("renders agent proposal chip in awaiting_confirmation draft list items", async () => {
  const awaitingDraft = draftWithStatus("dr_awaiting", "awaiting_confirmation", "待确认草稿", "2026-09-06T12:00:00+08:00");
  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(awaitingDraft)], next_after: null }),
    mailDraft: vi.fn().mockResolvedValue(awaitingDraft),
  });
  await mount(api);

  const actorChip = container?.querySelector(".mail-draft-actor-chip--agent");
  expect(actorChip).not.toBeNull();
  expect(actorChip?.textContent).toContain("AI 助手起草");
});

test("fetches and renders original email context card when reply draft is selected and emailByMid is available", async () => {
  const emailByMid = vi.fn().mockResolvedValue({
    id: 101,
    subject: "关于Q3项目进度汇报",
    from_name: "张三",
    from_addr: "zhangsan@example.com",
    date: "2026-09-05T14:30:00+08:00",
    snippet: "请确认最新版进度表格及评审会议时间。",
    text_body: "张三的详细正文...",
  });

  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(replyDraft)], next_after: null }),
    mailDraft: vi.fn().mockResolvedValue(replyDraft),
    emailByMid,
  });
  await mount(api);
  await act(async () => {
    button("全部提案")?.click();
    await Promise.resolve();
    draftItem("线程回复")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(emailByMid).toHaveBeenCalledWith(replyRevision.reply_to_api_mid);
  const origCard = container?.querySelector("[data-testid='mail-draft-original-email-card']");
  expect(origCard).not.toBeNull();
  expect(origCard?.textContent).toContain("张三");
  expect(origCard?.textContent).toContain("zhangsan@example.com");
  expect(origCard?.textContent).toContain("张三的详细正文");
});

test("renders personal compose drafts under '我写的' tab and supports hand-off to human compose", async () => {
  const onOpenCompose = vi.fn();
  const createHumanCompose = vi.fn().mockResolvedValue(personalSession({ compose_id: "cmp_created_1" }));
  const humanComposeSessions = vi.fn().mockResolvedValue({
    schema_version: 1,
    items: [
      {
        schema_version: 1,
        compose_id: "cmp_personal_1",
        version: 1,
        status: "editing",
        from: { email: "me@example.com" },
        to: ["colleague@example.com"],
        cc: [],
        bcc: [],
        subject: "个人起草的讨论议程",
        html_body: "<p>讨论议程正文</p>",
        text_body: "讨论议程正文",
        content_hash: "hash_personal",
        intent: { mode: "new" },
        attachments: [],
        active_send_id: null,
        last_send_id: null,
        sent_api_mid: null,
        sent_rfc_message_id: null,
        last_error_code: null,
        last_error_at: null,
        created_at: "2026-09-08T09:00:00+08:00",
        updated_at: "2026-09-08T09:30:00+08:00",
        sent_at: null,
        discarded_at: null,
      },
    ],
    total: 1,
    next: null,
  });

  const updateHumanCompose = vi.fn().mockImplementation(async (id: string, input: any) => ({
    schema_version: 1,
    compose_id: id,
    version: (input.expected_version || 1) + 1,
    status: "editing",
    from: { email: "me@example.com" },
    to: input.to || [],
    cc: input.cc || [],
    bcc: input.bcc || [],
    subject: input.subject || "",
    html_body: input.html_body || "",
    text_body: input.html_body || "",
    content_hash: "hash_updated",
    intent: { mode: "new" },
    attachments: [],
    active_send_id: null,
    last_send_id: null,
    sent_api_mid: null,
    sent_rfc_message_id: null,
    last_error_code: null,
    last_error_at: null,
    created_at: "2026-09-08T09:00:00+08:00",
    updated_at: "2026-09-08T09:35:00+08:00",
    sent_at: null,
    discarded_at: null,
  }));

  const api = createApi({
    humanComposeSessions,
    createHumanCompose,
    updateHumanCompose,
    mailDraft: vi.fn().mockResolvedValue({ ...draft, current_revision: { ...revision, attachments: [] } }),
  });
  await mount(api, { onOpenCompose });

  // 1. Check filter chip shows "我写的"
  const personalChip = button("我写的");
  expect(personalChip).toBeDefined();
  expect(personalChip?.textContent).toContain("我写的");

  // 2. Click "我写的" tab
  await act(async () => {
    personalChip?.click();
    await Promise.resolve();
  });

  const personalItem = container?.querySelector("[data-testid='mail-draft-personal-select']");
  expect(personalItem).not.toBeNull();
  expect(personalItem?.textContent).toContain("可继续写");
  expect(personalItem?.textContent).toContain("个人起草的讨论议程");

  // 3. Clicking or double-clicking personal item selects it for preview in right detail pane without jumping
  await act(async () => {
    (personalItem as HTMLButtonElement)?.click();
    await Promise.resolve();
  });
  const personalDetail = container?.querySelector("[data-testid='mail-draft-personal-detail']");
  expect(personalDetail).not.toBeNull();
  expect(personalDetail?.textContent).toContain("我写的草稿");
  expect(onOpenCompose).not.toHaveBeenCalled();

  // 3b. Testing in-place edit: click "编辑草稿" button to open in-place editor
  const editDraftBtn = container?.querySelector("[data-testid='mail-draft-personal-edit-btn']") as HTMLButtonElement;
  expect(editDraftBtn).not.toBeNull();
  await act(async () => {
    editDraftBtn.click();
    await Promise.resolve();
  });
  expect(container?.querySelector(".mail-draft-editor")).not.toBeNull();
  expect(onOpenCompose).not.toHaveBeenCalled();

  // Cancel edit returns to preview
  const cancelBtn = Array.from(container?.querySelectorAll(".mail-draft-editor .btn-secondary") || []).find(
    (b) => b.textContent?.includes("取消")
  ) as HTMLButtonElement;
  expect(cancelBtn).toBeDefined();
  await act(async () => {
    cancelBtn.click();
    await Promise.resolve();
  });
  expect(container?.querySelector("[data-testid='mail-draft-personal-detail']")).not.toBeNull();

  // 3c. Explicitly clicking "全屏写信台 ↗" enters compose
  const openComposeBtn = container?.querySelector("[data-testid='mail-draft-personal-open-compose']") as HTMLButtonElement;
  expect(openComposeBtn).not.toBeNull();
  await act(async () => {
    openComposeBtn.click();
    await Promise.resolve();
  });
  expect(onOpenCompose).toHaveBeenCalledWith(undefined, "cmp_personal_1");

  // 4. Switch back to "待确认" and test hand-off on Agent draft
  await act(async () => {
    button("待确认")?.click();
    await Promise.resolve();
  });

  const handoffBtn = container?.querySelector("[data-testid='mail-draft-handoff-compose']");
  expect(handoffBtn).not.toBeNull();
  await act(async () => {
    (handoffBtn as HTMLButtonElement)?.click();
    await Promise.resolve();
  });
  expect(createHumanCompose).toHaveBeenCalled();
  expect(onOpenCompose).toHaveBeenCalledWith({ mode: "new" }, "cmp_created_1");
});

test("supports keyboard navigation with j and k keys", async () => {
  const awaiting1 = draftWithStatus("dr_1", "awaiting_confirmation", "第一封待办草稿", "2026-09-06T10:00:00+08:00");
  const awaiting2 = draftWithStatus("dr_2", "awaiting_confirmation", "第二封待办草稿", "2026-09-05T10:00:00+08:00");
  const draftsMap = new Map([["dr_1", awaiting1], ["dr_2", awaiting2]]);
  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(awaiting1), summary(awaiting2)], next_after: null }),
    mailDraft: vi.fn().mockImplementation((id: string) => Promise.resolve(draftsMap.get(id))),
  });
  await mount(api);

  // dr_1 is initially selected
  expect(container?.querySelector(".mail-draft-item.active")?.textContent).toContain("第一封待办草稿");

  // Press 'j' -> moves to dr_2
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "j" }));
    await Promise.resolve();
  });
  expect(container?.querySelector(".mail-draft-item.active")?.textContent).toContain("第二封待办草稿");

  // Press 'k' -> moves back to dr_1
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k" }));
    await Promise.resolve();
  });
  expect(container?.querySelector(".mail-draft-item.active")?.textContent).toContain("第一封待办草稿");
});

test("supports Cmd+Enter shortcut to send when preview confirmation is ready", async () => {
  const api = createApi();
  await mount(api);

  await act(async () => {
    button("准备发送")?.click();
    await Promise.resolve();
  });
  expect(button("确认发送")).toBeDefined();

  // Press Cmd+Enter to send
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true }));
    await Promise.resolve();
  });
  expect(api.sendMailDraft).toHaveBeenCalled();
});

test("renders remaining validity countdown badge when awaiting approval draft is within window", async () => {
  const now = Date.now();
  const futureExpiry = new Date(now + 2 * 3600 * 1000).toISOString(); // 2 hours later
  const activeApprovalDraft = {
    ...draftWithStatus("dr_active_window", "awaiting_confirmation", "有时效的草稿", "2026-09-06T10:00:00+08:00"),
    approval_expires_at: futureExpiry,
  };

  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(activeApprovalDraft)], next_after: null }),
    mailDraft: vi.fn().mockResolvedValue(activeApprovalDraft),
  });
  await mount(api);

  const expiryBadge = container?.querySelector(".mail-draft-item-expiry");
  expect(expiryBadge).not.toBeNull();
  expect(expiryBadge?.textContent).toContain("可确认");
  expect(expiryBadge?.textContent).toContain("小时");
});

test("supports discarding personal draft with confirmation and updates UI", async () => {
  const discardHumanCompose = vi.fn().mockResolvedValue({
    compose_id: "cmp_personal_discard",
    status: "discarded",
    version: 2,
  });

  const humanComposeSessions = vi.fn().mockResolvedValue({
    schema_version: 1,
    items: [
      {
        schema_version: 1,
        compose_id: "cmp_personal_discard",
        version: 1,
        status: "editing",
        from: { name: "User", email: "user@example.test" },
        to: ["colleague@example.test"],
        cc: [],
        bcc: [],
        subject: "待废弃的个人草稿",
        html_body: "<p>弃之可惜的草稿</p>",
        text_body: "弃之可惜的草稿",
        content_hash: "hash_discard",
        intent: { mode: "new" },
        attachments: [],
        active_send_id: null,
        last_send_id: null,
        sent_api_mid: null,
        sent_rfc_message_id: null,
        last_error_code: null,
        last_error_at: null,
        created_at: "2026-09-08T09:00:00+08:00",
        updated_at: "2026-09-08T09:30:00+08:00",
        sent_at: null,
        discarded_at: null,
        expires_at: "2026-10-08T09:30:00+08:00",
      },
    ],
    total: 1,
    next: null,
  });

  const api = createApi({
    humanComposeSessions,
    discardHumanCompose,
  });
  await mount(api);

  // 1. Switch to "我写的"
  const personalChip = button("我写的");
  await act(async () => {
    personalChip?.click();
    await Promise.resolve();
  });

  // Verify TTL badge in list item
  const expiryBadge = container?.querySelector(".mail-draft-item-expiry");
  expect(expiryBadge).not.toBeNull();
  expect(expiryBadge?.textContent).toContain("保留至");

  // 2. Discard button should be visible in detail toolbar
  const discardBtn = container?.querySelector("[data-testid='mail-draft-personal-discard']") as HTMLButtonElement;
  expect(discardBtn).not.toBeNull();
  expect(discardBtn.textContent).toContain("废弃草稿");

  // 3. Click discard -> prompt confirmation
  await act(async () => {
    discardBtn.click();
    await Promise.resolve();
  });
  const confirmPrompt = container?.querySelector(".mail-draft-cancel-confirm-label");
  expect(confirmPrompt?.textContent).toContain("确认废弃草稿？");

  // 4. Test dismiss
  const dismissBtn = container?.querySelector("[data-testid='mail-draft-personal-discard-dismiss']") as HTMLButtonElement;
  await act(async () => {
    dismissBtn.click();
    await Promise.resolve();
  });
  expect(container?.querySelector(".mail-draft-cancel-confirm-label")).toBeNull();

  // 5. Click discard again and confirm
  const discardBtn2 = container?.querySelector("[data-testid='mail-draft-personal-discard']") as HTMLButtonElement;
  await act(async () => {
    discardBtn2.click();
    await Promise.resolve();
  });
  const confirmBtn = container?.querySelector("[data-testid='mail-draft-personal-discard-confirm']") as HTMLButtonElement;
  await act(async () => {
    confirmBtn.click();
    await Promise.resolve();
  });

  expect(discardHumanCompose).toHaveBeenCalledWith("cmp_personal_discard", 1);
  // List should now be empty of this personal draft
  expect(container?.querySelector("[data-testid='mail-draft-personal-select']")).toBeNull();
});

/** A personal compose session as the drafts panel receives it from `/api/compose-sessions`. */
function personalSession(overrides: Partial<HumanComposeSession> = {}): HumanComposeSession {
  return {
    schema_version: 1,
    compose_id: "cmp_personal",
    version: 1,
    status: "editing",
    from: { name: "User", email: "user@example.test" },
    to: ["colleague@example.test"],
    cc: [],
    bcc: [],
    subject: "个人草稿",
    html_body: "<p>正文</p>",
    text_body: "正文",
    content_hash: "hash_personal",
    intent: { mode: "new", reply_scope: "sender", source: null },
    attachments: [],
    active_send_id: null,
    last_send_id: null,
    sent_api_mid: null,
    sent_rfc_message_id: null,
    last_error_code: null,
    last_error_at: null,
    created_at: "2026-11-19T10:47:00+08:00",
    updated_at: "2026-11-19T10:50:00+08:00",
    sent_at: null,
    discarded_at: null,
    ...overrides,
  };
}

test("hides edit and discard for a sent-unverified personal draft and explains why", async () => {
  const humanComposeSessions = vi.fn().mockResolvedValue({
    schema_version: 1,
    items: [personalSession({ compose_id: "cmp_sent_unverified", status: "sent_unverified", subject: "已经发出的转发" })],
    total: 1,
    next: null,
  });
  const discardHumanCompose = vi.fn();

  await mount(createApi({ humanComposeSessions, discardHumanCompose }));
  await act(async () => {
    button("我写的")?.click();
    await Promise.resolve();
  });

  // The server refuses to discard or edit anything outside editing/failed, so the affordances go away.
  expect(container?.querySelector("[data-testid='mail-draft-personal-discard']")).toBeNull();
  expect(container?.querySelector("[data-testid='mail-draft-personal-edit-btn']")).toBeNull();

  const hint = container?.querySelector("[data-testid='mail-draft-personal-undiscardable']");
  expect(hint?.textContent).toContain("已发出 · 待确认");
  expect(hint?.textContent).toContain("不能编辑或删除");
  expect(discardHumanCompose).not.toHaveBeenCalled();
});

test("surfaces a rejected discard in the personal detail instead of failing silently", async () => {
  const humanComposeSessions = vi.fn().mockResolvedValue({
    schema_version: 1,
    items: [personalSession({ compose_id: "cmp_discard_denied" })],
    total: 1,
    next: null,
  });
  const discardHumanCompose = vi.fn().mockRejectedValue(new Error("当前 Compose 状态不能放弃"));

  await mount(createApi({ humanComposeSessions, discardHumanCompose }));
  await act(async () => {
    button("我写的")?.click();
    await Promise.resolve();
  });

  const discardBtn = container?.querySelector("[data-testid='mail-draft-personal-discard']") as HTMLButtonElement;
  await act(async () => {
    discardBtn.click();
    await Promise.resolve();
  });
  const confirmBtn = container?.querySelector("[data-testid='mail-draft-personal-discard-confirm']") as HTMLButtonElement;
  await act(async () => {
    confirmBtn.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(discardHumanCompose).toHaveBeenCalledWith("cmp_discard_denied", 1);
  const alert = container?.querySelector(".mail-draft-editor-notice .mail-draft-error");
  expect(alert?.textContent).toContain("当前 Compose 状态不能放弃");
});

test("renders ephemeral drafts banner and badges, and supports one-click batch clean", async () => {
  const discardHumanCompose = vi.fn().mockImplementation((id: string) => {
    return Promise.resolve({
      compose_id: id,
      status: "discarded",
      version: 2,
    });
  });

  const humanComposeSessions = vi.fn().mockResolvedValue({
    schema_version: 1,
    items: [
      {
        schema_version: 1,
        compose_id: "cmp_ephemeral_1",
        version: 1,
        status: "editing",
        from: { name: "User", email: "user@example.test" },
        to: [],
        cc: [],
        bcc: [],
        subject: "",
        html_body: "",
        text_body: "",
        content_hash: "hash_ephemeral_1",
        intent: { mode: "new" },
        attachments: [],
        active_send_id: null,
        last_send_id: null,
        sent_api_mid: null,
        sent_rfc_message_id: null,
        last_error_code: null,
        last_error_at: null,
        created_at: "2026-09-08T09:00:00+08:00",
        updated_at: "2026-09-08T09:00:00+08:00",
        sent_at: null,
        discarded_at: null,
        draft_value: "ephemeral",
        expires_at: "2026-09-09T09:00:00+08:00",
      },
      {
        schema_version: 1,
        compose_id: "cmp_trivial_2",
        version: 1,
        status: "editing",
        from: { name: "User", email: "user@example.test" },
        to: ["someone@example.test"],
        cc: [],
        bcc: [],
        subject: "",
        html_body: "<p>好的</p>",
        text_body: "好的",
        content_hash: "hash_trivial_2",
        intent: { mode: "new" },
        attachments: [],
        active_send_id: null,
        last_send_id: null,
        sent_api_mid: null,
        sent_rfc_message_id: null,
        last_error_code: null,
        last_error_at: null,
        created_at: "2026-09-08T09:00:00+08:00",
        updated_at: "2026-09-08T09:00:00+08:00",
        sent_at: null,
        discarded_at: null,
        draft_value: "trivial",
        expires_at: "2026-09-11T09:00:00+08:00",
      },
    ],
    total: 2,
    next: null,
  });

  const api = createApi({
    humanComposeSessions,
    discardHumanCompose,
  });
  await mount(api);

  const personalChip = button("我写的");
  await act(async () => {
    personalChip?.click();
    await Promise.resolve();
  });

  // Verify ephemeral banner is rendered
  const banner = container?.querySelector("[data-testid='mail-draft-ephemeral-banner']");
  expect(banner).not.toBeNull();
  expect(banner?.textContent).toContain("发现 1 封随手草稿");

  // Verify badge styles and content
  const ephemeralBadge = container?.querySelector(".mail-draft-item-expiry--ephemeral");
  expect(ephemeralBadge).not.toBeNull();
  expect(ephemeralBadge?.textContent).toContain("24 小时后清理");

  const trivialBadge = container?.querySelector(".mail-draft-item-expiry--trivial");
  expect(trivialBadge).not.toBeNull();
  expect(trivialBadge?.textContent).toContain("3 天后清理");

  // Click batch clean button
  const cleanBtn = container?.querySelector("[data-testid='mail-draft-clean-ephemeral-btn']") as HTMLButtonElement;
  expect(cleanBtn).not.toBeNull();
  await act(async () => {
    cleanBtn.click();
    await Promise.resolve();
  });

  expect(discardHumanCompose).not.toHaveBeenCalled();
  expect(container?.querySelector('[role="dialog"]')?.textContent).toContain("1 封临时草稿");
  await act(async () => { button("确认清理")?.click(); await Promise.resolve(); });

  // Ephemeral session discarded only after confirmation.
  expect(discardHumanCompose).toHaveBeenCalledWith("cmp_ephemeral_1", 1);
  // Banner should now be gone because ephemeral count is 0
  expect(container?.querySelector("[data-testid='mail-draft-ephemeral-banner']")).toBeNull();
});

function mockPersonalDraft(compose_id: string, subject: string, text_body: string): HumanComposeSession {
  return {
    schema_version: 1,
    compose_id,
    version: 1,
    status: "editing",
    from: { name: "User", email: "user@example.com" },
    to: ["colleague@example.com"],
    cc: [],
    bcc: [],
    subject,
    html_body: `<p>${text_body}</p>`,
    text_body,
    content_hash: "sha256:1111111111111111111111111111111111111111111111111111111111111111",
    intent: { mode: "new", reply_scope: "sender", source: null },
    attachments: [],
    active_send_id: null,
    last_send_id: null,
    sent_api_mid: null,
    sent_rfc_message_id: null,
    last_error_code: null,
    last_error_at: null,
    created_at: "2026-09-08T10:00:00+08:00",
    updated_at: "2026-09-08T10:05:00+08:00",
    sent_at: null,
    discarded_at: null,
  };
}

test("smartly defaults to personal drafts when no awaiting drafts exist, showing count badges and active personal tab", async () => {
  const sentDraft = draftWithStatus("dr_sent", "sent", "已发送记录", "2026-09-06T10:00:00+08:00");
  const personalDraft = mockPersonalDraft("comp_active_1", "正在撰写的草稿", "这是草稿正文");
  const onDashboardUpdate = vi.fn();
  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(sentDraft)], next_after: null }),
    humanComposeSessions: vi.fn().mockResolvedValue({ items: [personalDraft], total: 1 }),
    discardHumanCompose: vi.fn().mockResolvedValue({ ok: true }),
  });

  await mount(api, { onDashboardUpdate });

  // 1. Verify personal tab is automatically activated
  const personalChip = button("我写的");
  expect(personalChip?.className).toContain("active");
  expect(personalChip?.textContent).toContain("我写的");

  // 2. Verify awaiting chip has no false active and shows no false badge
  const awaitingChip = button("待确认");
  expect(awaitingChip?.className).not.toContain("active");

  // 3. Verify personal draft item is rendered directly in list
  expect(container?.querySelector("[data-testid='mail-draft-personal-select']")).not.toBeNull();
  expect(container?.textContent).toContain("正在撰写的草稿");

  // 4. Test discarding personal draft invokes onDashboardUpdate
  await act(async () => {
    await Promise.resolve();
  });
  const discardBtn = container?.querySelector("[data-testid='mail-draft-personal-discard']") as HTMLButtonElement;
  expect(discardBtn).not.toBeNull();

  await act(async () => {
    discardBtn.click();
    await Promise.resolve();
  });
  const confirmBtn = container?.querySelector("[data-testid='mail-draft-personal-discard-confirm']") as HTMLButtonElement;
  expect(confirmBtn).not.toBeNull();

  await act(async () => {
    confirmBtn.click();
    await Promise.resolve();
  });

  expect(api.discardHumanCompose).toHaveBeenCalledWith("comp_active_1", 1);
  expect(onDashboardUpdate).toHaveBeenCalled();
});

test("renders jump buttons in empty awaiting filter state when personal drafts exist", async () => {
  const sentDraft = draftWithStatus("dr_sent", "sent", "已发送记录", "2026-09-06T10:00:00+08:00");
  const personalDraft = mockPersonalDraft("comp_active_2", "写信中", "正文");
  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(sentDraft)], next_after: null }),
    humanComposeSessions: vi.fn().mockResolvedValue({ items: [personalDraft], total: 1 }),
  });

  await mount(api);

  // Manually switch to awaiting tab
  await act(async () => {
    button("待确认")?.click();
    await Promise.resolve();
  });

  // Empty state should be visible with jump button
  expect(container?.textContent).toContain("这里还没有邮件。");
  const jumpBtn = button("查看我写的");
  expect(jumpBtn).toBeDefined();
  expect(jumpBtn?.textContent).toContain("查看我写的 (1)");

  // Clicking jump button switches to personal tab
  await act(async () => {
    jumpBtn?.click();
    await Promise.resolve();
  });
  expect(button("我写的")?.className).toContain("active");
  expect(container?.textContent).toContain("写信中");
});

test("renders stable action dock with pinned preview and delivery controls", async () => {
  const pendingDraft = draftWithStatus("dr_awaiting", "awaiting_confirmation", "待确认方案", "2026-09-06T10:00:00+08:00");
  const previewData: MailDraftPreview = {
    ...preview,
    draft_id: "dr_awaiting",
    approval_token: "tok_dock_123",
    approval_expires_at: "2026-09-06T11:00:00+08:00",
    force_required: true,
  };
  const deliveryResult: MailDraftDeliveryResponse = {
    ...delivery("sent"),
    draft_id: "dr_awaiting",
  };

  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(pendingDraft)], next_after: null }),
    mailDraft: vi.fn().mockResolvedValue(pendingDraft),
    previewMailDraft: vi.fn().mockResolvedValue(previewData),
    sendMailDraft: vi.fn().mockResolvedValue(deliveryResult),
  });

  await mount(api);

  // 1. Action dock should be pinned and visible
  const dock = container?.querySelector<HTMLElement>("[data-testid='mail-draft-action-dock']");
  expect(dock).not.toBeNull();
  expect(dock?.textContent).toContain("尚未发出 · 核对后点右侧「准备发送」");

  // 2. Click preview button from dock to enter preview state
  const previewBtn = dock?.querySelector<HTMLButtonElement>(".mail-draft-dock-btn-preview");
  expect(previewBtn).not.toBeNull();
  await act(async () => {
    previewBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(api.previewMailDraft).toHaveBeenCalledWith("dr_awaiting", expect.anything());
  expect(dock?.textContent).toContain("核对无误后，点击右侧「确认发送」");
  expect(dock?.textContent).toContain("2026-09-06 11:00:00 (北京时间)");

  // 3. Since force_required is true, dock displays force confirm checkbox and send is disabled initially
  const dockForceCheckbox = container?.querySelector<HTMLInputElement>("#mail-draft-dock-force-confirm");
  expect(dockForceCheckbox).not.toBeNull();
  const dockSendBtn = dock?.querySelector<HTMLButtonElement>(".mail-draft-dock-btn-send");
  expect(dockSendBtn?.disabled).toBe(true);

  // Check the force confirmation
  await act(async () => {
    dockForceCheckbox?.click();
    await Promise.resolve();
  });
  expect(dockSendBtn?.disabled).toBe(false);

  // 4. Click send button directly from dock
  await act(async () => {
    dockSendBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(api.sendMailDraft).toHaveBeenCalledWith("dr_awaiting", {
    approval_token: "tok_dock_123",
    force: true,
  });
  expect(dock?.textContent).toContain("邮件已成功发出");
});

test("supports header refresh, new draft button, and filters without in-page list search", async () => {
  const awaitingDraft = draftWithStatus("dr_await", "awaiting_confirmation", "待确认邮件", "2026-09-06T10:00:00+08:00");
  const sentDraft = draftWithStatus("dr_sent", "sent", "已发送邮件", "2026-09-06T11:00:00+08:00");
  const mailDrafts = vi.fn().mockResolvedValue({
    data: [summary(awaitingDraft), summary(sentDraft)],
    next_after: null,
  });
  const api = createApi({
    mailDrafts,
    mailDraft: vi.fn().mockResolvedValue(awaitingDraft),
  });

  await mount(api);

  const chips = Array.from(container?.querySelectorAll<HTMLButtonElement>(".mail-drafts-filter-chip") ?? []);
  expect(chips.map((chip) => chip.textContent?.trim())).toEqual(["待确认", "未完成", "已发送", "我写的", "异常/撤回"]);
  const searchInput = container?.querySelector<HTMLInputElement>(".mail-drafts-search-input");
  expect(searchInput).toBeNull();

  // Refresh button reloads the draft list
  const refreshBtn = container?.querySelector<HTMLButtonElement>("[data-testid='mail-drafts-refresh-btn']");
  expect(refreshBtn).not.toBeNull();
  await act(async () => {
    refreshBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(mailDrafts).toHaveBeenCalledTimes(2);

  // New draft button opens the compose new form even when a draft was already selected
  const newBtn = container?.querySelector<HTMLButtonElement>("[data-testid='mail-drafts-new-btn']");
  expect(newBtn).not.toBeNull();
  await act(async () => {
    newBtn?.click();
    await Promise.resolve();
  });
  expect(container?.textContent).toContain("撰写新邮件");
});

test("displays recipient address preview, cc count, and inline warning banners on list cards", async () => {
  const unverifiedDraft: MailDraft = {
    ...draftWithStatus("dr_unv", "sent_unverified", "回读待确认邮件", "2026-09-06T12:00:00+08:00"),
    current_revision: {
      ...revision,
      draft_id: "dr_unv",
      subject: "回读待确认邮件",
      to: ["vip@example.com", "lead@example.com", "extra@example.com"],
      cc: ["cc1@example.com", "cc2@example.com"],
    },
  };
  const failedDraft: MailDraft = {
    ...draftWithStatus("dr_fail", "failed", "投递失败邮件", "2026-09-06T11:00:00+08:00"),
    last_error_code: "smtp_timeout",
  };
  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({
      data: [summary(unverifiedDraft), summary(failedDraft)],
      next_after: null,
    }),
    mailDraft: vi.fn().mockResolvedValue(unverifiedDraft),
  });

  await mount(api);
  // Failed draft lives under '未完成'
  expect(container?.querySelector("[data-testid='mail-draft-item-failed']")?.textContent)
    .toContain("发送失败 · 可编辑重试");

  // Unverified sent draft lives under '已发送'
  await act(async () => {
    button("已发送")?.click();
    await Promise.resolve();
  });
  expect(container?.textContent).toContain("3 位收件人（vip@example.com, lead@example.com 等）");
  expect(container?.textContent).toContain("抄送 2");
  expect(container?.querySelector("[data-testid='mail-draft-item-unverified']")?.textContent)
    .toContain("已发出，请确认");
});

test("tracks dirty fields, warns when editing awaiting_confirmation draft, and restores local backup", async () => {
  const store = new Map<string, string>();
  const storageMock: Storage = {
    get length() { return store.size; },
    clear: () => store.clear(),
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    removeItem: (key: string) => { store.delete(key); },
    setItem: (key: string, val: string) => { store.set(key, val); },
  };
  Object.defineProperty(window, "localStorage", { value: storageMock, configurable: true });

  const awaitingDraft = draftWithStatus(
    "dr_await_edit",
    "awaiting_confirmation",
    "待确认合同",
    "2026-09-05T09:00:00+08:00",
  );
  // Pre-seed a newer local backup for dr_await_edit
  storageMock.setItem(
    "zymail.compose_backup.dr_await_edit",
    JSON.stringify({
      compose_id: "dr_await_edit",
      saved_at: new Date().toISOString(),
      to: ["alice@example.com"],
      cc: [],
      bcc: [],
      subject: "本地暂存的新合同主题",
      html_body: "<p>本地暂存的新合同正文</p>",
    }),
  );

  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(awaitingDraft)], next_after: null }),
    mailDraft: vi.fn().mockResolvedValue(awaitingDraft),
  });
  await mount(api);

  await act(async () => {
    button("编辑内容")?.click();
    await Promise.resolve();
  });

  // 1. Clean state initially + backup banner offered
  expect(container?.querySelector("[data-testid='mail-draft-dirty-status']")?.textContent)
    .toContain("✓ 内容已保存");
  const backupBanner = container?.querySelector("[data-testid='mail-draft-backup-banner']");
  expect(backupBanner).not.toBeNull();
  expect(backupBanner?.textContent).toContain("发现上次没保存的内容");

  // 2. Click restore backup -> fields update and dirty indicator + awaiting warning activate
  const restoreBtn = container?.querySelector<HTMLButtonElement>("[data-testid='mail-draft-backup-restore']");
  await act(async () => {
    restoreBtn?.click();
    await Promise.resolve();
  });

  expect(container?.querySelector<HTMLInputElement>("#mail-draft-subject")?.value)
    .toBe("本地暂存的新合同主题");
  expect(container?.querySelector("[data-testid='mail-draft-dirty-status']")?.textContent)
    .toContain("有未保存的修改（主题、正文）");
  expect(container?.querySelector("[data-testid='mail-draft-editor-footer-hint']")?.textContent)
    .toContain("保存后需要重新核对一次，并由你再次确认发送");
});

test("toggles body preview expand height and maps audit trail events to Chinese labels", async () => {
  const api = createApi({
    mailDraftEvents: vi.fn().mockResolvedValue({
      data: [
        {
          event_id: "evt_1",
          draft_id: draft.draft_id,
          revision_id: revision.revision_id,
          event_type: "draft_created",
          actor: "agent:mcp",
          payload_hash: "ph_1",
          created_at: "2026-09-05T09:00:00+08:00",
        },
        {
          event_id: "evt_2",
          draft_id: draft.draft_id,
          revision_id: revision.revision_id,
          event_type: "preview_generated",
          actor: "local_user",
          payload_hash: "ph_2",
          created_at: "2026-09-05T09:05:00+08:00",
        },
      ],
    }),
  });
  await mount(api);

  // Body preview expand toggle
  const toggleBtn = container?.querySelector<HTMLButtonElement>("[data-testid='mail-draft-toggle-expand']");
  const bodySection = container?.querySelector<HTMLElement>(".mail-draft-content--body");
  expect(toggleBtn?.textContent).toContain("展开阅读");
  expect(bodySection?.className).not.toContain("mail-draft-content--expanded");

  await act(async () => {
    toggleBtn?.click();
    await Promise.resolve();
  });
  expect(toggleBtn?.textContent).toContain("收起正文");
  expect(bodySection?.className).toContain("mail-draft-content--expanded");

  // Switch to Audit tab and verify Chinese labels
  await act(async () => {
    button("处理记录")?.click();
    await Promise.resolve();
  });
  expect(container?.textContent).toContain("起草邮件");
  expect(container?.textContent).toContain("准备发送");
});

test("guards against accidental discard when cancelling a dirty formal or personal draft editor", async () => {
  const personalDraft = mockPersonalDraft("cmp_dirty_1", "个人初稿", "初始正文");
  const api = createApi({
    humanComposeSessions: vi.fn().mockResolvedValue({ items: [personalDraft], total: 1 }),
  });
  await mount(api);

  // 1. Formal draft dirty cancel guard
  await act(async () => {
    button("编辑内容")?.click();
    await Promise.resolve();
  });

  const subjectInput = container?.querySelector<HTMLInputElement>("#mail-draft-subject");
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
    setter?.call(subjectInput, "已修改但未保存的主题");
    subjectInput?.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });

  await act(async () => {
    button("取消")?.click();
    await Promise.resolve();
  });

  const confirmBox = container?.querySelector("[data-testid='mail-draft-discard-dirty-confirm']");
  expect(confirmBox).not.toBeNull();
  expect(confirmBox?.textContent).toContain("有未保存修改，确认放弃？");

  // Dismiss keeps editor open
  await act(async () => {
    container?.querySelector<HTMLButtonElement>("[data-testid='mail-draft-discard-dirty-dismiss']")?.click();
    await Promise.resolve();
  });
  expect(container?.querySelector("[data-testid='mail-draft-discard-dirty-confirm']")).toBeNull();
  expect(container?.querySelector("#mail-draft-subject")).not.toBeNull();

  // Click cancel again and accept discard
  await act(async () => {
    button("取消")?.click();
    await Promise.resolve();
  });
  await act(async () => {
    container?.querySelector<HTMLButtonElement>("[data-testid='mail-draft-discard-dirty-accept']")?.click();
    await Promise.resolve();
  });
  expect(container?.querySelector("#mail-draft-subject")).toBeNull();

  // 2. Personal draft visual body editor + live preview + dirty cancel guard
  await act(async () => {
    button("我写的")?.click();
    await Promise.resolve();
  });
  await act(async () => {
    container?.querySelector<HTMLButtonElement>("[data-testid='mail-draft-personal-edit-btn']")?.click();
    await Promise.resolve();
  });

  expect(container?.querySelector("[data-testid='mail-draft-body-editor']")).not.toBeNull();
  expect(container?.querySelector("iframe[title='个人草稿实时预览']")).not.toBeNull();

  const personalSubject = container?.querySelector<HTMLInputElement>("#mail-draft-personal-subject");
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
    setter?.call(personalSubject, "个人草稿新主题");
    personalSubject?.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });

  await act(async () => {
    button("取消")?.click();
    await Promise.resolve();
  });
  expect(container?.querySelector("[data-testid='mail-draft-personal-discard-dirty-confirm']")).not.toBeNull();

  await act(async () => {
    container?.querySelector<HTMLButtonElement>("[data-testid='mail-draft-personal-discard-dirty-accept']")?.click();
    await Promise.resolve();
  });
  expect(container?.querySelector("[data-testid='mail-draft-personal-detail']")).not.toBeNull();
});

test("supports keyboard shortcuts 'e', 'Cmd+S', and 'p' without hijacking '/'", async () => {
  const api = createApi();
  await mount(api);

  // 1. '/' propagates to the global mail search handler instead of being hijacked locally
  expect(container?.querySelector(".mail-draft-search-kbd")).toBeNull();
  const slashEvent = new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true });
  await act(async () => {
    window.dispatchEvent(slashEvent);
    await Promise.resolve();
  });
  expect(slashEvent.defaultPrevented).toBe(false);

  // 2. 'e' opens the draft editor
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "e", bubbles: true }));
    await Promise.resolve();
  });
  expect(container?.querySelector("#mail-draft-subject")).not.toBeNull();

  // 3. 'Cmd+S' inside the editor saves the revision
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(api.reviseMailDraft).toHaveBeenCalledTimes(1);

  // 4. Bare 'p' must NOT trigger preview; Cmd+Shift+Enter triggers preview confirmation
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "p", bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(api.previewMailDraft).not.toHaveBeenCalled();

  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, shiftKey: true, bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(api.previewMailDraft).toHaveBeenCalledWith("dr_1", {});
});

test("renders historical revision snapshot with diff badges in audit trail and copies recipients", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  });

  const historicalRevision = {
    ...revision,
    revision_id: "dv_0",
    revision_no: 0,
    subject: "初版项目进展",
    to: ["old@example.com"],
    html_body: "<p>初版正文内容。</p>",
  };

  const mailDraftRevision = vi.fn().mockResolvedValue(historicalRevision);
  const api = createApi({
    mailDraftRevision,
    mailDraftEvents: vi.fn().mockResolvedValue({
      data: [
        {
          event_id: "evt_old",
          draft_id: draft.draft_id,
          revision_id: "dv_0",
          event_type: "draft_created",
          actor: "agent:mcp",
          payload_hash: "ph_0",
          created_at: "2026-09-05T08:30:00+08:00",
        },
      ],
    }),
  });
  await mount(api);

  // 1. Copy recipients button
  const copyBtn = container?.querySelector<HTMLButtonElement>("[data-testid='mail-draft-copy-recipients']");
  expect(copyBtn).not.toBeNull();
  await act(async () => {
    copyBtn?.click();
    await Promise.resolve();
  });
  expect(writeText).toHaveBeenCalledWith("alice@example.com");
  expect(copyBtn?.textContent).toContain("已复制");

  // 2. Switch to Audit trail tab and inspect historical revision snapshot
  await act(async () => {
    button("处理记录")?.click();
    await Promise.resolve();
  });

  const viewRevBtn = container?.querySelector<HTMLButtonElement>("[data-testid='mail-draft-view-revision-dv_0']");
  expect(viewRevBtn).not.toBeNull();
  await act(async () => {
    viewRevBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(mailDraftRevision).toHaveBeenCalledWith("dv_0");
  const snapshotCard = container?.querySelector("[data-testid='mail-draft-revision-snapshot']");
  expect(snapshotCard).not.toBeNull();
  expect(snapshotCard?.textContent).toContain("初版项目进展");
  expect(snapshotCard?.textContent).toContain("old@example.com");

  const diffBadge = snapshotCard?.querySelector(".mail-draft-revision-diff-badge");
  expect(diffBadge?.textContent).toContain("与当前内容相比，改动了：收件人、主题、正文");
});

test("renders UTC approval expiry and TTL timestamps in explicit Beijing time", async () => {
  const utcExpiry = "2099-11-11T10:50:04.574Z";
  const expectedBeijing = "2099-11-11 18:50:04 (北京时间)";
  const utcDraft = {
    ...draftWithStatus("dr_beijing_tz", "awaiting_confirmation", "时区核验草稿", "2099-11-11T10:42:00.000Z"),
    approval_expires_at: utcExpiry,
  };
  const previewData: MailDraftPreview = {
    ...preview,
    draft_id: "dr_beijing_tz",
    approval_token: "tok_bj_1",
    approval_expires_at: utcExpiry,
    force_required: false,
  };

  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(utcDraft)], next_after: null }),
    mailDraft: vi.fn().mockResolvedValue(utcDraft),
    previewMailDraft: vi.fn().mockResolvedValue(previewData),
  });
  await mount(api);

  const listExpiry = container?.querySelector<HTMLElement>(".mail-draft-item-expiry");
  expect(listExpiry?.getAttribute("title")).toBe(`请在此时间前确认：${expectedBeijing}`);

  const previewBtn = container?.querySelector<HTMLButtonElement>(".mail-draft-dock-btn-preview");
  await act(async () => {
    previewBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  const focusCard = container?.querySelector<HTMLElement>(".mail-draft-focus-card");
  const dock = container?.querySelector<HTMLElement>("[data-testid='mail-draft-action-dock']");
  expect(focusCard).toBeNull();
  expect(dock?.textContent).toContain(`有效期至 ${expectedBeijing}`);
  expect(dock?.textContent).not.toContain(utcExpiry);
});

test("starts human compose from every draft filter when the compose route exists", async () => {
  const onOpenCompose = vi.fn();
  const api = createApi();
  await mount(api, { onOpenCompose });
  for (const label of ["待确认", "未完成", "我写的", "已发送"]) {
    await act(async () => button(label)?.click());
    await act(async () => container?.querySelector<HTMLButtonElement>("[data-testid='mail-drafts-new-btn']")?.click());
  }
  expect(onOpenCompose).toHaveBeenCalledTimes(4);
  expect(onOpenCompose).toHaveBeenLastCalledWith({ mode: "new" });
  expect(api.createMailDraft).not.toHaveBeenCalled();
  expect(container?.querySelector("#mail-draft-subject")).toBeNull();
});

test("keeps personal draft results on a failed refresh and offers a working retry", async () => {
  const session = personalSession({ compose_id: "cmp_refresh", subject: "仍然存在的草稿" });
  const response = { schema_version: 1, items: [session], total: 1, next: null };
  const humanComposeSessions = vi.fn().mockResolvedValueOnce(response)
    .mockRejectedValueOnce(new Error("网络连接中断"))
    .mockResolvedValueOnce(response);
  await mount(createApi({ humanComposeSessions }));
  await act(async () => button("我写的")?.click());
  await act(async () => container?.querySelector<HTMLButtonElement>("[data-testid='mail-drafts-refresh-btn']")?.click());
  expect(container?.querySelector('[role="alert"]')?.textContent).toContain("无法加载个人草稿，请重试。");
  expect(container?.querySelector('[data-testid="mail-draft-personal-select"]')?.textContent).toContain("仍然存在的草稿");
  expect(container?.textContent).not.toContain("暂无未完成的个人撰写草稿");
  await act(async () => button("重新加载")?.click());
  expect(humanComposeSessions).toHaveBeenCalledTimes(3);
  expect(container?.querySelector(".mail-drafts-load-error")).toBeNull();
});

test("shows pending personal loading without a false empty state or a complete-mailbox count", async () => {
  const pending = deferred<{ items: HumanComposeSession[]; total: number; next: null; schema_version: 1 }>();
  await mount(createApi({ humanComposeSessions: vi.fn().mockReturnValue(pending.promise) }));
  await act(async () => button("我写的")?.click());
  expect(container?.textContent).toContain("正在读取个人草稿");
  expect(container?.textContent).not.toContain("暂无未完成的个人撰写草稿");
  expect(container?.querySelector("#mail-drafts-results")?.getAttribute("aria-busy")).toBe("true");
  await act(async () => pending.resolve({ schema_version: 1, items: [personalSession()], total: 1, next: null }));
  expect(container?.querySelector(".mail-drafts-count")?.textContent).toBe("已加载 1 封草稿");
  expect(container?.querySelector("#mail-drafts-scope")?.textContent).toContain("最近 50 封");
});

test("bulk cleanup confirms the editable snapshot and reports partial failure without deleting unverified mail", async () => {
  const removable = personalSession({ compose_id: "cmp_clean_ok", draft_value: "ephemeral" });
  const retained = personalSession({ compose_id: "cmp_clean_fail", subject: "清理失败需保留", draft_value: "ephemeral" });
  const unverified = personalSession({ compose_id: "cmp_clean_unverified", status: "sent_unverified", subject: "已提交发送", draft_value: "ephemeral" });
  const discardHumanCompose = vi.fn().mockImplementation((id: string) =>
    id === retained.compose_id ? Promise.reject(new Error("version conflict")) : Promise.resolve({}),
  );
  const backupKey = `zymail.compose_backup.${removable.compose_id}`;
  window.localStorage.setItem(backupKey, "stale copy");
  await mount(createApi({
    humanComposeSessions: vi.fn().mockResolvedValue({ items: [removable, retained, unverified], total: 3 }),
    discardHumanCompose,
  }));
  await act(async () => button("我写的")?.click());
  await act(async () => container?.querySelector<HTMLButtonElement>('[data-testid="mail-draft-clean-ephemeral-btn"]')?.click());
  expect(container?.querySelector('[role="dialog"]')?.textContent).toContain("2 封临时草稿");
  expect(discardHumanCompose).not.toHaveBeenCalled();
  await act(async () => button("保留草稿")?.click());
  expect(discardHumanCompose).not.toHaveBeenCalled();
  await act(async () => container?.querySelector<HTMLButtonElement>('[data-testid="mail-draft-clean-ephemeral-btn"]')?.click());
  await act(async () => button("确认清理")?.click());
  expect(discardHumanCompose).toHaveBeenCalledTimes(2);
  expect(discardHumanCompose).not.toHaveBeenCalledWith(unverified.compose_id, unverified.version);
  const rows = container?.querySelectorAll('[data-testid="mail-draft-personal-select"]');
  expect(rows).toHaveLength(2);
  expect(container?.textContent).toContain("1 封草稿未能清理，已保留在列表中");
  expect(container?.textContent).toContain("已清理 1 封随手草稿");
  expect(window.localStorage.getItem(backupKey)).toBeNull();
});

test("filter tabs use roving focus and arrow keys without moving draft selection behind the tabs", async () => {
  const api = createApi();
  await mount(api);
  const tabs = Array.from(container?.querySelectorAll<HTMLButtonElement>('[role="tablist"][aria-label="草稿筛选"] [role="tab"]') ?? []);
  expect(tabs).toHaveLength(5);
  expect(tabs.filter((tab) => tab.tabIndex === 0)).toHaveLength(1);
  expect(tabs[0].getAttribute("aria-selected")).toBe("true");
  tabs[0].focus();
  await act(async () => tabs[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })));
  expect(document.activeElement).toBe(tabs[1]);
  expect(tabs[1].getAttribute("aria-selected")).toBe("true");
  const lastTab = tabs[tabs.length - 1];
  await act(async () => tabs[1].dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true })));
  expect(document.activeElement).toBe(lastTab);
  expect(lastTab.getAttribute("aria-selected")).toBe("true");
  expect(container?.querySelector("#mail-drafts-results")?.getAttribute("aria-labelledby")).toBe(lastTab.id);
  const calls = vi.mocked(api.mailDraft).mock.calls.length;
  await act(async () => lastTab.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  expect(api.mailDraft).toHaveBeenCalledTimes(calls);
});

test("keeps unsaved edits on filter navigation until the user explicitly leaves", async () => {
  const api = createApi();
  await mount(api);
  await act(async () => button("编辑内容")?.click());
  const input = container?.querySelector<HTMLInputElement>("#mail-draft-subject");
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set?.call(input, "编辑尚未完成");
    input?.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => button("我写的")?.click());
  expect(container?.querySelector('[role="dialog"]')?.textContent).toContain("当前草稿有未保存修改");
  expect(container?.querySelector<HTMLInputElement>("#mail-draft-subject")?.value).toBe("编辑尚未完成");
  await act(async () => button("继续编辑")?.click());
  expect(container?.querySelector<HTMLInputElement>("#mail-draft-subject")?.value).toBe("编辑尚未完成");
  await act(async () => button("我写的")?.click());
  await act(async () => button("仍然离开")?.click());
  expect(container?.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("我写的");
  expect(api.reviseMailDraft).not.toHaveBeenCalled();
  expect(api.sendMailDraft).not.toHaveBeenCalled();
});

test("saves personal edits before continuing compose and stays put when that save fails", async () => {
  const session = personalSession({ compose_id: "cmp_handoff_save" });
  const updated = { ...session, version: 2, subject: "继续写之前保存" };
  const updateHumanCompose = vi.fn().mockRejectedValueOnce(new Error("暂时无法保存")).mockResolvedValueOnce(updated);
  const register = vi.fn();
  const shellDecisions: boolean[] = [];
  const onOpenCompose = vi.fn(async () => {
    const guard = register.mock.calls.at(-1)?.[0] as () => Promise<boolean>;
    shellDecisions.push(await guard());
  });
  await mount(createApi({
    humanComposeSessions: vi.fn().mockResolvedValue({ items: [session], total: 1 }),
    updateHumanCompose,
  }), { onOpenCompose, onNavigationGuardChange: register });
  await act(async () => button("我写的")?.click());
  await act(async () => container?.querySelector<HTMLButtonElement>('[data-testid="mail-draft-personal-edit-btn"]')?.click());
  const input = container?.querySelector<HTMLInputElement>("#mail-draft-personal-subject");
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set?.call(input, updated.subject);
    input?.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => button("保存并继续撰写")?.click());
  expect(onOpenCompose).not.toHaveBeenCalled();
  expect(container?.querySelector<HTMLInputElement>("#mail-draft-personal-subject")?.value).toBe(updated.subject);
  expect(container?.textContent).toContain("保存草稿修改失败");
  await act(async () => button("保存并继续撰写")?.click());
  expect(updateHumanCompose).toHaveBeenLastCalledWith(session.compose_id, expect.objectContaining({ expected_version: 1, subject: updated.subject }));
  expect(onOpenCompose).toHaveBeenCalledWith(undefined, session.compose_id);
  expect(shellDecisions).toEqual([true]);
});

test("registers an app navigation guard that resolves only after the dirty-draft decision", async () => {
  const register = vi.fn();
  const api = createApi();
  await mount(api, { onNavigationGuardChange: register });
  const guard = register.mock.calls.at(-1)?.[0] as () => Promise<boolean>;
  expect(await guard()).toBe(true);
  await act(async () => button("编辑内容")?.click());
  const input = container?.querySelector<HTMLInputElement>("#mail-draft-subject");
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set?.call(input, "离开前尚未保存");
    input?.dispatchEvent(new Event("input", { bubbles: true }));
  });
  let firstDecision!: Promise<boolean>;
  await act(async () => { firstDecision = guard(); });
  await act(async () => button("继续编辑")?.click());
  expect(await firstDecision).toBe(false);
  expect(container?.querySelector<HTMLInputElement>("#mail-draft-subject")?.value).toBe("离开前尚未保存");
  let nextDecision!: Promise<boolean>;
  await act(async () => { nextDecision = guard(); });
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true }));
  });
  expect(api.sendMailDraft).not.toHaveBeenCalled();
  await act(async () => button("仍然离开")?.click());
  expect(await nextDecision).toBe(true);
});

test("warns before unloading an unsaved draft and does not claim a failed browser backup succeeded", async () => {
  const originalStorage = window.localStorage;
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      getItem: () => null,
      setItem: () => { throw new Error("quota exceeded"); },
      removeItem: () => {},
    },
  });
  try {
    await mount(createApi());
    const cleanUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(cleanUnload);
    expect(cleanUnload.defaultPrevented).toBe(false);
    await act(async () => button("编辑内容")?.click());
    const input = container?.querySelector<HTMLInputElement>("#mail-draft-subject");
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set?.call(input, "无法备份的修改");
      input?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container?.querySelector('[data-testid="mail-draft-dirty-status"]')?.textContent).toContain("请及时保存");
    const dirtyUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(dirtyUnload);
    expect(dirtyUnload.defaultPrevented).toBe(true);
  } finally {
    Object.defineProperty(window, "localStorage", { configurable: true, value: originalStorage });
  }
});

test("blocks row, filter and shell navigation while a personal save is in flight", async () => {
  const first = personalSession({ compose_id: "cmp_save_busy", subject: "保存中的草稿" });
  const second = personalSession({ compose_id: "cmp_other", subject: "另一封个人草稿" });
  const pending = deferred<HumanComposeSession>();
  const register = vi.fn();
  const updateHumanCompose = vi.fn().mockReturnValue(pending.promise);
  await mount(createApi({
    humanComposeSessions: vi.fn().mockResolvedValue({ items: [first, second], total: 2 }),
    updateHumanCompose,
  }), { onNavigationGuardChange: register });
  await act(async () => button("我写的")?.click());
  await act(async () => container?.querySelector<HTMLButtonElement>('[data-testid="mail-draft-personal-edit-btn"]')?.click());
  const input = container?.querySelector<HTMLInputElement>("#mail-draft-personal-subject");
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set?.call(input, "新内容保存中");
    input?.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => container?.querySelector<HTMLButtonElement>('form [type="submit"]')?.click());
  expect(updateHumanCompose).toHaveBeenCalledTimes(1);
  await act(async () => {
    button("待确认")?.click();
    container?.querySelectorAll<HTMLButtonElement>('[data-testid="mail-draft-personal-select"]')[1]?.click();
  });
  const guard = register.mock.calls.at(-1)?.[0] as () => Promise<boolean>;
  let allowed = true;
  await act(async () => { allowed = await guard(); });
  expect(allowed).toBe(false);
  expect(container?.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("我写的");
  expect(container?.querySelector<HTMLInputElement>("#mail-draft-personal-subject")?.value).toBe("新内容保存中");
  expect(container?.querySelector('[role="dialog"]')).toBeNull();
  await act(async () => pending.resolve({ ...first, version: 2, subject: "新内容保存中" }));
  await act(async () => container?.querySelectorAll<HTMLButtonElement>('[data-testid="mail-draft-personal-select"]')[1]?.click());
  expect(container?.querySelector('[data-testid="mail-draft-personal-detail"]')?.textContent).toContain("另一封个人草稿");
});

test("does not replace an internal navigation decision with a concurrent shell navigation", async () => {
  const register = vi.fn();
  await mount(createApi(), { onNavigationGuardChange: register });
  await act(async () => button("编辑内容")?.click());
  const input = container?.querySelector<HTMLInputElement>("#mail-draft-subject");
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set?.call(input, "等待离开决策");
    input?.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => button("我写的")?.click());
  const guard = register.mock.calls.at(-1)?.[0] as () => Promise<boolean>;
  expect(await guard()).toBe(false);
  await act(async () => button("仍然离开")?.click());
  expect(container?.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("我写的");
  expect(await guard()).toBe(true);
});

function draftLocation(overrides: Partial<MailDraftsNavigationState> = {}): MailDraftsNavigationState {
  return {
    filter: "awaiting", page: 1, limit: 30,
    selectedId: null, selectedPersonalId: null, activeTab: "review", approvalRequestId: null,
    ...overrides,
  };
}

async function remountDrafts(api: MailDraftsApi, state: MailDraftsNavigationState, onStateChange = vi.fn()) {
  await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  await mount(api, { initialState: state, onStateChange });
}

test("restores proposal filter, page, selection and audit tab through loading and remount", async () => {
  const entries = Array.from({ length: 25 }, (_, index) => draftWithStatus(
    `dr_return_${index + 1}`, "draft", `待办提案 ${index + 1}`,
    `2026-09-05T09:${String(index).padStart(2, "0")}:00+08:00`,
  ));
  const listing = deferred<{ data: MailDraftSummary[]; next_after: null }>();
  const snapshot = draftLocation({
    filter: "draft", page: 2, limit: 10,
    selectedId: "dr_return_12", activeTab: "audit",
  });
  const onStateChange = vi.fn();
  const api = createApi({
    mailDrafts: vi.fn().mockReturnValueOnce(listing.promise).mockResolvedValue({ data: entries.map(summary), next_after: null }),
    mailDraft: vi.fn().mockImplementation(async (id) => entries.find((entry) => entry.draft_id === id)),
  });
  await mount(api, { initialState: snapshot, onStateChange });
  expect(onStateChange.mock.calls.at(-1)?.[0]).toEqual(snapshot);
  expect(api.mailDraft).toHaveBeenCalledWith(snapshot.selectedId);
  await act(async () => listing.resolve({ data: entries.map(summary), next_after: null }));
  expect(container?.querySelector<HTMLInputElement>(".pagination-page-input")?.value).toBe("2");
  expect(container?.querySelector(".mail-draft-item.active")?.textContent).toContain("待办提案 12");
  expect(button("处理记录")?.className).toContain("active");
  expect(onStateChange.mock.calls.at(-1)?.[0]).toEqual(snapshot);

  await remountDrafts(api, onStateChange.mock.calls.at(-1)?.[0], onStateChange);
  expect(onStateChange.mock.calls.at(-1)?.[0]).toEqual(snapshot);
  expect(container?.querySelector<HTMLInputElement>(".pagination-page-input")?.value).toBe("2");
  expect(container?.querySelector(".mail-draft-item.active")?.textContent).toContain("待办提案 12");
});

test("retains a personal return location while its list loads and after opening compose", async () => {
  const sessions = Array.from({ length: 22 }, (_, index) => personalSession({
    compose_id: `cmp_return_${index + 1}`, subject: `续写邮件 ${index + 1}`,
  }));
  const listing = deferred<{ items: HumanComposeSession[]; total: number }>();
  const snapshot = draftLocation({
    filter: "personal", page: 2, limit: 10,
    selectedId: draft.draft_id, selectedPersonalId: "cmp_return_13",
  });
  const onStateChange = vi.fn();
  const onOpenCompose = vi.fn();
  const api = createApi({
    humanComposeSessions: vi.fn().mockReturnValueOnce(listing.promise).mockResolvedValue({ items: sessions, total: sessions.length }),
  });
  await mount(api, { initialState: snapshot, onStateChange, onOpenCompose });
  expect(onStateChange.mock.calls.at(-1)?.[0]).toEqual(snapshot);
  await act(async () => listing.resolve({ items: sessions, total: sessions.length }));
  expect(container?.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("我写的");
  expect(container?.querySelector<HTMLInputElement>(".pagination-page-input")?.value).toBe("2");
  expect(container?.querySelector('[data-testid="mail-draft-personal-detail"]')?.textContent).toContain("续写邮件 13");
  await act(async () => container?.querySelector<HTMLButtonElement>('[data-testid="mail-draft-personal-open-compose"]')?.click());
  expect(onOpenCompose).toHaveBeenCalledWith(undefined, "cmp_return_13");
  await remountDrafts(api, onStateChange.mock.calls.at(-1)?.[0], onStateChange);
  expect(onStateChange.mock.calls.at(-1)?.[0]).toEqual(snapshot);
  expect(container?.querySelector('[data-testid="mail-draft-personal-detail"]')?.textContent).toContain("续写邮件 13");
});

test("keeps the requested proposal selected when an approval deep link races a newer list item", async () => {
  const targeted = { ...draft, status: "awaiting_confirmation" as const };
  const newer = draftWithStatus("dr_newer", "awaiting_confirmation", "另一封更新提案", "2026-09-06T10:00:00+08:00");
  const listing = deferred<{ data: MailDraftSummary[]; next_after: null }>();
  const onStateChange = vi.fn();
  const api = createApprovalApi({
    mailDrafts: vi.fn().mockReturnValue(listing.promise),
    mailDraft: vi.fn().mockImplementation(async (id) => id === targeted.draft_id ? targeted : newer),
  });
  window.history.replaceState({}, "", `?mail_draft_id=${targeted.draft_id}&mail_approval_request_id=${APPROVAL_REQUEST_ID}`);
  try {
    await mount(api, { onStateChange });
    await act(async () => listing.resolve({ data: [summary(newer), summary(targeted)], next_after: null }));
    expect(api.mailDraft).toHaveBeenCalledTimes(1);
    expect(api.mailDraftApprovalRequest).toHaveBeenCalledWith(targeted.draft_id, APPROVAL_REQUEST_ID);
    expect(container?.querySelector(".mail-draft-item.active")?.textContent).toContain(revision.subject);
    expect(onStateChange.mock.calls.at(-1)?.[0]).toMatchObject({
      filter: "awaiting", selectedId: targeted.draft_id, approvalRequestId: APPROVAL_REQUEST_ID,
    });
    expect(api.approveMailDraftApprovalRequest).not.toHaveBeenCalled();
    expect(api.sendMailDraft).not.toHaveBeenCalled();
  } finally {
    window.history.replaceState({}, "", "/");
  }
});

test("a saved return location wins over an already consumed approval URL", async () => {
  window.history.replaceState({}, "", `?mail_draft_id=${draft.draft_id}&mail_approval_request_id=${APPROVAL_REQUEST_ID}`);
  try {
    const snapshot = draftLocation({ filter: "personal", selectedPersonalId: "cmp_return" });
    const api = createApprovalApi({ humanComposeSessions: vi.fn().mockResolvedValue({ items: [personalSession({ compose_id: "cmp_return" })], total: 1 }) });
    const onStateChange = vi.fn();
    await mount(api, { initialState: snapshot, onStateChange });
    expect(onStateChange.mock.calls.at(-1)?.[0]).toEqual(snapshot);
    expect(api.mailDraftApprovalRequest).not.toHaveBeenCalled();
    expect(container?.querySelector('[data-testid="mail-draft-personal-detail"]')).not.toBeNull();
  } finally {
    window.history.replaceState({}, "", "/");
  }
});

test("opens a completed proposal's approval locator read-only even if the request still says actionable", async () => {
  const completed = { ...draft, status: "sent_unverified" as const };
  const api = createApprovalApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(completed)], next_after: null }),
    mailDraft: vi.fn().mockResolvedValue(completed),
  });
  await mount(api, { initialState: draftLocation({ selectedId: completed.draft_id, approvalRequestId: APPROVAL_REQUEST_ID }) });
  expect(api.mailDraftApprovalRequest).toHaveBeenCalledWith(completed.draft_id, APPROVAL_REQUEST_ID);
  expect(container?.textContent).toContain("这封邮件已经处理过，这里只能查看当时的记录。");
  const approve = container?.querySelector<HTMLButtonElement>('[data-testid="mail-draft-agent-approval-approve"]');
  const reject = container?.querySelector<HTMLButtonElement>('[data-testid="mail-draft-agent-approval-reject"]');
  expect(approve?.disabled).toBe(true);
  expect(reject?.disabled).toBe(true);
  await act(async () => { approve?.click(); reject?.click(); });
  expect(api.approveMailDraftApprovalRequest).not.toHaveBeenCalled();
  expect(api.rejectMailDraftApprovalRequest).not.toHaveBeenCalled();
  expect(api.sendMailDraft).not.toHaveBeenCalled();
});

test("records the opened approval request and never carries it to another proposal", async () => {
  const first = { ...draft, status: "awaiting_confirmation" as const };
  const second = { ...secondDraft, status: "awaiting_confirmation" as const };
  const api = createApprovalApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(first), summary(second)], next_after: null }),
    mailDraft: vi.fn().mockImplementation(async (id) => id === first.draft_id ? first : second),
  });
  const onStateChange = vi.fn();
  await mount(api, { initialState: draftLocation({ selectedId: first.draft_id }), onStateChange });
  await act(async () => {
    container?.querySelector<HTMLButtonElement>("[data-testid='mail-draft-approval-toggle']")?.click();
    await Promise.resolve();
  });
  await act(async () => container?.querySelector<HTMLButtonElement>(`[data-testid="mail-draft-approval-open-${APPROVAL_REQUEST_ID}"]`)?.click());
  expect(onStateChange.mock.calls.at(-1)?.[0].approvalRequestId).toBe(APPROVAL_REQUEST_ID);
  await act(async () => draftItem(secondRevision.subject)?.click());
  expect(onStateChange.mock.calls.at(-1)?.[0]).toMatchObject({ selectedId: second.draft_id, approvalRequestId: null });
  expect(api.mailDraftApprovalRequest).not.toHaveBeenCalledWith(second.draft_id, APPROVAL_REQUEST_ID);
});

const handoffSource = {
  id: 101, subject: "原邮件", from_name: "发件人", from_addr: "sender@example.test",
  date: "2026-09-05T09:00:00+08:00", snippet: "原邮件内容", text_body: "原邮件内容",
};

function sourceDetail(overrides: Partial<MailDetailData> = {}): MailDetailData {
  return {
    email: { ...handoffSource, api_mid: replyRevision.reply_to_api_mid, message_id: replyRevision.reply_target_rfc_message_id },
    attachments: [],
    ...overrides,
  };
}

test.each(["reply", "threaded-forward"] as const)("preserves the exact original target when handing off an attachment-free %s proposal", async (mode) => {
  const proposal = { ...replyDraft, current_revision: { ...replyRevision, mode, attachments: [] } };
  const createHumanCompose = vi.fn().mockResolvedValue(personalSession({ compose_id: "cmp_threaded_copy" }));
  const loadMailDetail = vi.fn().mockResolvedValue(sourceDetail());
  const onOpenCompose = vi.fn();
  const onDashboardUpdate = vi.fn();
  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(proposal)], next_after: null }),
    mailDraft: vi.fn().mockResolvedValue(proposal),
    emailByMid: vi.fn().mockResolvedValue(handoffSource), createHumanCompose,
  });
  await mount(api, { onOpenCompose, onDashboardUpdate, loadMailDetail, initialState: draftLocation({ selectedId: proposal.draft_id }) });
  await act(async () => container?.querySelector<HTMLButtonElement>('[data-testid="mail-draft-handoff-compose"]')?.click());
  expect(loadMailDetail).toHaveBeenCalledWith(101, expect.any(AbortSignal));
  expect(createHumanCompose).toHaveBeenCalledWith({
    to: replyRevision.to, cc: replyRevision.cc, bcc: replyRevision.bcc,
    subject: replyRevision.subject, html_body: replyRevision.html_body,
    mode: mode === "reply" ? "reply" : "forward", source_email_id: 101,
  });
  expect(onOpenCompose).toHaveBeenCalledWith({ mode: mode === "reply" ? "reply" : "forward", sourceEmailId: 101 }, "cmp_threaded_copy");
  expect(onDashboardUpdate).toHaveBeenCalledTimes(1);
  expect(api.cancelMailDraft).not.toHaveBeenCalled();
  expect(api.sendMailDraft).not.toHaveBeenCalled();
});

test("explains why proposal attachments block handoff instead of silently omitting them", async () => {
  const createHumanCompose = vi.fn();
  const onOpenCompose = vi.fn();
  await mount(createApi({ createHumanCompose }), { onOpenCompose });
  const handoff = container?.querySelector<HTMLButtonElement>('[data-testid="mail-draft-handoff-compose"]');
  expect(handoff?.disabled).toBe(true);
  expect(container?.querySelector("#mail-draft-handoff-note")?.textContent).toContain("附件会保留");
  await act(async () => handoff?.click());
  expect(createHumanCompose).not.toHaveBeenCalled();
  expect(onOpenCompose).not.toHaveBeenCalled();
  expect(container?.textContent).toContain("计划.pdf");
});

test.each(["attachment", "unknown attachments", "different mid", "different RFC ID"])("blocks threaded handoff when source preflight finds %s", async (problem) => {
  const proposal = { ...replyDraft, current_revision: { ...replyRevision, attachments: [] } };
  const detail = sourceDetail();
  if (problem === "attachment") detail.email.has_attachment = true;
  if (problem === "unknown attachments") delete detail.attachments;
  if (problem === "different mid") detail.email.api_mid = "another_api_mid";
  if (problem === "different RFC ID") detail.email.message_id = "<another@example.test>";
  const createHumanCompose = vi.fn();
  const onOpenCompose = vi.fn();
  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(proposal)], next_after: null }),
    mailDraft: vi.fn().mockResolvedValue(proposal), emailByMid: vi.fn().mockResolvedValue(handoffSource), createHumanCompose,
  });
  await mount(api, { onOpenCompose, loadMailDetail: vi.fn().mockResolvedValue(detail), initialState: draftLocation({ selectedId: proposal.draft_id }) });
  await act(async () => container?.querySelector<HTMLButtonElement>('[data-testid="mail-draft-handoff-compose"]')?.click());
  expect(createHumanCompose).not.toHaveBeenCalled();
  expect(onOpenCompose).not.toHaveBeenCalled();
  expect(container?.textContent).toContain(problem.includes("different") ? "回复对象不一致" : "暂时无法复制");
  expect(api.cancelMailDraft).not.toHaveBeenCalled();
});

test.each([
  { name: "active", change: {}, blocks: true },
  { name: "expired", change: { expired: true }, blocks: false },
  { name: "superseded", change: { binding_current: false }, blocks: false },
  { name: "consumed", change: { consumed_delivery_id: "delivery_already_used" }, blocks: false },
])("$name Agent approval controls handoff without revoking it automatically", async ({ change, blocks }) => {
  const proposal = { ...draft, current_revision: { ...revision, attachments: [] } };
  const createHumanCompose = vi.fn().mockResolvedValue(personalSession());
  const onOpenCompose = vi.fn();
  const api = createApi({
    mailDraft: vi.fn().mockResolvedValue(proposal), createHumanCompose,
    mailDraftApprovalRequests: vi.fn().mockResolvedValue({ data: [approvalSummary({ status: "approved", actionable: false, ...change })] }),
    revokeMailDraftApprovals: vi.fn(),
  });
  await mount(api, { onOpenCompose });
  await act(async () => container?.querySelector<HTMLButtonElement>('[data-testid="mail-draft-handoff-compose"]')?.click());
  expect(createHumanCompose).toHaveBeenCalledTimes(blocks ? 0 : 1);
  expect(onOpenCompose).toHaveBeenCalledTimes(blocks ? 0 : 1);
  expect(api.revokeMailDraftApprovals).not.toHaveBeenCalled();
  if (blocks) expect(container?.textContent).toContain("请先收回同意");
});

test("keeps handoff on the proposal when checking Agent approvals fails", async () => {
  const createHumanCompose = vi.fn();
  const onOpenCompose = vi.fn();
  await mount(createApi({
    mailDraft: vi.fn().mockResolvedValue({ ...draft, current_revision: { ...revision, attachments: [] } }),
    createHumanCompose, mailDraftApprovalRequests: vi.fn().mockRejectedValue(new Error("offline")),
  }), { onOpenCompose });
  await act(async () => container?.querySelector<HTMLButtonElement>('[data-testid="mail-draft-handoff-compose"]')?.click());
  expect(container?.textContent).toContain("暂时无法检查发送同意状态");
  expect(createHumanCompose).not.toHaveBeenCalled();
  expect(onOpenCompose).not.toHaveBeenCalled();
});

test("unlocks the shell guard only after a handoff create has finished", async () => {
  const pending = deferred<HumanComposeSession>();
  const register = vi.fn();
  let allowedAtHandoff: boolean | undefined;
  const onOpenCompose = vi.fn(async () => {
    const guard = register.mock.calls.at(-1)?.[0] as () => Promise<boolean>;
    allowedAtHandoff = await guard();
  });
  const api = createApi({
    mailDraft: vi.fn().mockResolvedValue({ ...draft, current_revision: { ...revision, attachments: [] } }),
    createHumanCompose: vi.fn().mockReturnValue(pending.promise),
  });
  await mount(api, { onOpenCompose, onNavigationGuardChange: register });
  expect(container?.querySelector("#mail-draft-handoff-note")?.textContent).toContain("原邮件和同意记录仍保留");
  await act(async () => container?.querySelector<HTMLButtonElement>('[data-testid="mail-draft-handoff-compose"]')?.click());
  const guard = register.mock.calls.at(-1)?.[0] as () => Promise<boolean>;
  let allowedDuringCreate = true;
  await act(async () => { allowedDuringCreate = await guard(); });
  expect(allowedDuringCreate).toBe(false);
  expect(onOpenCompose).not.toHaveBeenCalled();
  await act(async () => pending.resolve(personalSession({ compose_id: "cmp_ready" })));
  expect(allowedAtHandoff).toBe(true);
  expect(onOpenCompose).toHaveBeenCalledWith({ mode: "new" }, "cmp_ready");
});

test("shows a failed approval locator even when the proposal has no listed requests", async () => {
  const api = createApprovalApi({
    mailDraft: vi.fn().mockResolvedValue({ ...draft, status: "awaiting_confirmation" }),
    mailDraftApprovalRequests: vi.fn().mockResolvedValue({ data: [] }),
    mailDraftApprovalRequest: vi.fn().mockRejectedValue(new Error("审批链接已失效，请重新打开最新请求")),
  });
  await mount(api, { initialState: draftLocation({ selectedId: draft.draft_id, approvalRequestId: APPROVAL_REQUEST_ID }) });
  expect(container?.textContent).toContain("无法加载这条发送请求。");
  expect(api.approveMailDraftApprovalRequest).not.toHaveBeenCalled();
  expect(api.sendMailDraft).not.toHaveBeenCalled();
});

test("blocks panel and shell navigation while an Agent approval is being recorded", async () => {
  const pending = deferred<Awaited<ReturnType<NonNullable<MailDraftsApi["approveMailDraftApprovalRequest"]>>>>();
  const register = vi.fn();
  const onOpenCompose = vi.fn();
  const api = createApprovalApi({
    mailDraft: vi.fn().mockResolvedValue({ ...draft, status: "awaiting_confirmation", current_revision: { ...revision, attachments: [] } }),
    approveMailDraftApprovalRequest: vi.fn().mockReturnValue(pending.promise),
    createHumanCompose: vi.fn(),
  });
  await mount(api, {
    initialState: draftLocation({ selectedId: draft.draft_id, approvalRequestId: APPROVAL_REQUEST_ID }),
    onOpenCompose, onNavigationGuardChange: register,
  });
  await act(async () => container?.querySelector<HTMLButtonElement>('[data-testid="mail-draft-agent-approval-approve"]')?.click());
  expect(api.approveMailDraftApprovalRequest).toHaveBeenCalledTimes(1);
  expect(container?.querySelector<HTMLButtonElement>('[data-testid="mail-draft-handoff-compose"]')?.disabled).toBe(true);
  expect(button("处理记录")?.disabled).toBe(true);
  await act(async () => button("我写的")?.click());
  expect(container?.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("待确认");
  const guard = register.mock.calls.at(-1)?.[0] as () => Promise<boolean>;
  let allowed = true;
  await act(async () => { allowed = await guard(); });
  expect(allowed).toBe(false);
  expect(onOpenCompose).not.toHaveBeenCalled();
  await act(async () => pending.resolve({ ...approvalRequest({ status: "approved", actionable: false }), sent: false }));
  expect(await guard()).toBe(true);
  expect(api.sendMailDraft).not.toHaveBeenCalled();
});

test("preserves a sent-unverified proposal for read-only reconciliation instead of offering Delete", async () => {
  const uncertain = { ...draft, status: "sent_unverified" as const };
  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(uncertain)], next_after: null }),
    mailDraft: vi.fn().mockResolvedValue(uncertain), createHumanCompose: vi.fn(),
  });
  await mount(api, { initialState: draftLocation({ filter: "done", selectedId: uncertain.draft_id }), onOpenCompose: vi.fn() });
  expect(container?.querySelector('[data-testid="mail-draft-cancel"]')).toBeNull();
  expect(container?.querySelector('[data-testid="mail-draft-handoff-compose"]')).toBeNull();
  expect(button("编辑内容")).toBeUndefined();
  expect(container?.textContent).toContain("这封邮件已经发出，只差最后确认");
  expect(api.cancelMailDraft).not.toHaveBeenCalled();
  expect(api.sendMailDraft).not.toHaveBeenCalled();
});

test.each(["handoff-first", "approval-first"])("serializes same-tick %s and keeps Agent approval locked throughout a delayed create", async (order) => {
  const createPending = deferred<HumanComposeSession>();
  const approvalPending = deferred<Awaited<ReturnType<NonNullable<MailDraftsApi["approveMailDraftApprovalRequest"]>>>>();
  const register = vi.fn();
  const onOpenCompose = vi.fn();
  const api = createApprovalApi({
    mailDraft: vi.fn().mockResolvedValue({ ...draft, status: "awaiting_confirmation", current_revision: { ...revision, attachments: [] } }),
    createHumanCompose: vi.fn().mockReturnValue(createPending.promise),
    approveMailDraftApprovalRequest: vi.fn().mockReturnValue(approvalPending.promise),
  });
  await mount(api, {
    initialState: draftLocation({ selectedId: draft.draft_id, approvalRequestId: APPROVAL_REQUEST_ID }),
    onOpenCompose, onNavigationGuardChange: register,
  });
  const handoff = container?.querySelector<HTMLButtonElement>('[data-testid="mail-draft-handoff-compose"]');
  const approve = container?.querySelector<HTMLButtonElement>('[data-testid="mail-draft-agent-approval-approve"]');
  await act(async () => {
    // Both events run before React commits disabled attributes. The shared ref must decide ownership.
    if (order === "handoff-first") { handoff?.click(); approve?.click(); }
    else { approve?.click(); handoff?.click(); }
  });
  const guard = register.mock.calls.at(-1)?.[0] as () => Promise<boolean>;
  let allowed = true;
  await act(async () => { allowed = await guard(); });
  expect(allowed).toBe(false);
  expect(approve?.disabled).toBe(true);
  expect(handoff?.disabled).toBe(true);
  if (order === "handoff-first") {
    expect(api.createHumanCompose).toHaveBeenCalledTimes(1);
    expect(api.approveMailDraftApprovalRequest).not.toHaveBeenCalled();
    await act(async () => approve?.click());
    expect(api.approveMailDraftApprovalRequest).not.toHaveBeenCalled();
    await act(async () => createPending.resolve(personalSession({ compose_id: "cmp_serialized" })));
    expect(onOpenCompose).toHaveBeenCalledWith({ mode: "new" }, "cmp_serialized");
  } else {
    expect(api.approveMailDraftApprovalRequest).toHaveBeenCalledTimes(1);
    expect(api.createHumanCompose).not.toHaveBeenCalled();
    await act(async () => approvalPending.resolve({ ...approvalRequest({ status: "approved", actionable: false }), sent: false }));
    expect(onOpenCompose).not.toHaveBeenCalled();
  }
  expect(await guard()).toBe(true);
  expect(api.revokeMailDraftApprovals).not.toHaveBeenCalled();
});

test.each(["added attachment", "missing attachment information"])("withdraws only the newly created copy when handoff returns %s after an empty source preflight", async (change) => {
  const proposal = { ...replyDraft, current_revision: { ...replyRevision, attachments: [] } };
  const created = personalSession({ compose_id: "cmp_changed_attachments", version: 7 });
  if (change === "added attachment") created.attachments = [{
    attachment_id: "attachment_arrived", filename: "新同步附件.pdf", media_type: "application/pdf",
    size: 128, content_hash: "hash_attachment", status: "staged", created_at: created.created_at,
  }];
  else delete (created as Partial<HumanComposeSession>).attachments;
  const onOpenCompose = vi.fn();
  const onDashboardUpdate = vi.fn();
  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(proposal)], next_after: null }),
    mailDraft: vi.fn().mockResolvedValue(proposal), emailByMid: vi.fn().mockResolvedValue(handoffSource),
    createHumanCompose: vi.fn().mockResolvedValue(created),
    discardHumanCompose: vi.fn().mockResolvedValue({ ...created, status: "discarded" }),
  });
  await mount(api, {
    initialState: draftLocation({ selectedId: proposal.draft_id }), onOpenCompose, onDashboardUpdate,
    loadMailDetail: vi.fn().mockResolvedValue(sourceDetail()),
  });
  await act(async () => container?.querySelector<HTMLButtonElement>('[data-testid="mail-draft-handoff-compose"]')?.click());
  expect(api.createHumanCompose).toHaveBeenCalledTimes(1);
  expect(api.discardHumanCompose).toHaveBeenCalledExactlyOnceWith("cmp_changed_attachments", 7);
  expect(onOpenCompose).not.toHaveBeenCalled();
  expect(onDashboardUpdate).toHaveBeenCalledTimes(1);
  expect(container?.textContent).toContain("副本已撤回");
  expect(api.cancelMailDraft).not.toHaveBeenCalled();
});

test("leaves a changed copy for inspection when version-protected handoff cleanup fails, without retrying", async () => {
  const proposal = { ...replyDraft, current_revision: { ...replyRevision, attachments: [] } };
  const created = personalSession({
    compose_id: "cmp_changed_elsewhere", version: 3,
    attachments: [{ attachment_id: "arrival", filename: "新附件.txt", media_type: "text/plain", size: 12, content_hash: "hash_arrival", status: "staged", created_at: "2026-09-05T09:00:00+08:00" }],
  });
  const onOpenCompose = vi.fn();
  const onDashboardUpdate = vi.fn();
  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(proposal)], next_after: null }),
    mailDraft: vi.fn().mockResolvedValue(proposal), emailByMid: vi.fn().mockResolvedValue(handoffSource),
    createHumanCompose: vi.fn().mockResolvedValue(created),
    discardHumanCompose: vi.fn().mockRejectedValue(new WorkspaceApiError("COMPOSE_VERSION_CONFLICT", "changed", 409, null, false)),
  });
  await mount(api, {
    initialState: draftLocation({ selectedId: proposal.draft_id }), onOpenCompose, onDashboardUpdate,
    loadMailDetail: vi.fn().mockResolvedValue(sourceDetail()),
  });
  await act(async () => container?.querySelector<HTMLButtonElement>('[data-testid="mail-draft-handoff-compose"]')?.click());
  expect(api.discardHumanCompose).toHaveBeenCalledExactlyOnceWith("cmp_changed_elsewhere", 3);
  expect(onOpenCompose).not.toHaveBeenCalled();
  expect(onDashboardUpdate).toHaveBeenCalledTimes(1);
  expect(container?.textContent).toContain("副本已创建但未打开，请到「我写的」里查看");
  expect(api.cancelMailDraft).not.toHaveBeenCalled();
  expect(api.reviseMailDraft).not.toHaveBeenCalled();
});

test("keeps a failed approval locator visible after a late empty list and offers an explicit retry", async () => {
  const list = deferred<{ data: MailDraftApprovalSummary[] }>();
  const api = createApprovalApi({
    mailDraft: vi.fn().mockResolvedValue({ ...draft, status: "awaiting_confirmation" }),
    mailDraftApprovalRequests: vi.fn().mockReturnValue(list.promise),
    mailDraftApprovalRequest: vi.fn().mockRejectedValueOnce(new Error("request unavailable")).mockResolvedValueOnce(approvalRequest()),
  });
  await mount(api, { initialState: draftLocation({ selectedId: draft.draft_id, approvalRequestId: APPROVAL_REQUEST_ID }) });
  expect(api.mailDraftApprovalRequest).toHaveBeenCalledTimes(1);
  await act(async () => list.resolve({ data: [] }));
  expect(container?.textContent).toContain("无法加载这条发送请求。");
  expect(button("重新加载这条请求")).toBeDefined();
  await act(async () => button("重新加载这条请求")?.click());
  expect(api.mailDraftApprovalRequest).toHaveBeenCalledTimes(2);
  expect(api.mailDraftApprovalRequest).toHaveBeenLastCalledWith(draft.draft_id, APPROVAL_REQUEST_ID);
  expect(container?.textContent).not.toContain("无法加载这条发送请求。");
  expect(container?.querySelector('[data-testid="mail-draft-approval-detail"]')).not.toBeNull();
  expect(api.approveMailDraftApprovalRequest).not.toHaveBeenCalled();
  expect(api.sendMailDraft).not.toHaveBeenCalled();
});

test.each(["sent", "sent_unverified", "revision"] as const)("refreshes and stops handoff when the proposal changed to %s after opening", async (change) => {
  const displayed: MailDraft = { ...draft, status: "awaiting_confirmation", current_revision: { ...revision, attachments: [] } };
  const latest: MailDraft = change === "revision"
    ? { ...displayed, current_revision_id: "dv_newest", current_revision: { ...revision, revision_id: "dv_newest", revision_no: 2, content_hash: "hash_newest", subject: "外部更新后的主题", attachments: [] } }
    : { ...displayed, status: change, sent_api_mid: "mid_already_delivered" };
  const createHumanCompose = vi.fn();
  const onOpenCompose = vi.fn();
  const onDashboardUpdate = vi.fn();
  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValueOnce({ data: [summary(displayed)], next_after: null }).mockResolvedValue({ data: [summary(latest)], next_after: null }),
    mailDraft: vi.fn().mockResolvedValueOnce(displayed).mockResolvedValue(latest),
    mailDraftApprovalRequests: vi.fn().mockResolvedValue({ data: [approvalSummary({ status: "consumed", consumed_delivery_id: "delivery_from_other_session", actionable: false })] }),
    createHumanCompose,
  });
  await mount(api, { initialState: draftLocation({ selectedId: displayed.draft_id }), onOpenCompose, onDashboardUpdate });
  await act(async () => container?.querySelector<HTMLButtonElement>('[data-testid="mail-draft-handoff-compose"]')?.click());
  expect(api.mailDraft).toHaveBeenCalledTimes(2);
  expect(createHumanCompose).not.toHaveBeenCalled();
  expect(onOpenCompose).not.toHaveBeenCalled();
  expect(api.cancelMailDraft).not.toHaveBeenCalled();
  expect(api.reviseMailDraft).not.toHaveBeenCalled();
  expect(onDashboardUpdate).toHaveBeenCalledTimes(1);
  expect(container?.textContent).toContain(change === "revision" ? "邮件内容有了新修改，已为你刷新" : "这封邮件的状态有变化，暂时不能复制到写信页");
  if (change === "revision") expect(container?.textContent).toContain("外部更新后的主题");
  else expect(container?.querySelector('[data-testid="mail-draft-handoff-compose"]')).toBeNull();
});

test("streamlines drafts chrome with tab counts, non-duplicated actions, and clean metadata hiding", async () => {
  const cleanDraft: MailDraft = {
    ...draftWithStatus("dr_clean", "awaiting_confirmation", "简洁审校测试", "2026-09-08T10:00:00+08:00"),
    current_revision: {
      ...revision,
      draft_id: "dr_clean",
      subject: "简洁审校测试",
      to: ["alice@example.com"],
      cc: [],
      bcc: [],
      attachments: [],
    },
  };
  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(cleanDraft)], next_after: null }),
    mailDraft: vi.fn().mockResolvedValue(cleanDraft),
    humanComposeSessions: vi.fn().mockResolvedValue({ schema_version: 1, items: [personalSession()], total: 1, next: null }),
    createHumanCompose: vi.fn().mockResolvedValue(personalSession()),
  });

  await mount(api, { onOpenCompose: vi.fn() });

  // Filter tabs expose live counts via data-count and aria-label without polluting textContent
  const awaitingTab = container?.querySelector<HTMLButtonElement>("#mail-drafts-tab-awaiting");
  const personalTab = container?.querySelector<HTMLButtonElement>("#mail-drafts-tab-personal");
  expect(awaitingTab?.getAttribute("data-count")).toBe("1");
  expect(awaitingTab?.getAttribute("aria-label")).toBe("待确认（1 封）");
  expect(personalTab?.getAttribute("data-count")).toBe("1");
  expect(container?.querySelector("#mail-drafts-scope")).toBeNull();

  // Redundant callout banners and empty sections are removed
  expect(container?.querySelector(".mail-draft-approval-needed-banner")).toBeNull();
  const handoffNote = container?.querySelector("#mail-draft-handoff-note");
  expect(handoffNote?.className).toBe("mail-draft-handoff-note");
  expect(handoffNote?.className).not.toContain("sr-only");
  expect(container?.querySelector("#mail-draft-attachments-title")).toBeNull();
  expect(container?.querySelector(".mail-draft-recipients-card")?.textContent).not.toContain("抄送");
  expect(container?.querySelector(".mail-draft-recipients-card")?.textContent).not.toContain("密送");

  // Single source of truth: management actions live in toolbar, primary release CTA lives in dock
  const dock = container?.querySelector("[data-testid='mail-draft-action-dock']");
  expect(dock?.textContent).toContain("准备发送");
  expect(dock?.textContent).not.toContain("转入写信台");
  expect(dock?.textContent).not.toContain("编辑草稿");
  expect(container?.querySelectorAll('[data-testid="mail-draft-handoff-compose"]').length).toBe(1);

  // Personal draft detail also avoids duplicating 编辑草稿 / 继续撰写 across toolbar and dock
  await act(async () => {
    personalTab?.click();
    await Promise.resolve();
  });
  expect(container?.querySelector("#mail-drafts-scope")?.textContent).toContain("最近 50 封");
  const personalDetail = container?.querySelector("[data-testid='mail-draft-personal-detail']");
  const personalToolbar = personalDetail?.querySelector(".mail-draft-detail-toolbar");
  const personalDock = personalDetail?.querySelector(".mail-draft-action-dock");
  expect(personalToolbar?.textContent).toContain("编辑草稿");
  expect(personalToolbar?.textContent).not.toContain("继续撰写");
  expect(personalDock?.textContent).toContain("继续撰写");
  expect(personalDock?.textContent).not.toContain("编辑草稿");
});


test("prioritizes sent_unverified in done filter and resolves it via read-only verify action", async () => {
  const olderUnverified = summary({
    ...draftWithStatus("dr_unv", "sent_unverified", "待复核周报", "2026-12-11T10:00:00+08:00"),
    sent_api_mid: "mid_unv_1",
    sent_rfc_message_id: "<unv@example.com>",
    last_error_code: "COREMAIL_READ_FAILED",
  });
  const newerSent = summary({
    ...draftWithStatus("dr_sent_new", "sent", "更晚的已发送邮件", "2026-12-11T11:00:00+08:00"),
    sent_api_mid: "mid_sent_2",
    sent_rfc_message_id: "<sent2@example.com>",
  });
  const unverifiedDetail = {
    ...draftWithStatus("dr_unv", "sent_unverified", "待复核周报", "2026-12-11T10:00:00+08:00"),
    sent_api_mid: "mid_unv_1",
    sent_rfc_message_id: "<unv@example.com>",
    last_error_code: "COREMAIL_READ_FAILED",
  };
  const verifyMailDraft = vi.fn().mockResolvedValue({
    ...delivery("sent"),
    draft_id: "dr_unv",
    revision_id: unverifiedDetail.current_revision_id,
    sent_api_mid: "mid_unv_1",
    sent_rfc_message_id: "<unv@example.com>",
  });
  const onDashboardUpdate = vi.fn();

  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [newerSent, olderUnverified], next_after: null }),
    mailDraft: vi.fn().mockImplementation(async (id: string) =>
      id === "dr_unv" ? unverifiedDetail : draftWithStatus("dr_sent_new", "sent", "更晚的已发送邮件", "2026-12-11T11:00:00+08:00")
    ),
    verifyMailDraft,
  });

  await mount(api, { onDashboardUpdate });

  await act(async () => {
    button("已发送")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  // Even though newerSent has a later timestamp, sent_unverified is sorted first
  const listItems = Array.from(container?.querySelectorAll("[data-testid=mail-draft-select]") || []);
  expect(listItems.length).toBe(2);
  expect(listItems[0]?.textContent).toContain("待复核周报");

  await act(async () => {
    (listItems[0] as HTMLElement)?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container?.querySelector(".mail-draft-detail .mail-draft-subject-title")?.textContent).toContain("待复核周报");
  expect(container?.querySelector("[data-testid=mail-draft-review-verify-btn]")).not.toBeNull();
  const verifyBtn = container?.querySelector("[data-testid=mail-draft-verify-btn]") as HTMLButtonElement | null;
  expect(verifyBtn).not.toBeNull();
  expect(verifyBtn?.textContent).toContain("再检查一次");

  await act(async () => {
    verifyBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(verifyMailDraft).toHaveBeenCalledWith("dr_unv");
  expect(onDashboardUpdate).toHaveBeenCalled();
  expect(container?.textContent).toContain("检查完成：邮件已发出并核对无误。");
  expect(container?.querySelector("[data-testid=mail-draft-verify-btn]")).toBeNull();
});

test("allows manual resolution when read-only verification cannot settle sent_unverified", async () => {
  const unverifiedItem = summary({
    ...draftWithStatus("dr_unv_manual", "sent_unverified", "无法自动核验的周报", "2026-12-11T10:00:00+08:00"),
    sent_api_mid: null,
    sent_rfc_message_id: null,
  });
  const unverifiedDetail = {
    ...draftWithStatus("dr_unv_manual", "sent_unverified", "无法自动核验的周报", "2026-12-11T10:00:00+08:00"),
    sent_api_mid: null,
    sent_rfc_message_id: null,
  };
  const verifyMailDraft = vi.fn().mockResolvedValue({
    ...delivery("sent_unverified"),
    draft_id: "dr_unv_manual",
    revision_id: unverifiedDetail.current_revision_id,
    verification: { ok: false, attempts: 0, failures: ["server_identifier_missing"] },
  });
  const resolveUnverifiedMailDraft = vi.fn().mockResolvedValue({
    ...delivery("sent"),
    draft_id: "dr_unv_manual",
    revision_id: unverifiedDetail.current_revision_id,
    sent_api_mid: null,
    sent_rfc_message_id: null,
  });
  const onDashboardUpdate = vi.fn();

  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [unverifiedItem], next_after: null }),
    mailDraft: vi.fn().mockResolvedValue(unverifiedDetail),
    verifyMailDraft,
    resolveUnverifiedMailDraft,
  });

  await mount(api, { onDashboardUpdate });

  await act(async () => {
    button("已发送")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  const item = container?.querySelector("[data-testid=mail-draft-select]") as HTMLElement | null;
  await act(async () => {
    item?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  const verifyBtn = container?.querySelector("[data-testid=mail-draft-review-verify-btn]") as HTMLButtonElement | null;
  await act(async () => {
    verifyBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container?.textContent).toContain("这封邮件缺少发送回执信息");

  const resolveSentBtn = container?.querySelector("[data-testid=mail-draft-resolve-sent-btn]") as HTMLButtonElement | null;
  expect(resolveSentBtn).not.toBeNull();
  await act(async () => {
    resolveSentBtn?.click();
    await Promise.resolve();
  });

  const confirmBtn = container?.querySelector("[data-testid=mail-draft-resolve-confirm-btn]") as HTMLButtonElement | null;
  expect(confirmBtn).not.toBeNull();
  await act(async () => {
    confirmBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(resolveUnverifiedMailDraft).toHaveBeenCalledWith("dr_unv_manual", "confirm_sent");
  expect(onDashboardUpdate).toHaveBeenCalled();
  expect(container?.textContent).toContain("已标记为「已发送」。");
});



test("keeps reply original email collapsed by default and renders ContactHeader-style clickable recipient pills", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });

  const uxReplyDraft: MailDraft = {
    ...replyDraft,
    draft_id: "md_reply_ux",
    status: "sent",
    current_revision: {
      ...replyRevision,
      revision_id: "dv_reply_ux",
      to: ["alice@example.com"],
      cc: ["张三 <zhangsan@example.com>", "bob@example.com"],
      subject: "Re: 意见征集反馈",
    },
  };
  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(uxReplyDraft)], next_after: null }),
    mailDraft: vi.fn().mockResolvedValue(uxReplyDraft),
    emailByMid: vi.fn().mockResolvedValue({
      id: 501,
      from_name: "Alice",
      from_addr: "alice@example.com",
      subject: "意见征集通知",
      date: "2026-12-10T16:17:00+08:00",
      snippet: "原邮件摘要",
      text_body: "原邮件正文内容",
    }),
  });

  await mount(api);
  await act(async () => {
    button("已发送")?.click();
    await Promise.resolve();
    draftItem("Re: 意见征集反馈")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  // 1. Original reply email card is collapsed by default
  const anchor = container?.querySelector("details.mail-draft-thread-anchor") as HTMLDetailsElement | null;
  expect(anchor).not.toBeNull();
  expect(anchor?.open).toBe(false);
  expect(anchor?.querySelector("[data-testid='mail-draft-original-email-card']")?.textContent).toContain("原邮件正文内容");

  // 2. Recipient badges & clickable contact pills match Inbox/Sent ContactHeader
  const toBadge = container?.querySelector(".mail-draft-recipient-badge--to");
  const ccBadge = container?.querySelector(".mail-draft-recipient-badge--cc");
  expect(toBadge?.textContent).toContain("收件人 (1 人)");
  expect(ccBadge?.textContent).toContain("抄送 (2 人)");

  const contactChips = Array.from(container?.querySelectorAll<HTMLButtonElement>(".mail-draft-chip--contact") ?? []);
  expect(contactChips.length).toBe(3);
  expect(contactChips[0].querySelector(".mail-draft-chip__avatar")?.textContent).toBe("A");
  expect(contactChips[0].querySelector(".mail-draft-chip__name")?.textContent).toBe("alice");
  expect(contactChips[0].querySelector(".mail-draft-chip__email")?.textContent).toBe("<alice@example.com>");
  expect(contactChips[1].querySelector(".mail-draft-chip__avatar")?.textContent).toBe("张");
  expect(contactChips[1].querySelector(".mail-draft-chip__name")?.textContent).toBe("张三");

  await act(async () => {
    contactChips[1].click();
    await Promise.resolve();
  });
  expect(writeText).toHaveBeenCalledWith("zhangsan@example.com");
  expect(contactChips[1].textContent).toContain("已复制");
});

test("keeps all non-body sections collapsed by default while keeping body visible across formal detail, agent approval, preview, delivery, and audit views", async () => {
  const api = createApprovalApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(awaitingApprovalDraft)], next_after: null }),
    mailDraft: vi.fn().mockResolvedValue(awaitingApprovalDraft),
    mailDraftEvents: vi.fn().mockResolvedValue({
      data: [
        {
          event_id: "evt_hist",
          draft_id: awaitingApprovalDraft.draft_id,
          revision_id: "dv_hist",
          event_type: "draft_created",
          actor: "agent:mcp",
          payload_hash: "ph_hist",
          created_at: "2026-09-05T08:30:00+08:00",
        },
      ],
    }),
    mailDraftRevision: vi.fn().mockResolvedValue({
      ...revision,
      revision_id: "dv_hist",
      revision_no: 0,
      subject: "历史修订标题",
      html_body: "<p>历史修订正文</p>",
    }),
  });
  await mount(api);

  // 1. Review view: critical HITL disclosures (recipients, attachments) default open; menus & technical details stay collapsed
  const recipientsCard = container?.querySelector<HTMLDetailsElement>(".mail-draft-recipients-card");
  expect(recipientsCard?.open).toBe(true);
  expect(recipientsCard?.textContent).toContain("alice@example.com");
  const bodyIframe = container?.querySelector<HTMLIFrameElement>("iframe[title='草稿正文预览']");
  expect(bodyIframe).not.toBeNull();
  expect(bodyIframe?.closest("details")).toBeNull();
  expect(container?.querySelector("#mail-draft-attachments-title")?.closest("details")?.open).toBe(true);
  for (const el of Array.from(container?.querySelectorAll<HTMLDetailsElement>(".mail-draft-more, .mail-draft-tech-details") ?? [])) {
    expect(el.open).toBe(false);
  }

  // 2. No persistent HITL focus banner above draft body; approval card stays collapsed until toggled
  expect(container?.querySelector(".mail-draft-focus-card")).toBeNull();
  expect(container?.querySelector(".mail-draft-stepper")).toBeNull();
  expect(container?.querySelector("[data-testid='mail-draft-agent-approval']")).toBeNull();

  // 3. Toggle approval panel and open Agent approval request: technical details stay collapsed, body iframe stays outside <details>
  await act(async () => {
    container?.querySelector<HTMLButtonElement>("[data-testid='mail-draft-approval-toggle']")?.click();
    await Promise.resolve();
  });
  await act(async () => {
    container?.querySelector<HTMLButtonElement>(`[data-testid='mail-draft-approval-open-${APPROVAL_REQUEST_ID}']`)?.click();
    await Promise.resolve();
  });
  const approvalDetail = container?.querySelector("[data-testid='mail-draft-approval-detail']");
  expect(approvalDetail).not.toBeNull();
  expect(approvalDetail?.textContent).toContain("这次请求针对的内容");
  for (const el of Array.from(approvalDetail?.querySelectorAll<HTMLDetailsElement>("details") ?? [])) {
    expect(el.open).toBe(false);
  }
  expect(container?.querySelector("iframe[title='草稿正文预览']")?.closest("details")).toBeNull();

  // 4. Step-2 confirmation happens cleanly in the bottom dock; post-send receipt still renders in focus card
  await act(async () => {
    button("准备发送")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container?.querySelector(".mail-draft-focus-card--confirm")).toBeNull();
  expect(container?.querySelector("[data-testid='mail-draft-action-dock']")?.textContent).toContain("确认发送");
  expect(container?.querySelector(".mail-draft-preview")).toBeNull();

  await act(async () => {
    button("确认发送")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container?.querySelector(".mail-draft-focus-card--success")).not.toBeNull();
  expect(container?.querySelector(".mail-draft-delivery-result")).toBeNull();

  // 5. Audit tab revision snapshot: metadata collapsed by default, snapshot body iframe stays visible
  await act(async () => {
    button("处理记录")?.click();
    await Promise.resolve();
  });
  await act(async () => {
    container?.querySelector<HTMLButtonElement>("[data-testid='mail-draft-view-revision-dv_hist']")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  const snapshot = container?.querySelector("[data-testid='mail-draft-revision-snapshot']");
  expect(snapshot).not.toBeNull();
  for (const el of Array.from(snapshot?.querySelectorAll<HTMLDetailsElement>("details") ?? [])) {
    expect(el.open).toBe(false);
  }
  expect(snapshot?.querySelector("iframe[title='以前版本的正文']")?.closest("details")).toBeNull();
});

test("keeps non-body sections collapsed by default in formal editor, personal detail, and personal editor, while allowing submit with noValidate", async () => {
  const personalDraft = mockPersonalDraft("cmp_collapse_1", "个人折叠测试", "个人正文内容");
  const updateHumanCompose = vi.fn().mockResolvedValue({ ...personalDraft, version: 2 });
  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(replyDraft)], next_after: null }),
    mailDraft: vi.fn().mockResolvedValue(replyDraft),
    humanComposeSessions: vi.fn().mockResolvedValue({ items: [personalDraft], total: 1 }),
    updateHumanCompose,
  });
  await mount(api);
  await act(async () => {
    button("未完成")?.click();
    await Promise.resolve();
    draftItem("线程回复")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  // 1. Formal editor: form-grid, thread banner, attachments, and advanced fields are all collapsed; body editor & live preview remain visible; submit works even when collapsed
  await act(async () => button("编辑内容")?.click());
  const formalEditor = container?.querySelector(".mail-draft-editor");
  expect(formalEditor).not.toBeNull();
  for (const el of Array.from(formalEditor?.querySelectorAll<HTMLDetailsElement>("details") ?? [])) {
    expect(el.open).toBe(false);
  }
  expect(formalEditor?.querySelector("[data-testid='mail-draft-body-editor']")?.closest("details")).toBeNull();
  expect(formalEditor?.querySelector("iframe[title='正文实时预览']")?.closest("details")).toBeNull();

  await act(async () => {
    button("保存修改")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(api.reviseMailDraft).toHaveBeenCalledTimes(1);

  // 2. Personal detail: recipient meta collapsed by default; body preview visible
  await act(async () => {
    button("我写的")?.click();
    await Promise.resolve();
  });
  const personalDetail = container?.querySelector("[data-testid='mail-draft-personal-detail']");
  expect(personalDetail).not.toBeNull();
  for (const el of Array.from(personalDetail?.querySelectorAll<HTMLDetailsElement>("details") ?? [])) {
    expect(el.open).toBe(false);
  }
  expect(personalDetail?.querySelector("iframe[title='个人草稿预览']")?.closest("details")).toBeNull();

  // 3. Personal editor: form-grid collapsed by default; body editor & live preview visible; submit works
  await act(async () => {
    container?.querySelector<HTMLButtonElement>("[data-testid='mail-draft-personal-edit-btn']")?.click();
    await Promise.resolve();
  });
  const personalEditor = container?.querySelector(".mail-draft-editor");
  expect(personalEditor).not.toBeNull();
  for (const el of Array.from(personalEditor?.querySelectorAll<HTMLDetailsElement>("details") ?? [])) {
    expect(el.open).toBe(false);
  }
  expect(personalEditor?.querySelector("[data-testid='mail-draft-body-editor']")?.closest("details")).toBeNull();
  expect(personalEditor?.querySelector("iframe[title='个人草稿实时预览']")?.closest("details")).toBeNull();

  await act(async () => {
    personalEditor?.querySelector<HTMLButtonElement>("button[type='submit']")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(updateHumanCompose).toHaveBeenCalledTimes(1);
});

test("resets expanded disclosure panels when switching to another draft", async () => {
  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(draft), summary(secondDraft)], next_after: null }),
    mailDraft: vi.fn().mockImplementation(async (draftId: string) => (draftId === secondDraft.draft_id ? secondDraft : draft)),
  });
  await mount(api);
  await act(async () => {
    button("未完成")?.click();
    await Promise.resolve();
    draftItem(draft.current_revision!.subject)?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  const firstAttachments = container?.querySelector<HTMLDetailsElement>("details.mail-draft-section-disclosure");
  expect(firstAttachments).not.toBeNull();
  expect(firstAttachments?.open).toBe(true);

  // User collapses the attachments disclosure on Draft A
  firstAttachments!.open = false;
  expect(firstAttachments?.open).toBe(false);

  // Switching to Draft B remounts the keyed <details>, resetting it to expanded for HITL review
  await act(async () => {
    draftItem("另一个草稿")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  const secondAttachments = container?.querySelector<HTMLDetailsElement>("details.mail-draft-section-disclosure");
  expect(secondAttachments).not.toBeNull();
  expect(secondAttachments?.open).toBe(true);
});

test("auto-expands formal editor header disclosure and focuses the missing required field on validation failure", async () => {
  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [], next_after: null }),
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<MailDraftsPanel api={api} initialComposeNew />);
    await Promise.resolve();
    await Promise.resolve();
  });

  const editorForm = container.querySelector(".mail-draft-editor");
  const headerDetails = editorForm?.querySelector<HTMLDetailsElement>("details.mail-draft-section-disclosure");
  expect(headerDetails).not.toBeNull();
  expect(headerDetails?.open).toBe(false);

  // Missing `to` -> auto-expands header details and focuses #mail-draft-to
  await act(async () => {
    button("保存草稿")?.click();
    await Promise.resolve();
  });
  expect(headerDetails?.open).toBe(true);
  expect(document.activeElement?.id).toBe("mail-draft-to");

  // Fill `to`, collapse again, leave `subject` empty -> auto-expands and focuses #mail-draft-subject
  const toInput = container.querySelector<HTMLInputElement>("#mail-draft-to");
  expect(toInput).not.toBeNull();
  await act(async () => {
    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
    nativeSetter?.call(toInput, "alice@example.com");
    toInput!.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
  headerDetails!.open = false;

  await act(async () => {
    button("保存草稿")?.click();
    await Promise.resolve();
  });
  expect(headerDetails?.open).toBe(true);
  expect(document.activeElement?.id).toBe("mail-draft-subject");
  expect(api.createMailDraft).not.toHaveBeenCalled();
});

test("renders scannable recipient and attachment previews inside collapsed summary bars", async () => {
  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(draft)], next_after: null }),
    mailDraft: vi.fn().mockResolvedValue(draft),
  });
  await mount(api);
  await act(async () => {
    button("未完成")?.click();
    await Promise.resolve();
    draftItem(draft.current_revision!.subject)?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  const recipientsCard = container?.querySelector<HTMLDetailsElement>(".mail-draft-recipients-card");
  expect(recipientsCard?.textContent).toContain(draft.current_revision!.to[0]);
  expect(recipientsCard?.open).toBe(true);
  expect(container?.querySelector(".mail-draft-meta-disclosure > summary")?.textContent).toContain("收件人信息");

  const attachmentsSummary = container?.querySelector("#mail-draft-attachments-title")?.closest("summary");
  expect(attachmentsSummary?.textContent).toContain("计划.pdf");
});

test("keeps view tabs in the detail toolbar and places AI approval and attachments above the email body", async () => {
  const awaitingDraft = {
    ...draft,
    status: "awaiting_confirmation" as const,
    current_revision: {
      ...draft.current_revision!,
      created_by: "agent:test",
    },
  };
  const api = createApprovalApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(awaitingDraft)], next_after: null }),
    mailDraft: vi.fn().mockResolvedValue(awaitingDraft),
  });
  await mount(api);

  // Segmented view tabs live alone in toolbar-left; status, AI actor, and TTL move into the 2-row header below
  const toolbarLeft = container?.querySelector(".mail-draft-detail-toolbar-left");
  const toolbarRight = container?.querySelector(".mail-draft-detail-toolbar-right");
  const emailHeader = container?.querySelector(".mail-draft-email-card__header");
  expect(toolbarLeft?.querySelector(".mail-draft-view-tabs")).not.toBeNull();
  expect(toolbarLeft?.querySelector(".mail-draft-status")).toBeNull();
  expect(toolbarLeft?.querySelector(".mail-draft-actor-chip")).toBeNull();
  expect(toolbarLeft?.querySelector(".mail-draft-approval-pill")).toBeNull();
  expect(toolbarRight?.querySelector("[data-testid='mail-draft-approval-toggle']")).not.toBeNull();
  expect(emailHeader?.querySelector(".mail-draft-status")).not.toBeNull();
  expect(emailHeader?.querySelector(".mail-draft-actor-chip--agent")).not.toBeNull();
  expect(emailHeader?.querySelector(".mail-draft-approval-pill")).not.toBeNull();
  expect(container?.querySelector(".mail-draft-toolbar-subject")).toBeNull();

  // Switching to audit tab keeps approval pill visible and approval toggle opens the panel without dangling aria-controls
  const auditTab = Array.from(container?.querySelectorAll<HTMLButtonElement>("[role='tab']") || []).find((el) => el.textContent?.includes("处理记录"));
  expect(auditTab).toBeDefined();
  await act(async () => {
    auditTab?.click();
    await Promise.resolve();
  });
  const auditStrip = container?.querySelector(".mail-draft-audit-meta-strip");
  expect(auditStrip?.querySelector(".mail-draft-approval-pill")).not.toBeNull();
  expect(container?.querySelector("[data-testid=mail-draft-agent-approval]")).toBeNull();
  await act(async () => {
    (container?.querySelector("[data-testid='mail-draft-approval-toggle']") as HTMLButtonElement | null)?.click();
    await Promise.resolve();
  });
  expect(container?.querySelector("#mail-draft-agent-approval-panel")).not.toBeNull();
  expect(container?.querySelector("[data-testid=mail-draft-agent-approval]")).not.toBeNull();

  // Collapse again and switch back to review tab to verify review ordering
  await act(async () => {
    (container?.querySelector("[data-testid='mail-draft-approval-toggle']") as HTMLButtonElement | null)?.click();
    await Promise.resolve();
  });
  const reviewTab = Array.from(container?.querySelectorAll<HTMLButtonElement>("[role='tab']") || []).find((el) => el.textContent?.includes("邮件内容"));
  await act(async () => {
    reviewTab?.click();
    await Promise.resolve();
  });

  // AI approval card is collapsed by default so body stays unobstructed; opening it places it before the email card
  expect(container?.querySelector("[data-testid=mail-draft-agent-approval]")).toBeNull();
  await act(async () => {
    (container?.querySelector("[data-testid='mail-draft-approval-toggle']") as HTMLButtonElement | null)?.click();
    await Promise.resolve();
  });
  const approvalCard = container?.querySelector("[data-testid=mail-draft-agent-approval]");
  const emailCard = container?.querySelector(".mail-draft-email-card");
  expect(approvalCard).not.toBeNull();
  expect(emailCard).not.toBeNull();
  expect(Boolean(approvalCard!.compareDocumentPosition(emailCard!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

  // Opening approval detail directs the user to the email content below
  await act(async () => {
    (container?.querySelector(`[data-testid=mail-draft-approval-open-${APPROVAL_REQUEST_ID}]`) as HTMLButtonElement | null)?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container?.querySelector("[data-testid=mail-draft-approval-detail]")?.textContent).toContain("下方的邮件内容");

  // Attachments disclosure sits above the body iframe and is expanded by default for HITL review
  const attachmentsDetails = container?.querySelector("#mail-draft-attachments-title")?.closest("details") as HTMLDetailsElement | null;
  const bodySection = container?.querySelector(".mail-draft-content--body");
  expect(attachmentsDetails?.open).toBe(true);
  expect(Boolean(attachmentsDetails!.compareDocumentPosition(bodySection!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
});

test("aligns sent_unverified dock button hierarchy and opens confirmation from the dock", async () => {
  const unverifiedDraft = {
    ...draft,
    status: "sent_unverified" as const,
    sent_api_mid: "mid_unverified_dock",
  };
  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(unverifiedDraft)], next_after: null }),
    mailDraft: vi.fn().mockResolvedValue(unverifiedDraft),
    verifyMailDraft: vi.fn(),
    resolveUnverifiedMailDraft: vi.fn(),
  });
  await mount(api);
  await act(async () => {
    button("已发送")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    (container?.querySelector("[data-testid=mail-draft-select]") as HTMLElement | null)?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  const verifyBtn = container?.querySelector("[data-testid=mail-draft-verify-btn]") as HTMLButtonElement | null;
  const dockResolveBtn = container?.querySelector("[data-testid=mail-draft-dock-resolve-sent-btn]") as HTMLButtonElement | null;
  expect(verifyBtn?.className).toContain("btn-secondary");
  expect(dockResolveBtn?.className).toContain("btn-primary");

  await act(async () => {
    dockResolveBtn?.click();
    await Promise.resolve();
  });
  expect(container?.querySelector("[data-testid=mail-draft-resolve-confirm]")).not.toBeNull();
});

test("prioritizes HITL review tabs, expands key disclosures, closes more menu on Escape, and keeps heading hierarchy", async () => {
  const awaitingDraft = {
    ...draft,
    status: "awaiting_confirmation" as const,
  };
  const api = createApprovalApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(awaitingDraft)], next_after: null }),
    mailDraft: vi.fn().mockResolvedValue(awaitingDraft),
  });
  await mount(api, { onOpenCompose: vi.fn() });

  // MB-001: Agent HITL tabs first, AI review badge visible, header new-mail CTA secondary
  const tabLabels = Array.from(container?.querySelectorAll(".mail-drafts-filter-chip") ?? []).map((el) => el.textContent?.trim());
  expect(tabLabels).toEqual(["待确认", "未完成", "已发送", "我写的", "异常/撤回"]);
  expect(container?.querySelector(".mail-drafts-role-badge")?.textContent?.trim()).toBe("AI 审阅");
  expect(container?.querySelector('[data-testid="mail-drafts-new-btn"]')?.className).toContain("btn-secondary");

  // MB-003: mail-draft-more closes on Escape and restores focus to trigger summary
  const moreDetails = container?.querySelector<HTMLDetailsElement>(".mail-draft-more");
  const moreSummary = moreDetails?.querySelector<HTMLElement>("summary");
  expect(moreDetails && moreSummary).toBeTruthy();
  moreDetails!.open = true;
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
  expect(moreDetails!.open).toBe(false);
  expect(document.activeElement).toBe(moreSummary);

  // MB-004: Zero heading skips across awaiting review (h1 -> h2 only)
  const headingLevels = Array.from(container?.querySelectorAll("h1, h2, h3, h4, h5, h6") ?? []).map((el) => Number(el.tagName[1]));
  for (let i = 1; i < headingLevels.length; i += 1) {
    expect(headingLevels[i] - headingLevels[i - 1]).toBeLessThanOrEqual(1);
  }
});

test("unifies recall approvals, sent_unverified drafts, and personal exceptions in 异常/撤回 tab", async () => {
  const recallPending = {
    approval_request_id: "req_recall-tab-fixture",
    status: "pending" as const,
    actionable: true,
    binding_current: true,
    expired: false,
    created_at: "2026-12-30T09:00:00+08:00",
    expires_at: "2099-01-01T00:00:00Z",
    preview_hash: `sha256:${"b".repeat(64)}`,
    email_id: 208,
    server_mid: "mid-208",
    preview: {
      email_id: 208,
      server_mid: "mid-208",
      subject: "需要撤回的季度简报",
      to: ["ops@example.com"],
      cc: [],
      sent_at: "2026-12-30T08:50:00+08:00",
    },
  };
  const recallApproved = { ...recallPending, status: "approved" as const, actionable: false };
  const recallRevoked = { ...recallPending, status: "revoked" as const, actionable: false };
  const unverifiedDraft = draftWithStatus("dr_exc_unv", "sent_unverified", "AI 待核验邮件", "2026-12-30T08:00:00+08:00");
  const unverifiedPersonal: HumanComposeSession = {
    schema_version: 1,
    compose_id: "cmp_exc_unv",
    version: 1,
    status: "sent_unverified",
    from: { name: "我", email: "me@example.com" },
    to: ["bob@example.com"],
    cc: [],
    bcc: [],
    subject: "个人待核验邮件",
    html_body: "<p>待核验</p>",
    text_body: "待核验",
    content_hash: "hash-p",
    intent: { mode: "new", reply_scope: "sender", source: null },
    attachments: [],
    active_send_id: null,
    last_send_id: null,
    sent_api_mid: null,
    sent_rfc_message_id: null,
    last_error_code: null,
    last_error_at: null,
    created_at: "2026-12-30T07:00:00+08:00",
    updated_at: "2026-12-30T07:30:00+08:00",
    sent_at: "2026-12-30T07:30:00+08:00",
    discarded_at: null,
  };

  let recallState: MailRecallApprovalRequest = recallPending;
  const mailRecallApprovalRequests = vi.fn(async () => ({ data: [recallState] }));
  const mailRecallApprovalRequest = vi.fn(async () => recallState);
  const approveMailRecallRequest = vi.fn(async () => {
    recallState = recallApproved;
    return recallState;
  });
  const revokeMailRecallApprovals = vi.fn(async () => {
    recallState = recallRevoked;
    return { email_id: 208, revoked: 1 };
  });

  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary(unverifiedDraft)], next_after: null }),
    mailDraft: vi.fn().mockResolvedValue(unverifiedDraft),
    humanComposeSessions: vi.fn().mockResolvedValue({ items: [unverifiedPersonal] }),
    resolveUnverifiedMailDraft: vi.fn(),
    mailRecallApprovalRequests,
    mailRecallApprovalRequest,
    approveMailRecallRequest,
    rejectMailRecallRequest: vi.fn(),
    revokeMailRecallApprovals,
  });

  await mount(api);
  const excTab = container?.querySelector<HTMLButtonElement>("#mail-drafts-tab-exceptions");
  expect(excTab).not.toBeNull();
  expect(excTab?.getAttribute("data-count")).toBe("3");

  await act(async () => {
    excTab?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container?.querySelectorAll('[data-testid="mail-recall-select"]')).toHaveLength(1);
  expect(container?.textContent).toContain("需要撤回的季度简报");
  expect(container?.textContent).toContain("AI 待核验邮件");
  expect(container?.textContent).toContain("个人待核验邮件");
  expect(container?.querySelector('[data-testid="mail-recall-embedded-view"]')).not.toBeNull();

  // Heading hierarchy stays valid: h1 -> h2
  const headingLevels = Array.from(container?.querySelectorAll("h1, h2, h3, h4, h5, h6") ?? []).map((el) => Number(el.tagName[1]));
  for (let i = 1; i < headingLevels.length; i += 1) {
    expect(headingLevels[i] - headingLevels[i - 1]).toBeLessThanOrEqual(1);
  }

  // Approve then revoke embedded recall request
  await act(async () => {
    container?.querySelector<HTMLButtonElement>('[data-testid="recall-approve"]')?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(approveMailRecallRequest).toHaveBeenCalledWith("req_recall-tab-fixture", recallPending.preview_hash);
  expect(container?.querySelector('[data-testid="recall-revoke"]')).not.toBeNull();

  await act(async () => {
    container?.querySelector<HTMLButtonElement>('[data-testid="recall-revoke"]')?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(revokeMailRecallApprovals).toHaveBeenCalledWith(208);

  // Switch to sent_unverified AI draft inside exceptions tab: secondary buttons are promoted outside <details>
  const draftCard = container?.querySelector<HTMLButtonElement>('[data-testid="mail-draft-select"]');
  await act(async () => {
    draftCard?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  const markFailedBtn = container?.querySelector<HTMLButtonElement>('[data-testid="mail-draft-resolve-failed-btn"]');
  const dismissBtn = container?.querySelector<HTMLButtonElement>('[data-testid="mail-draft-resolve-dismiss-btn"]');
  expect(markFailedBtn).not.toBeNull();
  expect(dismissBtn).not.toBeNull();
  expect(markFailedBtn?.closest("details")).toBeNull();
  expect(dismissBtn?.closest("details")).toBeNull();

  await act(async () => {
    markFailedBtn?.click();
  });
  expect(container?.querySelector('[data-testid="mail-draft-resolve-confirm"]')).not.toBeNull();
});

test("auto-switches reply draft to mode=new preview on DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE, enforces force checkbox, and renders audit fallback details", async () => {
  const fallbackRevision = {
    ...replyRevision,
    revision_id: "dv_reply_fallback_new",
    revision_no: 2,
    content_hash: "hash_fallback_2",
    subject: "Re: 线程回复",
    mode: "new" as const,
    reply_to_api_mid: null,
    reply_target_rfc_message_id: null,
  };
  const fallbackDraft: MailDraft = {
    ...replyDraft,
    version: 2,
    status: "draft",
    current_revision_id: fallbackRevision.revision_id,
    current_revision: fallbackRevision,
    last_error_code: "DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE",
  };
  const initialReplyPreview: MailDraftPreview = {
    ...preview,
    draft_id: replyDraft.draft_id,
    revision_id: replyRevision.revision_id,
    content_hash: replyRevision.content_hash,
    approval_token: "token_reply_v1",
    force_required: true,
    preview: {
      ...preview.preview,
      subject: replyRevision.subject,
      mode: "reply",
      reply_to: replyRevision.reply_to_api_mid,
    },
  };
  const fallbackNewPreview: MailDraftPreview = {
    ...preview,
    draft_id: replyDraft.draft_id,
    revision_id: fallbackRevision.revision_id,
    content_hash: fallbackRevision.content_hash,
    approval_token: "token_new_v2",
    force_required: true,
    preview: {
      ...preview.preview,
      subject: fallbackRevision.subject,
      mode: "new",
    },
  };

  let draftReadCount = 0;
  const mailDraft = vi.fn(async () => {
    draftReadCount += 1;
    return draftReadCount === 1 ? replyDraft : fallbackDraft;
  });
  let previewCallCount = 0;
  const previewMailDraft = vi.fn(async () => {
    previewCallCount += 1;
    return previewCallCount === 1 ? initialReplyPreview : fallbackNewPreview;
  });
  let sendCallCount = 0;
  const sendMailDraft = vi.fn(async (_id, input) => {
    sendCallCount += 1;
    if (sendCallCount === 1) {
      expect(input).toEqual({ approval_token: "token_reply_v1", force: true });
      return {
        ...delivery("failed"),
        draft_id: replyDraft.draft_id,
        revision_id: replyRevision.revision_id,
        server_accepted: false,
        last_error_code: "DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE",
        fallback: {
          applied: true as const,
          reason: "DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE",
          previous_mode: "reply" as const,
          next_mode: "new" as const,
          previous_revision_id: replyRevision.revision_id,
          revision_id: fallbackRevision.revision_id,
          revision_no: 2,
          approval_status: "reconfirmation_required" as const,
        },
      };
    }
    expect(input).toEqual({ approval_token: "token_new_v2", force: true });
    return {
      ...delivery("sent"),
      draft_id: replyDraft.draft_id,
      revision_id: fallbackRevision.revision_id,
      server_accepted: true,
    };
  });
  const mailDraftEvents = vi.fn(async () => ({
    data: [
      {
        schema_version: 1 as const,
        event_id: "de_fallback_rev",
        draft_id: replyDraft.draft_id,
        revision_id: fallbackRevision.revision_id,
        event_type: "revised",
        payload_hash: "sha256:evt2",
        payload: {
          previous_revision_id: replyRevision.revision_id,
          revision_id: fallbackRevision.revision_id,
          revision_no: 2,
          fallback_applied: true,
          fallback_reason: "DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE",
          previous_mode: "reply",
          next_mode: "new",
          approval_status: "reconfirmation_required",
          reply_target_clue: "api_…get",
        },
        actor: "local_user",
        created_at: "2026-09-05T09:15:00+08:00",
      },
      {
        schema_version: 1 as const,
        event_id: "de_fallback_fail",
        draft_id: replyDraft.draft_id,
        revision_id: replyRevision.revision_id,
        event_type: "failed",
        payload_hash: "sha256:evt1",
        payload: {
          error_code: "DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE",
        },
        actor: "local_user",
        created_at: "2026-09-05T09:14:59+08:00",
      },
    ],
    next_after: null,
  }));

  const api = createApi({
    mailDrafts: vi.fn().mockResolvedValue({ data: [summary({ ...replyDraft, status: "awaiting_confirmation" })], next_after: null }),
    mailDraft,
    previewMailDraft,
    sendMailDraft,
    mailDraftEvents,
  });

  await mount(api);

  // Step 1: Click 准备发送 on the reply draft
  const previewBtn = container?.querySelector<HTMLButtonElement>(".mail-draft-dock-btn-preview");
  expect(previewBtn).not.toBeNull();
  await act(async () => {
    previewBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  // Check protected-recipient box and click 确认发送 -> triggers fallback to mode="new"
  const forceCheckbox1 = container?.querySelector<HTMLInputElement>("#mail-draft-dock-force-confirm");
  expect(forceCheckbox1).not.toBeNull();
  await act(async () => {
    forceCheckbox1?.click();
  });
  const sendBtn1 = container?.querySelector<HTMLButtonElement>(".mail-draft-dock-btn-send");
  expect(sendBtn1?.disabled).toBe(false);
  await act(async () => {
    sendBtn1?.click();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

  // Fallback message & subject updated to Re: 线程回复, force checkbox reset to false!
  expect(container?.textContent).toContain("云端原邮件已删除或无法定位，已自动改为新邮件方式");
  expect(container?.querySelector("#mail-draft-email-title")?.textContent).toBe("Re: 线程回复");
  const forceCheckbox2 = container?.querySelector<HTMLInputElement>("#mail-draft-dock-force-confirm");
  expect(forceCheckbox2?.checked).toBe(false);
  const sendBtn2 = container?.querySelector<HTMLButtonElement>(".mail-draft-dock-btn-send");
  expect(sendBtn2?.disabled).toBe(true);

  // Switch to 处理记录 tab and verify fallback audit details are rendered clearly
  const auditTab = Array.from(container?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? [])
    .find((btn) => btn.textContent?.includes("处理记录"));
  expect(auditTab).not.toBeUndefined();
  await act(async () => {
    auditTab?.click();
    await Promise.resolve();
  });
  expect(container?.textContent).toContain("自动切换为新邮件模式");
  const fallbackAudit = container?.querySelector('[data-testid="mail-draft-event-fallback-detail"]');
  expect(fallbackAudit?.textContent).toContain("云端原邮件已删除或无法定位（DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE）");
  expect(fallbackAudit?.textContent).toContain("线程回复（reply） → 新邮件（new）");
  expect(fallbackAudit?.textContent).toContain("已生成新修订预览，待确认发送");

  // Step 2: Re-check protected-recipient box and click 确认发送 -> sends mode="new" cleanly
  await act(async () => {
    forceCheckbox2?.click();
  });
  expect(sendBtn2?.disabled).toBe(false);
  await act(async () => {
    sendBtn2?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(sendMailDraft).toHaveBeenCalledTimes(2);
  expect(container?.textContent).toContain("邮件已发送完成。");
});
