import {
  AttachmentCandidateSearchResponse,
  ContactSearchResponse,
  KnowledgeOperationResult,
  KnowledgeKind,
  KnowledgeReadResult,
  KnowledgeSearchResult,
  KnowledgeStatus,
  KnowledgeWriteCommand,
  KnowledgeWriteResult,
  HumanComposeCreateInput,
  HumanComposeSendInput,
  HumanComposeSendResult,
  HumanComposeSession,
  HumanComposeSessionListResponse,
  HumanComposeUpdateInput,
  EmailTemplateListResponse,
  EmailTemplateRenderInput,
  EmailTemplateRenderResult,
  MailDraft,
  MailDraftApprovalApproveInput,
  MailDraftApprovalApproveResponse,
  MailDraftApprovalListResponse,
  MailDraftApprovalRequest,
  MailDraftApprovalRevokeResponse,
  MailDraftCancelInput,
  MailDraftCreateInput,
  MailDraftDeliveryResponse,
  MailDraftUnverifiedResolution,
  MailDraftEventListQuery,
  MailDraftEventListResponse,
  MailDraftListQuery,
  MailDraftListResponse,
  MailDraftMutationResponse,
  MailDraftPreview,
  MailDraftPreviewInput,
  MailDraftRevision,
  MailDraftRevisionInput,
  MailDraftSendInput,
  MailRecallApprovalRequest,
  WorkspaceCollection,
  WorkspaceSituationDetail,
  OriginalEmailSummary,
} from "./types";
import {
  ActionItem,
  DailyReportDetail,
  DailyReportListItem,
  FocusSection,
  MailSearchQuery,
  MailSearchResponse,
  MatchedOpenSituation,
  TodayFocusFeed,
  WaitingCandidate,
} from "../types";
import type { KnowledgeTrustPolicy, KnowledgeTrustChannel } from './types';

/**
 * The scope this installation owns.
 *
 * V2 requires `scope_id` on every knowledge call and refuses to infer one,
 * which is the right default: a client that could pick its own scope is a
 * client that can read someone else's. A single-user local install has
 * exactly one, so the WebUI names it and the server checks it against what the
 * installation actually owns.
 */
export const LOCAL_KNOWLEDGE_SCOPE = "personal";

type ErrorBody = {
  code?: string;
  message?: string;
  request_id?: string;
  retryable?: boolean;
  details?: unknown;
};

export type SituationCreateRequest = {
  title: string;
  description?: string;
  priority?: "P0" | "P1" | "P2";
  status?: "active" | "waiting" | "snoozed";
  waiting_on?: string | null;
  next_follow_up_at?: string | null;
  deadline_at?: string | null;
  email_ids?: number[];
  thread_ids?: string[];
  reason?: string;
};

export type SituationUpdateRequest = {
  expected_version: number;
  status?: "active" | "waiting" | "snoozed" | "completed" | "ignored";
  waiting_on?: string | null;
  next_follow_up_at?: string | null;
  deadline_at?: string | null;
  reason?: string;
};

export class WorkspaceApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly requestId: string | null,
    readonly retryable: boolean,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "WorkspaceApiError";
  }
}

function queryPath(path: string, values: Record<string, string | number | null | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && value !== null && value !== "") params.set(key, String(value));
  }
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}

function serializeContactContext(context: string[] = []): string | undefined {
  // /api/contacts limits the decoded CSV, including separators.
  const addresses: string[] = [];
  let length = 0;
  for (const address of context) {
    if (!address) continue;
    const nextLength = length + address.length + (addresses.length > 0 ? 1 : 0);
    if (nextLength > 2000) continue;
    addresses.push(address);
    length = nextLength;
    if (addresses.length === 20) break;
  }
  return addresses.length > 0 ? addresses.join(",") : undefined;
}

export function newWorkspaceRequestId(cryptoImpl: Crypto = crypto): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  const bytes = cryptoImpl.getRandomValues(new Uint8Array(26));
  return `req_${Array.from(bytes, (byte) => alphabet[byte & 31]).join("")}`;
}

