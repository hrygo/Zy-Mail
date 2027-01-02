import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ConfirmModal } from "./components/ConfirmModal";
import {
  fallbackRuntimeSurface,
  hasTauriBridge,
  invokeDesktopCommand,
} from "./utils/hostSurface";

export type AgentHandoffSourceKind =
  | "email"
  | "thread"
  | "attachment"
  | "all_attachments"
  | "daily_schedule";

export type SourceKind = AgentHandoffSourceKind;

export type AgentProviderId =
  | "workbuddy"
  | "codex"
  | "claude"
  | "antigravity"
  | "opencode";

export const AGENT_PROVIDER_ORDER: readonly AgentProviderId[] = [
  "workbuddy",
  "codex",
  "claude",
  "antigravity",
  "opencode",
] as const;

export type AgentTransport = "acp" | "headless";
export type RunStatus = "running" | "waiting_permission" | "completed" | "failed" | "cancelled";
export type PermissionDecision = "allow_once" | "allow_session" | "deny";
export type PermissionResolvedReason =
  | "user_allow_once"
  | "user_allow_session"
  | "user_deny"
  | "timeout"
  | "rate_limited"
  | "cancelled";

export type ProviderRuntimeHealth = "acp_ready" | "headless_ready" | "outdated_binary" | "not_installed";
export type ProviderAuthHealth = "verified" | "likely_ready" | "auth_required" | "unknown";
export type ProviderCliHealth = "ready" | "needs_fix" | "conflict";
export type ProviderSkillHealth = "current" | "outdated" | "missing";

export interface ProviderStatusDto {
  providerId: AgentProviderId;
  displayName: string;
  priority: number;
  enabled: boolean;
  isDefault: boolean;
  preferredTransport: AgentTransport;
  activeTransport: AgentTransport | null;
  customBinaryPath: string | null;
  minVersionHint: string;
  installPageUrl: string;
  acpUpgradeCommand: string | null;
  health: {
    runtime: ProviderRuntimeHealth;
    auth: ProviderAuthHealth;
    cli: ProviderCliHealth;
    skill: ProviderSkillHealth;
    cliFixCommand: string | null;
    loginHint: string | null;
  };
}

export interface AgentArtifactsDto {
  draftIds: string[];
  todoIds: number[];
}

export interface AgentUsageDto {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface AgentRunSummaryDto {
  runId: string;
  providerId: AgentProviderId;
  transport: AgentTransport;
  sourceKind: SourceKind;
  emailId: number | null;
  emailIds: number[];
  threadId: string | null;
  attachmentId: number | null;
  title: string;
  status: RunStatus;
  latestTurnIndex: number;
  artifacts: AgentArtifactsDto;
  errorCode: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface AgentRunDto extends AgentRunSummaryDto {
  skillReady: boolean;
  errorMessage: string | null;
}

export interface AgentTurnDto {
  turnId: string;
  runId: string;
  turnIndex: number;
  sessionReset: boolean;
  userPrompt: string;
  assistantMarkdown: string;
  status: RunStatus;
  stopReason: string | null;
  usage: AgentUsageDto | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface PendingPermissionDto {
  reqId: string;
  runId: string;
  turnIndex: number;
  scopeKey: string;
  title: string;
  commandDisplay: string;
  createdAt: string;
  expiresAt: string;
}

export type AgentRunEventType =
  | "run_started"
  | "turn_started"
  | "skill_status_updated"
  | "tool_call"
  | "tool_result"
  | "permission_request"
  | "permission_resolved"
  | "turn_completed"
  | "run_completed"
  | "run_failed"
  | "run_cancelled";

export interface AgentRunEventDto {
  seq: number;
  runId: string;
  turnIndex: number;
  eventType: AgentRunEventType;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface AgentsListResponse {
  defaultProviderId: AgentProviderId | null;
  isDesktopShell: boolean;
  providers: ProviderStatusDto[];
}

export interface AgentConnectResponse {
  provider: ProviderStatusDto;
  handshake: {
    transport: AgentTransport;
    protocolVersion?: number;
    latencyMs: number;
  };
}

export interface AgentDisconnectResponse {
  ok: true;
  defaultProviderId: AgentProviderId | null;
}

export interface AgentSetDefaultResponse {
  ok: true;
  defaultProviderId: AgentProviderId;
}

export interface AgentRunCreateResponse {
  run: AgentRunDto;
  turn: AgentTurnDto;
  deduplicated: boolean;
}

export interface AgentRunContinueResponse {
  run: AgentRunDto;
  turn: AgentTurnDto;
  sessionReset: boolean;
  deduplicated: boolean;
}

export interface AgentRunDetailResponse {
  run: AgentRunDto;
  turns: AgentTurnDto[];
  events: AgentRunEventDto[];
  eventsHasMore: boolean;
  pendingPermissions: PendingPermissionDto[];
}

export interface AgentRunListResponse {
  items: AgentRunSummaryDto[];
  nextCursor: string | null;
}

export interface AgentPermissionResolveResponse {
  ok: true;
  status: RunStatus;
}

export interface AgentRunCancelResponse {
  ok: true;
  status: "cancelled" | "completed" | "failed";
}

export interface AgentStreamSnapshotPayload {
  snapshotSeq: number;
  run: AgentRunDto;
  turns: AgentTurnDto[];
  pendingPermissions: PendingPermissionDto[];
}

export interface AgentStreamTextDeltaPayload {
  turnIndex: number;
  offset: number;
  delta: string;
}

export interface AgentHandoffMeta {
  title?: string;
  emailId?: number;
  emailIds?: number[];
  threadId?: string;
  attachmentId?: number;
}

export interface AgentHandoffResult {
  ok: boolean;
  delivery: "draft" | "clipboard" | "cancelled" | "rejected";
  reason?: string;
}

export interface AgentApiErrorPayload {
  code?: string;
  message?: string;
  details?: Record<string, unknown>;
  request_id?: string;
  retryable?: boolean;
}

export class AgentApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;
  readonly requestId?: string;

