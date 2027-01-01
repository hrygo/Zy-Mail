import React, { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { UiIcon, type UiIconName } from "./ui/SvgIcon";

import {
  backupIsFresh,
  clearDraftBackup,
  differingFieldLabels,
  PENDING_BACKUP_ID,
  readDraftBackup,
  writeDraftBackup,
  type ComposeDraftBackup,
} from "../compose-draft-backup";
import { buildEmailPreviewSrcDoc, sanitizeEmailHtml } from "../email-html";
import { getResolvedAppearanceTheme, subscribeAppearanceChanges, type ResolvedTheme } from "../utils/appearance";
import { MailboxPagination } from "./MailboxPagination";
import { ConfirmModal } from "./ConfirmModal";
import { parseContactString } from "./ContactHeader";
import { CountText, PageHeaderPortal, SubToolbar } from "./ui";
import { fetchMailDetail, type MailDetailLoader } from "./ThreadTimeline";
import { MailRecallApprovalView } from "./MailRecallApprovalView";
import { createWorkspaceApi, type WorkspaceApi, WorkspaceApiError } from "../workspace/api";
import type {
  AttachmentCandidate,
  HumanComposeCreateInput,
  HumanComposeSession,
  MailDraft,
  MailDraftApprovalRequest,
  MailDraftApprovalSummary,
  MailDraftCreateInput,
  MailDraftDeliveryResponse,
  MailDraftEvent,
  MailDraftMode,
  MailDraftPreview,
  MailDraftPreviewContent,
  MailDraftRevision,
  MailDraftRevisionInput,
  MailDraftStatus,
  MailDraftSummary,
  MailDraftUnverifiedResolution,
  MailRecallApprovalRequest,
  OriginalEmailSummary,
} from "../workspace/types";
import type { HumanComposeLaunch } from "./ComposeMailView";

export type MailDraftsApi = Pick<
  WorkspaceApi,
  "mailDrafts" | "mailDraft" | "reviseMailDraft" | "previewMailDraft" | "sendMailDraft" | "cancelMailDraft"
> &
  Partial<
    Pick<
      WorkspaceApi,
      | "mailDraftEvents"
      | "mailDraftRevision"
      | "createMailDraft"
      | "attachmentCandidates"
      | "mailDraftApprovalRequests"
      | "mailDraftApprovalRequest"
      | "approveMailDraftApprovalRequest"
      | "rejectMailDraftApprovalRequest"
      | "revokeMailDraftApprovals"
      | "mailRecallApprovalRequests"
      | "mailRecallApprovalRequest"
      | "approveMailRecallRequest"
      | "rejectMailRecallRequest"
      | "revokeMailRecallApprovals"
      | "verifyMailDraft"
      | "resolveUnverifiedMailDraft"
      | "emailByMid"
      | "humanComposeSessions"
      | "createHumanCompose"
      | "updateHumanCompose"
      | "discardHumanCompose"
    >
  >;

type AgentApprovalApi = Required<
  Pick<
    WorkspaceApi,
    | "mailDraftApprovalRequests"
    | "mailDraftApprovalRequest"
    | "approveMailDraftApprovalRequest"
    | "rejectMailDraftApprovalRequest"
    | "revokeMailDraftApprovals"
  >
>;

export type MailDraftsPanelProps = {
  api?: MailDraftsApi;
  initialComposeNew?: boolean;
  initialState?: MailDraftsNavigationState | null;
  onStateChange?: (state: MailDraftsNavigationState) => void;
  loadMailDetail?: MailDetailLoader;
  onOpenCompose?: (launch?: HumanComposeLaunch, composeId?: string) => void;
  onDashboardUpdate?: () => void;
  onNavigationGuardChange?: (guard: (() => Promise<boolean>) | null) => void;
};

type EditorState = {
  draftId: string;
  expectedRevisionId: string;
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  htmlBody: string;
  modeValue: MailDraftMode;
  replyToApiMid: string;
  replyTargetRfcMessageId: string;
  attachments: string;
};

type FilterCategory = "awaiting" | "personal" | "draft" | "done" | "exceptions";

function normalizeFilterCategory(value: unknown): FilterCategory | null {
  return value === "personal" || value === "awaiting" || value === "draft" || value === "done" || value === "exceptions"
    ? value
    : null;
}

function filterForDraftStatus(status: MailDraftStatus): FilterCategory {
  if (status === "awaiting_confirmation") return "awaiting";
  if (status === "draft" || status === "failed") return "draft";
  if (status === "sending" || status === "sent" || status === "sent_unverified") return "done";
  return "awaiting";
}

type DetailTab = "review" | "audit";

/** Navigation only: email contents and approval credentials never enter this snapshot. */
export type MailDraftsNavigationState = Readonly<{
  filter: FilterCategory;
  page: number;
  limit: number;
  selectedId: string | null;
  selectedPersonalId: string | null;
  activeTab: DetailTab;
  approvalRequestId: string | null;
  selectedRecallRequestId?: string | null;
}>;

const DRAFT_FILTERS: Array<{ value: FilterCategory; label: string }> = [
  { value: "awaiting", label: "待确认" },
  { value: "draft", label: "未完成" },
  { value: "done", label: "已发送" },
  { value: "personal", label: "我写的" },
  { value: "exceptions", label: "异常/撤回" },
];

type ExceptionListItem =
  | { kind: "recall"; id: string; sortPriority: number; updatedAt: string; request: MailRecallApprovalRequest }
  | { kind: "draft"; id: string; sortPriority: number; updatedAt: string; draft: MailDraftSummary }
  | { kind: "personal"; id: string; sortPriority: number; updatedAt: string; session: HumanComposeSession };

const RECALL_STATUS_LABELS: Record<MailRecallApprovalRequest["status"] | "changed", string> = {
  pending: "待批准",
  approved: "已批准",
  rejected: "已拒绝",
  revoked: "已取消批准",
  expired: "已过期",
  consumed: "批准已使用",
  changed: "目标已变更",
};

function effectiveRecallStatus(request: MailRecallApprovalRequest, now = Date.now()): MailRecallApprovalRequest["status"] | "changed" {
  if (request.status === "pending" || request.status === "approved") {
    const expiry = Date.parse(request.expires_at);
    if (request.expired || !Number.isFinite(expiry) || now >= expiry) return "expired";
    if (!request.binding_current || !request.preview) return "changed";
  }
  return request.status;
}

const STATUS_LABELS: Record<MailDraftStatus, string> = {
  draft: "未完成",
  awaiting_confirmation: "待确认",
  sending: "发送中",
  sent: "已发送",
  sent_unverified: "已发出 · 待确认",
  failed: "发送失败",
  cancelled: "已取消",
};

// Plain-language explanations for the review surface. They are intentionally
// written for people who never need to see internal error codes.
const VERIFY_FAILURE_LABELS: Record<string, string> = {
  reply_content_missing: "邮箱保存的已发送副本与草稿的排版显示略有差异（正文内容没有丢失）",
  signature_missing: "已发送副本里的签名与草稿不一致",
  signature_duplicate: "已发送副本里出现了重复的签名",
  signature_unexpected: "已发送副本里出现了草稿中没有的签名",
  server_identifier_missing: "这封邮件缺少发送回执信息",
  coremail_read_failed: "暂时无法连接邮箱读取已发送副本",
  server_read_failed: "邮箱里暂时还没有这封邮件的已发送副本",
  server_identity_mismatch: "找到的已发送副本和这封草稿对不上",
  reply_target_message_id_missing: "回复原信的关联信息不完整",
  in_reply_to_mismatch: "回复与原邮件的关联对不上",
  references_missing_target: "回复邮件缺少原邮件引用记录",
  reference_quote_missing: "已发送副本里没有保留原邮件引用",
  reference_quote_malformed: "已发送副本里的原邮件引用格式异常",
  reference_quote_duplicate: "已发送副本里出现了重复的原邮件引用",
  attachment_localization_pending: "附件还没有完整保存到本地",
};

const ATTACHMENT_REASON_LABELS: Record<string, string> = {
  SERVER_READBACK_MISSING: "邮箱返回的附件信息不完整",
  ATTACHMENT_NOT_FOUND: "找不到对应附件",
  ATTACHMENT_UPLOAD_FAILED: "附件上传没有完成",
  ATTACHMENT_DOWNLOAD_FAILED: "附件下载没有完成",
  ATTACHMENT_HASH_MISMATCH: "附件内容校验不一致",
};

const RESOLUTION_LABELS: Record<MailDraftUnverifiedResolution, { label: string; confirm: string; done: string }> = {
  confirm_sent: {
    label: "确认已发出",
    confirm: "请确认你在邮箱的「已发送」里能看到这封邮件。确认后只更新状态，不会再次发送。",
    done: "已标记为「已发送」。",
  },
  mark_failed: {
    label: "没有发出，退回修改",
    confirm: "确认这封邮件没有发出？退回后可以重新编辑或删除，不会自动发送。",
    done: "已退回为草稿，可以继续修改。",
  },
  dismiss: {
    label: "不再显示这条记录",
    confirm: "确认不再显示这条记录？这不会影响邮件本身，记录仍会保留。",
    done: "已从列表中移除这条记录。",
  },
};

const EVENT_TYPE_LABELS: Record<string, string> = {
  draft_created: "起草邮件",
  draft_revised: "修改内容",
  preview_generated: "准备发送",
  approval_requested: "请求同意发送",
  approval_granted: "同意发送",
  approval_rejected: "拒绝发送",
  approval_revoked: "撤回同意",
  delivery_started: "开始发送",
  delivery_sent: "发送成功",
  delivery_unverified: "已发出，待确认",
  delivery_failed: "发送失败",
  draft_cancelled: "删除草稿",
  created: "起草邮件",
  revised: "修改内容",
  approval_confirmed: "确认发送许可",
  confirmation_invalidated: "旧确认已失效",
  sending: "开始发送",
  sent: "发送成功",
  sent_unverified: "已发出，待确认",
  failed: "发送未完成",
  cancelled: "删除草稿",
};

const FALLBACK_MODE_LABELS: Record<string, string> = {
  new: "新邮件（new）",
  reply: "线程回复（reply）",
  "threaded-forward": "线程转发（threaded-forward）",
};

const BACKUP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// An awaiting_confirmation draft whose approval window already closed can no longer be sent;
// the list must say so instead of leaving a dead "待确认" behind. See ISS-048 W2.
function approvalExpired(summary: Pick<MailDraftSummary, "status" | "approval_expires_at">, now = Date.now()): boolean {
  if (summary.status !== "awaiting_confirmation") return false;
  if (!summary.approval_expires_at) return false;
  const expiresAt = Date.parse(summary.approval_expires_at);
  return Number.isFinite(expiresAt) && expiresAt <= now;
}

function getApprovalTimeRemaining(
  summary: Pick<MailDraftSummary, "status" | "approval_expires_at">,
  now = Date.now(),
): { expired: boolean; label: string } | null {
  if (summary.status !== "awaiting_confirmation" || !summary.approval_expires_at) return null;
  const expiresAt = Date.parse(summary.approval_expires_at);
  if (!Number.isFinite(expiresAt)) return null;

  const diffMs = expiresAt - now;
  if (diffMs <= 0) {
    return { expired: true, label: "确认已超时，请重新确认" };
  }

  const hours = Math.floor(diffMs / (1000 * 60 * 60));
  const minutes = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));

  if (hours > 24) {
    const days = Math.floor(hours / 24);
    return { expired: false, label: `${days} 天内可确认` };
  }
  if (hours > 0) {
    return { expired: false, label: `还剩 ${hours} 小时可确认` };
  }
  return { expired: false, label: `还剩 ${Math.max(1, minutes)} 分钟可确认` };
}

type AgentApprovalSummaryMeta = {
  pendingCount: number;
  approvedCount: number;
  nextExpiresAt: string | null;
  hasInvalidPending: boolean;
  totalCount: number;
};

const EMPTY_APPROVAL_SUMMARY: AgentApprovalSummaryMeta = {
  pendingCount: 0,
  approvedCount: 0,
  nextExpiresAt: null,
  hasInvalidPending: false,
  totalCount: 0,
};

function formatApprovalRemainingShort(expiresAt: string | null, now = Date.now()): string | null {
  if (!expiresAt) return null;
  const target = Date.parse(expiresAt);
  if (!Number.isFinite(target)) return null;
  const diffMs = target - now;
  if (diffMs <= 0) return "已超时";
  const hours = Math.floor(diffMs / (1000 * 60 * 60));
  const minutes = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));
  if (hours >= 24) return `剩 ${Math.floor(hours / 24)}d`;
  if (hours > 0) return `剩 ${hours}h`;
  return `剩 ${Math.max(1, minutes)}m`;
}

function sortDraftSummaries(summaries: MailDraftSummary[]): MailDraftSummary[] {
  return [...summaries].sort((left, right) => {
    const priorityOf = (status: MailDraftStatus) => (status === "awaiting_confirmation" ? 0 : status === "sent_unverified" ? 1 : 2);
    const leftPriority = priorityOf(left.status);
    const rightPriority = priorityOf(right.status);
    if (leftPriority !== rightPriority) return leftPriority - rightPriority;

    const leftUpdatedAt = Date.parse(left.updated_at);
    const rightUpdatedAt = Date.parse(right.updated_at);
    if (leftUpdatedAt !== rightUpdatedAt) return rightUpdatedAt - leftUpdatedAt;

    return right.draft_id.localeCompare(left.draft_id);
  });
}

const MODE_LABELS: Record<MailDraftMode, string> = {
  new: "新邮件",
  reply: "回复邮件",
  "threaded-forward": "转发邮件",
};

const SHORT_MODE_LABELS: Record<MailDraftMode, string> = {
  new: "新邮件",
  reply: "回复",
  "threaded-forward": "转发",
};

/**
 * A compose session stops being an editable, deletable draft once a send started: the server
 * accepts edits and discards only for `editing`/`failed`, because `sent_unverified` is delivery
 * history that may already sit in the recipient's mailbox. The detail view mirrors that rule
 * instead of offering buttons whose only outcome is a 409.
 */
const PERSONAL_EDITABLE_STATUSES = new Set<string>(["editing", "failed"]);

function DraftNotices({ error, message }: { error: string | null; message: string | null }) {
  return (
    <>
      {error && (
        <div className="mail-draft-error" role="alert">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <circle cx="12" cy="12" r="10" />
            <line x1="12" y1="8" x2="12" y2="12" />
            <line x1="12" y1="16" x2="12.01" y2="16" />
          </svg>
          <span>{error}</span>
        </div>
      )}
      {message && (
        <div className="mail-draft-message" role="status" aria-live="polite">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
            <polyline points="22 4 12 14.01 9 11.01" />
          </svg>
          <span>{message}</span>
        </div>
      )}
    </>
  );
}

const EMAIL_ATTACHMENT_REF_PATTERN = /^email_attachment:(\d+)$/u;

function emailAttachmentIds(value: string): Set<number> {
  const ids = new Set<number>();
  for (const line of value.split("\n")) {
    const match = EMAIL_ATTACHMENT_REF_PATTERN.exec(line.trim());
    if (match) ids.add(Number(match[1]));
  }
  return ids;
}

function attachmentRefLines(value: string): Set<string> {
  const lines = new Set<string>();
  for (const line of value.split("\n")) {
    const trimmed = line.trim();
    if (trimmed) lines.add(trimmed);
  }
  return lines;
}

function isAttachmentCandidatePresent(value: string, candidate: AttachmentCandidate): boolean {
  if (emailAttachmentIds(value).has(candidate.attachment_id)) return true;
  const resourceId = candidate.resource_id?.trim();
  return Boolean(resourceId && attachmentRefLines(value).has(resourceId));
}

function appendEmailAttachmentRef(value: string, candidate: AttachmentCandidate): string {
  if (isAttachmentCandidatePresent(value, candidate)) return value;
  const trimmed = value.replace(/\s+$/u, "");
  const reference = `email_attachment:${candidate.attachment_id}`;
  return trimmed ? `${trimmed}\n${reference}` : reference;
}

function splitValues(value: string): string[] {
  const seen = new Set<string>();
  return value
    .split(/[;,，；\n]/u)
    .map((item) => item.trim())
    .filter((item) => {
      if (!item || seen.has(item)) return false;
      seen.add(item);
      return true;
    });
}

function editorFromDraft(draft: MailDraft): EditorState | null {
  const revision = draft.current_revision;
  if (!revision) return null;
  return {
    draftId: draft.draft_id,
    expectedRevisionId: revision.revision_id,
    to: revision.to.join(", "),
    cc: revision.cc.join(", "),
    bcc: revision.bcc.join(", "),
    subject: revision.subject,
    htmlBody: revision.html_body,
    modeValue: revision.mode,
    replyToApiMid: revision.reply_to_api_mid || "",
    replyTargetRfcMessageId: revision.reply_target_rfc_message_id || "",
    attachments: revision.attachments.map((attachment) => attachment.resource_id).join("\n"),
  };
}

function editorToRevisionInput(editor: EditorState): MailDraftRevisionInput {
  const replyToApiMid = editor.replyToApiMid.trim();
  const replyTargetRfcMessageId = editor.replyTargetRfcMessageId.trim();
  return {
    expected_revision_id: editor.expectedRevisionId,
    to: splitValues(editor.to),
    cc: splitValues(editor.cc),
    bcc: splitValues(editor.bcc),
    subject: editor.subject,
    html_body: editor.htmlBody,
    mode: editor.modeValue,
    reply_to_api_mid: replyToApiMid || null,
    reply_target_rfc_message_id: replyTargetRfcMessageId || null,
    attachments: splitValues(editor.attachments),
  };
}

