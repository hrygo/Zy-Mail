import { useLayoutEffect, useEffect, useRef, useState } from "react";
import { APP_VERSION, formatDisplayVersion } from "../version";
import { UiIcon } from "./ui/SvgIcon";
import { deriveUpdatePresentation, type UpdatePresentation, type UpdateStage } from "../update/update-presentation";
import {
  parseReleaseInlineTokens,
  parseReleaseNotesBlocks,
  parseReleaseSummaryForUpgrade,
} from "../update/release-notes";
import {
  isUpdateCheckRunning,
  KNOWN_UPDATE_HANDOFF_CODES,
  needsFreshUpdateCheck,
  updateErrorHint,
  updateHandoffInstructions,
  type WorkbenchUpdateApplyStatus,
  type WorkbenchUpdateStatus,
} from "../update/workbench-update-state";
import { StatusBadge } from "./ui";
import { BRAND_DISPLAY_NAME } from "../brand";

export {
  canStartNewUpdate,
  isUpdateCheckRunning,
  KNOWN_UPDATE_HANDOFF_CODES,
  needsFreshUpdateCheck,
  updateErrorHint,
  type WorkbenchUpdateApplyStatus,
  type WorkbenchUpdateStatus,
} from "../update/workbench-update-state";

const updateStatusLabels = {
  not_configured: "在线更新尚未启用",
  up_to_date: "当前渠道暂无可用更新",
  available: "发现可用更新",
  check_failed: "暂时无法检查更新",
} satisfies Record<WorkbenchUpdateStatus["status"], string>;

const updateDateFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });
const manualCheckBlocked = new Set([
  "UPDATE_ACTIVE_IDENTITY_UNAVAILABLE", "UPDATE_CHECK_PAUSED", "UPDATE_CONFIG_INVALID", "UPDATE_CONFIG_UNTRUSTED",
]);

const updateSteps = ["下载与校验", "安装与重启", "核验新版"];
const validCandidateId = /^[a-f0-9]{64}$/u;
const loginCommand = "zy-mail login";

function checkStatusLabel(status: WorkbenchUpdateStatus | null | undefined) {
  if (status === null) return "无法读取本地更新状态";
  if (status === undefined) return "正在读取本地更新状态…";
  if (status.public_release?.status === "available") return "发现可用更新";
  if (status.public_release?.status === "up_to_date") return "已是最新版本";
  if (status.public_release_error) return "暂时无法检查更新";
  if (status.error?.code === "UPDATE_CHECK_NOT_RUN") return "尚未检查更新";
  return updateStatusLabels[status.status];
}

function ReleaseInlineText({ text, boldLeadIn = false }: { text: string; boldLeadIn?: boolean }) {
  const leadInMatch = boldLeadIn && !text.includes("**")
    ? /^([^：:\n]{2,28})([：:])(.*)$/u.exec(text)
    : null;
  if (leadInMatch) {
    return (
      <>
        <strong>{leadInMatch[1]}{leadInMatch[2]}</strong>
        <ReleaseInlineText text={leadInMatch[3]} />
      </>
    );
  }
  const tokens = parseReleaseInlineTokens(text);
  return (
    <>
      {tokens.map((token, index) => {
        if (token.kind === "strong") return <strong key={index}>{token.text}</strong>;
        if (token.kind === "code") return <code key={index} className="update-card__inline-code">{token.text}</code>;
        if (token.kind === "link") {
          return (
            <a key={index} href={token.href} target="_blank" rel="noopener noreferrer">
              {token.label}
            </a>
          );
        }
        return <span key={index}>{token.text}</span>;
      })}
    </>
  );
}