  constructor(status: number, payload: AgentApiErrorPayload, fallbackMessage?: string) {
    super(payload.message || fallbackMessage || `请求失败（HTTP ${status}）`);
    this.name = "AgentApiError";
    this.status = status;
    this.code = payload.code || "AGENT_REQUEST_FAILED";
    this.retryable = Boolean(payload.retryable);
    this.details = payload.details;
    this.requestId = payload.request_id;
  }
}

export type DesktopCliWrapperState =
  | "installed"
  | "not_installed"
  | "needs_renewal"
  | "corrupt"
  | "conflict";

export interface DesktopCliWrapperStatus {
  state: DesktopCliWrapperState;
  wrapperPath?: string;
  wrapperDir?: string;
  inPath?: boolean;
  detail?: string | null;
}

export type DesktopInvokeFn = <T = unknown>(
  cmd: string,
  args?: Record<string, unknown>,
) => Promise<T>;

export interface EnsureDesktopCliWrapperResult {
  ok: boolean;
  state?: DesktopCliWrapperState;
  skipped?: boolean;
  cancelled?: boolean;
  error?: string;
}

export interface AgentRunsSlotQuery {
  sourceKind: SourceKind;
  emailId?: number;
  threadId?: string;
  threadIdNull?: "1";
  attachmentId?: number;
}

const CLIPBOARD_WRITE_TIMEOUT_MS = 1200;

function toPositiveInteger(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
    }
  }
  return undefined;
}

export function normalizeDailyScheduleEmailIds(
  emailIds?: readonly unknown[] | null,
): number[] {
  if (!Array.isArray(emailIds) || emailIds.length === 0) return [];
  const seen = new Set<number>();
  const normalized: number[] = [];
  for (const item of emailIds) {
    if (typeof item === "number" && Number.isSafeInteger(item) && item > 0 && !seen.has(item)) {
      seen.add(item);
      normalized.push(item);
    }
  }
  return normalized;
}

function normalizeSlotId(value: unknown): number | string | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
    }
    return trimmed;
  }
  return null;
}

/**
 * Collision-free JSON.stringify tuple slot key dispatched by sourceKind.
 * Strictly 1-to-1 aligned with GET /api/agent-runs query parameters (07 §8.1).
 */
export function computeActiveSlotKey(
  sourceKind: SourceKind,
  meta?: AgentHandoffMeta,
  resetKey?: string | number,
): string {
  switch (sourceKind) {
    case "email":
      return JSON.stringify(["email", normalizeSlotId(meta?.emailId) ?? normalizeSlotId(resetKey) ?? null]);
    case "all_attachments":
      return JSON.stringify(["all_attachments", normalizeSlotId(meta?.emailId) ?? normalizeSlotId(resetKey) ?? null]);
    case "attachment":
      return JSON.stringify(["attachment", normalizeSlotId(meta?.attachmentId) ?? null]);
    case "thread": {
      const tid = typeof meta?.threadId === "string" ? meta.threadId.trim() : "";
      if (tid.length > 0) {
        return JSON.stringify(["thread", "tid", tid]);
      }
      return JSON.stringify(["thread", "eid", normalizeSlotId(meta?.emailId) ?? normalizeSlotId(resetKey) ?? null]);
    }
    case "daily_schedule":
      return JSON.stringify(["daily_schedule"]);
  }
}

export function computeSlotKeyFromRun(
  run: Pick<AgentRunSummaryDto, "sourceKind" | "emailId" | "threadId" | "attachmentId">,
): string {
  return computeActiveSlotKey(run.sourceKind, {
    emailId: run.emailId ?? undefined,
    threadId: run.threadId ?? undefined,
    attachmentId: run.attachmentId ?? undefined,
  });
}

/**
 * Build the exact GET /api/agent-runs query parameters matching a slot key.
 * Preserves 1-to-1 bijection including threadIdNull="1" for orphan single-mail threads.
 */
export function buildAgentRunsQueryForSlot(
  sourceKind: SourceKind,
  meta?: AgentHandoffMeta,
  resetKey?: string | number,
): AgentRunsSlotQuery {
  switch (sourceKind) {
    case "email": {
      const emailId = toPositiveInteger(meta?.emailId) ?? toPositiveInteger(resetKey);
      return emailId !== undefined ? { sourceKind: "email", emailId } : { sourceKind: "email" };
    }
    case "all_attachments": {
      const emailId = toPositiveInteger(meta?.emailId) ?? toPositiveInteger(resetKey);
      return emailId !== undefined
        ? { sourceKind: "all_attachments", emailId }
        : { sourceKind: "all_attachments" };
    }
    case "attachment": {
      const attachmentId = toPositiveInteger(meta?.attachmentId);
      return attachmentId !== undefined
        ? { sourceKind: "attachment", attachmentId }
        : { sourceKind: "attachment" };
    }
    case "thread": {
      const tid = typeof meta?.threadId === "string" ? meta.threadId.trim() : "";
      if (tid.length > 0) {
        return { sourceKind: "thread", threadId: tid };
      }
      const emailId = toPositiveInteger(meta?.emailId) ?? toPositiveInteger(resetKey);
      return emailId !== undefined
        ? { sourceKind: "thread", emailId, threadIdNull: "1" }
        : { sourceKind: "thread", threadIdNull: "1" };
    }
    case "daily_schedule":
      return { sourceKind: "daily_schedule" };
  }
}