function summaryFromDraft(draft: MailDraft): MailDraftSummary {
  const revision = draft.current_revision;
  return {
    schema_version: 1,
    draft_id: draft.draft_id,
    version: draft.version,
    status: draft.status,
    current_revision_id: draft.current_revision_id,
    subject: revision?.subject || null,
    to: revision?.to || [],
    cc: revision?.cc || [],
    bcc: revision?.bcc || [],
    mode: revision?.mode || null,
    reply_to_api_mid: revision?.reply_to_api_mid || null,
    reply_target_rfc_message_id: revision?.reply_target_rfc_message_id || null,
    content_hash: revision?.content_hash || null,
    attachment_count: revision?.attachments.length || 0,
    approved_revision_id: draft.approved_revision_id,
    approved_content_hash: draft.approved_content_hash,
    approval_expires_at: draft.approval_expires_at,
    approval_confirmed_at: draft.approval_confirmed_at,
    sent_api_mid: draft.sent_api_mid,
    sent_rfc_message_id: draft.sent_rfc_message_id,
    last_error_code: draft.last_error_code,
    last_error_at: draft.last_error_at,
    created_at: draft.created_at,
    updated_at: draft.updated_at,
  };
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "大小未知";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatRecipientSummary(to: string[], cc?: string[], bcc?: string[]): string {
  const toPart = to.length === 0 ? "未填写收件人" : to.length === 1 ? to[0] : `${to[0]} 等 ${to.length} 人`;
  const extras: string[] = [];
  if (cc && cc.length > 0) extras.push(`抄送 ${cc.length}`);
  if (bcc && bcc.length > 0) extras.push(`密送 ${bcc.length}`);
  return extras.length > 0 ? `${toPart} · ${extras.join(" · ")}` : toPart;
}

function formatAttachmentSummary(attachments: Array<{ filename: string }>): string {
  if (attachments.length === 0) return "无附件";
  if (attachments.length === 1) return attachments[0].filename;
  return `${attachments[0].filename} 等 ${attachments.length} 个`;
}

const BEIJING_TIMEZONE = "Asia/Shanghai";

const BEIJING_DATETIME_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: BEIJING_TIMEZONE,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

/** Format an ISO timestamp in explicit Asia/Shanghai (UTC+8) Beijing time for token expiry and TTL UI. */
function formatBeijingDateTime(dateStr: string | null | undefined): string {
  if (!dateStr) return "—";
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return dateStr;
  const parts = Object.fromEntries(
    BEIJING_DATETIME_FORMATTER.formatToParts(d)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second} (北京时间)`;
}

function formatDate(dateStr: string | null | undefined): string {
  if (!dateStr) return "—";
  try {
    const d = new Date(dateStr);
    if (Number.isNaN(d.getTime())) return dateStr;
    return d.toLocaleString("zh-CN", {
      timeZone: BEIJING_TIMEZONE,
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return dateStr;
  }
}

const ATTACHMENT_FORM_HINT = "请填写 rs_… 资源 ID 或 email_attachment:<附件ID>；本地文件请到「撰写」页面上传。";

const DRAFT_ERROR_MESSAGES: Record<string, string> = {
  DRAFT_ATTACHMENT_ID_INVALID: `附件引用无效：${ATTACHMENT_FORM_HINT}`,
  DRAFT_ATTACHMENT_NOT_FOUND: `附件资源不存在：${ATTACHMENT_FORM_HINT}`,
  DRAFT_ATTACHMENT_UNAVAILABLE: `附件资源不可用：${ATTACHMENT_FORM_HINT}`,
  DRAFT_APPROVAL_NOT_PENDING: "这封邮件的状态有变化，请刷新后再试。",
  DRAFT_STATE_CONFLICT: "这封邮件的状态有变化，请刷新后再试。",
  DRAFT_REVISION_CONFLICT: "这封邮件的内容有变化，请刷新后再试。",
  DRAFT_APPROVAL_BINDING_INVALID: "邮件内容有变化，请重新核对后再发送。",
  DRAFT_APPROVAL_TOKEN_INVALID: "发送确认已失效，请重新核对后再发送。",
  DRAFT_APPROVAL_EXPIRED: "发送确认已过期，请重新核对后再发送。",
  APPROVAL_TOKEN_EXPIRED: "发送确认已过期，请重新核对后再发送。",
  APPROVAL_TOKEN_INVALID: "发送确认已失效，请重新核对后再发送。",
  APPROVAL_CONTENT_MISMATCH: "邮件内容有变化，请重新核对后再发送。",
  APPROVAL_FORCE_REQUIRED: "这个收件人需要额外确认，请先勾选确认项再发送。",
  DRAFT_APPROVAL_ALREADY_CONFIRMED: "这次发送确认已经用过，请重新核对后再发送。",
  DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE: "云端原邮件已删除或无法定位，无法继续按原线程回复。",
  DRAFT_DELIVERY_REPLY_TARGET_CHANGED: "云端原邮件标识发生变化，请核对后重新准备发送。",
};

function safeErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof WorkspaceApiError) {
    const mapped = Object.hasOwn(DRAFT_ERROR_MESSAGES, error.code) ? DRAFT_ERROR_MESSAGES[error.code] : undefined;
    if (mapped) return mapped;
  }
  if (error instanceof Error && "status" in error && typeof (error as { status?: unknown }).status === "number") {
    const status = (error as { status: number }).status;
    if (status === 409) return "这封邮件的状态有变化，请刷新后再试。";
    if (status === 404) return "这封邮件不存在或已被删除。";
  }
  return fallback;
}

function actorLabel(actor: string | null | undefined): string {
  const value = (actor ?? "").trim();
  if (!value || value === "local_user") return "你";
  if (/^agent[:/]/iu.test(value)) return "AI 助手";
  return value;
}

function isAgentActor(actor: string | null | undefined): boolean {
  return /^agent[:/]/iu.test((actor ?? "").trim());
}

function RecipientChips({ label, values }: { label: string; values: string[] }) {
  const [copiedEmail, setCopiedEmail] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const tone = label === "收件人" ? "to" : label === "抄送" ? "cc" : "bcc";
  const contacts = useMemo(
    () => values.flatMap((v) => parseContactString(v)),
    [values],
  );

  const handleCopySingle = (email: string) => {
    if (!email) return;
    void navigator.clipboard?.writeText(email);
    setCopiedEmail(email);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedEmail(null);
      copyTimerRef.current = null;
    }, 1800);
  };

  return (
    <div className="mail-draft-recipient-row">
      <dt>
        <span className={`mail-draft-recipient-badge mail-draft-recipient-badge--${tone}`}>
          {tone === "to" ? (
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
              <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
              <circle cx="12" cy="7" r="4" />
            </svg>
          ) : tone === "cc" ? (
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
              <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
              <circle cx="9" cy="7" r="4" />
              <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
              <path d="M16 3.13a4 4 0 0 1 0 7.75" />
            </svg>
          ) : (
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
              <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94" />
              <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19" />
              <line x1="1" y1="1" x2="23" y2="23" />
            </svg>
          )}
          <span>{contacts.length > 0 ? `${label} (${contacts.length} 人)` : label}</span>
        </span>
      </dt>
      <dd>
        {contacts.length ? (
          <div className="mail-draft-chips-group">
            {contacts.map((contact, i) => {
              const isCopied = copiedEmail === contact.email;
              return (
                <button
                  key={`${contact.email}-${i}`}
                  type="button"
                  className={`mail-draft-chip mail-draft-chip--contact ${isCopied ? "mail-draft-chip--copied" : ""}`}
                  onClick={() => handleCopySingle(contact.email)}
                  title={isCopied ? `已复制: ${contact.email}` : `点击复制: ${contact.email}`}
                  aria-label={`复制 ${contact.name} 的邮箱 ${contact.email}`}
                >
                  <span
                    className="mail-draft-chip__avatar"
                    style={{ background: contact.color }}
                    aria-hidden="true"
                  >
                    {contact.initial}
                  </span>
                  <strong className="mail-draft-chip__name">{contact.name}</strong>
                  <span className="mail-draft-chip__email">&lt;{contact.email}&gt;</span>
                  {isCopied && <span className="mail-draft-chip__copied">✓ 已复制</span>}
                </button>
              );
            })}
          </div>
        ) : (
          <span className="mail-draft-chip-empty">—</span>
        )}
      </dd>
    </div>
  );
}

function AttachmentsList({ attachments }: { attachments: Array<{ filename: string; media_type: string; size: number }> }) {
  if (!attachments.length) return <p className="mail-draft-muted">无附件</p>;
  return (
    <ul className="mail-draft-attachments">
      {attachments.map((attachment, index) => (
        <li key={`${attachment.filename}-${index}`}>
          <div className="mail-draft-attachment-info">
            <svg className="mail-draft-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
            </svg>
            <span className="mail-draft-attachment-name">{attachment.filename}</span>
          </div>
          <small className="mail-draft-attachment-meta">
            {attachment.media_type} · {formatBytes(attachment.size)}
          </small>
        </li>
      ))}
    </ul>
  );
}

function VisualBodyEditor({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
}) {
  const editorRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const element = editorRef.current;
    if (!element) return;
    const safeHtml = sanitizeEmailHtml(value);
    if (element.innerHTML !== safeHtml) element.innerHTML = safeHtml;
  }, [value]);

  return (
    <div
      ref={editorRef}
      className="mail-draft-visual-editor"
      contentEditable={!disabled}
      role="textbox"
      aria-label="正文内容"
      aria-multiline="true"
      data-testid="mail-draft-body-editor"
      suppressContentEditableWarning
      onInput={(event) => {
        const safeHtml = sanitizeEmailHtml(event.currentTarget.innerHTML);
        if (event.currentTarget.innerHTML !== safeHtml) event.currentTarget.innerHTML = safeHtml;
        onChange(safeHtml);
      }}
    />
  );
}

const APPROVAL_STATUS_LABELS: Record<MailDraftApprovalSummary["status"], string> = {
  pending: "等你确认",
  approved: "已同意，等待 AI 助手发送",
  rejected: "你已拒绝",
  revoked: "已撤回",
  expired: "已过期",
  consumed: "已发送",
};

const APPROVAL_SOURCE_LABELS: Record<string, string> = {
  mcp_send: "MCP 自动发送",
  cli_send: "命令行发送",
};

type ApprovalPreflightState = "pass" | "warn" | "fail" | "neutral";

type ApprovalPreflightCheck = {
  id: "binding" | "recipients" | "thread" | "signature" | "validity";
  state: ApprovalPreflightState;
  label: string;
};

function formatApprovalCountdown(expiresAt: string | null, now = Date.now()): string | null {
  if (!expiresAt) return null;
  const target = Date.parse(expiresAt);
  if (!Number.isFinite(target)) return null;
  const diffMs = target - now;
  if (diffMs <= 0) return "已超时";
  if (diffMs <= 60 * 60 * 1000) {
    const totalSeconds = Math.ceil(diffMs / 1000);
    const mm = String(Math.floor(totalSeconds / 60)).padStart(2, "0");
    const ss = String(totalSeconds % 60).padStart(2, "0");
    return `剩 ${mm}:${ss}`;
  }
  const hours = Math.floor(diffMs / (1000 * 60 * 60));
  if (hours >= 24) return `剩 ${Math.floor(hours / 24)}d`;
  return `剩 ${hours}h`;
}

function formatProtectedRecipientSummary(preview: MailDraftPreviewContent | undefined): string {
  if (!preview) return "";
  const all = [...(preview.to || []), ...(preview.cc || []), ...(preview.bcc || [])]
    .map((v) => String(v || "").trim())
    .filter(Boolean);
  const unique = Array.from(new Set(all));
  if (unique.length === 0) return "";
  if (unique.length <= 3) return `（${unique.join("、")}）`;
  return `（${unique.slice(0, 3).join("、")} 等）`;
}

function formatShortContentHash(hash: string | null | undefined): string | null {
  const trimmed = String(hash || "").trim();
  if (!trimmed) return null;
  const body = trimmed.replace(/^sha256:/i, "");
  if (!body) return null;
  if (body.length > 14) return `${body.slice(0, 8)}…${body.slice(-4)}`;
  return body;
}

function buildApprovalPreflightChecks(
  detail: MailDraftApprovalRequest,
  forceAck: boolean,
): ApprovalPreflightCheck[] {
  const bindingCheck: ApprovalPreflightCheck = detail.binding_current
    ? { id: "binding", state: "pass", label: "内容修订已锁定" }
    : { id: "binding", state: "fail", label: "内容已变更，请求失效" };

  const recipientsCheck: ApprovalPreflightCheck = !detail.force_required
    ? { id: "recipients", state: "pass", label: "收件人保护已通过" }
    : (detail.force_approved || forceAck)
      ? { id: "recipients", state: "pass", label: "受保护收件人已确认" }
      : { id: "recipients", state: "warn", label: "受保护收件人需勾选" };

  const mode = detail.preview?.mode;
  const threadCheck: ApprovalPreflightCheck = (mode === "reply" || mode === "threaded-forward")
    ? detail.preview?.reply_target_resolved === true
      ? { id: "thread", state: "pass", label: mode === "reply" ? "回复原线程已绑定" : "转发原线程已绑定" }
      : detail.preview?.reply_target_resolved === false
        ? { id: "thread", state: "fail", label: "原邮件未在本机定位" }
        : { id: "thread", state: "neutral", label: "线程模式 · 请核对原信" }
    : { id: "thread", state: "pass", label: "新建邮件模式" };

  const signatureCheck: ApprovalPreflightCheck = detail.binding_current && Boolean(detail.preview?.html?.trim())
    ? { id: "signature", state: "pass", label: "正文与签名已核验" }
    : { id: "signature", state: "neutral", label: "正文待核对" };

  const attachmentCount = detail.preview?.attachments?.length ?? 0;
  const validityCheck: ApprovalPreflightCheck = detail.status === "pending" && detail.expired
    ? { id: "validity", state: "fail", label: "批准请求已超时" }
    : attachmentCount > 0
      ? { id: "validity", state: "pass", label: `${attachmentCount} 个附件已锁定` }
      : { id: "validity", state: "pass", label: "有效期内 · 无附件" };

  return [bindingCheck, recipientsCheck, threadCheck, signatureCheck, validityCheck];
}

function preflightIconName(state: ApprovalPreflightState): "check-circle" | "alert-triangle" | "x-circle" | "clock" {
  if (state === "pass") return "check-circle";
  if (state === "warn") return "alert-triangle";
  if (state === "fail") return "x-circle";
  return "clock";
}

const DRAFT_ID_PATTERN = /^dr_[A-Za-z0-9_-]{1,120}$/u;
const APPROVAL_REQUEST_ID_PATTERN = /^req_[A-Za-z0-9_-]{1,120}$/u;

/**
 * A deep link carries object IDs only.
 *
 * There is deliberately no token, no LocalSession and no one-time auth link in
 * the URL: an approval request ID is a locator, and following a link must never
 * grant anything. Opening the page only ever *shows* the request.
 *
 * `zy-mail://draft/<draft_id>/approve` carries only the draft locator, so the
 * request id is optional; when present it must still be a well-formed req_ id.
 */
function readApprovalDeepLink(): { draftId: string; requestId: string | null } | null {
  if (typeof window === "undefined") return null;
  const params = new URLSearchParams(window.location.search);
  const draftId = params.get("mail_draft_id") ?? "";
  const requestId = params.get("mail_approval_request_id") ?? "";
  if (!DRAFT_ID_PATTERN.test(draftId)) return null;
  if (requestId && !APPROVAL_REQUEST_ID_PATTERN.test(requestId)) return null;
  return { draftId, requestId: requestId || null };
}

/**
 * The human approval surface for agent-initiated sends.
 *
 * "批准由 Agent 发送" grants permission and nothing else. Sending stays a
 * separate, later act performed by the agent, so consent is recorded by one
 * click and the irreversible step is not fused to it.
 */
function AgentApprovalSection({
  api,
  draftId,
  initialRequestId,
  expanded = true,
  onDetailChange,
  onRequestChange,
  onSummaryChange,
  externalBusy = false,
  tryBeginOperation,
  finishOperation,
  readOnly = false,
  onRequestEdit,
}: {
  api: AgentApprovalApi;
  draftId: string;
  initialRequestId: string | null;
  expanded?: boolean;
  onDetailChange?: (hasDetail: boolean) => void;
  onRequestChange?: (requestId: string) => void;
  onSummaryChange?: (summary: AgentApprovalSummaryMeta) => void;
  externalBusy?: boolean;
  tryBeginOperation: () => boolean;
  finishOperation: () => void;
  readOnly?: boolean;
  onRequestEdit?: () => void;
}) {
  const [requests, setRequests] = useState<MailDraftApprovalSummary[]>([]);
  const [detail, setDetail] = useState<MailDraftApprovalRequest | null>(null);
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [operationBusy, setBusy] = useState(false);
  const busy = operationBusy || externalBusy;
  const [forceAck, setForceAck] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const listGenerationRef = useRef(0);
  const detailGenerationRef = useRef(0);
  const openedRequestRef = useRef<string | null>(null);

  useEffect(() => {
    detailGenerationRef.current += 1;
    openedRequestRef.current = null;
    setRequests([]);
    setDetail(null);
    setForceAck(false);
    setConfirmRevoke(false);
    setError(null);
    setListError(null);
    setRequestError(null);
    setMessage(null);
    setUnavailable(false);
    onDetailChange?.(false);
    return () => {
      listGenerationRef.current += 1;
      detailGenerationRef.current += 1;
    };
  }, [draftId, onDetailChange]);

  useEffect(() => {
    onDetailChange?.(Boolean(detail && !detailLoading));
  }, [detail, detailLoading, onDetailChange]);

  useEffect(() => {
    if (!detail || (detail.status !== "pending" && detail.status !== "approved") || detail.expired) {
      return undefined;
    }
    const targetMs = Date.parse(detail.expires_at);
    if (!Number.isFinite(targetMs)) return undefined;
    const remaining = targetMs - Date.now();
    if (remaining <= 0 || remaining > 60 * 60 * 1000) return undefined;
    setNowMs(Date.now());
    const ticker = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(ticker);
  }, [detail]);

  useEffect(() => {
    if (!onSummaryChange) return;
    const pending = requests.filter((item) => item.status === "pending");
    const validPending = pending.filter((item) => !item.expired && item.binding_current);
    const nextExpiresAt = validPending
      .map((item) => item.expires_at)
      .filter((value): value is string => Boolean(value))
      .sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;
    onSummaryChange({
      pendingCount: pending.length,
      approvedCount: requests.filter((item) => item.status === "approved").length,
      nextExpiresAt,
      hasInvalidPending: pending.some((item) => item.expired || !item.binding_current),
      totalCount: requests.length,
    });
  }, [requests, onSummaryChange]);

  const loadRequests = useCallback(async () => {
    const generation = ++listGenerationRef.current;
    setLoading(true);
    try {
      const result = await api.mailDraftApprovalRequests(draftId);
      if (listGenerationRef.current !== generation) return;
      setRequests(result.data || []);
      setUnavailable(false);
      setListError(null);
    } catch (caught) {
      if (listGenerationRef.current !== generation) return;
      setRequests([]);
      // An older server without these routes is a missing capability, not a
      // failure worth shouting about on every draft.
      if (caught instanceof WorkspaceApiError && caught.status === 404) {
        setUnavailable(true);
        setListError(null);
        return;
      }
      setListError(safeErrorMessage(caught, "暂时无法加载发送请求。"));
    } finally {
      if (listGenerationRef.current === generation) setLoading(false);
    }
  }, [api, draftId]);

  const openRequest = useCallback(async (requestId: string) => {
    const generation = ++detailGenerationRef.current;
    openedRequestRef.current = requestId;
    onRequestChange?.(requestId);
    setDetailLoading(true);
    setForceAck(false);
    setError(null);
    setRequestError(null);
    setMessage(null);
    try {
      const result = await api.mailDraftApprovalRequest(draftId, requestId);
      if (detailGenerationRef.current !== generation) return;
      setDetail(result);
    } catch (caught) {
      if (detailGenerationRef.current !== generation) return;
      setDetail(null);
      setRequestError(safeErrorMessage(caught, "无法加载这条发送请求。"));
    } finally {
      if (detailGenerationRef.current === generation) setDetailLoading(false);
    }
  }, [api, draftId, onRequestChange]);

  useEffect(() => {
    void loadRequests();
  }, [loadRequests]);

  useEffect(() => {
    if (initialRequestId && openedRequestRef.current !== initialRequestId) void openRequest(initialRequestId);
  }, [initialRequestId, openRequest]);

  const handleApprove = async () => {
    if (!detail || busy || readOnly || !detail.actionable) return;
    const forceRequired = detail.force_required === true;
    if (forceRequired && !forceAck) return;
    if (!tryBeginOperation()) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const result = await api.approveMailDraftApprovalRequest(draftId, detail.approval_request_id, {
        expected_revision_id: detail.revision_id,
        expected_content_hash: detail.content_hash,
        force_approved: forceRequired ? forceAck : false,
      });
      setDetail(result);
      setForceAck(false);
      setMessage("已同意。邮件还没有发出，AI 助手会在下一轮对话中发送这封邮件。");
      void loadRequests();
    } catch (caught) {
      setError(safeErrorMessage(caught, "暂时无法同意，请稍后再试。"));
    } finally {
      setBusy(false);
      finishOperation();
    }
  };

  const handleReject = async () => {
    if (!detail || busy || readOnly || detail.status !== "pending") return;
    if (!tryBeginOperation()) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const result = await api.rejectMailDraftApprovalRequest(draftId, detail.approval_request_id);
      setDetail(result);
      setMessage("已拒绝。AI 助手不会发送这封邮件。");
      void loadRequests();
    } catch (caught) {
      setError(safeErrorMessage(caught, "暂时无法拒绝，请稍后再试。"));
    } finally {
      setBusy(false);
      finishOperation();
    }
  };

  const handleRevoke = async () => {
    if (busy || readOnly) return;
    if (!tryBeginOperation()) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const result = await api.revokeMailDraftApprovals(draftId, "revoked_by_user");
      setMessage(`已撤回 ${result.revoked} 条同意。AI 助手不会再发送这封邮件。`);
      setConfirmRevoke(false);
      void loadRequests();
      if (detail) void openRequest(detail.approval_request_id);
    } catch (caught) {
      setError(safeErrorMessage(caught, "暂时无法撤回，请稍后再试。"));
    } finally {
      setBusy(false);
      finishOperation();
    }
  };

  if (!expanded) {
    return null;
  }

  if (unavailable) {
    return (
      <div id="mail-draft-agent-approval-panel" className="mail-draft-agent-approval" data-testid="mail-draft-agent-approval">
        <DraftNotices error={null} message="当前版本暂不支持查看发送请求，请更新应用后再试。" />
      </div>
    );
  }

  if (loading && requests.length === 0) {
    return (
      <div id="mail-draft-agent-approval-panel" className="mail-draft-agent-approval" data-testid="mail-draft-agent-approval">
        <p className="mail-draft-muted">正在加载发送请求…</p>
      </div>
    );
  }

  if (requests.length === 0 && !detail && !detailLoading && !error && !listError && !requestError && !initialRequestId) {
    return null;
  }

  const revocable = !readOnly && requests.some((item) => item.status === "approved");
  const forceRequired = detail?.force_required === true;
  const pendingRequests = requests.filter((item) => item.status === "pending");
  const historyRequests = requests.filter((item) => item.status !== "pending");

  const requestRow = (item: MailDraftApprovalSummary) => {
    const expiredPending = item.status === "pending" && (item.expired || !item.binding_current);
    const title = item.status === "pending"
      ? expiredPending
        ? item.binding_current
          ? "确认时间已过"
          : "邮件内容有变化，这条请求已失效"
        : "待你确认"
      : APPROVAL_STATUS_LABELS[item.status];
    const meta = item.status === "pending"
      ? expiredPending
        ? "请让 AI 助手重新发起请求"
        : `请在 ${formatDate(item.expires_at)} 前确认`
      : `发起于 ${formatDate(item.created_at)}`;
    const inlineRevocable = !readOnly && item.status === "approved";
    return (
      <li key={item.approval_request_id} className="mail-draft-approval-list-item">
        <button
          type="button"
          className={`mail-draft-approval-row ${detail?.approval_request_id === item.approval_request_id ? "active" : ""}`}
          data-testid={`mail-draft-approval-open-${item.approval_request_id}`}
          aria-pressed={detail?.approval_request_id === item.approval_request_id}
          onClick={() => void openRequest(item.approval_request_id)}
          disabled={busy}
        >
          <span className={`mail-draft-status mail-draft-status--${expiredPending ? "expired" : item.status}`}>
            {expiredPending ? (item.binding_current ? "已超时" : "已失效") : APPROVAL_STATUS_LABELS[item.status]}
          </span>
          <span className="mail-draft-approval-row__copy">
            <strong>{title}</strong>
            <span className="mail-draft-approval-row__meta">{meta}</span>
          </span>
          <span className="mail-draft-approval-row__action">
            {detail?.approval_request_id === item.approval_request_id ? "正在查看" : "查看"}
          </span>
        </button>
        {inlineRevocable && (
          <button
            type="button"
            className="btn btn-ghost btn-xs mail-draft-approval-row__revoke"
            data-testid={`mail-draft-approval-revoke-${item.approval_request_id}`}
            disabled={busy}
            onClick={() => setConfirmRevoke(true)}
          >
            取消批准
          </button>
        )}
      </li>
    );
  };

  return (
    <section
      id="mail-draft-agent-approval-panel"
      className="mail-draft-agent-approval mail-draft-action-card"
      data-testid="mail-draft-agent-approval"
      aria-labelledby="mail-draft-agent-approval-title"
    >
      <div className="mail-draft-action-card__header">
        <div className="mail-draft-action-card__heading">
          <h2 id="mail-draft-agent-approval-title">AI 助手想发送这封邮件</h2>
          <p>
            {readOnly
              ? "这封邮件已经处理过，这里只能查看当时的记录。"
              : "同意后，由 AI 助手在下一轮对话中发出；本页面不会发送任何邮件。"}
          </p>
        </div>
        {revocable && !confirmRevoke && (
          <button
            type="button"
            className="btn btn-ghost btn-xs"
            onClick={() => setConfirmRevoke(true)}
            disabled={busy}
          >
            撤回同意
          </button>
        )}
        {revocable && confirmRevoke && (
          <span className="mail-draft-cancel-confirm-label">
            确定撤回？
            <button
              type="button"
              className="btn btn-danger btn-xs"
              onClick={handleRevoke}
              disabled={busy}
            >
              确认撤回
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              onClick={() => setConfirmRevoke(false)}
              disabled={busy}
            >
              先不撤回
            </button>
          </span>
        )}
      </div>

      <DraftNotices error={requestError || error || listError} message={message} />
      {requestError && initialRequestId && (
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void openRequest(initialRequestId)} disabled={busy}>
          重新加载这条请求
        </button>
      )}

      {pendingRequests.length > 0 && (
        <ul className="mail-draft-approval-list">
          {pendingRequests.map(requestRow)}
        </ul>
      )}

      {historyRequests.length > 0 && (
        <details key={`${draftId}:approval-history`} className="mail-draft-section-disclosure">
          <summary>
            <span>以前的请求（{historyRequests.length} 条）</span>
            <span className="mail-draft-meta-disclosure-count">可查看当时的记录</span>
          </summary>
          <div className="mail-draft-section-disclosure-body">
            <ul className="mail-draft-approval-list">
              {historyRequests.map(requestRow)}
            </ul>
          </div>
        </details>
      )}

      {detailLoading && <p className="mail-draft-muted">正在加载请求内容…</p>}

      {detail && !detailLoading && (() => {
        const shortHash = formatShortContentHash(detail.content_hash);
        const remainingShort = (detail.status === "pending" || detail.status === "approved") && !detail.expired
          ? formatApprovalCountdown(detail.expires_at, nowMs)
          : null;
        const preflightChecks = buildApprovalPreflightChecks(detail, forceAck);
        const protectedSummary = formatProtectedRecipientSummary(detail.preview);
        return (
        <div className="mail-draft-approval-detail" data-testid="mail-draft-approval-detail">
          <div className="mail-draft-approval-lockbar" data-testid="mail-draft-approval-lockbar">
            <div className="mail-draft-approval-lockbar__status">
              <span className={`mail-draft-status mail-draft-status--${detail.status}`}>
                {APPROVAL_STATUS_LABELS[detail.status]}
              </span>
              {remainingShort && (
                <span className="mail-draft-approval-lockbar__ttl" data-tabular="true">
                  <UiIcon name="clock" size={12} /> 有效期 {remainingShort}
                </span>
              )}
            </div>
            {shortHash && (
              <code className="mail-draft-approval-lockbar__hash" title={detail.content_hash}>
                sha256:{shortHash}
              </code>
            )}
          </div>

          <ul
            className="mail-draft-preflight-strip"
            data-testid="mail-draft-approval-preflight"
            aria-label="发送前安全预检"
          >
            {preflightChecks.map((check) => (
              <li
                key={check.id}
                className={`mail-draft-preflight-item mail-draft-preflight-item--${check.state}`}
                data-check-id={check.id}
                data-check-state={check.state}
                title={check.label}
              >
                <UiIcon name={preflightIconName(check.state)} size={13} />
                <span>{check.label}</span>
              </li>
            ))}
          </ul>

          {!detail.binding_current ? (
            <div className="mail-draft-action-note mail-draft-action-note--warning">
              <span>这封邮件后来被改过，这条请求已经失效，不能再同意。请让 AI 助手重新发起请求。</span>
              {onRequestEdit && !readOnly && (
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  data-testid="mail-draft-agent-approval-return-edit"
                  disabled={busy}
                  onClick={onRequestEdit}
                >
                  退回修订
                </button>
              )}
            </div>
          ) : (
            <>
              <div className="mail-draft-approval-target">
                <div className="mail-draft-approval-target__heading">
                  <span className="mail-draft-approval-target__label">这次请求针对的内容</span>
                </div>
                {detail.preview ? (
                  <>
                    <dl className="mail-draft-meta mail-draft-meta--clean">
                      <RecipientChips label="收件人" values={detail.preview.to} />
                      {detail.preview.cc.length > 0 && <RecipientChips label="抄送" values={detail.preview.cc} />}
                      {detail.preview.bcc.length > 0 && <RecipientChips label="密送" values={detail.preview.bcc} />}
                      <div className="mail-draft-recipient-row">
                        <dt>主题</dt>
                        <dd>
                          <strong>{detail.preview.subject || "（无主题）"}</strong>
                        </dd>
                      </div>
                    </dl>
                    {detail.preview.attachments && detail.preview.attachments.length > 0 && (
                      <p className="mail-draft-approval-target__attachments">
                        附件（{detail.preview.attachments.length} 个）：{formatAttachmentSummary(detail.preview.attachments)}
                      </p>
                    )}
                  </>
                ) : (
                  <p className="mail-draft-muted">这封邮件的内容暂时无法显示。</p>
                )}
                <p className="mail-draft-muted">请对照下方的邮件内容核对，确认一致后再决定。</p>
              </div>

              {forceRequired && (
                <div className="mail-draft-force-confirmation">
                  <label htmlFor="mail-draft-agent-approval-force">
                    <input
                      id="mail-draft-agent-approval-force"
                      type="checkbox"
                      data-testid="mail-draft-agent-approval-force"
                      checked={forceAck}
                      onChange={(event) => setForceAck(event.currentTarget.checked)}
                      disabled={busy || readOnly}
                    />
                    这个收件人在受保护名单中{protectedSummary}。我确认仍要发送给这个收件人。
                  </label>
                </div>
              )}

              <div className="mail-draft-confirm-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-md"
                  data-testid="mail-draft-agent-approval-approve"
                  onClick={handleApprove}
                  disabled={busy || readOnly || !detail.actionable || (forceRequired && !forceAck)}
                  aria-busy={busy}
                >
                  {busy ? "处理中…" : "同意由 AI 助手发送"}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-md"
                  data-testid="mail-draft-agent-approval-reject"
                  onClick={handleReject}
                  disabled={busy || readOnly || detail.status !== "pending"}
                >
                  不同意
                </button>
                {onRequestEdit && !readOnly && detail.status === "pending" && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-md"
                    data-testid="mail-draft-agent-approval-return-edit"
                    onClick={onRequestEdit}
                    disabled={busy}
                  >
                    退回修订
                  </button>
                )}
              </div>
              <p className="mail-draft-confirm-boundary-note">
                仅授予本次修订发送许可，不会立即发出；批准后请回原 AI 会话确认发送。
              </p>

              <details key={`${detail.approval_request_id}:tech`} className="mail-draft-meta-disclosure mail-draft-tech-details">
                <summary>技术详情（排查问题时使用）</summary>
                <dl className="mail-draft-meta">
                  <div className="mail-draft-recipient-row">
                    <dt>请求来源</dt>
                    <dd>{APPROVAL_SOURCE_LABELS[detail.purpose] ?? "其他来源"}</dd>
                  </div>
                  <div className="mail-draft-recipient-row">
                    <dt>发起账号</dt>
                    <dd>
                      <code>{detail.requested_actor}</code>
                    </dd>
                  </div>
                  <div className="mail-draft-recipient-row">
                    <dt>请求编号</dt>
                    <dd>
                      <code>{detail.approval_request_id}</code>
                    </dd>
                  </div>
                  <div className="mail-draft-recipient-row">
                    <dt>内容版本</dt>
                    <dd>
                      <code>{detail.revision_id}</code>
                    </dd>
                  </div>
                  <div className="mail-draft-recipient-row">
                    <dt>内容校验</dt>
                    <dd>
                      <code>{detail.content_hash}</code>
                    </dd>
                  </div>
                </dl>
              </details>
            </>
          )}
        </div>
        );
      })()}
    </section>
  );
}

