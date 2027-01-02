import React, { ChangeEvent, FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Kbd, PageHeaderPortal } from "./ui";
import { UiIcon } from "./ui/SvgIcon";
import { restoreFocusSafely, trapFocusInContainer } from "../utils/focusTrap";

import { buildEmailPreviewSrcDoc, sanitizeEmailHtml } from "../email-html";
import {
  backupIsFresh,
  backupIsNewer,
  clearDraftBackup,
  differingFieldLabels,
  PENDING_BACKUP_ID,
  readDraftBackup,
  writeDraftBackup,
  type ComposeDraftBackup,
} from "../compose-draft-backup";
import { createWorkspaceApi, newWorkspaceRequestId, WorkspaceApi, WorkspaceApiError } from "../workspace/api";
import { upsertWaitingSituation, type TrackProgressApiSubset } from "../workspace/track-progress";
import type { MatchedOpenSituation, ProtectedRecipientsSnapshot } from "../types";
import { ComposeParticipantPicker } from "./ComposeParticipantPicker";
import { ImageLightbox } from "./ImageLightbox";
import { normalizeRecipient, RecipientPicker, splitDraft, type RecipientField } from "./RecipientPicker";
import { TrackProgressForm, type TrackProgressPayload } from "./TrackProgressForm";
import { quickLookLocalFile, readDroppedAttachment, subscribeDesktopFileDrag } from "../utils/hostSurface";
import type {
  ContactCandidate,
  EmailTemplateSummary,
  HumanComposeCreateInput,
  HumanComposeIntent,
  HumanComposeMode,
  HumanComposeReplyScope,
  HumanComposeSession,
  HumanComposeSendResult,
} from "../workspace/types";

export type ComposeMailApi = Pick<
  WorkspaceApi,
  | "humanComposeSessions"
  | "humanComposeSession"
  | "contacts"
  | "createHumanCompose"
  | "updateHumanCompose"
  | "uploadHumanComposeAttachment"
  | "removeHumanComposeAttachment"
  | "sendHumanCompose"
  | "humanComposeSend"
  | "verifyHumanComposeSend"
  | "discardHumanCompose"
> & Partial<Pick<
  WorkspaceApi,
  | "emailTemplates"
  | "renderEmailTemplate"
  | "emailByMid"
  | "createSituation"
  | "updateSituation"
  | "reviewSituation"
  | "attachSituationEmail"
  | "attachSituationThread"
  | "situationMatch"
  | "situations"
>> & {
  protectedRecipients?: () => Promise<ProtectedRecipientsSnapshot>;
};

type RecipientLists = Record<RecipientField, string[]>;
type SaveState = "idle" | "saving" | "saved" | "failed" | "conflict";
/** The content a save snapshot always carries. */
type ComposePayload = { to: string[]; cc: string[]; bcc: string[]; subject: string; html_body: string };
type EmailTemplateContext = {
  composeId: string;
  editSeq: number;
  templateId: string;
  templateName: string;
  sourceLabel: string;
};
type EmailTemplateWork = EmailTemplateContext & { controller: AbortController };
type EmailTemplatePreview = EmailTemplateContext & { html: string; warnings: Array<{ code: string; message: string }> };

export type HumanComposeLaunch = {
  mode: HumanComposeMode;
  /** Explicit new-mail entry points must not restore an unrelated stored draft. */
  fresh?: boolean;
  sourceEmailId?: number;
  replyScope?: HumanComposeReplyScope;
  includeAttachments?: boolean;
  initialBodyText?: string;
};

export type ComposeReplyBackfillMode = "append" | "replace";

export type ComposeMailLiveController = {
  getState: () => {
    composeId: string | null;
    sourceEmailId: number | null;
    mode: HumanComposeMode | null;
    status: HumanComposeSession["status"] | null;
    draftValue: HumanComposeSession["draft_value"] | null;
    hasUnsavedUserContent: boolean;
    subject: string;
    version: number;
  };
  canLeave?: () => boolean;
  applyReplyBackfill: (extractedText: string, mode: ComposeReplyBackfillMode) => Promise<HumanComposeSession | null>;
};

export function plainTextToHtmlParagraphs(text: string): string {
  const escaped = text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
  return escaped
    .split(/\r?\n/)
    .map((line) => (line.length > 0 ? `<p>${line}</p>` : "<p><br></p>"))
    .join("");
}

const REPLY_BODY_BOUNDARY_SELECTOR = '[data-mail-block="signature"], blockquote.ReferenceQuote';