export function generateClientRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const rand = Math.random().toString(16).slice(2, 10);
  return `req_${Date.now().toString(36)}_${rand}`;
}

export function getTauriInvoke(): DesktopInvokeFn | null {
  if (!hasTauriBridge()) return null;
  return <T = unknown>(cmd: string, args?: Record<string, unknown>) =>
    invokeDesktopCommand<T>(cmd, args, fallbackRuntimeSurface()) as Promise<T>;
}

/**
 * 5-state desktop CLI wrapper pre-connect convergence (03 §4.1–§4.2).
 * Only invoked when Tauri desktop bridge is available; strictly switches on
 * `get_cli_wrapper_status().state`. Aborts immediately on conflict cancel or error
 * without calling `/api/agents/:providerId/connect`.
 */
export async function ensureDesktopCliWrapperReady(options: {
  invoke?: DesktopInvokeFn | null;
  confirmConflict: (status: DesktopCliWrapperStatus) => Promise<boolean>;
}): Promise<EnsureDesktopCliWrapperResult> {
  const invoker = options.invoke !== undefined ? options.invoke : getTauriInvoke();
  if (!invoker) {
    return { ok: true, state: "installed", skipped: true };
  }

  let status: DesktopCliWrapperStatus;
  try {
    status = await invoker<DesktopCliWrapperStatus>("get_cli_wrapper_status");
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err || "无法检测 zy-mail CLI Wrapper 状态"),
    };
  }

  const state = status?.state;
  try {
    switch (state) {
      case "installed":
        return { ok: true, state: "installed" };
      case "not_installed":
        await invoker("install_cli_wrapper", { force: false });
        return { ok: true, state: "installed" };
      case "needs_renewal":
        await invoker("renew_cli_wrapper");
        return { ok: true, state: "installed" };
      case "corrupt":
        await invoker("install_cli_wrapper", { force: true });
        return { ok: true, state: "installed" };
      case "conflict": {
        const confirmed = await options.confirmConflict(status);
        if (!confirmed) {
          return { ok: false, cancelled: true, state: "conflict" };
        }
        await invoker("install_cli_wrapper", { force: true });
        return { ok: true, state: "installed" };
      }
      default:
        return {
          ok: false,
          state,
          error: `未知的 CLI Wrapper 状态：${String(state ?? "unknown")}`,
        };
    }
  } catch (err) {
    return {
      ok: false,
      state,
      error: err instanceof Error ? err.message : String(err || "配置 zy-mail CLI Wrapper 失败"),
    };
  }
}

export async function openAgentInstallPage(
  providerId: AgentProviderId,
  fallbackUrl: string,
  invokeOverride?: DesktopInvokeFn | null,
): Promise<void> {
  const invoker = invokeOverride !== undefined ? invokeOverride : getTauriInvoke();
  if (invoker) {
    await invoker("open_agent_install_page", { providerId });
    return;
  }
  if (typeof window !== "undefined" && typeof fallbackUrl === "string" && fallbackUrl.startsWith("https://")) {
    window.open(fallbackUrl, "_blank", "noopener,noreferrer");
  }
}

async function parseAgentApiResponse<T>(response: Response): Promise<T> {
  let parsed: unknown = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  if (!response.ok) {
    const payload = (parsed && typeof parsed === "object" ? parsed : {}) as AgentApiErrorPayload;
    throw new AgentApiError(response.status, payload);
  }
  return parsed as T;
}

export async function fetchAgents(options?: {
  refresh?: boolean;
  signal?: AbortSignal;
}): Promise<AgentsListResponse> {
  const url = options?.refresh ? "/api/agents?refresh=1" : "/api/agents";
  const response = await fetch(url, {
    method: "GET",
    credentials: "same-origin",
    cache: "no-store",
    signal: options?.signal,
  });
  return parseAgentApiResponse<AgentsListResponse>(response);
}

export async function connectAgent(
  providerId: AgentProviderId,
  body?: { setAsDefault?: boolean; customBinaryPath?: string | null },
  signal?: AbortSignal,
): Promise<AgentConnectResponse> {
  const payload: Record<string, unknown> = {};
  if (body && typeof body.setAsDefault === "boolean") {
    payload.setAsDefault = body.setAsDefault;
  }
  if (body && Object.prototype.hasOwnProperty.call(body, "customBinaryPath")) {
    payload.customBinaryPath = body.customBinaryPath;
  }
  const response = await fetch(`/api/agents/${encodeURIComponent(providerId)}/connect`, {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      "x-zymail-ui": "1",
    },
    body: JSON.stringify(payload),
    signal,
  });
  return parseAgentApiResponse<AgentConnectResponse>(response);
}

export async function disconnectAgent(
  providerId: AgentProviderId,
  signal?: AbortSignal,
): Promise<AgentDisconnectResponse> {
  const response = await fetch(`/api/agents/${encodeURIComponent(providerId)}/disconnect`, {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      "x-zymail-ui": "1",
    },
    body: JSON.stringify({}),
    signal,
  });
  return parseAgentApiResponse<AgentDisconnectResponse>(response);
}