function ReleaseNotesRichContent({ text }: { text: string }) {
  const blocks = parseReleaseNotesBlocks(text);
  return (
    <div className="update-card__summary-rich">
      {blocks.map((block, index) => {
        if (block.kind === "heading") {
          return (
            <h4 key={index} className="update-card__section-title">
              <ReleaseInlineText text={block.text} />
            </h4>
          );
        }
        if (block.kind === "list") {
          return (
            <ul key={index} className="update-card__bullets">
              {block.items.map((item, itemIdx) => (
                <li key={itemIdx}>
                  <ReleaseInlineText text={item} boldLeadIn />
                </li>
              ))}
            </ul>
          );
        }
        if (block.kind === "divider") {
          return block.label ? (
            <div key={index} className="update-card__divider-label">{block.label}</div>
          ) : (
            <hr key={index} className="update-card__divider" />
          );
        }
        return (
          <p key={index} className="update-card__paragraph">
            <ReleaseInlineText text={block.text} />
          </p>
        );
      })}
    </div>
  );
}

function ReleaseSummary({
  report,
  historical,
  currentVersion,
}: {
  report: NonNullable<WorkbenchUpdateStatus["candidate"]>;
  historical: boolean;
  currentVersion?: string | null;
}) {
  const parsed = parseReleaseSummaryForUpgrade({
    rawSummary: report.release_summary,
    targetVersion: report.version,
    currentVersion: historical ? null : currentVersion,
  });
  const summary = parsed.primaryBody;
  const bullets = parsed.primaryBullets;
  const expanded = summary.length > 180 || bullets.length > 3;
  const preview = (point: string) => {
    const normalized = point.replace(/^\s*[•\-*] /u, "").trim();
    return normalized.length > 70 ? `${normalized.slice(0, 70)}…` : normalized;
  };
  return (
    <section className="update-card__summary" aria-labelledby="software-update-report">
      <h3 id="software-update-report">{historical ? "上次确认的更新内容" : "本次更新内容"}</h3>
      {historical && <p className="update-card__meta">上次发现的版本 <code>{formatDisplayVersion(report.version)}</code></p>}
      {parsed.rangeLabel && <p className="update-card__meta">{parsed.rangeLabel}</p>}
      {expanded ? (
        <>
          {bullets.length > 0 ? (
            <ul>
              {bullets.slice(0, 3).map((point, index) => (
                <li key={index}>
                  <ReleaseInlineText text={preview(point)} boldLeadIn />
                </li>
              ))}
            </ul>
          ) : (
            <p className="update-card__summary-body">
              <ReleaseInlineText text={`${summary.slice(0, 140)}…`} />
            </p>
          )}
          <details>
            <summary>查看完整说明</summary>
            <ReleaseNotesRichContent text={summary} />
          </details>
        </>
      ) : (
        <ReleaseNotesRichContent text={summary} />
      )}
      {parsed.skippedVersions.length > 0 && (
        <details className="update-card__skipped-history">
          <summary>
            查看跨越的中间版本更新（{parsed.skippedVersions.map((entry) => `v${entry.version}`).join("、")}）
          </summary>
          {parsed.skippedVersions.map((entry) => (
            <div key={entry.version} className="update-card__history-entry">
              <p className="update-card__meta">
                <strong>v{entry.version}</strong>{entry.date ? `（${entry.date}）` : ""}
              </p>
              <ReleaseNotesRichContent text={entry.body} />
            </div>
          ))}
        </details>
      )}
    </section>
  );
}

