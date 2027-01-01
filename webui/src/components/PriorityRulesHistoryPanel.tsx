import { useEffect, useRef, useState } from "react";
import type { PriorityLevel } from "../types";
import { formatPriorityLabel } from "../utils/priority-labels";

type HistoryIconKind = "alert" | "check" | "history";

function HistoryIcon({ kind, size = 14 }: { kind: HistoryIconKind; size?: number }) {
  switch (kind) {
    case "alert":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="10" />
          <line x1="12" y1="8" x2="12" y2="12" />
          <line x1="12" y1="16" x2="12.01" y2="16" />
        </svg>
      );
    case "check":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="10" />
          <path d="m9 12 2 2 4-4" />
        </svg>
      );
    case "history":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
          <path d="M3 3v5h5" />
          <path d="M12 7v5l4 2" />
        </svg>
      );
  }
}

type HistoryScope = "sender" | "all";
type HistoryRequest = { revision: number; sender?: string };
type HistoryPreview = {
  revision: number;
  preview_token: string;
  scanned: number;
  changed: number;
  reason_only?: number;
  preserved_manual: number;
  unchanged: number;
  samples: Array<{ email_id: number; from_level: PriorityLevel | null; to_level: PriorityLevel }>;
};
type HistoryResult = { revision: number; applied: number; preserved_manual: number };
type HistoryState =
  | { status: "idle" | "previewing" | "applying" }
  | { status: "ready"; request: HistoryRequest; preview: HistoryPreview; applyError?: string }
  | { status: "applied"; result: HistoryResult }
  | { status: "error"; message: string; stale?: boolean };

type HistoryProps = {
  revision: number;
  disabled: boolean;
  hasDraft: boolean;
  onSaveAndPreview?: () => Promise<number | null>;
  onReloadRules: () => void;
  onApplyingChange: (applying: boolean) => void;
  onApplied?: () => void;
};

const STALE_MESSAGE = "预览已失效，请重新预览。若规则已更新，请先重新加载。";
const MAILBOX_ADDRESS = /^[^\s\p{Cc}<>@,;]+@[^\s\p{Cc}<>@,;]+$/u;
const MAX_SENDER_LENGTH = 320;