export async function setDefaultAgent(
  providerId: AgentProviderId,
  signal?: AbortSignal,
): Promise<AgentSetDefaultResponse> {
  const response = await fetch("/api/agents/default", {
    method: "PATCH",
    credentials: "same-origin",
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      "x-zymail-ui": "1",
    },
    body: JSON.stringify({ providerId }),
    signal,
  });
  return parseAgentApiResponse<AgentSetDefaultResponse>(response);
}

function sanitizeCreateRunMeta(
  sourceKind: SourceKind,
  meta?: AgentHandoffMeta,
): Record<string, unknown> | undefined {
  const cleaned: Record<string, unknown> = {};
  if (meta) {
    if (typeof meta.emailId === "number" && Number.isSafeInteger(meta.emailId) && meta.emailId > 0) {
      cleaned.emailId = meta.emailId;
    }
    if (meta.emailIds !== undefined) {
      cleaned.emailIds = normalizeDailyScheduleEmailIds(meta.emailIds);
    }
    if (typeof meta.threadId === "string" && meta.threadId.trim().length > 0) {
      cleaned.threadId = meta.threadId.trim();
    }
    if (typeof meta.attachmentId === "number" && Number.isSafeInteger(meta.attachmentId) && meta.attachmentId > 0) {
      cleaned.attachmentId = meta.attachmentId;
    }
    if (typeof meta.title === "string") {
      cleaned.title = meta.title;
    }
  }
  if (sourceKind === "daily_schedule" && !Object.prototype.hasOwnProperty.call(cleaned, "emailIds")) {
    cleaned.emailIds = [];
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

export async function createAgentRun(
  input: {
    clientRequestId?: string;
    providerId?: AgentProviderId;
    sourceKind: SourceKind;
    prompt: string;
    meta?: AgentHandoffMeta;
  },
  signal?: AbortSignal,
): Promise<AgentRunCreateResponse> {
  const payload: Record<string, unknown> = {
    clientRequestId: input.clientRequestId || generateClientRequestId(),
    sourceKind: input.sourceKind,
    prompt: input.prompt,
  };
  if (input.providerId) {
    payload.providerId = input.providerId;
  }
  const cleanMeta = sanitizeCreateRunMeta(input.sourceKind, input.meta);
  if (cleanMeta) {
    payload.meta = cleanMeta;
  }

  const response = await fetch("/api/agent-runs", {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      "x-zymail-ui": "1",
    },
    body: JSON.stringify(payload),
    signal,
  });
  return parseAgentApiResponse<AgentRunCreateResponse>(response);
}

export async function listAgentRuns(
  query?: {
    emailId?: number;
    threadId?: string;
    threadIdNull?: "0" | "1";
    attachmentId?: number;
    sourceKind?: SourceKind;
    limit?: number;
    cursor?: string;
  },
  signal?: AbortSignal,
): Promise<AgentRunListResponse> {
  const params = new URLSearchParams();
  if (query?.emailId !== undefined) params.set("emailId", String(query.emailId));
  if (query?.threadId !== undefined && query.threadId.length > 0) params.set("threadId", query.threadId);
  if (query?.threadIdNull !== undefined) params.set("threadIdNull", query.threadIdNull);
  if (query?.attachmentId !== undefined) params.set("attachmentId", String(query.attachmentId));
  if (query?.sourceKind !== undefined) params.set("sourceKind", query.sourceKind);
  if (query?.limit !== undefined) params.set("limit", String(query.limit));
  if (query?.cursor !== undefined && query.cursor.length > 0) params.set("cursor", query.cursor);

  const qs = params.toString();
  const url = qs ? `/api/agent-runs?${qs}` : "/api/agent-runs";
  const response = await fetch(url, {
    method: "GET",
    credentials: "same-origin",
    cache: "no-store",
    signal,
  });
  return parseAgentApiResponse<AgentRunListResponse>(response);
}

export async function getAgentRunDetail(
  runId: string,
  query?: { afterSeq?: number; eventLimit?: number },
  signal?: AbortSignal,
): Promise<AgentRunDetailResponse> {
  const params = new URLSearchParams();
  if (query?.afterSeq !== undefined) params.set("afterSeq", String(query.afterSeq));
  if (query?.eventLimit !== undefined) params.set("eventLimit", String(query.eventLimit));
  const qs = params.toString();
  const url = `/api/agent-runs/${encodeURIComponent(runId)}${qs ? `?${qs}` : ""}`;
  const response = await fetch(url, {
    method: "GET",
    credentials: "same-origin",
    cache: "no-store",
    signal,
  });
  return parseAgentApiResponse<AgentRunDetailResponse>(response);
}

export async function continueAgentRun(
  runId: string,
  input: { clientRequestId?: string; prompt: string },
  signal?: AbortSignal,
): Promise<AgentRunContinueResponse> {
  const response = await fetch(`/api/agent-runs/${encodeURIComponent(runId)}/messages`, {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      "x-zymail-ui": "1",
    },
    body: JSON.stringify({
      clientRequestId: input.clientRequestId || generateClientRequestId(),
      prompt: input.prompt,
    }),
    signal,
  });
  return parseAgentApiResponse<AgentRunContinueResponse>(response);
}