function splitUserBodyAndPreservedTail(existingHtml: string): { userBodyHtml: string; preservedTailHtml: string } {
  const sanitized = sanitizeEmailHtml(existingHtml);
  if (typeof document === "undefined") {
    const sigIdx = sanitized.search(/<[^>]+data-mail-block=["']signature["'][^>]*>/i);
    const quoteIdx = sanitized.search(/<blockquote\b[^>]*class=["'][^"']*\bReferenceQuote\b/i);
    const candidates = [sigIdx, quoteIdx].filter((idx) => idx >= 0);
    if (candidates.length === 0) return { userBodyHtml: sanitized, preservedTailHtml: "" };
    const splitAt = Math.min(...candidates);
    return {
      userBodyHtml: sanitized.slice(0, splitAt),
      preservedTailHtml: sanitized.slice(splitAt),
    };
  }

  const container = document.createElement("div");
  container.innerHTML = sanitized;
  const boundary = container.querySelector(REPLY_BODY_BOUNDARY_SELECTOR);
  if (!boundary) {
    return { userBodyHtml: container.innerHTML, preservedTailHtml: "" };
  }

  const userBodyContainer = document.createElement("div");
  if (boundary.parentNode === container) {
    while (container.firstChild && container.firstChild !== boundary) {
      userBodyContainer.appendChild(container.firstChild);
    }
    return {
      userBodyHtml: userBodyContainer.innerHTML,
      preservedTailHtml: container.innerHTML,
    };
  }

  const range = document.createRange();
  range.setStart(container, 0);
  range.setEndBefore(boundary);
  userBodyContainer.appendChild(range.extractContents());
  return {
    userBodyHtml: userBodyContainer.innerHTML,
    preservedTailHtml: container.innerHTML,
  };
}

export function extractUserBodyRegionHtml(existingHtml: string): string {
  return splitUserBodyAndPreservedTail(existingHtml).userBodyHtml;
}

export function mergeReplyDraftHtml(
  existingHtml: string,
  extractedText: string,
  mode: ComposeReplyBackfillMode,
): string {
  const trimmed = extractedText.trim();
  const injectedHtml = trimmed ? sanitizeEmailHtml(plainTextToHtmlParagraphs(trimmed)) : "";
  const { userBodyHtml, preservedTailHtml } = splitUserBodyAndPreservedTail(existingHtml);

  let nextUserBodyHtml: string;
  if (mode === "replace") {
    nextUserBodyHtml = injectedHtml || userBodyHtml;
  } else if (!injectedHtml) {
    nextUserBodyHtml = userBodyHtml;
  } else if (!hasVisibleBodyContent(userBodyHtml)) {
    nextUserBodyHtml = injectedHtml;
  } else {
    const endsWithEmptyParagraph = /<p>\s*<br\s*\/?>\s*<\/p>\s*$/iu.test(userBodyHtml);
    const separator = endsWithEmptyParagraph ? "" : "<p><br></p>";
    nextUserBodyHtml = `${userBodyHtml}${separator}${injectedHtml}`;
  }

  return sanitizeEmailHtml(`${nextUserBodyHtml}${preservedTailHtml}`);
}

const defaultApi = createWorkspaceApi();
const COMPOSE_STORAGE_KEY = "zymail.compose_id";
/** Idle debounce after the last keystroke. */
const SAVE_DEBOUNCE_MS = 700;
/** Upper bound so continuous typing still reaches the server (debounce + max wait). */
const SAVE_MAX_WAIT_MS = 5000;
/** Bounded backoff for transient failures; each retry replays the same idempotent request. */
const SAVE_RETRY_DELAYS_MS = [1000, 4000];
/** A keepalive flush that never settles (page restored from bfcache) must not block autosave. */
const KEEPALIVE_WATCHDOG_MS = 10000;
/** Returning must remain recoverable even when a local service stops responding. */
const LEAVE_SAVE_TIMEOUT_MS = 10000;
/** A safety copy for text that never reached the server is only offered while it is still recent. */
const DRAFT_BACKUP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const EMAIL_TEMPLATE_FILE_MAX_BYTES = 512 * 1024;
const EMAIL_TEMPLATE_BUSY_MESSAGE = "模板正在处理，请等待完成或取消预览后再发送、切换邮件或离开。";
const RECIPIENT_FIELD_LABELS: Record<RecipientField, string> = { to: "收件人", cc: "抄送", bcc: "密送" };

export const SUBJECT_QUICK_TAGS = [
  "【通知】",
  "【汇报】",
  "【会议】",
  "【请批示】",
  "【提醒】",
  "【加急】",
];

export type SlashCommand = {
  id: string;
  title: string;
  keywords: string[];
  description: string;
  icon: React.ReactNode;
  badge?: string;
  action: () => void;
};

export type QuickSnippet = {
  category: string;
  items: Array<{ title: string; text: string }>;
};

export const QUICK_SNIPPETS: QuickSnippet[] = [
  {
    category: "确认与推进",
    items: [
      { title: "收到，辛苦！", text: "收到，辛苦！" },
      { title: "已确认无误，请推进", text: "已确认无误，请推进下一阶段工作。" },
      { title: "方案已审阅，赞同", text: "方案已仔细审阅，思路清晰可行，赞同按此方案推进。" },
      { title: "已完成，请查验", text: "该事项已处理完毕，请查验确认。如有需要调整之处请随时告知。" },
    ],
  },
  {
    category: "附件与查阅",
    items: [
      { title: "请查收最新资料", text: "附件是最新版本资料，请查收审阅。" },
      { title: "查阅附件，随时沟通", text: "详情请参阅邮件附件。如有任何疑问或需补充，请随时与我联系。" },
      { title: "请批示或反馈意见", text: "相关材料见附件，请领导审阅批示，期待您的反馈指导。" },
    ],
  },
  {
    category: "商务与落款",
    items: [
      { title: "顺祝商祺", text: "顺祝商祺，工作顺利！" },
      { title: "如有问题随时联系", text: "如有任何问题或需进一步沟通，欢迎随时联系。" },
      { title: "感谢您的支持与配合", text: "非常感谢您的支持与配合！" },
    ],
  },
];

function extractPlainText(html: string): string {
  if (typeof DOMParser !== "undefined") {
    try {
      const doc = new DOMParser().parseFromString(html, "text/html");
      return doc.body.textContent || "";
    } catch {
      return html.replace(/<[^>]+>/g, " ");
    }
  }
  return html.replace(/<[^>]+>/g, " ");
}

export function calculateTextStats(html: string): { words: number; readingMinutes: number } {
  const clean = extractPlainText(html).trim();
  if (!clean) return { words: 0, readingMinutes: 0 };
  const chineseChars = clean.match(/[\u4e00-\u9fa5]/g) || [];
  const nonChinese = clean.replace(/[\u4e00-\u9fa5]/g, " ").trim();
  const englishWords = nonChinese ? nonChinese.split(/\s+/).filter(Boolean) : [];
  const totalWords = chineseChars.length + englishWords.length;
  const readingMinutes = Math.max(1, Math.ceil(totalWords / 250));
  return { words: totalWords, readingMinutes };
}

function parsePendingRecipients(drafts: Record<RecipientField, string>): {
  valid: RecipientLists;
  invalid: string[];
  hasAny: boolean;
  hasValid: boolean;
  hasInvalid: boolean;
} {
  const valid: RecipientLists = { to: [], cc: [], bcc: [] };
  const invalid: string[] = [];
  for (const field of ["to", "cc", "bcc"] as RecipientField[]) {
    const raw = drafts[field] || "";
    if (!raw.trim()) continue;
    for (const token of splitDraft(raw)) {
      const address = normalizeRecipient(token);
      if (address) {
        if (!valid[field].includes(address)) valid[field].push(address);
      } else {
        invalid.push(token);
      }
    }
  }
  const hasValid = valid.to.length > 0 || valid.cc.length > 0 || valid.bcc.length > 0;
  const hasInvalid = invalid.length > 0;
  return { valid, invalid, hasAny: hasValid || hasInvalid, hasValid, hasInvalid };
}

function mergeRecipients(base: RecipientLists, additions: RecipientLists): RecipientLists {
  const mergeField = (existing: string[], extra: string[]): string[] => {
    if (extra.length === 0) return existing;
    const seen = new Set(existing.map((item) => normalizeRecipient(item) || item.trim().toLowerCase()));
    const next = [...existing];
    for (const address of extra) {
      const key = normalizeRecipient(address) || address.trim().toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        next.push(address);
      }
    }
    return next;
  };
  return {
    to: mergeField(base.to, additions.to),
    cc: mergeField(base.cc, additions.cc),
    bcc: mergeField(base.bcc, additions.bcc),
  };
}

function initialRecipients(): RecipientLists {
  return { to: [], cc: [], bcc: [] };
}

/**
 * A compose surface the user opened but has not typed in yet.
 *
 * It is deliberately local-only (`compose_id` is empty): the server row is created by the first
 * save, so opening a window and walking away never leaves an empty draft behind. Every writer must
 * go through `ensureSession` before it touches the API.
 */
function pendingSession(intent: HumanComposeIntent): HumanComposeSession {
  const now = new Date().toISOString();
  return {
    schema_version: 1,
    compose_id: "",
    version: 0,
    status: "editing",
    from: { name: "", email: "" },
    to: [],
    cc: [],
    bcc: [],
    subject: "",
    html_body: "",
    text_body: "",
    content_hash: "",
    intent,
    attachments: [],
    active_send_id: null,
    last_send_id: null,
    sent_api_mid: null,
    sent_rfc_message_id: null,
    last_error_code: null,
    last_error_at: null,
    created_at: now,
    updated_at: now,
    sent_at: null,
    discarded_at: null,
  };
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${Math.round(value / 1024)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTime(value: string | null | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

function formatDraftTime(value: string): string {
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat("zh-CN", {
        timeZone: "Asia/Shanghai",
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).format(date)
    : "";
}

function attachmentTypeClass(filename: string): string {
  const ext = filename.split(".").pop()?.toLowerCase() || "";
  if (["png", "jpg", "jpeg", "gif", "svg", "webp", "bmp"].includes(ext)) return "compose-attachment-pill--image";
  if (["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "md"].includes(ext)) return "compose-attachment-pill--doc";
  if (["zip", "tar", "gz", "7z", "rar"].includes(ext)) return "compose-attachment-pill--archive";
  return "";
}

export function emailTemplateSourceFormat(filename: string): "markdown" | "text" | "html" | null {
  const name = filename.trim().toLowerCase();
  const dot = name.lastIndexOf(".");
  // A file called "md" carries no extension; only the suffix after a real dot counts.
  if (dot <= 0) return null;
  const extension = name.slice(dot + 1);
  if (extension === "md" || extension === "markdown" || extension === "mdown") return "markdown";
  if (extension === "txt" || extension === "text") return "text";
  if (extension === "html" || extension === "htm") return "html";
  return null;
}

function hasVisibleBodyContent(html: string): boolean {
  if (html.replace(/<[^>]+>/g, "").trim()) return true;
  // A body made only of a rule, table or image is still content the renderer can lay out.
  return /<(?:img|hr|table|video|audio)\b/iu.test(html);
}

function authoredSignatureElement(container: ParentNode) {
  const selector = '[data-mail-block="signature"]';
  return Array.from(container.querySelectorAll(selector)).find((node) => !node.closest("blockquote"));
}

function syncSavedSignature(editor: HTMLElement, savedHtml: string) {
  const previousHtml = sanitizeEmailHtml(editor.innerHTML);
  if (previousHtml === savedHtml) return;
  const existing = authoredSignatureElement(editor);
  if (!existing && !savedHtml.includes('data-mail-block="signature"')) return;
  const saved = document.createElement("template");
  saved.innerHTML = savedHtml;
  const footer = authoredSignatureElement(saved.content);
  if (footer && !existing && footer.parentNode !== saved.content) return;
  footer?.remove();
  const previous = document.createElement("template");
  previous.innerHTML = previousHtml;
  authoredSignatureElement(previous.content)?.remove();
  // Change only the signature when the save preserved the editor's body.
  if (previous.innerHTML.trim() !== saved.innerHTML.trim()) return;
  if (existing) {
    if (footer) existing.replaceWith(footer);
    else existing.remove();
  } else if (footer) {
    editor.append(footer);
  }
}

function emailTemplateCategoryLabel(id: string): string {
  if (id === "bank-notice") return "通知";
  if (id === "bank-minutes") return "纪要";
  if (id === "professional-formal") return "商务";
  return "日常";
}

function readStoredComposeId(): string | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage.getItem(COMPOSE_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeStoredComposeId(value: string | null): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (value) localStorage.setItem(COMPOSE_STORAGE_KEY, value);
    else localStorage.removeItem(COMPOSE_STORAGE_KEY);
  } catch {
    // Local storage is an optimization for recovery; the server remains authoritative.
  }
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof WorkspaceApiError) {
    if (error.code === "COMPOSE_NOT_EDITABLE") {
      return "该草稿已被废弃或已自动清理，无法继续修改";
    }
    return error.message;
  }
  return error instanceof Error ? error.message : fallback;
}

async function waitForSaveAcknowledgement(save: Promise<unknown>, remainingMs: number): Promise<boolean> {
  let timer: number | undefined;
  try {
    return await Promise.race([
      save.then(() => true, () => false),
      new Promise<boolean>((resolve) => { timer = window.setTimeout(() => resolve(false), Math.max(0, remainingMs)); }),
    ]);
  } finally {
    if (timer !== undefined) window.clearTimeout(timer);
  }
}

/** The server reports the authoritative version inside the conflict body. */
function conflictCurrentVersion(error: WorkspaceApiError): number | null {
  const details = error.details;
  if (!details || typeof details !== "object") return null;
  const value = (details as { current_version?: unknown }).current_version;
  return Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : null;
}

/**
 * Describe a version conflict in the user's terms: which fields really differ from the revision the
 * server holds, plus the version we must now build on. Falls back to generic wording when the
 * revision cannot be read.
 */
async function describeConflict(
  api: ComposeMailApi,
  composeId: string,
  local: { to: string[]; cc: string[]; bcc: string[]; subject: string; html_body: string },
): Promise<{ message: string; version: number | null }> {
  const generic = "服务端草稿版本已变化（可能来自另一个窗口或 Agent），本地改动还没保存";
  try {
    const latest = await api.humanComposeSession(composeId);
    const fields = differingFieldLabels(local, latest);
    return {
      message: fields.length ? `服务端草稿版本已变化（与本地不同：${fields.join("、")}），本地改动还没保存` : generic,
      version: Number.isSafeInteger(latest.version) ? latest.version : null,
    };
  } catch {
    return { message: generic, version: null };
  }
}

function isEditableStatus(status: HumanComposeSession["status"]): boolean {
  return status === "editing" || status === "failed";
}

function formatSendFailureReason(
  attempt: HumanComposeSendResult["attempt"] | null | undefined,
  lastErrorCode: string | null | undefined,
): string {
  const message = attempt?.error_message?.trim();
  if (message) return message;
  const code = attempt?.error_code?.trim() || lastErrorCode?.trim();
  if (code) return `错误码 ${code}`;
  return "发送服务返回失败";
}

function normalizeForMerge(value: string): string {
  const match = value.trim().match(/<([^<>]+)>$/u);
  return (match ? match[1] : value).trim().toLowerCase();
}

export const ATTACHMENT_KEYWORDS_PATTERN = /(?:附件|附上|请查收|查收附件|详见附件|附录|附表|attached|attachment|attachments|enclosed)/i;

export function hasForgottenAttachment(subject: string, textBody: string, attachmentsCount: number): boolean {
  if (attachmentsCount > 0) return false;
  return ATTACHMENT_KEYWORDS_PATTERN.test(subject) || ATTACHMENT_KEYWORDS_PATTERN.test(textBody);
}

export type ComposeMailViewProps = {
  composeId?: string | null;
  launch?: HumanComposeLaunch;
  api?: ComposeMailApi;
  onViewSent?: (session: HumanComposeSession) => void;
  onDeliverySettled?: (result: HumanComposeSendResult) => void;
  onSessionChange?: (session: HumanComposeSession) => void;
  onOpenActions?: (sourceEmailId?: number) => void;
  onTrackCreated?: () => void;
  onOpenWaiting?: () => void;
  onExit?: () => void;
  onNavigationGuardChange?: (guard: (() => Promise<boolean>) | null) => void;
  onControllerReady?: (controller: ComposeMailLiveController | null) => void;
  undoBufferMs?: number;
};

export function ComposeMailView({
  composeId,
  launch,
  api = defaultApi,
  onViewSent,
  onDeliverySettled,
  onSessionChange,
  onOpenActions,
  onTrackCreated,
  onOpenWaiting,
  onExit,
  onNavigationGuardChange,
  onControllerReady,
  undoBufferMs = 5000,
}: ComposeMailViewProps) {
  const [session, setSession] = useState<HumanComposeSession | null>(null);
  const [recipients, setRecipients] = useState<RecipientLists>(initialRecipients);
  const [recipientDrafts, setRecipientDrafts] = useState<Record<RecipientField, string>>({ to: "", cc: "", bcc: "" });
  const [recipientResetKey, setRecipientResetKey] = useState(0);
  const [recipientErrors, setRecipientErrors] = useState<Partial<Record<RecipientField, string>>>({});
  const [pickedContacts, setPickedContacts] = useState<Record<string, ContactCandidate>>({});
  const [subject, setSubject] = useState("");
  const [htmlBody, setHtmlBody] = useState("");
  const [loading, setLoading] = useState(true);
  const [dirty, setDirty] = useState(false);
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [saveNonce, setSaveNonce] = useState(0);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [backupOffer, setBackupOffer] = useState<ComposeDraftBackup | null>(null);
  const [draftsOpen, setDraftsOpen] = useState(false);
  const [draftsLoading, setDraftsLoading] = useState(false);
  const [draftSessions, setDraftSessions] = useState<HumanComposeSession[]>([]);
  const [draftsError, setDraftsError] = useState<string | null>(null);
  const [discardingDraftIds, setDiscardingDraftIds] = useState<Set<string>>(new Set());
  const draftsMenuRef = useRef<HTMLDivElement | null>(null);
  const draftsBtnRef = useRef<HTMLButtonElement | null>(null);
  const [sendBusy, setSendBusy] = useState(false);
  const [sendPreparing, setSendPreparing] = useState(false);
  const [sendActivity, setSendActivity] = useState<"send" | "verify" | "refresh">("send");
  const deliveryNotifications = useRef(new Set<string>());
  const deliveryListener = useRef(onDeliverySettled);
  deliveryListener.current = onDeliverySettled;
  const sessionListener = useRef(onSessionChange);
  sessionListener.current = onSessionChange;
  const notifiedSession = useRef<HumanComposeSession | null>(null);
  const [exitBusy, setExitBusy] = useState(false);
  const exitInFlight = useRef(false);
  const [sendResult, setSendResult] = useState<HumanComposeSendResult | null>(null);
  const [trackFormOpen, setTrackFormOpen] = useState(false);
  const [followUpAfterSend, setFollowUpAfterSend] = useState(false);
  const [previewLightbox, setPreviewLightbox] = useState<{ src: string; alt: string } | null>(null);
  const [attachmentPreviewMeta, setAttachmentPreviewMeta] = useState<Map<string, { objectUrl?: string; localPath?: string }>>(() => new Map());
  const attachmentPreviewMetaRef = useRef<Map<string, { objectUrl?: string; localPath?: string }>>(new Map());
  attachmentPreviewMetaRef.current = attachmentPreviewMeta;
  const followUpAfterSendRef = useRef(false);
  followUpAfterSendRef.current = followUpAfterSend;
  const [trackSubmitting, setTrackSubmitting] = useState(false);
  const [trackResult, setTrackResult] = useState<{ mode: "created" | "updated"; hasThreadBinding: boolean } | null>(null);
  const [trackMatchedSituation, setTrackMatchedSituation] = useState<MatchedOpenSituation | null>(null);
  const [trackError, setTrackError] = useState<string | null>(null);
  useEffect(() => {
    setTrackFormOpen(false);
    setFollowUpAfterSend(false);
    setTrackResult(null);
    setTrackMatchedSituation(null);
    setTrackError(null);
    setPreviewLightbox(null);
  }, [session?.compose_id]);
  useEffect(() => () => {
    for (const meta of attachmentPreviewMetaRef.current.values()) {
      if (meta.objectUrl) URL.revokeObjectURL(meta.objectUrl);
    }
  }, []);
  const [protectedConfirm, setProtectedConfirm] = useState(false);
  const [discardConfirm, setDiscardConfirm] = useState(false);
  const [protectedCount, setProtectedCount] = useState(0);
  const [protectedRecipientSet, setProtectedRecipientSet] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const load = async () => {
      try {
        let snapshot: ProtectedRecipientsSnapshot | null = null;
        if (api.protectedRecipients) {
          snapshot = await api.protectedRecipients();
        } else {
          const response = await fetch("/api/protected-recipients", {
            headers: { "x-zymail-ui": "1" },
            signal: controller.signal,
          });
          if (!response.ok) return;
          snapshot = await response.json() as ProtectedRecipientsSnapshot;
        }
        if (!active || !snapshot || !snapshot.available || snapshot.status === "unavailable" || !Array.isArray(snapshot.recipients)) {
          return;
        }
        const normalized = new Set<string>();
        for (const raw of snapshot.recipients) {
          const addr = normalizeRecipient(String(raw || ""));
          if (addr) normalized.add(addr);
        }
        setProtectedRecipientSet(normalized);
      } catch {
        // Silent best-effort precheck; authoritative protection check still runs on Send.
      }
    };
    void load();
    return () => {
      active = false;
      controller.abort();
    };
  }, [api]);
  const [generalError, setGeneralError] = useState<string | null>(null);
  const [attachmentBusy, setAttachmentBusy] = useState(false);
  const attachmentInFlight = useRef(false);
  const sendInFlight = useRef(false);
  const sendPreparingRef = useRef(false);
  const draftSwitchInFlight = useRef(false);
  const [showCc, setShowCc] = useState(false);
  const [showBcc, setShowBcc] = useState(false);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const dragCounter = useRef(0);
  const [activeFormats, setActiveFormats] = useState<{
    bold?: boolean;
    italic?: boolean;
    underline?: boolean;
    strikeThrough?: boolean;
    insertUnorderedList?: boolean;
    insertOrderedList?: boolean;
    h2?: boolean;
    h3?: boolean;
  }>({});
  const [linkPopoverOpen, setLinkPopoverOpen] = useState(false);
  const linkPopoverRef = useRef<HTMLDivElement>(null);
  const [linkUrl, setLinkUrl] = useState("");
  const [linkText, setLinkText] = useState("");
  const savedSelectionRange = useRef<Range | null>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [snippetsOpen, setSnippetsOpen] = useState(false);
  const subjectInputRef = useRef<HTMLInputElement | null>(null);
  const [emailTemplatesOpen, setEmailTemplatesOpen] = useState(false);
  const [emailTemplatesLoading, setEmailTemplatesLoading] = useState(false);
  const [emailTemplateOptions, setEmailTemplateOptions] = useState<EmailTemplateSummary[]>([]);
  const [selectedEmailTemplateId, setSelectedEmailTemplateId] = useState("");
  const [appliedEmailTemplate, setAppliedEmailTemplate] = useState<{ id: string; name: string } | null>(null);
  const [emailTemplateBusy, setEmailTemplateBusy] = useState(false);
  const [emailTemplateError, setEmailTemplateError] = useState<string | null>(null);
  const [emailTemplateMessage, setEmailTemplateMessage] = useState<string | null>(null);
  const [emailTemplatePreview, setEmailTemplatePreview] = useState<EmailTemplatePreview | null>(null);
  const emailTemplatePreviewDocument = useMemo(
    () => (emailTemplatePreview ? buildEmailPreviewSrcDoc(emailTemplatePreview.html, { disableLinks: true }) : ""),
    [emailTemplatePreview],
  );
  const emailTemplateWorkRef = useRef<EmailTemplateWork | null>(null);
  const emailTemplatePreviewRef = useRef<EmailTemplatePreview | null>(null);
  const selectedEmailTemplateIdRef = useRef(selectedEmailTemplateId);
  selectedEmailTemplateIdRef.current = selectedEmailTemplateId;
  const [zenMode, setZenMode] = useState(false);
  const [subjectTagsOpen, setSubjectTagsOpen] = useState(false);
  const [moreFormatsOpen, setMoreFormatsOpen] = useState(false);
  const [attachmentGuardOpen, setAttachmentGuardOpen] = useState(false);
  const [attachmentGuardBypassed, setAttachmentGuardBypassed] = useState(false);
  const [undoCountdown, setUndoCountdown] = useState<number | null>(null);
  const undoCountdownRef = useRef<number | null>(null);
  undoCountdownRef.current = undoCountdown;
  const [slashMenuOpen, setSlashMenuOpen] = useState(false);
  const [slashQuery, setSlashQuery] = useState("");
  const [slashSelectedIndex, setSlashSelectedIndex] = useState(0);
  const attachmentInputRef = useRef<HTMLInputElement>(null);
  const emailTemplateInputRef = useRef<HTMLInputElement>(null);
  const emailTemplateButtonRef = useRef<HTMLButtonElement | null>(null);
  const emailTemplatePanelRef = useRef<HTMLDivElement | null>(null);
  const emailTemplateCloseRef = useRef<HTMLButtonElement | null>(null);
  const emailTemplatePreviewSectionRef = useRef<HTMLElement | null>(null);
  const draftsPopoverRef = useRef<HTMLDivElement | null>(null);
  const attachmentGuardModalRef = useRef<HTMLDivElement | null>(null);
  const attachmentGuardAddBtnRef = useRef<HTMLButtonElement | null>(null);
  const sendBtnRef = useRef<HTMLButtonElement | null>(null);
  const undoTimerRef = useRef<NodeJS.Timeout | null>(null);
  const undoIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  const snippetsPanelRef = useRef<HTMLDivElement | null>(null);
  const snippetsBtnRef = useRef<HTMLButtonElement | null>(null);
  const shortcutsPanelRef = useRef<HTMLDivElement | null>(null);
  const shortcutsBtnRef = useRef<HTMLButtonElement | null>(null);
  const subjectTagsRef = useRef<HTMLDivElement | null>(null);
  const subjectTagsBtnRef = useRef<HTMLButtonElement | null>(null);
  const moreFormatsRef = useRef<HTMLDivElement | null>(null);
  const moreFormatsBtnRef = useRef<HTMLButtonElement | null>(null);
  const mountedRef = useRef(false);
  const recipientDraftSequence = useRef(0);
  const lastHtmlRef = useRef("");
  const pendingCreate = useRef<{ key: string; api: ComposeMailApi; promise: Promise<HumanComposeSession> } | null>(null);
  /** Bumped on every local edit: a save may only write its response back when no edit happened since. */
  const editSeq = useRef(0);
  /** Highest version the server is known to have, including saves whose response arrived too late to apply. */
  const confirmedVersion = useRef(0);
  const saveInFlight = useRef(false);
  const pendingUnmountSaveRef = useRef<{
    session: HumanComposeSession;
    payload: { to: string[]; cc: string[]; bcc: string[]; subject: string; html_body: string };
    seq: number;
    pushSave: (
      current: HumanComposeSession,
      payload: { to: string[]; cc: string[]; bcc: string[]; subject: string; html_body: string },
      seq: number,
      options?: { keepalive?: boolean; requestId?: string; attempt?: number; allowRetry?: boolean; draftToken?: number },
    ) => Promise<boolean>;
  } | null>(null);
  const saveSettled = useRef<Promise<void> | null>(null);
  const autosaveTimerRef = useRef<number | null>(null);
  const saveRetryPending = useRef(false);
  const saveRetryTimerRef = useRef<number | null>(null);
  const draftSessionTokenRef = useRef(0);
  const lastSaveErrorRef = useRef<string | null>(null);
  /** Identifies the save that currently owns the single-flight slot. */
  const saveToken = useRef(0);
  /** Version numbers belong to one compose session and must not leak into another one. */
  const appliedComposeId = useRef<string | null>(null);
  /** Set on a version conflict so autosave waits for the user's keep-local/load-server decision. */
  const conflictLock = useRef(false);
  /** When the oldest unsaved edit happened, so continuous typing still saves within the max wait. */
  const pendingSince = useRef<number | null>(null);
  /** A keepalive flush left the page before its response could be applied. */
  const flushUnverified = useRef(false);
  /** Latest applied session, readable from an unmount cleanup. */
  const sessionRef = useRef<HumanComposeSession | null>(null);
  /** Tracks a reply/forward draft freshly created by the server on open until the user actually edits it. */
  const freshAutoCreatedIdRef = useRef<string | null>(null);
  const userTouchedRef = useRef(false);
  const latestDraftRef = useRef<{
    session: HumanComposeSession | null;
    dirty: boolean;
    recipients: RecipientLists;
    recipientDrafts: Record<RecipientField, string>;
    subject: string;
    htmlBody: string;
  }>({ session: null, dirty: false, recipients: initialRecipients(), recipientDrafts: { to: "", cc: "", bcc: "" }, subject: "", htmlBody: "" });
  latestDraftRef.current = { session, dirty, recipients, recipientDrafts, subject, htmlBody };
  /** Intent for the lazily created row, so a reply/forward keeps its origin when it is first saved. */
  const createIntentRef = useRef<Omit<HumanComposeCreateInput, "to" | "cc" | "bcc" | "subject" | "html_body">>({ mode: "new" });

  const updateRecipientDraft = useCallback((field: RecipientField, value: string) => {
    recipientDraftSequence.current += 1;
    if (value.trim().length > 0 && sessionRef.current && isEditableStatus(sessionRef.current.status)) {
      userTouchedRef.current = true;
    }
    setRecipientDrafts((current) => ({ ...current, [field]: value }));
  }, []);

  const clearRecipientDrafts = useCallback(() => {
    recipientDraftSequence.current += 1;
    setRecipientDrafts({ to: "", cc: "", bcc: "" });
    setRecipientResetKey((value) => value + 1);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const preserveLocalCopy = () => {
      const latest = latestDraftRef.current;
      if (!latest.session || !isEditableStatus(latest.session.status) || !latest.dirty) return;
      writeDraftBackup({
        compose_id: latest.session.compose_id || PENDING_BACKUP_ID,
        saved_at: new Date().toISOString(),
        to: latest.recipients.to,
        cc: latest.recipients.cc,
        bcc: latest.recipients.bcc,
        subject: latest.subject,
        html_body: sanitizeEmailHtml(latest.htmlBody),
      });
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") preserveLocalCopy();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", preserveLocalCopy);
    return () => {
      mountedRef.current = false;
      emailTemplateWorkRef.current?.controller.abort();
      emailTemplateWorkRef.current = null;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", preserveLocalCopy);
      preserveLocalCopy();
    };
  }, []);

  const composeVersion = useCallback(
    (current: HumanComposeSession | null) => Math.max(current ? current.version : 0, confirmedVersion.current),
    [],
  );

  const notifySessionChange = useCallback((next: HumanComposeSession) => {
    if (notifiedSession.current === next || !sessionListener.current) return;
    notifiedSession.current = next;
    try {
      void Promise.resolve(sessionListener.current(next)).catch(() => undefined);
    } catch {
      // A host navigation snapshot must not interrupt a save or delivery.
    }
  }, []);

  useEffect(() => {
    if (session) notifySessionChange(session);
  }, [notifySessionChange, session]);

  const clearSaveRetryTimer = useCallback(() => {
    if (saveRetryTimerRef.current !== null) {
      window.clearTimeout(saveRetryTimerRef.current);
      saveRetryTimerRef.current = null;
    }
    saveRetryPending.current = false;
  }, []);

  const applySession = useCallback((next: HumanComposeSession) => {
    clearSaveRetryTimer();
    const isDifferentDraft = appliedComposeId.current !== next.compose_id;
    if (isDifferentDraft || !isEditableStatus(next.status)) {
      draftSessionTokenRef.current += 1;
    }
    setSession(next);
    sessionRef.current = next;
    notifySessionChange(next);
    confirmedVersion.current = !isDifferentDraft
      ? Math.max(confirmedVersion.current, next.version)
      : next.version;
    appliedComposeId.current = next.compose_id;
    setRecipients({ to: next.to, cc: next.cc, bcc: next.bcc });
    setRecipientErrors({});
    if (next.cc.length > 0) setShowCc(true);
    if (next.bcc.length > 0) setShowBcc(true);
    setSubject(next.subject);
    const sanitized = sanitizeEmailHtml(next.html_body);
    setHtmlBody(sanitized);
    lastHtmlRef.current = sanitized;
    const isFocused = Boolean(
      editorRef.current &&
      (document.activeElement === editorRef.current || editorRef.current.contains(document.activeElement))
    );
    if (editorRef.current && (isDifferentDraft || !isFocused) && editorRef.current.innerHTML !== sanitized) {
      editorRef.current.innerHTML = sanitized;
    } else if (editorRef.current && isFocused) {
      syncSavedSignature(editorRef.current, sanitized);
    }
    setDirty(false);
    pendingSince.current = null;
    setSaveState("saved");
    setSaveError(null);
    if (next.compose_id) writeStoredComposeId(next.compose_id);
  }, [clearSaveRetryTimer, notifySessionChange]);

  useEffect(() => {
    const key = composeId || (launch ? `launch:${launch.mode}:${launch.sourceEmailId ?? ""}:${launch.replyScope || ""}:${launch.includeAttachments ?? ""}:${launch.initialBodyText ?? ""}` : "latest");
    let disposed = false;
    setLoading(true);
    setGeneralError(null);

    const load = async () => {
      // A targeted action must never reopen an unrelated latest draft.
      const canStartLocalNew = !launch || (launch.mode === "new" && launch.sourceEmailId === undefined);
      const canRecoverLatestNew = canStartLocalNew && !launch?.fresh;
      const storedId = composeId || (canRecoverLatestNew ? readStoredComposeId() : null);
      let next: HumanComposeSession | null = null;
      if (storedId) {
        try {
          const candidate = await api.humanComposeSession(storedId);
          if (composeId || (isEditableStatus(candidate.status) && (!canRecoverLatestNew || candidate.intent?.mode === "new"))) next = candidate;
        } catch {
          if (composeId) throw new Error("无法恢复这封邮件");
        }
      }
      const createInput: HumanComposeCreateInput = {
        mode: launch?.mode || "new",
        ...(launch?.replyScope ? { reply_scope: launch.replyScope } : {}),
        ...(launch?.sourceEmailId === undefined ? {} : { source_email_id: launch.sourceEmailId }),
        ...(launch?.includeAttachments === undefined ? {} : { include_attachments: launch.includeAttachments }),
      };
      createIntentRef.current = createInput;
      let resolved = next;
      if (!resolved) {
        if (canStartLocalNew) {
          // Nothing to restore: stay local until the user actually writes something, so an empty
          // compose window never becomes a stored draft.
          if (disposed) return;
          applySession(pendingSession({
            mode: createInput.mode || "new",
            reply_scope: createInput.reply_scope || "sender",
            source: null,
          }));
          setSaveState("idle");
          // Text typed into a window that never reached the server still deserves a way back.
          const pending = canRecoverLatestNew ? readDraftBackup(PENDING_BACKUP_ID) : null;
          if (pending && backupIsFresh(pending, DRAFT_BACKUP_MAX_AGE_MS)) setBackupOffer(pending);
          else if (pending) clearDraftBackup(PENDING_BACKUP_ID);
          setLoading(false);
          if (!pending) {
            requestAnimationFrame(() => {
              const target = formRef.current?.querySelector<HTMLInputElement>('input[aria-label="收件人"]');
              if (target) {
                target.dataset.skipAutoZeroQuery = "1";
                target.focus();
              }
            });
          }
          return;
        }
        // 回复/转发窗口的意图、预填参与人与原邮件快照都由服务端构造（回复全部会预填收件人），
        // 延后建行会把这部分信息一起延后，所以这类窗口仍然立即建行。
        if (pendingCreate.current?.key !== key || pendingCreate.current.api !== api) {
          pendingCreate.current = { key, api, promise: api.createHumanCompose(createInput) };
        }
        resolved = await pendingCreate.current.promise;
        freshAutoCreatedIdRef.current = resolved.compose_id || null;
        userTouchedRef.current = false;
      } else {
        freshAutoCreatedIdRef.current = null;
      }
      if (disposed) return;
      applySession(resolved);
      // A safety copy that is newer than what the server holds is the only thing standing between
      // the user and lost text; offer it instead of silently dropping it.
      // When an explicit initialBodyText is supplied for a freshly created reply (e.g. Branch 3
      // agent backfill), suppress stale backup takeover so the newly injected text is not blocked.
      const backup = readDraftBackup(resolved.compose_id);
      const hasNewerBackup = Boolean(backup && backupIsNewer(backup, resolved));
      const quickReplyText = !next && resolved.intent?.mode === "reply" ? (launch?.initialBodyText?.trim() ?? "") : "";
      if (hasNewerBackup && backup && !quickReplyText) {
        setBackupOffer(backup);
      } else if (backup) {
        clearDraftBackup(resolved.compose_id);
      }
      if (quickReplyText) {
        const combined = mergeReplyDraftHtml(resolved.html_body, quickReplyText, "replace");
        setHtmlBody(combined);
        lastHtmlRef.current = combined;
        if (editorRef.current) editorRef.current.innerHTML = combined;
        editSeq.current += 1;
        userTouchedRef.current = true;
        if (pendingSince.current === null) pendingSince.current = Date.now();
        setDirty(true);
        setSaveState("idle");
      }
      setLoading(false);
      if (resolved.intent?.mode === "reply") {
        requestAnimationFrame(() => {
          editorRef.current?.focus();
        });
      }
    };

    load().catch((error: unknown) => {
      if (disposed) return;
      setGeneralError(errorMessage(error, "无法打开写邮件"));
      setLoading(false);
    });
    return () => {
      disposed = true;
    };
  }, [api, applySession, composeId, launch?.mode, launch?.fresh, launch?.sourceEmailId, launch?.replyScope, launch?.includeAttachments, launch?.initialBodyText]);

  const markDirty = useCallback(() => {
    editSeq.current += 1;
    userTouchedRef.current = true;
    if (pendingSince.current === null) pendingSince.current = Date.now();
    setDirty(true);
    if (conflictLock.current) {
      // Keep the unresolved conflict visible until the user chooses a side.
      setGeneralError(null);
      return;
    }
    setSaveState("idle");
    setSaveError(null);
    setGeneralError(null);
    setDiscardConfirm(false);
  }, []);

  const updateRecipientList = useCallback((field: RecipientField, values: string[]) => {
    setRecipients((current) => ({ ...current, [field]: values }));
    markDirty();
  }, [markDirty]);

  const handleRecipientError = useCallback((field: RecipientField, message: string | null) => {
    setRecipientErrors((current) => {
      const next = { ...current };
      if (message) next[field] = message;
      else delete next[field];
      return next;
    });
  }, []);

  const rememberContact = useCallback((candidate: ContactCandidate) => {
    const email = candidate.email.trim().toLowerCase();
    if (!email) return;
    setPickedContacts((current) => ({ ...current, [email]: { ...candidate, email } }));
  }, []);

  const carryParticipants = useCallback((next: { to: string[]; cc: string[] }) => {
    setRecipients((current) => {
      const to = [...current.to, ...next.to].map(normalizeForMerge).filter(Boolean);
      const uniqueTo = [...new Set(to)];
      const toSet = new Set(uniqueTo);
      const cc = [...current.cc, ...next.cc]
        .map(normalizeForMerge)
        .filter((value) => value && !toSet.has(value));
      const uniqueCc = [...new Set(cc)];
      if (uniqueCc.length > 0) setShowCc(true);
      return { to: uniqueTo, cc: uniqueCc, bcc: current.bcc };
    });
    markDirty();
  }, [markDirty]);

  const crossFieldDuplicates = useMemo(() => {
    const owners = new Map<string, RecipientField>();
    const duplicates = new Set<string>();
    for (const field of ["to", "cc", "bcc"] as RecipientField[]) {
      for (const address of recipients[field]) {
        const owner = owners.get(address);
        if (owner && owner !== field) duplicates.add(address);
        else owners.set(address, field);
      }
    }
    return [...duplicates];
  }, [recipients]);
  const hasPendingRecipient = Object.values(recipientDrafts).some((draft) => draft.trim().length > 0);
  const pendingRecipients = useMemo(() => parsePendingRecipients(recipientDrafts), [recipientDrafts]);
  const effectiveRecipients = useMemo(
    () => mergeRecipients(recipients, pendingRecipients.valid),
    [recipients, pendingRecipients.valid],
  );
  const effectiveCrossFieldDuplicates = useMemo(() => {
    const owners = new Map<string, RecipientField>();
    const duplicates = new Set<string>();
    for (const field of ["to", "cc", "bcc"] as RecipientField[]) {
      for (const address of effectiveRecipients[field]) {
        const owner = owners.get(address);
        if (owner && owner !== field) duplicates.add(address);
        else owners.set(address, field);
      }
    }
    return [...duplicates];
  }, [effectiveRecipients]);

  // A reload/closed tab must not silently drop a recipient that has not become a chip yet,
  // nor interrupt an upload or delivery. Internal return waits for an acknowledged save below.
  useEffect(() => {
    const editableNow = Boolean(session && isEditableStatus(session.status));
    if (!dirty && !(editableNow && hasPendingRecipient) && saveState !== "saving" && !attachmentBusy && !sendBusy && !sendPreparing && !emailTemplateBusy && undoCountdown === null) return;
    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warnBeforeUnload);
    return () => window.removeEventListener("beforeunload", warnBeforeUnload);
  }, [attachmentBusy, dirty, emailTemplateBusy, hasPendingRecipient, saveState, sendBusy, sendPreparing, session, undoCountdown]);

  const isCcVisible = showCc || recipients.cc.length > 0;
  const isBccVisible = showBcc || recipients.bcc.length > 0;

  /**
   * Re-learn the version after a keepalive flush that left the page before its response arrived.
   * Only the version is adopted: the editor keeps whatever the user typed since.
   */
  const refreshVersion = useCallback(async (composeId: string): Promise<void> => {
    try {
      const latest = await api.humanComposeSession(composeId);
      if (appliedComposeId.current !== latest.compose_id) return;
      confirmedVersion.current = Math.max(confirmedVersion.current, latest.version);
      flushUnverified.current = false;
    } catch {
      // Keep the flag set and let the save below decide: a real conflict still surfaces to the user.
    }
  }, [api]);

  /** Snapshot of what the editor currently holds. */
  const currentPayload = useCallback((): ComposePayload => ({
    to: recipients.to,
    cc: recipients.cc,
    bcc: recipients.bcc,
    subject,
    html_body: sanitizeEmailHtml(htmlBody),
  }), [htmlBody, recipients, subject]);

  /**
   * Give a window that was never written a server-side draft, carrying the pending content in the
   * same round trip. Retries replay the same request id, so a lost response cannot create a second
   * draft for the same text.
   */
  const ensureSession = useCallback(async (
    snapshot: ComposePayload,
    seq: number,
    options: { keepalive?: boolean; requestId: string },
  ): Promise<HumanComposeSession> => {
    const pendingIdentity = sessionRef.current;
    const created = await api.createHumanCompose({ ...createIntentRef.current, ...snapshot }, undefined, options);
    // First autosave gives this same local draft its persisted ID. Preserve
    // its preview across that acknowledgement without adopting another draft.
    if (pendingIdentity?.compose_id === "" && sessionRef.current === pendingIdentity) {
      const work = emailTemplateWorkRef.current;
      if (work?.composeId === "") work.composeId = created.compose_id;
      const preview = emailTemplatePreviewRef.current;
      if (preview?.composeId === "") {
        const persistedPreview = { ...preview, composeId: created.compose_id };
        emailTemplatePreviewRef.current = persistedPreview;
        setEmailTemplatePreview(persistedPreview);
      }
    }
    clearDraftBackup(PENDING_BACKUP_ID);
    if (editSeq.current === seq) {
      pendingSince.current = null;
      applySession(created);
      return created;
    }
    // Newer typing landed while the draft was being created: adopt the identity metadata only and
    // leave the editor alone; the re-armed save writes the newer content.
    setSession(created);
    sessionRef.current = created;
    notifySessionChange(created);
    appliedComposeId.current = created.compose_id;
    confirmedVersion.current = created.version;
    if (created.compose_id) writeStoredComposeId(created.compose_id);
    return created;
  }, [api, applySession, notifySessionChange]);

  /**
   * Send one save for a content snapshot. The snapshot and the request id are fixed per attempt
   * sequence, so a retry replays the same idempotent request instead of writing twice.
   */
  const pushSave = useCallback(async (
    current: HumanComposeSession,
    payload: { to: string[]; cc: string[]; bcc: string[]; subject: string; html_body: string },
    seq: number,
    options: { keepalive?: boolean; requestId?: string; attempt?: number; allowRetry?: boolean; draftToken?: number } = {},
  ): Promise<boolean> => {
    const expectedDraftToken = options.draftToken ?? draftSessionTokenRef.current;
    const allowRetry = options.allowRetry ?? true;
    const isStillCurrentSession = () => {
      const active = sessionRef.current;
      if (!active || !isEditableStatus(active.status)) return false;
      if (draftSessionTokenRef.current !== expectedDraftToken) return false;
      if (current.compose_id === "") {
        return active.compose_id === "" && (appliedComposeId.current === "" || appliedComposeId.current === null);
      }
      return active.compose_id === current.compose_id && appliedComposeId.current === current.compose_id;
    };
    if (!isStillCurrentSession()) {
      clearSaveRetryTimer();
      return false;
    }
    if (saveInFlight.current) return false;
    pendingUnmountSaveRef.current = null;
    const requestId = options.requestId || newWorkspaceRequestId();
    const attempt = options.attempt || 0;
    const token = saveToken.current + 1;
    saveToken.current = token;
    saveInFlight.current = true;
    let settleSave: () => void = () => {};
    saveSettled.current = new Promise<void>((resolve) => { settleSave = resolve; });
    const watchdog = options.keepalive
      ? window.setTimeout(() => { if (saveToken.current === token) saveInFlight.current = false; }, KEEPALIVE_WATCHDOG_MS)
      : null;
    // Only a save that follows an unacknowledged flush has to re-learn the version; the flush itself
    // is the write that assigned it.
    const needsVersionRefresh = flushUnverified.current && current.compose_id !== "";
    if (options.keepalive) flushUnverified.current = true;
    try {
      if (needsVersionRefresh) await refreshVersion(current.compose_id);
      if (!isStillCurrentSession()) {
        clearSaveRetryTimer();
        return false;
      }
      setSaveState("saving");
      setSaveError(null);
      lastSaveErrorRef.current = null;
      if (current.compose_id === "") {
        // First write of a window that was never saved: the draft is created here, with the content.
        // It has to inherit `keepalive` too, otherwise the leave-page flush dies with the page.
        await ensureSession(payload, seq, { requestId, ...(options.keepalive ? { keepalive: true } : {}) });
        flushUnverified.current = false;
        return true;
      }
      const saved = await api.updateHumanCompose(current.compose_id, {
        expected_version: composeVersion(current),
        ...payload,
      }, undefined, { requestId, ...(options.keepalive ? { keepalive: true } : {}) });
      flushUnverified.current = false;
      // The write is committed from the moment the server accepted it, so its version counts even
      // when the response only reaches us after newer typing. The editor content must not be rolled
      // back in that case.
      const sameSession = isStillCurrentSession() && appliedComposeId.current === saved.compose_id;
      if (sameSession) confirmedVersion.current = Math.max(confirmedVersion.current, saved.version);
      if (sameSession && editSeq.current === seq) {
        pendingSince.current = null;
        clearDraftBackup(saved.compose_id);
        applySession(saved);
      }
      return true;
    } catch (error: unknown) {
      const sameSession = isStillCurrentSession();
      if (error instanceof WorkspaceApiError && error.code === "COMPOSE_VERSION_CONFLICT") {
        flushUnverified.current = false;
        const currentVersion = conflictCurrentVersion(error);
        if (currentVersion !== null && sameSession) confirmedVersion.current = Math.max(confirmedVersion.current, currentVersion);
        if (sameSession) {
          // Keep a same-origin copy of what the server has not accepted yet, and tell the user which
          // fields actually differ instead of implying a foreign tab.
          writeDraftBackup({ compose_id: current.compose_id || PENDING_BACKUP_ID, saved_at: new Date().toISOString(), ...payload });
          const conflict = await describeConflict(api, current.compose_id, payload);
          if (conflict.version !== null) confirmedVersion.current = Math.max(confirmedVersion.current, conflict.version);
          conflictLock.current = true;
          setSaveState("conflict");
          setSaveError(conflict.message);
          lastSaveErrorRef.current = conflict.message;
        }
      } else if (allowRetry && sameSession && !options.keepalive && attempt < SAVE_RETRY_DELAYS_MS.length
        && (error instanceof TypeError || (error instanceof WorkspaceApiError && error.retryable))) {
        // Transient failure (connection dropped, resident service restarting): retry with backoff,
        // reusing the request id so a first attempt that did commit is replayed, not applied twice.
        lastSaveErrorRef.current = errorMessage(error, "自动保存失败");
        clearSaveRetryTimer();
        saveRetryPending.current = true;
        saveRetryTimerRef.current = window.setTimeout(() => {
          saveRetryTimerRef.current = null;
          saveRetryPending.current = false;
          if (!mountedRef.current || !isStillCurrentSession()) return;
          void pushSave(current, payload, seq, {
            requestId,
            attempt: attempt + 1,
            allowRetry,
            draftToken: expectedDraftToken,
          });
        }, SAVE_RETRY_DELAYS_MS[attempt]);
      } else if (sameSession) {
        clearSaveRetryTimer();
        flushUnverified.current = false;
        writeDraftBackup({ compose_id: current.compose_id || PENDING_BACKUP_ID, saved_at: new Date().toISOString(), ...payload });
        const msg = errorMessage(error, "自动保存失败");
        lastSaveErrorRef.current = msg;
        if (editSeq.current === seq) {
          setSaveState("failed");
          setSaveError(msg);
        }
      }
      return false;
    } finally {
      if (watchdog !== null) window.clearTimeout(watchdog);
      if (saveToken.current === token) saveInFlight.current = false;
      settleSave();
      if (saveToken.current === token) saveSettled.current = null;
      // Newer local edits skipped applying the response, so schedule a save for them.
      if (editSeq.current !== seq && isStillCurrentSession()) setSaveNonce((value) => value + 1);
    }
  }, [api, applySession, clearSaveRetryTimer, composeVersion, ensureSession, refreshVersion]);

  useEffect(() => {
    if (!session || !dirty || sendBusy || sendPreparing || attachmentBusy || session.status === "sending" || conflictLock.current) {
      pendingUnmountSaveRef.current = null;
      return undefined;
    }
    // Only one save may be in flight: a second request with an already-used expected_version is
    // always a self-inflicted conflict. The running save re-arms this effect when it settles.
    if (saveInFlight.current) return undefined;
    const seq = editSeq.current;
    const payload = {
      to: recipients.to,
      cc: recipients.cc,
      bcc: recipients.bcc,
      subject,
      html_body: sanitizeEmailHtml(htmlBody),
    };
    pendingUnmountSaveRef.current = { session, payload, seq, pushSave };
    // Idle debounce bounded by a max wait: a long uninterrupted paragraph must still reach the
    // server instead of postponing every save until the typist stops.
    const waited = pendingSince.current === null ? 0 : Date.now() - pendingSince.current;
    const delay = Math.min(SAVE_DEBOUNCE_MS, Math.max(0, SAVE_MAX_WAIT_MS - waited));
    const timer = window.setTimeout(() => {
      autosaveTimerRef.current = null;
      void pushSave(session, payload, seq);
    }, delay);
    autosaveTimerRef.current = timer;
    // Last chance before the page goes away: a keepalive request survives unload, a timer does not.
    const flush = () => { void pushSave(session, payload, editSeq.current, { keepalive: true }); };
    const onVisibilityChange = () => { if (document.visibilityState === "hidden") flush(); };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", flush);
    // A flushed save cannot be un-committed, so it is never aborted: dropping its response would
    // silently lose the version the server just assigned.
    return () => {
      window.clearTimeout(timer);
      if (autosaveTimerRef.current === timer) autosaveTimerRef.current = null;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", flush);
    };
  }, [api, applySession, attachmentBusy, composeVersion, dirty, htmlBody, pushSave, recipients, saveNonce, sendBusy, sendPreparing, session, subject]);

  const applyReplyBackfill = useCallback(async (
    extractedText: string,
    mode: ComposeReplyBackfillMode,
  ): Promise<HumanComposeSession | null> => {
    const initialComposeId = sessionRef.current?.compose_id ?? null;
    const expectedDraftToken = draftSessionTokenRef.current;
    if (sendInFlight.current || sendPreparing || sendPreparingRef.current) {
      throw new Error("邮件正在发送中，暂无法填入回复草稿");
    }
    if (undoCountdown !== null) {
      throw new Error("当前处于发送倒计时中，请先撤销发送后再填入回复草稿");
    }
    if (attachmentInFlight.current) {
      throw new Error("附件正在上传或移除中，请稍候再填入回复草稿");
    }
    if (conflictLock.current) {
      throw new Error("当前草稿存在版本冲突，请先解决冲突后再填入回复草稿");
    }
    if (autosaveTimerRef.current !== null) {
      window.clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
    clearSaveRetryTimer();
    if (saveSettled.current) {
      await saveSettled.current.catch(() => undefined);
    }
    if (
      !mountedRef.current
      || draftSessionTokenRef.current !== expectedDraftToken
      || (sessionRef.current?.compose_id ?? null) !== initialComposeId
    ) {
      throw new Error("当前草稿已切换，已取消填入回复草稿");
    }
    if (sendInFlight.current || sendPreparingRef.current) {
      throw new Error("邮件正在发送中，暂无法填入回复草稿");
    }
    if (conflictLock.current) {
      throw new Error("当前草稿存在版本冲突，请先解决冲突后再填入回复草稿");
    }
    if (autosaveTimerRef.current !== null) {
      window.clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
    clearSaveRetryTimer();
    const currentSession = sessionRef.current;
    if (!currentSession || !isEditableStatus(currentSession.status)) {
      throw new Error("当前草稿已不可编辑，无法填入回复草稿");
    }
    const prevHtmlBody = latestDraftRef.current.htmlBody;
    const prevLastHtml = lastHtmlRef.current;
    const prevEditorHtml = editorRef.current ? editorRef.current.innerHTML : null;
    const prevDirty = latestDraftRef.current.dirty;
    const prevUserTouched = userTouchedRef.current;
    const prevPendingSince = pendingSince.current;
    const backupKey = currentSession.compose_id || PENDING_BACKUP_ID;
    const prevBackup = readDraftBackup(backupKey);

    const liveHtml = editorRef.current
      ? sanitizeEmailHtml(editorRef.current.innerHTML)
      : sanitizeEmailHtml(latestDraftRef.current.htmlBody);
    const mergedHtml = mergeReplyDraftHtml(liveHtml, extractedText, mode);
    lastHtmlRef.current = mergedHtml;
    setHtmlBody(mergedHtml);
    if (editorRef.current) {
      editorRef.current.innerHTML = mergedHtml;
    }
    editSeq.current += 1;
    const mergeSeq = editSeq.current;
    userTouchedRef.current = true;
    if (pendingSince.current === null) pendingSince.current = Date.now();
    setDirty(true);
    setSaveState("idle");
    setSaveError(null);
    lastSaveErrorRef.current = null;
    setGeneralError(null);

    const nextPayload: ComposePayload = {
      to: latestDraftRef.current.recipients.to,
      cc: latestDraftRef.current.recipients.cc,
      bcc: latestDraftRef.current.recipients.bcc,
      subject: latestDraftRef.current.subject,
      html_body: mergedHtml,
    };
    writeDraftBackup({
      compose_id: backupKey,
      saved_at: new Date().toISOString(),
      ...nextPayload,
    });

    const rollbackBackfill = async () => {
      if (backupKey !== PENDING_BACKUP_ID || (
        draftSessionTokenRef.current === expectedDraftToken
        && sessionRef.current?.compose_id === currentSession.compose_id
      )) {
        if (conflictLock.current && prevDirty) {
          writeDraftBackup({
            compose_id: backupKey,
            saved_at: new Date().toISOString(),
            ...nextPayload,
            html_body: prevHtmlBody,
          });
        } else if (prevBackup) {
          writeDraftBackup(prevBackup);
        } else {
          clearDraftBackup(backupKey);
        }
      }
      if (
        !mountedRef.current
        || draftSessionTokenRef.current !== expectedDraftToken
        || sessionRef.current?.compose_id !== currentSession.compose_id
      ) {
        return;
      }
      if (editSeq.current !== mergeSeq) {
        return;
      }
      clearSaveRetryTimer();
      if (autosaveTimerRef.current !== null) {
        window.clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = null;
      }
      pendingUnmountSaveRef.current = null;
      lastHtmlRef.current = prevLastHtml;
      setHtmlBody(prevHtmlBody);
      if (editorRef.current && prevEditorHtml !== null) {
        editorRef.current.innerHTML = prevEditorHtml;
      }
      userTouchedRef.current = prevUserTouched;
      pendingSince.current = prevPendingSince;
      setDirty(prevDirty);
      latestDraftRef.current = {
        ...latestDraftRef.current,
        htmlBody: prevHtmlBody,
        dirty: prevDirty,
      };
      if (conflictLock.current) {
        if (!prevDirty && currentSession.compose_id) {
          setSaveState("conflict");
          try {
            const latest = await api.humanComposeSession(currentSession.compose_id);
            if (
              !mountedRef.current
              || draftSessionTokenRef.current !== expectedDraftToken
              || sessionRef.current?.compose_id !== currentSession.compose_id
              || editSeq.current !== mergeSeq
            ) {
              return;
            }
            conflictLock.current = false;
            setSaveError(null);
            lastSaveErrorRef.current = null;
            clearDraftBackup(currentSession.compose_id);
            if (editorRef.current) {
              editorRef.current.innerHTML = sanitizeEmailHtml(latest.html_body);
            }
            applySession(latest);
          } catch {
            // Keep conflictLock, authoritative server confirmedVersion, saveState="conflict", and saveError visible.
          }
        } else {
          setSaveState("conflict");
          setDirty(true);
        }
      } else {
        setSaveState(prevDirty ? "idle" : (currentSession.compose_id ? "saved" : "idle"));
        setSaveError(null);
        lastSaveErrorRef.current = null;
      }
    };

    let savedOk = false;
    try {
      savedOk = await pushSave(currentSession, nextPayload, mergeSeq, {
        allowRetry: false,
        draftToken: expectedDraftToken,
      });
    } catch (error) {
      await rollbackBackfill();
      throw error;
    }
    if (!savedOk || conflictLock.current) {
      const failureMsg = lastSaveErrorRef.current || "保存回复草稿失败，请稍后重试";
      await rollbackBackfill();
      throw new Error(failureMsg);
    }
    return sessionRef.current;
  }, [api, applySession, clearSaveRetryTimer, pushSave, sendPreparing, undoCountdown]);

  const controllerListenerRef = useRef(onControllerReady);
  controllerListenerRef.current = onControllerReady;
  const applyReplyBackfillRef = useRef(applyReplyBackfill);
  applyReplyBackfillRef.current = applyReplyBackfill;
  const launchSourceEmailIdRef = useRef<number | null>(launch?.sourceEmailId ?? null);
  launchSourceEmailIdRef.current = launch?.sourceEmailId ?? null;

  useEffect(() => {
    const controller: ComposeMailLiveController = {
      getState: () => {
        const current = sessionRef.current;
        const liveHtml = editorRef.current
          ? sanitizeEmailHtml(editorRef.current.innerHTML)
          : sanitizeEmailHtml(latestDraftRef.current.htmlBody);
        const userBodyHtml = extractUserBodyRegionHtml(liveHtml);
        return {
          composeId: current?.compose_id || null,
          sourceEmailId: current?.intent?.source_email_id ?? launchSourceEmailIdRef.current ?? null,
          mode: current?.intent?.mode ?? createIntentRef.current.mode ?? null,
          status: current?.status ?? null,
          draftValue: current?.draft_value ?? null,
          hasUnsavedUserContent: hasVisibleBodyContent(userBodyHtml) || (current?.attachments?.length ?? 0) > 0,
          subject: latestDraftRef.current.subject,
          version: composeVersion(current),
        };
      },
      canLeave: () => {
        if (emailTemplateWorkRef.current || exitInFlight.current) return false;
        if (
          sendInFlight.current
          || sessionRef.current?.status === "sending"
          || attachmentInFlight.current
          || undoCountdownRef.current !== null
        ) {
          return false;
        }
        const initial = sessionRef.current;
        if (!initial || !isEditableStatus(initial.status)) {
          return true;
        }
        const pendingField = (["to", "cc", "bcc"] as const).find(
          (field) => latestDraftRef.current.recipientDrafts[field].trim(),
        );
        if (pendingField) return false;
        if (conflictLock.current) return false;
        return true;
      },
      applyReplyBackfill: (extractedText, mode) => applyReplyBackfillRef.current(extractedText, mode),
    };
    controllerListenerRef.current?.(controller);
    return () => {
      controllerListenerRef.current?.(null);
    };
  }, [composeVersion]);

  useEffect(() => () => {
    clearSaveRetryTimer();
    const pending = pendingUnmountSaveRef.current;
    if (pending) {
      pendingUnmountSaveRef.current = null;
      void pending.pushSave(pending.session, pending.payload, pending.seq, { keepalive: true });
      return;
    }
    const latest = latestDraftRef.current;
    if (saveInFlight.current && latest.dirty && latest.session && isEditableStatus(latest.session.status)) {
      writeDraftBackup({
        compose_id: latest.session.compose_id || PENDING_BACKUP_ID,
        saved_at: new Date().toISOString(),
        to: latest.recipients.to,
        cc: latest.recipients.cc,
        bcc: latest.recipients.bcc,
        subject: latest.subject,
        html_body: sanitizeEmailHtml(latest.htmlBody),
      });
    }
  }, []);

  const resolveConflictKeepingLocal = useCallback(() => {
    conflictLock.current = false;
    if (!latestDraftRef.current.dirty) {
      if (pendingSince.current === null) pendingSince.current = Date.now();
      setDirty(true);
    }
    setSaveState("idle");
    setSaveError(null);
    setGeneralError(null);
    setSaveNonce((value) => value + 1);
  }, []);

  const restoreDraftBackup = useCallback(() => {
    const backup = backupOffer;
    if (!backup) return;
    setRecipients({ to: backup.to, cc: backup.cc, bcc: backup.bcc });
    if (backup.cc.length > 0) setShowCc(true);
    if (backup.bcc.length > 0) setShowBcc(true);
    setSubject(backup.subject);
    const sanitized = sanitizeEmailHtml(backup.html_body);
    setHtmlBody(sanitized);
    lastHtmlRef.current = sanitized;
    if (editorRef.current) editorRef.current.innerHTML = sanitized;
    setBackupOffer(null);
    markDirty();
  }, [backupOffer, markDirty]);

  const dismissDraftBackup = useCallback(() => {
    if (backupOffer) clearDraftBackup(backupOffer.compose_id);
    setBackupOffer(null);
  }, [backupOffer]);

  const resolveConflictWithServer = useCallback(async () => {
    if (!session) return;
    try {
      const latest = await api.humanComposeSession(session.compose_id);
      conflictLock.current = false;
      setSaveError(null);
      clearDraftBackup(session.compose_id);
      applySession(latest);
    } catch (error: unknown) {
      setGeneralError(errorMessage(error, "无法载入服务端版本"));
    }
  }, [api, applySession, session]);

  /** A finished draft must never be offered back as something to resume. */
  const releaseDraftPointer = useCallback((composeId?: string) => {
    writeStoredComposeId(null);
    clearDraftBackup(PENDING_BACKUP_ID);
    if (composeId) clearDraftBackup(composeId);
    setBackupOffer(null);
  }, []);

  /** Reset the surface to a fresh draft that stays local until the user writes something. */
  const startLocalDraft = useCallback((
    intent: HumanComposeIntent,
    createInput: HumanComposeCreateInput = createIntentRef.current,
  ) => {
    // Invalidate anything in flight: its response belongs to the draft we are leaving behind.
    clearSaveRetryTimer();
    if (autosaveTimerRef.current !== null) {
      window.clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
    draftSessionTokenRef.current += 1;
    editSeq.current += 1;
    saveToken.current += 1;
    saveInFlight.current = false;
    saveRetryPending.current = false;
    conflictLock.current = false;
    flushUnverified.current = false;
    pendingSince.current = null;
    confirmedVersion.current = 0;
    appliedComposeId.current = null;
    createIntentRef.current = createInput;
    freshAutoCreatedIdRef.current = null;
    userTouchedRef.current = false;
    const next = pendingSession(intent);
    setSession(next);
    sessionRef.current = next;
    notifySessionChange(next);
    setRecipients(initialRecipients());
    clearRecipientDrafts();
    setRecipientErrors({});
    setSubject("");
    setHtmlBody("");
    lastHtmlRef.current = "";
    if (editorRef.current) editorRef.current.innerHTML = "";
    setShowCc(false);
    setShowBcc(false);
    setDirty(false);
    setSaveState("idle");
    setSaveError(null);
    setGeneralError(null);
    setBackupOffer(null);
    writeStoredComposeId(null);
  }, [clearRecipientDrafts, clearSaveRetryTimer, notifySessionChange]);

  useEffect(() => {
    if (!editorRef.current) return;
    if (editorRef.current.innerHTML !== htmlBody) {
      if (!editorRef.current.innerHTML || lastHtmlRef.current !== htmlBody) {
        editorRef.current.innerHTML = htmlBody;
        lastHtmlRef.current = htmlBody;
      }
    }
  }, [htmlBody]);

  const editable = Boolean(session && isEditableStatus(session.status) && !sendBusy && !sendPreparing && !exitBusy && undoCountdown === null);

  const updateActiveFormats = useCallback(() => {
    if (!editorRef.current) return;
    const selection = window.getSelection();
    if (!selection || !selection.anchorNode || !editorRef.current.contains(selection.anchorNode)) {
      return;
    }
    try {
      let isH2 = false;
      let isH3 = false;
      let node: Node | null = selection.anchorNode;
      while (node && node !== editorRef.current) {
        if (node instanceof Element) {
          const tag = node.tagName.toLowerCase();
          if (tag === "h2") isH2 = true;
          if (tag === "h3") isH3 = true;
        }
        node = node.parentNode;
      }
      setActiveFormats({
        bold: document.queryCommandState("bold"),
        italic: document.queryCommandState("italic"),
        underline: document.queryCommandState("underline"),
        strikeThrough: document.queryCommandState("strikeThrough"),
        insertUnorderedList: document.queryCommandState("insertUnorderedList"),
        insertOrderedList: document.queryCommandState("insertOrderedList"),
        h2: isH2,
        h3: isH3,
      });
    } catch {
      // Fallback in environments without full command state query
    }
  }, []);

  useEffect(() => {
    const onSelectionChange = () => updateActiveFormats();
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [updateActiveFormats]);

  const checkSlashTrigger = useCallback(() => {
    if (typeof window === "undefined") return;
    const sel = window.getSelection();
    if (!sel || !sel.isCollapsed || !sel.anchorNode || sel.anchorNode.nodeType !== Node.TEXT_NODE) {
      setSlashMenuOpen(false);
      return;
    }
    const text = sel.anchorNode.textContent || "";
    const offset = sel.anchorOffset;
    const before = text.slice(0, offset);
    const match = before.match(/(?:^|\s)\/([a-zA-Z0-9\u4e00-\u9fa5]*)$/);
    if (match) {
      setSlashMenuOpen(true);
      setSlashQuery(match[1]);
      setSlashSelectedIndex(0);
    } else {
      setSlashMenuOpen(false);
    }
  }, []);

  const handleBodyInput = useCallback((event: FormEvent<HTMLDivElement>) => {
    const raw = event.currentTarget.innerHTML;
    const sanitized = sanitizeEmailHtml(raw);
    lastHtmlRef.current = sanitized;
    setHtmlBody(sanitized);
    if (!(event.currentTarget.textContent || "").trim()) setAppliedEmailTemplate(null);
    markDirty();
    updateActiveFormats();
    checkSlashTrigger();
  }, [checkSlashTrigger, markDirty, updateActiveFormats]);

  const handleEditorKeyUp = useCallback(() => {
    updateActiveFormats();
    checkSlashTrigger();
  }, [checkSlashTrigger, updateActiveFormats]);

  const handleEditorMouseUp = useCallback(() => {
    updateActiveFormats();
    checkSlashTrigger();
  }, [checkSlashTrigger, updateActiveFormats]);

  const runEditorCommand = useCallback((command: string, value?: string) => {
    editorRef.current?.focus();
    document.execCommand(command, false, value);
    if (editorRef.current) {
      const sanitized = sanitizeEmailHtml(editorRef.current.innerHTML);
      lastHtmlRef.current = sanitized;
      setHtmlBody(sanitized);
    }
    markDirty();
    updateActiveFormats();
  }, [markDirty, updateActiveFormats]);

  const setBlockFormat = useCallback((tag: "h2" | "h3" | "p") => {
    if (!editable) return;
    editorRef.current?.focus();
    try {
      document.execCommand("formatBlock", false, `<${tag}>`);
    } catch {
      try {
        document.execCommand("formatBlock", false, tag);
      } catch {
        // Fallback
      }
    }
    if (editorRef.current) {
      const sanitized = sanitizeEmailHtml(editorRef.current.innerHTML);
      lastHtmlRef.current = sanitized;
      setHtmlBody(sanitized);
    }
    markDirty();
    updateActiveFormats();
  }, [editable, markDirty, updateActiveFormats]);

  const insertCodeBlock = useCallback(() => {
    if (!editable) return;
    const editor = editorRef.current;
    if (!editor) return;
    editor.focus();

    const selection = window.getSelection();
    let selectedText = "";
    let range: Range | null = null;
    if (selection && selection.rangeCount > 0 && editor.contains(selection.anchorNode)) {
      range = selection.getRangeAt(0);
      selectedText = selection.toString();
    }

    const pre = document.createElement("pre");
    pre.className = "compose-code-block";
    pre.setAttribute(
      "style",
      "margin: 14px 0; padding: 12px 16px; background-color: #F4F7FB; border: 1px solid #D5E1EF; border-radius: 4px; color: #172B4D; font-family: Consolas, 'SFMono-Regular', Menlo, monospace; font-size: 13px; line-height: 1.6; white-space: pre-wrap; word-break: break-word;"
    );
    const code = document.createElement("code");
    code.textContent = selectedText || "// 在此输入代码\n";
    pre.appendChild(code);

    if (range) {
      range.deleteContents();
      range.insertNode(pre);
      const caret = document.createRange();
      caret.selectNodeContents(code);
      selection?.removeAllRanges();
      selection?.addRange(caret);
    } else {
      editor.appendChild(pre);
      const caret = document.createRange();
      caret.selectNodeContents(code);
      selection?.removeAllRanges();
      selection?.addRange(caret);
    }

    const sanitized = sanitizeEmailHtml(editor.innerHTML);
    lastHtmlRef.current = sanitized;
    setHtmlBody(sanitized);
    markDirty();
    updateActiveFormats();
  }, [editable, markDirty, updateActiveFormats]);

  const toggleInlineCode = useCallback(() => {
    if (!editable) return;
    const editor = editorRef.current;
    if (!editor) return;
    editor.focus();
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || !editor.contains(selection.anchorNode)) {
      return;
    }
    const range = selection.getRangeAt(0);
    let parent = selection.anchorNode instanceof HTMLElement ? selection.anchorNode : selection.anchorNode?.parentElement;
    let codeElement: HTMLElement | null = null;
    while (parent && parent !== editor) {
      if (parent.tagName.toLowerCase() === "code") {
        codeElement = parent;
        break;
      }
      parent = parent.parentElement;
    }
    if (codeElement) {
      const textNode = document.createTextNode(codeElement.textContent || "");
      codeElement.parentNode?.replaceChild(textNode, codeElement);
    } else {
      const selected = range.extractContents();
      const codeNode = document.createElement("code");
      codeNode.className = "compose-inline-code";
      codeNode.setAttribute(
        "style",
        "padding: 2px 5px; background-color: #F4F7FB; border: 1px solid #D5E1EF; border-radius: 3px; color: #003584; font-family: Consolas, 'SFMono-Regular', Menlo, monospace; font-size: 13px;"
      );
      if (!selected.textContent) {
        codeNode.textContent = "代码";
      } else {
        codeNode.appendChild(selected);
      }
      range.insertNode(codeNode);
      const caret = document.createRange();
      caret.selectNodeContents(codeNode);
      selection.removeAllRanges();
      selection.addRange(caret);
    }
    const sanitized = sanitizeEmailHtml(editor.innerHTML);
    lastHtmlRef.current = sanitized;
    setHtmlBody(sanitized);
    markDirty();
    updateActiveFormats();
  }, [editable, markDirty, updateActiveFormats]);

  const openLinkPopover = useCallback(() => {
    if (!editable) return;
    const selection = window.getSelection();
    if (selection && selection.rangeCount > 0 && editorRef.current?.contains(selection.anchorNode)) {
      savedSelectionRange.current = selection.getRangeAt(0).cloneRange();
      const selectedText = selection.toString();
      setLinkText(selectedText);
    } else {
      savedSelectionRange.current = null;
      setLinkText("");
    }
    setLinkUrl("");
    setLinkPopoverOpen(true);
  }, [editable]);

  const closeLinkPopover = useCallback(() => {
    setLinkPopoverOpen(false);
    setLinkUrl("");
    setLinkText("");
    savedSelectionRange.current = null;
  }, []);

  const confirmInsertLink = useCallback(() => {
    const rawUrl = linkUrl.trim();
    if (!rawUrl) {
      closeLinkPopover();
      return;
    }
    const url = /^(?:https?:\/\/|mailto:)/i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
    const editor = editorRef.current;
    if (!editor) return;
    editor.focus();

    const anchor = document.createElement("a");
    anchor.setAttribute("href", url);
    anchor.setAttribute("target", "_blank");
    anchor.setAttribute("rel", "noopener noreferrer");
    anchor.textContent = linkText.trim() || rawUrl;

    const selection = window.getSelection();
    const savedRange = savedSelectionRange.current;
    if (selection && savedRange && editor.contains(savedRange.commonAncestorContainer)) {
      selection.removeAllRanges();
      selection.addRange(savedRange);
    }

    const targetRange = selection && selection.rangeCount > 0 && editor.contains(selection.anchorNode)
      ? selection.getRangeAt(0)
      : null;
    if (targetRange) {
      targetRange.deleteContents();
      targetRange.insertNode(anchor);
      const caret = document.createRange();
      caret.setStartAfter(anchor);
      caret.collapse(true);
      selection?.removeAllRanges();
      selection?.addRange(caret);
    } else {
      editor.appendChild(anchor);
    }

    const sanitized = sanitizeEmailHtml(editor.innerHTML);
    lastHtmlRef.current = sanitized;
    setHtmlBody(sanitized);
    markDirty();
    updateActiveFormats();
    closeLinkPopover();
  }, [closeLinkPopover, linkText, linkUrl, markDirty, updateActiveFormats]);

  const insertTodayDate = useCallback(() => {
    if (!editable) return;
    const now = new Date();
    const dateStr = `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日`;
    const editor = editorRef.current;
    if (!editor) return;
    editor.focus();

    const selection = window.getSelection();
    let range: Range | null = null;
    if (selection && selection.rangeCount > 0 && editor.contains(selection.anchorNode)) {
      range = selection.getRangeAt(0);
    }
    const textNode = document.createTextNode(dateStr);
    if (range) {
      range.deleteContents();
      range.insertNode(textNode);
      const caret = document.createRange();
      caret.setStartAfter(textNode);
      caret.collapse(true);
      selection?.removeAllRanges();
      selection?.addRange(caret);
    } else {
      editor.appendChild(textNode);
    }

    const sanitized = sanitizeEmailHtml(editor.innerHTML);
    lastHtmlRef.current = sanitized;
    setHtmlBody(sanitized);
    markDirty();
    updateActiveFormats();
  }, [editable, markDirty, updateActiveFormats]);

  const insertCalloutBlock = useCallback(() => {
    if (!editable) return;
    const editor = editorRef.current;
    if (!editor) return;
    editor.focus();

    const callout = document.createElement("blockquote");
    callout.className = "compose-callout";
    callout.setAttribute(
      "style",
      "margin: 14px 0; padding: 11px 16px; background-color: #EEF4FB; border: 0; border-left: 4px solid #1D4ED8; border-radius: 0 4px 4px 0; color: #172B4D;"
    );
    const strong = document.createElement("strong");
    strong.textContent = "提示：";
    callout.appendChild(strong);
    const content = document.createTextNode("在此处输入重点提示内容…");
    callout.appendChild(content);

    const selection = window.getSelection();
    let range: Range | null = null;
    if (selection && selection.rangeCount > 0 && editor.contains(selection.anchorNode)) {
      range = selection.getRangeAt(0);
    }

    if (range) {
      range.deleteContents();
      range.insertNode(callout);
      const caret = document.createRange();
      caret.setStart(content, 0);
      caret.setEnd(content, content.length);
      selection?.removeAllRanges();
      selection?.addRange(caret);
    } else {
      editor.appendChild(callout);
    }

    const sanitized = sanitizeEmailHtml(editor.innerHTML);
    lastHtmlRef.current = sanitized;
    setHtmlBody(sanitized);
    markDirty();
    updateActiveFormats();
  }, [editable, markDirty, updateActiveFormats]);

  const insertTimelineTable = useCallback(() => {
    if (!editable) return;
    const editor = editorRef.current;
    if (!editor) return;
    editor.focus();

    const table = document.createElement("table");
    table.className = "compose-timeline-table";
    table.setAttribute(
      "style",
      "width: 100%; border-collapse: collapse; margin: 12px 0; font-size: 13px; color: #172B4D;",
    );
    const thead = document.createElement("thead");
    const headRow = document.createElement("tr");
    for (const label of ["里程碑", "责任人", "目标时间", "状态"]) {
      const th = document.createElement("th");
      th.setAttribute(
        "style",
        "border: 1px solid #CBD5E1; background-color: #F8FAFC; padding: 6px 10px; text-align: left; font-weight: 600;",
      );
      th.textContent = label;
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = document.createElement("tbody");
    const rows = [
      ["方案确认", "待定", "本周", "进行中"],
      ["上线交付", "待定", "下周", "待启动"],
    ];
    for (const cells of rows) {
      const tr = document.createElement("tr");
      for (const value of cells) {
        const td = document.createElement("td");
        td.setAttribute(
          "style",
          "border: 1px solid #CBD5E1; padding: 6px 10px; text-align: left;",
        );
        td.textContent = value;
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);

    const selection = window.getSelection();
    const range = selection && selection.rangeCount > 0 && editor.contains(selection.anchorNode)
      ? selection.getRangeAt(0)
      : null;
    if (range) {
      range.deleteContents();
      range.insertNode(table);
      const caret = document.createRange();
      caret.setStartAfter(table);
      caret.collapse(true);
      selection?.removeAllRanges();
      selection?.addRange(caret);
    } else {
      editor.appendChild(table);
    }

    const sanitized = sanitizeEmailHtml(editor.innerHTML);
    lastHtmlRef.current = sanitized;
    setHtmlBody(sanitized);
    markDirty();
    updateActiveFormats();
  }, [editable, markDirty, updateActiveFormats]);

  const insertSourceActions = useCallback(() => {
    if (!editable) return;
    const editor = editorRef.current;
    if (!editor) return;

    const currentSelection = typeof window !== "undefined" ? window.getSelection() : null;
    const savedRange = currentSelection && currentSelection.rangeCount > 0 && editor.contains(currentSelection.anchorNode)
      ? currentSelection.getRangeAt(0).cloneRange()
      : null;

    const appendChecklist = (heading: string, lines: string[]) => {
      const liveEditor = editorRef.current;
      if (!liveEditor) return;
      liveEditor.focus();
      const wrapper = document.createElement("div");
      wrapper.className = "compose-source-actions";
      const strong = document.createElement("strong");
      strong.textContent = heading;
      wrapper.appendChild(strong);
      const ul = document.createElement("ul");
      for (const line of lines) {
        const li = document.createElement("li");
        li.textContent = line;
        ul.appendChild(li);
      }
      wrapper.appendChild(ul);

      const sel = window.getSelection();
      if (savedRange && liveEditor.contains(savedRange.commonAncestorContainer)) {
        savedRange.deleteContents();
        savedRange.insertNode(wrapper);
        const caret = document.createRange();
        caret.setStartAfter(wrapper);
        caret.collapse(true);
        sel?.removeAllRanges();
        sel?.addRange(caret);
      } else {
        liveEditor.appendChild(wrapper);
      }

      const sanitized = sanitizeEmailHtml(liveEditor.innerHTML);
      lastHtmlRef.current = sanitized;
      setHtmlBody(sanitized);
      markDirty();
      updateActiveFormats();
    };

    const fallbackLines = [
      "事项 1（责任人 · 截止时间）",
      "事项 2（责任人 · 截止时间）",
    ];
    const sourceEmailId = Number.isSafeInteger(launch?.sourceEmailId) && Number(launch?.sourceEmailId) > 0
      ? Number(launch?.sourceEmailId)
      : undefined;

    if (!sourceEmailId || typeof fetch !== "function") {
      appendChecklist("待办事项确认：", fallbackLines);
      return;
    }

    void (async () => {
      try {
        const res = await fetch(`/api/emails/${sourceEmailId}`);
        if (!res.ok) {
          appendChecklist("待办事项确认：", fallbackLines);
          return;
        }
        const data = await res.json() as {
          actions?: Array<{
            task?: string;
            description?: string;
            status?: string;
            assignee?: string;
            due_date?: string;
            deadline?: string;
          }>;
        };
        const openActions = Array.isArray(data?.actions)
          ? data.actions.filter((item) => item && item.status !== "done" && item.status !== "skipped" && item.status !== "dismissed")
          : [];
        if (openActions.length === 0) {
          appendChecklist("待办事项确认：", fallbackLines);
          return;
        }
        const lines = openActions.map((item) => {
          const title = (item.task || item.description || "未命名待办").trim();
          const meta = [item.assignee?.trim(), (item.due_date || item.deadline)?.trim()].filter(Boolean).join(" · ");
          return meta ? `${title}（${meta}）` : title;
        });
        appendChecklist("关联待办事项：", lines);
      } catch {
        appendChecklist("待办事项确认：", fallbackLines);
      }
    })();
  }, [editable, launch?.sourceEmailId, markDirty, updateActiveFormats]);

  const executeSlashCommand = useCallback((cmd: SlashCommand) => {
    if (typeof window !== "undefined") {
      const sel = window.getSelection();
      if (sel && sel.isCollapsed && sel.anchorNode && sel.anchorNode.nodeType === Node.TEXT_NODE) {
        const textNode = sel.anchorNode;
        const fullText = textNode.textContent || "";
        const offset = sel.anchorOffset;
        const before = fullText.slice(0, offset);
        const slashIndex = before.lastIndexOf("/");
        if (slashIndex !== -1) {
          const newText = before.slice(0, slashIndex) + fullText.slice(offset);
          textNode.textContent = newText;
          const caret = document.createRange();
          caret.setStart(textNode, slashIndex);
          caret.collapse(true);
          sel.removeAllRanges();
          sel.addRange(caret);
        }
      }
    }
    if (editorRef.current) {
      const sanitized = sanitizeEmailHtml(editorRef.current.innerHTML);
      lastHtmlRef.current = sanitized;
      setHtmlBody(sanitized);
    }
    markDirty();
    setSlashMenuOpen(false);
    setSlashQuery("");
    cmd.action();
  }, [markDirty]);

  const slashCommands: SlashCommand[] = useMemo(() => [
    {
      id: "callout",
      title: "高光提示块",
      keywords: ["callout", "note", "tip", "tishi", "gaoguang", "提示", "高光"],
      description: "插入带柔和底色与主题边框的重点说明块",
      icon: <UiIcon name="lightbulb" size={14} />,
      action: insertCalloutBlock,
    },
    {
      id: "h2",
      title: "二级标题",
      keywords: ["h2", "title", "heading", "erji", "biaoti", "标题"],
      description: "大章节标题",
      icon: "H2",
      action: () => runEditorCommand("formatBlock", "<h2>"),
    },
    {
      id: "h3",
      title: "三级标题",
      keywords: ["h3", "subheading", "sanji", "小标题"],
      description: "子小节标题",
      icon: "H3",
      action: () => runEditorCommand("formatBlock", "<h3>"),
    },
    {
      id: "ul",
      title: "无序列表",
      keywords: ["ul", "list", "bullet", "liebiao", "wuxu", "列表"],
      description: "项目符号列表",
      icon: "•",
      action: () => runEditorCommand("insertUnorderedList"),
    },
    {
      id: "ol",
      title: "有序列表",
      keywords: ["ol", "number", "shuzi", "youxu", "编号"],
      description: "数字顺序列表",
      icon: "1.",
      action: () => runEditorCommand("insertOrderedList"),
    },
    {
      id: "quote",
      title: "引用块",
      keywords: ["quote", "blockquote", "yinyong", "引用"],
      description: "灰色竖线缩进引用文字",
      icon: "“",
      action: () => runEditorCommand("formatBlock", "<blockquote>"),
    },
    {
      id: "hr",
      title: "分割线",
      keywords: ["hr", "line", "divider", "fengexian", "分割线"],
      description: "插入内容水平分割线",
      icon: "—",
      action: () => runEditorCommand("insertHorizontalRule"),
    },
    {
      id: "code-block",
      title: "代码块",
      keywords: ["code", "block", "daima", "daimakuai", "代码", "代码块"],
      description: "多行等宽代码块，支持缩进与自动换行",
      icon: "< />",
      action: insertCodeBlock,
    },
    {
      id: "code",
      title: "行内代码",
      keywords: ["code", "inline", "daima", "代码", "行内"],
      description: "等宽行内代码片段样式",
      icon: "< >",
      action: toggleInlineCode,
    },
    {
      id: "link",
      title: "插入超链接",
      keywords: ["link", "url", "chaolianjie", "lianjie", "链接"],
      description: "配置跳转网址与显示文本",
      icon: <UiIcon name="link" size={14} />,
      badge: "⌘K",
      action: openLinkPopover,
    },
    {
      id: "template",
      title: "常用语与模板",
      keywords: ["template", "snippet", "changyongyu", "常用语", "模板"],
      description: "常用确认、查阅、落款快捷模板",
      icon: <UiIcon name="clipboard" size={14} />,
      action: () => setSnippetsOpen(true),
    },
    {
      id: "attach",
      title: "添加附件",
      keywords: ["attach", "file", "fujian", "附件", "文件"],
      description: "上传本地文件或材料",
      icon: <UiIcon name="paperclip" size={14} />,
      action: () => attachmentInputRef.current?.click(),
    },
    {
      id: "timeline-table",
      title: "插入时间线表格",
      keywords: ["timeline", "table", "milestone", "shijianxian", "biaoge", "时间线", "表格", "里程碑", "责任人"],
      description: "插入里程碑与责任人时间线表格",
      icon: <UiIcon name="calendar" size={14} />,
      action: insertTimelineTable,
    },
    {
      id: "quote-source-actions",
      title: "引用原邮件待办",
      keywords: ["actions", "todo", "quote", "daiban", "yinyong", "待办", "引用", "原邮件"],
      description: "带入原邮件未完成待办清单",
      icon: <UiIcon name="check-square" size={14} />,
      action: insertSourceActions,
    },
    {
      id: "date",
      title: "插入今日日期",
      keywords: ["date", "today", "riqi", "jinri", "日期", "今天"],
      description: "插入当前格式化日期 (YYYY年M月D日)",
      icon: <UiIcon name="calendar" size={14} />,
      badge: "⌘⇧D",
      action: insertTodayDate,
    },
  ], [insertCalloutBlock, insertCodeBlock, insertSourceActions, insertTimelineTable, insertTodayDate, openLinkPopover, runEditorCommand, toggleInlineCode]);

  const filteredSlashCommands = useMemo(() => {
    const q = slashQuery.trim().toLowerCase();
    if (!q) return slashCommands;
    return slashCommands.filter((cmd) => {
      if (cmd.id.toLowerCase().includes(q)) return true;
      if (cmd.title.toLowerCase().includes(q)) return true;
      if (cmd.description.toLowerCase().includes(q)) return true;
      return cmd.keywords.some((k) => k.toLowerCase().includes(q));
    });
  }, [slashCommands, slashQuery]);

  const handleEditorKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (slashMenuOpen) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setSlashSelectedIndex((prev) => (filteredSlashCommands.length > 0 ? (prev + 1) % filteredSlashCommands.length : 0));
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setSlashSelectedIndex((prev) => (filteredSlashCommands.length > 0 ? (prev - 1 + filteredSlashCommands.length) % filteredSlashCommands.length : 0));
        return;
      }
      if (event.key === "Enter") {
        if (filteredSlashCommands.length > 0) {
          event.preventDefault();
          executeSlashCommand(filteredSlashCommands[slashSelectedIndex] || filteredSlashCommands[0]);
          return;
        }
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setSlashMenuOpen(false);
        return;
      }
    }

    const sel = typeof window !== "undefined" ? window.getSelection() : null;
    let inCodeBlock: HTMLElement | null = null;
    if (sel && sel.rangeCount > 0 && editorRef.current) {
      let curr = sel.anchorNode instanceof HTMLElement ? sel.anchorNode : sel.anchorNode?.parentElement;
      while (curr && curr !== editorRef.current) {
        if (curr.tagName.toLowerCase() === "pre") {
          inCodeBlock = curr;
          break;
        }
        curr = curr.parentElement;
      }
    }

    if (inCodeBlock) {
      if (event.key === "Enter") {
        event.preventDefault();
        document.execCommand("insertText", false, "\n");
        if (editorRef.current) {
          const sanitized = sanitizeEmailHtml(editorRef.current.innerHTML);
          lastHtmlRef.current = sanitized;
          setHtmlBody(sanitized);
        }
        markDirty();
        return;
      }
      if (event.key === "Tab") {
        event.preventDefault();
        document.execCommand("insertText", false, "  ");
        if (editorRef.current) {
          const sanitized = sanitizeEmailHtml(editorRef.current.innerHTML);
          lastHtmlRef.current = sanitized;
          setHtmlBody(sanitized);
        }
        markDirty();
        return;
      }
    }

    if (event.key === "Enter" && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
      // Pressing Enter at the end of a heading/blockquote should move into a fresh <p>/<div> block
      // rather than nesting subsequent lines or lists inside <h2>/<h3>.
      if (typeof window !== "undefined" && sel && sel.isCollapsed && editorRef.current) {
        let headingBlock: HTMLElement | null = null;
        let curr = sel.anchorNode instanceof HTMLElement ? sel.anchorNode : sel.anchorNode?.parentElement;
        while (curr && curr !== editorRef.current) {
          const tag = curr.tagName.toLowerCase();
          if (tag === "h2" || tag === "h3") {
            headingBlock = curr;
            break;
          }
          curr = curr.parentElement;
        }
        if (headingBlock) {
          const checkRange = document.createRange();
          checkRange.setStart(headingBlock, 0);
          checkRange.setEnd(sel.anchorNode!, sel.anchorOffset);
          const atEnd = checkRange.toString().length >= (headingBlock.textContent || "").length;
          if (atEnd) {
            event.preventDefault();
            const nextPara = document.createElement("div");
            nextPara.appendChild(document.createElement("br"));
            headingBlock.after(nextPara);
            const nextRange = document.createRange();
            nextRange.setStart(nextPara, 0);
            nextRange.collapse(true);
            sel.removeAllRanges();
            sel.addRange(nextRange);
            const sanitized = sanitizeEmailHtml(editorRef.current.innerHTML);
            lastHtmlRef.current = sanitized;
            setHtmlBody(sanitized);
            markDirty();
            updateActiveFormats();
            return;
          }
        }
      }
    }

    if (event.key === " ") {
      if (slashMenuOpen) {
        setSlashMenuOpen(false);
      }
      if (typeof window === "undefined") return;
      if (!sel || !sel.isCollapsed || !sel.anchorNode) return;
      const node = sel.anchorNode;
      if (node.nodeType !== Node.TEXT_NODE) return;
      const editorEl = editorRef.current;
      if (editorEl) {
        let curr: HTMLElement | null = node.parentElement;
        while (curr && curr !== editorEl) {
          const tag = curr.tagName.toLowerCase();
          if (tag === "li" || tag === "pre" || tag === "code") return;
          curr = curr.parentElement;
        }
      }
      const text = node.textContent || "";
      const offset = sel.anchorOffset;
      const before = text.slice(0, offset).trim();

      let matched = false;
      let command = "";
      let arg: string | undefined = undefined;

      if (before === "#") {
        matched = true;
        command = "formatBlock";
        arg = "<h2>";
      } else if (before === "##") {
        matched = true;
        command = "formatBlock";
        arg = "<h3>";
      } else if (before === "-" || before === "*") {
        matched = true;
        command = "insertUnorderedList";
      } else if (before === "1.") {
        matched = true;
        command = "insertOrderedList";
      } else if (before === ">") {
        matched = true;
        command = "formatBlock";
        arg = "<blockquote>";
      } else if (before === "---") {
        matched = true;
        command = "insertHorizontalRule";
      } else if (before === "```") {
        event.preventDefault();
        const after = text.slice(offset);
        node.textContent = after;
        insertCodeBlock();
        return;
      }

      if (matched) {
        event.preventDefault();
        const after = text.slice(offset);
        if (editorEl) {
          let lineNode: Node | null = node;
          while (lineNode && lineNode.parentNode && lineNode.parentNode !== editorEl) {
            lineNode = lineNode.parentNode;
          }
          const isWholeLine =
            lineNode === node ||
            (lineNode instanceof HTMLElement && (lineNode.textContent || "").trim() === text.trim());

          const insertBlockAtLine = (newEl: HTMLElement) => {
            if (lineNode && lineNode.parentNode === editorEl) {
              if (isWholeLine) {
                editorEl.replaceChild(newEl, lineNode);
              } else {
                const prevSibling = node.previousSibling;
                if (prevSibling instanceof HTMLElement && prevSibling.tagName.toLowerCase() === "br") {
                  prevSibling.remove();
                }
                node.parentNode?.removeChild(node);
                (lineNode as ChildNode).after(newEl);
              }
            } else {
              editorEl.appendChild(newEl);
            }
          };

          const placeCaretAtStart = (targetEl: HTMLElement) => {
            const nextRange = document.createRange();
            nextRange.setStart(targetEl, 0);
            nextRange.collapse(true);
            sel.removeAllRanges();
            sel.addRange(nextRange);
          };

          if (command === "formatBlock" && arg) {
            const tag = arg.replace(/[<>]/g, "").toLowerCase();
            const block = document.createElement(tag);
            if (after) block.appendChild(document.createTextNode(after));
            else block.appendChild(document.createElement("br"));
            insertBlockAtLine(block);
            placeCaretAtStart(block);
          } else if (command === "insertUnorderedList" || command === "insertOrderedList") {
            const listEl = document.createElement(command === "insertUnorderedList" ? "ul" : "ol");
            const li = document.createElement("li");
            if (after) li.appendChild(document.createTextNode(after));
            else li.appendChild(document.createElement("br"));
            listEl.appendChild(li);
            insertBlockAtLine(listEl);
            placeCaretAtStart(li);
          } else if (command === "insertHorizontalRule") {
            const hr = document.createElement("hr");
            const nextPara = document.createElement("div");
            if (after) nextPara.appendChild(document.createTextNode(after));
            else nextPara.appendChild(document.createElement("br"));
            insertBlockAtLine(hr);
            hr.after(nextPara);
            placeCaretAtStart(nextPara);
          }

          const sanitized = sanitizeEmailHtml(editorEl.innerHTML);
          lastHtmlRef.current = sanitized;
          setHtmlBody(sanitized);
        }
        markDirty();
        updateActiveFormats();
      }
    }
  }, [executeSlashCommand, filteredSlashCommands, insertCodeBlock, markDirty, slashMenuOpen, slashSelectedIndex, updateActiveFormats]);

  const insertSnippet = useCallback((text: string) => {
    if (!editable) return;
    const editor = editorRef.current;
    if (!editor) return;
    editor.focus();

    const selection = window.getSelection();
    let range: Range | null = null;
    if (selection && selection.rangeCount > 0 && editor.contains(selection.anchorNode)) {
      range = selection.getRangeAt(0);
    }

    const fragment = document.createDocumentFragment();
    const lines = text.split("\n");
    lines.forEach((line, index) => {
      if (index > 0) fragment.appendChild(document.createElement("br"));
      fragment.appendChild(document.createTextNode(line));
    });

    if (range) {
      range.deleteContents();
      range.insertNode(fragment);
      range.collapse(false);
      selection?.removeAllRanges();
      selection?.addRange(range);
    } else {
      if (editor.innerHTML.trim()) {
        editor.appendChild(document.createElement("br"));
      }
      editor.appendChild(fragment);
    }

    const sanitized = sanitizeEmailHtml(editor.innerHTML);
    lastHtmlRef.current = sanitized;
    setHtmlBody(sanitized);
    markDirty();
    updateActiveFormats();
    setSnippetsOpen(false);
  }, [editable, markDirty, updateActiveFormats]);

  const loadEmailTemplates = useCallback(async () => {
    if (!api.emailTemplates) {
      setEmailTemplateError("当前版本未提供办公邮件模板接口");
      return;
    }
    setEmailTemplatesLoading(true);
    setEmailTemplateError(null);
    try {
      const result = await api.emailTemplates();
      const validTemplates = result.templates.filter((template) => template.valid);
      setEmailTemplateOptions(validTemplates);
      setSelectedEmailTemplateId((current) => {
        if (current && validTemplates.some((template) => template.id === current)) return current;
        return validTemplates.find((template) => template.id === "bank-office")?.id
          || validTemplates[0]?.id
          || "";
      });
    } catch (error: unknown) {
      setEmailTemplateError(errorMessage(error, "办公邮件模板加载失败"));
    } finally {
      setEmailTemplatesLoading(false);
    }
  }, [api]);

  const cancelEmailTemplatePreview = useCallback((showMessage = true) => {
    const work = emailTemplateWorkRef.current;
    emailTemplateWorkRef.current = null;
    work?.controller.abort();
    emailTemplatePreviewRef.current = null;
    setEmailTemplateBusy(false);
    setEmailTemplatePreview(null);
    setEmailTemplateError(null);
    setEmailTemplateMessage(showMessage ? "已取消预览，正文未改变。" : null);
    setGeneralError((current) => current === EMAIL_TEMPLATE_BUSY_MESSAGE ? null : current);
  }, []);

  const closeEmailTemplates = useCallback(() => {
    const hadPreview = Boolean(emailTemplatePreviewRef.current);
    cancelEmailTemplatePreview(false);
    setEmailTemplatesOpen(false);
    if (hadPreview) setEmailTemplateMessage("模板面板已关闭，预览未应用，正文保持不变。");
  }, [cancelEmailTemplatePreview]);

  const toggleEmailTemplates = useCallback(() => {
    if (emailTemplatesOpen) {
      closeEmailTemplates();
      return;
    }
    setEmailTemplateError(null);
    setEmailTemplateMessage(null);
    if (emailTemplateOptions.length === 0) void loadEmailTemplates();
    setEmailTemplatesOpen(true);
  }, [closeEmailTemplates, emailTemplateOptions.length, emailTemplatesOpen, loadEmailTemplates]);

  const selectEmailTemplate = useCallback((templateId: string) => {
    if (templateId === selectedEmailTemplateIdRef.current) return;
    cancelEmailTemplatePreview(false);
    selectedEmailTemplateIdRef.current = templateId;
    setSelectedEmailTemplateId(templateId);
  }, [cancelEmailTemplatePreview]);

  const handleEmailTemplateCardKeyDown = useCallback((event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (emailTemplateOptions.length === 0 || emailTemplateWorkRef.current) return;
    let nextIndex: number;
    if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex = (index - 1 + emailTemplateOptions.length) % emailTemplateOptions.length;
    } else if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (index + 1) % emailTemplateOptions.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = emailTemplateOptions.length - 1;
    } else {
      return;
    }
    event.preventDefault();
    selectEmailTemplate(emailTemplateOptions[nextIndex].id);
    requestAnimationFrame(() => {
      emailTemplatePanelRef.current
        ?.querySelectorAll<HTMLButtonElement>("[data-template-id]")
        [nextIndex]?.focus();
    });
  }, [emailTemplateOptions, selectEmailTemplate]);

  const trapEmailTemplatePanelFocus = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Tab") return;
    trapFocusInContainer(emailTemplatePanelRef.current, event);
  }, []);

  const templateContextIsCurrent = useCallback((context: EmailTemplateContext) => {
    const current = sessionRef.current;
    return mountedRef.current && Boolean(current && isEditableStatus(current.status))
      && current?.compose_id === context.composeId && editSeq.current === context.editSeq
      && selectedEmailTemplateIdRef.current === context.templateId
      && !sendInFlight.current && !exitInFlight.current && !undoTimerRef.current
      && !draftSwitchInFlight.current;
  }, []);

  const beginEmailTemplateWork = useCallback((sourceLabel: string): EmailTemplateWork | null => {
    const current = sessionRef.current;
    if (emailTemplateWorkRef.current) return null;
    if (!current || !isEditableStatus(current.status) || sendInFlight.current || exitInFlight.current || undoTimerRef.current || draftSwitchInFlight.current) {
      setEmailTemplateError("当前邮件正在发送或切换，请稍后再预览模板。");
      return null;
    }
    const templateId = selectedEmailTemplateIdRef.current;
    if (!templateId) {
      setEmailTemplateError("请先选择一个邮件模板");
      return null;
    }
    if (!api.renderEmailTemplate) {
      setEmailTemplateError("当前版本未提供邮件模板转换接口");
      return null;
    }
    const work: EmailTemplateWork = {
      composeId: current.compose_id,
      editSeq: editSeq.current,
      templateId,
      templateName: emailTemplateOptions.find((template) => template.id === templateId)?.name || templateId,
      sourceLabel,
      controller: new AbortController(),
    };
    // This synchronous identity owns both file reading and rendering. State alone
    // would leave a same-tick send/navigation window before React commits.
    emailTemplateWorkRef.current = work;
    emailTemplatePreviewRef.current = null;
    setEmailTemplatePreview(null);
    setEmailTemplateBusy(true);
    setEmailTemplateError(null);
    setEmailTemplateMessage(null);
    return work;
  }, [api, emailTemplateOptions]);

  const finishEmailTemplateWork = useCallback((work: EmailTemplateWork) => {
    if (emailTemplateWorkRef.current !== work) return;
    emailTemplateWorkRef.current = null;
    if (mountedRef.current) {
      setEmailTemplateBusy(false);
      setGeneralError((current) => current === EMAIL_TEMPLATE_BUSY_MESSAGE ? null : current);
    }
  }, []);

  const renderEmailTemplatePreview = useCallback(async (
    source: string,
    sourceFormat: "markdown" | "text" | "html",
    work: EmailTemplateWork,
  ) => {
    try {
      if (emailTemplateWorkRef.current !== work) return;
      if (!templateContextIsCurrent(work)) {
        setEmailTemplateError("当前邮件或正文已变化，本次模板结果未应用，请重新生成预览。");
        return;
      }
      if (!source.trim()) throw new Error("当前正文或文件为空，请补充内容后再预览");
      const rendered = await api.renderEmailTemplate!({
        template_id: work.templateId,
        source,
        source_format: sourceFormat,
      }, work.controller.signal);
      if (emailTemplateWorkRef.current !== work) return;
      if (!templateContextIsCurrent(work)) {
        if (mountedRef.current) {
          setEmailTemplateError("当前邮件或正文已变化，本次模板结果未应用，请重新生成预览。");
        }
        return;
      }
      const sanitized = sanitizeEmailHtml(rendered.html);
      if (!sanitized.trim()) throw new Error("模板转换结果为空");
      const nextPreview: EmailTemplatePreview = { ...work, html: sanitized, warnings: rendered.warnings || [] };
      emailTemplatePreviewRef.current = nextPreview;
      setEmailTemplatePreview(nextPreview);
      setEmailTemplateError(null);
    } catch (error: unknown) {
      if (mountedRef.current && emailTemplateWorkRef.current === work && !work.controller.signal.aborted) {
        setEmailTemplateError(errorMessage(error, "邮件模板转换失败"));
      }
    } finally {
      finishEmailTemplateWork(work);
    }
  }, [api, finishEmailTemplateWork, templateContextIsCurrent]);

  const previewCurrentBodyWithTemplate = useCallback(() => {
    const rawSource = editorRef.current?.innerHTML || htmlBody;
    const hasContent = hasVisibleBodyContent(rawSource);
    const source = hasContent ? rawSource : "<p>请在此填写邮件正文。</p>";
    const work = beginEmailTemplateWork(hasContent ? "当前正文" : "默认版式正文");
    if (work) void renderEmailTemplatePreview(source, "html", work);
  }, [beginEmailTemplateWork, htmlBody, renderEmailTemplatePreview]);

  const applyEmailTemplatePreview = useCallback(() => {
    const preview = emailTemplatePreviewRef.current;
    if (!preview || emailTemplateWorkRef.current) return;
    if (conflictLock.current || saveState === "conflict") {
      setEmailTemplateError("请先处理草稿版本冲突，再应用模板。");
      return;
    }
    if (!templateContextIsCurrent(preview)) {
      cancelEmailTemplatePreview(false);
      setEmailTemplateError("当前邮件或正文已变化，请重新生成预览后再应用。");
      return;
    }
    if (editorRef.current) editorRef.current.innerHTML = preview.html;
    lastHtmlRef.current = preview.html;
    setHtmlBody(preview.html);
    setAppliedEmailTemplate({ id: preview.templateId, name: preview.templateName });
    userTouchedRef.current = true;
    emailTemplatePreviewRef.current = null;
    setEmailTemplatePreview(null);
    setEmailTemplateError(null);
    markDirty();
    updateActiveFormats();
    setEmailTemplatesOpen(false);
    requestAnimationFrame(() => editorRef.current?.focus());
  }, [cancelEmailTemplatePreview, markDirty, saveState, templateContextIsCurrent, updateActiveFormats]);

  const handleEmailTemplateFile = useCallback(async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file || emailTemplateWorkRef.current) return;
    cancelEmailTemplatePreview(false);
    const format = emailTemplateSourceFormat(file.name);
    if (!format) {
      setEmailTemplateError("仅支持 Markdown、纯文本或 HTML 文件（.md、.markdown、.mdown、.txt、.text、.html、.htm）");
      return;
    }
    if (file.size > EMAIL_TEMPLATE_FILE_MAX_BYTES) {
      setEmailTemplateError("文件超过 512 KB，请拆分或精简后再导入");
      return;
    }
    const work = beginEmailTemplateWork(file.name);
    if (!work) return;
    try {
      const bytes = await file.arrayBuffer();
      if (emailTemplateWorkRef.current !== work) return;
      if (!templateContextIsCurrent(work)) {
        if (mountedRef.current) setEmailTemplateError("当前邮件或正文已变化，本次文件未导入，请重新选择文件。");
        return;
      }
      const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      await renderEmailTemplatePreview(source, format, work);
    } catch {
      if (mountedRef.current && emailTemplateWorkRef.current === work) setEmailTemplateError("文件读取失败，请确认文件为 UTF-8 编码");
    } finally {
      finishEmailTemplateWork(work);
    }
  }, [beginEmailTemplateWork, cancelEmailTemplatePreview, finishEmailTemplateWork, renderEmailTemplatePreview, templateContextIsCurrent]);

  useEffect(() => {
    if (emailTemplatePreview && !templateContextIsCurrent(emailTemplatePreview)) {
      emailTemplatePreviewRef.current = null;
      setEmailTemplatePreview(null);
      setEmailTemplateError("当前邮件或正文已变化，请重新生成预览后再应用。");
    }
  }, [emailTemplatePreview, htmlBody, recipients, selectedEmailTemplateId, session, subject, templateContextIsCurrent]);

  useEffect(() => {
    setAppliedEmailTemplate(null);
  }, [session?.compose_id]);

  useEffect(() => {
    if (!emailTemplatesOpen) return undefined;
    const frame = requestAnimationFrame(() => emailTemplateCloseRef.current?.focus({ preventScroll: true }));
    return () => {
      cancelAnimationFrame(frame);
      requestAnimationFrame(() => restoreFocusSafely(emailTemplateButtonRef.current));
    };
  }, [emailTemplatesOpen]);

  useEffect(() => {
    if (!emailTemplatePreview) return undefined;
    const frame = requestAnimationFrame(() => {
      emailTemplatePreviewSectionRef.current?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  }, [emailTemplatePreview]);

  useEffect(() => {
    if (emailTemplatesOpen || !emailTemplateMessage) return undefined;
    const timer = window.setTimeout(() => setEmailTemplateMessage(null), 5000);
    return () => window.clearTimeout(timer);
  }, [emailTemplateMessage, emailTemplatesOpen]);

  useEffect(() => {
    if (!draftsOpen) return undefined;
    const frame = requestAnimationFrame(() => {
      const firstFocusable = draftsPopoverRef.current?.querySelector<HTMLElement>(
        'button:not(:disabled), [href], input:not(:disabled), [tabindex]:not([tabindex="-1"])',
      );
      if (firstFocusable) firstFocusable.focus({ preventScroll: true });
      else draftsPopoverRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [draftsOpen]);

  useEffect(() => {
    if (!attachmentGuardOpen) return undefined;
    const frame = requestAnimationFrame(() => attachmentGuardAddBtnRef.current?.focus({ preventScroll: true }));
    return () => {
      cancelAnimationFrame(frame);
      restoreFocusSafely(sendBtnRef.current);
    };
  }, [attachmentGuardOpen]);

  const trapAttachmentGuardFocus = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Tab") return;
    trapFocusInContainer(attachmentGuardModalRef.current, event);
  }, []);

  const insertSubjectTag = useCallback((tag: string) => {
    if (!editable) return;
    setSubject((prev) => {
      const match = prev.match(/^【[^】]+】\s*/);
      if (match) {
        return `${tag} ${prev.slice(match[0].length)}`;
      }
      return prev ? `${tag} ${prev}` : `${tag} `;
    });
    setSubjectTagsOpen(false);
    markDirty();
    const subjectInput = formRef.current?.querySelector("#compose-subject") as HTMLInputElement | null;
    subjectInput?.focus();
  }, [editable, markDirty]);

  const handleDeduplicateRecipients = useCallback(() => {
    const toSet = new Set(recipients.to.map(normalizeForMerge));
    const newCc = recipients.cc.filter((addr) => !toSet.has(normalizeForMerge(addr)));
    const ccSet = new Set(newCc.map(normalizeForMerge));
    const newBcc = recipients.bcc.filter((addr) => !toSet.has(normalizeForMerge(addr)) && !ccSet.has(normalizeForMerge(addr)));
    setRecipients({
      to: recipients.to,
      cc: newCc,
      bcc: newBcc,
    });
    markDirty();
  }, [markDirty, recipients]);

  const textStats = useMemo(() => calculateTextStats(htmlBody), [htmlBody]);



  const applyAttachmentSession = useCallback((next: HumanComposeSession) => {
    if (!mountedRef.current || sessionRef.current?.compose_id !== next.compose_id) return;
    if (!latestDraftRef.current.dirty) {
      applySession(next);
      return;
    }
    // Attachment responses carry the server's older text snapshot. Keep any local edits made
    // before or during the upload, while adopting its new version and attachment list.
    setSession(next);
    sessionRef.current = next;
    notifySessionChange(next);
    confirmedVersion.current = appliedComposeId.current === next.compose_id
      ? Math.max(confirmedVersion.current, next.version)
      : next.version;
    appliedComposeId.current = next.compose_id;
  }, [applySession, notifySessionChange]);

  const uploadFiles = useCallback(async (files: File[], localPaths?: ReadonlyArray<string | undefined>) => {
    if (!session || !isEditableStatus(session.status) || files.length === 0) return;
    if (attachmentInFlight.current) {
      setGeneralError("正在处理附件，请稍后再试");
      return;
    }
    attachmentInFlight.current = true;
    userTouchedRef.current = true;
    setAttachmentBusy(true);
    setGeneralError(null);
    try {
      // An attachment is content: the draft row has to exist before material can be staged on it.
      if (saveSettled.current) await saveSettled.current;
      if (saveRetryPending.current) throw new Error("请等待当前内容保存完成后再添加附件");
      if (conflictLock.current) throw new Error("请先处理草稿版本冲突，再添加附件");
      let current = sessionRef.current || session;
      if (!current.compose_id) {
        const latest = latestDraftRef.current;
        current = await ensureSession({
          to: latest.recipients.to,
          cc: latest.recipients.cc,
          bcc: latest.recipients.bcc,
          subject: latest.subject,
          html_body: sanitizeEmailHtml(latest.htmlBody),
        }, editSeq.current, { requestId: newWorkspaceRequestId() });
      }
      let version = composeVersion(current);
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        const prevIds = new Set(current.attachments.map((att) => att.attachment_id));
        current = await api.uploadHumanComposeAttachment(current.compose_id, file, version);
        version = current.version;
        const added = current.attachments.find((att) => !prevIds.has(att.attachment_id));
        if (added) {
          const isImage = file.type.startsWith("image/") || /\.(?:png|jpe?g|gif|webp)$/i.test(file.name);
          const objectUrl = isImage && typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
            ? URL.createObjectURL(file)
            : undefined;
          const localPath = localPaths?.[i];
          if (objectUrl || localPath) {
            setAttachmentPreviewMeta((prev) => {
              const next = new Map(prev);
              next.set(added.attachment_id, { objectUrl, localPath });
              return next;
            });
          }
        }
        applyAttachmentSession(current);
      }
    } catch (error: unknown) {
      setGeneralError(errorMessage(error, "附件暂存失败"));
    } finally {
      attachmentInFlight.current = false;
      setAttachmentBusy(false);
    }
  }, [api, applyAttachmentSession, composeVersion, ensureSession, session]);

  useEffect(() => {
    if (!editable) return undefined;
    return subscribeDesktopFileDrag({
      onDragState: (state) => {
        if (state === "enter") {
          setIsDraggingOver(true);
        } else {
          dragCounter.current = 0;
          setIsDraggingOver(false);
        }
      },
      onDrop: (payload) => {
        dragCounter.current = 0;
        setIsDraggingOver(false);
        void (async () => {
          const files: File[] = [];
          const localPaths: string[] = [];
          for (let i = 0; i < payload.files.length; i += 1) {
            const loaded = await readDroppedAttachment(payload.token, i);
            if (!loaded) continue;
            const binary = window.atob(loaded.base64Data);
            const bytes = new Uint8Array(binary.length);
            for (let j = 0; j < binary.length; j += 1) bytes[j] = binary.charCodeAt(j);
            files.push(new File([bytes], loaded.name, { type: loaded.mimeType || "application/octet-stream" }));
            localPaths.push(loaded.localPath);
          }
          if (files.length > 0) {
            await uploadFiles(files, localPaths);
          }
        })();
      },
    });
  }, [editable, uploadFiles]);

  const handlePreviewAttachment = useCallback((attachment: HumanComposeSession["attachments"][number]) => {
    const meta = attachmentPreviewMetaRef.current.get(attachment.attachment_id);
    if (meta?.objectUrl) {
      setPreviewLightbox({ src: meta.objectUrl, alt: attachment.filename });
      return;
    }
    if (meta?.localPath) {
      void quickLookLocalFile(meta.localPath).then((res) => {
        if (res === null) {
          setGeneralError("当前环境不支持快速预览该本地附件");
        }
      }).catch(() => {
        setGeneralError("快速预览失败，请确认本地文件仍存在");
      });
      return;
    }
    setGeneralError("此附件暂不支持应用内预览（可预览图片或原生拖入的本地文件）");
  }, []);

  const handleAttachmentChange = useCallback(async (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files || []);
    event.target.value = "";
    if (files.length > 0) {
      await uploadFiles(files);
    }
  }, [uploadFiles]);

  const handleDragEnter = useCallback((event: React.DragEvent) => {
    event.preventDefault();
    dragCounter.current += 1;
    if (editable && event.dataTransfer.types.includes("Files")) {
      setIsDraggingOver(true);
    }
  }, [editable]);

  const handleDragOver = useCallback((event: React.DragEvent) => {
    event.preventDefault();
    if (editable) {
      event.dataTransfer.dropEffect = "copy";
    }
  }, [editable]);

  const handleDragLeave = useCallback((event: React.DragEvent) => {
    event.preventDefault();
    dragCounter.current = Math.max(0, dragCounter.current - 1);
    if (dragCounter.current === 0) {
      setIsDraggingOver(false);
    }
  }, []);

  const handleDrop = useCallback((event: React.DragEvent) => {
    event.preventDefault();
    dragCounter.current = 0;
    setIsDraggingOver(false);
    if (!editable) return;
    const files = Array.from(event.dataTransfer.files || []);
    if (files.length > 0) {
      void uploadFiles(files);
    }
  }, [editable, uploadFiles]);

  const handleBodyPaste = useCallback((event: React.ClipboardEvent<HTMLDivElement>) => {
    if (!editable) return;
    const files = Array.from(event.clipboardData?.files || []);
    if (files.length > 0) {
      event.preventDefault();
      void uploadFiles(files);
      return;
    }

    const selection = window.getSelection();
    if (selection && !selection.isCollapsed && selection.rangeCount > 0 && editorRef.current?.contains(selection.anchorNode)) {
      const text = event.clipboardData?.getData("text/plain")?.trim() || "";
      if (/^(?:https?:\/\/|mailto:)\S+$/i.test(text)) {
        event.preventDefault();
        const selectedText = selection.toString();
        const anchor = document.createElement("a");
        anchor.setAttribute("href", text);
        anchor.setAttribute("target", "_blank");
        anchor.setAttribute("rel", "noopener noreferrer");
        anchor.textContent = selectedText || text;

        const range = selection.getRangeAt(0);
        range.deleteContents();
        range.insertNode(anchor);

        const caret = document.createRange();
        caret.setStartAfter(anchor);
        caret.collapse(true);
        selection.removeAllRanges();
        selection.addRange(caret);

        if (editorRef.current) {
          const sanitized = sanitizeEmailHtml(editorRef.current.innerHTML);
          lastHtmlRef.current = sanitized;
          setHtmlBody(sanitized);
        }
        markDirty();
        updateActiveFormats();
        return;
      }
    }
  }, [editable, markDirty, updateActiveFormats, uploadFiles]);

  const handleEditorWrapClick = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget && editorRef.current) {
      editorRef.current.focus();
    }
  }, []);

  const handleRemoveAttachment = useCallback(async (attachmentId: string) => {
    if (!session || !isEditableStatus(session.status)) return;
    if (attachmentInFlight.current) {
      setGeneralError("正在处理附件，请稍后再试");
      return;
    }
    attachmentInFlight.current = true;
    userTouchedRef.current = true;
    setAttachmentBusy(true);
    try {
      if (saveSettled.current) await saveSettled.current;
      if (saveRetryPending.current) throw new Error("请等待当前内容保存完成后再移除附件");
      if (conflictLock.current) throw new Error("请先处理草稿版本冲突，再移除附件");
      const current = sessionRef.current || session;
      const next = await api.removeHumanComposeAttachment(current.compose_id, attachmentId, composeVersion(current));
      setAttachmentPreviewMeta((prev) => {
        const existing = prev.get(attachmentId);
        if (!existing) return prev;
        if (existing.objectUrl) URL.revokeObjectURL(existing.objectUrl);
        const updated = new Map(prev);
        updated.delete(attachmentId);
        return updated;
      });
      applyAttachmentSession(next);
    } catch (error: unknown) {
      setGeneralError(errorMessage(error, "附件移除失败"));
    } finally {
      attachmentInFlight.current = false;
      setAttachmentBusy(false);
    }
  }, [api, applyAttachmentSession, composeVersion, session]);

  const applyDeliveryResult = useCallback((result: HumanComposeSendResult) => {
    setSendResult(result);
    applySession(result.session);
    if (result.session.status === "sent_verified" || result.session.status === "sent_unverified") {
      releaseDraftPointer(result.session.compose_id);
    }
    if (result.session.status === "sent_verified" && followUpAfterSendRef.current) {
      setTrackFormOpen(true);
    }
    if (result.session.status === "sent_verified" || result.session.status === "failed" || result.status === "failed_before_accept") {
      formRef.current?.scrollTo?.({ top: 0, behavior: "smooth" });
    }
    if (result.status === "send_in_progress" || result.session.status === "sending") return;
    const notificationKey = `${result.compose_id}:${result.send_id || ""}:${result.status}:${result.sent_api_mid || ""}`;
    if (deliveryNotifications.current.has(notificationKey) || !deliveryListener.current) return;
    deliveryNotifications.current.add(notificationKey);
    // Refreshing a linked view must never change the authoritative delivery
    // result or turn a listener failure into a retryable send error.
    try {
      void Promise.resolve(deliveryListener.current(result)).catch(() => undefined);
    } catch {
      // The receipt remains visible even when a host refresh callback fails.
    }
  }, [applySession, releaseDraftPointer]);

  const executeSend = useCallback(async (force = false) => {
    if (emailTemplateWorkRef.current) {
      setGeneralError(EMAIL_TEMPLATE_BUSY_MESSAGE);
      return;
    }
    const current = sessionRef.current || session;
    if (!current || !isEditableStatus(current.status) || sendBusy || sendInFlight.current) return;
    const controller = new AbortController();
    sendInFlight.current = true;
    setSendActivity("send");
    setSendBusy(true);
    setGeneralError(null);
    setProtectedConfirm(false);
    try {
      const result = await api.sendHumanCompose(current.compose_id, {
        expected_version: composeVersion(current),
        ...(force ? { force: true } : {}),
      }, controller.signal);
      applyDeliveryResult(result);
    } catch (error: unknown) {
      if (error instanceof WorkspaceApiError && error.code === "COMPOSE_PROTECTED_RECIPIENTS") {
        const details = error.details && typeof error.details === "object" ? error.details as { blocked_count?: unknown } : {};
        setProtectedCount(Number(details.blocked_count) || 1);
        setProtectedConfirm(true);
      } else {
        setGeneralError(errorMessage(error, "发送失败"));
      }
    } finally {
      sendInFlight.current = false;
      setSendBusy(false);
    }
  }, [api, applyDeliveryResult, composeVersion, sendBusy, session]);

  const clearUndoTimers = useCallback(() => {
    if (undoTimerRef.current) {
      clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    if (undoIntervalRef.current) {
      clearInterval(undoIntervalRef.current);
      undoIntervalRef.current = null;
    }
    setUndoCountdown(null);
  }, []);

  const handleUndoSend = useCallback(() => {
    clearUndoTimers();
    setGeneralError(null);
    // Let the editable state return before restoring the typing caret.
    requestAnimationFrame(() => editorRef.current?.focus());
  }, [clearUndoTimers]);

  const handleSendNow = useCallback(() => {
    clearUndoTimers();
    void executeSend();
  }, [clearUndoTimers, executeSend]);

  const handleSend = useCallback(async (force = false, bypassGuard = false) => {
    if (emailTemplateWorkRef.current) {
      setGeneralError(EMAIL_TEMPLATE_BUSY_MESSAGE);
      return;
    }
    // A preview is a body the user was asked to confirm; sending the underlying
    // draft instead would silently ship text they may not have reviewed.
    if (emailTemplatePreviewRef.current || emailTemplatesOpen) {
      setGeneralError("请先应用邮件模板预览，或取消预览后再发送。");
      return;
    }
    const current = sessionRef.current || session;
    if (!current || !editable || attachmentBusy || sendInFlight.current || sendPreparingRef.current) return;
    if (conflictLock.current || saveState === "conflict") {
      setGeneralError("请先处理草稿版本冲突，再发送");
      return;
    }

    const latest = latestDraftRef.current;
    const latestPending = parsePendingRecipients(latest.recipientDrafts);
    if (latestPending.hasInvalid) {
      setGeneralError("收件人地址格式不正确，请修正后再发送");
      return;
    }
    const mergedRecipients = mergeRecipients(latest.recipients, latestPending.valid);
    const duplicateOwners = new Map<string, RecipientField>();
    let hasCrossFieldDuplicate = false;
    for (const field of ["to", "cc", "bcc"] as RecipientField[]) {
      for (const address of mergedRecipients[field]) {
        const owner = duplicateOwners.get(address);
        if (owner && owner !== field) {
          hasCrossFieldDuplicate = true;
          break;
        }
        duplicateOwners.set(address, field);
      }
      if (hasCrossFieldDuplicate) break;
    }
    if (hasCrossFieldDuplicate) {
      setGeneralError("同一地址出现在多个收件人栏，请先合并重复地址");
      return;
    }
    if (mergedRecipients.to.length === 0) {
      setGeneralError("发送前至少需要一个收件人");
      formRef.current?.querySelector<HTMLInputElement>('[data-testid="recipient-picker-to"] input')?.focus();
      return;
    }
    if (!latest.subject.trim()) {
      setGeneralError("发送前必须填写主题");
      subjectInputRef.current?.focus();
      return;
    }
    const sanitizedHtml = sanitizeEmailHtml(latest.htmlBody);
    if (!hasVisibleBodyContent(sanitizedHtml) && !current.text_body.trim()) {
      setGeneralError("发送前正文不能为空");
      editorRef.current?.focus();
      return;
    }

    if (latestPending.hasValid) {
      setRecipients(mergedRecipients);
      clearRecipientDrafts();
      if (mergedRecipients.cc.length > 0) setShowCc(true);
      if (mergedRecipients.bcc.length > 0) setShowBcc(true);
      editSeq.current += 1;
      if (pendingSince.current === null) pendingSince.current = Date.now();
      setDirty(true);
      latestDraftRef.current = {
        ...latest,
        dirty: true,
        recipients: mergedRecipients,
        recipientDrafts: { to: "", cc: "", bcc: "" },
      };
    }

    const needsSave = !current.compose_id
      || pendingSince.current !== null
      || latest.dirty
      || saveInFlight.current
      || saveState === "saving"
      || saveState === "failed"
      || latestPending.hasValid;

    if (needsSave) {
      sendPreparingRef.current = true;
      setSendPreparing(true);
      setGeneralError(null);
      try {
        if (saveSettled.current) await saveSettled.current;
        if (!mountedRef.current) return;
        if (conflictLock.current) {
          setGeneralError("请先处理草稿版本冲突，再发送");
          return;
        }
        if (saveRetryPending.current) {
          setGeneralError("草稿正在重试保存，请稍后再发送");
          return;
        }
        const latestSession = sessionRef.current;
        if (!latestSession) return;
        if (!latestSession.compose_id || pendingSince.current !== null || saveState === "failed") {
          await pushSave(latestSession, {
            to: mergedRecipients.to,
            cc: mergedRecipients.cc,
            bcc: mergedRecipients.bcc,
            subject: latest.subject,
            html_body: sanitizedHtml,
          }, editSeq.current);
        }
        if (!mountedRef.current) return;
        const savedSession = sessionRef.current;
        if (!savedSession?.compose_id || pendingSince.current !== null || conflictLock.current || saveRetryPending.current || saveInFlight.current) {
          setGeneralError(conflictLock.current ? "请先处理草稿版本冲突，再发送" : "自动保存失败，请重试后再发送");
          return;
        }
      } finally {
        sendPreparingRef.current = false;
        if (mountedRef.current) setSendPreparing(false);
      }
    }

    const readySession = sessionRef.current || current;
    const plainBody = readySession.text_body.trim() || extractPlainText(sanitizedHtml);

    // 智能遗漏附件检查
    if (!attachmentGuardBypassed && !bypassGuard && !force && hasForgottenAttachment(latest.subject, plainBody, readySession.attachments.length)) {
      setAttachmentGuardOpen(true);
      return;
    }

    // 若配置缓冲时间 <= 0 或属于强制重试，直接进入底层投递
    if (undoBufferMs <= 0 || force) {
      await executeSend(force);
      return;
    }

    // 在可配置的缓冲时间内允许取消，倒计时结束后才开始投递。
    clearUndoTimers();
    const initialSec = Math.max(1, Math.ceil(undoBufferMs / 1000));
    setUndoCountdown(initialSec);

    undoTimerRef.current = setTimeout(() => {
      clearUndoTimers();
      void executeSend(force);
    }, undoBufferMs);

    let currentSec = initialSec;
    undoIntervalRef.current = setInterval(() => {
      currentSec -= 1;
      if (currentSec <= 0) {
        if (undoIntervalRef.current) {
          clearInterval(undoIntervalRef.current);
          undoIntervalRef.current = null;
        }
      } else {
        setUndoCountdown(currentSec);
      }
    }, 1000);
  }, [
    attachmentBusy,
    attachmentGuardBypassed,
    clearRecipientDrafts,
    clearUndoTimers,
    editable,
    emailTemplatesOpen,
    executeSend,
    pushSave,
    saveState,
    session,
    undoBufferMs,
  ]);

  useEffect(() => {
    return () => {
      clearUndoTimers();
    };
  }, [clearUndoTimers]);

  const handleVerify = useCallback(async () => {
    if (!session || sendInFlight.current) return;
    const sendId = sendResult?.send_id || session.last_send_id || session.active_send_id;
    if (!sendId) return;
    sendInFlight.current = true;
    setSendActivity("verify");
    setSendBusy(true);
    setGeneralError(null);
    try {
      const result = await api.verifyHumanComposeSend(session.compose_id, sendId);
      applyDeliveryResult(result);
    } catch (error: unknown) {
      setGeneralError(errorMessage(error, "重新核验失败，请稍后重试；不会重复发送"));
    } finally {
      sendInFlight.current = false;
      setSendBusy(false);
    }
  }, [api, applyDeliveryResult, sendResult, session]);

  const handleRefreshDelivery = useCallback(async () => {
    const current = sessionRef.current;
    if (!current || current.status !== "sending" || sendInFlight.current) return;
    const sendId = current.active_send_id || current.last_send_id || sendResult?.send_id;
    if (!sendId) {
      setGeneralError("当前发送记录尚未就绪，请稍后刷新；不会重复发送。");
      return;
    }
    sendInFlight.current = true;
    setSendActivity("refresh");
    setSendBusy(true);
    setGeneralError(null);
    try {
      // Read the existing attempt. A resumed sending session must never issue
      // another POST /send merely to find out whether delivery has finished.
      const result = await api.humanComposeSend(current.compose_id, sendId);
      if (!mountedRef.current || sessionRef.current?.compose_id !== current.compose_id) return;
      applyDeliveryResult(result);
    } catch (error: unknown) {
      setGeneralError(errorMessage(error, "暂时无法读取发送状态，请稍后重试；不会重复发送"));
    } finally {
      sendInFlight.current = false;
      if (mountedRef.current) setSendBusy(false);
    }
  }, [api, applyDeliveryResult, sendResult]);

  const prepareToLeave = useCallback(async (): Promise<boolean> => {
    if (emailTemplateWorkRef.current) {
      setGeneralError(EMAIL_TEMPLATE_BUSY_MESSAGE);
      return false;
    }
    if (exitInFlight.current) return false;
    if (sendInFlight.current || sessionRef.current?.status === "sending" || attachmentInFlight.current || undoCountdown !== null) {
      setGeneralError(undoCountdown !== null
        ? "邮件尚未发出。请先取消发送，再继续编辑或离开。"
        : "正在处理附件或发送邮件，请等待完成后再离开。");
      return false;
    }
    const initial = sessionRef.current;
    if (!initial || !isEditableStatus(initial.status)) {
      return true;
    }
    const pendingField = (["to", "cc", "bcc"] as const).find((field) => recipientDrafts[field].trim());
    if (pendingField) {
      setGeneralError("请先按回车确认收件人地址，或清除未完成的输入，再保存返回。");
      formRef.current?.querySelector<HTMLInputElement>(`input[aria-label="${RECIPIENT_FIELD_LABELS[pendingField]}"]`)?.focus();
      return false;
    }
    if (conflictLock.current) {
      setGeneralError("请先选择保留本地内容或载入服务端版本，再返回。");
      return false;
    }
    if (
      freshAutoCreatedIdRef.current === initial.compose_id
      && !userTouchedRef.current
      && !latestDraftRef.current.dirty
      && initial.compose_id
    ) {
      try {
        await api.discardHumanCompose(initial.compose_id, composeVersion(initial));
        writeStoredComposeId(null);
        clearDraftBackup(initial.compose_id);
        setDraftSessions((prev) => prev.filter((item) => item.compose_id !== initial.compose_id));
        freshAutoCreatedIdRef.current = null;
      } catch {
        // Leaving an untouched auto-created reply/forward draft should never trap the user.
      }
      return true;
    }
    exitInFlight.current = true;
    setExitBusy(true);
    setGeneralError(null);
    const deadline = Date.now() + LEAVE_SAVE_TIMEOUT_MS;
    const waitForSave = async (save: Promise<unknown>) => {
      if (await waitForSaveAcknowledgement(save, deadline - Date.now())) return true;
      if (mountedRef.current) {
        const latest = latestDraftRef.current;
        const backedUp = writeDraftBackup({
          compose_id: sessionRef.current?.compose_id || PENDING_BACKUP_ID,
          saved_at: new Date().toISOString(),
          to: latest.recipients.to,
          cc: latest.recipients.cc,
          bcc: latest.recipients.bcc,
          subject: latest.subject,
          html_body: sanitizeEmailHtml(latest.htmlBody),
        });
        setGeneralError(backedUp
          ? "保存暂未响应，已保留本机恢复副本。请稍后重试返回。"
          : "保存暂未响应，请保持当前页面并稍后重试返回。");
      }
      return false;
    };
    try {
      // Reuse the current single-flight save before flushing any newer edits. A return must
      // never race autosave with an obsolete expected_version, or navigate on an error receipt.
      if (saveSettled.current && !await waitForSave(saveSettled.current)) return false;
      if (!mountedRef.current) return false;
      if (conflictLock.current || saveRetryPending.current) {
        setGeneralError("草稿尚未保存完成。请处理保存提示后再次返回，当前内容仍在编辑器中。");
        return false;
      }
      const latest = latestDraftRef.current;
      const current = sessionRef.current;
      if (current && pendingSince.current !== null) {
        const saved = await waitForSave(pushSave(current, {
          to: latest.recipients.to,
          cc: latest.recipients.cc,
          bcc: latest.recipients.bcc,
          subject: latest.subject,
          html_body: sanitizeEmailHtml(latest.htmlBody),
        }, editSeq.current));
        if (!saved) return false;
      }
      if (!mountedRef.current) return false;
      if (pendingSince.current !== null || conflictLock.current || saveRetryPending.current || saveInFlight.current) {
        setGeneralError("草稿尚未保存完成。请处理保存提示后再次返回，当前内容仍在编辑器中。");
        return false;
      }
      return true;
    } finally {
      exitInFlight.current = false;
      if (mountedRef.current) setExitBusy(false);
    }
  }, [api, composeVersion, pushSave, recipientDrafts, undoCountdown]);

  useEffect(() => {
    onNavigationGuardChange?.(prepareToLeave);
    return () => onNavigationGuardChange?.(null);
  }, [onNavigationGuardChange, prepareToLeave]);

  const handleExit = useCallback(async () => {
    if (onExit && await prepareToLeave()) onExit();
  }, [onExit, prepareToLeave]);

  const handleDiscard = useCallback(async () => {
    if (emailTemplateWorkRef.current) {
      setGeneralError(EMAIL_TEMPLATE_BUSY_MESSAGE);
      return;
    }
    if (!session || !isEditableStatus(session.status) || sendBusy) return;
    clearSaveRetryTimer();
    if (autosaveTimerRef.current !== null) {
      window.clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
    draftSessionTokenRef.current += 1;
    pendingUnmountSaveRef.current = null;
    if (!session.compose_id) {
      // Nothing ever reached the server, so dropping the local text is the whole operation.
      clearDraftBackup(PENDING_BACKUP_ID);
      startLocalDraft({
        mode: session.intent?.mode || "new",
        reply_scope: session.intent?.reply_scope || "sender",
        source: null,
      });
      return;
    }
    try {
      const next = await api.discardHumanCompose(session.compose_id, composeVersion(session));
      freshAutoCreatedIdRef.current = null;
      userTouchedRef.current = false;
      clearRecipientDrafts();
      setRecipientErrors({});
      setGeneralError(null);
      applySession(next);
      writeStoredComposeId(null);
      clearDraftBackup(session.compose_id);
      setDiscardConfirm(false);
    } catch (error: unknown) {
      setGeneralError(errorMessage(error, "放弃邮件失败"));
    }
  }, [api, applySession, clearRecipientDrafts, clearSaveRetryTimer, composeVersion, sendBusy, session, startLocalDraft]);

  const hasUntouchedAutoDraft = useCallback(() => {
    const current = sessionRef.current;
    return Boolean(
      current?.compose_id
      && freshAutoCreatedIdRef.current === current.compose_id
      && !userTouchedRef.current
      && !latestDraftRef.current.dirty
      && isEditableStatus(current.status),
    );
  }, []);

  const handleNewCompose = useCallback(async () => {
    if (emailTemplateWorkRef.current) {
      setGeneralError(EMAIL_TEMPLATE_BUSY_MESSAGE);
      return;
    }
    const editableNow = Boolean(session && isEditableStatus(session.status));
    if (sendBusy || sendInFlight.current || (editableNow && hasPendingRecipient) || attachmentInFlight.current || saveState === "saving" || saveState === "conflict") return;
    if (editableNow && (dirty || saveState === "failed" || hasUntouchedAutoDraft())) {
      const ok = await prepareToLeave();
      if (!ok) return;
    }
    setSendResult(null);
    setProtectedConfirm(false);
    setDraftsOpen(false);
    startLocalDraft({ mode: "new", reply_scope: "sender", source: null }, { mode: "new" });
  }, [dirty, hasPendingRecipient, hasUntouchedAutoDraft, prepareToLeave, saveState, sendBusy, session, startLocalDraft]);

  const handleDraftsToggle = useCallback(async () => {
    if (draftsOpen) {
      setDraftsOpen(false);
      return;
    }
    setDraftsOpen(true);
    setDraftsLoading(true);
    setDraftsError(null);
    try {
      const result = await api.humanComposeSessions(["editing", "failed", "sent_unverified"]);
      setDraftSessions(result.items);
    } catch (error: unknown) {
      setDraftsError(errorMessage(error, "无法读取最近撰写记录"));
    } finally {
      setDraftsLoading(false);
    }
  }, [api, draftsOpen]);

  const loadRecentDrafts = useCallback(async () => {
    try {
      const result = await api.humanComposeSessions(["editing", "failed", "sent_unverified"]);
      setDraftSessions(result.items);
    } catch {
      // non-fatal background poll
    }
  }, [api]);

  useEffect(() => {
    void loadRecentDrafts();
  }, [loadRecentDrafts, session?.status]);

  const handleOpenDraft = useCallback(async (draftId: string) => {
    if (emailTemplateWorkRef.current) {
      setGeneralError(EMAIL_TEMPLATE_BUSY_MESSAGE);
      return;
    }
    if (hasPendingRecipient || saveState === "saving" || saveState === "conflict"
      || attachmentInFlight.current || sendInFlight.current || draftSwitchInFlight.current) {
      setGeneralError("请等待当前操作完成，再切换邮件");
      return;
    }
    if (dirty || saveState === "failed" || hasUntouchedAutoDraft()) {
      const ok = await prepareToLeave();
      if (!ok) return;
    }
    const sourceComposeId = sessionRef.current?.compose_id;
    const sourceEditSeq = editSeq.current;
    const sourceRecipientDraftSequence = recipientDraftSequence.current;
    draftSwitchInFlight.current = true;
    setDraftsLoading(true);
    setDraftsError(null);
    try {
      const next = await api.humanComposeSession(draftId);
      if (!isEditableStatus(next.status) && next.status !== "sent_unverified") {
        throw new Error("这封邮件已无法在这里打开");
      }
      if (!mountedRef.current || sessionRef.current?.compose_id !== sourceComposeId || editSeq.current !== sourceEditSeq
        || recipientDraftSequence.current !== sourceRecipientDraftSequence
        || attachmentInFlight.current || sendInFlight.current) {
        if (mountedRef.current) setDraftsError("当前邮件已变化，请重新选择");
        return;
      }
      clearSaveRetryTimer();
      applySession(next);
      clearRecipientDrafts();
      setSendResult(null);
      setProtectedConfirm(false);
      setDiscardConfirm(false);
      setBackupOffer(null);
      const backup = readDraftBackup(next.compose_id);
      if (backup && backupIsNewer(backup, next)) setBackupOffer(backup);
      else if (backup) clearDraftBackup(next.compose_id);
      setDraftsOpen(false);
    } catch (error: unknown) {
      setDraftsError(errorMessage(error, "无法打开这封草稿"));
    } finally {
      draftSwitchInFlight.current = false;
      setDraftsLoading(false);
    }
  }, [api, applySession, clearRecipientDrafts, clearSaveRetryTimer, dirty, hasPendingRecipient, hasUntouchedAutoDraft, prepareToLeave, saveState]);

  const totalAttachmentBytes = useMemo(() => {
    return session?.attachments.reduce((acc, att) => acc + (att.size || 0), 0) || 0;
  }, [session?.attachments]);
  const matchedProtectedRecipients = useMemo(() => {
    if (protectedRecipientSet.size === 0) return [];
    const seen = new Set<string>();
    const matched: string[] = [];
    for (const raw of [...recipients.to, ...recipients.cc, ...recipients.bcc]) {
      const addr = normalizeRecipient(raw) || raw.trim().toLowerCase();
      if (!addr || seen.has(addr) || !protectedRecipientSet.has(addr)) continue;
      seen.add(addr);
      matched.push(addr);
    }
    return matched;
  }, [protectedRecipientSet, recipients.to, recipients.cc, recipients.bcc]);
  const protectedPreviewText = useMemo(() => {
    if (matchedProtectedRecipients.length === 0) return "";
    const labels = matchedProtectedRecipients.slice(0, 2).map((addr) => pickedContacts[addr]?.name?.trim() || addr);
    return matchedProtectedRecipients.length > 2 ? `${labels.join("、")} 等` : labels.join("、");
  }, [matchedProtectedRecipients, pickedContacts]);
  const hasComposeContent = recipients.to.length > 0 || recipients.cc.length > 0 || recipients.bcc.length > 0
    || hasPendingRecipient || subject.trim().length > 0 || htmlBody.trim().length > 0 || (session?.attachments.length || 0) > 0;

  const isUntouchedAutoDraft = Boolean(
    session?.compose_id
    && freshAutoCreatedIdRef.current === session.compose_id
    && !userTouchedRef.current
    && !dirty
    && !hasPendingRecipient
    && isEditableStatus(session.status)
    && saveState === "saved"
  );

  const visibleDraftSessions = useMemo(() => {
    if (!isUntouchedAutoDraft || !session?.compose_id) return draftSessions;
    return draftSessions.filter((d) => d.compose_id !== session.compose_id);
  }, [draftSessions, isUntouchedAutoDraft, session?.compose_id]);

  const unresolvedDraftAlert = useMemo(() => {
    const hasFailed = visibleDraftSessions.some((d) => d.status === "failed");
    if (hasFailed) return { type: "danger" as const, title: "有发送失败的写信记录待处理", label: "!" };
    const hasUnverified = visibleDraftSessions.some((d) => d.status === "sent_unverified");
    if (hasUnverified) return { type: "warning" as const, title: "有待核验投递结果的写信记录", label: "!" };
    if (visibleDraftSessions.length > 0) return { type: "info" as const, title: `有 ${visibleDraftSessions.length} 篇本地撰写草稿`, label: String(visibleDraftSessions.length) };
    return null;
  }, [visibleDraftSessions]);

  const handleDiscardDraftItem = useCallback(async (event: React.MouseEvent, targetDraft: HumanComposeSession) => {
    event.stopPropagation();
    if (discardingDraftIds.has(targetDraft.compose_id)) return;
    if (session && targetDraft.compose_id === session.compose_id) {
      setDraftsOpen(false);
      if (hasComposeContent) {
        setDiscardConfirm(true);
      } else {
        await handleDiscard();
        setDraftSessions((prev) => prev.filter((item) => item.compose_id !== targetDraft.compose_id));
      }
      return;
    }
    setDiscardingDraftIds((prev) => new Set(prev).add(targetDraft.compose_id));
    try {
      await api.discardHumanCompose(targetDraft.compose_id, targetDraft.version);
      clearDraftBackup(targetDraft.compose_id);
      setDraftSessions((prev) => prev.filter((item) => item.compose_id !== targetDraft.compose_id));
    } catch (error: unknown) {
      setDraftsError(errorMessage(error, "放弃草稿失败"));
    } finally {
      setDiscardingDraftIds((prev) => {
        const next = new Set(prev);
        next.delete(targetDraft.compose_id);
        return next;
      });
    }
  }, [api, discardingDraftIds, handleDiscard, hasComposeContent, session?.compose_id]);

  useEffect(() => {
    if (!snippetsOpen && !shortcutsOpen && !draftsOpen && !linkPopoverOpen && !emailTemplatesOpen) return undefined;
    const handleOutsideClick = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (
        linkPopoverOpen &&
        linkPopoverRef.current &&
        !linkPopoverRef.current.contains(target)
      ) {
        closeLinkPopover();
      }
      if (
        draftsOpen &&
        draftsMenuRef.current &&
        !draftsMenuRef.current.contains(target)
      ) {
        setDraftsOpen(false);
      }
      if (
        snippetsOpen &&
        snippetsPanelRef.current &&
        !snippetsPanelRef.current.contains(target) &&
        snippetsBtnRef.current &&
        !snippetsBtnRef.current.contains(target)
      ) {
        setSnippetsOpen(false);
      }
      if (
        emailTemplatesOpen &&
        emailTemplatePanelRef.current &&
        !emailTemplatePanelRef.current.contains(target) &&
        emailTemplateButtonRef.current &&
        !emailTemplateButtonRef.current.contains(target)
      ) {
        closeEmailTemplates();
      }
      if (
        shortcutsOpen &&
        shortcutsPanelRef.current &&
        !shortcutsPanelRef.current.contains(target) &&
        !(shortcutsBtnRef.current && shortcutsBtnRef.current.contains(target))
      ) {
        setShortcutsOpen(false);
      }
      if (
        subjectTagsOpen &&
        subjectTagsRef.current &&
        !subjectTagsRef.current.contains(target)
      ) {
        setSubjectTagsOpen(false);
      }
      if (
        moreFormatsOpen &&
        moreFormatsRef.current &&
        !moreFormatsRef.current.contains(target)
      ) {
        setMoreFormatsOpen(false);
      }
    };
    document.addEventListener("mousedown", handleOutsideClick);
    return () => {
      document.removeEventListener("mousedown", handleOutsideClick);
    };
  }, [closeEmailTemplates, closeLinkPopover, draftsOpen, emailTemplatesOpen, linkPopoverOpen, moreFormatsOpen, shortcutsOpen, snippetsOpen, subjectTagsOpen]);

  const handleFormKeyDown = useCallback((event: React.KeyboardEvent) => {
    if (undoCountdown !== null) {
      if (event.key === "Escape" || event.key === "z" || event.key === "Z") {
        event.preventDefault();
        handleUndoSend();
        return;
      }
    }
    if (event.key === "Escape") {
      if (attachmentGuardOpen) {
        event.preventDefault();
        setAttachmentGuardOpen(false);
        return;
      }
      if (discardConfirm) {
        event.preventDefault();
        setDiscardConfirm(false);
        return;
      }
      if (protectedConfirm) {
        event.preventDefault();
        setProtectedConfirm(false);
        return;
      }
      if (linkPopoverOpen) {
        event.preventDefault();
        closeLinkPopover();
        requestAnimationFrame(() => editorRef.current?.focus());
        return;
      }
      if (draftsOpen) {
        event.preventDefault();
        setDraftsOpen(false);
        requestAnimationFrame(() => draftsBtnRef.current?.focus());
        return;
      }
      if (snippetsOpen) {
        event.preventDefault();
        setSnippetsOpen(false);
        requestAnimationFrame(() => snippetsBtnRef.current?.focus());
        return;
      }
      if (emailTemplatesOpen) {
        event.preventDefault();
        closeEmailTemplates();
        return;
      }
      if (shortcutsOpen) {
        event.preventDefault();
        setShortcutsOpen(false);
        requestAnimationFrame(() => (shortcutsBtnRef.current || moreFormatsBtnRef.current)?.focus());
        return;
      }
      if (subjectTagsOpen) {
        event.preventDefault();
        setSubjectTagsOpen(false);
        requestAnimationFrame(() => subjectTagsBtnRef.current?.focus());
        return;
      }
      if (moreFormatsOpen) {
        event.preventDefault();
        setMoreFormatsOpen(false);
        requestAnimationFrame(() => moreFormatsBtnRef.current?.focus());
        return;
      }
      if (slashMenuOpen) {
        event.preventDefault();
        setSlashMenuOpen(false);
        return;
      }
      if (trackFormOpen) {
        event.preventDefault();
        setTrackFormOpen(false);
        return;
      }
      if (zenMode) {
        event.preventDefault();
        setZenMode(false);
        return;
      }
    }
    if ((event.metaKey || event.ctrlKey) && event.shiftKey && (event.key === "f" || event.key === "F")) {
      event.preventDefault();
      setZenMode((prev) => !prev);
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      if (emailTemplatesOpen) {
        event.stopPropagation();
        setEmailTemplateMessage(emailTemplatePreviewRef.current
          ? "请先应用预览，或取消预览并关闭面板，再发送邮件。"
          : "请先关闭模板面板，再发送邮件。");
        return;
      }
      if (!editable || attachmentBusy || sendBusy || sendPreparingRef.current || conflictLock.current) {
        return;
      }
      if (pendingRecipients.hasInvalid || effectiveCrossFieldDuplicates.length > 0 || !readyToSend) {
        if (effectiveRecipients.to.length === 0 || pendingRecipients.hasInvalid || effectiveCrossFieldDuplicates.length > 0) {
          formRef.current?.querySelector<HTMLInputElement>('input[aria-label="收件人"]')?.focus();
        } else if (!subject.trim()) {
          formRef.current?.querySelector<HTMLInputElement>("#compose-subject")?.focus();
        } else {
          editorRef.current?.focus();
        }
        return;
      }
      void handleSend();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && (event.key === "s" || event.key === "S")) {
      event.preventDefault();
      if (editable && dirty && session && isEditableStatus(session.status) && !sendBusy && !attachmentBusy && !conflictLock.current) {
        const payload = {
          to: recipients.to,
          cc: recipients.cc,
          bcc: recipients.bcc,
          subject,
          html_body: sanitizeEmailHtml(htmlBody),
        };
        void pushSave(session, payload, editSeq.current);
      }
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key === "/") {
      event.preventDefault();
      setShortcutsOpen((prev) => !prev);
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.shiftKey && (event.key === "d" || event.key === "D")) {
      event.preventDefault();
      if (editable) {
        insertTodayDate();
      }
      return;
    }
    if ((event.metaKey || event.ctrlKey) && (event.key === "k" || event.key === "K")) {
      event.preventDefault();
      if (editable) {
        openLinkPopover();
      }
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.shiftKey && (event.key === "x" || event.key === "X")) {
      event.preventDefault();
      if (editable) {
        runEditorCommand("strikeThrough");
      }
      return;
    }
  }, [
    attachmentBusy,
    attachmentGuardOpen,
    dirty,
    discardConfirm,
    editable,
    effectiveCrossFieldDuplicates.length,
    effectiveRecipients.to.length,
    emailTemplatesOpen,
    handleSend,
    handleUndoSend,
    htmlBody,
    insertTodayDate,
    linkPopoverOpen,
    moreFormatsOpen,
    openLinkPopover,
    pendingRecipients.hasInvalid,
    protectedConfirm,
    pushSave,
    recipients,
    runEditorCommand,
    sendBusy,
    session,
    shortcutsOpen,
    slashMenuOpen,
    snippetsOpen,
    subject,
    subjectTagsOpen,
    trackFormOpen,
    undoCountdown,
    zenMode,
    closeEmailTemplates,
  ]);

  if (loading) {
    return <section className="compose-shell" data-testid="human-compose-view"><div className="compose-loading">正在打开写邮件…</div></section>;
  }

  if (!session) {
    return (
      <section className="compose-shell" data-testid="human-compose-view">
        <div className="compose-empty-error">{generalError || "无法打开写邮件"}</div>
      </section>
    );
  }

  const locked = sendBusy || sendPreparing || exitBusy || emailTemplateBusy || undoCountdown !== null || session.status === "sending";
  const isFailedSession = session.status === "failed";
  const activeSendAttempt = sendResult && sendResult.compose_id === session.compose_id ? sendResult.attempt : null;
  const sendFailureReason = formatSendFailureReason(activeSendAttempt, session.last_error_code);
  const statusClass = session.status === "sent_verified"
    ? "sent"
    : session.status === "sent_unverified"
      ? "unverified"
      : saveState === "saving"
        ? "saving"
        : saveState === "failed" || saveState === "conflict" || (isFailedSession && !dirty)
          ? "error"
          : saveState === "saved"
            ? "saved"
            : "";
  const statusText = session.status === "sent_verified"
    ? "已发送"
    : session.status === "sent_unverified"
      ? "邮件可能已经发送，请勿重复发送"
      : session.status === "discarded"
        ? "已放弃"
        : sendPreparing
          ? "正在保存并准备发送…"
          : sendBusy || session.status === "sending"
            ? "正在发送…"
            : saveState === "saving"
              ? "正在保存…"
              : isFailedSession && !dirty && saveState !== "failed" && saveState !== "conflict"
                ? "发送失败"
                : isUntouchedAutoDraft
                  ? "草稿已就绪（编辑后自动保存）"
                  : saveState === "saved"
                    ? `已保存于 ${formatTime(session.updated_at)}`
                    : saveError || (dirty ? "尚未保存 · 正在自动保存" : "尚未保存 · 开始输入后自动保存");
  const intent = session.intent || { mode: "new" as const, reply_scope: "sender" as const, source: null };
  const modeLabel = intent.mode === "reply" ? "回复邮件" : intent.mode === "forward" ? "转发邮件" : "新邮件";
  const modeHint = intent.mode === "reply"
    ? "默认仅回复发件人；需要其他参与人时，可明确选择回复全部。"
    : intent.mode === "forward"
      ? "转发对象由你明确选择，原邮件参与人不会静默带入。"
      : "这是你的直接写作空间，保存后由你点击发送。";
  const replyTarget = sendResult?.reply_target ?? null;
  const replyPendingCount = Number.isSafeInteger(replyTarget?.related_pending_count) ? Number(replyTarget?.related_pending_count) : null;
  const replySourceEmailId = Number.isSafeInteger(replyTarget?.email_id) && Number(replyTarget?.email_id) > 0
    ? Number(replyTarget?.email_id)
    : Number.isSafeInteger(launch?.sourceEmailId) && Number(launch?.sourceEmailId) > 0
      ? launch?.sourceEmailId
      : undefined;
  const selectedEmailTemplate = emailTemplateOptions.find((template) => template.id === selectedEmailTemplateId) || null;
  const readiness = [
    { id: "recipients", label: "收件人", complete: effectiveRecipients.to.length > 0 && !pendingRecipients.hasInvalid && effectiveCrossFieldDuplicates.length === 0, target: 'input[aria-label="收件人"]' },
    { id: "subject", label: "主题", complete: subject.trim().length > 0, target: "#compose-subject" },
    { id: "body", label: "正文", complete: textStats.words > 0, target: ".compose-editor" },
  ];
  const incompleteFields = readiness.filter((item) => !item.complete);
  const readyToSend = incompleteFields.length === 0;
  const sendHint = emailTemplateBusy
    ? "模板处理中，请等待完成或取消预览后再发送"
    : sendPreparing
      ? "正在保存最新修改并准备发送…"
      : undoCountdown !== null
        ? "准备发送中；取消发送后可继续修改"
        : pendingRecipients.hasInvalid
          ? "收件人地址格式不正确，请修正后再发送"
          : effectiveCrossFieldDuplicates.length > 0
            ? "请先合并重复收件人"
            : !readyToSend
              ? `待补充：${incompleteFields.map((item) => item.label).join("、")}`
              : saveState === "conflict"
                ? "请先处理草稿版本冲突"
                : attachmentBusy
                  ? "附件处理完成后即可发送"
                  : saveState === "failed"
                    ? "上次保存未完成 · 点击发送将自动重试保存并发送"
                    : dirty || saveState === "saving" || pendingRecipients.hasValid
                      ? "已就绪 · 点击发送将自动保存最新修改"
                      : isFailedSession
                        ? "上次发送失败 · 可检查内容后重新点击发送"
                        : undoBufferMs > 0
                          ? `已就绪 · 点击发送后 ${Math.ceil(undoBufferMs / 1000)} 秒内可取消发送`
                          : "已就绪 · 核对后即可发送";

  return (
    <section
      className={`compose-shell ${zenMode ? "compose-view--zen" : ""} ${intent.mode !== "new" ? "compose-shell--contextual" : ""} compose-shell--mode-${intent.mode}`}
      data-testid="human-compose-view"
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {isDraggingOver && (
        <div className="compose-dropzone-overlay" data-testid="compose-dropzone">
          <div className="compose-dropzone-overlay__icon" aria-hidden="true">
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
            </svg>
          </div>
          <strong className="compose-dropzone-overlay__text">释放鼠标添加附件</strong>
          <span className="compose-dropzone-overlay__sub">支持拖拽多个文件或图片</span>
        </div>
      )}
      <PageHeaderPortal
        className="compose-shell__header"
        leading={
          <div className="compose-header-left">
            <div className="compose-header-title-row">
              {onExit && (
                <button
                  className="btn btn-ghost btn-sm compose-exit-btn compose-exit-btn--left"
                  type="button"
                  onClick={() => void handleExit()}
                  disabled={locked || attachmentBusy}
                  aria-busy={exitBusy}
                  aria-label={isEditableStatus(session.status) && (dirty || saveState === "saving") ? "保存并返回" : "返回"}
                  title="保存当前修改后返回上一视图"
                  data-testid="compose-exit"
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
                    <path d="m15 18-6-6 6-6" />
                  </svg>
                  <span>{exitBusy ? "保存中…" : dirty || saveState === "saving" ? "保存并返回" : "返回"}</span>
                </button>
              )}
              <span className={`compose-mode-badge compose-mode-badge--${intent.mode}`} aria-hidden="true">
                {intent.mode === "reply" ? <UiIcon name="reply" size={13} /> : intent.mode === "forward" ? <UiIcon name="forward" size={13} /> : <UiIcon name="pen" size={13} />}
              </span>
              <h1 className="compose-shell__title ui-header-title">{modeLabel}</h1>
            </div>
          </div>
        }
        trailing={
          <div className="compose-header-right">
          <div
            ref={draftsMenuRef}
            className="compose-drafts-menu"
            onKeyDown={(event) => {
              if (event.key === "Escape" && draftsOpen) {
                event.preventDefault();
                event.stopPropagation();
                setDraftsOpen(false);
                requestAnimationFrame(() => draftsBtnRef.current?.focus());
                return;
              }
              if (event.key === "Tab" && draftsOpen) {
                trapFocusInContainer(draftsPopoverRef.current, event);
              }
            }}
          >
            <button
              ref={draftsBtnRef}
              className="btn btn-secondary btn-sm compose-recent-btn"
              type="button"
              onClick={() => void handleDraftsToggle()}
              aria-haspopup="dialog"
              aria-expanded={draftsOpen}
              aria-controls="compose-recent-drafts"
              disabled={locked}
              title="本地未发撰写记录（草稿 · 待核验 · 失败）"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
                <path d="M12 20h9" />
                <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
              </svg>
              <span>最近撰写</span>
              {unresolvedDraftAlert && (
                <span
                  className={`compose-recent-badge compose-recent-badge--${unresolvedDraftAlert.type}`}
                  title={unresolvedDraftAlert.title}
                  aria-label={unresolvedDraftAlert.title}
                >
                  {unresolvedDraftAlert.label}
                </span>
              )}
            </button>
            {draftsOpen && (
              <div ref={draftsPopoverRef} tabIndex={-1} className="compose-drafts-popover" id="compose-recent-drafts" role="dialog" aria-label="本地未发撰写记录">
                <div className="compose-drafts-popover__header">
                  <div className="compose-drafts-popover__title-row">
                    <div className="compose-drafts-popover__title">
                      <strong>本地撰写记录</strong>
                      <span className="compose-drafts-popover__count">({visibleDraftSessions.length})</span>
                    </div>
                    <span className="compose-drafts-popover__distinct-badge">我的撰写</span>
                  </div>
                  <p className="compose-drafts-popover__notice">
                    继续编辑你写过的邮件。<strong>Agent 起草的邮件可在「草稿箱」中审阅。</strong>
                  </p>
                </div>
                {draftsLoading ? (
                  <div className="compose-drafts-popover__loading">
                    <div className="compose-drafts-popover__spinner" aria-hidden="true" />
                    <span>正在读取撰写记录…</span>
                  </div>
                ) : draftsError ? (
                  <div className="compose-drafts-popover__error" role="alert">{draftsError}</div>
                ) : visibleDraftSessions.length === 0 ? (
                  <div className="compose-drafts-popover__empty">
                    <p>暂无未发出的本地撰写草稿</p>
                    <span>在此直接撰写、回复或转发的草稿将保存在此</span>
                  </div>
                ) : (
                  <div className="compose-drafts-popover__list">
                    {visibleDraftSessions.map((draft) => {
                      const isCurrent = session ? draft.compose_id === session.compose_id : false;
                      const mode = draft.intent?.mode || "new";
                      const isDiscarding = discardingDraftIds.has(draft.compose_id);
                      return (
                        <div
                          className={`compose-drafts-popover__row ${isCurrent ? "compose-drafts-popover__row--current" : ""}`}
                          key={draft.compose_id}
                        >
                          <button
                            className="compose-drafts-popover__item"
                            type="button"
                            onClick={() => void handleOpenDraft(draft.compose_id)}
                            aria-current={isCurrent ? "true" : undefined}
                            disabled={isDiscarding}
                            title={`打开撰写记录：${draft.subject || "（无主题）"}`}
                          >
                            <div className="compose-drafts-popover__item-header">
                              <span className={`compose-draft-badge compose-draft-badge--mode-${mode}`}>
                                {mode === "reply" ? <><UiIcon name="reply" size={11} /> 回复</> : mode === "forward" ? <><UiIcon name="forward" size={11} /> 转发</> : <><UiIcon name="pen" size={11} /> 新写</>}
                              </span>
                              {draft.status === "sent_unverified" && (
                                <span className="compose-draft-badge compose-draft-badge--unverified">待核验</span>
                              )}
                              {draft.status === "failed" && (
                                <span className="compose-draft-badge compose-draft-badge--failed">发送失败</span>
                              )}
                              <strong className="compose-drafts-popover__subject">
                                {draft.status === "sent_unverified" ? "待核验 · " : ""}{draft.subject || "（无主题）"}
                              </strong>
                            </div>
                            <div className="compose-drafts-popover__item-meta">
                              <span className="compose-drafts-popover__recipient">
                                {draft.to && draft.to.length > 0 ? draft.to[0] : "未填写收件人"}
                              </span>
                              <span className="compose-drafts-popover__dot">·</span>
                              <span className="compose-drafts-popover__time">
                                {formatDraftTime(draft.updated_at)}
                              </span>
                              {isCurrent && (
                                <span className="compose-drafts-popover__current-tag">当前编辑中</span>
                              )}
                            </div>
                          </button>
                          {draft.status !== "sent_unverified" && (
                            <button
                              className="compose-drafts-popover__discard-btn"
                              type="button"
                              onClick={(e) => void handleDiscardDraftItem(e, draft)}
                              disabled={isDiscarding || locked}
                              title={isCurrent ? "放弃当前编辑内容" : "放弃并清理此草稿"}
                              aria-label={`放弃草稿：${draft.subject || "无主题"}`}
                            >
                              {isDiscarding ? (
                                <div className="compose-drafts-popover__mini-spinner" aria-hidden="true" />
                              ) : (
                                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                  <path d="M3 6h18m-2 0v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6m3 0V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
                                </svg>
                              )}
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
          <button className="btn btn-secondary btn-sm" type="button" data-testid="compose-new" onClick={() => void handleNewCompose()} disabled={locked || hasPendingRecipient || saveState === "saving" || saveState === "conflict" || attachmentBusy} title={hasPendingRecipient ? "请先确认收件人地址" : dirty ? "保存当前草稿并新建邮件" : "新建邮件"}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
              <line x1="12" y1="5" x2="12" y2="19" />
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
            <span>新建邮件</span>
          </button>
          </div>
        }
      />

      <form
        ref={formRef}
        className={`compose-form ${session.status === "sent_verified" ? "compose-form--sent" : ""}`}
        onSubmit={(event) => { event.preventDefault(); void handleSend(); }}
        onKeyDown={handleFormKeyDown}
      >
        <div className="compose-form__inner archetype-canvas" data-canvas-size="lg">
          {saveState === "conflict" && (
            <div className="compose-conflict" role="alert">
              <span>{saveError || "服务端草稿版本已变化，本地改动还没保存"}</span>
              <div className="compose-conflict__actions">
                <button className="btn btn-secondary btn-sm" type="button" onClick={resolveConflictKeepingLocal}>保留本地内容</button>
                <button className="btn btn-primary btn-sm" type="button" onClick={() => void resolveConflictWithServer()}>载入服务端版本</button>
              </div>
            </div>
          )}

          {backupOffer && (
            <div className="compose-conflict compose-conflict--backup" role="status" data-testid="compose-backup-offer">
              <span>本机保留了一份未保存的内容（{formatTime(backupOffer.saved_at)}），可以恢复到编辑器。</span>
              <div className="compose-conflict__actions">
                <button className="btn btn-secondary btn-sm" type="button" onClick={restoreDraftBackup}>恢复这份内容</button>
                <button className="btn btn-ghost btn-sm" type="button" onClick={dismissDraftBackup}>丢弃</button>
              </div>
            </div>
          )}

          {generalError && <div className="compose-status compose-status--error" role="alert">{generalError}</div>}
          {attachmentBusy && <div className="compose-status" role="status">正在处理附件…</div>}

          {(sendBusy || session.status === "sending") && (
            <div className="compose-sent-banner compose-sent-banner--sending" role="status">
              <div className="compose-sent-banner__main">
                <div className="compose-sent-banner__spinner" aria-hidden="true" />
                <div className="compose-sent-banner__content">
                  <strong className="compose-sent-banner__title">
                    {sendBusy && sendActivity === "verify" ? "正在核验投递结果…" : sendBusy && sendActivity === "refresh" ? "正在读取发送状态…" : "正在发送邮件…"}
                  </strong>
                  <p className="compose-sent-banner__desc">
                    {sendBusy && sendActivity === "verify"
                      ? "仅核验原投递记录，不会再次发送。"
                      : session.status === "sending"
                        ? "发送请求正在处理中。可刷新原发送记录，确认完成后继续操作。"
                        : "正在投递至 Coremail 服务器，请稍候"}
                  </p>
                </div>
              </div>
              {session.status === "sending" && (
                <div className="compose-sent-banner__actions">
                  <button className="btn btn-secondary btn-sm" type="button" onClick={() => void handleRefreshDelivery()} disabled={sendBusy}>
                    刷新发送状态
                  </button>
                </div>
              )}
            </div>
          )}

          {session.status === "sent_verified" && (
            <>
              <div className="compose-sent-banner compose-sent-banner--verified" role="alert">
                <div className="compose-sent-banner__main">
                  <div className="compose-sent-banner__icon" aria-hidden="true">
                    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round">
                      <polyline points="20 6 9 17 4 12" />
                    </svg>
                  </div>
                  <div className="compose-sent-banner__content">
                    <div className="compose-sent-banner__header">
                      <strong className="compose-sent-banner__title">邮件已成功发送</strong>
                      <span className="compose-sent-banner__pill">核验通过</span>
                    </div>
                    <p className="compose-sent-banner__desc">已投递至邮件服务器，可在已发送邮件中查看。</p>
                    {intent.mode === "reply" && (
                      <p className="compose-sent-banner__desc">
                        {replyPendingCount !== null && replyPendingCount > 0
                          ? `回复成功不代表关联待办已完成；该来源还有 ${replyPendingCount} 项待办未关闭。`
                          : "回复成功不代表关联待办已完成；未完成工作仍留在待办中。"}
                      </p>
                    )}
                    {trackResult && (
                      <p className="compose-sent-banner__desc">
                        {trackResult.hasThreadBinding
                          ? trackResult.mode === "updated"
                            ? "已更新「今日 → 等待中」的跟进计划，对方新回信或到跟进日将自动提醒。"
                            : "已加入「今日 → 等待中」，对方回信或到跟进日将自动提醒。"
                          : "已加入「今日 → 等待中」，将在跟进日提醒（待发件会话索引同步后再自动感知回信）。"}
                      </p>
                    )}
                  </div>
                </div>
                <div className="compose-sent-banner__actions">
                  {!trackResult && (
                    <button
                      className="btn btn-secondary btn-sm"
                      type="button"
                      onClick={() => {
                        setTrackError(null);
                        const nextOpen = !trackFormOpen;
                        setTrackFormOpen(nextOpen);
                        if (nextOpen) {
                          const sentMid = session.sent_api_mid;
                          const matchFn = api.situationMatch ?? (api.createSituation ? undefined : defaultApi.situationMatch);
                          void (async () => {
                            const resolvedMail = sentMid && api.emailByMid
                              ? await api.emailByMid(sentMid).catch(() => null)
                              : null;
                            let fallbackThreadId: string | null = resolvedMail?.thread_id || null;
                            if (!fallbackThreadId && replySourceEmailId) {
                              try {
                                const res = await fetch(`/api/emails/${replySourceEmailId}`, { credentials: "same-origin" });
                                if (res.ok) {
                                  const body = (await res.json()) as { email?: { thread_id?: string | null } };
                                  fallbackThreadId = body?.email?.thread_id || null;
                                }
                              } catch {
                                // Best-effort thread lookup fallback
                              }
                            }
                            if (matchFn) {
                              const emailIds = Array.from(new Set([
                                ...(resolvedMail?.id ? [resolvedMail.id] : []),
                                ...(replySourceEmailId ? [replySourceEmailId] : []),
                              ]));
                              const threadIds = fallbackThreadId ? [fallbackThreadId] : [];
                              if (emailIds.length > 0 || threadIds.length > 0) {
                                const res = await matchFn({ emailIds, threadIds }).catch(() => null);
                                setTrackMatchedSituation(res?.situation ?? null);
                              }
                            }
                          })();
                        }
                      }}
                    >
                      跟踪对方回复
                    </button>
                  )}
                  {trackResult && onOpenWaiting && (
                    <button className="btn btn-secondary btn-sm" type="button" onClick={onOpenWaiting}>
                      查看等待中
                    </button>
                  )}
                  {intent.mode === "reply" && onOpenActions && (
                    <button className="btn btn-secondary btn-sm" type="button" onClick={() => onOpenActions(replySourceEmailId)}>查看待办</button>
                  )}
                  {session.sent_api_mid && onViewSent && (
                    <button className="btn btn-primary btn-sm compose-banner-btn--primary" type="button" onClick={() => onViewSent(session)}>
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
                        <path d="M22 2L11 13" />
                        <polygon points="22 2 15 22 11 13 2 9 22 2" />
                      </svg>
                      <span>查看已发送</span>
                    </button>
                  )}
                  <button className="btn btn-secondary btn-sm compose-banner-btn--secondary" type="button" onClick={handleNewCompose}>
                    写新邮件
                  </button>
                </div>
              </div>

              {trackFormOpen && !trackResult && (
                <div className="compose-track-drawer">
                  {trackError && (
                    <p className="track-progress-form__error" role="alert">
                      {trackError}
                    </p>
                  )}
                  <TrackProgressForm
                    defaultTitle={subject || session.subject || ""}
                    defaultWaitingOn={(session.to && session.to[0]) || recipients.to[0] || ""}
                    emailIds={replySourceEmailId ? [replySourceEmailId] : []}
                    existingSituation={trackMatchedSituation}
                    submitting={trackSubmitting}
                    onCancel={() => setTrackFormOpen(false)}
                    onSubmit={async (payload: TrackProgressPayload) => {
                      setTrackSubmitting(true);
                      setTrackError(null);
                      try {
                        const sentMid = session.sent_api_mid;
                        const resolvedMail = sentMid && api.emailByMid
                          ? await api.emailByMid(sentMid).catch(() => null)
                          : null;
                        let fallbackThreadId: string | null = resolvedMail?.thread_id || null;
                        if (!fallbackThreadId && replySourceEmailId) {
                          try {
                            const res = await fetch(`/api/emails/${replySourceEmailId}`, { credentials: "same-origin" });
                            if (res.ok) {
                              const body = (await res.json()) as { email?: { thread_id?: string | null } };
                              fallbackThreadId = body?.email?.thread_id || null;
                            }
                          } catch {
                            // Best-effort thread lookup fallback
                          }
                        }
                        const emailIds = Array.from(
                          new Set([
                            ...(resolvedMail?.id ? [resolvedMail.id] : []),
                            ...(replySourceEmailId ? [replySourceEmailId] : []),
                            ...payload.email_ids,
                          ]),
                        );
                        const threadIds = Array.from(
                          new Set([
                            ...(fallbackThreadId ? [fallbackThreadId] : []),
                            ...payload.thread_ids,
                          ]),
                        );
                        const effectiveApi: TrackProgressApiSubset = {
                          createSituation: api.createSituation || defaultApi.createSituation,
                          updateSituation: api.updateSituation || defaultApi.updateSituation,
                          reviewSituation: api.reviewSituation || defaultApi.reviewSituation,
                          attachSituationEmail: api.attachSituationEmail || defaultApi.attachSituationEmail,
                          attachSituationThread: api.attachSituationThread || defaultApi.attachSituationThread,
                          situationMatch: api.situationMatch ?? (api.createSituation ? undefined : defaultApi.situationMatch),
                        };
                        const outcome = await upsertWaitingSituation(
                          effectiveApi,
                          { ...payload, email_ids: emailIds, thread_ids: threadIds },
                          {
                            reason: "Tracked after sending mail",
                            matchedSituation: trackMatchedSituation,
                          },
                        );
                        setTrackResult({ mode: outcome.mode, hasThreadBinding: outcome.hasThreadBinding });
                        setTrackFormOpen(false);
                        onTrackCreated?.();
                      } catch (err) {
                        setTrackError(err instanceof Error ? err.message : "保存跟踪失败，请重试");
                      } finally {
                        setTrackSubmitting(false);
                      }
                    }}
                  />
                </div>
              )}
            </>
          )}

          {session.status === "sent_unverified" && (
            <div className="compose-sent-banner compose-sent-banner--unverified" role="alert">
              <div className="compose-sent-banner__main">
                <div className="compose-sent-banner__icon" aria-hidden="true">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="12" cy="12" r="10" />
                    <line x1="12" y1="8" x2="12" y2="12" />
                    <line x1="12" y1="16" x2="12.01" y2="16" />
                  </svg>
                </div>
                <div className="compose-sent-banner__content">
                  <strong className="compose-sent-banner__title">邮件可能已发送，等待确认</strong>
                  <p className="compose-sent-banner__desc">服务器已接收请求，但最终投递尚未回读确认，请勿重复发送</p>
                </div>
              </div>
              <div className="compose-sent-banner__actions">
                <button className="btn btn-secondary btn-sm" type="button" onClick={() => void handleVerify()} disabled={locked}>
                  重新核验
                </button>
                {session.sent_api_mid && onViewSent && (
                  <button className="btn btn-secondary btn-sm" type="button" onClick={() => onViewSent(session)} disabled={locked}>
                    查看已发送
                  </button>
                )}
              </div>
            </div>
          )}

          {isFailedSession && !sendBusy && !sendPreparing && (
            <div className="compose-sent-banner compose-sent-banner--failed" role="alert" data-testid="compose-failed-banner">
              <div className="compose-sent-banner__main">
                <div className="compose-sent-banner__icon" aria-hidden="true">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="12" cy="12" r="10" />
                    <line x1="12" y1="8" x2="12" y2="12" />
                    <line x1="12" y1="16" x2="12.01" y2="16" />
                  </svg>
                </div>
                <div className="compose-sent-banner__content">
                  <strong className="compose-sent-banner__title">发送失败</strong>
                  <p className="compose-sent-banner__desc">发送失败：{sendFailureReason}。服务器未接收此次发送，可检查内容后重新点击发送。</p>
                </div>
              </div>
            </div>
          )}

          <div className="compose-fields">
            {/* To Row */}
            <div className="compose-field compose-field--to">
              <span className="compose-field__label">{RECIPIENT_FIELD_LABELS.to}</span>
              <div className="compose-field__control">
                <RecipientPicker
                  field="to"
                  label={RECIPIENT_FIELD_LABELS.to}
                  values={recipients.to}
                  existingRecipients={recipients}
                  contactLabels={pickedContacts}
                  protectedRecipients={protectedRecipientSet}
                  disabled={!editable}
                  api={api}
                  onChange={(values) => updateRecipientList("to", values)}
                  onSelectCandidate={rememberContact}
                  onError={(message) => handleRecipientError("to", message)}
                  onDraftChange={(value) => updateRecipientDraft("to", value)}
                  resetKey={recipientResetKey}
                  renderActions={
                    <div className="compose-recipient-toggles">
                      {!isCcVisible && (
                        <button
                          type="button"
                          className="compose-toggle-btn"
                          onClick={() => setShowCc(true)}
                          disabled={!editable}
                          title="展开抄送"
                        >
                          + 抄送
                        </button>
                      )}
                      {!isBccVisible && (
                        <button
                          type="button"
                          className="compose-toggle-btn"
                          onClick={() => setShowBcc(true)}
                          disabled={!editable}
                          title="展开密送"
                        >
                          + 密送
                        </button>
                      )}
                    </div>
                  }
                />
                {recipientErrors.to && <span className="compose-field__error">{recipientErrors.to}</span>}
              </div>
            </div>

            {/* Collapsible Cc Row */}
            {isCcVisible && (
              <div className="compose-field compose-field--collapsible">
                <span className="compose-field__label">{RECIPIENT_FIELD_LABELS.cc}</span>
                <div className="compose-field__control">
                  <RecipientPicker
                    field="cc"
                    label={RECIPIENT_FIELD_LABELS.cc}
                    values={recipients.cc}
                    existingRecipients={recipients}
                    contactLabels={pickedContacts}
                    protectedRecipients={protectedRecipientSet}
                    disabled={!editable}
                    api={api}
                    onChange={(values) => updateRecipientList("cc", values)}
                    onSelectCandidate={rememberContact}
                    onError={(message) => handleRecipientError("cc", message)}
                    onDraftChange={(value) => updateRecipientDraft("cc", value)}
                    resetKey={recipientResetKey}
                    renderActions={
                      recipients.cc.length === 0 ? (
                        <button
                          type="button"
                          className="compose-field__collapse-btn"
                          onClick={() => setShowCc(false)}
                          title="收起抄送"
                          aria-label="收起抄送"
                        >
                          ×
                        </button>
                      ) : undefined
                    }
                  />
                  {recipientErrors.cc && <span className="compose-field__error">{recipientErrors.cc}</span>}
                </div>
              </div>
            )}

            {/* Collapsible Bcc Row */}
            {isBccVisible && (
              <div className="compose-field compose-field--collapsible">
                <span className="compose-field__label">{RECIPIENT_FIELD_LABELS.bcc}</span>
                <div className="compose-field__control">
                  <RecipientPicker
                    field="bcc"
                    label={RECIPIENT_FIELD_LABELS.bcc}
                    values={recipients.bcc}
                    existingRecipients={recipients}
                    contactLabels={pickedContacts}
                    protectedRecipients={protectedRecipientSet}
                    disabled={!editable}
                    api={api}
                    onChange={(values) => updateRecipientList("bcc", values)}
                    onSelectCandidate={rememberContact}
                    onError={(message) => handleRecipientError("bcc", message)}
                    onDraftChange={(value) => updateRecipientDraft("bcc", value)}
                    resetKey={recipientResetKey}
                    renderActions={
                      recipients.bcc.length === 0 ? (
                        <button
                          type="button"
                          className="compose-field__collapse-btn"
                          onClick={() => setShowBcc(false)}
                          title="收起密送"
                          aria-label="收起密送"
                        >
                          ×
                        </button>
                      ) : undefined
                    }
                  />
                  {recipientErrors.bcc && <span className="compose-field__error">{recipientErrors.bcc}</span>}
                </div>
              </div>
            )}

            {/* Subject */}
            {editable && matchedProtectedRecipients.length > 0 && !protectedConfirm && (
              <div
                className="compose-protected-precheck"
                role="status"
                aria-live="polite"
                data-testid="compose-protected-precheck"
              >
                <UiIcon name="shield-alert" size={14} className="compose-protected-precheck__icon" />
                <span className="compose-protected-precheck__text">
                  已命中 {matchedProtectedRecipients.length} 位受保护收件人（{protectedPreviewText}），发送前将进行二次确认。
                </span>
              </div>
            )}
            <div className="compose-field compose-field--subject">
              <label className="compose-field__label" htmlFor="compose-subject">主题</label>
              <div className="compose-field__control">
                <div className="compose-subject-row">
                  <div className="compose-subject-input-wrap">
                    <input
                      ref={subjectInputRef}
                      id="compose-subject"
                      className="compose-input compose-input--subject"
                      aria-label="主题"
                      aria-required="true"
                      value={subject}
                      onInput={(event) => { setSubject(event.currentTarget.value); markDirty(); }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          editorRef.current?.focus();
                        }
                      }}
                      placeholder="邮件主题…"
                      disabled={!editable}
                    />
                    {editable && subject.length > 0 && (
                      <button
                        type="button"
                        className="compose-subject-clear"
                        aria-label="清空主题"
                        title="清空主题"
                        onClick={() => {
                          setSubject("");
                          markDirty();
                          subjectInputRef.current?.focus();
                        }}
                      >
                        ×
                      </button>
                    )}
                  </div>
                  {editable && intent.mode === "new" && (
                    <div ref={subjectTagsRef} className="compose-subject-tags-wrap">
                      <button
                        ref={subjectTagsBtnRef}
                        type="button"
                        className={`btn btn-secondary btn-xs compose-subject-tag-trigger${subjectTagsOpen ? " compose-toolbar__button--active" : ""}`}
                        data-testid="compose-subject-tag-trigger"
                        aria-label="主题前缀"
                        aria-haspopup="menu"
                        aria-expanded={subjectTagsOpen}
                        onClick={() => setSubjectTagsOpen((prev) => !prev)}
                      >
                        <span>前缀 ▾</span>
                      </button>
                      {subjectTagsOpen && (
                        <div className="compose-subject-tags-popover" role="menu" aria-label="快捷主题标签">
                          {SUBJECT_QUICK_TAGS.map((tag) => (
                            <button
                              key={tag}
                              type="button"
                              role="menuitem"
                              className="compose-subject-tag-chip"
                              onClick={() => insertSubjectTag(tag)}
                              title={`插入主题前缀 ${tag}`}
                            >
                              {tag}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>

          <ComposeParticipantPicker
            mode={intent.mode}
            source={intent.source}
            senderEmail={session.from.email}
            recipients={{ to: recipients.to, cc: recipients.cc }}
            onCarry={carryParticipants}
            disabled={!editable}
          />

          {crossFieldDuplicates.length > 0 && (
            <div className="compose-recipient-warning" role="status">
              <span className="compose-recipient-warning__text">同一地址出现在多个收件人字段：{crossFieldDuplicates.join("、")}</span>
              <button
                type="button"
                className="btn btn-secondary btn-xs compose-dedup-btn"
                onClick={handleDeduplicateRecipients}
                disabled={!editable}
                title="自动从抄送和密送中移除重复收件人"
              >
                一键去重
              </button>
            </div>
          )}

          <div className="compose-editor-wrap" onClick={handleEditorWrapClick}>
            {!emailTemplatesOpen && emailTemplateMessage && (
              <p className="compose-document-bar__note" role="status">{emailTemplateMessage}</p>
            )}
            {session.status === "sent_verified" ? (
              <div className="compose-editor-sent-header">
                <div className="compose-editor-sent-badge">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <polyline points="20 6 9 17 4 12" />
                  </svg>
                  <span>已发送正文存档 · 只读</span>
                </div>
                <span className="compose-editor-sent-time">发送于 {formatTime(session.sent_at || session.updated_at)}</span>
              </div>
            ) : (
              <div className="compose-toolbar" aria-label="正文格式工具栏">
                <div className="compose-toolbar__group">
                  <button
                    className="btn btn-secondary btn-icon compose-toolbar__button"
                    type="button"
                    aria-label="撤销"
                    title="撤销 (⌘Z)"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => runEditorCommand("undo")}
                    disabled={!editable}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M3 7v6h6" />
                      <path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13" />
                    </svg>
                  </button>
                  <button
                    className="btn btn-secondary btn-icon compose-toolbar__button"
                    type="button"
                    aria-label="重做"
                    title="重做 (⌘⇧Z)"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => runEditorCommand("redo")}
                    disabled={!editable}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M21 7v6h-6" />
                      <path d="M3 17a9 9 0 0 1 9-9 9 9 0 0 1 6 2.3L21 13" />
                    </svg>
                  </button>
                </div>

                <div className="compose-toolbar__divider" />

                <div className="compose-toolbar__group">
                  <button
                    className={`btn btn-secondary btn-icon compose-toolbar__button ${activeFormats.bold ? "compose-toolbar__button--active" : ""}`}
                    type="button"
                    aria-label="加粗"
                    aria-pressed={Boolean(activeFormats.bold)}
                    title="加粗 (⌘B)"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => runEditorCommand("bold")}
                    disabled={!editable}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M6 4h8a4 4 0 0 1 4 4 4 4 0 0 1-4 4H6z" />
                      <path d="M6 12h9a4 4 0 0 1 4 4 4 4 0 0 1-4 4H6z" />
                    </svg>
                  </button>
                  <button
                    className={`btn btn-secondary btn-icon compose-toolbar__button ${activeFormats.italic ? "compose-toolbar__button--active" : ""}`}
                    type="button"
                    aria-label="斜体"
                    aria-pressed={Boolean(activeFormats.italic)}
                    title="斜体 (⌘I)"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => runEditorCommand("italic")}
                    disabled={!editable}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <line x1="19" y1="4" x2="10" y2="4" />
                      <line x1="14" y1="20" x2="5" y2="20" />
                      <line x1="15" y1="4" x2="9" y2="20" />
                    </svg>
                  </button>
                  <button
                    className={`btn btn-secondary btn-icon compose-toolbar__button ${activeFormats.underline ? "compose-toolbar__button--active" : ""}`}
                    type="button"
                    aria-label="下划线"
                    aria-pressed={Boolean(activeFormats.underline)}
                    title="下划线 (⌘U)"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => runEditorCommand("underline")}
                    disabled={!editable}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M6 3v7a6 6 0 0 0 12 0V3" />
                      <line x1="4" y1="21" x2="20" y2="21" />
                    </svg>
                  </button>
                </div>

                <div className="compose-toolbar__divider" />

                <div className="compose-toolbar__group">
                  <button
                    className={`btn btn-secondary btn-icon compose-toolbar__button compose-toolbar__button--text ${activeFormats.h2 ? "compose-toolbar__button--active" : ""}`}
                    type="button"
                    aria-label="二级标题"
                    aria-pressed={Boolean(activeFormats.h2)}
                    title="二级标题 (H2)"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => setBlockFormat(activeFormats.h2 ? "p" : "h2")}
                    disabled={!editable}
                  >
                    <span>H2</span>
                  </button>
                  <button
                    className={`btn btn-secondary btn-icon compose-toolbar__button ${activeFormats.insertUnorderedList ? "compose-toolbar__button--active" : ""}`}
                    type="button"
                    aria-label="项目符号"
                    aria-pressed={Boolean(activeFormats.insertUnorderedList)}
                    title="项目符号"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => runEditorCommand("insertUnorderedList")}
                    disabled={!editable}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <line x1="9" y1="6" x2="20" y2="6" />
                      <line x1="9" y1="12" x2="20" y2="12" />
                      <line x1="9" y1="18" x2="20" y2="18" />
                      <circle cx="4" cy="6" r="1.5" fill="currentColor" />
                      <circle cx="4" cy="12" r="1.5" fill="currentColor" />
                      <circle cx="4" cy="18" r="1.5" fill="currentColor" />
                    </svg>
                  </button>
                  <button
                    className="btn btn-secondary btn-icon compose-toolbar__button"
                    type="button"
                    aria-label="引用块"
                    title="引用块"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => runEditorCommand("formatBlock", "<blockquote>")}
                    disabled={!editable}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M3 21c3 0 7-1 7-8V5c0-1.25-.756-2.017-2-2H4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2 1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V20c0 1 0 1 1 1z" />
                      <path d="M15 21c3 0 7-1 7-8V5c0-1.25-.757-2.017-2-2h-4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2 1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V20c0 1 0 1 1 1z" />
                    </svg>
                  </button>
                  <button
                    className={`btn btn-secondary btn-icon compose-toolbar__button ${linkPopoverOpen ? "compose-toolbar__button--active" : ""}`}
                    type="button"
                    aria-label="插入链接"
                    aria-haspopup="dialog"
                    aria-expanded={linkPopoverOpen}
                    title="插入链接 (⌘K)"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={openLinkPopover}
                    disabled={!editable}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                      <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
                    </svg>
                  </button>
                  <div ref={moreFormatsRef} className="compose-toolbar-more-wrap">
                    <button
                      ref={moreFormatsBtnRef}
                      className={`btn btn-secondary btn-icon compose-toolbar__button${moreFormatsOpen ? " compose-toolbar__button--active" : ""}`}
                      type="button"
                      data-testid="compose-toolbar-more"
                      aria-label="更多格式选项"
                      aria-haspopup="menu"
                      aria-expanded={moreFormatsOpen}
                      title="更多格式与快捷键"
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => setMoreFormatsOpen((prev) => !prev)}
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                        <circle cx="5" cy="12" r="1.8" />
                        <circle cx="12" cy="12" r="1.8" />
                        <circle cx="19" cy="12" r="1.8" />
                      </svg>
                    </button>
                    {moreFormatsOpen && (
                      <div className="compose-toolbar-more-popover" role="menu" aria-label="更多格式选项">
                        <button
                          className={`compose-toolbar-more-item${activeFormats.strikeThrough ? " compose-toolbar__button--active" : ""}`}
                          type="button"
                          role="menuitem"
                          aria-label="删除线"
                          aria-pressed={Boolean(activeFormats.strikeThrough)}
                          title="删除线 (⌘⇧X)"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => { runEditorCommand("strikeThrough"); setMoreFormatsOpen(false); }}
                          disabled={!editable}
                        >
                          删除线
                        </button>
                        <button
                          className={`compose-toolbar-more-item${activeFormats.h3 ? " compose-toolbar__button--active" : ""}`}
                          type="button"
                          role="menuitem"
                          aria-label="三级标题"
                          aria-pressed={Boolean(activeFormats.h3)}
                          title="三级标题 (H3)"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => { setBlockFormat(activeFormats.h3 ? "p" : "h3"); setMoreFormatsOpen(false); }}
                          disabled={!editable}
                        >
                          三级标题 (H3)
                        </button>
                        <button
                          className="compose-toolbar-more-item"
                          type="button"
                          role="menuitem"
                          aria-label="分割线"
                          title="插入分割线"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => { runEditorCommand("insertHorizontalRule"); setMoreFormatsOpen(false); }}
                          disabled={!editable}
                        >
                          分割线
                        </button>
                        <button
                          className={`compose-toolbar-more-item${activeFormats.insertOrderedList ? " compose-toolbar__button--active" : ""}`}
                          type="button"
                          role="menuitem"
                          aria-label="编号列表"
                          aria-pressed={Boolean(activeFormats.insertOrderedList)}
                          title="编号列表"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => { runEditorCommand("insertOrderedList"); setMoreFormatsOpen(false); }}
                          disabled={!editable}
                        >
                          编号列表
                        </button>
                        <button
                          className="compose-toolbar-more-item"
                          type="button"
                          role="menuitem"
                          aria-label="高光提示块"
                          title="插入高光提示块 (/callout)"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => { insertCalloutBlock(); setMoreFormatsOpen(false); }}
                          disabled={!editable}
                        >
                          高光提示块
                        </button>
                        <button
                          className="compose-toolbar-more-item"
                          type="button"
                          role="menuitem"
                          aria-label="代码块"
                          title="插入代码块 (```+空格 或 /code)"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => { insertCodeBlock(); setMoreFormatsOpen(false); }}
                          disabled={!editable}
                        >
                          代码块
                        </button>
                        <button
                          className="compose-toolbar-more-item"
                          type="button"
                          role="menuitem"
                          aria-label="行内代码"
                          title="行内代码"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => { toggleInlineCode(); setMoreFormatsOpen(false); }}
                          disabled={!editable}
                        >
                          行内代码
                        </button>
                        <button
                          className="compose-toolbar-more-item"
                          type="button"
                          role="menuitem"
                          aria-label="清除格式"
                          title="清除格式"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => { runEditorCommand("removeFormat"); setMoreFormatsOpen(false); }}
                          disabled={!editable}
                        >
                          清除格式
                        </button>
                        <button
                          ref={shortcutsBtnRef}
                          className={`compose-toolbar-more-item${shortcutsOpen ? " compose-toolbar__button--active" : ""}`}
                          type="button"
                          role="menuitem"
                          aria-label="快捷键提示"
                          aria-haspopup="dialog"
                          aria-expanded={shortcutsOpen}
                          title="常用快捷键"
                          onClick={() => { setMoreFormatsOpen(false); setShortcutsOpen((prev) => !prev); }}
                        >
                          快捷键提示
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                <div className="compose-toolbar__group compose-toolbar__group--right">
                  <div className="compose-toolbar__divider" />
                  {editable && (
                    <button
                      ref={emailTemplateButtonRef}
                      className={`btn btn-secondary btn-sm compose-toolbar__template-btn${appliedEmailTemplate ? " compose-toolbar__template-btn--applied" : ""}${emailTemplatesOpen ? " compose-toolbar__button--active" : ""}`}
                      type="button"
                      aria-label="办公邮件模板"
                      aria-expanded={emailTemplatesOpen}
                      aria-haspopup="dialog"
                      title={appliedEmailTemplate ? `已应用版式：${appliedEmailTemplate.name}（点击更换）` : "选择正文版式或导入 Markdown"}
                      onClick={toggleEmailTemplates}
                      disabled={!editable || emailTemplateBusy}
                    >
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <rect x="3" y="3" width="18" height="18" rx="1.5" />
                        <path d="M7 8h10M7 12h7M7 16h5" />
                      </svg>
                      <span>{appliedEmailTemplate ? `版式：${appliedEmailTemplate.name}` : "模板 ▾"}</span>
                    </button>
                  )}
                  <button
                    ref={snippetsBtnRef}
                    className={`btn btn-secondary btn-sm compose-toolbar__snippets-btn ${snippetsOpen ? "compose-toolbar__button--active" : ""}`}
                    type="button"
                    aria-label="常用语与模板"
                    aria-haspopup="dialog"
                    aria-expanded={snippetsOpen}
                    title="插入高频常用语与模板"
                    onClick={() => setSnippetsOpen((prev) => !prev)}
                    disabled={!editable}
                  >
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                      <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
                    </svg>
                    <span>常用语</span>
                  </button>
                  <label className="btn btn-secondary btn-sm compose-toolbar__attach-btn" title="添加附件 (支持直接拖拽/粘贴文件)">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                      <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                    </svg>
                    <span>添加附件</span>
                    <input ref={attachmentInputRef} data-testid="compose-attachment-input" type="file" multiple hidden onChange={(event) => void handleAttachmentChange(event)} disabled={!editable || attachmentBusy} />
                  </label>
                  <button
                    className={`btn btn-secondary btn-icon compose-toolbar__button ${zenMode ? "compose-toolbar__button--active" : ""}`}
                    type="button"
                    data-testid="compose-zen-toggle"
                    aria-label="专注模式"
                    aria-pressed={zenMode}
                    title={zenMode ? "退出专注模式 (Esc 或 ⌘⇧F)" : "专注模式 (⌘⇧F)"}
                    onClick={() => setZenMode((prev) => !prev)}
                  >
                    {zenMode ? (
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M4 14h6v6m10-10h-6V4m0 6l7-7M3 21l7-7" />
                      </svg>
                    ) : (
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
                      </svg>
                    )}
                  </button>
                </div>

                {snippetsOpen && (
                  <div ref={snippetsPanelRef} className="compose-snippets-popover" role="dialog" aria-label="高频常用语与模板">
                    <div className="compose-snippets-popover__header">
                      <h2 className="compose-snippets-popover__title">高频常用语与回复模板</h2>
                      <button
                        type="button"
                        className="btn btn-icon btn-xs btn-ghost"
                        onClick={() => {
                          setSnippetsOpen(false);
                          requestAnimationFrame(() => snippetsBtnRef.current?.focus());
                        }}
                        aria-label="关闭常用语面板"
                        title="关闭常用语面板"
                      >
                        <UiIcon name="x" size={12} />
                      </button>
                    </div>
                    <div className="compose-snippets-popover__content">
                      {QUICK_SNIPPETS.map((category) => (
                        <div key={category.category} className="compose-snippets-group">
                          <div className="compose-snippets-group__title">{category.category}</div>
                          <div className="compose-snippets-group__list">
                            {category.items.map((item) => (
                              <button
                                key={item.title}
                                type="button"
                                className="compose-snippet-btn"
                                onClick={() => insertSnippet(item.text)}
                                title={item.text}
                              >
                                <span className="compose-snippet-btn__title">{item.title}</span>
                                <span className="compose-snippet-btn__preview">{item.text}</span>
                              </button>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {linkPopoverOpen && (
                  <div ref={linkPopoverRef} className="compose-link-popover" role="dialog" aria-label="插入超链接">
                    <h2 className="compose-link-popover__title">插入超链接</h2>
                    <div className="compose-link-popover__row">
                      <input
                        className="compose-link-popover__input"
                        aria-label="网址"
                        placeholder="输入或粘贴网址 (https://…)"
                        value={linkUrl}
                        onInput={(e) => setLinkUrl(e.currentTarget.value)}
                        onChange={(e) => setLinkUrl(e.currentTarget.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            confirmInsertLink();
                          } else if (e.key === "Escape") {
                            closeLinkPopover();
                          }
                        }}
                        autoFocus
                      />
                    </div>
                    <div className="compose-link-popover__row">
                      <input
                        className="compose-link-popover__input"
                        aria-label="显示文字"
                        placeholder="显示文字（留空则显示网址）"
                        value={linkText}
                        onInput={(e) => setLinkText(e.currentTarget.value)}
                        onChange={(e) => setLinkText(e.currentTarget.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            confirmInsertLink();
                          } else if (e.key === "Escape") {
                            closeLinkPopover();
                          }
                        }}
                      />
                    </div>
                    <div className="compose-link-popover__actions">
                      <button className="btn btn-ghost btn-sm" type="button" onClick={closeLinkPopover}>取消</button>
                      <button className="btn btn-primary btn-sm" type="button" onClick={confirmInsertLink} disabled={!linkUrl.trim()}>插入</button>
                    </div>
                  </div>
                )}

                {shortcutsOpen && (
                  <div ref={shortcutsPanelRef} className="compose-shortcuts-popover" role="dialog" aria-label="写邮件快捷键">
                    <div className="compose-shortcuts-popover__header">
                      <h2 className="compose-shortcuts-popover__title">写邮件高效快捷键</h2>
                      <button
                        type="button"
                        className="btn btn-icon btn-xs btn-ghost"
                        onClick={() => {
                          setShortcutsOpen(false);
                          requestAnimationFrame(() => shortcutsBtnRef.current?.focus());
                        }}
                        aria-label="关闭快捷键面板"
                        title="关闭快捷键面板"
                      >
                        <UiIcon name="x" size={12} />
                      </button>
                    </div>
                    <ul className="compose-shortcuts-list">
                      <li className="compose-shortcuts-item"><span>发送邮件</span><span className="compose-kbd">⌘ / Ctrl + ↵</span></li>
                      {undoBufferMs > 0 && <li className="compose-shortcuts-item"><span>取消发送（{Math.ceil(undoBufferMs / 1000)} 秒缓冲内）</span><span className="compose-kbd">Z 或 Esc</span></li>}
                      <li className="compose-shortcuts-item"><span>即时保存草稿</span><span className="compose-kbd">⌘ / Ctrl + S</span></li>
                      <li className="compose-shortcuts-item"><span>斜杠命令菜单</span><span className="compose-kbd">/ (行首或空格后)</span></li>
                      <li className="compose-shortcuts-item"><span>代码块</span><span className="compose-kbd">``` + 空格 或 /code</span></li>
                      <li className="compose-shortcuts-item"><span>专注模式</span><span className="compose-kbd">⌘ / Ctrl + ⇧ + F</span></li>
                      <li className="compose-shortcuts-item"><span>插入超链接</span><span className="compose-kbd">⌘ / Ctrl + K</span></li>
                      <li className="compose-shortcuts-item"><span>智能链接转化</span><span className="compose-kbd">选中文本 + ⌘V 粘贴网址</span></li>
                      <li className="compose-shortcuts-item"><span>插入今日日期</span><span className="compose-kbd">⌘ / Ctrl + ⇧ + D</span></li>
                      <li className="compose-shortcuts-item"><span>高光提示块</span><span className="compose-kbd">/callout 或工具栏</span></li>
                      <li className="compose-shortcuts-item"><span>加粗文本</span><span className="compose-kbd">⌘ / Ctrl + B</span></li>
                      <li className="compose-shortcuts-item"><span>斜体文本</span><span className="compose-kbd">⌘ / Ctrl + I</span></li>
                      <li className="compose-shortcuts-item"><span>下划线</span><span className="compose-kbd">⌘ / Ctrl + U</span></li>
                      <li className="compose-shortcuts-item"><span>删除线</span><span className="compose-kbd">⌘ / Ctrl + ⇧ + X</span></li>
                      <li className="compose-shortcuts-item"><span>撤销 / 重做</span><span className="compose-kbd">⌘Z / ⌘⇧Z</span></li>
                      <li className="compose-shortcuts-item"><span>流式 Markdown</span><span className="compose-kbd"># 标题、- 列表、&gt; 引用</span></li>
                      <li className="compose-shortcuts-item"><span>快捷键面板</span><span className="compose-kbd">⌘ / Ctrl + /</span></li>
                      <li className="compose-shortcuts-item"><span>常用语面板</span><span className="compose-kbd">点击工具栏「常用语」</span></li>
                      <li className="compose-shortcuts-item"><span>粘贴附件/截图</span><span className="compose-kbd">⌘ / Ctrl + V</span></li>
                      <li className="compose-shortcuts-item"><span>拖拽文件上传</span><span className="compose-kbd">直接拖入窗口</span></li>
                    </ul>
                  </div>
                )}
              </div>
            )}
            <div className="compose-editor-stage">
            {slashMenuOpen && filteredSlashCommands.length > 0 && (
              <div
                className="compose-slash-menu"
                role="menu"
                aria-label="命令菜单"
                data-testid="compose-slash-menu"
              >
                <div className="compose-slash-menu__header">
                  <span>快捷命令</span>
                  <span className="compose-slash-menu__hint">↑↓ 切换 · ↵ 确认 · Esc 退出</span>
                </div>
                <div className="compose-slash-menu__list">
                  {filteredSlashCommands.map((cmd, idx) => (
                    <button
                      key={cmd.id}
                      type="button"
                      role="menuitem"
                      className={`compose-slash-item ${idx === slashSelectedIndex ? "compose-slash-item--active" : ""}`}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => executeSlashCommand(cmd)}
                      onMouseEnter={() => setSlashSelectedIndex(idx)}
                    >
                      <span className="compose-slash-item__icon" aria-hidden="true">{cmd.icon}</span>
                      <div className="compose-slash-item__info">
                        <span className="compose-slash-item__title">{cmd.title}</span>
                        <span className="compose-slash-item__desc">{cmd.description}</span>
                      </div>
                      {cmd.badge && <span className="compose-slash-item__badge">{cmd.badge}</span>}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div
              ref={editorRef}
              className="compose-editor"
              contentEditable={editable ? "true" : "false"}
              role="textbox"
              aria-label="正文"
              aria-multiline="true"
              aria-required="true"
              aria-readonly={!editable}
              data-placeholder="写下邮件正文…"
              onKeyDown={handleEditorKeyDown}
              onInput={handleBodyInput}
              onPaste={handleBodyPaste}
              onKeyUp={handleEditorKeyUp}
              onMouseUp={handleEditorMouseUp}
              suppressContentEditableWarning
            />
            </div>
            <div className="compose-editor-footer">
              {zenMode && (
                <button
                  type="button"
                  className="compose-zen-exit-btn"
                  onClick={() => setZenMode(false)}
                >
                  退出专注 (Esc)
                </button>
              )}
              <div className="compose-word-count" data-testid="compose-word-count" aria-live="polite">
                <span>{textStats.words} 字</span>
                {textStats.words > 0 && (
                  <>
                    <span className="compose-word-count__sep">·</span>
                    <span>预计阅读 {textStats.readingMinutes} 分钟</span>
                  </>
                )}
              </div>
            </div>
          </div>

          {editable && session.attachments.length === 0 && (
            <button
              type="button"
              className="compose-empty-dropzone"
              data-testid="compose-empty-dropzone"
              disabled={attachmentBusy}
              onClick={() => attachmentInputRef.current?.click()}
            >
              <UiIcon name="paperclip" size={14} />
              <span>拖拽文件至此，或点击添加附件</span>
            </button>
          )}

          {session.attachments.length > 0 && (
            <section className="compose-attachments" aria-label="附件列表">
              <div className="compose-attachments__meta-bar">
                <span>已添加 {session.attachments.length} 个附件 · 共 {formatBytes(totalAttachmentBytes)}</span>
                <span className="compose-attachments__hint">支持拖拽、粘贴或按空格预览附件</span>
              </div>
              {totalAttachmentBytes > 30 * 1024 * 1024 && (
                <div className="compose-attachment-warning" role="status">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                    <circle cx="12" cy="12" r="10" />
                    <line x1="12" y1="8" x2="12" y2="12" />
                    <line x1="12" y1="16" x2="12.01" y2="16" />
                  </svg>
                  <span>附件总大小已超过 30MB，部分收件方邮件系统可能限制超大附件，建议留意。</span>
                </div>
              )}
              <div className="compose-attachments__list">
                {session.attachments.map((attachment) => (
                  <div
                    className={`compose-attachment-pill ${attachmentTypeClass(attachment.filename)}`}
                    key={attachment.attachment_id}
                    tabIndex={0}
                    onKeyDown={(event) => {
                      if (event.key === " ") {
                        event.preventDefault();
                        handlePreviewAttachment(attachment);
                      }
                    }}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                      <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z" />
                      <polyline points="14 2 14 8 20 8" />
                    </svg>
                    <span className="compose-attachment-pill__name" title={attachment.filename}>{attachment.filename}</span>
                    <span className="compose-attachment-pill__size">{formatBytes(attachment.size)}</span>
                    <button
                      className="compose-attachment-pill__preview"
                      type="button"
                      aria-label={`预览 ${attachment.filename}`}
                      title="快速预览（空格）"
                      onClick={(event) => {
                        event.stopPropagation();
                        handlePreviewAttachment(attachment);
                      }}
                    >
                      <UiIcon name="eye" size={12} />
                    </button>
                    <button
                      className="compose-attachment-pill__remove"
                      type="button"
                      aria-label={`移除 ${attachment.filename}`}
                      title={`移除 ${attachment.filename}`}
                      onClick={() => void handleRemoveAttachment(attachment.attachment_id)}
                      disabled={!editable || attachmentBusy}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
              {editable && (
                <div className="compose-attachments__drop-hint" data-testid="compose-drop-hint">
                  拖入文件添加附件 · 选中附件按空格 Quick Look 预览
                </div>
              )}
            </section>
          )}
          {previewLightbox && (
            <ImageLightbox
              src={previewLightbox.src}
              alt={previewLightbox.alt}
              onClose={() => setPreviewLightbox(null)}
            />
          )}

          {protectedConfirm && (
            <div className="compose-protected-confirm" role="alert">
              <p>有 {protectedCount} 个收件人需要额外确认。请核对地址后再发送。</p>
              <button className="btn btn-danger btn-sm" type="button" onClick={() => void handleSend(true)} disabled={locked}>确认仍要发送</button>
            </div>
          )}

          {discardConfirm && editable && (
            <div className="compose-protected-confirm" role="alert">
              <p>放弃后，这封邮件的正文和附件将无法从写邮件页面恢复。</p>
              <button className="btn btn-danger btn-sm" type="button" onClick={() => void handleDiscard()} disabled={saveState === "saving"}>确认放弃</button>
              <button className="btn btn-secondary btn-sm" type="button" onClick={() => setDiscardConfirm(false)}>继续编辑</button>
            </div>
          )}

          <div className={`compose-action-bar ${session.status === "sent_verified" ? "compose-action-bar--sent" : ""}`}>
            <div className="compose-action-bar__left">
              {session.status === "sent_verified" ? (
                <div className="compose-status-badge compose-status-badge--sent" data-testid="compose-status" role="status" aria-live="polite">
                  <div className="compose-status-badge__icon" aria-hidden="true">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                      <polyline points="20 6 9 17 4 12" />
                    </svg>
                  </div>
                  <strong className="compose-status-badge__title">已发送</strong>
                  <span className="compose-status-badge__sep">·</span>
                  <span className="compose-status-badge__sub">已投递至服务器并核验</span>
                </div>
              ) : (
                <>
                  <div className={`compose-status compose-status--${statusClass}`} data-testid="compose-status" role="status" aria-live="polite">
                    <span>{statusText}</span>
                    {saveState === "failed" && editable && (
                      <button
                        type="button"
                        className="compose-status-retry-btn"
                        onClick={() => void pushSave(session, currentPayload(), editSeq.current)}
                        disabled={saveInFlight.current}
                        title="立即重试保存"
                      >
                        重试
                      </button>
                    )}
                  </div>
                  {session.status === "sent_unverified" && (sendResult?.status === "sent_unverified" || session.last_send_id) && (
                    <button className="btn btn-secondary btn-sm" type="button" onClick={() => void handleVerify()} disabled={locked}>重新核验</button>
                  )}
                  {session.status === "sent_unverified" && session.sent_api_mid && onViewSent && (
                    <button className="btn btn-secondary btn-sm" type="button" onClick={() => onViewSent(session)} disabled={locked}>查看已发送</button>
                  )}
                </>
              )}
              {isEditableStatus(session.status) && (
                <label className="compose-follow-up-toggle" data-testid="compose-follow-up-toggle">
                  <input
                    type="checkbox"
                    checked={followUpAfterSend}
                    onChange={(event) => setFollowUpAfterSend(event.target.checked)}
                    disabled={locked}
                  />
                  <span>发后等待回复</span>
                </label>
              )}
              {isEditableStatus(session.status) && !(generalError && generalError === sendHint) && (
                <p id="compose-send-hint" className="compose-send-hint">{sendHint}</p>
              )}
            </div>
            <div className="compose-action-bar__actions">
              {session.status === "sent_verified" ? (
                <>
                  {session.sent_api_mid && onViewSent && (
                    <button className="btn btn-primary btn-md compose-view-sent-btn" type="button" onClick={() => onViewSent(session)}>
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
                        <path d="M22 2L11 13" />
                        <polygon points="22 2 15 22 11 13 2 9 22 2" />
                      </svg>
                      <span>查看已发送</span>
                    </button>
                  )}
                  <button className="btn btn-secondary btn-md" type="button" onClick={handleNewCompose}>
                    写新邮件
                  </button>
                </>
              ) : (
                <>
                  {editable && <button className="btn btn-ghost btn-md" type="button" onClick={() => {
                    if (hasComposeContent) setDiscardConfirm(true);
                    else void handleDiscard();
                  }} disabled={locked || saveState === "saving"}>放弃</button>}
                  <button
                    ref={sendBtnRef}
                    className="btn btn-primary btn-md compose-send-btn"
                    type="submit"
                    data-testid="compose-send"
                    onMouseDown={(event) => event.preventDefault()}
                    disabled={!editable || emailTemplateBusy || !readyToSend || saveState === "conflict" || attachmentBusy || sendPreparing}
                    aria-busy={undoCountdown !== null || sendPreparing}
                    aria-describedby={isEditableStatus(session.status) ? "compose-send-hint" : undefined}
                    title={sendHint}
                  >
                    {undoCountdown !== null ? (
                      <>
                        <span className="compose-undo-spinner" aria-hidden="true" />
                        <span>准备发送中 ({undoCountdown}s)…</span>
                      </>
                    ) : sendPreparing ? (
                      <>
                        <span className="compose-send-spinner" aria-hidden="true" />
                        <span>正在保存并发送…</span>
                      </>
                    ) : sendBusy ? (
                      <>
                        <span className="compose-send-spinner" aria-hidden="true" />
                        <span>正在发送…</span>
                      </>
                    ) : (
                      <>
                        <span>发送</span>
                        <Kbd size="sm" variant="inverted" className="compose-kbd-hint">⌘↵</Kbd>
                      </>
                    )}
                  </button>
                </>
              )}
            </div>
          </div>

          {emailTemplatesOpen && (
            <div className="compose-template-backdrop" role="presentation" onKeyDown={trapEmailTemplatePanelFocus}>
              <div
                ref={emailTemplatePanelRef}
                className="compose-template-sheet"
                role="dialog"
                aria-modal="true"
                aria-labelledby="compose-template-dialog-title"
                aria-describedby="compose-template-dialog-description"
              >
                <span className="compose-template-sheet__accent" aria-hidden="true" />
                <header className="compose-template-sheet__header">
                  <div className="compose-template-sheet__heading">
                    <span className="compose-template-sheet__eyebrow">正文版式</span>
                    <h2 id="compose-template-dialog-title" className="compose-template-sheet__title">选择邮件版式</h2>
                    <p id="compose-template-dialog-description" className="compose-template-sheet__description">
                      为当前正文或导入的 Markdown / 文本 / HTML 文件套用专业办公排版，不改动主题、收件人与附件；如已配置本地签名将自动附加至签名区。
                    </p>
                  </div>
                  <div className="compose-template-sheet__header-actions">
                    <span className="compose-template-sheet__count">
                      {emailTemplatesLoading ? "正在读取" : `${emailTemplateOptions.length} 种版式`}
                    </span>
                    <button
                      ref={emailTemplateCloseRef}
                      type="button"
                      className="btn btn-icon btn-ghost"
                      onClick={closeEmailTemplates}
                      aria-label="关闭邮件版式面板"
                      title="关闭邮件版式面板"
                    >
                      <UiIcon name="x" size={14} />
                    </button>
                  </div>
                </header>

                <div className="compose-template-sheet__body">
                  <ol className="compose-template-steps" aria-label="使用步骤">
                    <li className={`compose-template-step ${selectedEmailTemplateId ? "compose-template-step--done" : "compose-template-step--active"}`}>
                      <span className="compose-template-step__num" aria-hidden="true">{selectedEmailTemplateId ? "✓" : "1"}</span>
                      <span className="compose-template-step__copy">
                        <strong>选择版式</strong>
                        <span>点选下方办公邮件风格</span>
                      </span>
                    </li>
                    <li className={`compose-template-step ${emailTemplatePreview ? "compose-template-step--done" : selectedEmailTemplateId ? "compose-template-step--active" : ""}`}>
                      <span className="compose-template-step__num" aria-hidden="true">{emailTemplatePreview ? "✓" : "2"}</span>
                      <span className="compose-template-step__copy">
                        <strong>生成预览</strong>
                        <span>预览正文或导入 Markdown</span>
                      </span>
                    </li>
                    <li className={`compose-template-step ${emailTemplatePreview ? "compose-template-step--active" : ""}`}>
                      <span className="compose-template-step__num" aria-hidden="true">3</span>
                      <span className="compose-template-step__copy">
                        <strong>应用到正文</strong>
                        <span>确认效果后写入编辑器</span>
                      </span>
                    </li>
                  </ol>

                  {emailTemplatesLoading ? (
                    <div className="compose-template-skeleton-grid" aria-label="正在加载邮件版式">
                      {[0, 1, 2, 3].map((index) => (
                        <span className="compose-template-skeleton" key={index} aria-hidden="true" />
                      ))}
                    </div>
                  ) : emailTemplateOptions.length === 0 ? (
                    <div className="compose-template-sheet__empty">
                      <strong>暂无可用版式</strong>
                      <span>请检查本地模板目录或稍后重试。</span>
                    </div>
                  ) : (
                    <div className="compose-template-gallery" role="radiogroup" aria-label="选择邮件版式">
                      {emailTemplateOptions.map((template, index) => {
                        const selected = template.id === selectedEmailTemplateId;
                        return (
                          <button
                            key={template.id}
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            tabIndex={selected ? 0 : -1}
                            data-template-id={template.id}
                            className={`compose-template-card ${selected ? "compose-template-card--selected" : ""}`}
                            onClick={() => selectEmailTemplate(template.id)}
                            onKeyDown={(event) => handleEmailTemplateCardKeyDown(event, index)}
                            disabled={emailTemplateBusy}
                            style={{ "--email-template-card-accent": template.accentColor } as React.CSSProperties}
                          >
                            <span className="compose-template-card__preview" aria-hidden="true">
                              <span className="compose-template-card__paper">
                                <span className="compose-template-card__topline" />
                                <span className="compose-template-card__masthead" />
                                <span className="compose-template-card__heading" />
                                <span className="compose-template-card__line" />
                                <span className="compose-template-card__line compose-template-card__line--short" />
                                <span className="compose-template-card__section" />
                                <span className="compose-template-card__line" />
                                <span className="compose-template-card__line compose-template-card__line--short" />
                              </span>
                            </span>
                            <span className="compose-template-card__meta">
                              <span className="compose-template-card__meta-top">
                                <span className="compose-template-card__category">{emailTemplateCategoryLabel(template.id)}</span>
                                {template.version && <span className="compose-template-card__version">v{template.version}</span>}
                              </span>
                              <strong className="compose-template-card__name">{template.name || template.id}</strong>
                              <span className="compose-template-card__description">{template.description || "办公邮件版式"}</span>
                            </span>
                            {selected && (
                              <span className="compose-template-card__check" aria-hidden="true">
                                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                                  <polyline points="20 6 9 17 4 12" />
                                </svg>
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {emailTemplateError && (
                    <div className="compose-template-sheet__error" role="alert">{emailTemplateError}</div>
                  )}

                  {emailTemplateBusy && (
                    <p className="compose-template-preview__status" role="status">正在读取内容并生成预览…可取消预览，正文不会改变。</p>
                  )}
                  {emailTemplateMessage && <p className="compose-template-preview__status" role="status">{emailTemplateMessage}</p>}
                  {emailTemplatePreview && (
                    <section ref={emailTemplatePreviewSectionRef} className="compose-template-preview" aria-label="邮件版式预览">
                      <div className="compose-template-preview__header">
                        <strong>{emailTemplatePreview.templateName}</strong>
                        <span>来源：{emailTemplatePreview.sourceLabel}</span>
                      </div>
                      <iframe
                        className="compose-template-preview__frame"
                        title="邮件版式预览"
                        tabIndex={-1}
                        sandbox=""
                        referrerPolicy="no-referrer"
                        srcDoc={emailTemplatePreviewDocument}
                      />
                      <p className="compose-template-preview__status" role="status">预览已就绪。点击“应用到正文”后将替换当前正文，随后仍可编辑。预览中的链接不可跳转，应用后会保留原链接。</p>
                      {emailTemplatePreview.warnings.length > 0 && (
                        <ul className="compose-template-preview__warnings">
                          {emailTemplatePreview.warnings.map((warning, index) => <li key={`${warning.code}:${index}`}>{warning.message}</li>)}
                        </ul>
                      )}
                    </section>
                  )}

                  <p className="compose-template-sheet__capability">
                    卡片为版式示意，预览展示实际内容。支持 Markdown、纯文本、HTML 文件（UTF-8，最大 512 KB），以及标题、列表、引用、代码块、链接和表格。邮件按静态 HTML 发送，不支持脚本、表单或邮件内动态交互。
                  </p>
                </div>

                <footer className="compose-template-sheet__footer">
                  <div className="compose-template-sheet__selection">
                    <span>当前选择</span>
                    <strong>{selectedEmailTemplate?.name || "尚未选择版式"}</strong>
                    <small>{emailTemplatePreview ? "预览尚未应用到正文" : appliedEmailTemplate ? `当前正文已应用：${appliedEmailTemplate.name}` : "不会自动套用或发送邮件"}</small>
                  </div>
                  <div className="compose-template-sheet__footer-actions">
                    <input
                      ref={emailTemplateInputRef}
                      type="file"
                      accept=".md,.markdown,.mdown,.txt,.text,.html,.htm,text/markdown,text/plain,text/html"
                      hidden
                      onChange={(event) => void handleEmailTemplateFile(event)}
                      disabled={!editable || emailTemplateBusy}
                    />
                    {(emailTemplateBusy || emailTemplatePreview) && (
                      <button className="btn btn-secondary btn-sm" type="button" onClick={() => cancelEmailTemplatePreview()}>取消预览</button>
                    )}
                    <button
                      className={`compose-template-import ${(!editable || emailTemplateBusy) ? "is-disabled" : ""}`}
                      type="button"
                      onClick={() => emailTemplateInputRef.current?.click()}
                      disabled={!editable || emailTemplateBusy}
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                        <path d="M12 3v12m0 0 4-4m-4 4-4-4" />
                        <path d="M5 17v3h14v-3" />
                      </svg>
                      导入 Markdown / 文件预览
                    </button>
                    <button
                      className="btn btn-primary btn-sm compose-template-apply"
                      type="button"
                      onClick={emailTemplatePreview ? applyEmailTemplatePreview : previewCurrentBodyWithTemplate}
                      disabled={!editable || emailTemplateBusy || !selectedEmailTemplateId}
                      aria-busy={emailTemplateBusy}
                    >
                      {emailTemplateBusy ? (
                        <>
                          <span className="compose-template-apply__spinner" aria-hidden="true" />
                          正在生成预览…
                        </>
                      ) : (
                        emailTemplatePreview ? "应用到正文" : "预览当前正文"
                      )}
                    </button>
                  </div>
                </footer>
              </div>
            </div>
          )}

          {attachmentGuardOpen && (
            <div
              className="compose-modal-backdrop"
              role="presentation"
              onKeyDown={trapAttachmentGuardFocus}
              onClick={(event) => {
                if (event.target === event.currentTarget) setAttachmentGuardOpen(false);
              }}
            >
              <div
                ref={attachmentGuardModalRef}
                className="compose-modal compose-attachment-guard-modal"
                role="dialog"
                aria-modal="true"
                aria-label="附件遗漏提示"
              >
                <div className="compose-attachment-guard-modal__icon">
                  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                  </svg>
                </div>
                <h2 className="compose-modal__title">正文似乎提到了附件</h2>
                <p className="compose-modal__text">
                  我们在主题或正文中检测到了“附件/请查收”等关键词，但您尚未添加任何附件文件。是否直接发送？
                </p>
                <div className="compose-modal__actions">
                  <button
                    ref={attachmentGuardAddBtnRef}
                    className="btn btn-primary btn-sm"
                    type="button"
                    data-testid="guard-add-attachment"
                    onClick={() => {
                      setAttachmentGuardOpen(false);
                      attachmentInputRef.current?.click();
                    }}
                  >
                    去添加附件
                  </button>
                  <button
                    className="btn btn-secondary btn-sm"
                    type="button"
                    data-testid="guard-send-anyway"
                    onClick={() => {
                      setAttachmentGuardOpen(false);
                      setAttachmentGuardBypassed(true);
                      void handleSend(false, true);
                    }}
                  >
                    仍然发送
                  </button>
                </div>
              </div>
            </div>
          )}

          {undoCountdown !== null && (
            <div className="compose-undo-bar" role="status" aria-live="assertive" data-testid="compose-undo-bar">
              <div className="compose-undo-bar__main">
                <span className="compose-undo-bar__pulse" aria-hidden="true" />
                <span className="compose-undo-bar__text">
                  邮件将在 <strong>{undoCountdown}</strong> 秒后发送…
                </span>
              </div>
              <div className="compose-undo-bar__actions">
                <button
                  className="btn btn-sm compose-undo-bar__btn compose-undo-bar__btn--undo"
                  type="button"
                  data-testid="compose-undo-btn"
                  onClick={handleUndoSend}
                >
                  取消发送 <Kbd size="sm" variant="inverted" className="compose-undo-bar__kbd">Z / Esc</Kbd>
                </button>
                <button
                  className="btn btn-sm compose-undo-bar__btn compose-undo-bar__btn--send-now"
                  type="button"
                  data-testid="compose-send-now-btn"
                  onClick={handleSendNow}
                >
                  立即发出
                </button>
              </div>
            </div>
          )}
        </div>
      </form>
    </section>
  );
}
