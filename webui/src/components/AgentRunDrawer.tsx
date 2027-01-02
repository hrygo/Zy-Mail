import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AgentApiError,
  buildAgentRunsQueryForSlot,
  buildAgentRunStreamUrl,
  cancelAgentRun,
  continueAgentRun,
  copyPromptToClipboard,
  generateClientRequestId,
  getAgentRunDetail,
  listAgentRuns,
  resolveAgentPermission,
  type AgentDrawerLaunchError,
  type AgentDrawerSlotContext,
  type AgentProviderId,
  type AgentRunDto,
  type AgentRunSummaryDto,
  type AgentStreamSnapshotPayload,
  type AgentStreamTextDeltaPayload,
  type AgentTurnDto,
  type PendingPermissionDto,
  type PermissionDecision,
  type ProviderStatusDto,
  type RunStatus,
  type SourceKind,
  type AgentHandoffMeta,
} from "../agent-handoff";
import { BRAND_DISPLAY_NAME } from "../brand";
import { ensureLocalSession } from "../local-session";
import { extractMailReplyDraftText, SafeAgentMarkdown } from "../utils/safe-agent-markdown";
import { isTopmostModalDialog, restoreFocusSafely, trapFocusInContainer } from "../utils/focusTrap";
import { newWorkspaceRequestId, type WorkspaceApi } from "../workspace/api";
import type { HumanComposeSession } from "../workspace/types";
import type { ComposeMailLiveController, ComposeReplyBackfillMode, HumanComposeLaunch } from "./ComposeMailView";
import { Callout, SideDrawer, StatusBadge } from "./ui";

export type ReplyDraftBackfillChoice = ComposeReplyBackfillMode;

export type ReplyDraftBackfillPendingConfirm =
  | {
      target: "mounted";
      composeId: string;
      emailId: number;
      extractedText: string;
      subject: string;
    }
  | {
      target: "unmounted";
      session: HumanComposeSession;
      emailId: number;
      extractedText: string;
    };

export type ReplyDraftBackfillDeps = {
  api: Pick<WorkspaceApi, "humanComposeSessions" | "updateHumanCompose">;
  getMountedController: () => ComposeMailLiveController | null;
  mergeHtml: (existingHtml: string, extractedText: string, mode: ReplyDraftBackfillChoice) => string;
  ensureCanOpenCompose?: () => Promise<boolean>;
  openCompose: (
    launch: HumanComposeLaunch,
    resumeComposeId?: string,
    options?: { guardConfirmed?: boolean },
  ) => void | Promise<unknown>;
  signal?: AbortSignal;
};

export type ReplyDraftBackfillOutcome =
  | { status: "needs_confirmation"; pending: ReplyDraftBackfillPendingConfirm }
  | { status: "applied"; branch: "mounted_ephemeral" | "unmounted_ephemeral" | "new_reply"; composeId: string | null };

/**
 * 3-branch reply draft backfill planner & executor (07 §8.2):
 * - Branch 1 (existing non-ephemeral session): returns needs_confirmation for Append / Replace / Cancel.
 * - Branch 2 (existing ephemeral empty template): writes escaped reply before signature & blockquote.
 * - Branch 3 (no editable reply session): opens ComposeMailView with composeId=null and launch.initialBodyText
 *   WITHOUT pre-calling createHumanCompose.
 */
export async function prepareReplyDraftBackfill(
  params: { emailId: number; extractedText: string },
  deps: ReplyDraftBackfillDeps,
): Promise<ReplyDraftBackfillOutcome> {
  const { emailId, extractedText } = params;
  const mounted = deps.getMountedController();
  const mountedState = mounted?.getState();
  const isMountedMatch = Boolean(
    mounted &&
    mountedState &&
    mountedState.composeId &&
    mountedState.sourceEmailId === emailId &&
    mountedState.mode === "reply" &&
    (mountedState.status === "editing" || mountedState.status === "failed"),
  );

  if (isMountedMatch && mounted && mountedState && mountedState.composeId) {
    if (mountedState.draftValue === "ephemeral" && !mountedState.hasUnsavedUserContent) {
      await mounted.applyReplyBackfill(extractedText, "replace");
      return { status: "applied", branch: "mounted_ephemeral", composeId: mountedState.composeId };
    }
    return {
      status: "needs_confirmation",
      pending: {
        target: "mounted",
        composeId: mountedState.composeId,
        emailId,
        extractedText,
        subject: mountedState.subject,
      },
    };
  }

  const list = await deps.api.humanComposeSessions(["editing", "failed"], deps.signal, { sourceEmailId: emailId });
  const items = Array.isArray(list?.items) ? list.items : [];
  const existing = items.find(
    (item) =>
      (item.status === "editing" || item.status === "failed") &&
      item.intent?.mode === "reply" &&
      (item.intent?.source_email_id == null || item.intent.source_email_id === emailId),
  ) ?? null;

  if (existing) {
    if (existing.draft_value === "ephemeral") {
      let guardConfirmed = false;
      if (deps.ensureCanOpenCompose) {
        if (!(await deps.ensureCanOpenCompose())) {
          throw new Error("当前页面有未完成的操作，已取消跳转至写信页");
        }
        guardConfirmed = true;
      }
      const mergedHtml = deps.mergeHtml(existing.html_body, extractedText, "replace");
      await deps.api.updateHumanCompose(existing.compose_id, {
        request_id: newWorkspaceRequestId(),
        expected_version: existing.version,
        to: existing.to,
        cc: existing.cc,
        bcc: existing.bcc,
        subject: existing.subject,
        html_body: mergedHtml,
      });
      if (guardConfirmed) {
        await deps.openCompose({ mode: "reply", sourceEmailId: emailId }, existing.compose_id, { guardConfirmed: true });
      } else {
        await deps.openCompose({ mode: "reply", sourceEmailId: emailId }, existing.compose_id);
      }
      return { status: "applied", branch: "unmounted_ephemeral", composeId: existing.compose_id };
    }
    return {
      status: "needs_confirmation",
      pending: {
        target: "unmounted",
        session: existing,
        emailId,
        extractedText,
      },
    };
  }

  // Branch 3: never pre-call createHumanCompose; let ComposeMailView create once and inject initialBodyText.
  await deps.openCompose({
    mode: "reply",
    sourceEmailId: emailId,
    initialBodyText: extractedText,
  });
  return { status: "applied", branch: "new_reply", composeId: null };
}

export async function commitReplyDraftBackfill(
  pending: ReplyDraftBackfillPendingConfirm,
  choice: ReplyDraftBackfillChoice,
  deps: ReplyDraftBackfillDeps,
): Promise<{ composeId: string; session: HumanComposeSession | null }> {
  if (pending.target === "mounted") {
    const mounted = deps.getMountedController();
    const state = mounted?.getState();
    if (mounted && state?.composeId === pending.composeId) {
      const saved = await mounted.applyReplyBackfill(pending.extractedText, choice);
      return { composeId: pending.composeId, session: saved };
    }
    const list = await deps.api.humanComposeSessions(["editing", "failed"], deps.signal, { sourceEmailId: pending.emailId });
    const latest = (list?.items ?? []).find((item) => item.compose_id === pending.composeId);
    if (!latest) {
      throw new Error("原草稿已关闭或不可编辑，请重新点击填入回复草稿");
    }
    let guardConfirmed = false;
    if (deps.ensureCanOpenCompose) {
      if (!(await deps.ensureCanOpenCompose())) {
        throw new Error("当前页面有未完成的操作，已取消跳转至写信页");
      }
      guardConfirmed = true;
    }
    const mergedHtml = deps.mergeHtml(latest.html_body, pending.extractedText, choice);
    const updated = await deps.api.updateHumanCompose(latest.compose_id, {
      request_id: newWorkspaceRequestId(),
      expected_version: latest.version,
      to: latest.to,
      cc: latest.cc,
      bcc: latest.bcc,
      subject: latest.subject,
      html_body: mergedHtml,
    });
    if (guardConfirmed) {
      await deps.openCompose({ mode: "reply", sourceEmailId: pending.emailId }, updated.compose_id, { guardConfirmed: true });
    } else {
      await deps.openCompose({ mode: "reply", sourceEmailId: pending.emailId }, updated.compose_id);
    }
    return { composeId: updated.compose_id, session: updated };
  }

  const existing = pending.session;
  // Re-fetch fresh session version right before PATCH to avoid stale optimistic-lock 409s
  // while the user was deciding in the confirmation dialog.
  const list = await deps.api.humanComposeSessions(["editing", "failed"], deps.signal, { sourceEmailId: pending.emailId });
  const latest = (list?.items ?? []).find((item) => item.compose_id === existing.compose_id);
  if (!latest) {
    throw new Error("原草稿已关闭或不可编辑，请重新点击填入回复草稿");
  }
  let guardConfirmed = false;
  if (deps.ensureCanOpenCompose) {
    if (!(await deps.ensureCanOpenCompose())) {
      throw new Error("当前页面有未完成的操作，已取消跳转至写信页");
    }
    guardConfirmed = true;
  }
  const mergedHtml = deps.mergeHtml(latest.html_body, pending.extractedText, choice);
  const updated = await deps.api.updateHumanCompose(latest.compose_id, {
    request_id: newWorkspaceRequestId(),
    expected_version: latest.version,
    to: latest.to,
    cc: latest.cc,
    bcc: latest.bcc,
    subject: latest.subject,
    html_body: mergedHtml,
  });
  if (guardConfirmed) {
    await deps.openCompose({ mode: "reply", sourceEmailId: pending.emailId }, updated.compose_id, { guardConfirmed: true });
  } else {
    await deps.openCompose({ mode: "reply", sourceEmailId: pending.emailId }, updated.compose_id);
  }
  return { composeId: updated.compose_id, session: updated };
}