export async function resolveAgentPermission(
  runId: string,
  reqId: string,
  decision: PermissionDecision,
  signal?: AbortSignal,
): Promise<AgentPermissionResolveResponse> {
  const response = await fetch(
    `/api/agent-runs/${encodeURIComponent(runId)}/permissions/${encodeURIComponent(reqId)}`,
    {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: {
        "Content-Type": "application/json",
        "x-zymail-ui": "1",
      },
      body: JSON.stringify({ decision }),
      signal,
    },
  );
  return parseAgentApiResponse<AgentPermissionResolveResponse>(response);
}

export async function cancelAgentRun(
  runId: string,
  signal?: AbortSignal,
): Promise<AgentRunCancelResponse> {
  const response = await fetch(`/api/agent-runs/${encodeURIComponent(runId)}/cancel`, {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      "x-zymail-ui": "1",
    },
    body: JSON.stringify({}),
    signal,
  });
  return parseAgentApiResponse<AgentRunCancelResponse>(response);
}

export function buildAgentRunStreamUrl(runId: string, afterSeq?: number): string {
  const base = `/api/agent-runs/${encodeURIComponent(runId)}/stream`;
  if (typeof afterSeq === "number" && Number.isSafeInteger(afterSeq) && afterSeq > 0) {
    return `${base}?afterSeq=${afterSeq}`;
  }
  return base;
}

function fallbackExecCopy(prompt: string): boolean {
  if (typeof document === "undefined" || typeof document.execCommand !== "function" || !document.body) {
    return false;
  }
  const previousActive = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const selection = typeof window !== "undefined" ? window.getSelection() : null;
  const savedRanges: Range[] = [];
  if (selection) {
    for (let i = 0; i < selection.rangeCount; i += 1) {
      savedRanges.push(selection.getRangeAt(i).cloneRange());
    }
  }
  const textarea = document.createElement("textarea");
  textarea.value = prompt;
  textarea.setAttribute("readonly", "");
  textarea.setAttribute("aria-hidden", "true");
  textarea.style.position = "fixed";
  textarea.style.top = "-9999px";
  textarea.style.left = "-9999px";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);
    return document.execCommand("copy") === true;
  } catch {
    return false;
  } finally {
    textarea.remove();
    if (selection) {
      selection.removeAllRanges();
      for (const range of savedRanges) selection.addRange(range);
    }
    previousActive?.focus?.({ preventScroll: true });
  }
}

export async function copyPromptToClipboard(prompt: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const wrote = await Promise.race([
        navigator.clipboard.writeText(prompt).then(() => true, () => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), CLIPBOARD_WRITE_TIMEOUT_MS);
        }),
      ]);
      if (timer !== null) clearTimeout(timer);
      if (wrote) return true;
    }
  } catch {
    // Fall through to legacy execCommand copy.
  }
  return fallbackExecCopy(prompt);
}

/** Copy an Agent prompt to the clipboard: the workbench opens in an external browser. */
export async function handoffAgentPrompt(req: {
  sourceKind: AgentHandoffSourceKind;
  prompt: string;
  meta?: AgentHandoffMeta;
  timeoutMs?: number;
  resultTimeoutMs?: number;
}): Promise<AgentHandoffResult> {
  const copied = await copyPromptToClipboard(req.prompt);
  return copied
    ? { ok: true, delivery: "clipboard" }
    : { ok: false, delivery: "rejected", reason: "CLIPBOARD_UNAVAILABLE" };
}

export interface AgentDrawerSlotContext {
  sourceKind: SourceKind;
  meta?: AgentHandoffMeta;
  resetKey?: string | number;
  prompt?: string;
}

export interface AgentDrawerLaunchError {
  code?: string;
  message: string;
  prompt?: string;
}

export interface AgentDrawerState {
  open: boolean;
  runId: string | null;
  slotContext: AgentDrawerSlotContext | null;
  launchError: AgentDrawerLaunchError | null;
}

export interface StartAgentRunParams {
  sourceKind: SourceKind;
  prompt: string;
  meta?: AgentHandoffMeta;
  resetKey?: string | number;
  providerId?: AgentProviderId;
}

export interface QuickConnectAndRunParams extends StartAgentRunParams {
  providerId: AgentProviderId;
  confirmConflict?: (status: DesktopCliWrapperStatus) => Promise<boolean>;
}

export interface AgentHandoffContextValue {
  providers: ProviderStatusDto[];
  defaultProviderId: AgentProviderId | null;
  isDesktopShell: boolean;
  loading: boolean;
  error: string | null;
  activeRunsBySlot: Record<string, AgentRunSummaryDto>;
  startingSlots: Record<string, boolean>;
  drawerState: AgentDrawerState;
  refreshAgents: (refresh?: boolean, options?: { force?: boolean }) => Promise<AgentsListResponse | null>;
  startRun: (params: StartAgentRunParams) => Promise<{ ok: boolean; run?: AgentRunDto; error?: AgentApiError }>;
  quickConnectAndRun: (
    params: QuickConnectAndRunParams,
  ) => Promise<{ ok: boolean; connected: boolean; cancelled?: boolean; error?: string }>;
  confirmCliWrapperConflict: (status: DesktopCliWrapperStatus) => Promise<boolean>;
  openDrawerForRun: (runId: string, slotContext?: AgentDrawerSlotContext | null) => void;
  openDrawerForSlot: (slotContext: AgentDrawerSlotContext) => void;
  closeDrawer: () => void;
  syncRunSummary: (run: AgentRunSummaryDto) => void;
  openAgentHub: () => void;
}

