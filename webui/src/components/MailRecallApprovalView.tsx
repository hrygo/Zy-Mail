import { useEffect, useMemo, useRef, useState } from "react";
import { formatFullChineseDateTime } from "../thread-view";
import { createWorkspaceApi, WorkspaceApiError } from "../workspace/api";
import type { MailRecallApprovalRequest } from "../workspace/types";

const REQUEST_KEY = /^req_[A-Za-z0-9_-]{8,128}$/u;
const PREVIEW_HASH = /^sha256:[a-f0-9]{64}$/u;

const STATUS = {
  pending: "待批准",
  approved: "已批准",
  rejected: "已拒绝",
  revoked: "已取消批准",
  expired: "已过期",
  consumed: "批准已使用",
  changed: "目标已变更",
};

const GUIDANCE = {
  pending: "核对已发送邮件。批准后，请回原会话确认继续撤回。",
  approved: "邮件尚未撤回。请回原会话确认继续，由 Agent 执行。",
  rejected: "该申请已拒绝。",
  revoked: "该申请已取消批准。",
  expired: "请回原会话重新预览邮件。",
  consumed: "请回原会话查看撤回结果。",
  changed: "请回原会话重新定位并预览邮件。",
};

function requestStatus(detail: MailRecallApprovalRequest, now: number) {
  if (detail.status === "pending" || detail.status === "approved") {
    const expiry = Date.parse(detail.expires_at);
    if (detail.expired || !Number.isFinite(expiry) || now >= expiry) return "expired";
    if (!detail.binding_current || !detail.preview || !PREVIEW_HASH.test(detail.preview_hash)) return "changed";
  }
  return detail.status;
}

function formatSentAt(value: string) {
  const offset = /(?:T| )\d{2}:\d{2}.*(Z|[+-]\d{2}:\d{2})$/u.exec(value)?.[1];
  return `${formatFullChineseDateTime(value)}${offset ? ` UTC${offset === "Z" ? "" : offset}` : ""}`;
}

function readError(error: unknown) {
  if (error instanceof WorkspaceApiError) {
    if (error.code === "APPROVAL_REQUEST_NOT_FOUND") return "找不到撤回批准请求。请回原会话检查批准链接。";
    if (error.code === "LOCAL_SESSION_REQUIRED") return "工作台会话未就绪。请重新读取批准请求。";
  }
  return "无法读取撤回批准请求。";
}

export function MailRecallApprovalView({ requestId }: { requestId: string }) {
  const api = useMemo(() => createWorkspaceApi(), []);
  const validRequest = REQUEST_KEY.test(requestId);
  const [detail, setDetail] = useState<MailRecallApprovalRequest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now);
  const pendingAction = useRef(false);

  useEffect(() => {
    if (!validRequest) return;
    const controller = new AbortController();
    void api.mailRecallApprovalRequest(requestId, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      if (result.approval_request_id !== requestId) {
        setError("批准请求身份不一致。请回原会话检查批准链接。");
        return;
      }
      setNow(Date.now());
      setDetail(result);
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) setError(readError(reason));
    });
    return () => controller.abort();
  }, [api, reload, requestId, validRequest]);

  const status = detail ? requestStatus(detail, now) : null;
  const expiry = detail?.expires_at ? Date.parse(detail.expires_at) : null;
  useEffect(() => {
    if (expiry === null || (status !== "pending" && status !== "approved")) return;
    const delay = expiry - Date.now();
    if (delay > 2_147_483_647) return; // setTimeout's maximum. Product approvals use a short TTL.
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(delay, 0));
    return () => window.clearTimeout(timer);
  }, [expiry, status]);

  async function submit(action: "approve" | "reject") {
    if (!detail?.actionable || pendingAction.current) return;
    const clickedAt = Date.now();
    setNow(clickedAt);
    if (requestStatus(detail, clickedAt) !== "pending") return;
    pendingAction.current = true;
    setBusy(true);
    try {
      const result = action === "approve"
        ? await api.approveMailRecallRequest(requestId, detail.preview_hash)
        : await api.rejectMailRecallRequest(requestId);
      if (result.approval_request_id !== requestId || result.status === "pending") {
        throw new Error("Unconfirmed approval result");
      }
      setNow(Date.now());
      setDetail(result);
    } catch {
      setDetail(null);
      setError("无法确认这次操作的结果。请先重新读取批准请求。");
    } finally {
      pendingAction.current = false;
      setBusy(false);
    }
  }

  const preview = detail?.preview;
  return (
    <main className="mail-recall-review-shell">
      <header className="mail-recall-review-heading">
        <h1>邮件撤回批准</h1>
        <a href="/" className="btn btn-secondary">返回工作台</a>
      </header>
      <section className="mail-draft-agent-approval" aria-label="撤回申请">
        {!validRequest ? (
          <p role="alert">撤回批准链接无效。请回原会话获取批准链接。</p>
        ) : error ? (
          <>
            <p role="alert">{error}</p>
            <div>
              <button type="button" className="btn btn-secondary" onClick={() => {
                setError(null);
                setReload((count) => count + 1);
              }}>重新读取</button>
            </div>
          </>
        ) : !detail || !status ? (
          <p role="status">正在读取撤回申请…</p>
        ) : (
          <>
            <p className="mail-recall-review-status" role="status">
              <strong>{STATUS[status]}</strong>
              <span>{GUIDANCE[status]}</span>
            </p>
            {preview && (
              <dl className="mail-recall-review-facts">
                <dt>主题</dt><dd>{preview.subject || "无主题"}</dd>
                <dt>收件人</dt><dd>{preview.to.join("、") || "未记录"}</dd>
                <dt>抄送</dt><dd>{preview.cc.join("、") || "未记录"}</dd>
                {Boolean(preview.bcc?.length) && <><dt>密送</dt><dd>{preview.bcc?.join("、")}</dd></>}
                <dt>发送时间</dt><dd>{preview.sent_at
                  ? <time dateTime={preview.sent_at}>{formatSentAt(preview.sent_at)}</time>
                  : "未记录"}</dd>
                <dt>本地邮件 ID</dt><dd><code>{detail.email_id}</code></dd>
                <dt>Coremail ID</dt><dd><code>{detail.server_mid}</code></dd>
                {detail.mboxa && <><dt>邮箱目录</dt><dd>{detail.mboxa}</dd></>}
              </dl>
            )}
            {status === "pending" && detail.actionable && (
              <div className="mail-draft-confirm-actions">
                <button type="button" className="btn btn-secondary btn-md" data-testid="recall-reject"
                  disabled={busy} onClick={() => void submit("reject")}>拒绝</button>
                <button type="button" className="btn btn-danger btn-md" data-testid="recall-approve"
                  disabled={busy} onClick={() => void submit("approve")}>批准由 Agent 撤回</button>
              </div>
            )}
          </>
        )}
      </section>
    </main>
  );
}