function postHistory(action: "preview" | "apply", body: HistoryRequest & { preview_token?: string }, signal?: AbortSignal) {
  return fetch(`/api/priority-rules/history/${action}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-zymail-ui": "1" },
    body: JSON.stringify(body),
    signal,
  });
}

export function PriorityRulesHistoryPanel({ revision, disabled, hasDraft, onSaveAndPreview, onReloadRules, onApplyingChange, onApplied }: HistoryProps) {
  const [scope, setScope] = useState<HistoryScope>("sender");
  const [sender, setSender] = useState("");
  const [state, setState] = useState<HistoryState>({ status: "idle" });
  const [savingAndPreviewing, setSavingAndPreviewing] = useState(false);
  const previewRequest = useRef<AbortController | null>(null);
  const pendingPreviewRevisionRef = useRef<number | null>(null);
  const applying = state.status === "applying";
  const request: HistoryRequest = scope === "sender" ? { revision, sender: sender.trim() } : { revision };
  const trimmedSender = sender.trim();
  const senderError =
    scope === "sender" &&
    trimmedSender.length > 0 &&
    (trimmedSender.length > MAX_SENDER_LENGTH || !MAILBOX_ADDRESS.test(trimmedSender))
      ? "发件人邮箱格式无效，请输入完整邮箱地址（例如 alice@example.com）。"
      : null;
  const canPreview = !disabled && !applying && (request.sender === undefined
    || (request.sender.length <= MAX_SENDER_LENGTH && MAILBOX_ADDRESS.test(request.sender)));
  const ready = state.status === "ready" && !disabled
    && state.request.revision === revision && state.request.sender === request.sender ? state : null;

  const invalidatePreview = () => {
    previewRequest.current?.abort();
    previewRequest.current = null;
    setState({ status: "idle" });
  };

  useEffect(() => {
    if (!disabled && pendingPreviewRevisionRef.current === revision) {
      pendingPreviewRevisionRef.current = null;
      void runPreview();
      return () => previewRequest.current?.abort();
    }
    invalidatePreview();
    return () => previewRequest.current?.abort();
  }, [disabled, revision]);

  const handleSaveAndPreview = async () => {
    if (!onSaveAndPreview || savingAndPreviewing || applying) return;
    setSavingAndPreviewing(true);
    try {
      const savedRevision = await onSaveAndPreview();
      if (savedRevision !== null) {
        pendingPreviewRevisionRef.current = savedRevision;
      }
    } finally {
      setSavingAndPreviewing(false);
    }
  };

  const runPreview = async () => {
    if (!canPreview || state.status === "previewing") return;
    const controller = new AbortController();
    previewRequest.current = controller;
    setState({ status: "previewing" });
    try {
      const response = await postHistory("preview", request, controller.signal);
      if (controller.signal.aborted) return;
      if (response.status === 409) {
        setState({ status: "error", message: STALE_MESSAGE, stale: true });
        return;
      }
      if (response.status === 503) {
        setState({ status: "error", message: "历史重算暂时不可用，请稍后重新预览。" });
        return;
      }
      if (!response.ok) throw new Error("preview failed");
      const result = await response.json() as HistoryPreview;
      if (controller.signal.aborted) return;
      if (result.revision !== revision || typeof result.preview_token !== "string" || !result.preview_token || !Array.isArray(result.samples)) {
        throw new Error("invalid preview");
      }
      setState({ status: "ready", request, preview: result });
    } catch {
      if (!controller.signal.aborted) {
        setState({ status: "error", message: "历史重算预览失败，请检查范围后重试。" });
      }
    } finally {
      if (previewRequest.current === controller) previewRequest.current = null;
    }
  };

  const applyPreview = async () => {
    if (!ready || ready.preview.changed < 1) return;
    setState({ status: "applying" });
    onApplyingChange(true);
    let result: HistoryResult;
    try {
      const response = await postHistory("apply", { ...ready.request, preview_token: ready.preview.preview_token });
      if (response.status === 409) {
        setState({ status: "error", message: STALE_MESSAGE, stale: true });
        return;
      }
      if (response.status === 503) {
        setState({ ...ready, applyError: "历史重算暂时不可用，请稍后重试。" });
        return;
      }
      if (!response.ok) throw new Error("apply failed");
      result = await response.json();
      if (!result || result.revision !== ready.request.revision
        || !Number.isSafeInteger(result.applied) || result.applied < 0
        || !Number.isSafeInteger(result.preserved_manual) || result.preserved_manual < 0) {
        throw new Error("invalid apply receipt");
      }
    } catch {
      setState({ ...ready, applyError: "无法确认历史重算结果，请重试本次应用。" });
      return;
    } finally {
      onApplyingChange(false);
    }
    setState({ status: "applied", result });
    onApplied?.();
  };

  const preview = ready?.preview;
  const applyError = ready?.applyError;
  return (
    <section className="priority-rules-section" aria-labelledby="priority-rules-history-title">
      <div className="priority-rules-section-head">
        <div className="priority-rules-section-title-group">
          <h3 id="priority-rules-history-title" className="priority-rules-section-title">历史邮件重算</h3>
          <span className="priority-rules-section-hint">使用已保存的规则重新判级，保留手动判级结果</span>
        </div>
      </div>

      <div className="priority-rules-history">
        <form className="priority-rules-history-controls" onSubmit={(event) => {
          event.preventDefault();
          void runPreview();
        }}>
          <label className="priority-rules-field">
            <span>重算范围</span>
            <select
              className="priority-rules-control"
              aria-label="历史重算范围"
              value={scope}
              disabled={applying}
              onChange={(event) => {
                invalidatePreview();
                setScope(event.target.value as HistoryScope);
              }}
            >
              <option value="sender">指定发件人</option>
              <option value="all">全部入站邮件</option>
            </select>
          </label>
          {scope === "sender" && (
            <label className="priority-rules-field priority-rules-history-sender">
              <span>发件人邮箱</span>
              <input
                className="priority-rules-control"
                type="text"
                inputMode="email"
                aria-label="历史邮件发件人"
                aria-describedby={senderError ? "priority-rules-history-sender-error" : "priority-rules-history-sender-help"}
                aria-invalid={senderError ? "true" : "false"}
                placeholder="alice@example.com"
                autoComplete="off"
                spellCheck={false}
                maxLength={MAX_SENDER_LENGTH}
                value={sender}
                disabled={applying}
                onChange={(event) => {
                  invalidatePreview();
                  setSender(event.currentTarget.value);
                }}
              />
            </label>
          )}
          <button type="submit" className="btn btn-sm btn-secondary priority-rules-history-submit" disabled={!canPreview || state.status === "previewing"} aria-busy={state.status === "previewing"}>
            <HistoryIcon kind="history" size={14} />
            {state.status === "previewing" ? "正在预览…" : "预览历史重算"}
          </button>
        </form>

        {scope === "sender" && senderError && (
          <p id="priority-rules-history-sender-error" className="priority-rules-field-error" role="alert">
            {senderError}
          </p>
        )}
        {scope === "sender" && !senderError && (
          <p id="priority-rules-history-sender-help" className="priority-rules-history-help">
            请输入完整邮箱地址，按发件人精确匹配。
          </p>
        )}

        {hasDraft && (
          <div className="priority-rules-history-draft-notice" role="status">
            <span>请先保存或取消规则更改，再预览历史重算。</span>
            {onSaveAndPreview && (
              <button
                type="button"
                className="btn btn-xs btn-primary"
                disabled={applying || savingAndPreviewing || (request.sender !== undefined && (request.sender.length === 0 || request.sender.length > MAX_SENDER_LENGTH || !MAILBOX_ADDRESS.test(request.sender)))}
                aria-busy={savingAndPreviewing}
                onClick={() => void handleSaveAndPreview()}
              >
                {savingAndPreviewing ? "正在保存并预览…" : "保存并预览历史影响"}
              </button>
            )}
          </div>
        )}

        {preview && (
          <div className="priority-rules-history-result">
            <p role="status" className="priority-rules-history-summary">
              扫描 {preview.scanned} 封，预计更新 {preview.changed} 封
              {(preview.reason_only ?? 0) > 0 && `（其中 ${preview.reason_only} 封仅更新判级依据）`}
              ，保留手动判级 {preview.preserved_manual} 封，其余 {preview.unchanged} 封无变化。
            </p>
            {preview.samples.length > 0 && (
              <ul aria-label="重算样例" className="priority-rules-history-samples">
                {preview.samples.map((sample) => (
                  <li key={sample.email_id}>
                    <a
                      href={`?view=mail&mail_id=${encodeURIComponent(sample.email_id)}&history_sample=1`}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={`邮件 #${sample.email_id}（在新标签页打开详情）`}
                    >
                      邮件 #{sample.email_id}
                    </a>
                    {" · "}{sample.from_level === sample.to_level
                      ? `${formatPriorityLabel(sample.to_level)}，更新依据`
                      : `${sample.from_level ? formatPriorityLabel(sample.from_level) : "未分级"} → ${formatPriorityLabel(sample.to_level)}`}
                  </li>
                ))}
              </ul>
            )}
            {applyError && (
              <div id="priority-rules-history-apply-error" className="priority-rules-banner priority-rules-banner--error" role="alert">
                <HistoryIcon kind="alert" size={15} />
                <span>{applyError}</span>
              </div>
            )}
            {preview.changed > 0 ? (
              <div className="priority-rules-history-apply-bar">
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  aria-describedby={applyError ? "priority-rules-history-apply-error priority-rules-history-backup" : "priority-rules-history-backup"}
                  onClick={() => void applyPreview()}
                >
                  {applyError ? "重试本次应用" : "应用到历史邮件"}
                </button>
                <p id="priority-rules-history-backup">应用前会自动备份本地数据库。</p>
              </div>
            ) : <p className="priority-rules-history-noop">当前范围内没有需要更新的邮件。</p>}
          </div>
        )}

        {applying && <p role="status" className="priority-rules-history-status">正在应用历史重算…</p>}

        {state.status === "applied" && (
          <div className="priority-rules-banner priority-rules-banner--success" role="status">
            <HistoryIcon kind="check" size={15} />
            <span>已重算 {state.result.applied} 封历史邮件，保留手动判级 {state.result.preserved_manual} 封。</span>
          </div>
        )}

        {state.status === "error" && (
          <div className="priority-rules-banner priority-rules-banner--error" role="alert">
            <HistoryIcon kind="alert" size={15} />
            <span>{state.message}</span>
            {state.stale && <button type="button" className="priority-rules-banner-action" onClick={onReloadRules}>重新加载规则</button>}
          </div>
        )}
      </div>
    </section>
  );
}