export interface ReplyDraftBackfillDialogProps {
  open: boolean;
  busy?: boolean;
  subject?: string;
  error?: string | null;
  onChoose: (choice: ReplyDraftBackfillChoice) => void;
  onCancel: () => void;
}

export function ReplyDraftBackfillDialog({
  open,
  busy = false,
  subject = "",
  error = null,
  onChoose,
  onCancel,
}: ReplyDraftBackfillDialogProps) {
  const titleId = useId();
  const messageId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;
  const busyRef = useRef(busy);
  busyRef.current = busy;

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    cancelRef.current?.focus({ preventScroll: true });
    return () => {
      restoreFocusSafely(previous);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const handleCaptureKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (!isTopmostModalDialog(dialogRef.current)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        if (!busyRef.current) onCancelRef.current();
        return;
      }
      if (event.key === "Tab") {
        event.stopPropagation();
        event.stopImmediatePropagation();
        trapFocusInContainer(dialogRef.current, event);
      }
    };
    document.addEventListener("keydown", handleCaptureKeyDown, true);
    return () => document.removeEventListener("keydown", handleCaptureKeyDown, true);
  }, [open]);

  if (!open) return null;

  return (
    <div
      className="zy-modal-backdrop"
      data-testid="reply-backfill-dialog-backdrop"
      onClick={() => {
        if (!busy) onCancel();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="zy-modal zy-modal--sm"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={messageId}
        data-testid="reply-backfill-dialog"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="zy-modal__head-row">
          <h3 id={titleId} className="zy-modal__title">
            已有未发送的回复草稿
          </h3>
        </div>
        <p id={messageId} className="zy-modal__message">
          {subject
            ? `「${subject}」已有正在编辑的回复草稿。请选择将建议内容追加到正文末尾或替换当前草稿正文（签名、原文引用块和已暂存附件将被完整保留）。`
            : "当前邮件已有正在编辑的回复草稿。请选择将建议内容追加到正文末尾或替换当前草稿正文（签名、原文引用块和已暂存附件将被完整保留）。"}
        </p>
        {error && (
          <Callout tone="danger" live="assertive" compact data-testid="reply-backfill-error">
            {error}
          </Callout>
        )}
        <div className="zy-modal__footer">
          <button
            ref={cancelRef}
            type="button"
            className="btn btn-md btn-secondary"
            data-testid="reply-backfill-cancel-btn"
            disabled={busy}
            onClick={onCancel}
          >
            取消
          </button>
          <button
            type="button"
            className="btn btn-md btn-secondary"
            data-testid="reply-backfill-replace-btn"
            disabled={busy}
            aria-busy={busy || undefined}
            onClick={() => onChoose("replace")}
          >
            替换草稿正文
          </button>
          <button
            type="button"
            className="btn btn-md btn-primary"
            data-testid="reply-backfill-append-btn"
            disabled={busy}
            aria-busy={busy || undefined}
            onClick={() => onChoose("append")}
          >
            追加到正文末尾
          </button>
        </div>
      </div>
    </div>
  );
}

export interface ToolTraceEntry {
  callId: string;
  turnIndex: number;
  title: string;
  commandDisplay: string;
  level: "L1" | "L2";
  status: "running" | "ok" | "error";
  durationMs?: number;
  summary?: string;
}

export interface RunContextPresentation {
  subtitle: string;
  mismatch: {
    kind: "email" | "thread";
    label: string;
    buttonLabel: string;
    emailId?: number | null;
    threadId?: string | null;
  } | null;
  replyDraft: {
    visible: boolean;
    enabled: boolean;
    disabledReason?: string;
    targetEmailId: number | null;
  };
}

/**
 * Computes subtitle, background-view mismatch banner, and reply-draft button rules
 * across all 5 sourceKinds including ON DELETE SET NULL degradations (07 §8.2).
 */
export function getRunContextPresentation(
  run: Pick<AgentRunDto, "sourceKind" | "emailId" | "threadId" | "attachmentId" | "title">,
  activeEmailId?: number | null,
  activeThreadId?: string | null,
): RunContextPresentation {
  const title = run.title || "(无标题)";

  switch (run.sourceKind) {
    case "email": {
      const subtitle = run.emailId !== null
        ? `邮件 #${run.emailId} · ${title}`
        : `原关联邮件已删除 · ${title}`;
      const mismatch = run.emailId !== null && activeEmailId != null && activeEmailId !== run.emailId
        ? {
            kind: "email" as const,
            label: `当前背景视图已切换，本次分析绑定邮件 #${run.emailId}`,
            buttonLabel: "切回原邮件",
            emailId: run.emailId,
          }
        : null;
      return {
        subtitle,
        mismatch,
        replyDraft: {
          visible: true,
          enabled: run.emailId !== null,
          disabledReason: run.emailId === null ? "原关联邮件已删除，无法填入回复草稿" : undefined,
          targetEmailId: run.emailId,
        },
      };
    }

    case "attachment": {
      let subtitle: string;
      if (run.emailId !== null && run.attachmentId !== null) {
        subtitle = `附件 #${run.attachmentId}（邮件 #${run.emailId}） · ${title}`;
      } else if (run.emailId !== null && run.attachmentId === null) {
        subtitle = `原附件已移除（邮件 #${run.emailId}） · ${title}`;
      } else {
        subtitle = `原关联邮件已删除 · ${title}`;
      }
      const mismatch = run.emailId !== null && activeEmailId != null && activeEmailId !== run.emailId
        ? {
            kind: "email" as const,
            label: `当前背景视图已切换，本次分析绑定邮件 #${run.emailId}`,
            buttonLabel: "切回原邮件",
            emailId: run.emailId,
          }
        : null;
      return {
        subtitle,
        mismatch,
        replyDraft: {
          visible: true,
          enabled: run.emailId !== null,
          disabledReason: run.emailId === null ? "原关联邮件已删除，无法填入回复草稿" : undefined,
          targetEmailId: run.emailId,
        },
      };
    }

    case "all_attachments": {
      const subtitle = run.emailId !== null
        ? `全部附件（邮件 #${run.emailId}） · ${title}`
        : `原关联邮件已删除 · ${title}`;
      const mismatch = run.emailId !== null && activeEmailId != null && activeEmailId !== run.emailId
        ? {
            kind: "email" as const,
            label: `当前背景视图已切换，本次分析绑定邮件 #${run.emailId}`,
            buttonLabel: "切回原邮件",
            emailId: run.emailId,
          }
        : null;
      return {
        subtitle,
        mismatch,
        replyDraft: {
          visible: true,
          enabled: run.emailId !== null,
          disabledReason: run.emailId === null ? "原关联邮件已删除，无法填入回复草稿" : undefined,
          targetEmailId: run.emailId,
        },
      };
    }

    case "thread": {
      let subtitle: string;
      if (run.threadId !== null) {
        subtitle = `会话线程 · ${title}`;
      } else if (run.emailId !== null) {
        subtitle = `单邮件会话（邮件 #${run.emailId}） · ${title}`;
      } else {
        subtitle = `原会话线程已移除 · ${title}`;
      }
      let mismatch: RunContextPresentation["mismatch"] = null;
      if (run.threadId !== null) {
        if (activeThreadId != null && activeThreadId !== run.threadId) {
          mismatch = {
            kind: "thread",
            label: "当前背景视图已切换至其他会话线程",
            buttonLabel: "切回原线程",
            threadId: run.threadId,
            emailId: run.emailId,
          };
        }
      } else if (run.emailId !== null && activeEmailId != null && activeEmailId !== run.emailId) {
        mismatch = {
          kind: "email",
          label: `当前背景视图已切换，本次分析绑定邮件 #${run.emailId}`,
          buttonLabel: "切回原邮件",
          emailId: run.emailId,
        };
      }
      return {
        subtitle,
        mismatch,
        replyDraft: run.emailId !== null
          ? { visible: true, enabled: true, targetEmailId: run.emailId }
          : { visible: false, enabled: false, targetEmailId: null },
      };
    }

    case "daily_schedule": {
      return {
        subtitle: `日程与自动化引导 · ${title}`,
        mismatch: null,
        replyDraft: { visible: false, enabled: false, targetEmailId: null },
      };
    }
  }
}

export interface AgentRunDrawerProps {
  open: boolean;
  runId: string | null;
  slotContext?: AgentDrawerSlotContext | null;
  launchError?: AgentDrawerLaunchError | null;
  providers?: ProviderStatusDto[];
  defaultProviderId?: AgentProviderId | null;
  activeEmailId?: number | null;
  activeThreadId?: string | null;
  onClose: () => void;
  onSelectRunId?: (runId: string) => void;
  onRunSummaryChange?: (run: AgentRunSummaryDto) => void;
  onStartNewRun?: (params: {
    sourceKind: SourceKind;
    prompt: string;
    meta?: AgentHandoffMeta;
    resetKey?: string | number;
    providerId?: AgentProviderId;
  }) => Promise<unknown>;
  onSwitchToEmail?: (emailId: number) => void;
  onSwitchToThread?: (threadId: string, anchorEmailId?: number | null) => void;
  onOpenDraft?: (draftId: string) => void;
  onOpenTodo?: (todoId: number) => void;
  onInsertReplyDraft?: (params: {
    emailId: number;
    extractedText: string;
    run: AgentRunDto;
    turn?: AgentTurnDto;
  }) => void;
  onOpenAgentHub?: () => void;
}

function formatRunStatusBadge(status: RunStatus): { label: string; tone: "info" | "warning" | "success" | "danger" | "neutral" } {
  switch (status) {
    case "running":
      return { label: "运行中", tone: "info" };
    case "waiting_permission":
      return { label: "待审批", tone: "warning" };
    case "completed":
      return { label: "已完成", tone: "success" };
    case "failed":
      return { label: "失败", tone: "danger" };
    case "cancelled":
      return { label: "已取消", tone: "neutral" };
  }
}

function isTerminalStatus(status: RunStatus | undefined): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function formatRemainingSeconds(expiresAt: string, nowMs: number): string {
  const target = Date.parse(expiresAt);
  if (!Number.isFinite(target)) return "120s";
  const remaining = Math.max(0, Math.ceil((target - nowMs) / 1000));
  return `${remaining}s`;
}

function mergeArtifacts(
  prev: { draftIds: string[]; todoIds: number[] },
  added?: Partial<{ draftIds: string[]; todoIds: number[] }>,
): { draftIds: string[]; todoIds: number[] } {
  if (!added) return prev;
  const draftSet = new Set(prev.draftIds);
  for (const id of added.draftIds ?? []) draftSet.add(id);
  const todoSet = new Set(prev.todoIds);
  for (const id of added.todoIds ?? []) todoSet.add(id);
  return { draftIds: Array.from(draftSet), todoIds: Array.from(todoSet) };
}

const MAX_SSE_RECONNECT_ATTEMPTS = 5;
const INITIAL_SSE_RECONNECT_DELAY_MS = 1200;
const MAX_GAP_RECOVERY_ATTEMPTS = 3;
const BASE_GAP_RECOVERY_DELAY_MS = 500;
const EMPTY_TRACES: ToolTraceEntry[] = [];

function makeToolTraceKey(turnIndex: number, callId: string): string {
  return `${turnIndex}:${callId}`;
}

function toPositiveTurnIndex(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === "string" && /^[1-9]\d*$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function isNonRetryableStreamProbeError(err: unknown): err is AgentApiError {
  if (!(err instanceof AgentApiError)) return false;
  if (err.status === 404 || err.status === 403) return true;
  if (!err.retryable && err.status >= 400 && err.status < 500 && err.status !== 401 && err.status !== 408 && err.status !== 429) {
    return true;
  }
  return false;
}

const PermissionApprovalList = React.memo(function PermissionApprovalList({
  open,
  pendingPermissions,
  submittingPermissionIds,
  onDecision,
}: {
  open: boolean;
  pendingPermissions: PendingPermissionDto[];
  submittingPermissionIds: Record<string, true>;
  onDecision: (reqId: string, decision: PermissionDecision) => void;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!open || pendingPermissions.length === 0) return undefined;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [open, pendingPermissions.length]);

  if (pendingPermissions.length === 0) return null;

  return (
    <>
      {pendingPermissions.map((perm) => (
        <section
          key={perm.reqId}
          className="agent-run-drawer__permission-card"
          role="region"
          aria-label="待审批操作"
          data-testid={`agent-permission-card-${perm.reqId}`}
        >
          <div className="agent-run-drawer__permission-head">
            <h4 className="agent-run-drawer__permission-title">{perm.title}</h4>
            <span
              className="agent-run-drawer__permission-countdown"
              data-testid="agent-permission-countdown"
            >
              剩余 {formatRemainingSeconds(perm.expiresAt, nowMs)}
            </span>
          </div>
          <code className="agent-run-drawer__permission-cmd">{perm.commandDisplay}</code>
          <div className="agent-run-drawer__permission-actions">
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={Boolean(submittingPermissionIds[perm.reqId])}
              aria-busy={submittingPermissionIds[perm.reqId] ? true : undefined}
              onClick={() => onDecision(perm.reqId, "allow_once")}
            >
              允许一次
            </button>
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              disabled={Boolean(submittingPermissionIds[perm.reqId])}
              onClick={() => onDecision(perm.reqId, "allow_session")}
            >
              本会话允许同类命令
            </button>
            <button
              type="button"
              className="btn btn-sm btn-danger"
              disabled={Boolean(submittingPermissionIds[perm.reqId])}
              onClick={() => onDecision(perm.reqId, "deny")}
            >
              拒绝
            </button>
          </div>
        </section>
      ))}
    </>
  );
});

const FollowUpComposer = React.memo(function FollowUpComposer({
  runId,
  isBusyRun,
  submitting,
  onSubmitPrompt,
}: {
  runId: string;
  isBusyRun: boolean;
  submitting: boolean;
  onSubmitPrompt: (prompt: string) => Promise<boolean>;
}) {
  const [followUpText, setFollowUpText] = useState("");

  useEffect(() => {
    setFollowUpText("");
  }, [runId]);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = followUpText.trim();
    if (!trimmed || isBusyRun || submitting) return;
    const ok = await onSubmitPrompt(trimmed);
    if (ok) {
      setFollowUpText("");
    }
  };

  return (
    <form className="agent-run-drawer__composer" onSubmit={(event) => void handleSubmit(event)}>
      <textarea
        className="agent-run-drawer__textarea"
        aria-label="继续追问 Agent"
        data-testid="agent-run-followup-input"
        placeholder={isBusyRun ? "等待当前轮次完成后可继续追问…" : "输入追问指令，如：把回复语气改得更委婉并补充截止日期"}
        value={followUpText}
        disabled={isBusyRun || submitting}
        onChange={(event) => setFollowUpText(event.target.value)}
      />
      <div className="agent-run-drawer__composer-actions">
        <span className="agent-hub__hint">
          发信与撤回始终由你在 {BRAND_DISPLAY_NAME} 人工确认，Agent 仅生成建议与草稿。
        </span>
        <button
          type="submit"
          className="btn btn-sm btn-primary"
          data-testid="agent-run-followup-submit"
          disabled={isBusyRun || submitting || !followUpText.trim()}
          aria-busy={submitting || undefined}
        >
          {submitting ? "发送中…" : "发送追问"}
        </button>
      </div>
    </form>
  );
});