export function createWorkspaceApi(fetchImpl: typeof fetch = fetch) {
  const request = async <T>(path: string, init: RequestInit = {}): Promise<T> => {
    const response = await fetchImpl(path, {
      ...init,
      credentials: "same-origin",
      cache: "no-store",
    });
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = {};
    }
    if (!response.ok) {
      const error = body as ErrorBody;
      throw new WorkspaceApiError(
        error.code || "WORKSPACE_REQUEST_FAILED",
        error.message || "无法加载数据",
        response.status,
        error.request_id || null,
        Boolean(error.retryable),
        error.details,
      );
    }
    return body as T;
  };
  const get = <T>(path: string, signal?: AbortSignal) => request<T>(path, { signal });
  const mutate = <T>(path: string, method: "POST" | "PATCH" | 'PUT', body: unknown, signal?: AbortSignal, options?: { keepalive?: boolean }) => request<T>(path, {
    method,
    signal,
    headers: { "content-type": "application/json", "x-zymail-ui": "1" },
    body: JSON.stringify(body),
    ...(options?.keepalive ? { keepalive: true } : {}),
  });
  const binaryMutate = <T>(path: string, file: Blob, signal?: AbortSignal) => request<T>(path, {
    method: "POST",
    signal,
    headers: { "content-type": "application/octet-stream", "x-zymail-ui": "1" },
    body: file,
  });

  return Object.freeze({
    getHindsightStatus: () => get<{ state: string; configured: boolean; allow_write: boolean }>('/api/workspace/hindsight-status'),
    getKnowledgePolicy: () => get<KnowledgeTrustPolicy>('/api/workspace/knowledge-policy'),
    updateKnowledgePolicy: (expected_version: number, channels: KnowledgeTrustChannel[]) => mutate<KnowledgeTrustPolicy>('/api/workspace/knowledge-policy', 'PUT', { expected_version, channels }),
    /**
     * The four knowledge tools, and the only knowledge entry points.
     *
     * The V1 helpers this replaces reached `/api/workspace/knowledge`, and two
     * of them reached the direct-analysis routes that T13 retired to 410. A
     * WebUI still calling them was not a deprecation warning -- it was a
     * knowledge panel whose create button was guaranteed to fail.
     *
     * Each call passes `scope_id` because the V2 contract requires it and
     * refuses to guess. This installation owns exactly one scope, so the
     * client supplies the local one rather than letting the server fall back to
     * whatever a caller happens to be able to see.
     */
    knowledgeSearch: (
      input: { query?: string; purpose?: "browse" | "recall" | "deduplicate"; status?: KnowledgeStatus[]; kinds?: KnowledgeKind[]; limit?: number; cursor?: string | null },
      signal?: AbortSignal,
    ) => mutate<KnowledgeSearchResult>(
      "/api/knowledge/search",
      "POST",
      {
        scope_id: LOCAL_KNOWLEDGE_SCOPE,
        ...(input.query === undefined ? {} : { query: input.query }),
        // `purpose` is required by the schema, and browse is the honest
        // default for "show me the library" -- it is a listing, not a
        // relevance judgement over a query the user has not typed.
        purpose: input.purpose ?? "browse",
        ...(input.status === undefined ? {} : { status: input.status }),
        ...(input.kinds === undefined ? {} : { kinds: input.kinds }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      },
      signal,
    ),
    knowledgeRead: (
      input: { items: Array<{ entry_id: string; revision_id?: string; view: "summary" | "document" | "history" } | { source_version_id: string; view: "source"; cursor?: string | null }>; max_chars?: number },
      signal?: AbortSignal,
    ) => mutate<KnowledgeReadResult>("/api/knowledge/read", "POST", {
      scope_id: LOCAL_KNOWLEDGE_SCOPE,
      items: input.items,
      ...(input.max_chars === undefined ? {} : { max_chars: input.max_chars }),
    }, signal),
    knowledgeWrite: (
      input: { commands: KnowledgeWriteCommand[]; return_view?: "receipt" | "summary" },
      signal?: AbortSignal,
    ) => mutate<KnowledgeWriteResult>("/api/knowledge/write", "POST", {
      commands: input.commands,
      ...(input.return_view === undefined ? {} : { return_view: input.return_view }),
    }, signal),
    /**
     * A receipt is a ledger lookup, so it is a GET. Asking for it never
     * repairs anything: an effect this installation cannot vouch for is
     * reconciled by reading, not by repeating the write.
     */
    knowledgeOperation: (operationId: string, signal?: AbortSignal) =>
      get<KnowledgeOperationResult>(`/api/operations/${encodeURIComponent(operationId)}`, signal),
    /** The cheap half of a read, for callers that only need the summary row. */
    knowledgeSummary: (entryId: string, signal?: AbortSignal) =>
      mutate<KnowledgeReadResult>("/api/knowledge/read", "POST", {
        scope_id: LOCAL_KNOWLEDGE_SCOPE,
        items: [{ entry_id: entryId, view: "summary" }],
      }, signal),
    mailDrafts: (query: MailDraftListQuery = {}, signal?: AbortSignal) => get<MailDraftListResponse>(
      queryPath("/api/mail-drafts", {
        status: query.status,
        page_size: query.page_size,
        after: query.after,
      }),
      signal,
    ),
    mailDraft: (draftId: string, signal?: AbortSignal) => get<MailDraft>(
      `/api/mail-drafts/${encodeURIComponent(draftId)}`,
      signal,
    ),
    emailByMid: (mid: string, signal?: AbortSignal) => get<OriginalEmailSummary>(
      `/api/emails/by-mid/${encodeURIComponent(mid)}`,
      signal,
    ),
    mailDraftRevision: (revisionId: string, signal?: AbortSignal) => get<MailDraftRevision>(
      `/api/mail-drafts/revisions/${encodeURIComponent(revisionId)}`,
      signal,
    ),
    mailDraftEvents: (draftId: string, query: MailDraftEventListQuery = {}, signal?: AbortSignal) => get<MailDraftEventListResponse>(
      queryPath(`/api/mail-drafts/${encodeURIComponent(draftId)}/events`, {
        page_size: query.page_size,
        after: query.after,
      }),
      signal,
    ),
    createMailDraft: (input: MailDraftCreateInput, signal?: AbortSignal) => mutate<MailDraftMutationResponse>(
      "/api/mail-drafts",
      "POST",
      {
        request_id: newWorkspaceRequestId(),
        to: input.to,
        ...(input.cc === undefined ? {} : { cc: input.cc }),
        ...(input.bcc === undefined ? {} : { bcc: input.bcc }),
        subject: input.subject,
        html_body: input.html_body,
        ...(input.mode === undefined ? {} : { mode: input.mode }),
        ...(input.reply_to_api_mid === undefined ? {} : { reply_to_api_mid: input.reply_to_api_mid }),
        ...(input.reply_target_rfc_message_id === undefined ? {} : { reply_target_rfc_message_id: input.reply_target_rfc_message_id }),
        ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
      },
      signal,
    ),
    reviseMailDraft: (draftId: string, input: MailDraftRevisionInput, signal?: AbortSignal) => mutate<MailDraftMutationResponse>(
      `/api/mail-drafts/${encodeURIComponent(draftId)}/revisions`,
      "POST",
      {
        request_id: newWorkspaceRequestId(),
        expected_revision_id: input.expected_revision_id,
        to: input.to,
        ...(input.cc === undefined ? {} : { cc: input.cc }),
        ...(input.bcc === undefined ? {} : { bcc: input.bcc }),
        subject: input.subject,
        html_body: input.html_body,
        ...(input.mode === undefined ? {} : { mode: input.mode }),
        ...(input.reply_to_api_mid === undefined ? {} : { reply_to_api_mid: input.reply_to_api_mid }),
        ...(input.reply_target_rfc_message_id === undefined ? {} : { reply_target_rfc_message_id: input.reply_target_rfc_message_id }),
        ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
      },
      signal,
    ),
    previewMailDraft: (draftId: string, input: MailDraftPreviewInput = {}, signal?: AbortSignal) => mutate<MailDraftPreview>(
      `/api/mail-drafts/${encodeURIComponent(draftId)}/preview`,
      "POST",
      input,
      signal,
    ),
    sendMailDraft: (draftId: string, input: MailDraftSendInput, signal?: AbortSignal) => mutate<MailDraftDeliveryResponse>(
      `/api/mail-drafts/${encodeURIComponent(draftId)}/send`,
      "POST",
      {
        approval_token: input.approval_token,
        ...(input.force === undefined ? {} : { force: input.force }),
      },
      signal,
    ),
    verifyMailDraft: (draftId: string, signal?: AbortSignal) => mutate<MailDraftDeliveryResponse>(
      `/api/mail-drafts/${encodeURIComponent(draftId)}/verify`,
      "POST",
      {},
      signal,
    ),
    resolveUnverifiedMailDraft: (draftId: string, resolution: MailDraftUnverifiedResolution, signal?: AbortSignal) => mutate<MailDraftDeliveryResponse>(
      `/api/mail-drafts/${encodeURIComponent(draftId)}/resolve-unverified`,
      "POST",
      { resolution },
      signal,
    ),
    mailDraftApprovalRequests: (draftId: string, signal?: AbortSignal) => get<MailDraftApprovalListResponse>(
      `/api/mail-drafts/${encodeURIComponent(draftId)}/approval-requests`,
      signal,
    ),
    mailDraftApprovalRequest: (
      draftId: string,
      requestId: string,
      signal?: AbortSignal,
    ) => get<MailDraftApprovalRequest>(
      `/api/mail-drafts/${encodeURIComponent(draftId)}/approval-requests/${encodeURIComponent(requestId)}`,
      signal,
    ),
    approveMailDraftApprovalRequest: (
      draftId: string,
      requestId: string,
      input: MailDraftApprovalApproveInput,
      signal?: AbortSignal,
    ) => mutate<MailDraftApprovalApproveResponse>(
      `/api/mail-drafts/${encodeURIComponent(draftId)}/approval-requests/${encodeURIComponent(requestId)}/approve`,
      "POST",
      {
        expected_revision_id: input.expected_revision_id,
        expected_content_hash: input.expected_content_hash,
        ...(input.force_approved === undefined ? {} : { force_approved: input.force_approved }),
      },
      signal,
    ),
    rejectMailDraftApprovalRequest: (draftId: string, requestId: string, signal?: AbortSignal) =>
      mutate<MailDraftApprovalRequest>(
        `/api/mail-drafts/${encodeURIComponent(draftId)}/approval-requests/${encodeURIComponent(requestId)}/reject`,
        "POST",
        {},
        signal,
      ),
    mailRecallApprovalRequests: (signal?: AbortSignal) =>
      get<{ data: MailRecallApprovalRequest[] }>("/api/mail-recall-approvals", signal),
    mailRecallApprovalRequest: (requestId: string, signal?: AbortSignal) =>
      get<MailRecallApprovalRequest>(`/api/mail-recall-approvals/${encodeURIComponent(requestId)}`, signal),
    approveMailRecallRequest: (requestId: string, previewHash: string) =>
      mutate<MailRecallApprovalRequest>(
        `/api/mail-recall-approvals/${encodeURIComponent(requestId)}/approve`,
        "POST",
        { expected_preview_hash: previewHash },
      ),
    rejectMailRecallRequest: (requestId: string) =>
      mutate<MailRecallApprovalRequest>(`/api/mail-recall-approvals/${encodeURIComponent(requestId)}/reject`, "POST", {}),
    revokeMailRecallApprovals: (emailId: number, reason?: string) =>
      mutate<{ email_id: number; revoked: number }>(
        "/api/mail-recall-approvals/revoke",
        "POST",
        { email_id: emailId, ...(reason === undefined ? {} : { reason }) },
      ),
    revokeMailDraftApprovals: (draftId: string, reason?: string, signal?: AbortSignal) =>
      mutate<MailDraftApprovalRevokeResponse>(
        `/api/mail-drafts/${encodeURIComponent(draftId)}/approval-requests/revoke`,
        "POST",
        reason === undefined ? {} : { reason },
        signal,
      ),
    cancelMailDraft: (draftId: string, input: MailDraftCancelInput, signal?: AbortSignal) => mutate<MailDraft>(
      `/api/mail-drafts/${encodeURIComponent(draftId)}/cancel`,
      "POST",
      {
        actor: input.actor,
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      },
      signal,
    ),
    mailSearch: (query: MailSearchQuery, signal?: AbortSignal) => get<MailSearchResponse>(
      queryPath("/api/emails", {
        keyword: query.keyword,
        keyword_mode: query.keyword_mode,
        direction: query.direction,
        level: query.level,
        read_status: query.read_status,
        triage_state: query.triage_state,
        include_spam: query.include_spam ? "true" : undefined,
        has_attachment: query.has_attachment,
        since: query.since,
        until: query.until,
        sender: query.sender,
        recipient: query.recipient,
        cc: query.cc,
        page: query.page,
        limit: query.limit,
        sort: query.sort,
      }),
      signal,
    ),
    contacts: (query: string, limit = 20, signal?: AbortSignal, context?: string[]) => get<ContactSearchResponse>(
      queryPath("/api/contacts", {
        query,
        limit,
        context: serializeContactContext(context),
      }),
      signal,
    ),
    attachmentCandidates: (query: string, limit = 20, signal?: AbortSignal) => get<AttachmentCandidateSearchResponse>(
      queryPath("/api/attachments/candidates", { query, limit }),
      signal,
    ),
    humanComposeSessions: (
      status: HumanComposeSession["status"][] = [],
      signal?: AbortSignal,
      options?: { sourceEmailId?: number },
    ) => get<HumanComposeSessionListResponse>(
      queryPath("/api/compose-sessions", {
        status: status.length ? status.join(",") : undefined,
        limit: 50,
        source_email_id: options?.sourceEmailId,
      }),
      signal,
    ),
    humanComposeSession: (composeId: string, signal?: AbortSignal) => get<HumanComposeSession>(
      `/api/compose-sessions/${encodeURIComponent(composeId)}`,
      signal,
    ),
    emailTemplates: (signal?: AbortSignal) => get<EmailTemplateListResponse>("/api/email-templates", signal),
    renderEmailTemplate: (input: EmailTemplateRenderInput, signal?: AbortSignal) => mutate<EmailTemplateRenderResult>(
      "/api/email-templates/render",
      "POST",
      input,
      signal,
    ),
    createHumanCompose: (input: HumanComposeCreateInput = {}, signal?: AbortSignal, options?: { keepalive?: boolean; requestId?: string }) => mutate<HumanComposeSession>(
      "/api/compose-sessions",
      "POST",
      {
        request_id: options?.requestId || newWorkspaceRequestId(),
        ...(input.to === undefined ? {} : { to: input.to }),
        ...(input.cc === undefined ? {} : { cc: input.cc }),
        ...(input.bcc === undefined ? {} : { bcc: input.bcc }),
        ...(input.subject === undefined ? {} : { subject: input.subject }),
        ...(input.html_body === undefined ? {} : { html_body: input.html_body }),
        ...(input.mode === undefined ? {} : { mode: input.mode }),
        ...(input.reply_scope === undefined ? {} : { reply_scope: input.reply_scope }),
        ...(input.source_email_id === undefined ? {} : { source_email_id: input.source_email_id }),
      },
      signal,
      options,
    ),
    updateHumanCompose: (composeId: string, input: HumanComposeUpdateInput, signal?: AbortSignal, options?: { keepalive?: boolean; requestId?: string }) => mutate<HumanComposeSession>(
      `/api/compose-sessions/${encodeURIComponent(composeId)}`,
      "PATCH",
      {
        request_id: input.request_id || options?.requestId || newWorkspaceRequestId(),
        expected_version: input.expected_version,
        to: input.to || [],
        cc: input.cc || [],
        bcc: input.bcc || [],
        subject: input.subject || "",
        html_body: input.html_body || "",
      },
      signal,
      options,
    ),
    uploadHumanComposeAttachment: (composeId: string, file: Blob & { name?: string; type?: string }, expectedVersion: number, signal?: AbortSignal) => binaryMutate<HumanComposeSession>(
      queryPath(`/api/compose-sessions/${encodeURIComponent(composeId)}/attachments`, {
        request_id: newWorkspaceRequestId(),
        expected_version: expectedVersion,
        filename: file.name || "attachment",
        media_type: file.type || "application/octet-stream",
      }),
      file,
      signal,
    ),
    removeHumanComposeAttachment: (composeId: string, attachmentId: string, expectedVersion: number, signal?: AbortSignal) => mutate<HumanComposeSession>(
      `/api/compose-sessions/${encodeURIComponent(composeId)}/attachments/${encodeURIComponent(attachmentId)}/remove`,
      "POST",
      { request_id: newWorkspaceRequestId(), expected_version: expectedVersion },
      signal,
    ),
    sendHumanCompose: (composeId: string, input: HumanComposeSendInput, signal?: AbortSignal) => mutate<HumanComposeSendResult>(
      `/api/compose-sessions/${encodeURIComponent(composeId)}/send`,
      "POST",
      {
        request_id: newWorkspaceRequestId(),
        expected_version: input.expected_version,
        ...(input.force === undefined ? {} : { force: input.force }),
      },
      signal,
    ),
    humanComposeSend: (composeId: string, sendId: string, signal?: AbortSignal) => get<HumanComposeSendResult>(
      `/api/compose-sessions/${encodeURIComponent(composeId)}/send/${encodeURIComponent(sendId)}`,
      signal,
    ),
    verifyHumanComposeSend: (composeId: string, sendId: string, signal?: AbortSignal) => mutate<HumanComposeSendResult>(
      `/api/compose-sessions/${encodeURIComponent(composeId)}/send/${encodeURIComponent(sendId)}/verify`,
      "POST",
      {},
      signal,
    ),
    discardHumanCompose: (composeId: string, expectedVersion: number, signal?: AbortSignal) => mutate<HumanComposeSession>(
      `/api/compose-sessions/${encodeURIComponent(composeId)}/discard`,
      "POST",
      { request_id: newWorkspaceRequestId(), expected_version: expectedVersion },
      signal,
    ),
    updateSituation: (situationId: string, body: SituationUpdateRequest, signal?: AbortSignal) => mutate<Record<string, unknown>>(
      `/api/workspace/situations/${encodeURIComponent(situationId)}`,
      "PATCH",
      { request_id: newWorkspaceRequestId(), ...body },
      signal,
    ),
    todayFocus: (
      query: {
        section?: FocusSection;
        page_size?: number;
        offset?: number;
        snapshot_version?: string;
      } = {},
      signal?: AbortSignal,
    ) => get<TodayFocusFeed>(
      queryPath("/api/today/focus", {
        section: query.section,
        page_size: query.page_size,
        offset: query.offset,
        snapshot_version: query.snapshot_version,
      }),
      signal,
    ),
    reviewSituation: (
      situationId: string,
      body: { expected_version: number; observed_inbound_id: number; request_id?: string },
      signal?: AbortSignal,
    ) => mutate<WorkspaceSituationDetail>(
      `/api/workspace/situations/${encodeURIComponent(situationId)}/review`,
      "POST",
      {
        request_id: body.request_id || newWorkspaceRequestId(),
        expected_version: body.expected_version,
        observed_inbound_id: body.observed_inbound_id,
      },
      signal,
    ),
    completeActionItem: (
      id: number,
      body: { version?: number } = {},
      signal?: AbortSignal,
    ) => mutate<{ success: boolean; actionItem: ActionItem; warning?: string | null }>(
      `/api/action-items/${id}/complete`,
      "POST",
      body,
      signal,
    ),
    createEmailAction: (
      emailId: number,
      body: { description: string; deadline?: string | null; priority?: "high" | "normal" },
      signal?: AbortSignal,
    ) => mutate<{ success: boolean; actionItem: ActionItem }>(
      `/api/emails/${emailId}/actions`,
      "POST",
      body,
      signal,
    ),
    patchActionItem: (
      id: number,
      body: {
        version: number;
        situation_id?: string | null;
        planned_for?: string | null;
        snoozed_until?: string | null;
        status?: "pending" | "done" | "skipped";
        description?: string;
        deadline?: string | null;
        priority?: "high" | "normal" | "low";
      },
      signal?: AbortSignal,
    ) => mutate<{ success: boolean; actionItem: ActionItem }>(
      `/api/action-items/${id}`,
      "PATCH",
      body,
      signal,
    ),
    situations: (
      filters: { status?: string; priority?: string; page_size?: number } = {},
      signal?: AbortSignal,
    ) => get<WorkspaceCollection<WorkspaceSituationDetail["situation"]>>(
      queryPath("/api/workspace/situations", {
        status: filters.status,
        priority: filters.priority,
        page_size: filters.page_size,
      }),
      signal,
    ),
    createSituation: (
      body: SituationCreateRequest,
      signal?: AbortSignal,
    ) => mutate<WorkspaceSituationDetail>(
      "/api/workspace/situations",
      "POST",
      { request_id: newWorkspaceRequestId(), ...body },
      signal,
    ),
    attachSituationEmail: (
      situationId: string,
      body: { expected_version: number; email_id: number },
      signal?: AbortSignal,
    ) => mutate<WorkspaceSituationDetail>(
      `/api/workspace/situations/${encodeURIComponent(situationId)}/emails`,
      "POST",
      { request_id: newWorkspaceRequestId(), ...body },
      signal,
    ),
    attachSituationThread: (
      situationId: string,
      body: { expected_version: number; thread_id: string },
      signal?: AbortSignal,
    ) => mutate<WorkspaceSituationDetail>(
      `/api/workspace/situations/${encodeURIComponent(situationId)}/threads`,
      "POST",
      { request_id: newWorkspaceRequestId(), ...body },
      signal,
    ),
    waitingCandidates: (limit = 20, signal?: AbortSignal) => get<{ items: WaitingCandidate[] }>(
      queryPath("/api/today/waiting-candidates", { limit }),
      signal,
    ),
    situationMatch: (
      params: { emailIds?: number[]; threadIds?: string[] },
      signal?: AbortSignal,
    ) => get<{ situation: MatchedOpenSituation | null }>(
      queryPath("/api/today/situation-match", {
        email_id: params.emailIds && params.emailIds.length > 0 ? params.emailIds.join(",") : undefined,
        thread_id: params.threadIds && params.threadIds.length > 0 ? params.threadIds.join(",") : undefined,
      }),
      signal,
    ),
    pendingActionItems: (signal?: AbortSignal) => get<{ items: ActionItem[] }>(
      "/api/action-items?status=pending",
      signal,
    ),
    dailyReports: (
      params: { limit?: number; beforeDate?: string } = {},
      signal?: AbortSignal,
    ) => get<{ items: DailyReportListItem[]; has_more: boolean }>(
      queryPath("/api/daily-reports", {
        limit: params.limit,
        before_date: params.beforeDate,
      }),
      signal,
    ),
    dailyReport: (runId: string, signal?: AbortSignal) => get<{ report: DailyReportDetail }>(
      `/api/daily-reports/${encodeURIComponent(runId)}`,
      signal,
    ),
    reviewDailyReport: (runId: string, reviewed = true, signal?: AbortSignal) => mutate<{
      success: boolean;
      report: DailyReportListItem;
    }>(
      `/api/daily-reports/${encodeURIComponent(runId)}/review`,
      "POST",
      { reviewed },
      signal,
    ),
  });
}

export type WorkspaceApi = ReturnType<typeof createWorkspaceApi>;