function UpdateProgress({ startedAt, message, stage, fileProgress, ready, reconnecting }: {
  startedAt?: string | null;
  message?: string;
  stage?: UpdateStage;
  fileProgress?: UpdatePresentation["fileProgress"];
  ready: boolean;
  reconnecting: boolean;
}) {
  const started = Date.parse(startedAt ?? "");
  const activeStep = ready ? updateSteps.length : stage === "verifying" ? 2 : stage === "installing" ? 1 : 0;
  const download = reconnecting ? null : fileProgress;
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    if (ready || !Number.isFinite(started)) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ready, started]);

  const seconds = Math.max(0, Math.floor((now - started) / 1000));

  return (
    <section className="update-card__progress-box" aria-label="更新进度">
      <ol className="update-card__stepper">
        {updateSteps.map((step, index) => (
          <li key={step} aria-current={index === activeStep ? "step" : undefined}
            className={`update-card__step${index < activeStep ? " update-card__step--done" : index === activeStep ? " update-card__step--active" : ""}`}>
            <span aria-hidden="true">{index < activeStep ? "✓" : index + 1}</span>
            <span>{step}</span>
          </li>
        ))}
      </ol>
      {!ready && (
        <>
          <p className="update-card__progress-title">{reconnecting
            ? "正在重连本地工作台"
            : message || "正在准备更新…"}</p>
          <div role="status" className="sr-only">{reconnecting ? "正在重连本地工作台" : updateSteps[activeStep]}</div>
          {download ? (
            <>
              <div className="update-card__download-header">
                <span>正在下载更新包</span>
                <strong>{Math.min(100, Math.max(0, Math.round((download.receivedBytes / download.totalBytes) * 100)))}%</strong>
              </div>
              <progress className="update-card__download" aria-label="当前文件下载进度"
                max={download.totalBytes} value={download.receivedBytes} />
            </>
          ) : Number.isFinite(started) && (
            <p className="update-card__meta">已用时 {Math.floor(seconds / 60)} 分 {seconds % 60} 秒</p>
          )}
          <p className="update-card__meta">{reconnecting
            ? "连接恢复后会自动核验安装结果。"
            : "本地服务重启期间可能短暂断开，工作台会自动重连。"}</p>
        </>
      )}
    </section>
  );
}

interface SoftwareUpdateModalProps {
  status?: WorkbenchUpdateStatus | null;
  opener: HTMLElement | null;
  onClose: () => void;
  onCheckUpdate: () => void;
  onApplyUpdate: (candidateId: string, targetVersion: string) => void;
  onLater: () => void;
  onReloadPage: () => void;
  onReconnectUpdate: () => void;
  checking?: boolean;
  running?: boolean;
  reconnecting?: boolean;
  reconnectDelayed?: boolean;
  actionError?: string | null;
  needsFreshCheck?: boolean;
  verifiedVersion?: string;
  composing?: boolean;
}