const AgentHandoffContext = createContext<AgentHandoffContextValue | null>(null);

export function useAgentHandoffContext(): AgentHandoffContextValue | null {
  return useContext(AgentHandoffContext);
}

function sortProviders(providers: ProviderStatusDto[]): ProviderStatusDto[] {
  const rank = new Map<AgentProviderId, number>(
    AGENT_PROVIDER_ORDER.map((id, idx) => [id, idx]),
  );
  return [...providers].sort((a, b) => {
    const ra = rank.get(a.providerId) ?? a.priority ?? 99;
    const rb = rank.get(b.providerId) ?? b.priority ?? 99;
    return ra - rb;
  });
}

function isActiveRunStatus(status: RunStatus): boolean {
  return status === "running" || status === "waiting_permission";
}

export interface AgentHandoffProviderProps {
  children: ReactNode;
  onOpenAgentHub?: () => void;
  initialAgents?: AgentsListResponse;
  disableInitialFetch?: boolean;
}

export function AgentHandoffProvider({
  children,
  onOpenAgentHub,
  initialAgents,
  disableInitialFetch = false,
}: AgentHandoffProviderProps) {
  const [providers, setProviders] = useState<ProviderStatusDto[]>(() =>
    initialAgents?.providers ? sortProviders(initialAgents.providers) : [],
  );
  const [defaultProviderId, setDefaultProviderId] = useState<AgentProviderId | null>(
    () => initialAgents?.defaultProviderId ?? null,
  );
  const [isDesktopShell, setIsDesktopShell] = useState<boolean>(
    () => Boolean(initialAgents?.isDesktopShell),
  );
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [activeRunsBySlot, setActiveRunsBySlot] = useState<Record<string, AgentRunSummaryDto>>({});
  const [startingSlots, setStartingSlots] = useState<Record<string, boolean>>({});
  const [drawerState, setDrawerState] = useState<AgentDrawerState>({
    open: false,
    runId: null,
    slotContext: null,
    launchError: null,
  });
  const [conflictModal, setConflictModal] = useState<{
    status: DesktopCliWrapperStatus;
    resolve: (confirmed: boolean) => void;
  } | null>(null);

  const mountedRef = useRef(true);
  const startingSlotsRef = useRef<Set<string>>(new Set());
  const inflightRefreshRef = useRef<Promise<AgentsListResponse | null> | null>(null);
  const agentsEpochRef = useRef(0);
  const hydratedActiveRunsRef = useRef(false);
  const conflictModalRef = useRef(conflictModal);
  conflictModalRef.current = conflictModal;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const pending = conflictModalRef.current;
      if (pending) {
        conflictModalRef.current = null;
        pending.resolve(false);
      }
    };
  }, []);

  const confirmCliWrapperConflict = useCallback(
    (status: DesktopCliWrapperStatus): Promise<boolean> =>
      new Promise<boolean>((resolve) => {
        const previous = conflictModalRef.current;
        if (previous) {
          previous.resolve(false);
        }
        const entry = { status, resolve };
        conflictModalRef.current = entry;
        setConflictModal(entry);
      }),
    [],
  );

  const applyAgentsResponse = useCallback((res: AgentsListResponse) => {
    if (!mountedRef.current) return;
    if (!res || !Array.isArray(res.providers)) return;
    setProviders(sortProviders(res.providers));
    setDefaultProviderId(res.defaultProviderId ?? null);
    setIsDesktopShell(Boolean(res.isDesktopShell));
    setError(null);
  }, []);

  const refreshAgents = useCallback(
    async (refresh = false, options?: { force?: boolean }): Promise<AgentsListResponse | null> => {
      const bypassInflight = refresh || Boolean(options?.force);
      if (!bypassInflight && inflightRefreshRef.current) {
        return inflightRefreshRef.current;
      }
      const epoch = ++agentsEpochRef.current;
      if (mountedRef.current) setLoading(true);
      let task: Promise<AgentsListResponse | null> | null = null;
      task = (async (): Promise<AgentsListResponse | null> => {
        try {
          const res = await fetchAgents({ refresh });
          if (epoch !== agentsEpochRef.current) {
            return null;
          }
          if (res && Array.isArray(res.providers)) {
            applyAgentsResponse(res);
            return res;
          }
          return null;
        } catch (err) {
          if (mountedRef.current && epoch === agentsEpochRef.current) {
            setError(err instanceof Error ? err.message : "无法读取 AI Agent 状态");
          }
          return null;
        } finally {
          if (mountedRef.current && epoch === agentsEpochRef.current) setLoading(false);
          if (inflightRefreshRef.current === task) {
            inflightRefreshRef.current = null;
          }
        }
      })();
      if (!bypassInflight) {
        inflightRefreshRef.current = task;
      }
      return task;
    },
    [applyAgentsResponse],
  );

  useEffect(() => {
    if (disableInitialFetch || initialAgents) return;
    void refreshAgents(false);
  }, [disableInitialFetch, initialAgents, refreshAgents]);

  const hasEnabledProvider = useMemo(
    () => providers.some((provider) => provider.enabled),
    [providers],
  );

  // Hydrate currently active runs once on mount when at least one provider is enabled.
  useEffect(() => {
    if (disableInitialFetch || hydratedActiveRunsRef.current || !hasEnabledProvider) return undefined;
    const controller = new AbortController();
    void listAgentRuns({ limit: 10 }, controller.signal)
      .then((res) => {
        if (!mountedRef.current || controller.signal.aborted) return;
        hydratedActiveRunsRef.current = true;
        if (!Array.isArray(res?.items)) return;
        const activeItems = res.items.filter((item) => isActiveRunStatus(item.status));
        if (activeItems.length === 0) return;
        setActiveRunsBySlot((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const run of activeItems) {
            const key = computeSlotKeyFromRun(run);
            if (!next[key]) {
              next[key] = run;
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      })
      .catch(() => {
        // Ignore transient hydration errors.
      });
    return () => controller.abort();
  }, [disableInitialFetch, hasEnabledProvider]);

  const syncRunSummary = useCallback((run: AgentRunSummaryDto) => {
    if (!mountedRef.current) return;
    const slotKey = computeSlotKeyFromRun(run);
    setActiveRunsBySlot((prev) => {
      if (isActiveRunStatus(run.status)) {
        let changed = false;
        const next = { ...prev };
        for (const [key, item] of Object.entries(next)) {
          if (
            item.runId === run.runId
            && (item.status !== run.status || item.updatedAt !== run.updatedAt || item.threadId !== run.threadId)
          ) {
            next[key] = run;
            changed = true;
          }
        }
        const existing = next[slotKey];
        if (
          !existing
          || existing.runId !== run.runId
          || existing.status !== run.status
          || existing.updatedAt !== run.updatedAt
        ) {
          next[slotKey] = run;
          changed = true;
        }
        return changed ? next : prev;
      }
      let changed = false;
      const next = { ...prev };
      for (const [key, item] of Object.entries(next)) {
        if (item.runId === run.runId) {
          delete next[key];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  const pollTargetRunIds = useMemo(() => {
    const liveDrawerRunId = drawerState.open && drawerState.runId ? drawerState.runId : null;
    const unique = new Set<string>();
    for (const run of Object.values(activeRunsBySlot)) {
      if (!isActiveRunStatus(run.status)) continue;
      if (liveDrawerRunId && run.runId === liveDrawerRunId) continue;
      unique.add(run.runId);
    }
    return Array.from(unique).sort();
  }, [activeRunsBySlot, drawerState.open, drawerState.runId]);
  const pollTargetRunIdsKey = pollTargetRunIds.join(",");

  // Background slot tracker: poll lightweight detail every 3s for every active run
  // NOT currently streamed live in the open drawer until all reach terminal status.
  useEffect(() => {
    if (pollTargetRunIds.length === 0) return undefined;
    let cancelled = false;
    let inFlight = false;
    let activeController: AbortController | null = null;
    const runIds = pollTargetRunIds;
    const poll = async () => {
      if (cancelled || !mountedRef.current || inFlight) return;
      inFlight = true;
      const controller = new AbortController();
      activeController = controller;
      try {
        for (const id of runIds) {
          if (cancelled || controller.signal.aborted || !mountedRef.current) return;
          try {
            const detail = await getAgentRunDetail(id, { afterSeq: 0, eventLimit: 1 }, controller.signal);
            if (!cancelled && !controller.signal.aborted && mountedRef.current && detail?.run) {
              syncRunSummary(detail.run);
            }
          } catch (err) {
            if (cancelled || controller.signal.aborted || !mountedRef.current) return;
            if (
              err instanceof AgentApiError
              && (err.status === 404 || err.status === 403)
            ) {
              setActiveRunsBySlot((prev) => {
                let changed = false;
                const next = { ...prev };
                for (const [key, item] of Object.entries(next)) {
                  if (item.runId === id) {
                    delete next[key];
                    changed = true;
                  }
                }
                return changed ? next : prev;
              });
            }
          }
        }
      } finally {
        if (activeController === controller) activeController = null;
        inFlight = false;
      }
    };
    const timer = setInterval(() => {
      void poll();
    }, 3000);
    return () => {
      cancelled = true;
      activeController?.abort();
      clearInterval(timer);
    };
  }, [pollTargetRunIdsKey, syncRunSummary]);

  const openDrawerForRun = useCallback(
    (runId: string, slotContext?: AgentDrawerSlotContext | null) => {
      setDrawerState((prev) => ({
        open: true,
        runId,
        slotContext: slotContext !== undefined ? slotContext : prev.slotContext,
        launchError: null,
      }));
    },
    [],
  );

  const openDrawerForSlot = useCallback((slotContext: AgentDrawerSlotContext) => {
    setDrawerState({
      open: true,
      runId: null,
      slotContext,
      launchError: null,
    });
  }, []);

  const closeDrawer = useCallback(() => {
    setDrawerState((prev) => ({ ...prev, open: false }));
  }, []);

  const startRun = useCallback(
    async (params: StartAgentRunParams): Promise<{ ok: boolean; run?: AgentRunDto; error?: AgentApiError }> => {
      const slotKey = computeActiveSlotKey(params.sourceKind, params.meta, params.resetKey);
      if (startingSlotsRef.current.has(slotKey)) {
        return { ok: false };
      }
      startingSlotsRef.current.add(slotKey);
      if (mountedRef.current) {
        setStartingSlots((prev) => (prev[slotKey] ? prev : { ...prev, [slotKey]: true }));
      }
      const slotContext: AgentDrawerSlotContext = {
        sourceKind: params.sourceKind,
        meta: params.meta,
        resetKey: params.resetKey,
        prompt: params.prompt,
      };
      try {
        const res = await createAgentRun({
          clientRequestId: generateClientRequestId(),
          providerId: params.providerId,
          sourceKind: params.sourceKind,
          prompt: params.prompt,
          meta: params.meta,
        });
        if (!mountedRef.current) return { ok: true, run: res.run };
        if (isActiveRunStatus(res.run.status)) {
          const resolvedSlotKey = computeSlotKeyFromRun(res.run);
          setActiveRunsBySlot((prev) => ({
            ...prev,
            [slotKey]: res.run,
            ...(resolvedSlotKey !== slotKey ? { [resolvedSlotKey]: res.run } : {}),
          }));
        }
        setDrawerState({
          open: true,
          runId: res.run.runId,
          slotContext,
          launchError: null,
        });
        return { ok: true, run: res.run };
      } catch (caught) {
        const apiError = caught instanceof AgentApiError
          ? caught
          : new AgentApiError(0, {
              code: "AGENT_RUN_START_FAILED",
              message: caught instanceof Error ? caught.message : "启动 Agent 分析失败",
            });
        if (mountedRef.current) {
          setDrawerState({
            open: true,
            runId: null,
            slotContext,
            launchError: {
              code: apiError.code,
              message: apiError.message,
              prompt: params.prompt,
            },
          });
        }
        return { ok: false, error: apiError };
      } finally {
        startingSlotsRef.current.delete(slotKey);
        if (mountedRef.current) {
          setStartingSlots((prev) => {
            if (!prev[slotKey]) return prev;
            const next = { ...prev };
            delete next[slotKey];
            return next;
          });
        }
      }
    },
    [],
  );

  const quickConnectAndRun = useCallback(
    async (
      params: QuickConnectAndRunParams,
    ): Promise<{ ok: boolean; connected: boolean; cancelled?: boolean; error?: string }> => {
      const wrapperCheck = await ensureDesktopCliWrapperReady({
        confirmConflict: params.confirmConflict ?? confirmCliWrapperConflict,
      });
      if (!wrapperCheck.ok) {
        return {
          ok: false,
          connected: false,
          cancelled: wrapperCheck.cancelled,
          error: wrapperCheck.error,
        };
      }

      try {
        const connected = await connectAgent(params.providerId, { setAsDefault: true });
        if (mountedRef.current && connected?.provider) {
          agentsEpochRef.current += 1;
          setProviders((prev) => {
            const exists = prev.some((p) => p.providerId === connected.provider.providerId);
            const updated = exists
              ? prev.map((p) => ({
                  ...p,
                  ...(p.providerId === connected.provider.providerId
                    ? connected.provider
                    : { isDefault: false }),
                }))
              : [...prev.map((p) => ({ ...p, isDefault: false })), connected.provider];
            return sortProviders(updated);
          });
          setDefaultProviderId(connected.provider.providerId);
        }
      } catch (err) {
        return {
          ok: false,
          connected: false,
          error: err instanceof Error ? err.message : "接入 Agent 失败",
        };
      }

      // Connection is now active; refresh in background and attempt to start run.
      // If createAgentRun fails (e.g. 403 SPAM_BLOCKED), startRun opens AgentRunDrawer
      // with the error Callout + clipboard fallback while keeping the connection active.
      inflightRefreshRef.current = null;
      void refreshAgents(false);
      const runResult = await startRun({
        sourceKind: params.sourceKind,
        prompt: params.prompt,
        meta: params.meta,
        resetKey: params.resetKey,
        providerId: params.providerId,
      });
      return {
        ok: runResult.ok,
        connected: true,
        error: runResult.error?.message,
      };
    },
    [confirmCliWrapperConflict, refreshAgents, startRun],
  );

  const openAgentHub = useCallback(() => {
    onOpenAgentHub?.();
  }, [onOpenAgentHub]);

  const value = useMemo<AgentHandoffContextValue>(
    () => ({
      providers,
      defaultProviderId,
      isDesktopShell,
      loading,
      error,
      activeRunsBySlot,
      startingSlots,
      drawerState,
      refreshAgents,
      startRun,
      quickConnectAndRun,
      confirmCliWrapperConflict,
      openDrawerForRun,
      openDrawerForSlot,
      closeDrawer,
      syncRunSummary,
      openAgentHub,
    }),
    [
      providers,
      defaultProviderId,
      isDesktopShell,
      loading,
      error,
      activeRunsBySlot,
      startingSlots,
      drawerState,
      refreshAgents,
      startRun,
      quickConnectAndRun,
      confirmCliWrapperConflict,
      openDrawerForRun,
      openDrawerForSlot,
      closeDrawer,
      syncRunSummary,
      openAgentHub,
    ],
  );

  return React.createElement(
    AgentHandoffContext.Provider,
    { value },
    children,
    React.createElement(ConfirmModal, {
      isOpen: conflictModal !== null,
      title: "检测到外部 zy-mail 命令行冲突",
      message: `目标路径${conflictModal?.status.wrapperPath ? `（${conflictModal.status.wrapperPath}）` : ""}已存在未归属的 zy-mail 文件。是否先自动备份原文件并接管为当前桌面 App 托管命令？`,
      confirmText: "备份并接管",
      cancelText: "取消接入",
      onConfirm: () => {
        const current = conflictModalRef.current;
        conflictModalRef.current = null;
        setConflictModal(null);
        current?.resolve(true);
      },
      onCancel: () => {
        const current = conflictModalRef.current;
        conflictModalRef.current = null;
        setConflictModal(null);
        current?.resolve(false);
      },
    }),
  );
}