const AgentTurnCard = React.memo(function AgentTurnCard({
  turn,
  turnTraces,
  replyDraft,
  onInsertTurnReply,
}: {
  turn: AgentTurnDto;
  turnTraces: ToolTraceEntry[];
  replyDraft: RunContextPresentation["replyDraft"] | null;
  onInsertTurnReply?: (turn: AgentTurnDto) => void;
}) {
  return (
    <article
      className="agent-run-drawer__turn"
      data-testid={`agent-run-turn-${turn.turnIndex}`}
    >
      <header className="agent-run-drawer__turn-head">
        <span>
          第 {turn.turnIndex} 轮
          {turn.sessionReset ? " · 已重放上下文摘要" : ""}
        </span>
        <StatusBadge tone={formatRunStatusBadge(turn.status).tone} size="xs" shape="pill">
          {formatRunStatusBadge(turn.status).label}
        </StatusBadge>
      </header>

      {turn.userPrompt && (
        <div className="agent-run-drawer__user-prompt">{turn.userPrompt}</div>
      )}

      {turnTraces.length > 0 && (
        <div className="agent-run-drawer__traces" data-testid="agent-run-traces">
          {turnTraces.map((trace) => (
            <details key={makeToolTraceKey(trace.turnIndex, trace.callId)} className="agent-run-drawer__trace-item">
              <summary className="agent-run-drawer__trace-summary">
                <span>
                  [{trace.level}] {trace.title}
                </span>
                <span>
                  {trace.status === "running"
                    ? "执行中…"
                    : trace.status === "ok"
                      ? `完成${trace.durationMs != null ? ` (${trace.durationMs}ms)` : ""}`
                      : "失败"}
                </span>
              </summary>
              <div className="agent-run-drawer__trace-body">
                {trace.commandDisplay && (
                  <code className="agent-run-drawer__trace-cmd">{trace.commandDisplay}</code>
                )}
                {trace.summary && <span>{trace.summary}</span>}
              </div>
            </details>
          ))}
        </div>
      )}

      <div className="agent-run-drawer__assistant">
        {turn.assistantMarkdown.trim() ? (
          <SafeAgentMarkdown markdown={turn.assistantMarkdown} />
        ) : turn.status === "running" ? (
          <div className="agent-run-drawer__loading" role="status">
            <span>正在分析并生成结论…</span>
            <div className="agent-run-drawer__skeleton agent-run-drawer__skeleton--short" />
          </div>
        ) : null}
      </div>
      {replyDraft?.visible && turn.status === "completed" && turn.assistantMarkdown.trim().length > 0 && (
        <div className="agent-run-drawer__error-actions">
          <button
            type="button"
            className="btn btn-xs btn-secondary"
            data-testid={`agent-run-turn-${turn.turnIndex}-insert-reply-btn`}
            disabled={!replyDraft.enabled}
            title={replyDraft.disabledReason}
            onClick={() => onInsertTurnReply?.(turn)}
          >
            填入此轮回复
          </button>
        </div>
      )}
    </article>
  );
});