export function SoftwareUpdateModal({
  status, opener, onClose, onCheckUpdate, onApplyUpdate, onLater, onReloadPage, onReconnectUpdate,
  checking = false, running = false, reconnecting = false, reconnectDelayed = false,
  actionError, needsFreshCheck = false, verifiedVersion, composing = false,
}: SoftwareUpdateModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const loginHeadingRef = useRef<HTMLHeadingElement>(null);
  const [loginInstructionsFor, setLoginInstructionsFor] = useState<string | null>(null);
  const [clipboardStatus, setClipboardStatus] = useState("");
  const [loginCommandCopied, setLoginCommandCopied] = useState(false);
  const apply = status?.apply;
  const checkRunning = checking || isUpdateCheckRunning(status);
  const checkFirstInput = needsFreshCheck || needsFreshUpdateCheck(apply?.error_code);
  // Single source of truth shared with the header badge: recovery_required
  // takes precedence over running, so parked jobs never display active progress.
  const presentation = deriveUpdatePresentation({
    status: status ?? null,
    checking: checkRunning,
    running,
    reconnecting,
    reconnectDelayed,
    needsFreshCheck: checkFirstInput,
    verifiedVersion: verifiedVersion ?? null,
    composing,
    actionError,
    knownHandoffCodes: KNOWN_UPDATE_HANDOFF_CODES,
  });
  const applying = presentation.kind === "preparing" || presentation.kind === "installing"
    || presentation.kind === "verifying" || presentation.kind === "reconnecting";
  const migrationPending = presentation.kind === "migration_pending";
  const ready = presentation.kind === "ready_to_refresh";
  const needsHelp = presentation.kind === "needs_support";
  const checkFirst = presentation.kind === "fresh_check_required";
  const handoff = presentation.kind === "needs_user_action";
  const recovery = apply?.phase === "recovery_required";
  const handoffCodes = new Set(handoff ? apply?.next_actions?.map((action) => action.code) : []);
  if (handoff && apply?.error_code === "COMPLETE_2FA") handoffCodes.add(apply.error_code);
  const requiresLogin = handoff && handoffCodes.has("COMPLETE_2FA");
  const handoffSteps = handoff ? [...handoffCodes].filter((code) => code !== "COMPLETE_2FA") : [];
  const candidate = status?.candidate;
  const publicRelease = status?.public_release ?? null;
  const publicTargetVersion = publicRelease?.status === "available" ? publicRelease.target_version : undefined;
  const currentVersion = formatDisplayVersion(verifiedVersion ?? status?.current_version);
  const targetVersion = formatDisplayVersion(apply && apply.state !== "ready" ? apply.target_version : candidate?.version ?? publicTargetVersion);
  const showTargetVersion = !ready && Boolean(targetVersion && !checkFirst);
  const hasVersionPair = ready || showTargetVersion;
  const canResume = Boolean(apply?.resume_available && !applying && !ready && !migrationPending && !needsHelp && !checkFirst
    && (presentation.kind === "needs_user_action" || presentation.kind === "failed_resumable")
    && validCandidateId.test(apply?.candidate_id ?? ""));
  const canStart = presentation.kind === "available";
  const loginKey = requiresLogin && apply ? `${apply.candidate_id}:${apply.job_id ?? ""}:${apply.started_at ?? ""}` : null;
  const showLogin = loginKey !== null && loginInstructionsFor === loginKey;
  const hasPublicRelease = status?.public_release !== undefined || status?.public_release_error !== undefined;
  const canCheck = (status?.status !== "not_configured" || hasPublicRelease)
    && !manualCheckBlocked.has(status?.error?.code ?? "");
  const retryCheck = checkFirst || status === null ||
    (status?.status === "check_failed" && status.error?.code !== "UPDATE_CHECK_NOT_RUN");
  const report = candidate ?? status?.previous_candidate;
  const reportIsHistorical = checkFirst || !candidate;
  const applyProblem = apply && (handoff || apply.state === "failed") && (updateErrorHint(apply.error_code) ?? apply.message);
  const statusHint = status?.error && (updateErrorHint(status.error.code) ?? "请稍后重试，或联系部署方。");
  let label: string;
  switch (presentation.kind) {
    case "preparing":
    case "installing":
    case "verifying":
    case "reconnecting":
      label = "正在更新软件";
      break;
    case "migration_pending":
      label = "目标版本已安装，数据迁移待执行";
      break;
    case "ready_to_refresh":
      label = `${currentVersion} 已就绪`;
      break;
    case "checking":
      label = "正在检查更新…";
      break;
    case "needs_support":
      label = recovery ? "更新需要协助恢复" : "更新需要部署方协助";
      break;
    case "fresh_check_required":
      label = "请重新检查更新";
      break;
    case "needs_user_action":
      label = "更新需要你完成一步操作";
      break;
    case "failed_resumable":
    case "failed_not_resumable":
      label = "更新未完成";
      break;
    default:
      label = checkStatusLabel(status);
      break;
  }

  useLayoutEffect(() => {
    const dialog = dialogRef.current!;
    dialog.showModal();
    titleRef.current?.focus({ preventScroll: true });
    return () => {
      dialog.close();
      const returnTo = opener?.isConnected ? opener : document.getElementById("software-update-trigger");
      returnTo?.focus({ preventScroll: true });
    };
  }, [opener]);

  useLayoutEffect(() => {
    if (!dialogRef.current?.contains(document.activeElement)) titleRef.current?.focus({ preventScroll: true });
  });

  useLayoutEffect(() => {
    if (showLogin) loginHeadingRef.current?.focus();
  }, [showLogin]);

  const copyLoginCommand = async () => {
    try {
      await navigator.clipboard.writeText(loginCommand);
      setLoginCommandCopied(true);
      setClipboardStatus("登录命令已复制，请到本机终端粘贴并运行。");
    } catch {
      setLoginCommandCopied(false);
      setClipboardStatus("自动复制失败，请选中下方命令并手动复制。");
    }
  };

  const copyMigrationPrompt = async () => {
    try {
      await navigator.clipboard.writeText(apply?.migration_handoff?.prompt ?? "");
      setClipboardStatus("迁移提示词已复制。");
    } catch {
      setClipboardStatus("请展开交接信息并手动复制迁移提示词。");
    }
  };

  const checkButton = canCheck && !applying && !ready && !needsHelp && !migrationPending && (!handoff || checkFirst) && (
    <button type="button" className={`btn btn-md ${canStart || canResume ? "btn-secondary" : "btn-primary"}`}
      aria-disabled={checkRunning} aria-busy={checkRunning || undefined} onClick={() => { if (!checkRunning) onCheckUpdate(); }}>
      {checkRunning ? "检查中…" : presentation.kind === "failed_not_resumable" ? "重新检查更新" : retryCheck ? "重试检查" : "检查更新"}
    </button>
  );
  const laterButton = (label: string, primary = false) => (
    <button type="button" className={`btn btn-md ${primary ? "btn-primary" : "btn-ghost"}`} onClick={onLater}>{label}</button>
  );

  return (
    <dialog ref={dialogRef} className="software-update"
      aria-labelledby="software-update-title"
      onCancel={(event) => { event.preventDefault(); onClose(); }}>
      <header className="software-update__header">
        <div className="software-update__heading">
          <span className="software-update__brand-icon" aria-hidden="true">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
              <rect width="20" height="16" x="2" y="4" rx="2" />
              <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
            </svg>
          </span>
          <h2 id="software-update-title" ref={titleRef} tabIndex={-1}>软件更新</h2>
        </div>
        <button type="button" className="btn btn-icon btn-ghost" aria-label="关闭软件更新" title="关闭软件更新" onClick={onClose}>
          <UiIcon name="x" size={14} />
        </button>
      </header>
      <div className="software-update__body">
        <section className="update-card__hero" data-tone={presentation.tone}>
          <div role="status" className="update-card__status">
            <StatusBadge tone={presentation.tone} className="update-card__status-badge">{label}</StatusBadge>
          </div>
          <dl className={hasVersionPair ? "update-card__versions update-card__versions--pair" : "update-card__versions"}>
            <div><dt>{ready ? "服务版本" : currentVersion ? "当前版本" : "当前页面"}</dt><dd>{currentVersion || APP_VERSION}</dd></div>
            {showTargetVersion && <span className="update-card__version-arrow" aria-hidden="true">→</span>}
            {ready ? <div><dt>当前页面</dt><dd>{APP_VERSION}</dd></div>
              : showTargetVersion && <div><dt>目标版本</dt><dd>{targetVersion}</dd></div>}
          </dl>
        </section>
        {ready && <p className="update-card__notice update-card__notice--success">{composing
          ? "新版服务已通过检查。请完成当前邮件后再刷新工作台。"
          : "新版服务已通过检查。刷新工作台后即可使用新版界面。"}</p>}
        {migrationPending && (
          <section className="update-card__summary" aria-labelledby="software-update-migration">
            <h3 id="software-update-migration">数据迁移待执行</h3>
            <p className="update-card__notice update-card__notice--warning">目标版本已安装到独立运行时，旧版本和旧数据仍在运行。请把迁移提示词交给本机 Agent，由其使用 <code>zy-mail migration</code> 完成准备、对账、演练和受控切换。</p>
            <p className="update-card__meta">旧数据不会因为这次安装被替换；未完成迁移前无需刷新工作台。</p>
            {clipboardStatus && <p role="status" className="update-card__copy-status">{clipboardStatus}</p>}
            {apply?.migration_handoff?.handoff_path && (
              <details>
                <summary>查看交接与备份位置</summary>
                <dl className="update-card__versions">
                  <div><dt>交接文件</dt><dd><code>{apply.migration_handoff.handoff_path}</code></dd></div>
                  {apply.migration_handoff.guide_path && <div><dt>迁移指南</dt><dd><code>{apply.migration_handoff.guide_path}</code></dd></div>}
                  {apply.migration_handoff.backup_path && <div><dt>只读快照</dt><dd><code>{apply.migration_handoff.backup_path}</code></dd></div>}
                </dl>
              </details>
            )}
          </section>
        )}
        {(applying || ready) && (
          <UpdateProgress
            startedAt={apply?.started_at}
            message={apply?.message}
            stage={presentation.stage}
            fileProgress={presentation.fileProgress}
            ready={ready}
            reconnecting={reconnecting}
          />
        )}
        {!applying && !ready && (
          <>
            {presentation.kind === "checking" && (
              <p className="update-card__checking-bar" role="status">
                <svg className="spin-icon" width="14" height="14" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
                  <path d="M10.5 6a4.5 4.5 0 1 1-1.32-3.18" />
                </svg>
                <span>{presentation.body}</span>
              </p>
            )}
            {canStart && <p className="update-card__notice">安装会短暂重启本地工作台。服务恢复后会自动核验新版。</p>}
            {status?.status === "not_configured" && publicRelease?.status === "available" && (
              <section className="update-card__summary" aria-labelledby="software-update-public-release">
                <h3 id="software-update-public-release">GitHub Release 最新版本：{formatDisplayVersion(publicRelease.target_version)}</h3>
                <p className="update-card__meta">此设备未接入受管更新渠道。可前往 GitHub Releases 下载对应平台的安装包；下载后请按同页 SHA-256SUMS 核对摘要。</p>
                <p>
                  {publicRelease.installer_asset && (
                    <a className="btn btn-sm btn-primary" href={publicRelease.installer_asset.download_url} target="_blank" rel="noopener noreferrer">
                      下载 {publicRelease.installer_asset.name}
                    </a>
                  )}
                  {" "}
                  <a className="btn btn-sm btn-secondary" href={publicRelease.release_url} target="_blank" rel="noopener noreferrer">查看 GitHub Release</a>
                </p>
                {publicRelease.checksum_manifest && (
                  <details>
                    <summary>校验信息（SHA-256）</summary>
                    <p className="update-card__meta"><code>{publicRelease.checksum_manifest.name}</code> <code>{publicRelease.checksum_manifest.sha256}</code></p>
                    {publicRelease.installer_asset && (
                      <p className="update-card__meta"><code>{publicRelease.installer_asset.name}</code> <code>{publicRelease.installer_asset.sha256}</code></p>
                    )}
                  </details>
                )}
              </section>
            )}
            {status?.status === "not_configured" && !publicRelease && !status.public_release_error && !checkRunning && (
              <section className="update-card__summary" aria-labelledby="software-update-unconfigured">
                <h3 id="software-update-unconfigured">当前运行环境未启用在线更新</h3>
                <p className="update-card__meta">当前运行环境未启用在线更新渠道。桌面端或新版本可前往 GitHub Releases 获取安装包与校验文件。</p>
                <p>
                  <a className="btn btn-secondary btn-sm" href="https://github.com/hrygo/Zy-Mail/releases" target="_blank" rel="noopener noreferrer">
                    前往 GitHub Releases
                  </a>
                </p>
              </section>
            )}
            {status?.status === "not_configured" && publicRelease?.status === "up_to_date" && (
              <p className="update-card__meta">当前已是最新公开版本 {formatDisplayVersion(publicRelease.target_version)}。</p>
            )}
            {status?.status === "not_configured" && status.public_release_error && (
              <p role="alert" className="update-card__error">
                {updateErrorHint(status.public_release_error.code) ?? `无法检查 GitHub Release 更新（${status.public_release_error.code}）。`}
              </p>
            )}
            {needsHelp && <p className="update-card__notice update-card__notice--danger">请联系部署方核对更新状态。请保留本次作业，并提供下方可用的信息。</p>}
            {actionError ? <p role="alert" className="update-card__error">{actionError}</p>
              : !checkRunning && !needsHelp && !handoff && (applyProblem || statusHint) && (
                <p className="update-card__meta">{applyProblem || statusHint}</p>
              )}
            {needsHelp && apply && (
              <dl className="update-card__versions update-card__versions--grid">
                {apply.job_id && <div><dt>作业编号</dt><dd>{apply.job_id}</dd></div>}
                {apply.error_code && <div><dt>错误代码</dt><dd>{apply.error_code}</dd></div>}
              </dl>
            )}
            {!needsHelp && handoffSteps.map((code) => (
              <p key={code} className="update-card__notice update-card__notice--warning">{updateHandoffInstructions.get(code)}</p>
            ))}
            {showLogin && (
              <section className="update-card__summary update-card__login-guide" aria-labelledby="software-update-login">
                <h3 id="software-update-login" ref={loginHeadingRef} tabIndex={-1}>完成邮箱登录</h3>
                <p className="update-card__meta">本次更新需要重新验证邮箱会话。按下面 3 步完成后，无需关闭本页面。</p>
                <ol className="update-card__login-steps">
                  <li>
                    <div>
                      <strong>复制登录命令</strong>
                      <p>点击按钮复制命令，或者手动选中下方命令。</p>
                      <div className="update-card__login-command">
                        <code>{loginCommand}</code>
                        <button type="button" className="btn btn-sm btn-secondary" onClick={() => void copyLoginCommand()}>
                          {loginCommandCopied ? "已复制，去终端运行" : "复制登录命令"}
                        </button>
                      </div>
                    </div>
                  </li>
                  <li>
                    <div>
                      <strong>在本机终端运行</strong>
                      <p>打开终端，粘贴命令并回车。{BRAND_DISPLAY_NAME} 会启动独立的 Playwright 认证浏览器，不会占用你日常 Chrome 的标签页或登录状态。</p>
                    </div>
                  </li>
                  <li>
                    <div>
                      <strong>完成认证并返回本页面</strong>
                      <p>在认证浏览器输入密码和二次验证码。看到终端显示 <code>Session 已验证保存</code>，或认证窗口自动关闭后，点击下方“登录完成，检查并继续更新”。</p>
                    </div>
                  </li>
                </ol>
                <p className="update-card__login-hint">首次启动认证浏览器可能需要下载组件，请稍候。若认证失败，保留终端提示并重新执行命令。</p>
                {clipboardStatus && (
                  <p role="status" className="update-card__copy-status">{clipboardStatus}</p>
                )}
              </section>
            )}
            {!handoff && !needsHelp && report?.release_summary && (
              <ReleaseSummary
                report={report}
                historical={reportIsHistorical}
                currentVersion={status?.current_version ?? APP_VERSION}
              />
            )}
            {!handoff && !needsHelp && status?.last_success_at && Number.isFinite(Date.parse(status.last_success_at)) && (
              <p className="update-card__meta">上次成功检查 <time dateTime={status.last_success_at}>
                {updateDateFormat.format(new Date(status.last_success_at))}
              </time></p>
            )}
          </>
        )}
      </div>
      <footer className="software-update__footer">
        {applying && (reconnectDelayed
          ? <button type="button" className="btn btn-md btn-primary" onClick={onReconnectUpdate}>立即重连</button>
          : <button type="button" className="btn btn-md btn-secondary" onClick={onClose}>在后台继续</button>)}
        {ready && (
          <>
            {laterButton("稍后刷新", composing)}
            {!composing && <button type="button" className="btn btn-md btn-primary" onClick={onReloadPage}>刷新工作台</button>}
          </>
        )}
        {migrationPending && (
          <>
            {laterButton("稍后处理")}
            <button type="button" className="btn btn-md btn-primary" onClick={() => void copyMigrationPrompt()}>复制迁移提示词</button>
          </>
        )}
        {checkButton}
        {canResume && apply && (
          requiresLogin && !showLogin
            ? <button type="button" className="btn btn-md btn-primary" onClick={() => {
              setClipboardStatus("");
              setLoginCommandCopied(false);
              setLoginInstructionsFor(loginKey);
            }}>完成邮箱登录</button>
            : <button type="button" className="btn btn-md btn-primary" aria-disabled={checkRunning} aria-busy={checkRunning || undefined}
              onClick={() => { if (!checkRunning) onApplyUpdate(apply.candidate_id, apply.target_version); }}>
              {requiresLogin ? "登录完成，检查并继续更新" : handoff ? "已完成操作，继续更新" : "继续更新"}
            </button>
        )}
        {!canResume && canStart && candidate && (
          <>
            {laterButton("稍后处理")}
            <button type="button" className="btn btn-md btn-primary" aria-disabled={checkRunning} aria-busy={checkRunning || undefined}
              onClick={() => { if (!checkRunning) onApplyUpdate(candidate.candidate_id, candidate.version); }}>
              开始更新
            </button>
          </>
        )}
      </footer>
    </dialog>
  );
}