export function MailDraftsPanel({ api: providedApi, initialComposeNew, initialState, onStateChange, loadMailDetail = fetchMailDetail, onOpenCompose, onDashboardUpdate, onNavigationGuardChange }: MailDraftsPanelProps) {
  const api = useMemo(() => providedApi || createWorkspaceApi(), [providedApi]);
  const [resolvedTheme, setResolvedTheme] = useState<ResolvedTheme>(() => getResolvedAppearanceTheme());
  useEffect(() => subscribeAppearanceChanges(({ resolved }) => {
    setResolvedTheme(resolved);
  }), []);
  const [entryState] = useState<MailDraftsNavigationState & { restored: boolean; linked: boolean }>(() => {
    // A saved return location wins over the URL that originally opened this panel.
    const link = initialState ? null : readApprovalDeepLink();
    return {
      filter: normalizeFilterCategory(initialState?.filter) ?? "awaiting",
      page: Math.max(1, Math.floor(initialState?.page || 1)),
      limit: [10, 20, 30, 50, 100, 200].includes(initialState?.limit ?? 30) ? initialState?.limit ?? 30 : 30,
      selectedId: initialState?.selectedId ?? link?.draftId ?? null,
      selectedPersonalId: initialState?.selectedPersonalId ?? null,
      activeTab: initialState?.activeTab ?? "review",
      approvalRequestId: initialState?.approvalRequestId ?? link?.requestId ?? null,
      selectedRecallRequestId: initialState?.selectedRecallRequestId ?? null,
      restored: Boolean(initialState),
      linked: Boolean(link),
    };
  });
  const [summaries, setSummaries] = useState<MailDraftSummary[]>([]);
  const [humanSessions, setHumanSessions] = useState<HumanComposeSession[]>([]);
  const [humanSessionsLoading, setHumanSessionsLoading] = useState(Boolean(api.humanComposeSessions));
  const [humanSessionsError, setHumanSessionsError] = useState<string | null>(null);
  const [recallRequests, setRecallRequests] = useState<MailRecallApprovalRequest[]>([]);
  const [recallLoading, setRecallLoading] = useState(Boolean(api.mailRecallApprovalRequests));
  const [recallError, setRecallError] = useState<string | null>(null);
  const recallListGenerationRef = useRef(0);
  const [selectedRecallRequestId, setSelectedRecallRequestId] = useState<string | null>(
    entryState.selectedRecallRequestId ?? null,
  );
  const [selectedExceptionKind, setSelectedExceptionKind] = useState<"recall" | "draft" | "personal" | null>(
    entryState.selectedRecallRequestId ? "recall" : entryState.selectedPersonalId ? "personal" : entryState.selectedId ? "draft" : null,
  );
  const [listError, setListError] = useState<string | null>(null);
  const humanListGenerationRef = useRef(0);
  const [cleanupTargets, setCleanupTargets] = useState<HumanComposeSession[] | null>(null);
  const [confirmLeaveDraft, setConfirmLeaveDraft] = useState(false);
  const pendingNavigationRef = useRef<(() => void) | null>(null);
  const pendingExternalNavigationRef = useRef<((allowed: boolean) => void) | null>(null);
  const navigationDirtyRef = useRef(false);
  const navigationBusyRef = useRef(false);
  const navigationAuxiliaryBusyRef = useRef(false);
  const operationOwnerRef = useRef<"handoff" | "approval" | null>(null);
  const navigationPromptRef = useRef(false);
  const requestNavigation = useCallback((action: () => void) => {
    if (navigationBusyRef.current) {
      setError("操作正在进行，请稍后再离开。");
      return;
    }
    if (navigationPromptRef.current) return;
    if (navigationDirtyRef.current) {
      navigationPromptRef.current = true;
      pendingNavigationRef.current = action;
      setConfirmLeaveDraft(true);
      return;
    }
    action();
  }, []);
  const [selectedPersonalId, setSelectedPersonalId] = useState<string | null>(entryState.selectedPersonalId);
  const [selectedId, setSelectedId] = useState<string | null>(entryState.selectedId);
  const [draft, setDraft] = useState<MailDraft | null>(null);
  const [events, setEvents] = useState<MailDraftEvent[]>([]);
  const [inspectedRevision, setInspectedRevision] = useState<MailDraftRevision | null>(null);
  const [revisionLoading, setRevisionLoading] = useState(false);
  const [copiedRecipients, setCopiedRecipients] = useState(false);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [confirmDiscardEdit, setConfirmDiscardEdit] = useState(false);
  const [pendingBackup, setPendingBackup] = useState<ComposeDraftBackup | null>(null);
  const [editorBackupAvailable, setEditorBackupAvailable] = useState<boolean | null>(null);
  const [personalBackupAvailable, setPersonalBackupAvailable] = useState<boolean | null>(null);
  const [preview, setPreview] = useState<MailDraftPreview | null>(null);
  const [approvalToken, setApprovalToken] = useState<string | null>(null);
  const [delivery, setDelivery] = useState<MailDraftDeliveryResponse | null>(null);
  const [listLoading, setListLoading] = useState(true);
  const [approvalDetailActive, setApprovalDetailActive] = useState(false);
  const [approvalDrawerOpen, setApprovalDrawerOpen] = useState(
    Boolean(entryState.approvalRequestId && entryState.selectedId),
  );
  const [approvalSummary, setApprovalSummary] = useState<AgentApprovalSummaryMeta>(EMPTY_APPROVAL_SUMMARY);
  const [bodyExpanded, setBodyExpanded] = useState(false);
  const previewSectionRef = useRef<HTMLElement | null>(null);
  const reviewWarningRef = useRef<HTMLElement | null>(null);
  const editorHeaderDetailsRef = useRef<HTMLDetailsElement | null>(null);
  const moreMenuRef = useRef<HTMLDetailsElement | null>(null);

  useEffect(() => {
    setApprovalDetailActive(false);
    setApprovalSummary(EMPTY_APPROVAL_SUMMARY);
    setBodyExpanded(false);
    setInspectedRevision(null);
    setCopiedRecipients(false);
    if (moreMenuRef.current) moreMenuRef.current.open = false;
  }, [selectedId, selectedPersonalId]);

  useEffect(() => {
    const handlePointerDown = (event: MouseEvent) => {
      const menu = moreMenuRef.current;
      if (menu?.open && !menu.contains(event.target as Node)) {
        menu.open = false;
        setConfirmCancelDraft(false);
      }
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const menu = moreMenuRef.current;
      if (menu?.open) {
        event.preventDefault();
        event.stopPropagation();
        menu.open = false;
        setConfirmCancelDraft(false);
        menu.querySelector<HTMLElement>("summary")?.focus();
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleEscape, true);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleEscape, true);
    };
  }, []);

  const loadHumanSessions = useCallback(async () => {
    if (!api.humanComposeSessions) return;
    const generation = ++humanListGenerationRef.current;
    setHumanSessionsLoading(true);
    setHumanSessionsError(null);
    try {
      const result = await api.humanComposeSessions(["editing", "failed", "sent_unverified"]);
      if (generation === humanListGenerationRef.current) setHumanSessions(result.items || []);
    } catch (caught) {
      // Keep the last successful list visible. A failed refresh is not an empty mailbox.
      if (generation === humanListGenerationRef.current) {
        setHumanSessionsError(safeErrorMessage(caught, "无法加载个人草稿，请重试。"));
      }
    } finally {
      if (generation === humanListGenerationRef.current) setHumanSessionsLoading(false);
    }
  }, [api]);

  const loadRecallRequests = useCallback(async () => {
    if (!api.mailRecallApprovalRequests) {
      setRecallRequests([]);
      setRecallLoading(false);
      setRecallError(null);
      return;
    }
    const generation = ++recallListGenerationRef.current;
    setRecallLoading(true);
    setRecallError(null);
    try {
      const result = await api.mailRecallApprovalRequests();
      if (generation === recallListGenerationRef.current) {
        setRecallRequests(Array.isArray(result?.data) ? result.data : []);
      }
    } catch (caught) {
      if (generation === recallListGenerationRef.current) {
        setRecallError(safeErrorMessage(caught, "无法加载撤回审批列表，请重试。"));
      }
    } finally {
      if (generation === recallListGenerationRef.current) setRecallLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void loadHumanSessions();
  }, [loadHumanSessions]);

  useEffect(() => {
    void loadRecallRequests();
  }, [loadRecallRequests]);
  const [detailLoading, setDetailLoading] = useState(false);
  const [panelBusy, setBusy] = useState(false);
  const [approvalBusy, setApprovalBusy] = useState(false);
  const busy = panelBusy || approvalBusy;
  const tryBeginApprovalOperation = useCallback(() => {
    if (operationOwnerRef.current || navigationBusyRef.current) return false;
    operationOwnerRef.current = "approval";
    navigationBusyRef.current = true;
    setApprovalBusy(true);
    return true;
  }, []);
  const finishApprovalOperation = useCallback(() => {
    if (operationOwnerRef.current !== "approval") return;
    operationOwnerRef.current = null;
    setApprovalBusy(false);
    // The next render recomputes the remaining busy sources before navigation resumes.
  }, []);
  const finishHandoffOperation = useCallback(() => {
    if (operationOwnerRef.current !== "handoff") return;
    operationOwnerRef.current = null;
    setBusy(false);
    navigationBusyRef.current = navigationAuxiliaryBusyRef.current;
  }, []);
  const [forceConfirmed, setForceConfirmed] = useState(false);
  const [confirmCancelDraft, setConfirmCancelDraft] = useState(false);
  const [pendingUnverifiedResolution, setPendingUnverifiedResolution] = useState<MailDraftUnverifiedResolution | null>(null);
  const [confirmDiscardPersonal, setConfirmDiscardPersonal] = useState(false);
  const [confirmDiscardPersonalEdit, setConfirmDiscardPersonalEdit] = useState(false);
  const [personalEditor, setPersonalEditor] = useState<{
    composeId: string;
    expectedVersion: number;
    to: string;
    cc: string;
    bcc: string;
    subject: string;
    htmlBody: string;
  } | null>(null);
  const [pendingPersonalBackup, setPendingPersonalBackup] = useState<ComposeDraftBackup | null>(null);
  const [personalSaving, setPersonalSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [filter, setFilter] = useState<FilterCategory>(entryState.filter);
  const userSwitchedFilterRef = useRef(false);
  const initialTabDeterminedRef = useRef(entryState.restored || entryState.linked);

  const handleFilterChange = useCallback((nextFilter: FilterCategory) => {
    if (nextFilter === filter) return;
    requestNavigation(() => {
      userSwitchedFilterRef.current = true;
      setError(null);
      setFilter(nextFilter);
    });
  }, [filter, requestNavigation]);
  const [activeTab, setActiveTab] = useState<DetailTab>(entryState.activeTab);
  const [page, setPage] = useState<number>(entryState.page);
  const [limit, setLimit] = useState<number>(entryState.limit);
  const [originalEmail, setOriginalEmail] = useState<OriginalEmailSummary | null>(null);
  const [originalEmailLoading, setOriginalEmailLoading] = useState(false);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setPersonalEditor(null);
    setPendingPersonalBackup(null);
    setConfirmDiscardPersonal(false);
    setConfirmDiscardPersonalEdit(false);
  }, [selectedPersonalId]);

  const handleDiscardPersonal = useCallback(async (targetDraft: HumanComposeSession) => {
    if (!api.discardHumanCompose) return;
    setBusy(true);
    setError(null);
    try {
      await api.discardHumanCompose(targetDraft.compose_id, targetDraft.version);
      clearDraftBackup(targetDraft.compose_id);
      setHumanSessions((prev) => prev.filter((s) => s.compose_id !== targetDraft.compose_id));
      setSelectedPersonalId(null);
      setConfirmDiscardPersonal(false);
      setMessage("个人草稿已废弃");
      onDashboardUpdate?.();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "废弃草稿失败";
      setError(msg);
    } finally {
      setBusy(false);
    }
  }, [api, onDashboardUpdate]);

  const selectedPersonalDraft = useMemo(() => {
    if (!selectedPersonalId) return null;
    return humanSessions.find((s) => s.compose_id === selectedPersonalId) || null;
  }, [humanSessions, selectedPersonalId]);

  const selectedPersonalEditable = Boolean(
    selectedPersonalDraft && PERSONAL_EDITABLE_STATUSES.has(selectedPersonalDraft.status),
  );

  const startPersonalEdit = useCallback(() => {
    if (!selectedPersonalDraft) return;
    if (!PERSONAL_EDITABLE_STATUSES.has(selectedPersonalDraft.status)) return;
    const baseState = {
      composeId: selectedPersonalDraft.compose_id,
      expectedVersion: selectedPersonalDraft.version,
      to: (selectedPersonalDraft.to || []).join(", "),
      cc: (selectedPersonalDraft.cc || []).join(", "),
      bcc: (selectedPersonalDraft.bcc || []).join(", "),
      subject: selectedPersonalDraft.subject || "",
      htmlBody: selectedPersonalDraft.html_body || "",
    };
    const saved = readDraftBackup(selectedPersonalDraft.compose_id);
    if (
      saved &&
      backupIsFresh(saved, BACKUP_MAX_AGE_MS) &&
      differingFieldLabels(saved, {
        to: selectedPersonalDraft.to || [],
        cc: selectedPersonalDraft.cc || [],
        bcc: selectedPersonalDraft.bcc || [],
        subject: selectedPersonalDraft.subject || "",
        html_body: selectedPersonalDraft.html_body || "",
      }).length > 0
    ) {
      setPendingPersonalBackup(saved);
    } else {
      setPendingPersonalBackup(null);
    }
    setConfirmDiscardPersonalEdit(false);
    setPersonalEditor(baseState);
    setError(null);
    setMessage(null);
  }, [selectedPersonalDraft]);

  const forceCancelPersonalEdit = useCallback(() => {
    if (personalEditor) {
      clearDraftBackup(personalEditor.composeId);
    }
    setConfirmDiscardPersonalEdit(false);
    setPendingPersonalBackup(null);
    setPersonalEditor(null);
    setError(null);
  }, [personalEditor]);

  const savePersonalDraftEditor = useCallback(async () => {
    if (!personalEditor || !api.updateHumanCompose || personalSaving) return;
    setPersonalSaving(true);
    setError(null);
    setMessage(null);
    try {
      const parseAddrs = (raw: string) => raw.split(/[,，;；]/).map((s) => s.trim()).filter(Boolean);
      const updated = await api.updateHumanCompose(personalEditor.composeId, {
        expected_version: personalEditor.expectedVersion,
        to: parseAddrs(personalEditor.to),
        cc: parseAddrs(personalEditor.cc),
        bcc: parseAddrs(personalEditor.bcc),
        subject: personalEditor.subject.trim(),
        html_body: personalEditor.htmlBody,
      });
      clearDraftBackup(personalEditor.composeId);
      setConfirmDiscardPersonalEdit(false);
      setPendingPersonalBackup(null);
      setHumanSessions((prev) => prev.map((s) => (s.compose_id === updated.compose_id ? updated : s)));
      setPersonalEditor(null);
      setMessage("草稿修改已保存");
      onDashboardUpdate?.();
      return updated;
    } catch (err: unknown) {
      setError(safeErrorMessage(err, "保存草稿修改失败"));
    } finally {
      setPersonalSaving(false);
    }
  }, [api, personalEditor, personalSaving, onDashboardUpdate]);

  const handleSavePersonalEdit = async (event: FormEvent) => {
    event.preventDefault();
    await savePersonalDraftEditor();
  };

  const ephemeralDrafts = useMemo(
    () => humanSessions.filter((s) => s.draft_value === "ephemeral" && PERSONAL_EDITABLE_STATUSES.has(s.status)),
    [humanSessions]
  );

  const handleCleanEphemeralDrafts = useCallback(async (targets: HumanComposeSession[]) => {
    if (!api.discardHumanCompose || busy || targets.length === 0) return;
    setCleanupTargets(null);
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      // Keep the confirmed id/version snapshot; never broaden a pending cleanup after refresh.
      const results = await Promise.allSettled(
        targets.map((session) => api.discardHumanCompose!(session.compose_id, session.version)),
      );
      const removedIds = new Set<string>();
      results.forEach((result, index) => {
        if (result.status === "fulfilled") {
          removedIds.add(targets[index].compose_id);
          clearDraftBackup(targets[index].compose_id);
        }
      });
      setHumanSessions((current) => current.filter((session) => !removedIds.has(session.compose_id)));
      setSelectedPersonalId((current) => current && removedIds.has(current) ? null : current);
      const failedCount = targets.length - removedIds.size;
      if (removedIds.size > 0) {
        setMessage(`已清理 ${removedIds.size} 封随手草稿`);
        onDashboardUpdate?.();
      }
      if (failedCount > 0) setError(`${failedCount} 封草稿未能清理，已保留在列表中，请刷新后重试。`);
    } finally {
      setBusy(false);
    }
  }, [api, busy, onDashboardUpdate]);

  useEffect(() => {
    setConfirmDiscardPersonal(false);
  }, [selectedPersonalId]);

  useEffect(() => {
    if (typeof scrollContainerRef.current?.scrollTo === "function") {
      scrollContainerRef.current.scrollTo({ top: 0, behavior: "instant" });
    } else if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
  }, [page, limit, filter]);

  const prevFilterPageRef = useRef(filter);
  useEffect(() => {
    const previous = prevFilterPageRef.current;
    prevFilterPageRef.current = filter;
    if (previous !== filter) setPage(1);
  }, [filter]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [candidates, setCandidates] = useState<AttachmentCandidate[]>([]);
  const [candidateStatus, setCandidateStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [candidateError, setCandidateError] = useState<string | null>(null);
  const requestGenerationRef = useRef(0);
  const preserveMessageRef = useRef(false);
  const preserveEditorRef = useRef(false);
  const [approvalRequestId, setApprovalRequestId] = useState<string | null>(
    entryState.approvalRequestId,
  );
  const approvalDraftIdRef = useRef(entryState.selectedId);
  const selectedApprovalRequestId = approvalDraftIdRef.current === selectedId ? approvalRequestId : null;
  const onStateChangeRef = useRef(onStateChange);
  onStateChangeRef.current = onStateChange;

  useEffect(() => {
    if (approvalDraftIdRef.current !== selectedId) {
      approvalDraftIdRef.current = selectedId;
      setApprovalRequestId(null);
      setApprovalDrawerOpen(false);
    } else if (approvalRequestId) {
      setApprovalDrawerOpen(true);
    }
  }, [selectedId, approvalRequestId]);

  useEffect(() => {
    onStateChangeRef.current?.({
      filter, page, limit, selectedId, selectedPersonalId, activeTab,
      approvalRequestId: selectedApprovalRequestId,
      ...(selectedRecallRequestId ? { selectedRecallRequestId } : {}),
    });
  }, [filter, page, limit, selectedId, selectedPersonalId, activeTab, selectedApprovalRequestId, selectedRecallRequestId]);

  const approvalApi = useMemo(() => {
    if (!api.mailDraftApprovalRequests || !api.mailDraftApprovalRequest || !api.approveMailDraftApprovalRequest
      || !api.rejectMailDraftApprovalRequest || !api.revokeMailDraftApprovals) {
      return null;
    }
    return {
      mailDraftApprovalRequests: api.mailDraftApprovalRequests,
      mailDraftApprovalRequest: api.mailDraftApprovalRequest,
      approveMailDraftApprovalRequest: api.approveMailDraftApprovalRequest,
      rejectMailDraftApprovalRequest: api.rejectMailDraftApprovalRequest,
      revokeMailDraftApprovals: api.revokeMailDraftApprovals,
    } satisfies AgentApprovalApi;
  }, [api]);

  const invalidatePendingRequests = useCallback(() => {
    requestGenerationRef.current += 1;
  }, []);

  const loadAttachmentCandidates = useCallback(async (query: string) => {
    if (!api.attachmentCandidates) {
      setCandidates([]);
      setCandidateError("当前环境暂不支持从已收邮件选择附件。");
      setCandidateStatus("error");
      return;
    }
    setCandidateStatus("loading");
    setCandidateError(null);
    try {
      const result = await api.attachmentCandidates(query, 50);
      setCandidates(result.candidates || []);
      setCandidateStatus("ready");
    } catch {
      setCandidates([]);
      setCandidateError("无法加载候选附件，请稍后重试。");
      setCandidateStatus("error");
    }
  }, [api]);

  const toggleAttachmentPicker = () => {
    if (pickerOpen) {
      setPickerOpen(false);
      return;
    }
    setPickerOpen(true);
    void loadAttachmentCandidates("");
  };

  const addAttachmentCandidate = (candidate: AttachmentCandidate) => {
    setConfirmDiscardEdit(false);
    setEditor((current) =>
      current ? { ...current, attachments: appendEmailAttachmentRef(current.attachments, candidate) } : current,
    );
  };

  const clearApproval = useCallback(() => {
    setApprovalToken(null);
    setPreview(null);
    setDelivery(null);
    setPendingUnverifiedResolution(null);
    setForceConfirmed(false);
  }, []);

  const handleCreateNewDraft = useCallback(() => {
    preserveEditorRef.current = true;
    setSelectedId(null);
    setDraft(null);
    clearApproval();
    setError(null);
    setMessage(null);
    setConfirmCancelDraft(false);
    setConfirmDiscardEdit(false);
    const saved = readDraftBackup(PENDING_BACKUP_ID);
    if (
      saved &&
      backupIsFresh(saved, BACKUP_MAX_AGE_MS) &&
      differingFieldLabels(saved, { to: [], cc: [], bcc: [], subject: "", html_body: "" }).length > 0
    ) {
      setPendingBackup(saved);
    } else {
      setPendingBackup(null);
    }
    setEditor({
      draftId: "",
      expectedRevisionId: "",
      to: "",
      cc: "",
      bcc: "",
      subject: "",
      htmlBody: "",
      modeValue: "new",
      replyToApiMid: "",
      replyTargetRfcMessageId: "",
      attachments: "",
    });
  }, [clearApproval]);

  const loadList = useCallback(async () => {
    setListLoading(true);
    setListError(null);
    try {
      let allSummaries: MailDraftSummary[] = [];
      let after: string | null = null;
      do {
        const result = await api.mailDrafts({ page_size: 200, ...(after ? { after } : {}) });
        const batch = result.data || [];
        allSummaries = allSummaries.concat(batch);
        after = result.next_after || null;
      } while (after);

      setSummaries(allSummaries);
    } catch (caught) {
      setListError(safeErrorMessage(caught, "无法加载邮件草稿列表。"));
    } finally {
      setListLoading(false);
    }
  }, [api]);

  const handleRefreshAll = useCallback(() => {
    void loadList();
    void loadHumanSessions();
    void loadRecallRequests();
  }, [loadList, loadHumanSessions, loadRecallRequests]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    invalidatePendingRequests();
    clearApproval();
    if (preserveEditorRef.current) {
      preserveEditorRef.current = false;
    } else {
      setEditor(null);
      setConfirmDiscardEdit(false);
      setPendingBackup(null);
    }
    if (preserveMessageRef.current) {
      preserveMessageRef.current = false;
    } else {
      setMessage(null);
    }
    setEvents([]);
    setError(null);
    setConfirmCancelDraft(false);
    if (!selectedId) {
      setDraft(null);
      setOriginalEmail(null);
      setOriginalEmailLoading(false);
      setDetailLoading(false);
      return;
    }

    let active = true;
    setDetailLoading(true);
    setDraft(null);
    setOriginalEmail(null);
    setOriginalEmailLoading(false);

    void api
      .mailDraft(selectedId)
      .then((result) => {
        if (!active) return;
        setDraft(result);
        setDetailLoading(false);

        if (api.emailByMid && result.current_revision?.reply_to_api_mid) {
          setOriginalEmailLoading(true);
          void api
            .emailByMid(result.current_revision.reply_to_api_mid)
            .then((orig) => {
              if (!active) return;
              setOriginalEmail(orig);
              setOriginalEmailLoading(false);
            })
            .catch(() => {
              if (!active) return;
              setOriginalEmail(null);
              setOriginalEmailLoading(false);
            });
        }
      })
      .catch((caught: unknown) => {
        if (!active) return;
        setError(safeErrorMessage(caught, "无法加载邮件草稿详情。"));
        setDetailLoading(false);
      });

    if (api.mailDraftEvents) {
      void api
        .mailDraftEvents(selectedId)
        .then((res) => {
          if (!active) return;
          setEvents(res.data || []);
        })
        .catch(() => {
          // Non-blocking
        });
    }

    return () => {
      active = false;
    };
  }, [api, clearApproval, invalidatePendingRequests, selectedId]);

  useEffect(() => {
    if (initialComposeNew) {
      handleCreateNewDraft();
    }
  }, [initialComposeNew, handleCreateNewDraft]);

  const selectDraft = useCallback((draftId: string) => {
    if (draftId === selectedId) return;
    requestNavigation(() => {
      invalidatePendingRequests();
      clearApproval();
      setBusy(false);
      setApprovalRequestId(null);
      setSelectedId(draftId);
    });
  }, [selectedId, invalidatePendingRequests, clearApproval, requestNavigation]);

  const startEdit = useCallback(() => {
    if (!draft || !["draft", "awaiting_confirmation", "failed"].includes(draft.status)) return;
    const nextEditor = editorFromDraft(draft);
    if (!nextEditor) return;
    invalidatePendingRequests();
    clearApproval();
    setBusy(false);
    setError(null);
    setMessage(null);
    setConfirmCancelDraft(false);
    setConfirmDiscardEdit(false);
    const rev = draft.current_revision;
    const saved = readDraftBackup(draft.draft_id);
    if (
      rev &&
      saved &&
      backupIsFresh(saved, BACKUP_MAX_AGE_MS) &&
      differingFieldLabels(saved, {
        to: rev.to,
        cc: rev.cc,
        bcc: rev.bcc,
        subject: rev.subject,
        html_body: rev.html_body,
      }).length > 0
    ) {
      setPendingBackup(saved);
    } else {
      setPendingBackup(null);
    }
    setEditor(nextEditor);
  }, [draft, invalidatePendingRequests, clearApproval]);

  const editorDirtyFields = useMemo(() => {
    if (!editor) return [];
    const local = {
      to: splitValues(editor.to),
      cc: splitValues(editor.cc),
      bcc: splitValues(editor.bcc),
      subject: editor.subject,
      html_body: editor.htmlBody,
    };
    const rev = draft?.current_revision;
    const server = rev && editor.draftId
      ? {
        to: rev.to,
        cc: rev.cc,
        bcc: rev.bcc,
        subject: rev.subject,
        html_body: rev.html_body,
      }
      : { to: [], cc: [], bcc: [], subject: "", html_body: "" };
    const fields = differingFieldLabels(local, server);
    const localAttachments = splitValues(editor.attachments).join("\n");
    const serverAttachments = rev && editor.draftId ? rev.attachments.map((a) => a.resource_id).join("\n") : "";
    if (localAttachments !== serverAttachments) fields.push("附件");
    return fields;
  }, [editor, draft]);

  const personalDirtyFields = useMemo(() => {
    if (!personalEditor || !selectedPersonalDraft) return [];
    const local = {
      to: splitValues(personalEditor.to),
      cc: splitValues(personalEditor.cc),
      bcc: splitValues(personalEditor.bcc),
      subject: personalEditor.subject,
      html_body: personalEditor.htmlBody,
    };
    const server = {
      to: selectedPersonalDraft.to || [],
      cc: selectedPersonalDraft.cc || [],
      bcc: selectedPersonalDraft.bcc || [],
      subject: selectedPersonalDraft.subject || "",
      html_body: selectedPersonalDraft.html_body || "",
    };
    return differingFieldLabels(local, server);
  }, [personalEditor, selectedPersonalDraft]);

  navigationDirtyRef.current = editorDirtyFields.length > 0 || personalDirtyFields.length > 0;
  navigationAuxiliaryBusyRef.current = approvalBusy || personalSaving || cleanupTargets !== null;
  navigationBusyRef.current = busy || personalSaving || cleanupTargets !== null || operationOwnerRef.current !== null;
  useEffect(() => {
    if (!busy && !personalSaving) {
      setError((current) => current === "操作正在进行，请稍后再离开。" ? null : current);
    }
  }, [busy, personalSaving]);
  useEffect(() => {
    onNavigationGuardChange?.(async () => {
      if (navigationBusyRef.current) {
        setError("操作正在进行，请稍后再离开。");
        return false;
      }
      if (navigationPromptRef.current) return false;
      if (!navigationDirtyRef.current) return true;
      return new Promise<boolean>((resolve) => {
        navigationPromptRef.current = true;
        pendingExternalNavigationRef.current = resolve;
        setConfirmLeaveDraft(true);
      });
    });
    return () => {
      onNavigationGuardChange?.(null);
      pendingExternalNavigationRef.current?.(false);
      pendingExternalNavigationRef.current = null;
      navigationPromptRef.current = false;
    };
  }, [onNavigationGuardChange]);

  useEffect(() => {
    const warnOnUnload = (event: BeforeUnloadEvent) => {
      if (!navigationDirtyRef.current && !navigationBusyRef.current) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warnOnUnload);
    return () => window.removeEventListener("beforeunload", warnOnUnload);
  }, []);

  useEffect(() => {
    if (!editor || editorDirtyFields.length === 0) return;
    setEditorBackupAvailable(writeDraftBackup({
      compose_id: editor.draftId || PENDING_BACKUP_ID,
      saved_at: new Date().toISOString(),
      to: splitValues(editor.to),
      cc: splitValues(editor.cc),
      bcc: splitValues(editor.bcc),
      subject: editor.subject,
      html_body: editor.htmlBody,
    }));
  }, [editor, editorDirtyFields]);

  useEffect(() => {
    if (!personalEditor || personalDirtyFields.length === 0) return;
    setPersonalBackupAvailable(writeDraftBackup({
      compose_id: personalEditor.composeId,
      saved_at: new Date().toISOString(),
      to: splitValues(personalEditor.to),
      cc: splitValues(personalEditor.cc),
      bcc: splitValues(personalEditor.bcc),
      subject: personalEditor.subject,
      html_body: personalEditor.htmlBody,
    }));
  }, [personalEditor, personalDirtyFields]);

  const handleRestoreBackup = () => {
    if (!pendingBackup || !editor) return;
    setConfirmDiscardEdit(false);
    setEditor({
      ...editor,
      to: pendingBackup.to.join(", "),
      cc: pendingBackup.cc.join(", "),
      bcc: pendingBackup.bcc.join(", "),
      subject: pendingBackup.subject,
      htmlBody: pendingBackup.html_body,
    });
    setPendingBackup(null);
  };

  const handleDismissBackup = () => {
    if (editor) {
      clearDraftBackup(editor.draftId || PENDING_BACKUP_ID);
    }
    setPendingBackup(null);
  };

  const handleRestorePersonalBackup = () => {
    if (!pendingPersonalBackup || !personalEditor) return;
    setConfirmDiscardPersonalEdit(false);
    setPersonalEditor({
      ...personalEditor,
      to: pendingPersonalBackup.to.join(", "),
      cc: pendingPersonalBackup.cc.join(", "),
      bcc: pendingPersonalBackup.bcc.join(", "),
      subject: pendingPersonalBackup.subject,
      htmlBody: pendingPersonalBackup.html_body,
    });
    setPendingPersonalBackup(null);
  };

  const handleDismissPersonalBackup = () => {
    if (personalEditor) {
      clearDraftBackup(personalEditor.composeId);
    }
    setPendingPersonalBackup(null);
  };

  const handleInspectRevision = useCallback(async (revisionId: string) => {
    if (!api.mailDraftRevision || revisionLoading) return;
    if (inspectedRevision?.revision_id === revisionId) {
      setInspectedRevision(null);
      return;
    }
    setRevisionLoading(true);
    setError(null);
    try {
      const rev = await api.mailDraftRevision(revisionId);
      setInspectedRevision(rev);
    } catch (caught) {
      setError(safeErrorMessage(caught, "无法加载这一版的内容。"));
    } finally {
      setRevisionLoading(false);
    }
  }, [api, inspectedRevision, revisionLoading]);

  const inspectedRevisionDiffs = useMemo(() => {
    if (!inspectedRevision || !draft?.current_revision) return [];
    return differingFieldLabels(
      {
        to: inspectedRevision.to,
        cc: inspectedRevision.cc,
        bcc: inspectedRevision.bcc,
        subject: inspectedRevision.subject,
        html_body: inspectedRevision.html_body,
      },
      {
        to: draft.current_revision.to,
        cc: draft.current_revision.cc,
        bcc: draft.current_revision.bcc,
        subject: draft.current_revision.subject,
        html_body: draft.current_revision.html_body,
      },
    );
  }, [inspectedRevision, draft]);

  const handleCopyRecipients = useCallback((toList: string[], ccList: string[]) => {
    const all = [...toList, ...ccList].filter(Boolean).join(", ");
    if (!all) return;
    try {
      void navigator.clipboard?.writeText(all);
    } catch {
      // Fallback no-op if clipboard API is restricted
    }
    setCopiedRecipients(true);
    window.setTimeout(() => setCopiedRecipients(false), 2000);
  }, []);

  const handleHandOffToCompose = async () => {
    if (!draft?.current_revision || !api.createHumanCompose || !onOpenCompose || navigationBusyRef.current || operationOwnerRef.current) return;
    if (!["draft", "awaiting_confirmation", "failed"].includes(draft.status)) return;
    const rev = draft.current_revision;
    if (rev.attachments.length > 0) {
      setError("这封邮件带有附件，暂时无法复制。请在当前草稿中继续编辑，附件仍保留。");
      return;
    }
    operationOwnerRef.current = "handoff";
    navigationBusyRef.current = true;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      if (api.mailDraftApprovalRequests) {
        try {
          const requests = await api.mailDraftApprovalRequests(draft.draft_id);
          if (requests.data.some((request) => request.status === "approved" && request.binding_current
            && !request.expired && !request.consumed_delivery_id)) {
            setError("AI 助手已经获得这封邮件的发送同意。请先收回同意，再复制到写信页，避免重复发送。");
            return;
          }
        } catch (caught) {
          if (!(caught instanceof WorkspaceApiError && caught.status === 404)) {
            setError("暂时无法检查发送同意状态，请刷新后再试。");
            return;
          }
        }
      }
      const mode = rev.mode === "reply" ? "reply" : rev.mode === "threaded-forward" ? "forward" : "new";
      let sourceEmailId: number | undefined;
      if (mode !== "new") {
        if (!rev.reply_to_api_mid || !api.emailByMid) {
          setError("无法确认要回复或转发的原邮件，未创建副本。请在当前草稿中继续编辑。");
          return;
        }
        let sourceMail;
        try {
          const original = originalEmail ?? await api.emailByMid(rev.reply_to_api_mid);
          if (!Number.isSafeInteger(original.id) || original.id < 1) throw new Error("Source unavailable");
          sourceMail = await loadMailDetail(original.id, new AbortController().signal);
          sourceEmailId = original.id;
        } catch {
          setError("暂时无法读取原邮件，未创建副本。请重试，或直接在这里编辑。");
          return;
        }
        if (sourceMail.email.id !== sourceEmailId || sourceMail.email.api_mid?.trim() !== rev.reply_to_api_mid.trim()
          || (rev.reply_target_rfc_message_id && sourceMail.email.message_id?.trim() !== rev.reply_target_rfc_message_id.trim())) {
          setError("原邮件与当前草稿的回复对象不一致，未创建副本。请核对回复对象。");
          return;
        }
        if (!Array.isArray(sourceMail.attachments) || sourceMail.attachments.length > 0 || sourceMail.email.has_attachment) {
          setError("原邮件带有附件或附件信息不完整，暂时无法复制。请在当前草稿中继续编辑，附件仍保留。");
          return;
        }
      }
      let latestDraft: MailDraft;
      try {
        latestDraft = await api.mailDraft(draft.draft_id);
      } catch {
        setError("无法确认这封邮件的最新状态，请刷新后再试。");
        return;
      }
      const stateChanged = !["draft", "awaiting_confirmation", "failed"].includes(latestDraft.status);
      const revisionChanged = latestDraft.draft_id !== draft.draft_id
        || latestDraft.current_revision_id !== draft.current_revision_id
        || latestDraft.current_revision?.revision_id !== rev.revision_id
        || latestDraft.current_revision?.content_hash !== rev.content_hash;
      if (stateChanged || revisionChanged) {
        if (latestDraft.draft_id === draft.draft_id) setDraft(latestDraft);
        clearApproval();
        setApprovalRequestId(null);
        setApprovalDetailActive(false);
        setOriginalEmail(null);
        setOriginalEmailLoading(false);
        void loadList();
        onDashboardUpdate?.();
        setError(stateChanged
          ? "这封邮件的状态有变化，暂时不能复制到写信页。请查看最新记录。"
          : "邮件内容有了新修改，已为你刷新。请核对最新内容后再操作。");
        return;
      }
      const created = await api.createHumanCompose({
        to: rev.to,
        cc: rev.cc,
        bcc: rev.bcc,
        subject: rev.subject,
        html_body: rev.html_body,
        mode,
        ...(sourceEmailId === undefined ? {} : { source_email_id: sourceEmailId }),
      });
      // Source attachments can arrive between the read-only preflight and creation.
      // Only an explicitly empty result is an unchanged copy of this proposal.
      if (!Array.isArray(created.attachments) || created.attachments.length !== 0) {
        let withdrawn = false;
        if (api.discardHumanCompose && created.compose_id && Number.isSafeInteger(created.version) && created.version > 0) {
          try {
            await api.discardHumanCompose(created.compose_id, created.version);
            withdrawn = true;
          } catch {
            // A changed version belongs to a new owner; never force or retry this cleanup.
          }
        }
        onDashboardUpdate?.();
        setError(withdrawn
          ? "附件信息有变化，副本已撤回。原邮件仍保留，请直接在这里编辑。"
          : "副本的附件与当前邮件不一致。副本已创建但未打开，请到「我写的」里查看；原邮件仍保留。");
        return;
      }
      onDashboardUpdate?.();
      // The operation has finished: App's navigation guard must allow this handoff.
      finishHandoffOperation();
      onOpenCompose({ mode, ...(sourceEmailId === undefined ? {} : { sourceEmailId }) }, created.compose_id);
    } catch (caught) {
      setError(safeErrorMessage(caught, "转入写信台失败。"));
    } finally {
      finishHandoffOperation();
    }
  };

  const saveDraftEditor = useCallback(async () => {
    if (!editor || busy) return;
    const input = editorToRevisionInput(editor);
    if (!input.to.length || !input.subject.trim() || !input.html_body.trim()) {
      setError(null);
      setMessage("请填写至少一个收件人、主题和正文。");
      if (!input.to.length || !input.subject.trim()) {
        if (editorHeaderDetailsRef.current) editorHeaderDetailsRef.current.open = true;
        const targetId = !input.to.length ? "mail-draft-to" : "mail-draft-subject";
        document.getElementById(targetId)?.focus();
      } else {
        document.querySelector<HTMLElement>('[data-testid="mail-draft-body-editor"]')?.focus();
      }
      return;
    }
    const requestGeneration = ++requestGenerationRef.current;
    setBusy(true);
    setError(null);
    clearApproval();
    try {
      let result: MailDraft;
      if (!editor.draftId) {
        if (!api.createMailDraft) {
          throw new Error("当前环境不支持直接创建新草稿。");
        }
        result = await api.createMailDraft({
          to: input.to,
          cc: input.cc,
          bcc: input.bcc,
          subject: input.subject,
          html_body: input.html_body,
          mode: editor.modeValue || "new",
          reply_to_api_mid: input.reply_to_api_mid,
          reply_target_rfc_message_id: input.reply_target_rfc_message_id,
          attachments: input.attachments,
        });
      } else {
        result = await api.reviseMailDraft(editor.draftId, input);
      }
      if (requestGenerationRef.current !== requestGeneration) return;
      clearDraftBackup(editor.draftId || PENDING_BACKUP_ID);
      setConfirmDiscardEdit(false);
      setPendingBackup(null);
      setDraft(result);
      setSummaries((current) => {
        const next = summaryFromDraft(result);
        const index = current.findIndex((item) => item.draft_id === result.draft_id);
        if (index < 0) return [next, ...current];
        return current.map((item, itemIndex) => (itemIndex === index ? next : item));
      });
      preserveMessageRef.current = true;
      setSelectedId(result.draft_id);
      setEditor(null);
      setMessage(
        editor.draftId
          ? "修改已保存，核对后点击「准备发送」。"
          : "草稿已创建，核对后点击「准备发送」。",
      );
    } catch (caught) {
      if (requestGenerationRef.current !== requestGeneration) return;
      setError(
        safeErrorMessage(
          caught,
          editor.draftId ? "保存修改失败。" : "创建草稿失败。",
        ),
      );
    } finally {
      if (requestGenerationRef.current === requestGeneration) setBusy(false);
    }
  }, [api, busy, clearApproval, editor]);

  const handleSave = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    await saveDraftEditor();
  };

  const handlePreview = useCallback(async () => {
    if (!draft || busy || !["draft", "awaiting_confirmation", "failed"].includes(draft.status)) return;
    const draftId = draft.draft_id;
    const requestGeneration = ++requestGenerationRef.current;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const result = await api.previewMailDraft(draftId, {});
      if (requestGenerationRef.current !== requestGeneration) return;
      setPreview(result);
      setApprovalToken(result.approval_token);
      setDelivery(null);
      setForceConfirmed(false);
    } catch (caught) {
      if (requestGenerationRef.current !== requestGeneration) return;
      setError(safeErrorMessage(caught, "暂时无法准备发送，请稍后再试。"));
      if (selectedId === draftId) {
        try {
          const refreshed = await api.mailDraft(draftId);
          if (requestGenerationRef.current !== requestGeneration || selectedId !== draftId) return;
          setDraft(refreshed);
          setSummaries((current) => {
            const next = summaryFromDraft(refreshed);
            const index = current.findIndex((item) => item.draft_id === refreshed.draft_id);
            if (index < 0) return current;
            return current.map((item, itemIndex) => (itemIndex === index ? next : item));
          });
        } catch {
          // Keep the existing preview when the detail refresh fails.
        }
      }
    } finally {
      if (requestGenerationRef.current === requestGeneration) setBusy(false);
    }
  }, [api, busy, draft, selectedId]);

  useEffect(() => {
    if (preview && approvalToken && typeof previewSectionRef.current?.scrollIntoView === "function") {
      previewSectionRef.current.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, [preview, approvalToken]);

  const handleSend = useCallback(async () => {
    if (!draft || !approvalToken || busy) return;
    if (preview?.force_required && !forceConfirmed) return;
    const draftId = draft.draft_id;
    const requestGeneration = requestGenerationRef.current;
    const token = approvalToken;
    const sendInput = preview?.force_required && forceConfirmed ? { approval_token: token, force: true } : { approval_token: token };
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const result = await api.sendMailDraft(draftId, sendInput);
      if (requestGenerationRef.current !== requestGeneration) return;
      setDelivery(result);
      if (result.status === "failed" && result.fallback?.applied) {
        setApprovalToken(null);
        setPreview(null);
        setForceConfirmed(false);
        setOriginalEmail(null);
        setOriginalEmailLoading(false);
        let refreshedDraft: MailDraft | null = null;
        try {
          refreshedDraft = await api.mailDraft(draftId);
        } catch {
          refreshedDraft = null;
        }
        if (requestGenerationRef.current !== requestGeneration) return;
        let nextPreview: MailDraftPreview | null = null;
        try {
          nextPreview = await api.previewMailDraft(draftId, {});
        } catch {
          nextPreview = null;
        }
        if (requestGenerationRef.current !== requestGeneration) return;
        if (api.mailDraftEvents) {
          try {
            const eventPage = await api.mailDraftEvents(draftId);
            if (requestGenerationRef.current !== requestGeneration) return;
            setEvents(eventPage.data || []);
          } catch {
            // Non-blocking audit refresh.
          }
        }
        if (refreshedDraft) {
          const updatedDraft: MailDraft = nextPreview
            ? {
              ...refreshedDraft,
              status: nextPreview.status,
              approved_revision_id: nextPreview.revision_id,
              approved_content_hash: nextPreview.content_hash,
              approval_expires_at: nextPreview.approval_expires_at,
              approval_confirmed_at: null,
            }
            : refreshedDraft;
          setDraft(updatedDraft);
          const nextSummary = summaryFromDraft(updatedDraft);
          setSummaries((current) =>
            current.map((item) => (item.draft_id === draftId ? nextSummary : item)),
          );
        }
        if (nextPreview) {
          setPreview(nextPreview);
          setApprovalToken(nextPreview.approval_token);
          setForceConfirmed(false);
          setMessage(
            nextPreview.force_required
              ? "云端原邮件已删除或无法定位，已自动改为新邮件方式并保留收件人、正文与附件；请先勾选下方受保护收件人确认项，再点击「确认发送」。"
              : "云端原邮件已删除或无法定位，已自动改为新邮件方式并保留收件人、正文与附件；核对无误后点击「确认发送」即可发出。",
          );
        } else {
          setMessage("云端原邮件已删除或无法定位，已自动改为新邮件方式并保留收件人、正文与附件；请点击「准备发送」重新核对后发出。");
        }
        onDashboardUpdate?.();
        return;
      }
      if (result.status !== "failed") {
        setApprovalToken(null);
        setPreview(null);
        setForceConfirmed(false);
      }
      setDraft((current) =>
        current
          ? {
            ...current,
            status: result.status,
            sent_api_mid: result.sent_api_mid,
            sent_rfc_message_id: result.sent_rfc_message_id,
            last_error_code: result.last_error_code,
            updated_at: new Date().toISOString(),
          }
          : current
      );
      setSummaries((current) =>
        current.map((item) =>
          item.draft_id === draftId
            ? {
              ...item,
              status: result.status,
              sent_api_mid: result.sent_api_mid,
              sent_rfc_message_id: result.sent_rfc_message_id,
              last_error_code: result.last_error_code,
            }
            : item
        )
      );
      if (api.mailDraftEvents) {
        void api
          .mailDraftEvents(draftId)
          .then((res) => {
            if (requestGenerationRef.current !== requestGeneration) return;
            setEvents(res.data || []);
          })
          .catch(() => {
            // Non-blocking audit refresh.
          });
      }
      setMessage(
        result.status === "sent"
          ? "邮件已发送完成。"
          : result.status === "sent_unverified"
            ? "邮件已经交给邮箱发出，但还需要一步确认。请不要重发，按页面提示处理即可。"
            : result.last_error_code === "DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE"
              ? "云端原邮件已删除或无法定位，邮件尚未发出；请编辑改为新邮件方式后重新准备发送。"
              : "邮件没有发送成功，请检查草稿状态。"
      );
      onDashboardUpdate?.();
    } catch (caught) {
      if (requestGenerationRef.current !== requestGeneration) return;
      setError(safeErrorMessage(caught, "发送失败，请稍后再试。"));
    } finally {
      if (requestGenerationRef.current === requestGeneration) setBusy(false);
    }
  }, [api, approvalToken, busy, draft, forceConfirmed, onDashboardUpdate, preview]);

  const handleVerifyDelivery = useCallback(async () => {
    if (!draft || draft.status !== "sent_unverified" || busy || !api.verifyMailDraft) return;
    const draftId = draft.draft_id;
    const requestGeneration = requestGenerationRef.current;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const result = await api.verifyMailDraft(draftId);
      if (requestGenerationRef.current !== requestGeneration) return;
      setDelivery(result);
      setDraft((current) =>
        current
          ? {
            ...current,
            status: result.status,
            sent_api_mid: result.sent_api_mid,
            sent_rfc_message_id: result.sent_rfc_message_id,
            last_error_code: result.last_error_code,
            updated_at: new Date().toISOString(),
          }
          : current
      );
      setSummaries((current) =>
        current.map((item) =>
          item.draft_id === draftId
            ? {
              ...item,
              status: result.status,
              sent_api_mid: result.sent_api_mid,
              sent_rfc_message_id: result.sent_rfc_message_id,
              last_error_code: result.last_error_code,
            }
            : item
        )
      );
      const failureText = (result.verification?.failures ?? [])
        .map((code) => VERIFY_FAILURE_LABELS[code] || "系统未能自动核对这封邮件的发送结果")
        .join("；");
      setMessage(
        result.status === "sent"
          ? "检查完成：邮件已发出并核对无误。"
          : failureText
            ? `检查结果：${failureText}。邮件不会自动重发，请按页面提示确认是否已发出。`
            : "检查完成，但还需要您确认这封邮件是否已经发出。"
      );
      onDashboardUpdate?.();
    } catch (caught) {
      if (requestGenerationRef.current !== requestGeneration) return;
      setError(safeErrorMessage(caught, "暂时无法检查发送结果，请稍后再试。"));
    } finally {
      if (requestGenerationRef.current === requestGeneration) setBusy(false);
    }
  }, [api, busy, draft, onDashboardUpdate]);

  const handleResolveUnverified = useCallback(async (resolution: MailDraftUnverifiedResolution) => {
    if (!draft || draft.status !== "sent_unverified" || busy || !api.resolveUnverifiedMailDraft) return;
    const draftId = draft.draft_id;
    const requestGeneration = requestGenerationRef.current;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const result = await api.resolveUnverifiedMailDraft(draftId, resolution);
      if (requestGenerationRef.current !== requestGeneration) return;
      setPendingUnverifiedResolution(null);
      if (result.status === "cancelled") {
        setDelivery(null);
        setSummaries((current) => current.filter((item) => item.draft_id !== draftId));
        setSelectedId((current) => (current === draftId ? null : current));
        setDraft(null);
      } else {
        setDelivery(result);
        setDraft((current) =>
          current
            ? {
              ...current,
              status: result.status,
              sent_api_mid: result.sent_api_mid,
              sent_rfc_message_id: result.sent_rfc_message_id,
              last_error_code: result.last_error_code,
              updated_at: new Date().toISOString(),
            }
            : current
        );
        setSummaries((current) =>
          current.map((item) =>
            item.draft_id === draftId
              ? {
                ...item,
                status: result.status,
                sent_api_mid: result.sent_api_mid,
                sent_rfc_message_id: result.sent_rfc_message_id,
                last_error_code: result.last_error_code,
              }
              : item
          )
        );
      }
      setMessage(RESOLUTION_LABELS[resolution].done);
      onDashboardUpdate?.();
    } catch (caught) {
      if (requestGenerationRef.current !== requestGeneration) return;
      setError(safeErrorMessage(caught, "处理失败，请稍后再试。"));
    } finally {
      if (requestGenerationRef.current === requestGeneration) setBusy(false);
    }
  }, [api, busy, draft, onDashboardUpdate]);

  const handleCancelDraft = async () => {
    if (!draft || busy || ["sending", "sent_unverified", "cancelled"].includes(draft.status)) return;
    const draftId = draft.draft_id;
    const requestGeneration = ++requestGenerationRef.current;
    setBusy(true);
    setError(null);
    setMessage(null);
    setConfirmCancelDraft(false);
    try {
      await api.cancelMailDraft(draftId, { actor: "local_user" });
      if (requestGenerationRef.current !== requestGeneration) return;
      clearDraftBackup(draftId);
      setBusy(false);
      clearApproval();
      setEditor(null);
      setConfirmDiscardEdit(false);
      setPendingBackup(null);
      setDraft(null);
      setSummaries((current) => current.filter((item) => item.draft_id !== draftId));
      setSelectedId(null);
      void loadList();
      onDashboardUpdate?.();
    } catch (caught) {
      if (requestGenerationRef.current !== requestGeneration) return;
      setError(safeErrorMessage(caught, "删除草稿失败。"));
      setBusy(false);
    }
  };

  const canEdit = Boolean(draft && ["draft", "awaiting_confirmation", "failed"].includes(draft.status));
  const canPreview = canEdit;
  const canDelete = Boolean(draft && !["sending", "sent_unverified", "cancelled"].includes(draft.status));
  const handoffUnavailableReason = draft?.current_revision?.attachments.length
    ? "这封邮件带有附件，暂时无法复制到写信页。请直接在这里编辑，附件会保留。"
    : null;

  // Filter drafts
  const activeSummaries = useMemo(
    () => summaries.filter((item) => item.status !== "cancelled"),
    [summaries]
  );

  const awaitingCount = useMemo(
    () => activeSummaries.filter((item) => item.status === "awaiting_confirmation").length,
    [activeSummaries]
  );
  const regularDraftCount = useMemo(
    () => activeSummaries.filter((item) => ["draft", "failed"].includes(item.status)).length,
    [activeSummaries]
  );
  const doneCount = useMemo(
    () => activeSummaries.filter((item) => ["sending", "sent", "sent_unverified"].includes(item.status)).length,
    [activeSummaries]
  );
  const personalCount = humanSessions.length;

  const exceptionItems = useMemo<ExceptionListItem[]>(() => {
    const now = Date.now();
    const items: ExceptionListItem[] = [];
    for (const request of recallRequests) {
      const status = effectiveRecallStatus(request, now);
      const sortPriority = status === "pending" ? 0 : status === "approved" ? 1 : 4;
      items.push({
        kind: "recall",
        id: request.approval_request_id,
        sortPriority,
        updatedAt: request.approved_at || request.created_at || "",
        request,
      });
    }
    for (const draftItem of activeSummaries) {
      if (draftItem.status === "sent_unverified") {
        items.push({
          kind: "draft",
          id: draftItem.draft_id,
          sortPriority: 1,
          updatedAt: draftItem.updated_at || "",
          draft: draftItem,
        });
      } else if (draftItem.status === "failed") {
        items.push({
          kind: "draft",
          id: draftItem.draft_id,
          sortPriority: 2,
          updatedAt: draftItem.updated_at || "",
          draft: draftItem,
        });
      }
    }
    for (const session of humanSessions) {
      if (session.status === "sent_unverified") {
        items.push({
          kind: "personal",
          id: session.compose_id,
          sortPriority: 1,
          updatedAt: session.updated_at || "",
          session,
        });
      } else if (session.status === "failed") {
        items.push({
          kind: "personal",
          id: session.compose_id,
          sortPriority: 2,
          updatedAt: session.updated_at || "",
          session,
        });
      }
    }
    return items.sort((a, b) => a.sortPriority - b.sortPriority || b.updatedAt.localeCompare(a.updatedAt));
  }, [recallRequests, activeSummaries, humanSessions]);

  const pendingRecallCount = useMemo(() => {
    const now = Date.now();
    return recallRequests.filter((request) => effectiveRecallStatus(request, now) === "pending").length;
  }, [recallRequests]);

  const exceptionsCount = useMemo(() => {
    const unverifiedOrFailedDrafts = activeSummaries.filter((item) => item.status === "sent_unverified" || item.status === "failed").length;
    const unverifiedOrFailedPersonal = humanSessions.filter((session) => session.status === "sent_unverified" || session.status === "failed").length;
    return pendingRecallCount + unverifiedOrFailedDrafts + unverifiedOrFailedPersonal;
  }, [pendingRecallCount, activeSummaries, humanSessions]);

  const selectedRecallRequest = useMemo(() => (
    selectedRecallRequestId
      ? recallRequests.find((item) => item.approval_request_id === selectedRecallRequestId) || null
      : null
  ), [recallRequests, selectedRecallRequestId]);

  const recallReviewApi = useMemo(() => {
    if (!api.mailRecallApprovalRequest || !api.approveMailRecallRequest || !api.rejectMailRecallRequest) {
      return undefined;
    }
    return {
      mailRecallApprovalRequest: api.mailRecallApprovalRequest,
      approveMailRecallRequest: api.approveMailRecallRequest,
      rejectMailRecallRequest: api.rejectMailRecallRequest,
      ...(api.revokeMailRecallApprovals ? { revokeMailRecallApprovals: api.revokeMailRecallApprovals } : {}),
    };
  }, [api]);

  const linkedTabResolvedRef = useRef(!entryState.linked);
  useEffect(() => {
    if (linkedTabResolvedRef.current || listLoading || listError) return;
    linkedTabResolvedRef.current = true;
    const target = entryState.selectedId
      ? activeSummaries.find((item) => item.draft_id === entryState.selectedId)
      : undefined;
    if (target) {
      const targetFilter = filterForDraftStatus(target.status);
      if (targetFilter !== filter) setFilter(targetFilter);
    }
  }, [activeSummaries, entryState.selectedId, filter, listError, listLoading]);

  useEffect(() => {
    if (listLoading || humanSessionsLoading || recallLoading || userSwitchedFilterRef.current || initialTabDeterminedRef.current) return;
    if (awaitingCount > 0) {
      initialTabDeterminedRef.current = true;
    } else if (pendingRecallCount > 0) {
      initialTabDeterminedRef.current = true;
      setFilter("exceptions");
    } else if (personalCount > 0) {
      initialTabDeterminedRef.current = true;
      setFilter("personal");
    } else if (regularDraftCount > 0) {
      initialTabDeterminedRef.current = true;
      setFilter("draft");
    } else if (exceptionsCount > 0) {
      initialTabDeterminedRef.current = true;
      setFilter("exceptions");
    }
  }, [listLoading, humanSessionsLoading, recallLoading, awaitingCount, pendingRecallCount, exceptionsCount, personalCount, regularDraftCount]);

  const filteredSummaries = useMemo(() => {
    let list = activeSummaries;
    if (filter === "awaiting") {
      list = list.filter((item) => item.status === "awaiting_confirmation");
    } else if (filter === "draft") {
      list = list.filter((item) => ["draft", "failed"].includes(item.status));
    } else if (filter === "done") {
      list = list.filter((item) => ["sending", "sent", "sent_unverified"].includes(item.status));
    }
    return sortDraftSummaries(list);
  }, [activeSummaries, filter]);

  const filteredHumanSessions = humanSessions;

  const total = filter === "personal"
    ? filteredHumanSessions.length
    : filter === "exceptions"
      ? exceptionItems.length
      : filteredSummaries.length;
  const pageCount = Math.max(1, Math.ceil(total / limit));
  const validPage = Math.min(Math.max(1, page), pageCount);

  useEffect(() => {
    const loading = filter === "personal"
      ? humanSessionsLoading
      : filter === "exceptions"
        ? (listLoading || humanSessionsLoading || recallLoading)
        : listLoading;
    const failed = filter === "personal"
      ? humanSessionsError
      : filter === "exceptions"
        ? (listError && humanSessionsError && recallError ? recallError : null)
        : listError;
    if (!loading && !failed && page !== validPage) setPage(validPage);
  }, [filter, humanSessionsLoading, listLoading, recallLoading, humanSessionsError, listError, recallError, page, validPage]);

  const paginatedSummaries = useMemo(() => {
    const start = (validPage - 1) * limit;
    return filteredSummaries.slice(start, start + limit);
  }, [filteredSummaries, validPage, limit]);

  const paginatedHumanSessions = useMemo(() => {
    const start = (validPage - 1) * limit;
    return filteredHumanSessions.slice(start, start + limit);
  }, [filteredHumanSessions, validPage, limit]);

  const paginatedExceptions = useMemo(() => {
    const start = (validPage - 1) * limit;
    return exceptionItems.slice(start, start + limit);
  }, [exceptionItems, validPage, limit]);

  useEffect(() => {
    if (filter !== "exceptions") return;
    if (exceptionItems.length === 0) return;
    const hasCurrent =
      (selectedExceptionKind === "recall" && Boolean(selectedRecallRequestId) && exceptionItems.some((i) => i.kind === "recall" && i.id === selectedRecallRequestId))
      || (selectedExceptionKind === "draft" && Boolean(selectedId) && exceptionItems.some((i) => i.kind === "draft" && i.id === selectedId))
      || (selectedExceptionKind === "personal" && Boolean(selectedPersonalId) && exceptionItems.some((i) => i.kind === "personal" && i.id === selectedPersonalId));
    if (hasCurrent) return;
    const first = exceptionItems[0];
    setSelectedExceptionKind(first.kind);
    if (first.kind === "recall") {
      setSelectedRecallRequestId(first.id);
    } else if (first.kind === "draft") {
      setSelectedId(first.id);
    } else {
      setSelectedPersonalId(first.id);
    }
  }, [filter, exceptionItems, selectedExceptionKind, selectedRecallRequestId, selectedId, selectedPersonalId]);

  const restorePersonalSelectionRef = useRef(entryState.restored);
  useEffect(() => {
    if (filter !== "personal" || humanSessionsLoading || humanSessionsError) return;
    const restoring = restorePersonalSelectionRef.current;
    restorePersonalSelectionRef.current = false;
    setSelectedPersonalId((current) =>
      current && filteredHumanSessions.some((session) => session.compose_id === current)
        ? current
        : restoring && current === null ? null : filteredHumanSessions[0]?.compose_id ?? null,
    );
  }, [filter, filteredHumanSessions, humanSessionsLoading, humanSessionsError]);

  const prevFilterRef = useRef(filter);
  const restoreProposalSelectionRef = useRef(entryState.restored);

  // When the user switches filters/tabs:
  // If the active filter has this draft, keep it selected.
  // If the active filter does not have this draft, deselect it (set to null).
  // When staying on the same filter (e.g. after sending or status refresh),
  // keep the current open draft so the outcome message stays visible.
  useEffect(() => {
    // Empty loading data must never overwrite a saved selection or a deep link.
    if (listLoading || listError || filter === "personal" || filter === "exceptions") return;
    const filterChanged = prevFilterRef.current !== filter;
    prevFilterRef.current = filter;
    const restoring = restoreProposalSelectionRef.current;
    restoreProposalSelectionRef.current = false;

    setSelectedId((current) => {
      if (filterChanged) {
        if (current && filteredSummaries.some((item) => item.draft_id === current)) {
          return current;
        }
        return null;
      }

      if (current && activeSummaries.some((item) => item.draft_id === current)) {
        return current;
      }

      // A request locator remains readable after its proposal leaves the active list.
      if (current && approvalRequestId && approvalDraftIdRef.current === current) return current;
      if (restoring && current === null) return null;

      return filteredSummaries[0]?.draft_id ?? null;
    });
  }, [activeSummaries, filteredSummaries, filter, listLoading, listError, approvalRequestId]);

  // Keyboard navigation: j/k for list, e for edit, p for preview, Cmd+S for save, Cmd+Enter for send
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      // Dialogs own their keyboard interactions; do not navigate or send behind them.
      if (confirmLeaveDraft || cleanupTargets || event.defaultPrevented || target?.closest('[role="dialog"]')) return;
      const isEditing =
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable);

      if ((event.metaKey || event.ctrlKey) && (event.key === "s" || event.key === "S")) {
        if (filter === "personal" && personalEditor && !personalSaving) {
          event.preventDefault();
          void savePersonalDraftEditor();
          return;
        }
        if (editor && !busy) {
          event.preventDefault();
          void saveDraftEditor();
          return;
        }
      }

      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key === "Enter") {
        if (filter !== "personal" && canPreview && !editor && !busy && !preview) {
          event.preventDefault();
          void handlePreview();
        }
        return;
      }

      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
        if (preview && approvalToken && !busy && (!preview.force_required || forceConfirmed)) {
          event.preventDefault();
          void handleSend();
        }
        return;
      }

      if (isEditing || event.metaKey || event.ctrlKey || event.altKey || target?.closest('[role="tablist"]')) return;

      if (event.key === "Escape" && approvalDrawerOpen) {
        event.preventDefault();
        setApprovalDrawerOpen(false);
        return;
      }

      if (event.key === "e") {
        if (filter === "personal" && selectedPersonalDraft && !personalEditor && !busy) {
          event.preventDefault();
          startPersonalEdit();
        } else if (filter !== "personal" && filter !== "exceptions" && canEdit && !editor && !busy) {
          event.preventDefault();
          startEdit();
        }
        return;
      }

      if (filter === "exceptions") return;

      if (filter === "personal") {
        if (paginatedHumanSessions.length === 0) return;
        if (event.key === "j" || event.key === "ArrowDown") {
          event.preventDefault();
          const currentIndex = paginatedHumanSessions.findIndex(
            (item) => item.compose_id === selectedPersonalId,
          );
          if (currentIndex < paginatedHumanSessions.length - 1) {
            requestNavigation(() => setSelectedPersonalId(paginatedHumanSessions[currentIndex + 1].compose_id));
          }
        } else if (event.key === "k" || event.key === "ArrowUp") {
          event.preventDefault();
          const currentIndex = paginatedHumanSessions.findIndex(
            (item) => item.compose_id === selectedPersonalId,
          );
          if (currentIndex > 0) {
            requestNavigation(() => setSelectedPersonalId(paginatedHumanSessions[currentIndex - 1].compose_id));
          }
        }
        return;
      }

      if (paginatedSummaries.length === 0) return;
      if (event.key === "j" || event.key === "ArrowDown") {
        event.preventDefault();
        const currentIndex = paginatedSummaries.findIndex((item) => item.draft_id === selectedId);
        if (currentIndex < paginatedSummaries.length - 1) {
          selectDraft(paginatedSummaries[currentIndex + 1].draft_id);
        }
      } else if (event.key === "k" || event.key === "ArrowUp") {
        event.preventDefault();
        const currentIndex = paginatedSummaries.findIndex((item) => item.draft_id === selectedId);
        if (currentIndex > 0) {
          selectDraft(paginatedSummaries[currentIndex - 1].draft_id);
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    filter,
    paginatedSummaries,
    paginatedHumanSessions,
    selectedId,
    selectedPersonalId,
    selectedPersonalDraft,
    personalEditor,
    personalSaving,
    editor,
    canEdit,
    canPreview,
    preview,
    approvalToken,
    busy,
    forceConfirmed,
    handleSend,
    handlePreview,
    saveDraftEditor,
    savePersonalDraftEditor,
    startEdit,
    startPersonalEdit,
    selectDraft,
    requestNavigation,
    confirmLeaveDraft,
    cleanupTargets,
  ]);

  const editorHtmlBody = editor?.htmlBody ?? "";
  const previewHtml = useMemo(() => buildEmailPreviewSrcDoc(editorHtmlBody, { theme: resolvedTheme }), [editorHtmlBody, resolvedTheme]);
  const personalEditorHtmlBody = personalEditor?.htmlBody ?? "";
  const personalPreviewHtml = useMemo(() => buildEmailPreviewSrcDoc(personalEditorHtmlBody, { theme: resolvedTheme }), [personalEditorHtmlBody, resolvedTheme]);

  const hasPreviewConfirmation = Boolean(preview && approvalToken);
  const focusNotice: {
    tone: "confirm" | "success" | "info" | "danger" | "attention" | "neutral";
    icon: UiIconName;
    title: string;
    description: string;
    hint?: string;
  } | null = (() => {
    if (!draft || hasPreviewConfirmation) return null;
    switch (draft.status) {
      case "sent":
        return {
          tone: "success",
          icon: "check-circle",
          title: "邮件已发送",
          description: "可在此回看内容，或到邮箱「已发送」查看。",
          hint: delivery?.attachment_materialization.status === "pending"
            ? "附件正在保存到本地，稍后会自动完成。"
            : undefined,
        };
      case "sending":
        return {
          tone: "info",
          icon: "send",
          title: "正在发送…",
          description: "请稍候，发送完成前请勿关闭或切换页面。",
        };
      case "failed":
        if (draft.last_error_code === "DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE") {
          return {
            tone: "attention",
            icon: "alert-triangle",
            title: "云端原邮件已删除或无法定位",
            description: "原邮件在邮箱服务端已不存在，邮件尚未发出；可编辑改为新邮件方式后重新准备发送。",
          };
        }
        return {
          tone: "danger",
          icon: "alert-triangle",
          title: "上次没有发送成功",
          description: "邮件尚未发出，可直接重试或先编辑内容。",
        };
      case "awaiting_confirmation":
      default:
        return null;
    }
  })();

  const showPersonalDetail = filter === "personal" || (filter === "exceptions" && selectedExceptionKind === "personal");
  const hasOpenDetail = Boolean(
    filter === "exceptions"
      ? (selectedExceptionKind === "recall" ? selectedRecallRequestId : selectedExceptionKind === "personal" ? selectedPersonalId || personalEditor : selectedId || editor)
      : showPersonalDetail
        ? selectedPersonalId || personalEditor
        : selectedId || editor,
  );

  return (
    <section
      className="mail-drafts-panel mail-workspace archetype-split"
      data-detail-open={hasOpenDetail ? "true" : "false"}
      aria-label="草稿箱工作区"
    >
      {/* Left List Pane (360px) */}
      <aside className="mail-drafts-list" aria-label="草稿箱列表">
        <header className="mail-drafts-list-header">
          <PageHeaderPortal
            className="mail-drafts-title-row"
            leading={
              <div className="mail-drafts-title-copy ui-header-leading">
                <h1 id="mail-drafts-title" className="ui-header-title">草稿箱</h1>
                <span
                  className="mail-drafts-role-badge ui-header-pill"
                  data-tone="info"
                  title={
                    filter === "done"
                      ? "已投递的历史邮件记录"
                      : filter === "personal"
                        ? "由你亲自起草的本地草稿"
                        : filter === "exceptions"
                          ? "统一处理撤回审批请求、投递待核验与发送失败记录"
                          : "AI 助手起草的邮件须由你审阅后方可发送"
                  }
                >
                  {filter === "done"
                    ? "已投递"
                    : filter === "personal"
                      ? "个人草稿"
                      : filter === "exceptions"
                        ? "异常与撤回"
                        : "AI 审阅"}
                </span>
                <span className="mail-drafts-count ui-header-pill" role="status">
                  {(filter === "personal"
                    ? humanSessionsLoading && humanSessions.length === 0
                    : filter === "exceptions"
                      ? (listLoading || humanSessionsLoading || recallLoading) && exceptionItems.length === 0
                      : listLoading && activeSummaries.length === 0)
                    ? "读取中…"
                    : (filter === "personal"
                      ? humanSessionsError && humanSessions.length === 0
                      : filter === "exceptions"
                        ? recallError && exceptionItems.length === 0 && !listLoading && !humanSessionsLoading
                        : listError && activeSummaries.length === 0)
                      ? "未加载"
                      : (
                        <CountText
                          value={total}
                          unit={filter === "done" || filter === "exceptions" ? "email" : "draft"}
                          scope={filter === "personal" ? "loaded" : "matching-query"}
                        />
                      )}
                </span>
              </div>
            }
            trailing={
              <div className="mail-drafts-header-actions">
                {(onOpenCompose || api.createMailDraft) && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    data-testid="mail-drafts-new-btn"
                    onClick={() => {
                      requestNavigation(() => {
                        if (onOpenCompose) onOpenCompose({ mode: "new" });
                        else if (api.createMailDraft) handleCreateNewDraft();
                      });
                    }}
                    disabled={busy || personalSaving}
                  >
                    + 写邮件
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-icon btn-ghost"
                  data-testid="mail-drafts-refresh-btn"
                  aria-label="刷新草稿列表"
                  title="刷新草稿列表"
                  onClick={handleRefreshAll}
                  disabled={listLoading || humanSessionsLoading || busy || personalSaving}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <polyline points="23 4 23 10 17 10" />
                    <polyline points="1 20 1 14 7 14" />
                    <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
                  </svg>
                </button>
              </div>
            }
          />

          <SubToolbar
            className="mail-drafts-subtoolbar"
            aria-label="草稿筛选栏"
            leading={
              <div
                className="mail-drafts-filter-chips"
                role="tablist"
                aria-label="草稿筛选"
                onKeyDown={(event) => {
                  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
                  event.preventDefault();
                  event.stopPropagation();
                  const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
                  const current = tabs.indexOf(document.activeElement as HTMLButtonElement);
                  const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
                    : (Math.max(0, current) + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
                  tabs[next]?.focus();
                  tabs[next]?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
                  handleFilterChange(DRAFT_FILTERS[next].value);
                }}
              >
                {DRAFT_FILTERS.map(({ value, label }) => {
                  const tabCount = value === "personal"
                    ? personalCount
                    : value === "awaiting"
                      ? awaitingCount
                      : value === "draft"
                        ? regularDraftCount
                        : value === "exceptions"
                          ? exceptionsCount
                          : doneCount;
                  return (
                    <button
                      key={value}
                      id={`mail-drafts-tab-${value}`}
                      type="button"
                      role="tab"
                      aria-selected={filter === value}
                      aria-controls="mail-drafts-results"
                      aria-label={tabCount > 0 ? `${label}（${tabCount} 封）` : label}
                      data-count={tabCount > 0 ? String(tabCount) : undefined}
                      tabIndex={filter === value ? 0 : -1}
                      className={`mail-drafts-filter-chip${filter === value ? " active" : ""}`}
                      onClick={() => handleFilterChange(value)}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            }
          />
          {filter === "personal" && (
            <p className="mail-drafts-scope" id="mail-drafts-scope">
              仅显示最近 50 封
            </p>
          )}
        </header>

        <div
          className="mail-drafts-list-scroll"
          ref={scrollContainerRef}
          id="mail-drafts-results"
          role="tabpanel"
          aria-labelledby={`mail-drafts-tab-${filter}`}
          aria-busy={filter === "personal" ? humanSessionsLoading : filter === "exceptions" ? (listLoading || humanSessionsLoading || recallLoading) : listLoading}
        >
          {(filter === "personal" ? humanSessionsError : filter === "exceptions" ? recallError : listError) && (
            <div className="mail-drafts-load-error" role="alert">
              <strong>{filter === "personal" ? "我的草稿加载失败" : filter === "exceptions" ? "撤回审批列表加载失败" : "邮件列表加载失败"}</strong>
              <span>{filter === "personal" ? humanSessionsError : filter === "exceptions" ? recallError : listError}</span>
              <button className="btn btn-secondary btn-sm" type="button" onClick={() => {
                if (filter === "personal") void loadHumanSessions();
                else if (filter === "exceptions") void loadRecallRequests();
                else void loadList();
              }}>重新加载</button>
            </div>
          )}
          {filter === "exceptions" ? (
            (listLoading || humanSessionsLoading || recallLoading) && exceptionItems.length === 0 ? (
              <p className="mail-draft-muted-box" role="status">正在读取撤回与异常记录…</p>
            ) : exceptionItems.length === 0 ? (
              <div className="mail-draft-empty-state">
                <p className="mail-draft-muted-box">暂无待审批撤回或投递异常记录。</p>
              </div>
            ) : (
              <div className="mail-drafts-list-items">
                {paginatedExceptions.map((entry) => {
                  if (entry.kind === "recall") {
                    const req = entry.request;
                    const effStatus = effectiveRecallStatus(req);
                    const badgeClass = effStatus === "pending"
                      ? "awaiting_confirmation"
                      : effStatus === "approved" || effStatus === "consumed"
                        ? "sent"
                        : effStatus === "expired" || effStatus === "changed"
                          ? "failed"
                          : "draft";
                    const active = selectedExceptionKind === "recall" && selectedRecallRequestId === req.approval_request_id;
                    return (
                      <button
                        key={`recall:${req.approval_request_id}`}
                        type="button"
                        data-testid="mail-recall-select"
                        className={`mail-draft-item ${active ? "active" : ""}`}
                        aria-pressed={active}
                        onClick={() => requestNavigation(() => {
                          setSelectedExceptionKind("recall");
                          setSelectedRecallRequestId(req.approval_request_id);
                        })}
                      >
                        <div className="mail-draft-item-top">
                          <strong className="mail-draft-item-subject">{req.preview?.subject || "邮件撤回申请"}</strong>
                          <span className={`mail-draft-status mail-draft-status--${badgeClass}`}>
                            {RECALL_STATUS_LABELS[effStatus]}
                          </span>
                        </div>
                        <div className="mail-draft-item-meta">
                          <span className="mail-draft-item-sub">
                            {req.preview?.to?.length ? `收件人：${req.preview.to.slice(0, 2).join(", ")}${req.preview.to.length > 2 ? " 等" : ""}` : `邮件 #${req.email_id}`}
                          </span>
                          <span className="mail-draft-item-date">{formatDate(entry.updatedAt || req.created_at)}</span>
                        </div>
                        <div className="mail-draft-item-signals">
                          <span className="mail-draft-actor-chip mail-draft-actor-chip--agent">
                            <UiIcon name="shield-alert" size={11} /> AI 撤回申请
                          </span>
                        </div>
                      </button>
                    );
                  }
                  if (entry.kind === "draft") {
                    const item = entry.draft;
                    const active = selectedExceptionKind === "draft" && item.draft_id === selectedId;
                    return (
                      <button
                        key={`draft:${item.draft_id}`}
                        type="button"
                        data-testid="mail-draft-select"
                        className={`mail-draft-item ${active ? "active" : ""}`}
                        aria-pressed={active}
                        onClick={() => {
                          setSelectedExceptionKind("draft");
                          selectDraft(item.draft_id);
                        }}
                      >
                        <div className="mail-draft-item-top">
                          <strong className="mail-draft-item-subject">{item.subject || "未命名草稿"}</strong>
                          <span className={`mail-draft-status mail-draft-status--${item.status}`}>
                            {item.status === "sent_unverified" ? "投递待核验" : "发送失败"}
                          </span>
                        </div>
                        <div className="mail-draft-item-meta">
                          <span className="mail-draft-item-sub">
                            {item.to.length > 0 ? `收件人：${item.to.slice(0, 2).join(", ")}${item.to.length > 2 ? " 等" : ""}` : "未指定收件人"}
                          </span>
                          <span className="mail-draft-item-date">{formatDate(item.updated_at)}</span>
                        </div>
                        <div className="mail-draft-item-signals">
                          <span className="mail-draft-actor-chip mail-draft-actor-chip--agent">
                            <UiIcon name="bot" size={11} /> AI 草稿
                          </span>
                          {item.status === "sent_unverified" && (
                            <span className="mail-draft-item-warning" data-testid="mail-draft-item-unverified">
                              <UiIcon name="alert-triangle" size={12} /> 已发出，请确认
                            </span>
                          )}
                          {item.status === "failed" && (
                            <span
                              className="mail-draft-item-warning mail-draft-item-warning--danger"
                              data-testid="mail-draft-item-failed"
                            >
                              <UiIcon name="x-circle" size={12} /> 发送失败 · 可编辑重试
                            </span>
                          )}
                        </div>
                      </button>
                    );
                  }
                  const session = entry.session;
                  const active = selectedExceptionKind === "personal" && session.compose_id === selectedPersonalId;
                  return (
                    <button
                      key={`personal:${session.compose_id}`}
                      type="button"
                      data-testid="mail-draft-personal-select"
                      className={`mail-draft-item ${active ? "active" : ""}`}
                      aria-pressed={active}
                      onClick={() => requestNavigation(() => {
                        setSelectedExceptionKind("personal");
                        setSelectedPersonalId(session.compose_id);
                      })}
                    >
                      <div className="mail-draft-item-top">
                        <strong className="mail-draft-item-subject">{session.subject || "（未填写主题）"}</strong>
                        <span className={`mail-draft-status mail-draft-status--${session.status}`}>
                          {session.status === "sent_unverified" ? "投递待核验" : "发送失败"}
                        </span>
                      </div>
                      <div className="mail-draft-item-meta">
                        <span className="mail-draft-item-sub">
                          {session.to?.length ? `收件人：${session.to.slice(0, 2).join(", ")}${session.to.length > 2 ? " 等" : ""}` : "未填写收件人"}
                        </span>
                        <span className="mail-draft-item-date">{formatDate(session.updated_at)}</span>
                      </div>
                      <div className="mail-draft-item-signals">
                        <span className="mail-draft-mode-chip">个人直写</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            )
          ) : filter === "personal" ? (
            <>
              {api.discardHumanCompose && ephemeralDrafts.length > 0 && (
                <div className="mail-drafts-ephemeral-banner" data-testid="mail-draft-ephemeral-banner">
                  <span>发现 {ephemeralDrafts.length} 封随手草稿，清理前可先查看。</span>
                  <button
                    type="button"
                    className="btn btn-secondary btn-xs"
                    data-testid="mail-draft-clean-ephemeral-btn"
                    onClick={() => setCleanupTargets([...ephemeralDrafts])}
                    disabled={busy || personalSaving || Boolean(personalEditor)}
                  >
                    清理…
                  </button>
                </div>
              )}
              {humanSessionsLoading && humanSessions.length === 0 ? (
                <p className="mail-draft-muted-box" role="status">正在读取个人草稿…</p>
              ) : humanSessionsError && humanSessions.length === 0 ? null : paginatedHumanSessions.length === 0 ? (
                <div className="mail-draft-empty-state">
                  <div className="mail-draft-empty-icon" aria-hidden="true">
                    <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                      <path d="M12 20h9" />
                      <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
                    </svg>
                  </div>
                  <p className="mail-draft-muted-box">还没有未写完的草稿，可点击右上角「+ 写邮件」开始撰写。</p>
                </div>
              ) : (
                <div className="mail-drafts-list-items">
                  {paginatedHumanSessions.map((session) => (
                    <button
                      key={session.compose_id}
                      type="button"
                      data-testid="mail-draft-personal-select"
                      className={`mail-draft-item ${session.compose_id === selectedPersonalId ? "active" : ""}`}
                      aria-pressed={session.compose_id === selectedPersonalId}
                      onClick={() => {
                        if (session.compose_id !== selectedPersonalId) requestNavigation(() => setSelectedPersonalId(session.compose_id));
                      }}
                    >
                      <div className="mail-draft-item-top">
                        <strong className="mail-draft-item-subject">{session.subject || "（未填写主题）"}</strong>
                        <span className={`mail-draft-status mail-draft-status--${session.status === "editing" ? "draft" : session.status}`}>
                          {session.status === "editing" ? "可继续写" : session.status === "failed" ? "发送失败" : "已发出 · 待确认"}
                        </span>
                      </div>
                      <div className="mail-draft-item-meta">
                        <span className="mail-draft-item-sub">
                          {session.to?.length ? `收件人：${session.to.join(", ")}` : "未填写收件人"}
                        </span>
                        <span className="mail-draft-item-date">{formatDate(session.updated_at)}</span>
                      </div>
                      {(session.status === "sent_unverified" || Boolean(session.expires_at)) && (
                        <div className="mail-draft-item-signals">
                          {session.status === "sent_unverified" && (
                            <span className="mail-draft-item-warning">已发出，请确认</span>
                          )}
                          {session.expires_at && (
                            <span
                              className={`mail-draft-item-expiry ${session.draft_value === "ephemeral"
                                ? "mail-draft-item-expiry--ephemeral"
                                : session.draft_value === "trivial"
                                  ? "mail-draft-item-expiry--trivial"
                                  : ""
                                }`}
                              title={`自动清理时间：${formatBeijingDateTime(session.expires_at)}`}
                            >
                              {session.draft_value === "ephemeral"
                                ? <><UiIcon name="zap" size={11} /> 24 小时后清理 · {formatDate(session.expires_at)}</>
                                : session.draft_value === "trivial"
                                  ? <><UiIcon name="hourglass" size={11} /> 3 天后清理 · {formatDate(session.expires_at)}</>
                                  : <><UiIcon name="hourglass" size={11} /> 保留至 {formatDate(session.expires_at)}</>}
                            </span>
                          )}
                        </div>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </>
          ) : (
            <>
              {listLoading && activeSummaries.length === 0 && <p className="mail-draft-muted-box">正在加载草稿…</p>}
              {!listLoading && !listError && activeSummaries.length === 0 && (
                <div className="mail-draft-empty-state">
                  <div className="mail-draft-empty-icon" aria-hidden="true">
                    <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                      <polyline points="14 2 14 8 20 8" />
                      <line x1="16" y1="13" x2="8" y2="13" />
                      <line x1="16" y1="17" x2="8" y2="17" />
                      <polyline points="10 9 9 9 8 9" />
                    </svg>
                  </div>
                  <p className="mail-draft-muted-box">这里还没有待确认的邮件。AI 助手或你起草的邮件会出现在这里。</p>
                </div>
              )}
              {!listLoading && activeSummaries.length > 0 && filteredSummaries.length === 0 && (
                <div className="mail-draft-empty-state">
                  <p className="mail-draft-muted-box">这里还没有邮件。</p>
                  {filter === "awaiting" && (personalCount > 0 || regularDraftCount > 0 || doneCount > 0) ? (
                    <div className="mail-draft-empty-actions">
                      {personalCount > 0 && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-xs"
                          onClick={() => handleFilterChange("personal")}
                        >
                          查看我写的 ({personalCount})
                        </button>
                      )}
                      {regularDraftCount > 0 && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-xs"
                          onClick={() => handleFilterChange("draft")}
                        >
                          查看未完成 ({regularDraftCount})
                        </button>
                      )}
                      {doneCount > 0 && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-xs"
                          onClick={() => handleFilterChange("done")}
                        >
                          查看已发送 ({doneCount})
                        </button>
                      )}
                    </div>
                  ) : null}
                </div>
              )}

              {paginatedSummaries.length > 0 && (
                <div className="mail-drafts-list-items">
                  {paginatedSummaries.map((item) => (
                    <button
                      key={item.draft_id}
                      type="button"
                      data-testid="mail-draft-select"
                      className={`mail-draft-item ${item.draft_id === selectedId ? "active" : ""}`}
                      aria-pressed={item.draft_id === selectedId}
                      onClick={() => selectDraft(item.draft_id)}
                    >
                      <div className="mail-draft-item-top">
                        <strong className="mail-draft-item-subject">{item.subject || "未命名草稿"}</strong>
                        <span className={`mail-draft-status mail-draft-status--${item.status}`}>
                          {STATUS_LABELS[item.status]}
                        </span>
                      </div>
                      <div className="mail-draft-item-meta">
                        <span className="mail-draft-item-sub">
                          {item.to.length} 位收件人
                          {item.to.length > 0
                            ? `（${item.to.slice(0, 2).join(", ")}${item.to.length > 2 ? " 等" : ""}）`
                            : "（未指定）"}
                          {item.cc.length > 0 ? ` · 抄送 ${item.cc.length}` : ""}
                        </span>
                        <span className="mail-draft-item-date">{formatDate(item.updated_at)}</span>
                      </div>
                      {(item.status === "awaiting_confirmation"
                        || (item.mode && item.mode !== "new")
                        || item.attachment_count > 0
                        || item.status === "sent_unverified"
                        || item.status === "failed"
                        || approvalExpired(item)
                        || Boolean(getApprovalTimeRemaining(item))) && (
                        <div className="mail-draft-item-signals">
                          {item.status === "awaiting_confirmation" && (
                            <span className="mail-draft-actor-chip mail-draft-actor-chip--agent" title="由 AI 助手起草">
                              <UiIcon name="bot" size={11} /> AI 助手起草
                            </span>
                          )}
                          {item.mode && item.mode !== "new" && (
                            <span className="mail-draft-mode-chip">{SHORT_MODE_LABELS[item.mode]}</span>
                          )}
                          {item.attachment_count > 0 && (
                            <span className="mail-draft-item-attachment" title={`${item.attachment_count} 个附件`}>
                              <UiIcon name="paperclip" size={11} /> {item.attachment_count}
                            </span>
                          )}
                          {item.status === "sent_unverified" && (
                            <span className="mail-draft-item-warning" data-testid="mail-draft-item-unverified">
                              <UiIcon name="alert-triangle" size={12} /> 已发出，请确认
                            </span>
                          )}
                          {item.status === "failed" && (
                            <span
                              className="mail-draft-item-warning mail-draft-item-warning--danger"
                              data-testid="mail-draft-item-failed"
                            >
                              <UiIcon name="x-circle" size={12} /> 发送失败 · 可编辑重试
                            </span>
                          )}
                          {approvalExpired(item) ? (
                            <span className="mail-draft-item-warning" data-testid="mail-draft-approval-expired">
                              确认已超时，请重新确认
                            </span>
                          ) : (
                            (() => {
                              const remaining = getApprovalTimeRemaining(item);
                              if (!remaining) return null;
                              return (
                                <span className="mail-draft-item-expiry" title={`请在此时间前确认：${formatBeijingDateTime(item.approval_expires_at)}`}>
                                  <UiIcon name="hourglass" size={11} /> {remaining.label}
                                </span>
                              );
                            })()
                          )}
                        </div>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
        </div>

        <MailboxPagination
          page={validPage}
          pageCount={pageCount}
          total={total}
          limit={limit}
          loading={filter === "personal" ? humanSessionsLoading : listLoading}
          unit="封"
          pageSizeOptions={[10, 20, 30, 50, 100, 200]}
          onPageChange={(nextPage) => requestNavigation(() => {
            const clamped = Math.min(Math.max(1, nextPage), pageCount);
            setPage(clamped);
            const start = (clamped - 1) * limit;
            if (filter === "personal") {
              const pageItems = filteredHumanSessions.slice(start, start + limit);
              if (selectedPersonalId && !pageItems.some((item) => item.compose_id === selectedPersonalId)) {
                setSelectedPersonalId(pageItems[0]?.compose_id ?? null);
              }
            } else {
              const pageItems = filteredSummaries.slice(start, start + limit);
              if (selectedId && !pageItems.some((item) => item.draft_id === selectedId)) {
                setSelectedId(pageItems[0]?.draft_id ?? null);
              }
            }
          })}
          onLimitChange={(nextLimit) => {
            requestNavigation(() => {
              setLimit(nextLimit);
              setPage(1);
              if (filter === "personal") {
                const pageItems = filteredHumanSessions.slice(0, nextLimit);
                if (selectedPersonalId && !pageItems.some((item) => item.compose_id === selectedPersonalId)) {
                  setSelectedPersonalId(pageItems[0]?.compose_id ?? null);
                }
              } else {
                const pageItems = filteredSummaries.slice(0, nextLimit);
                if (selectedId && !pageItems.some((item) => item.draft_id === selectedId)) {
                  setSelectedId(pageItems[0]?.draft_id ?? null);
                }
              }
            });
          }}
        />
      </aside>

      {/* Right Detail Pane (1fr) */}
      <section className="mail-draft-detail" aria-label="草稿详情">
        {filter === "exceptions" && selectedExceptionKind === "recall" ? (
          selectedRecallRequestId ? (
            <MailRecallApprovalView
              key={selectedRecallRequestId}
              requestId={selectedRecallRequestId}
              embedded
              api={recallReviewApi}
              initialDetail={selectedRecallRequest}
              onStatusChanged={() => {
                void loadRecallRequests();
                onDashboardUpdate?.();
              }}
            />
          ) : (
            <div className="mail-draft-empty">
              <p className="mail-draft-muted">从左侧选择一条撤回申请或投递异常记录。</p>
            </div>
          )
        ) : showPersonalDetail ? (
          personalEditor ? (
            <form className="mail-draft-editor" onSubmit={handleSavePersonalEdit} noValidate aria-busy={personalSaving}>
              <header className="mail-draft-detail-toolbar">
                <div className="mail-draft-detail-toolbar-left">
                  <h2>编辑个人草稿</h2>
                  <span
                    className={`mail-draft-dirty-pill ${personalDirtyFields.length > 0 ? "mail-draft-dirty-pill--dirty" : ""}`}
                    data-testid="mail-draft-personal-dirty-status"
                  >
                    {personalDirtyFields.length > 0
                      ? `● 有未保存的修改（${personalDirtyFields.join("、")}）· ${personalBackupAvailable ? "已临时保存" : "请及时保存"}`
                      : "✓ 已保存"}
                  </span>
                </div>
                <div className="mail-draft-detail-toolbar-right">
                  <button
                    type="submit"
                    className="btn btn-primary btn-sm"
                    disabled={personalSaving}
                    aria-busy={personalSaving}
                    title="快捷键：⌘ + S / Ctrl + S"
                  >
                    {personalSaving ? "保存中…" : "保存修改"}
                    {!personalSaving && <kbd className="mail-draft-kbd">⌘S</kbd>}
                  </button>
                  {confirmDiscardPersonalEdit ? (
                    <span className="mail-draft-discard-dirty-confirm" data-testid="mail-draft-personal-discard-dirty-confirm">
                      <span className="mail-draft-cancel-confirm-label">有未保存修改，确认放弃？</span>
                      <button
                        type="button"
                        className="btn btn-danger btn-xs"
                        data-testid="mail-draft-personal-discard-dirty-accept"
                        onClick={forceCancelPersonalEdit}
                        disabled={personalSaving}
                      >
                        放弃修改
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-xs"
                        data-testid="mail-draft-personal-discard-dirty-dismiss"
                        onClick={() => setConfirmDiscardPersonalEdit(false)}
                        disabled={personalSaving}
                      >
                        继续编辑
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => {
                        if (personalDirtyFields.length > 0) {
                          setConfirmDiscardPersonalEdit(true);
                        } else {
                          forceCancelPersonalEdit();
                        }
                      }}
                      disabled={personalSaving}
                    >
                      取消
                    </button>
                  )}
                  {onOpenCompose && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      title="打开独立全屏写信台进行大画布富文本编辑与附件管理"
                      data-testid="mail-draft-personal-open-compose"
                      aria-busy={personalSaving}
                      onClick={async () => {
                        const composeId = personalEditor.composeId;
                        if (personalDirtyFields.length > 0) {
                          const saved = await savePersonalDraftEditor();
                          if (!saved) return;
                          // The shell may consult its guard before React commits the saved state.
                          navigationDirtyRef.current = false;
                          navigationBusyRef.current = false;
                        }
                        onOpenCompose(undefined, composeId);
                      }}
                      disabled={personalSaving}
                    >
                      {personalSaving ? "保存中…" : "保存并继续撰写"}
                    </button>
                  )}
                </div>
              </header>

              {(error || message) && (
                <div className="mail-draft-editor-notice">
                  <DraftNotices error={error} message={message} />
                </div>
              )}

              <div className="mail-draft-editor-form-body">
                {pendingPersonalBackup && (
                  <div className="mail-draft-backup-banner" data-testid="mail-draft-personal-backup-banner" role="status">
                    <span>
                      发现上次没保存的内容（保存于 {formatDate(pendingPersonalBackup.saved_at)}），要恢复吗？
                    </span>
                    <div className="mail-draft-backup-banner-actions">
                      <button
                        type="button"
                        className="btn btn-primary btn-xs"
                        data-testid="mail-draft-personal-backup-restore"
                        onClick={handleRestorePersonalBackup}
                        disabled={personalSaving}
                      >
                        恢复未保存内容
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-xs"
                        data-testid="mail-draft-personal-backup-dismiss"
                        onClick={handleDismissPersonalBackup}
                        disabled={personalSaving}
                      >
                        忽略
                      </button>
                    </div>
                  </div>
                )}

                <details key={`${personalEditor.composeId}:personal-editor-meta`} className="mail-draft-section-disclosure">
                  <summary>
                    <span>收件人与主题信息</span>
                    <span className="mail-draft-meta-disclosure-count">
                      {formatRecipientSummary(splitValues(personalEditor.to), splitValues(personalEditor.cc), splitValues(personalEditor.bcc))} · {personalEditor.subject.trim() || "未填写主题"}
                    </span>
                  </summary>
                  <div className="mail-draft-section-disclosure-body">
                    <div className="mail-draft-form-grid">
                      <div className="mail-draft-form-row">
                        <label className="mail-draft-form-label">
                          <span>收件人</span>
                          <input
                            id="mail-draft-personal-to"
                            value={personalEditor.to}
                            onChange={(e) => {
                              setConfirmDiscardPersonalEdit(false);
                              setPersonalEditor((prev) => (prev ? { ...prev, to: e.target.value } : null));
                            }}
                            placeholder="alice@example.com，多个用逗号分隔"
                            disabled={personalSaving}
                          />
                        </label>
                        <label className="mail-draft-form-label">
                          <span>抄送</span>
                          <input
                            id="mail-draft-personal-cc"
                            value={personalEditor.cc}
                            onChange={(e) => {
                              setConfirmDiscardPersonalEdit(false);
                              setPersonalEditor((prev) => (prev ? { ...prev, cc: e.target.value } : null));
                            }}
                            placeholder="可选，多个逗号分隔"
                            disabled={personalSaving}
                          />
                        </label>
                      </div>
                      <div className="mail-draft-form-row">
                        <label className="mail-draft-form-label">
                          <span>主题</span>
                          <input
                            id="mail-draft-personal-subject"
                            value={personalEditor.subject}
                            onChange={(e) => {
                              setConfirmDiscardPersonalEdit(false);
                              setPersonalEditor((prev) => (prev ? { ...prev, subject: e.target.value } : null));
                            }}
                            placeholder="请输入邮件主题"
                            disabled={personalSaving}
                          />
                        </label>
                        <label className="mail-draft-form-label">
                          <span>密送</span>
                          <input
                            id="mail-draft-personal-bcc"
                            value={personalEditor.bcc}
                            onChange={(e) => {
                              setConfirmDiscardPersonalEdit(false);
                              setPersonalEditor((prev) => (prev ? { ...prev, bcc: e.target.value } : null));
                            }}
                            placeholder="可选，多个逗号分隔"
                            disabled={personalSaving}
                          />
                        </label>
                      </div>
                    </div>
                  </div>
                </details>

                <div className="mail-draft-form-label">
                  <div className="mail-draft-label-split">
                    <span>正文内容</span>
                  </div>
                  <div className="mail-draft-body-pane-switch" role="group" aria-label="个人草稿正文面板">
                    <label className="mail-draft-body-pane-option">
                      <input
                        id="mail-draft-body-pane-edit"
                        type="radio"
                        name="mail-draft-personal-body-pane"
                        value="edit"
                        defaultChecked
                      />
                      <span>编辑</span>
                    </label>
                    <label className="mail-draft-body-pane-option">
                      <input
                        id="mail-draft-body-pane-preview"
                        type="radio"
                        name="mail-draft-personal-body-pane"
                        value="preview"
                      />
                      <span>预览</span>
                    </label>
                  </div>
                  <div className="mail-draft-body-editor-grid">
                    <section className="mail-draft-body-editor-panel" aria-labelledby="mail-draft-personal-editor-title">
                      <div className="mail-draft-body-editor-panel-header">
                        <strong id="mail-draft-personal-editor-title">正文编辑</strong>
                        <span>可直接编辑文字与段落</span>
                      </div>
                      <VisualBodyEditor
                        value={personalEditor.htmlBody}
                        onChange={(htmlBody) => {
                          setConfirmDiscardPersonalEdit(false);
                          setPersonalEditor((prev) => (prev ? { ...prev, htmlBody } : null));
                        }}
                        disabled={personalSaving}
                      />
                    </section>
                    <section className="mail-draft-body-preview-panel" aria-labelledby="mail-draft-personal-preview-title">
                      <div className="mail-draft-body-editor-panel-header">
                        <strong id="mail-draft-personal-preview-title">实时预览</strong>
                        <span>沙箱隔离渲染效果</span>
                      </div>
                      <div className="mail-draft-body-preview">
                        <iframe title="个人草稿实时预览" sandbox="" srcDoc={personalPreviewHtml} />
                      </div>
                    </section>
                  </div>
                </div>
              </div>
            </form>
          ) : selectedPersonalDraft ? (
            <div className="mail-draft-personal-detail" data-testid="mail-draft-personal-detail">
              <header className="mail-draft-detail-toolbar">
                <div className="mail-draft-detail-toolbar-left">
                  <span className="mail-draft-actor-chip mail-draft-actor-chip--personal"><UiIcon name="user" size={12} /> 我写的草稿</span>
                </div>
                <div className="mail-draft-detail-toolbar-right">
                  {selectedPersonalEditable && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      data-testid="mail-draft-personal-edit-btn"
                      onClick={startPersonalEdit}
                      disabled={busy}
                      title="快捷编辑（快捷键：e）"
                    >
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                        <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                      </svg>
                      编辑草稿
                    </button>
                  )}
                  {api.discardHumanCompose && selectedPersonalEditable && !confirmDiscardPersonal && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm mail-draft-personal-discard-btn"
                      data-testid="mail-draft-personal-discard"
                      onClick={() => setConfirmDiscardPersonal(true)}
                      disabled={busy}
                    >
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <polyline points="3 6 5 6 21 6" />
                        <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                        <line x1="10" y1="11" x2="10" y2="17" />
                        <line x1="14" y1="11" x2="14" y2="17" />
                      </svg>
                      废弃草稿
                    </button>
                  )}
                  {api.discardHumanCompose && selectedPersonalEditable && confirmDiscardPersonal && (
                    <>
                      <span className="mail-draft-cancel-confirm-label">确认废弃草稿？</span>
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        data-testid="mail-draft-personal-discard-confirm"
                        onClick={() => void handleDiscardPersonal(selectedPersonalDraft)}
                        disabled={busy}
                      >
                        {busy ? "废弃中…" : "确认"}
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        data-testid="mail-draft-personal-discard-dismiss"
                        onClick={() => setConfirmDiscardPersonal(false)}
                        disabled={busy}
                      >
                        取消
                      </button>
                    </>
                  )}
                  {api.discardHumanCompose && !selectedPersonalEditable && (
                    <span
                      className="mail-draft-tag-muted"
                      data-testid="mail-draft-personal-undiscardable"
                      title="邮件发出后不能再编辑或删除；请到邮箱确认发送状态。"
                    >
                      {selectedPersonalDraft.status === "sent_unverified"
                        ? "已发出 · 待确认，不能编辑或删除"
                        : "已进入发送流程，不能编辑或废弃"}
                    </span>
                  )}
                </div>
              </header>
              {(error || message) && (
                <div className="mail-draft-editor-notice">
                  <DraftNotices error={error} message={message} />
                </div>
              )}
              <div className="mail-draft-detail-body mail-draft-detail-body--simple">
                <div className="mail-draft-tab-content mail-draft-tab-content--review">
                  <section className="mail-draft-email-card" aria-label="个人草稿内容">
                    <header className="mail-draft-email-card__header">
                      <div className="mail-draft-email-card__title-row">
                        <h2 className="mail-draft-subject-title">{selectedPersonalDraft.subject || "（无主题）"}</h2>
                      </div>
                      <div className="mail-draft-email-card__meta-row">
                        <span className="mail-draft-tag-muted">更新于 {formatDate(selectedPersonalDraft.updated_at)}</span>
                        {selectedPersonalDraft.expires_at && (
                          <span className="mail-draft-tag-muted" title={`自动清理时间：${formatBeijingDateTime(selectedPersonalDraft.expires_at)}`}>
                            · {selectedPersonalDraft.draft_value === "ephemeral"
                              ? <><UiIcon name="zap" size={12} /> 24h清理（截止 {formatDate(selectedPersonalDraft.expires_at)}）</>
                              : selectedPersonalDraft.draft_value === "trivial"
                                ? <><UiIcon name="hourglass" size={12} /> 3天清理（截止 {formatDate(selectedPersonalDraft.expires_at)}）</>
                                : <><UiIcon name="hourglass" size={12} /> 保留至 {formatDate(selectedPersonalDraft.expires_at)}</>}
                          </span>
                        )}
                      </div>
                    </header>
                    <details key={`${selectedPersonalDraft.compose_id}:personal-meta`} className="mail-draft-meta-disclosure">
                      <summary>
                        <span>收件人信息</span>
                        <span className="mail-draft-meta-disclosure-count">
                          {formatRecipientSummary(selectedPersonalDraft.to || [], selectedPersonalDraft.cc, selectedPersonalDraft.bcc)}
                        </span>
                      </summary>
                      <dl className="mail-draft-meta mail-draft-meta--clean">
                        <RecipientChips label="收件人" values={selectedPersonalDraft.to || []} />
                        {(selectedPersonalDraft.cc?.length ?? 0) > 0 && (
                          <RecipientChips label="抄送" values={selectedPersonalDraft.cc || []} />
                        )}
                        {(selectedPersonalDraft.bcc?.length ?? 0) > 0 && (
                          <RecipientChips label="密送" values={selectedPersonalDraft.bcc || []} />
                        )}
                      </dl>
                    </details>
                    <section
                      className={`mail-draft-content mail-draft-content--body ${bodyExpanded ? "mail-draft-content--expanded" : ""}`}
                      aria-label="个人草稿正文"
                    >
                      <div className="mail-draft-body-bar">
                        <button
                          type="button"
                          className="btn btn-ghost btn-xs"
                          data-testid="mail-draft-toggle-expand"
                          aria-expanded={bodyExpanded}
                          onClick={() => setBodyExpanded((prev) => !prev)}
                        >
                          {bodyExpanded ? "收起正文" : "展开阅读"}
                        </button>
                      </div>
                      <iframe title="个人草稿预览" sandbox="" srcDoc={buildEmailPreviewSrcDoc(selectedPersonalDraft.html_body || "", { theme: resolvedTheme })} />
                    </section>
                  </section>
                </div>
              </div>
              <footer className="mail-draft-action-dock" role="toolbar" aria-label="个人草稿操作栏">
                <div className="mail-draft-dock-left">
                  <span className="mail-draft-dock-status-text">
                    {selectedPersonalEditable
                      ? "已自动保存，可进入写信台继续撰写、添加附件并发送。"
                      : "邮件已经发出，请确认是否送达；不需要重发。"}
                  </span>
                </div>
                <div className="mail-draft-dock-actions">
                  {onOpenCompose ? (
                    <button
                      type="button"
                      className="btn btn-primary btn-md"
                      title={selectedPersonalEditable ? "继续编辑收件人、正文和附件" : "查看发送结果"}
                      data-testid="mail-draft-personal-open-compose"
                      onClick={() => onOpenCompose(undefined, selectedPersonalDraft.compose_id)}
                      disabled={busy}
                    >
                      {selectedPersonalEditable ? "继续撰写" : "查看发送状态"}
                    </button>
                  ) : selectedPersonalEditable ? (
                    <button
                      type="button"
                      className="btn btn-primary btn-md"
                      onClick={startPersonalEdit}
                      disabled={busy}
                    >
                      编辑草稿
                    </button>
                  ) : null}
                </div>
              </footer>
            </div>
          ) : (
            <div className="mail-draft-empty">
              <DraftNotices error={error} message={message} />
              <p className="mail-draft-muted">从左侧选择一封草稿，或点击「写邮件」新建。</p>
                  {onOpenCompose && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => onOpenCompose({ mode: "new" })}
                    >
                      + 写邮件
                    </button>
                  )}
            </div>
          )
        ) : editor ? (
          <form className="mail-draft-editor" onSubmit={handleSave} noValidate aria-busy={busy}>
            <header className="mail-draft-detail-toolbar">
              <div className="mail-draft-detail-toolbar-left">
                <h2>{editor.draftId ? "编辑邮件内容" : "撰写新邮件"}</h2>
                <span className="mail-draft-tag-muted">
                  {editor.draftId ? "保存后需要重新确认才能发送" : "保存后生成草稿"}
                </span>
              </div>
              <div className="mail-draft-detail-toolbar-right">
                <span
                  className={`mail-draft-dirty-pill ${editorDirtyFields.length > 0 ? "mail-draft-dirty-pill--dirty" : ""}`}
                  data-testid="mail-draft-dirty-status"
                >
                  {editorDirtyFields.length > 0
                    ? `● 有未保存的修改（${editorDirtyFields.join("、")}）· ${editorBackupAvailable ? "已临时保存" : "请及时保存"}`
                    : "✓ 内容已保存"}
                </span>
              </div>
            </header>

            {(error || message) && (
              <div className="mail-draft-editor-notice">
                <DraftNotices error={error} message={message} />
              </div>
            )}

            <div className="mail-draft-editor-form-body">
              {pendingBackup && (
                <div className="mail-draft-backup-banner" data-testid="mail-draft-backup-banner" role="status">
                  <span>
                    发现上次没保存的内容（保存于 {formatDate(pendingBackup.saved_at)}），要恢复吗？
                  </span>
                  <div className="mail-draft-backup-banner-actions">
                    <button
                      type="button"
                      className="btn btn-primary btn-xs"
                      data-testid="mail-draft-backup-restore"
                      onClick={handleRestoreBackup}
                      disabled={busy}
                    >
                      恢复未保存内容
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-xs"
                      data-testid="mail-draft-backup-dismiss"
                      onClick={handleDismissBackup}
                      disabled={busy}
                    >
                      忽略
                    </button>
                  </div>
                </div>
              )}

              <details
                key={`${editor.draftId || "new"}:editor-header`}
                ref={editorHeaderDetailsRef}
                className="mail-draft-section-disclosure"
              >
                <summary>
                  <span>收件人、主题与模式</span>
                  <span className="mail-draft-meta-disclosure-count">
                    {formatRecipientSummary(splitValues(editor.to), splitValues(editor.cc), splitValues(editor.bcc))} · {editor.subject.trim() || "未填写主题"} · {MODE_LABELS[editor.modeValue]}
                  </span>
                </summary>
                <div className="mail-draft-section-disclosure-body">
                  <div className="mail-draft-form-grid">
                    <div className="mail-draft-form-row">
                      <label className="mail-draft-form-label">
                        <span>收件人 <em className="mail-draft-required">*</em></span>
                        <input
                          id="mail-draft-to"
                          value={editor.to}
                          onChange={(event) => {
                            setConfirmDiscardEdit(false);
                            setEditor((current) => (current ? { ...current, to: event.target.value } : current));
                          }}
                          placeholder="alice@example.com，多个地址用逗号分隔"
                          disabled={busy}
                          required
                        />
                      </label>
                      <label className="mail-draft-form-label">
                        <span>抄送</span>
                        <input
                          id="mail-draft-cc"
                          value={editor.cc}
                          onChange={(event) => {
                            setConfirmDiscardEdit(false);
                            setEditor((current) => (current ? { ...current, cc: event.target.value } : current));
                          }}
                          placeholder="可选，多个地址逗号分隔"
                          disabled={busy}
                        />
                      </label>
                    </div>
                    <div className="mail-draft-form-row mail-draft-form-row--subject">
                      <label className="mail-draft-form-label">
                        <span>主题 <em className="mail-draft-required">*</em></span>
                        <input
                          id="mail-draft-subject"
                          value={editor.subject}
                          onChange={(event) => {
                            setConfirmDiscardEdit(false);
                            setEditor((current) => (current ? { ...current, subject: event.target.value } : current));
                          }}
                          placeholder="请输入邮件主题"
                          disabled={busy}
                          required
                        />
                      </label>
                      <label className="mail-draft-form-label">
                        <span>邮件模式</span>
                        <select
                          id="mail-draft-mode"
                          value={editor.modeValue}
                          onChange={(event) => {
                            setConfirmDiscardEdit(false);
                            setEditor((current) =>
                              current ? { ...current, modeValue: event.target.value as MailDraftMode } : current
                            );
                          }}
                          disabled={busy}
                        >
                          {Object.entries(MODE_LABELS).map(([value, label]) => (
                            <option key={value} value={value}>
                              {label}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>
                  </div>
                </div>
              </details>

              {/* 回复模式下的上下文锁定说明 */}
              {(editor.modeValue === "reply" || editor.modeValue === "threaded-forward") && editor.replyToApiMid && (
                <details key={`${editor.draftId || "new"}:editor-thread`} className="mail-draft-section-disclosure">
                  <summary>
                    <span>线程回复关联</span>
                    <span className="mail-draft-meta-disclosure-count">查看原邮件关联</span>
                  </summary>
                  <div className="mail-draft-thread-context-banner">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <polyline points="9 17 4 12 9 7" />
                      <path d="M20 18v-2a4 4 0 0 0-4-4H4" />
                    </svg>
                    <span>这是回复邮件，已关联原邮件（内部编号：<code>{editor.replyToApiMid}</code>）</span>
                  </div>
                </details>
              )}

              <div className="mail-draft-form-label">
                <div className="mail-draft-label-split">
                  <span>正文 <em className="mail-draft-required">*</em></span>
                </div>
                <div className="mail-draft-body-pane-switch" role="group" aria-label="正文面板">
                  <label className="mail-draft-body-pane-option">
                    <input id="mail-draft-body-pane-edit" type="radio" name="mail-draft-body-pane" value="edit" defaultChecked />
                    <span>编辑</span>
                  </label>
                  <label className="mail-draft-body-pane-option">
                    <input id="mail-draft-body-pane-preview" type="radio" name="mail-draft-body-pane" value="preview" />
                    <span>预览</span>
                  </label>
                </div>
                <div className="mail-draft-body-editor-grid">
                  <section className="mail-draft-body-editor-panel" aria-labelledby="mail-draft-body-editor-title">
                    <div className="mail-draft-body-editor-panel-header">
                      <strong id="mail-draft-body-editor-title">正文编辑</strong>
                    </div>
                    <VisualBodyEditor
                      value={editor.htmlBody}
                      onChange={(htmlBody) => {
                        setConfirmDiscardEdit(false);
                        setEditor((current) => (current ? { ...current, htmlBody } : current));
                      }}
                      disabled={busy}
                    />
                  </section>
                  <section className="mail-draft-body-preview-panel" aria-labelledby="mail-draft-live-preview-title">
                    <div className="mail-draft-body-editor-panel-header">
                      <strong id="mail-draft-live-preview-title">实时预览</strong>
                      <span>发送前还会再核对一次</span>
                    </div>
                    <div className="mail-draft-body-preview">
                      <iframe title="正文实时预览" sandbox="" srcDoc={previewHtml} />
                    </div>
                  </section>
                </div>
              </div>

              {/* 附件默认折叠：保持正文编辑聚焦，点击展开即可管理附件 */}
              <details key={`${editor.draftId || "new"}:editor-attachments`} className="mail-draft-section-disclosure">
                <summary>
                  <span>附件设置</span>
                  <span className="mail-draft-meta-disclosure-count">
                    {splitValues(editor.attachments).length > 0 ? `${splitValues(editor.attachments).length} 项` : "未添加"}
                  </span>
                </summary>
                <div className="mail-draft-section-disclosure-body">
                  <div className="mail-draft-form-label">
                    <div className="mail-draft-label-split">
                      <label htmlFor="mail-draft-attachments">附件</label>
                      <span className="mail-draft-field-hint">
                        每行一个 <code>rs_…</code> 资源 ID，或 <code>email_attachment:&lt;附件ID&gt;</code>
                      </span>
                    </div>
                    <textarea
                      id="mail-draft-attachments"
                      value={editor.attachments}
                      onChange={(event) => {
                        setConfirmDiscardEdit(false);
                        setEditor((current) => (current ? { ...current, attachments: event.target.value } : current));
                      }}
                      rows={2}
                      disabled={busy}
                      placeholder={"每行一个 rs_… 资源 ID，或 email_attachment:<附件ID>"}
                    />
                    <div className="mail-draft-attachment-picker">
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={toggleAttachmentPicker}
                        disabled={busy}
                        aria-expanded={pickerOpen}
                        aria-controls="mail-draft-attachment-picker"
                      >
                        从已收邮件选择附件
                      </button>
                      {pickerOpen && (
                        <div className="mail-draft-attachment-picker-body" id="mail-draft-attachment-picker">
                          {candidateStatus === "loading" && (
                            <p className="mail-draft-muted" role="status">正在加载候选附件…</p>
                          )}
                          {candidateStatus === "error" && (
                            <p className="mail-draft-error" role="alert">{candidateError}</p>
                          )}
                          {candidateStatus === "ready" && candidates.length === 0 && (
                            <p className="mail-draft-muted" role="status">没有找到匹配的已收邮件附件。</p>
                          )}
                          {candidateStatus === "ready" && candidates.length > 0 && (
                            <ul className="mail-draft-candidate-list">
                              {candidates.map((candidate) => {
                                const added = isAttachmentCandidatePresent(editor.attachments, candidate);
                                const label = candidate.filename || "未命名附件";
                                return (
                                  <li
                                    key={candidate.attachment_id}
                                    className={`mail-draft-candidate-item ${added ? "mail-draft-candidate-item--added" : ""}`}
                                  >
                                    <div className="mail-draft-candidate-main">
                                      <span className="mail-draft-candidate-name">{label}</span>
                                      <span className="mail-draft-candidate-meta">
                                        {formatBytes(candidate.size ?? -1)} · {formatDate(candidate.email_date)} ·{" "}
                                        {candidate.from_addr || "未知发件人"} · {candidate.email_subject}
                                      </span>
                                    </div>
                                    <button
                                      type="button"
                                      className="btn btn-secondary btn-sm"
                                      onClick={() => addAttachmentCandidate(candidate)}
                                      disabled={busy || added}
                                      aria-label={`添加附件 ${label}`}
                                    >
                                      {added ? "已添加" : "添加"}
                                    </button>
                                  </li>
                                );
                              })}
                            </ul>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </details>

              {/* 底层系统与调试参数：折叠至高级选项中，普通人类无需感知 */}
              <details key={`${editor.draftId || "new"}:editor-advanced`} className="mail-draft-advanced-fields">
                <summary className="mail-draft-advanced-summary">
                  <span>更多邮件设置（密送和回复关联）</span>
                </summary>
                <div className="mail-draft-advanced-content">
                  <div className="mail-draft-form-grid">
                    <label className="mail-draft-form-label">
                      <span>密送 (BCC)</span>
                      <input
                        id="mail-draft-bcc"
                        value={editor.bcc}
                        onChange={(event) => {
                          setConfirmDiscardEdit(false);
                          setEditor((current) => (current ? { ...current, bcc: event.target.value } : current));
                        }}
                        placeholder="多个地址逗号分隔"
                        disabled={busy}
                      />
                    </label>
                    <label className="mail-draft-form-label">
                      <span>回复对象的内部编号（高级）</span>
                      <input
                        id="mail-draft-reply-to"
                        value={editor.replyToApiMid}
                        onChange={(event) => {
                          setConfirmDiscardEdit(false);
                          setEditor((current) => (current ? { ...current, replyToApiMid: event.target.value } : current));
                        }}
                        placeholder="系统内部线程定位码"
                        disabled={busy}
                      />
                    </label>
                    <label className="mail-draft-form-label">
                      <span>原邮件序列号（可选）</span>
                      <input
                        id="mail-draft-reply-target"
                        value={editor.replyTargetRfcMessageId}
                        onChange={(event) => {
                          setConfirmDiscardEdit(false);
                          setEditor((current) =>
                            current ? { ...current, replyTargetRfcMessageId: event.target.value } : current
                          );
                        }}
                        placeholder="<message-id@example.com>"
                        disabled={busy}
                      />
                    </label>
                  </div>
                </div>
              </details>

              <footer className="mail-draft-editor-footer">
                <span
                  className={
                    editor.draftId && draft?.status === "awaiting_confirmation" && editorDirtyFields.length > 0
                      ? "mail-draft-editor-footer-warn"
                      : undefined
                  }
                  data-testid="mail-draft-editor-footer-hint"
                >
                  {editor.draftId
                    ? draft?.status === "awaiting_confirmation" && editorDirtyFields.length > 0
                      ? <><UiIcon name="alert-triangle" size={13} /> 已修改 {editorDirtyFields.join("、")}：保存后需要重新核对一次，并由你再次确认发送。</>
                      : "保存后需要重新核对一次，并由你再次确认发送。"
                    : "保存后会生成草稿，核对内容后再发送。"}
                </span>
                <div className="mail-draft-editor-actions">
                  {confirmDiscardEdit ? (
                    <span className="mail-draft-discard-dirty-confirm" data-testid="mail-draft-discard-dirty-confirm">
                      <span className="mail-draft-cancel-confirm-label">有未保存修改，确认放弃？</span>
                      <button
                        type="button"
                        className="btn btn-danger btn-xs"
                        data-testid="mail-draft-discard-dirty-accept"
                        onClick={() => {
                          clearDraftBackup(editor.draftId || PENDING_BACKUP_ID);
                          setConfirmDiscardEdit(false);
                          setPendingBackup(null);
                          setEditor(null);
                          setMessage(null);
                        }}
                        disabled={busy}
                      >
                        放弃修改
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-xs"
                        data-testid="mail-draft-discard-dirty-dismiss"
                        onClick={() => setConfirmDiscardEdit(false)}
                        disabled={busy}
                      >
                        继续编辑
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => {
                        if (editorDirtyFields.length > 0) {
                          setConfirmDiscardEdit(true);
                        } else {
                          clearDraftBackup(editor.draftId || PENDING_BACKUP_ID);
                          setPendingBackup(null);
                          setEditor(null);
                          setMessage(null);
                        }
                      }}
                      disabled={busy}
                    >
                      取消
                    </button>
                  )}
                  <button
                    type="submit"
                    className="btn btn-primary btn-sm"
                    disabled={busy}
                    aria-busy={busy}
                    title="快捷键：⌘ + S / Ctrl + S"
                  >
                    {busy ? "保存中…" : editor.draftId ? "保存修改" : "保存草稿"}
                    {!busy && <kbd className="mail-draft-kbd">⌘S</kbd>}
                  </button>
                </div>
              </footer>
            </div>
          </form>
        ) : detailLoading ? (
          <div className="mail-draft-empty">
            <p className="mail-draft-muted">正在加载草稿详情…</p>
          </div>
        ) : draft ? (
          <>
            <header className="mail-draft-detail-toolbar">
              <div className="mail-draft-detail-toolbar-left">
                <div className="mail-draft-tabs-nav mail-draft-view-tabs" role="tablist" aria-label="草稿详情">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === "review"}
                    className={`mail-draft-tab-btn ${activeTab === "review" ? "active" : ""}`}
                    onClick={() => setActiveTab("review")}
                    disabled={busy}
                  >
                    邮件内容
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === "audit"}
                    className={`mail-draft-tab-btn ${activeTab === "audit" ? "active" : ""}`}
                    onClick={() => setActiveTab("audit")}
                    disabled={busy}
                  >
                    处理记录{events.length > 0 ? `（${events.length}）` : ""}
                  </button>
                </div>
              </div>
              <div className="mail-draft-detail-toolbar-right mail-draft-actions">
                {approvalApi && (draft.status === "awaiting_confirmation" || (approvalRequestId && approvalDraftIdRef.current === draft.draft_id)) && (
                  <button
                    type="button"
                    className={`btn btn-xs mail-draft-approval-toggle${approvalDrawerOpen ? " mail-draft-approval-toggle--active" : ""}`}
                    data-testid="mail-draft-approval-toggle"
                    aria-expanded={approvalDrawerOpen}
                    aria-controls="mail-draft-agent-approval-panel"
                    onClick={() => setApprovalDrawerOpen((prev) => !prev)}
                    disabled={busy}
                  >
                    <UiIcon name="shield-check" size={12} />
                    <span>
                      {approvalSummary.pendingCount > 0
                        ? `审批详情（${approvalSummary.pendingCount}）`
                        : "审批详情"}
                    </span>
                  </button>
                )}
                {canEdit && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={startEdit}
                    disabled={busy}
                    title="修改这封邮件的内容"
                  >
                    <UiIcon name="pen" size={13} /> 编辑内容
                  </button>
                )}
                {(canDelete || (canEdit && onOpenCompose && api.createHumanCompose)) && (
                  <details
                    ref={moreMenuRef}
                    className="mail-draft-more"
                    onKeyDown={(event) => {
                      if (event.key === "Escape" && moreMenuRef.current?.open) {
                        event.preventDefault();
                        event.stopPropagation();
                        moreMenuRef.current.open = false;
                        setConfirmCancelDraft(false);
                        moreMenuRef.current.querySelector<HTMLElement>("summary")?.focus();
                      }
                    }}
                  >
                    <summary
                      className="btn btn-ghost btn-sm mail-draft-more__trigger"
                      aria-label="更多草稿操作"
                      title="更多草稿操作"
                    >
                      <UiIcon name="more-horizontal" size={15} />
                    </summary>
                    <div className="mail-draft-more__menu">
                      {canEdit && onOpenCompose && api.createHumanCompose && (
                        <div className="mail-draft-more__group">
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            title={handoffUnavailableReason || "复制一份草稿到写信页继续修改"}
                            aria-describedby="mail-draft-handoff-note"
                            data-testid="mail-draft-handoff-compose"
                            onClick={handleHandOffToCompose}
                            disabled={busy || Boolean(handoffUnavailableReason)}
                          >
                            <UiIcon name="arrow-up-right" size={13} /> 复制到写信页修改
                          </button>
                          <p
                            className={handoffUnavailableReason ? "mail-draft-handoff-note mail-draft-handoff-note--blocked" : "mail-draft-handoff-note"}
                            id="mail-draft-handoff-note"
                            role="note"
                          >
                            {handoffUnavailableReason || "会生成一份你可以编辑的草稿副本，原邮件和同意记录仍保留。"}
                          </p>
                        </div>
                      )}
                      {canDelete && !confirmCancelDraft && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm mail-draft-more__danger"
                          data-testid="mail-draft-cancel"
                          onClick={() => setConfirmCancelDraft(true)}
                          disabled={busy}
                        >
                          <UiIcon name="x-circle" size={13} /> 删除这封邮件
                        </button>
                      )}
                      {canDelete && confirmCancelDraft && (
                        <div className="mail-draft-more__confirm">
                          <span className="mail-draft-cancel-confirm-label">确认删除？</span>
                          <button
                            type="button"
                            className="btn btn-danger btn-sm"
                            data-testid="mail-draft-cancel-confirm"
                            onClick={handleCancelDraft}
                            disabled={busy}
                            aria-busy={busy}
                          >
                            {busy ? "删除中…" : "确认删除"}
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            data-testid="mail-draft-cancel-dismiss"
                            onClick={() => setConfirmCancelDraft(false)}
                            disabled={busy}
                          >
                            取消
                          </button>
                        </div>
                      )}
                    </div>
                  </details>
                )}
              </div>
            </header>

            <div className="mail-draft-detail-body mail-draft-detail-body--simple">
              <DraftNotices error={error} message={message} />

              {approvalApi && (draft.status === "awaiting_confirmation" || (approvalRequestId && approvalDraftIdRef.current === draft.draft_id)) && (
                <AgentApprovalSection
                  key={`${draft.draft_id}:${draft.current_revision_id}`}
                  api={approvalApi}
                  draftId={draft.draft_id}
                  initialRequestId={approvalDraftIdRef.current === draft.draft_id ? approvalRequestId : null}
                  expanded={approvalDrawerOpen}
                  onDetailChange={setApprovalDetailActive}
                  onRequestChange={setApprovalRequestId}
                  onSummaryChange={setApprovalSummary}
                  externalBusy={panelBusy || personalSaving || cleanupTargets !== null}
                  tryBeginOperation={tryBeginApprovalOperation}
                  finishOperation={finishApprovalOperation}
                  readOnly={draft.status !== "awaiting_confirmation"}
                  onRequestEdit={draft.status === "awaiting_confirmation" ? startEdit : undefined}
                />
              )}

              {activeTab === "review" ? (
                <div className="mail-draft-tab-content mail-draft-tab-content--review">
                  {draft.status === "sent_unverified" ? (
                    <section
                      ref={reviewWarningRef}
                      className="mail-draft-focus-card mail-draft-focus-card--warning mail-draft-review-warning"
                      role="alert"
                      aria-labelledby="mail-draft-review-title"
                    >
                      <span className="mail-draft-focus-card__icon" aria-hidden="true">
                        <UiIcon name="alert-triangle" size={16} />
                      </span>
                      <div className="mail-draft-focus-card__body">
                        <h2 id="mail-draft-review-title">这封邮件已经发出，只差最后确认</h2>
                        <p>
                          {draft.sent_api_mid || draft.sent_rfc_message_id
                            ? "邮箱已接收此邮件，但自动核对发现排版略有差异，暂未标为「已发出」。请不要重发——在「已发送」确认后点「确认已发出」（不会重发），或点「再检查一次」。"
                            : "暂时无法确认这封邮件是否已经发出。请先到邮箱「已发送」查看，请不要重发；确认后点「确认已发出」，或点「再检查一次」。"}
                        </p>
                        {(api.verifyMailDraft || api.resolveUnverifiedMailDraft) && (
                          <div className="mail-draft-review-warning-actions">
                            {api.resolveUnverifiedMailDraft && (
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                data-testid="mail-draft-resolve-sent-btn"
                                onClick={() => setPendingUnverifiedResolution("confirm_sent")}
                                disabled={busy}
                              >
                                {RESOLUTION_LABELS.confirm_sent.label}
                              </button>
                            )}
                            {api.verifyMailDraft && (
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                data-testid="mail-draft-review-verify-btn"
                                onClick={handleVerifyDelivery}
                                disabled={busy}
                                aria-busy={busy}
                              >
                                {busy ? "检查中…" : "再检查一次"}
                              </button>
                            )}
                            {api.resolveUnverifiedMailDraft && (
                              <>
                                <button
                                  type="button"
                                  className="btn btn-ghost btn-sm"
                                  data-testid="mail-draft-resolve-failed-btn"
                                  onClick={() => setPendingUnverifiedResolution("mark_failed")}
                                  disabled={busy}
                                >
                                  {RESOLUTION_LABELS.mark_failed.label}
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-ghost btn-sm"
                                  data-testid="mail-draft-resolve-dismiss-btn"
                                  onClick={() => setPendingUnverifiedResolution("dismiss")}
                                  disabled={busy}
                                >
                                  {RESOLUTION_LABELS.dismiss.label}
                                </button>
                              </>
                            )}
                          </div>
                        )}
                        {pendingUnverifiedResolution && api.resolveUnverifiedMailDraft && (
                          <div className="mail-draft-review-warning-confirm" data-testid="mail-draft-resolve-confirm">
                            <span>{RESOLUTION_LABELS[pendingUnverifiedResolution].confirm}</span>
                            <div className="mail-draft-review-warning-actions">
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                data-testid="mail-draft-resolve-confirm-btn"
                                onClick={() => void handleResolveUnverified(pendingUnverifiedResolution)}
                                disabled={busy}
                                aria-busy={busy}
                              >
                                {busy ? "处理中…" : RESOLUTION_LABELS[pendingUnverifiedResolution].label}
                              </button>
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                data-testid="mail-draft-resolve-cancel-btn"
                                onClick={() => setPendingUnverifiedResolution(null)}
                                disabled={busy}
                              >
                                取消
                              </button>
                            </div>
                          </div>
                        )}
                        {(draft.sent_api_mid || draft.sent_rfc_message_id || (delivery?.attachment_materialization.reasons?.length ?? 0) > 0) && (
                          <details className="mail-draft-meta-disclosure mail-draft-tech-details">
                            <summary>技术详情（排查问题时使用）</summary>
                            <div className="mail-draft-tech-details__body">
                              {draft.sent_api_mid && (
                                <p className="mail-draft-delivery-meta">
                                  发送回执编号：<code>{draft.sent_api_mid}</code>
                                </p>
                              )}
                              {draft.sent_rfc_message_id && (
                                <p className="mail-draft-delivery-meta">
                                  邮件标识：<code>{draft.sent_rfc_message_id}</code>
                                </p>
                              )}
                              {(delivery?.attachment_materialization.reasons?.length ?? 0) > 0 && (
                                <p className="mail-draft-delivery-meta" data-testid="mail-draft-materialization-reasons">
                                  {delivery!.attachment_materialization.reasons
                                    .map((code) => (ATTACHMENT_REASON_LABELS[code] ? `${ATTACHMENT_REASON_LABELS[code]}（${code}）` : code))
                                    .join("、")}
                                </p>
                              )}
                            </div>
                          </details>
                        )}
                      </div>
                    </section>
                  ) : focusNotice ? (
                    <section
                      ref={hasPreviewConfirmation ? previewSectionRef : undefined}
                      className={`mail-draft-focus-card mail-draft-focus-card--compact mail-draft-focus-card--${focusNotice.tone}`}
                      role={hasPreviewConfirmation ? undefined : "status"}
                      aria-live="polite"
                    >
                      <span className="mail-draft-focus-card__icon" aria-hidden="true">
                        <UiIcon name={focusNotice.icon} size={16} />
                      </span>
                      <div className="mail-draft-focus-card__body">
                        <div className="mail-draft-focus-card__headline">
                          <h2>{focusNotice.title}</h2>
                          <p>{focusNotice.description}</p>
                        </div>
                        {focusNotice.hint && <p className="mail-draft-focus-card__hint">{focusNotice.hint}</p>}
                        {hasPreviewConfirmation && preview?.force_required && (
                          <p className="mail-draft-focus-card__hint">
                            这封邮件包含受保护收件人，发送前还需要在下方勾选一次确认。
                          </p>
                        )}
                        {draft.status === "sent" && delivery && (
                          <>
                            {Number(delivery.reply_target?.related_pending_count || 0) > 0 && (
                              <p className="mail-draft-focus-card__hint">
                                发送成功，但关联的待办还有 {delivery.reply_target!.related_pending_count} 项没有完成。
                              </p>
                            )}
                            {(delivery.attachment_materialization.reasons?.length ?? 0) > 0 && (
                              <details className="mail-draft-meta-disclosure mail-draft-tech-details">
                                <summary>技术详情（排查问题时使用）</summary>
                                <div className="mail-draft-tech-details__body">
                                  <p className="mail-draft-delivery-meta" data-testid="mail-draft-materialization-reasons">
                                    {delivery.attachment_materialization.reasons
                                      .map((code) => (ATTACHMENT_REASON_LABELS[code] ? `${ATTACHMENT_REASON_LABELS[code]}（${code}）` : code))
                                      .join("、")}
                                  </p>
                                  {delivery.sent_api_mid && (
                                    <p className="mail-draft-delivery-meta">
                                      发送回执编号：<code>{delivery.sent_api_mid}</code>
                                    </p>
                                  )}
                                  {delivery.sent_rfc_message_id && (
                                    <p className="mail-draft-delivery-meta">
                                      邮件标识：<code>{delivery.sent_rfc_message_id}</code>
                                    </p>
                                  )}
                                </div>
                              </details>
                            )}
                          </>
                        )}
                      </div>
                    </section>
                  ) : null}

                  {draft.current_revision ? (
                    <section className="mail-draft-email-card" aria-labelledby="mail-draft-email-title">
                      <header className="mail-draft-email-card__header">
                        <div className="mail-draft-email-card__title-row">
                          <h2 id="mail-draft-email-title" className="mail-draft-subject-title">
                            {draft.current_revision.subject || "未命名草稿"}
                          </h2>
                          <div className="mail-draft-email-card__status-group">
                            <span className={`mail-draft-status mail-draft-status--${draft.status}`}>
                              {STATUS_LABELS[draft.status]}
                            </span>
                            {approvalApi && (draft.status === "awaiting_confirmation" || (approvalRequestId && approvalDraftIdRef.current === draft.draft_id)) && (() => {
                              const expiryText = approvalSummary.pendingCount > 0
                                ? approvalSummary.hasInvalidPending
                                  ? "请求已失效"
                                  : formatApprovalRemainingShort(approvalSummary.nextExpiresAt)
                                : null;
                              return expiryText ? (
                                <span className={`mail-draft-approval-pill${approvalSummary.hasInvalidPending ? " mail-draft-approval-pill--danger" : ""}`}>
                                  <UiIcon name="clock" size={11} /> {expiryText}
                                </span>
                              ) : null;
                            })()}
                          </div>
                        </div>
                        <div className="mail-draft-email-card__meta-row">
                          {isAgentActor(draft.current_revision?.created_by) && (
                            <span className="mail-draft-actor-chip mail-draft-actor-chip--agent" title="由 AI 助手起草">
                              <UiIcon name="bot" size={11} /> AI 助手起草
                            </span>
                          )}
                          <span className="mail-draft-tag-muted">更新于 {formatDate(draft.updated_at)}</span>
                        </div>
                      </header>

                      <details
                        key={`${draft.draft_id}:${draft.current_revision_id}:recipients`}
                        className="mail-draft-recipients-card mail-draft-meta-disclosure"
                        open
                      >
                        <summary>
                          <span>收件人信息</span>
                          <span className="mail-draft-meta-disclosure-count">
                            {formatRecipientSummary(
                              draft.current_revision.to,
                              draft.current_revision.cc,
                              draft.current_revision.bcc,
                            )}
                          </span>
                        </summary>
                        <div className="mail-draft-recipients-card__body">
                          <dl className="mail-draft-meta mail-draft-meta--clean">
                            <RecipientChips label="收件人" values={draft.current_revision.to} />
                            {draft.current_revision.cc.length > 0 && (
                              <RecipientChips label="抄送" values={draft.current_revision.cc} />
                            )}
                            {draft.current_revision.bcc.length > 0 && (
                              <RecipientChips label="密送" values={draft.current_revision.bcc} />
                            )}
                          </dl>
                          {(draft.current_revision.to.length > 0 || draft.current_revision.cc.length > 0) && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-xs mail-draft-copy-recipients-btn"
                              data-testid="mail-draft-copy-recipients"
                              onClick={() =>
                                handleCopyRecipients(
                                  draft.current_revision?.to || [],
                                  draft.current_revision?.cc || [],
                                )
                              }
                            >
                              {copiedRecipients ? "✓ 已复制" : "复制收件人"}
                            </button>
                          )}
                        </div>
                      </details>

                      {preview
                        && (draft.current_revision.mode === "reply" || draft.current_revision.mode === "threaded-forward")
                        && preview.preview.reply_target_resolved === false && (
                          <p className="mail-draft-action-note mail-draft-action-note--warning" data-testid="reply-target-standing">
                            本机没有找到这封原邮件的副本{preview.preview.reply_target_standing ? `：${preview.preview.reply_target_standing}` : ""}
                            发送前请确认回复对象正确。
                          </p>
                        )}

                      {(draft.current_revision.mode === "reply" || draft.current_revision.mode === "threaded-forward") && (
                        <details
                          key={`${draft.draft_id}:${draft.current_revision_id}:thread-anchor`}
                          className="mail-draft-thread-anchor"
                          open={draft.status === "awaiting_confirmation" || draft.status === "draft" || draft.status === "failed"}
                        >
                          <summary>
                            <span>{originalEmail ? `回复的原邮件：${originalEmail.subject || "（无主题）"}` : "回复的原邮件"}</span>
                            <span className="mail-draft-tag-muted">点击查看</span>
                          </summary>

                          {originalEmail && (
                            <div className="mail-draft-original-card" data-testid="mail-draft-original-email-card">
                              <div className="mail-draft-original-header">
                                <div className="mail-draft-original-from">
                                  <span className="mail-draft-tag-muted">原发件人</span>
                                  <strong>{originalEmail.from_name || originalEmail.from_addr}</strong>
                                  {originalEmail.from_name && originalEmail.from_addr && (
                                    <span className="mail-draft-field-hint">&lt;{originalEmail.from_addr}&gt;</span>
                                  )}
                                </div>
                                <div className="mail-draft-original-date">
                                  <span className="mail-draft-tag-muted">时间</span>
                                  <span>{formatDate(originalEmail.date)}</span>
                                </div>
                              </div>
                              <div className="mail-draft-original-body">
                                <div className="mail-draft-original-body-text">
                                  {originalEmail.text_body || originalEmail.snippet || "（无正文预览）"}
                                </div>
                              </div>
                            </div>
                          )}

                          {originalEmailLoading && (
                            <p className="mail-draft-muted mail-draft-thread-anchor-loading">
                              正在加载原邮件…
                            </p>
                          )}

                          <div className="mail-draft-thread-anchor-open">
                            <details className="mail-draft-meta-disclosure mail-draft-tech-details">
                              <summary>回复关联信息（排查问题时使用）</summary>
                              <div className="mail-draft-tech-details__body">
                                <p className="mail-draft-timeline-hash">
                                  原邮件编号：<code>{draft.current_revision.reply_to_api_mid || "未提供"}</code>
                                </p>
                                {draft.current_revision.reply_target_rfc_message_id && (
                                  <p className="mail-draft-timeline-hash">
                                    原邮件序列号：<code>{draft.current_revision.reply_target_rfc_message_id}</code>
                                  </p>
                                )}
                              </div>
                            </details>
                          </div>
                        </details>
                      )}

                      {draft.current_revision.attachments.length > 0 && (
                        <details
                          key={`${draft.draft_id}:${draft.current_revision_id}:attachments`}
                          className="mail-draft-section-disclosure"
                          open
                        >
                          <summary>
                            <span id="mail-draft-attachments-title">附件（{draft.current_revision.attachments.length} 个）</span>
                            <span className="mail-draft-meta-disclosure-count">
                              {formatAttachmentSummary(draft.current_revision.attachments)}
                            </span>
                          </summary>
                          <div className="mail-draft-section-disclosure-body">
                            <AttachmentsList attachments={draft.current_revision.attachments} />
                          </div>
                        </details>
                      )}

                      <div
                        className={`mail-draft-content mail-draft-content--body ${bodyExpanded ? "mail-draft-content--expanded" : ""}`}
                        aria-label="草稿正文"
                      >
                        <div className="mail-draft-body-bar">
                          <button
                            type="button"
                            className="btn btn-ghost btn-xs"
                            data-testid="mail-draft-toggle-expand"
                            aria-expanded={bodyExpanded}
                            onClick={() => setBodyExpanded((prev) => !prev)}
                          >
                            {bodyExpanded ? "收起正文" : "展开阅读"}
                          </button>
                        </div>
                        <iframe title="草稿正文预览" sandbox="" srcDoc={buildEmailPreviewSrcDoc(draft.current_revision.html_body || "", { theme: resolvedTheme })} />
                      </div>
                    </section>
                  ) : (
                    <>
                      <div className="mail-draft-audit-meta-strip">
                        <span className={`mail-draft-status mail-draft-status--${draft.status}`}>
                          {STATUS_LABELS[draft.status]}
                        </span>
                        {approvalApi && (draft.status === "awaiting_confirmation" || (approvalRequestId && approvalDraftIdRef.current === draft.draft_id)) && (() => {
                          const expiryText = approvalSummary.pendingCount > 0
                            ? approvalSummary.hasInvalidPending
                              ? "请求已失效"
                              : formatApprovalRemainingShort(approvalSummary.nextExpiresAt)
                            : null;
                          return expiryText ? (
                            <span className={`mail-draft-approval-pill${approvalSummary.hasInvalidPending ? " mail-draft-approval-pill--danger" : ""}`}>
                              <UiIcon name="clock" size={11} /> {expiryText}
                            </span>
                          ) : null;
                        })()}
                        <span className="mail-draft-tag-muted">更新于 {formatDate(draft.updated_at)}</span>
                      </div>
                      <p className="mail-draft-muted">这封邮件还没有可显示的内容。</p>
                    </>
                  )}
                </div>
              ) : (
                <div className="mail-draft-tab-content">
                  <div className="mail-draft-audit-meta-strip">
                    <span className={`mail-draft-status mail-draft-status--${draft.status}`}>
                      {STATUS_LABELS[draft.status]}
                    </span>
                    {approvalApi && (draft.status === "awaiting_confirmation" || (approvalRequestId && approvalDraftIdRef.current === draft.draft_id)) && (() => {
                      const expiryText = approvalSummary.pendingCount > 0
                        ? approvalSummary.hasInvalidPending
                          ? "请求已失效"
                          : formatApprovalRemainingShort(approvalSummary.nextExpiresAt)
                        : null;
                      return expiryText ? (
                        <span className={`mail-draft-approval-pill${approvalSummary.hasInvalidPending ? " mail-draft-approval-pill--danger" : ""}`}>
                          <UiIcon name="clock" size={11} /> {expiryText}
                        </span>
                      ) : null;
                    })()}
                    {isAgentActor(draft.current_revision?.created_by) && (
                      <span className="mail-draft-actor-chip mail-draft-actor-chip--agent" title="由 AI 助手起草">
                        <UiIcon name="bot" size={11} /> AI 助手起草
                      </span>
                    )}
                    <span className="mail-draft-tag-muted">更新于 {formatDate(draft.updated_at)}</span>
                  </div>
                  <div className="mail-draft-audit-container">
                    <div className="mail-draft-audit-heading">
                      <span className="mail-draft-eyebrow">处理记录</span>
                      <h2>这封邮件经历了什么</h2>
                      <p className="mail-draft-muted">这里记录起草、修改、同意和发送的每一步。</p>
                    </div>

                    {inspectedRevision && (
                      <section
                        className="mail-draft-revision-snapshot"
                        data-testid="mail-draft-revision-snapshot"
                        aria-label="历史上某一版的内容"
                      >
                        <div className="mail-draft-revision-snapshot-header">
                          <div className="mail-draft-revision-snapshot-title">
                            <span className="mail-draft-eyebrow">以前版本</span>
                            <h3>第 {inspectedRevision.revision_no} 版</h3>
                          </div>
                          <div className="mail-draft-revision-diff-badges">
                            {inspectedRevisionDiffs.length > 0 ? (
                              <span className="mail-draft-revision-diff-badge">
                                与当前内容相比，改动了：{inspectedRevisionDiffs.join("、")}
                              </span>
                            ) : (
                              <span className="mail-draft-revision-diff-badge mail-draft-revision-diff-badge--same">
                                与当前内容一致
                              </span>
                            )}
                            <button
                              type="button"
                              className="btn btn-secondary btn-xs"
                              data-testid="mail-draft-close-revision-snapshot"
                              onClick={() => setInspectedRevision(null)}
                            >
                              关闭
                            </button>
                          </div>
                        </div>

                        <div className="mail-draft-preview-body">
                          <iframe
                            title="以前版本的正文"
                            sandbox=""
                            srcDoc={buildEmailPreviewSrcDoc(inspectedRevision.html_body || "", { theme: resolvedTheme })}
                          />
                        </div>

                        <details key={`${inspectedRevision.revision_id}:snapshot-meta`} className="mail-draft-meta-disclosure">
                          <summary>
                            <span>收件人与主题</span>
                            <span className="mail-draft-meta-disclosure-count">
                              {formatRecipientSummary(inspectedRevision.to, inspectedRevision.cc, inspectedRevision.bcc)} · {inspectedRevision.subject || "—"}
                            </span>
                          </summary>
                          <dl className="mail-draft-meta">
                            <RecipientChips label="收件人" values={inspectedRevision.to} />
                            <RecipientChips label="抄送" values={inspectedRevision.cc} />
                            <div className="mail-draft-recipient-row">
                              <dt>主题</dt>
                              <dd>
                                <strong>{inspectedRevision.subject || "—"}</strong>
                              </dd>
                            </div>
                          </dl>
                        </details>

                        <details key={`${inspectedRevision.revision_id}:snapshot-tech`} className="mail-draft-meta-disclosure mail-draft-tech-details">
                          <summary>技术详情（排查问题时使用）</summary>
                          <div className="mail-draft-tech-details__body">
                            <p className="mail-draft-timeline-hash">
                              版本编号：<code>{inspectedRevision.revision_id}</code>
                            </p>
                            <p className="mail-draft-timeline-hash">
                              内容校验：<code>{inspectedRevision.content_hash}</code>
                            </p>
                          </div>
                        </details>
                      </section>
                    )}

                    <div className="mail-draft-audit-timeline">
                      {events.length > 0 ? (
                        events.map((evt) => {
                          const isFallbackRevision = evt.event_type === "revised" && evt.payload?.fallback_applied === true;
                          const errorCode = typeof evt.payload?.error_code === "string" ? evt.payload.error_code : null;
                          const mappedFailureReason = errorCode && Object.hasOwn(DRAFT_ERROR_MESSAGES, errorCode)
                            ? DRAFT_ERROR_MESSAGES[errorCode]
                            : null;
                          const fallbackReasonCode = typeof evt.payload?.fallback_reason === "string"
                            ? evt.payload.fallback_reason
                            : "DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE";
                          const previousModeLabel = typeof evt.payload?.previous_mode === "string"
                            ? (FALLBACK_MODE_LABELS[evt.payload.previous_mode] ?? evt.payload.previous_mode)
                            : FALLBACK_MODE_LABELS.reply;
                          const nextModeLabel = typeof evt.payload?.next_mode === "string"
                            ? (FALLBACK_MODE_LABELS[evt.payload.next_mode] ?? evt.payload.next_mode)
                            : FALLBACK_MODE_LABELS.new;
                          const fallbackApprovalLabel = (() => {
                            if (!isFallbackRevision) return null;
                            if ((draft.status === "sent" || draft.status === "sent_unverified")
                              && draft.current_revision_id === evt.revision_id) {
                              return "已重新确认并发送";
                            }
                            if ((hasPreviewConfirmation && preview?.revision_id === evt.revision_id)
                              || (draft.status === "awaiting_confirmation" && draft.approved_revision_id === evt.revision_id)) {
                              return "已生成新修订预览，待确认发送";
                            }
                            if (draft.current_revision_id && evt.revision_id && draft.current_revision_id !== evt.revision_id) {
                              return "已被更新修订替代";
                            }
                            return "旧审批已失效，需重新确认发送";
                          })();
                          const replyTargetClue = typeof evt.payload?.reply_target_clue === "string"
                            ? evt.payload.reply_target_clue
                            : null;
                          return (
                            <div key={evt.event_id} className="mail-draft-timeline-item">
                              <div className="mail-draft-timeline-bullet" />
                              <div className="mail-draft-timeline-content">
                                <div className="mail-draft-timeline-header">
                                  <span className="mail-draft-timeline-type">
                                    {isFallbackRevision
                                      ? "自动切换为新邮件模式"
                                      : (EVENT_TYPE_LABELS[evt.event_type] ?? "更新了邮件")}
                                  </span>
                                  <span className="mail-draft-timeline-time">{formatDate(evt.created_at)}</span>
                                </div>
                                <p className="mail-draft-timeline-actor">
                                  {isAgentActor(evt.actor) ? "AI 助手" : actorLabel(evt.actor)}
                                </p>
                                {isFallbackRevision && (
                                  <div className="mail-draft-timeline-fallback" data-testid="mail-draft-event-fallback-detail">
                                    <p className="mail-draft-muted">
                                      回退原因：云端原邮件已删除或无法定位（{fallbackReasonCode}）
                                    </p>
                                    <p className="mail-draft-muted">
                                      模式变化：{previousModeLabel} → {nextModeLabel}
                                    </p>
                                    <p className="mail-draft-muted">
                                      审批绑定：{fallbackApprovalLabel}
                                    </p>
                                  </div>
                                )}
                                {!isFallbackRevision && (evt.event_type === "failed" || evt.event_type === "delivery_failed") && errorCode && (
                                  <p className="mail-draft-muted" data-testid="mail-draft-event-error-detail">
                                    {mappedFailureReason ? `${mappedFailureReason}（${errorCode}）` : `错误代码：${errorCode}`}
                                  </p>
                                )}
                                {evt.revision_id && api.mailDraftRevision && (
                                  <div className="mail-draft-timeline-actions">
                                    <button
                                      type="button"
                                      className="btn btn-secondary btn-xs"
                                      data-testid={`mail-draft-view-revision-${evt.revision_id}`}
                                      onClick={() => void handleInspectRevision(evt.revision_id!)}
                                      disabled={revisionLoading}
                                    >
                                      {inspectedRevision?.revision_id === evt.revision_id ? "收起这一版内容" : "查看这一版内容"}
                                    </button>
                                  </div>
                                )}
                                <details className="mail-draft-meta-disclosure mail-draft-tech-details">
                                  <summary>技术详情（排查问题时使用）</summary>
                                  <div className="mail-draft-tech-details__body">
                                    <p className="mail-draft-timeline-hash">
                                      操作账号：<code>{evt.actor}</code>
                                    </p>
                                    {evt.revision_id && (
                                      <p className="mail-draft-timeline-hash">
                                        修订编号：<code>{evt.revision_id}</code>
                                      </p>
                                    )}
                                    {replyTargetClue && (
                                      <p className="mail-draft-timeline-hash">
                                        原回复目标线索：<code>{replyTargetClue}</code>
                                      </p>
                                    )}
                                    <p className="mail-draft-timeline-hash">
                                      记录校验：<code>{evt.payload_hash}</code>
                                    </p>
                                  </div>
                                </details>
                              </div>
                            </div>
                          );
                        })
                      ) : (
                        <div className="mail-draft-timeline-item">
                          <div className="mail-draft-timeline-bullet active" />
                          <div className="mail-draft-timeline-content">
                            <div className="mail-draft-timeline-header">
                              <span className="mail-draft-timeline-type">当前内容</span>
                              <span className="mail-draft-timeline-time">{formatDate(draft.updated_at)}</span>
                            </div>
                            <p className="mail-draft-timeline-actor">
                              {actorLabel(draft.current_revision?.created_by)}
                            </p>
                            {draft.current_revision?.content_hash && (
                              <details className="mail-draft-meta-disclosure mail-draft-tech-details">
                                <summary>技术详情（排查问题时使用）</summary>
                                <div className="mail-draft-tech-details__body">
                                  <p className="mail-draft-timeline-hash">
                                    内容校验：<code>{draft.current_revision.content_hash}</code>
                                  </p>
                                </div>
                              </details>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>

            <footer
              className="mail-draft-action-dock"
              data-testid="mail-draft-action-dock"
              role="toolbar"
              aria-label="发送操作"
            >
              <div className="mail-draft-dock-left">
                <div className="mail-draft-dock-stage">
                  {hasPreviewConfirmation ? (
                    <span className="mail-draft-dock-status-text mail-draft-dock-status-text--ready">
                      <UiIcon name="shield-check" size={14} />{" "}
                      {delivery?.fallback?.applied && delivery.fallback.revision_id === preview?.revision_id
                        ? "云端原邮件已删除，已切换为新邮件模式 · 核对后点击右侧「确认发送」"
                        : "核对无误后，点击右侧「确认发送」"}
                    </span>
                  ) : draft.status === "awaiting_confirmation" ? (
                    <span className="mail-draft-dock-status-text mail-draft-dock-status-text--pending">
                      <UiIcon name="hourglass" size={14} /> 尚未发出 · 核对后点右侧「准备发送」
                    </span>
                  ) : draft.status === "sending" ? (
                    <span className="mail-draft-dock-status-text mail-draft-dock-status-text--busy">
                      <UiIcon name="send" size={14} /> 正在发送，请稍候…
                    </span>
                  ) : draft.status === "sent" ? (
                    <span className="mail-draft-dock-status-text mail-draft-dock-status-text--success">
                      <UiIcon name="check-circle" size={14} /> 邮件已成功发出
                    </span>
                  ) : draft.status === "sent_unverified" ? (
                    <span className="mail-draft-dock-status-text mail-draft-dock-status-text--warning">
                      <UiIcon name="alert-triangle" size={14} /> 邮件已发出，请确认是否送达（不用重发）
                    </span>
                  ) : draft.status === "failed" ? (
                    <span className="mail-draft-dock-status-text mail-draft-dock-status-text--danger">
                      <UiIcon name="alert-triangle" size={14} /> 上次没有发送成功，可以再试一次
                    </span>
                  ) : (
                    <span className="mail-draft-dock-status-text">
                      核对内容后，点击右侧「准备发送」（不会直接发出）
                    </span>
                  )}
                </div>

                {hasPreviewConfirmation && preview?.approval_expires_at && (
                  <span className="mail-draft-dock-expiry">
                    有效期至 {formatBeijingDateTime(preview.approval_expires_at)}
                  </span>
                )}

                {hasPreviewConfirmation && preview?.force_required && (
                  <label className="mail-draft-dock-force-label" htmlFor="mail-draft-dock-force-confirm">
                    <input
                      id="mail-draft-dock-force-confirm"
                      type="checkbox"
                      checked={forceConfirmed}
                      onChange={(event) => setForceConfirmed(event.target.checked)}
                      disabled={busy}
                    />
                    <span>这个收件人在受保护名单中，我确认仍要发送</span>
                  </label>
                )}
              </div>

              <div className="mail-draft-dock-actions">
                {hasPreviewConfirmation ? (
                  <>
                    <button
                      type="button"
                      className="btn btn-secondary btn-md"
                      onClick={clearApproval}
                      disabled={busy}
                    >
                      先不发送
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary btn-md mail-draft-dock-btn-send"
                      onClick={handleSend}
                      disabled={busy || (preview?.force_required && !forceConfirmed)}
                      aria-busy={busy}
                      title="快捷键：⌘ + Enter / Ctrl + Enter"
                    >
                      <UiIcon name="send" size={14} />
                      {busy ? "发送中…" : "确认发送"}
                      {!busy && <kbd className="mail-draft-kbd">⌘↵</kbd>}
                    </button>
                  </>
                ) : canPreview ? (
                  <button
                    type="button"
                    className="btn btn-primary btn-md mail-draft-dock-btn-preview"
                    onClick={handlePreview}
                    disabled={busy}
                    aria-busy={busy}
                    title="快捷键：⌘⇧↵ / Ctrl+Shift+Enter"
                  >
                    <UiIcon name="shield-check" size={14} />
                    {busy ? "处理中…" : "准备发送"}
                    {!busy && <kbd className="mail-draft-kbd">⌘⇧↵</kbd>}
                  </button>
                ) : draft.status === "sent_unverified" && (api.verifyMailDraft || api.resolveUnverifiedMailDraft) ? (
                  <>
                    {api.verifyMailDraft && (
                      <button
                        type="button"
                        className={api.resolveUnverifiedMailDraft ? "btn btn-secondary btn-md mail-draft-dock-btn-verify" : "btn btn-primary btn-md mail-draft-dock-btn-verify"}
                        data-testid="mail-draft-verify-btn"
                        onClick={handleVerifyDelivery}
                        disabled={busy}
                        aria-busy={busy}
                      >
                        <UiIcon name="check-circle" size={14} />
                        {busy ? "检查中…" : "再检查一次"}
                      </button>
                    )}
                    {api.resolveUnverifiedMailDraft && (
                      <button
                        type="button"
                        className="btn btn-primary btn-md"
                        data-testid="mail-draft-dock-resolve-sent-btn"
                        onClick={() => {
                          setPendingUnverifiedResolution("confirm_sent");
                          if (typeof reviewWarningRef.current?.scrollIntoView === "function") {
                            reviewWarningRef.current.scrollIntoView({ behavior: "smooth", block: "nearest" });
                          }
                        }}
                        disabled={busy}
                      >
                        {RESOLUTION_LABELS.confirm_sent.label}
                      </button>
                    )}
                  </>
                ) : null}
              </div>
            </footer>
          </>
        ) : (
          <div className="mail-draft-empty">
            <div className="mail-draft-empty-icon">
              <UiIcon name="mail" size={34} />
            </div>
            <h2>选择一封邮件查看</h2>
            <p className="mail-draft-empty-desc">
              {filter === "done"
                ? "从左侧选择一封已发送邮件查看详情与投递核验记录。"
                : filter === "draft"
                  ? "从左侧选择一封未完成草稿继续审阅与编辑。"
                  : "从左侧选择一封 AI 助手草稿，核对收件人、回复对象、附件与正文后，再决定放行或退回。"}
            </p>
          </div>
        )}
      </section>
      <ConfirmModal
        isOpen={cleanupTargets !== null}
        title="清理临时草稿？"
        message={`将删除已确认的 ${cleanupTargets?.length ?? 0} 封临时草稿，删除后无法恢复。发送中或等待确认的邮件不会删除。`}
        confirmText="确认清理"
        cancelText="保留草稿"
        onCancel={() => setCleanupTargets(null)}
        onConfirm={() => { if (cleanupTargets) void handleCleanEphemeralDrafts(cleanupTargets); }}
      />
      <ConfirmModal
        isOpen={confirmLeaveDraft}
        title="当前草稿有未保存修改"
        message="建议先保存修改再离开。继续离开后，未保存的修改可能丢失。"
        confirmText="仍然离开"
        cancelText="继续编辑"
        onCancel={() => {
          pendingNavigationRef.current = null;
          navigationPromptRef.current = false;
          pendingExternalNavigationRef.current?.(false);
          pendingExternalNavigationRef.current = null;
          setConfirmLeaveDraft(false);
        }}
        onConfirm={() => {
          const navigate = pendingNavigationRef.current;
          pendingNavigationRef.current = null;
          navigationPromptRef.current = false;
          navigationDirtyRef.current = false;
          setConfirmLeaveDraft(false);
          setEditor(null);
          setPersonalEditor(null);
          setPendingBackup(null);
          setPendingPersonalBackup(null);
          navigate?.();
          pendingExternalNavigationRef.current?.(true);
          pendingExternalNavigationRef.current = null;
        }}
      />
    </section>
  );
}