export function AgentRunDrawer({
  open,
  runId,
  slotContext = null,
  launchError = null,
  providers = [],
  defaultProviderId = null,
  activeEmailId = null,
  activeThreadId = null,
  onClose,
  onSelectRunId,
  onRunSummaryChange,
  onStartNewRun,
  onSwitchToEmail,
  onSwitchToThread,
  onOpenDraft,
  onOpenTodo,
  onInsertReplyDraft,
  onOpenAgentHub,
}: AgentRunDrawerProps) {
  const [run, setRun] = useState<AgentRunDto | null>(null);
  const [turns, setTurns] = useState<AgentTurnDto[]>([]);
  const [pendingPermissions, setPendingPermissions] = useState<PendingPermissionDto[]>([]);
  const [traces, setTraces] = useState<ToolTraceEntry[]>([]);
  const [historyItems, setHistoryItems] = useState<AgentRunSummaryDto[]>([]);
  const [loading, setLoading] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [submittingFollowUp, setSubmittingFollowUp] = useState(false);
  const [submittingPermissionIds, setSubmittingPermissionIds] = useState<Record<string, true>>({});
  const [cancelling, setCancelling] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState<string | null>(null);
  const [reconnectNonce, setReconnectNonce] = useState(0);

  const lastSeqRef = useRef<number>(0);
  const snapshotSeqRef = useRef<number>(0);
  const replayTurnIndexRef = useRef<number | null>(null);
  const reconnectAttemptsRef = useRef<number>(0);
  const gapRecoveryStateRef = useRef<{ turnIndex: number | null; attempts: number; paused: boolean }>({
    turnIndex: null,
    attempts: 0,
    paused: false,
  });
  const seenSeqsRef = useRef<Set<number>>(new Set());
  const submittingPermissionIdsRef = useRef<Set<string>>(new Set());
  const continuingRef = useRef(false);
  const cancellingRef = useRef(false);
  const runEpochRef = useRef(0);
  const prevHistorySlotKeyRef = useRef<string>("");
  const copyFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef<boolean>(true);
  const activeRunIdRef = useRef<string | null>(runId);
  activeRunIdRef.current = runId;
  const openRef = useRef<boolean>(open);
  openRef.current = open;
  const runRef = useRef<AgentRunDto | null>(null);
  runRef.current = run;
  const turnsRef = useRef<AgentTurnDto[]>(turns);
  turnsRef.current = turns;
  const pendingPermissionsRef = useRef<PendingPermissionDto[]>(pendingPermissions);
  pendingPermissionsRef.current = pendingPermissions;
  const onRunSummaryChangeRef = useRef(onRunSummaryChange);
  onRunSummaryChangeRef.current = onRunSummaryChange;

  const updateRun = useCallback(
    (updater: AgentRunDto | null | ((prev: AgentRunDto | null) => AgentRunDto | null)) => {
      const next = typeof updater === "function" ? updater(runRef.current) : updater;
      runRef.current = next;
      setRun(next);
      return next;
    },
    [],
  );

  const updateTurns = useCallback(
    (updater: AgentTurnDto[] | ((prev: AgentTurnDto[]) => AgentTurnDto[])) => {
      const next = typeof updater === "function" ? updater(turnsRef.current) : updater;
      turnsRef.current = next;
      setTurns(next);
      return next;
    },
    [],
  );

  const updatePendingPermissions = useCallback(
    (
      updater:
        | PendingPermissionDto[]
        | ((prev: PendingPermissionDto[]) => PendingPermissionDto[]),
    ) => {
      const next = typeof updater === "function" ? updater(pendingPermissionsRef.current) : updater;
      pendingPermissionsRef.current = next;
      setPendingPermissions(next);
      return next;
    },
    [],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyFeedbackTimerRef.current) {
        clearTimeout(copyFeedbackTimerRef.current);
        copyFeedbackTimerRef.current = null;
      }
    };
  }, []);

  const activeProvider = useMemo(() => {
    const pid = run?.providerId ?? defaultProviderId;
    return providers.find((p) => p.providerId === pid) ?? null;
  }, [providers, run?.providerId, defaultProviderId]);

  const effectiveSlotQuery = useMemo(() => {
    if (slotContext) {
      return buildAgentRunsQueryForSlot(slotContext.sourceKind, slotContext.meta, slotContext.resetKey);
    }
    if (run) {
      return buildAgentRunsQueryForSlot(run.sourceKind, {
        emailId: run.emailId ?? undefined,
        threadId: run.threadId ?? undefined,
        attachmentId: run.attachmentId ?? undefined,
      });
    }
    return null;
  }, [slotContext, run?.sourceKind, run?.emailId, run?.threadId, run?.attachmentId]);

  const effectiveSlotQueryKey = effectiveSlotQuery ? JSON.stringify(effectiveSlotQuery) : "";
  const terminalStatusKey = run && isTerminalStatus(run.status) ? `${run.runId}:${run.status}` : "";

  // Load historical runs for current slot only on open, slot/runId change, or transition into terminal status.
  useEffect(() => {
    if (!open || !effectiveSlotQuery) return undefined;
    const controller = new AbortController();
    void listAgentRuns({ ...effectiveSlotQuery, limit: 20 }, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted && Array.isArray(res?.items)) {
          setHistoryItems(res.items);
        }
      })
      .catch(() => {
        // Ignore transient history list errors.
      });
    return () => controller.abort();
  }, [open, effectiveSlotQueryKey, runId, terminalStatusKey]);

  useEffect(() => {
    if (!open || !effectiveSlotQueryKey || prevHistorySlotKeyRef.current !== effectiveSlotQueryKey) {
      setHistoryItems([]);
    }
    prevHistorySlotKeyRef.current = open ? effectiveSlotQueryKey : "";
  }, [open, effectiveSlotQueryKey]);

  const resetRunViewState = useCallback(() => {
    runEpochRef.current += 1;
    updateRun(null);
    updateTurns([]);
    updatePendingPermissions([]);
    setTraces([]);
    setCopyFeedback(null);
    if (copyFeedbackTimerRef.current) {
      clearTimeout(copyFeedbackTimerRef.current);
      copyFeedbackTimerRef.current = null;
    }
    setSubmittingFollowUp(false);
    continuingRef.current = false;
    cancellingRef.current = false;
    submittingPermissionIdsRef.current.clear();
    setSubmittingPermissionIds({});
    setCancelling(false);
    setRetrying(false);
    setReconnecting(false);
    setStreamError(null);
    lastSeqRef.current = 0;
    snapshotSeqRef.current = 0;
    replayTurnIndexRef.current = null;
    reconnectAttemptsRef.current = 0;
    gapRecoveryStateRef.current = { turnIndex: null, attempts: 0, paused: false };
    seenSeqsRef.current.clear();
  }, [updatePendingPermissions, updateRun, updateTurns]);

  // Reset when runId changes or drawer closes
  useEffect(() => {
    if (!open || !runId) {
      resetRunViewState();
      setLoading(false);
      return;
    }
    resetRunViewState();
    setLoading(true);
  }, [open, runId, resetRunViewState]);

  const applyPersistedEvent = useCallback(
    (
      eventType: string,
      seq: number | null,
      payload: Record<string, unknown>,
      explicitTurnIndex?: number,
    ) => {
      if (seq !== null) {
        if (seenSeqsRef.current.has(seq)) return;
        seenSeqsRef.current.add(seq);
        if (seq > lastSeqRef.current) lastSeqRef.current = seq;
      }

      const isReplayed = seq !== null && seq <= snapshotSeqRef.current;

      const upsertToolCall = (callId: string, turnIndex: number, title: string, commandDisplay: string, level: "L1" | "L2") => {
        const targetKey = makeToolTraceKey(turnIndex, callId);
        setTraces((prev) => {
          if (prev.some((t) => makeToolTraceKey(t.turnIndex, t.callId) === targetKey)) return prev;
          return [...prev, { callId, turnIndex, title, commandDisplay, level, status: "running" }];
        });
      };

      const applyToolResult = (
        callId: string,
        resolvedTurnIndex: number | null,
        ok: boolean,
        durationMs: number | undefined,
        summary: string | undefined,
      ) => {
        const targetKey = resolvedTurnIndex !== null ? makeToolTraceKey(resolvedTurnIndex, callId) : null;
        setTraces((prev) => {
          let matchIdx = targetKey !== null
            ? prev.findIndex((item) => makeToolTraceKey(item.turnIndex, item.callId) === targetKey)
            : -1;
          if (matchIdx === -1 && callId) {
            for (let i = prev.length - 1; i >= 0; i -= 1) {
              if (prev[i].callId === callId && prev[i].status === "running") {
                matchIdx = i;
                break;
              }
            }
          }
          if (matchIdx === -1 && callId) {
            for (let i = prev.length - 1; i >= 0; i -= 1) {
              if (prev[i].callId === callId) {
                matchIdx = i;
                break;
              }
            }
          }
          if (matchIdx === -1) return prev;
          const next = [...prev];
          next[matchIdx] = { ...next[matchIdx], status: ok ? "ok" : "error", durationMs, summary };
          return next;
        });
      };

      if (isReplayed) {
        switch (eventType) {
          case "turn_started": {
            const resolvedTurn = toPositiveTurnIndex(explicitTurnIndex) ?? toPositiveTurnIndex(payload.turnIndex);
            if (resolvedTurn !== null) {
              replayTurnIndexRef.current = resolvedTurn;
            }
            break;
          }
          case "tool_call": {
            const callId = String(payload.callId ?? `call_${seq ?? Date.now()}`);
            const title = String(payload.title ?? "执行工具");
            const commandDisplay = String(payload.commandDisplay ?? "");
            const level = payload.level === "L2" ? "L2" : "L1";
            const turnIndex =
              toPositiveTurnIndex(explicitTurnIndex)
              ?? toPositiveTurnIndex(payload.turnIndex)
              ?? replayTurnIndexRef.current
              ?? runRef.current?.latestTurnIndex
              ?? 1;
            upsertToolCall(callId, turnIndex, title, commandDisplay, level);
            break;
          }
          case "tool_result": {
            const callId = String(payload.callId ?? "");
            const ok = Boolean(payload.ok);
            const durationMs = typeof payload.durationMs === "number" ? payload.durationMs : undefined;
            const summary = typeof payload.summary === "string" ? payload.summary : undefined;
            const turnIndex =
              toPositiveTurnIndex(explicitTurnIndex)
              ?? toPositiveTurnIndex(payload.turnIndex)
              ?? replayTurnIndexRef.current
              ?? runRef.current?.latestTurnIndex
              ?? null;
            applyToolResult(callId, turnIndex, ok, durationMs, summary);
            break;
          }
          default:
            // Snapshot is already authoritative for run/turn/permission state up to snapshotSeq.
            break;
        }
        return;
      }

      // Any new discrete persisted event clears paused text-delta gap recovery.
      gapRecoveryStateRef.current = { turnIndex: null, attempts: 0, paused: false };

      switch (eventType) {
        case "turn_started": {
          const turnIndex = toPositiveTurnIndex(explicitTurnIndex) ?? toPositiveTurnIndex(payload.turnIndex) ?? 1;
          const turnId = String(payload.turnId ?? `turn_${turnIndex}`);
          const sessionReset = Boolean(payload.sessionReset);
          replayTurnIndexRef.current = turnIndex;
          const now = new Date().toISOString();
          updateTurns((prevTurns) => {
            const exists = prevTurns.some((t) => t.turnIndex === turnIndex);
            if (!exists) {
              return [
                ...prevTurns,
                {
                  turnId,
                  runId: runRef.current?.runId ?? "",
                  turnIndex,
                  sessionReset,
                  userPrompt: "",
                  assistantMarkdown: "",
                  status: "running",
                  stopReason: null,
                  usage: null,
                  errorCode: null,
                  errorMessage: null,
                  createdAt: now,
                  updatedAt: now,
                  completedAt: null,
                },
              ];
            }
            return prevTurns.map((t) => {
              if (t.turnIndex !== turnIndex) return t;
              // Never downgrade a terminal turn back to running or wipe non-empty assistantMarkdown.
              if (isTerminalStatus(t.status)) return t;
              return {
                ...t,
                turnId: t.turnId || turnId,
                sessionReset,
                status: "running",
                assistantMarkdown: t.assistantMarkdown || "",
              };
            });
          });
          const prevRun = runRef.current;
          if (prevRun && !(isTerminalStatus(prevRun.status) && turnIndex <= prevRun.latestTurnIndex)) {
            const nextRun = updateRun((prev) => {
              if (!prev) return prev;
              if (isTerminalStatus(prev.status) && turnIndex <= prev.latestTurnIndex) {
                return prev;
              }
              return {
                ...prev,
                status: "running",
                latestTurnIndex: Math.max(prev.latestTurnIndex, turnIndex),
              };
            });
            if (nextRun) onRunSummaryChangeRef.current?.(nextRun);
          }
          break;
        }

        case "skill_status_updated": {
          const skillReady = Boolean(payload.skillReady);
          updateRun((prev) => (prev ? { ...prev, skillReady } : prev));
          break;
        }

        case "tool_call": {
          const callId = String(payload.callId ?? `call_${seq ?? Date.now()}`);
          const title = String(payload.title ?? "执行工具");
          const commandDisplay = String(payload.commandDisplay ?? "");
          const level = payload.level === "L2" ? "L2" : "L1";
          const turnIndex =
            toPositiveTurnIndex(explicitTurnIndex)
            ?? toPositiveTurnIndex(payload.turnIndex)
            ?? replayTurnIndexRef.current
            ?? runRef.current?.latestTurnIndex
            ?? 1;
          upsertToolCall(callId, turnIndex, title, commandDisplay, level);
          break;
        }

        case "tool_result": {
          const callId = String(payload.callId ?? "");
          const ok = Boolean(payload.ok);
          const durationMs = typeof payload.durationMs === "number" ? payload.durationMs : undefined;
          const summary = typeof payload.summary === "string" ? payload.summary : undefined;
          const artifactsAdded = payload.artifactsAdded as Partial<{ draftIds: string[]; todoIds: number[] }> | undefined;
          const turnIndex =
            toPositiveTurnIndex(explicitTurnIndex)
            ?? toPositiveTurnIndex(payload.turnIndex)
            ?? replayTurnIndexRef.current
            ?? runRef.current?.latestTurnIndex
            ?? null;
          applyToolResult(callId, turnIndex, ok, durationMs, summary);
          if (artifactsAdded) {
            updateRun((prev) => (prev ? { ...prev, artifacts: mergeArtifacts(prev.artifacts, artifactsAdded) } : prev));
          }
          break;
        }

        case "permission_request": {
          const perm = payload as unknown as PendingPermissionDto;
          if (!perm?.reqId) break;
          updatePendingPermissions((prev) => {
            if (prev.some((p) => p.reqId === perm.reqId)) return prev;
            return [...prev, perm];
          });
          const nextRun = updateRun((prev) => (prev ? { ...prev, status: "waiting_permission" } : prev));
          if (nextRun) onRunSummaryChangeRef.current?.(nextRun);
          break;
        }

        case "permission_resolved": {
          const reqId = String(payload.reqId ?? "");
          const remaining = updatePendingPermissions((prev) => prev.filter((p) => p.reqId !== reqId));
          if (remaining.length === 0 && runRef.current?.status === "waiting_permission") {
            const nextRun = updateRun((current) =>
              current && current.status === "waiting_permission"
                ? { ...current, status: "running" }
                : current,
            );
            if (nextRun) onRunSummaryChangeRef.current?.(nextRun);
          }
          break;
        }

        case "turn_completed": {
          const turnIndex = toPositiveTurnIndex(explicitTurnIndex) ?? toPositiveTurnIndex(payload.turnIndex) ?? 0;
          const stopReason = typeof payload.stopReason === "string" ? payload.stopReason : null;
          const usage = (payload.usage as AgentTurnDto["usage"]) ?? null;
          const artifacts = payload.artifacts as AgentRunDto["artifacts"] | undefined;
          updateTurns((prev) =>
            prev.map((t) =>
              t.turnIndex === turnIndex
                ? { ...t, status: "completed", stopReason, usage, completedAt: new Date().toISOString() }
                : t,
            ),
          );
          if (artifacts) {
            updateRun((prev) => (prev ? { ...prev, artifacts } : prev));
          }
          break;
        }

        case "run_completed": {
          const latestTurnIndex = typeof payload.latestTurnIndex === "number" ? payload.latestTurnIndex : undefined;
          const artifacts = payload.artifacts as AgentRunDto["artifacts"] | undefined;
          updatePendingPermissions([]);
          const nextRun = updateRun((prev) => {
            if (!prev) return prev;
            return {
              ...prev,
              status: "completed",
              latestTurnIndex: latestTurnIndex ?? prev.latestTurnIndex,
              artifacts: artifacts ?? prev.artifacts,
              completedAt: new Date().toISOString(),
            };
          });
          if (nextRun) onRunSummaryChangeRef.current?.(nextRun);
          break;
        }

        case "run_failed": {
          const turnIndex = toPositiveTurnIndex(explicitTurnIndex) ?? toPositiveTurnIndex(payload.turnIndex) ?? runRef.current?.latestTurnIndex ?? 1;
          const errorCode = typeof payload.errorCode === "string" ? payload.errorCode : "AGENT_RUN_FAILED";
          const errorMessage = typeof payload.errorMessage === "string" ? payload.errorMessage : "执行失败";
          const artifacts = payload.artifacts as AgentRunDto["artifacts"] | undefined;
          updatePendingPermissions([]);
          updateTurns((prev) =>
            prev.map((t) =>
              t.turnIndex === turnIndex
                ? { ...t, status: "failed", errorCode, errorMessage, completedAt: new Date().toISOString() }
                : t,
            ),
          );
          const nextRun = updateRun((prev) => {
            if (!prev) return prev;
            return {
              ...prev,
              status: "failed",
              errorCode,
              errorMessage,
              artifacts: artifacts ?? prev.artifacts,
              completedAt: new Date().toISOString(),
            };
          });
          if (nextRun) onRunSummaryChangeRef.current?.(nextRun);
          break;
        }

        case "run_cancelled": {
          const turnIndex = toPositiveTurnIndex(explicitTurnIndex) ?? toPositiveTurnIndex(payload.turnIndex) ?? runRef.current?.latestTurnIndex ?? 1;
          const artifacts = payload.artifacts as AgentRunDto["artifacts"] | undefined;
          updatePendingPermissions([]);
          updateTurns((prev) =>
            prev.map((t) =>
              t.turnIndex === turnIndex
                ? { ...t, status: "cancelled", completedAt: new Date().toISOString() }
                : t,
            ),
          );
          const nextRun = updateRun((prev) => {
            if (!prev) return prev;
            return {
              ...prev,
              status: "cancelled",
              artifacts: artifacts ?? prev.artifacts,
              completedAt: new Date().toISOString(),
            };
          });
          if (nextRun) onRunSummaryChangeRef.current?.(nextRun);
          break;
        }

        default:
          break;
      }
    },
    [updatePendingPermissions, updateRun, updateTurns],
  );

  // EventSource SSE streaming with gap recovery, session ensure, error probe & fallback to detail API
  useEffect(() => {
    if (!open || !runId) return undefined;

    let closed = false;
    let source: EventSource | null = null;
    let fallbackController: AbortController | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const loadDetailFallback = async () => {
      fallbackController = new AbortController();
      try {
        const detail = await getAgentRunDetail(runId, { afterSeq: 0, eventLimit: 200 }, fallbackController.signal);
        if (closed) return;
        const maxSeq = detail.events.reduce(
          (max, ev) => (typeof ev.seq === "number" && ev.seq > max ? ev.seq : max),
          0,
        );
        // Synchronously establish authoritative snapshot state & snapshotSeq BEFORE replaying events.
        snapshotSeqRef.current = Math.max(snapshotSeqRef.current, maxSeq);
        if (maxSeq > lastSeqRef.current) lastSeqRef.current = maxSeq;
        replayTurnIndexRef.current = null;
        gapRecoveryStateRef.current = { turnIndex: null, attempts: 0, paused: false };
        updateRun(detail.run);
        updateTurns(detail.turns);
        updatePendingPermissions(detail.pendingPermissions ?? []);
        onRunSummaryChangeRef.current?.(detail.run);
        for (const ev of detail.events) {
          applyPersistedEvent(ev.eventType, ev.seq, ev.payload, ev.turnIndex);
        }
        setLoading(false);
        setReconnecting(false);
      } catch (err) {
        if (!closed) {
          setLoading(false);
          setReconnecting(false);
          setStreamError(err instanceof Error ? err.message : "无法读取会话详情");
        }
      }
    };

    if (typeof EventSource === "undefined") {
      void loadDetailFallback();
      return () => {
        closed = true;
        fallbackController?.abort();
      };
    }

    const parseData = <T,>(raw: string): T | null => {
      try {
        return JSON.parse(raw) as T;
      } catch {
        return null;
      }
    };

    const handleSnapshot = (event: Event) => {
      if (closed) return;
      const msg = event as MessageEvent<string>;
      const payload = parseData<AgentStreamSnapshotPayload>(msg.data);
      if (!payload) return;
      const prevSnapshotSeq = snapshotSeqRef.current;
      const prevTurns = turnsRef.current;
      const gapTurn = gapRecoveryStateRef.current.turnIndex;
      const prevGapTurnLen = gapTurn !== null
        ? (prevTurns.find((t) => t.turnIndex === gapTurn)?.assistantMarkdown.length ?? -1)
        : -1;
      const nextGapTurnLen = gapTurn !== null
        ? (payload.turns.find((t) => t.turnIndex === gapTurn)?.assistantMarkdown.length ?? -1)
        : -1;
      const advancedProgress =
        (typeof payload.snapshotSeq === "number" && payload.snapshotSeq > prevSnapshotSeq)
        || (gapTurn !== null && nextGapTurnLen > prevGapTurnLen);

      if (typeof payload.snapshotSeq === "number") {
        if (payload.snapshotSeq > snapshotSeqRef.current) {
          snapshotSeqRef.current = payload.snapshotSeq;
        }
        if (payload.snapshotSeq > lastSeqRef.current) {
          lastSeqRef.current = payload.snapshotSeq;
        }
      }
      replayTurnIndexRef.current = null;
      reconnectAttemptsRef.current = 0;
      if (advancedProgress) {
        gapRecoveryStateRef.current = { turnIndex: null, attempts: 0, paused: false };
      }
      updateRun(payload.run);
      updateTurns(payload.turns);
      updatePendingPermissions(payload.pendingPermissions ?? []);
      setLoading(false);
      setReconnecting(false);
      setStreamError(null);
      onRunSummaryChangeRef.current?.(payload.run);
    };

    const scheduleGapRecovery = (turnIndex: number) => {
      const state = gapRecoveryStateRef.current;
      if (state.turnIndex !== turnIndex) {
        gapRecoveryStateRef.current = { turnIndex, attempts: 0, paused: false };
      }
      const current = gapRecoveryStateRef.current;
      if (current.paused || current.attempts >= MAX_GAP_RECOVERY_ATTEMPTS) {
        gapRecoveryStateRef.current = { ...current, paused: true };
        setReconnecting(false);
        return;
      }
      const attempt = current.attempts;
      gapRecoveryStateRef.current = { turnIndex, attempts: attempt + 1, paused: false };
      setReconnecting(true);
      source?.close();
      if (attempt === 0) {
        setReconnectNonce((n) => n + 1);
      } else {
        const delayMs = BASE_GAP_RECOVERY_DELAY_MS * Math.pow(2, attempt - 1);
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          if (!closed) setReconnectNonce((n) => n + 1);
        }, delayMs);
      }
    };

    const handleTextDelta = (event: Event) => {
      if (closed) return;
      const msg = event as MessageEvent<string>;
      const payload = parseData<AgentStreamTextDeltaPayload>(msg.data);
      if (!payload || typeof payload.delta !== "string") return;

      const currentTurns = turnsRef.current;
      const idx = currentTurns.findIndex((t) => t.turnIndex === payload.turnIndex);
      if (idx === -1) {
        scheduleGapRecovery(payload.turnIndex);
        return;
      }
      const current = currentTurns[idx];
      const currentLen = current.assistantMarkdown.length;
      if (payload.offset === currentLen) {
        gapRecoveryStateRef.current = { turnIndex: payload.turnIndex, attempts: 0, paused: false };
        updateTurns((prev) => {
          const targetIdx = prev.findIndex((t) => t.turnIndex === payload.turnIndex);
          if (targetIdx === -1) return prev;
          const updated = [...prev];
          updated[targetIdx] = {
            ...updated[targetIdx],
            assistantMarkdown: updated[targetIdx].assistantMarkdown + payload.delta,
          };
          return updated;
        });
        return;
      }
      if (payload.offset > currentLen) {
        scheduleGapRecovery(payload.turnIndex);
      }
    };

    const persistedTypes = [
      "run_started",
      "turn_started",
      "skill_status_updated",
      "tool_call",
      "tool_result",
      "permission_request",
      "permission_resolved",
      "turn_completed",
      "run_completed",
      "run_failed",
      "run_cancelled",
    ] as const;

    const handlePersisted = (eventType: string) => (event: Event) => {
      if (closed) return;
      const msg = event as MessageEvent<string>;
      const payload = parseData<Record<string, unknown>>(msg.data);
      if (!payload) return;
      const parsedId = msg.lastEventId ? Number(msg.lastEventId) : NaN;
      const seq = Number.isSafeInteger(parsedId) && parsedId > 0 ? parsedId : null;
      applyPersistedEvent(eventType, seq, payload);
    };

    const connectStream = async () => {
      await ensureLocalSession().catch(() => false);
      if (closed) return;
      const url = buildAgentRunStreamUrl(runId, lastSeqRef.current);
      source = new EventSource(url, { withCredentials: true });

      source.addEventListener("snapshot", handleSnapshot);
      source.addEventListener("text_delta", handleTextDelta);
      for (const type of persistedTypes) {
        source.addEventListener(type, handlePersisted(type));
      }

      source.onerror = () => {
        if (closed) return;
        const currentRun = runRef.current;
        if (currentRun && isTerminalStatus(currentRun.status)) {
          source?.close();
          return;
        }
        if (source && source.readyState === 2) {
          source.close();
          void (async () => {
            try {
              const probe = await getAgentRunDetail(runId, { afterSeq: lastSeqRef.current, eventLimit: 1 });
              if (closed) return;
              if (probe?.run && isTerminalStatus(probe.run.status)) {
                await loadDetailFallback();
                return;
              }
            } catch (err) {
              if (closed) return;
              if (isNonRetryableStreamProbeError(err)) {
                setLoading(false);
                setReconnecting(false);
                setStreamError(err.message || "会话不存在或无权访问");
                return;
              }
            }
            if (closed) return;
            const attempt = reconnectAttemptsRef.current;
            if (attempt >= MAX_SSE_RECONNECT_ATTEMPTS) {
              setReconnecting(false);
              setLoading(false);
              setStreamError("实时连接多次中断，请稍后重试或重新打开抽屉");
              return;
            }
            reconnectAttemptsRef.current = attempt + 1;
            setReconnecting(true);
            const delayMs = INITIAL_SSE_RECONNECT_DELAY_MS * Math.pow(2, attempt);
            reconnectTimer = setTimeout(() => {
              if (!closed) setReconnectNonce((n) => n + 1);
            }, delayMs);
          })();
        } else {
          setReconnecting(true);
        }
      };
    };

    void connectStream();

    return () => {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      fallbackController?.abort();
      source?.close();
    };
  }, [open, runId, reconnectNonce, applyPersistedEvent, updatePendingPermissions, updateRun, updateTurns]);

  const contextPresentation = useMemo(
    () => (run ? getRunContextPresentation(run, activeEmailId, activeThreadId) : null),
    [run, activeEmailId, activeThreadId],
  );

  const tracesByTurn = useMemo(() => {
    const map = new Map<number, ToolTraceEntry[]>();
    for (const trace of traces) {
      const list = map.get(trace.turnIndex);
      if (list) list.push(trace);
      else map.set(trace.turnIndex, [trace]);
    }
    return map;
  }, [traces]);

  const lastCompletedTurn = useMemo(() => {
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      if (turns[i].status === "completed" && turns[i].assistantMarkdown.trim().length > 0) {
        return turns[i];
      }
    }
    return null;
  }, [turns]);

  const lastFailedTurn = useMemo(() => {
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      if (turns[i].status === "failed") {
        return turns[i];
      }
    }
    return turns[turns.length - 1] ?? null;
  }, [turns]);

  const handlePermissionDecision = useCallback(async (reqId: string, decision: PermissionDecision) => {
    const currentRun = runRef.current;
    if (!currentRun) return;
    const targetRunId = currentRun.runId;
    const key = `${targetRunId}:${reqId}`;
    if (submittingPermissionIdsRef.current.has(key)) return;
    submittingPermissionIdsRef.current.add(key);
    setSubmittingPermissionIds((prev) => (prev[reqId] ? prev : { ...prev, [reqId]: true }));
    const removePermissionCard = () => {
      const remaining = updatePendingPermissions((prev) => prev.filter((p) => p.reqId !== reqId));
      if (remaining.length === 0 && runRef.current?.status === "waiting_permission") {
        const nextRun = updateRun((current) =>
          current && current.status === "waiting_permission"
            ? { ...current, status: "running" }
            : current,
        );
        if (nextRun) onRunSummaryChangeRef.current?.(nextRun);
      }
    };
    try {
      await resolveAgentPermission(targetRunId, reqId, decision);
      if (!mountedRef.current || !openRef.current || activeRunIdRef.current !== targetRunId) return;
      removePermissionCard();
    } catch (err) {
      if (!mountedRef.current || !openRef.current || activeRunIdRef.current !== targetRunId) return;
      if (err instanceof AgentApiError && err.status === 409) {
        removePermissionCard();
      }
      setStreamError(err instanceof Error ? err.message : "提交审批结果失败");
    } finally {
      submittingPermissionIdsRef.current.delete(key);
      if (mountedRef.current && activeRunIdRef.current === targetRunId) {
        setSubmittingPermissionIds((prev) => {
          if (!prev[reqId]) return prev;
          const next = { ...prev };
          delete next[reqId];
          return next;
        });
      }
    }
  }, [updatePendingPermissions, updateRun]);

  const onPermissionDecision = useCallback(
    (reqId: string, decision: PermissionDecision) => {
      void handlePermissionDecision(reqId, decision);
    },
    [handlePermissionDecision],
  );

  const handleCancelRun = async () => {
    const currentRun = runRef.current;
    if (!currentRun || cancellingRef.current || cancelling) return;
    const targetRunId = currentRun.runId;
    const epoch = runEpochRef.current;
    cancellingRef.current = true;
    setCancelling(true);
    try {
      const res = await cancelAgentRun(targetRunId);
      if (!mountedRef.current || !openRef.current || activeRunIdRef.current !== targetRunId || epoch !== runEpochRef.current) return;
      updatePendingPermissions([]);
      const now = new Date().toISOString();
      updateTurns((prev) =>
        prev.map((t) =>
          isTerminalStatus(t.status) ? t : { ...t, status: res.status, completedAt: t.completedAt ?? now },
        ),
      );
      const nextRun = updateRun((prev) => {
        if (!prev || prev.runId !== targetRunId) return prev;
        return { ...prev, status: res.status };
      });
      if (nextRun) onRunSummaryChangeRef.current?.(nextRun);
      if (isTerminalStatus(res.status)) {
        try {
          const detail = await getAgentRunDetail(targetRunId, { afterSeq: 0, eventLimit: 200 });
          if (!mountedRef.current || !openRef.current || activeRunIdRef.current !== targetRunId || epoch !== runEpochRef.current) return;
          if (continuingRef.current) return;
          if (detail?.run && (detail.run.latestTurnIndex ?? 0) < (runRef.current?.latestTurnIndex ?? 0)) return;
          if (detail?.run) {
            updateRun(detail.run);
            onRunSummaryChangeRef.current?.(detail.run);
          }
          if (Array.isArray(detail?.turns)) {
            updateTurns(detail.turns);
          }
          if (Array.isArray(detail?.pendingPermissions)) {
            updatePendingPermissions(detail.pendingPermissions);
          }
        } catch {
          // Keep settled terminal state if hydrating final detail fails.
        }
      }
    } catch (err) {
      if (!mountedRef.current || !openRef.current || activeRunIdRef.current !== targetRunId || epoch !== runEpochRef.current) return;
      setStreamError(err instanceof Error ? err.message : "取消任务失败");
    } finally {
      if (epoch === runEpochRef.current) {
        cancellingRef.current = false;
        if (mountedRef.current && activeRunIdRef.current === targetRunId) {
          setCancelling(false);
        }
      }
    }
  };

  const handleFollowUpSubmit = useCallback(async (trimmedPrompt: string): Promise<boolean> => {
    const currentRun = runRef.current;
    if (!currentRun || !trimmedPrompt || continuingRef.current || cancellingRef.current) return false;
    const targetRunId = currentRun.runId;
    const epoch = runEpochRef.current;
    continuingRef.current = true;
    setSubmittingFollowUp(true);
    setStreamError(null);
    try {
      const res = await continueAgentRun(targetRunId, {
        clientRequestId: generateClientRequestId(),
        prompt: trimmedPrompt,
      });
      if (!mountedRef.current || !openRef.current || activeRunIdRef.current !== targetRunId || epoch !== runEpochRef.current) return false;
      reconnectAttemptsRef.current = 0;
      gapRecoveryStateRef.current = { turnIndex: null, attempts: 0, paused: false };
      updateRun(res.run);
      onRunSummaryChangeRef.current?.(res.run);
      updateTurns((prev) => {
        const exists = prev.some((t) => t.turnIndex === res.turn.turnIndex);
        return exists ? prev.map((t) => (t.turnIndex === res.turn.turnIndex ? res.turn : t)) : [...prev, res.turn];
      });
      // Reconnect SSE if previous connection closed on terminal run.
      setReconnectNonce((n) => n + 1);
      return true;
    } catch (err) {
      if (!mountedRef.current || !openRef.current || activeRunIdRef.current !== targetRunId || epoch !== runEpochRef.current) return false;
      setStreamError(err instanceof Error ? err.message : "发送追问失败");
      return false;
    } finally {
      if (epoch === runEpochRef.current && activeRunIdRef.current === targetRunId) {
        continuingRef.current = false;
      }
      if (mountedRef.current && epoch === runEpochRef.current && activeRunIdRef.current === targetRunId) {
        setSubmittingFollowUp(false);
      }
    }
  }, [updateRun, updateTurns]);

  const handleRetryFailedTurn = async () => {
    const currentRun = runRef.current;
    if (!currentRun || retrying || continuingRef.current || cancellingRef.current) return;
    const targetRunId = currentRun.runId;
    const epoch = runEpochRef.current;
    const retryPrompt = lastFailedTurn?.userPrompt?.trim() || slotContext?.prompt?.trim() || "";
    if (!retryPrompt) return;
    continuingRef.current = true;
    setRetrying(true);
    setStreamError(null);
    try {
      const res = await continueAgentRun(targetRunId, {
        clientRequestId: generateClientRequestId(),
        prompt: retryPrompt,
      });
      if (!mountedRef.current || !openRef.current || activeRunIdRef.current !== targetRunId || epoch !== runEpochRef.current) return;
      reconnectAttemptsRef.current = 0;
      gapRecoveryStateRef.current = { turnIndex: null, attempts: 0, paused: false };
      updateRun(res.run);
      onRunSummaryChangeRef.current?.(res.run);
      updateTurns((prev) => {
        const exists = prev.some((t) => t.turnIndex === res.turn.turnIndex);
        return exists ? prev.map((t) => (t.turnIndex === res.turn.turnIndex ? res.turn : t)) : [...prev, res.turn];
      });
      setReconnectNonce((n) => n + 1);
    } catch (err) {
      if (!mountedRef.current || !openRef.current || activeRunIdRef.current !== targetRunId || epoch !== runEpochRef.current) return;
      setStreamError(err instanceof Error ? err.message : "重试本轮失败");
    } finally {
      if (epoch === runEpochRef.current && activeRunIdRef.current === targetRunId) {
        continuingRef.current = false;
      }
      if (mountedRef.current && epoch === runEpochRef.current && activeRunIdRef.current === targetRunId) {
        setRetrying(false);
      }
    }
  };

  const handleCopyFallbackPrompt = async (text: string) => {
    if (!text) return;
    const ok = await copyPromptToClipboard(text);
    if (!mountedRef.current) return;
    setCopyFeedback(ok ? "已复制到剪贴板" : "复制失败，请重试");
    if (copyFeedbackTimerRef.current) {
      clearTimeout(copyFeedbackTimerRef.current);
    }
    copyFeedbackTimerRef.current = setTimeout(() => {
      copyFeedbackTimerRef.current = null;
      if (!mountedRef.current) return;
      setCopyFeedback(null);
    }, 2000);
  };

  const handleInsertTurnReply = useCallback(
    (turn: AgentTurnDto) => {
      const currentRun = runRef.current;
      if (
        !currentRun
        || !contextPresentation?.replyDraft.enabled
        || contextPresentation.replyDraft.targetEmailId === null
      ) {
        return;
      }
      const extractedText = extractMailReplyDraftText(turn.assistantMarkdown);
      onInsertReplyDraft?.({
        emailId: contextPresentation.replyDraft.targetEmailId,
        extractedText,
        run: currentRun,
        turn,
      });
    },
    [contextPresentation?.replyDraft, onInsertReplyDraft],
  );

  const handleStartNewAnalysis = () => {
    if (!slotContext?.prompt || !onStartNewRun) return;
    void onStartNewRun({
      sourceKind: slotContext.sourceKind,
      prompt: slotContext.prompt,
      meta: slotContext.meta,
      resetKey: slotContext.resetKey,
    });
  };

  const isBusyRun = run?.status === "running" || run?.status === "waiting_permission";
  const drawerTitle = activeProvider ? `${activeProvider.displayName} 协作分析` : "AI Agent 协作分析";
  const drawerSubtitle = contextPresentation?.subtitle
    ?? (slotContext?.meta?.title ? `${slotContext.meta.title}` : "本地受控会话分析");

  const statusBadge = run ? formatRunStatusBadge(run.status) : null;
  const fallbackPrompt = launchError?.prompt || lastFailedTurn?.userPrompt || slotContext?.prompt || "";

  return (
    <SideDrawer
      open={open}
      width="wide"
      title={drawerTitle}
      subtitle={drawerSubtitle}
      onClose={onClose}
      closeLabel="关闭 Agent 抽屉"
      className="agent-run-drawer"
    >
      <div className="agent-run-drawer__shell" data-testid="agent-run-drawer">
        {/* Top Historical Run Selector + New Analysis */}
        <div className="agent-run-drawer__toolbar">
          <select
            className="zy-select zy-select--sm agent-run-drawer__history-select"
            aria-label="切换历史分析会话"
            data-testid="agent-run-history-select"
            value={run?.runId ?? runId ?? ""}
            onChange={(event) => {
              const nextId = event.target.value;
              if (nextId && nextId !== runId) {
                onSelectRunId?.(nextId);
              }
            }}
          >
            {historyItems.length === 0 && (
              <option value="">暂无历史分析会话</option>
            )}
            {run && !historyItems.some((item) => item.runId === run.runId) && (
              <option value={run.runId}>
                当前会话 · {run.title || run.runId}
              </option>
            )}
            {historyItems.map((item) => (
              <option key={item.runId} value={item.runId}>
                {item.title || item.runId}（{formatRunStatusBadge(item.status).label}）
              </option>
            ))}
          </select>
          {slotContext?.prompt && onStartNewRun && (
            <button
              type="button"
              className="btn btn-xs btn-secondary"
              data-testid="agent-run-new-btn"
              disabled={isBusyRun}
              onClick={handleStartNewAnalysis}
            >
              新建分析
            </button>
          )}
        </div>

        {/* Status & Transport Row */}
        {run && statusBadge && (
          <div className="agent-run-drawer__status-row">
            <div className="agent-run-drawer__badges">
              <StatusBadge tone={statusBadge.tone} size="sm" shape="pill">
                {statusBadge.label}
              </StatusBadge>
              <StatusBadge tone={run.transport === "acp" ? "info" : "warning"} size="sm" shape="pill">
                {run.transport === "acp" ? "ACP 完整模式" : "Headless 只读模式"}
              </StatusBadge>
              {run.skillReady && (
                <StatusBadge tone="success" size="sm" shape="pill">
                  zy-mail Skill 已加载
                </StatusBadge>
              )}
            </div>
            {isBusyRun && (
              <button
                type="button"
                className="btn btn-xs btn-danger"
                data-testid="agent-run-cancel-btn"
                disabled={cancelling}
                aria-busy={cancelling || undefined}
                onClick={() => void handleCancelRun()}
              >
                {cancelling ? "正在停止…" : "停止运行"}
              </button>
            )}
          </div>
        )}

        {/* SSE Reconnecting Banner */}
        {reconnecting && (
          <div className="agent-run-drawer__reconnecting" role="status" data-testid="agent-run-reconnecting">
            实时连接中断，正在同步最新进度…
          </div>
        )}

        {/* Background View Mismatch Banner */}
        {contextPresentation?.mismatch && (
          <div className="agent-run-drawer__banner" role="status" data-testid="agent-run-mismatch-banner">
            <span>{contextPresentation.mismatch.label}</span>
            <button
              type="button"
              className="btn btn-xs btn-secondary"
              data-testid="agent-run-switch-back-btn"
              onClick={() => {
                const m = contextPresentation.mismatch!;
                if (m.kind === "thread" && m.threadId) {
                  onSwitchToThread?.(m.threadId, m.emailId);
                } else if (m.emailId != null) {
                  onSwitchToEmail?.(m.emailId);
                }
              }}
            >
              {contextPresentation.mismatch.buttonLabel}
            </button>
          </div>
        )}

        {/* Launch Error (e.g., 403 SPAM_BLOCKED after quick connect) */}
        {launchError && !run && (
          <Callout tone="danger" live="assertive" data-testid="agent-run-launch-error">
            <div>
              <strong>无法启动分析</strong>
              {launchError.code ? `（${launchError.code}）` : ""}：{launchError.message}
            </div>
            <div className="agent-run-drawer__error-actions">
              {fallbackPrompt && (
                <button
                  type="button"
                  className="btn btn-xs btn-secondary"
                  onClick={() => void handleCopyFallbackPrompt(fallbackPrompt)}
                >
                  仅复制提示词
                </button>
              )}
              {onOpenAgentHub && (
                <button
                  type="button"
                  className="btn btn-xs btn-ghost"
                  onClick={onOpenAgentHub}
                >
                  打开 AI Agent 接入中心
                </button>
              )}
            </div>
          </Callout>
        )}

        {/* Generic stream/action error */}
        {streamError && (
          <Callout tone="danger" live="assertive">
            {streamError}
          </Callout>
        )}

        {/* Loading State */}
        {loading && !run && !launchError && (
          <div className="agent-run-drawer__loading" role="status" data-testid="agent-run-loading">
            <span>正在启动 {activeProvider?.displayName ?? "Agent"} 会话…</span>
            <div className="agent-run-drawer__skeleton" />
            <div className="agent-run-drawer__skeleton agent-run-drawer__skeleton--short" />
          </div>
        )}

        {/* Empty State */}
        {!loading && !run && !launchError && (
          <div className="agent-run-drawer__empty" data-testid="agent-run-empty">
            <h3 className="agent-run-drawer__empty-title">准备开始协作分析</h3>
            <p className="agent-run-drawer__empty-desc">
              当前模式：{activeProvider?.activeTransport === "headless" ? "Headless 只读模式" : "ACP 完整模式"}。
              点击下方按钮基于当前上下文发起新分析。
            </p>
            {slotContext?.prompt && onStartNewRun && (
              <div>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={handleStartNewAnalysis}
                >
                  立即开始分析
                </button>
              </div>
            )}
          </div>
        )}

        {/* Turns List */}
        {run && (
          <div className="agent-run-drawer__turns" data-testid="agent-run-turns">
            {turns.length === 0 && isBusyRun && (
              <div className="agent-run-drawer__loading" role="status">
                <span>正在等待 {activeProvider?.displayName ?? "Agent"} 首字输出…</span>
                <div className="agent-run-drawer__skeleton" />
                <div className="agent-run-drawer__skeleton agent-run-drawer__skeleton--short" />
              </div>
            )}

            {turns.map((turn) => (
              <AgentTurnCard
                key={turn.turnId || `turn-${turn.turnIndex}`}
                turn={turn}
                turnTraces={tracesByTurn.get(turn.turnIndex) ?? EMPTY_TRACES}
                replyDraft={contextPresentation?.replyDraft ?? null}
                onInsertTurnReply={handleInsertTurnReply}
              />
            ))}
          </div>
        )}

        {/* Run Failed Callout with Retry Turn + Copy Prompt */}
        {run && run.status === "failed" && (
          <Callout tone="danger" live="assertive" data-testid="agent-run-error-callout">
            <div>
              <strong>执行失败</strong>
              {run.errorCode ? `（${run.errorCode}）` : ""}：{run.errorMessage || "Agent 未能完成本轮任务"}
              {run.errorCode === "AGENT_AUTH_REQUIRED" && (
                <span> — 请先在对应客户端完成登录后点击「重试本轮」。</span>
              )}
            </div>
            <div className="agent-run-drawer__error-actions">
              <button
                type="button"
                className="btn btn-xs btn-primary"
                data-testid="agent-run-retry-turn-btn"
                disabled={retrying || submittingFollowUp || cancelling || !fallbackPrompt}
                aria-busy={retrying || undefined}
                onClick={() => void handleRetryFailedTurn()}
              >
                {retrying ? "正在重试…" : "重试本轮"}
              </button>
              {fallbackPrompt && (
                <button
                  type="button"
                  className="btn btn-xs btn-secondary"
                  onClick={() => void handleCopyFallbackPrompt(fallbackPrompt)}
                >
                  仅复制提示词
                </button>
              )}
            </div>
          </Callout>
        )}

        {/* Inline WCAG AA Permission Approval Cards */}
        <PermissionApprovalList
          open={open}
          pendingPermissions={pendingPermissions}
          submittingPermissionIds={submittingPermissionIds}
          onDecision={onPermissionDecision}
        />

        {/* Artifacts & Reply Backfill Bar */}
        {run && (
          <div className="agent-run-drawer__artifacts" data-testid="agent-run-artifacts">
            {run.artifacts.draftIds.map((draftId) => (
              <button
                key={draftId}
                type="button"
                className="btn btn-xs btn-tint-blue"
                data-testid={`agent-artifact-draft-${draftId}`}
                onClick={() => onOpenDraft?.(draftId)}
              >
                打开待审草稿
              </button>
            ))}
            {run.artifacts.todoIds.map((todoId) => (
              <button
                key={todoId}
                type="button"
                className="btn btn-xs btn-tint-green"
                data-testid={`agent-artifact-todo-${todoId}`}
                onClick={() => onOpenTodo?.(todoId)}
              >
                查看关联待办 #{todoId}
              </button>
            ))}
            {contextPresentation?.replyDraft.visible && (
              <button
                type="button"
                className="btn btn-xs btn-secondary"
                data-testid="agent-run-insert-reply-btn"
                disabled={!contextPresentation.replyDraft.enabled || !lastCompletedTurn}
                title={contextPresentation.replyDraft.disabledReason}
                onClick={() => {
                  if (!contextPresentation.replyDraft.enabled || !lastCompletedTurn || contextPresentation.replyDraft.targetEmailId === null) {
                    return;
                  }
                  const extractedText = extractMailReplyDraftText(lastCompletedTurn.assistantMarkdown);
                  onInsertReplyDraft?.({
                    emailId: contextPresentation.replyDraft.targetEmailId,
                    extractedText,
                    run,
                    turn: lastCompletedTurn,
                  });
                }}
              >
                填入回复草稿
              </button>
            )}
            {lastCompletedTurn && (
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                onClick={() => void handleCopyFallbackPrompt(lastCompletedTurn.assistantMarkdown)}
              >
                复制结果
              </button>
            )}
            {copyFeedback && <span role="status">{copyFeedback}</span>}
          </div>
        )}

        {/* Follow-up Composer */}
        {run && (
          <FollowUpComposer
            runId={run.runId}
            isBusyRun={isBusyRun}
            submitting={submittingFollowUp || retrying || cancelling}
            onSubmitPrompt={handleFollowUpSubmit}
          />
        )}
      </div>
    </SideDrawer>
  );
}
