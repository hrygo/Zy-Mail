import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  computeActiveSlotKey,
  handoffAgentPrompt,
  normalizeDailyScheduleEmailIds,
  useAgentHandoffContext,
} from "../agent-handoff";
import { AgentPromptAction } from "./AgentPromptAction";
import "../styles/daily-schedule-guide.css";
import { BRAND_DISPLAY_NAME } from "../brand";

type DailyScheduleGuideProps = {
  onSkip?: () => void;
  onViewReport?: () => void;
  todayReportAvailable?: boolean;
  initialExpanded?: boolean;
};

type ScheduleStatus = {
  status: "disabled" | "needs_action" | "external_ready";
  has_plan_hint: boolean;
  expired: boolean;
  provider: string | null;
  verified_at: string | null;
  mailbox_hint: string;
};

type Schedule = { repeat: "weekdays" | "daily"; time: string; timeZone: string };
type Instruction = "setup" | "change" | "pause" | "verify";
type ManagementAction = Exclude<Instruction, "setup">;

const DEFAULT_SCHEDULE: Schedule = { repeat: "weekdays", time: "08:00", timeZone: "Asia/Shanghai" };
const RECURRING_TASK = `使用 ${BRAND_DISPLAY_NAME} Skill 完成今天的邮件日报，并按本机已授权的设置交付。`;
const COMMON_TIME_ZONES = new Map([
  ["Asia/Shanghai", "北京时间（Asia/Shanghai）"],
  ["Asia/Hong_Kong", "香港时间（Asia/Hong_Kong）"],
  ["Asia/Singapore", "新加坡时间（Asia/Singapore）"],
  ["Asia/Tokyo", "东京时间（Asia/Tokyo）"],
  ["Europe/London", "伦敦时间（Europe/London）"],
  ["America/New_York", "纽约时间（America/New_York）"],
  ["America/Los_Angeles", "洛杉矶时间（America/Los_Angeles）"],
  ["UTC", "协调世界时（UTC）"],
]);
const OTHER_TIME_ZONES = (Intl.supportedValuesOf?.("timeZone") ?? [])
  .filter((zone) => !COMMON_TIME_ZONES.has(zone));
const INSTRUCTION_LABELS: Record<Instruction, string> = {
  setup: "复制设置消息",
  change: "复制改期指令",
  pause: "复制暂停指令",
  verify: "复制核对指令",
};
const MANAGEMENT_ACTIONS: { id: ManagementAction; label: string }[] = [
  { id: "change", label: "更改时间" },
  { id: "pause", label: "暂停日报" },
  { id: "verify", label: "核对原计划" },
];
const CHECKED_AT_FORMAT = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "long",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: "Asia/Shanghai",
});

function parseStatus(value: ScheduleStatus): ScheduleStatus {
  if (
    !value ||
    !["disabled", "needs_action", "external_ready"].includes(value.status) ||
    typeof value.has_plan_hint !== "boolean" ||
    typeof value.expired !== "boolean" ||
    (value.provider !== null && typeof value.provider !== "string") ||
    (value.verified_at !== null && typeof value.verified_at !== "string") ||
    typeof value.mailbox_hint !== "string" || !value.mailbox_hint.trim()
  ) {
    throw new Error("Invalid daily schedule status");
  }
  return value;
}

function scheduleSummary({ repeat, time, timeZone }: Schedule) {
  const repetition = repeat === "weekdays" ? "每周一至周五" : "每天";
  return `${repetition} ${time || "请选择时间"}（${timeZone}）`;
}

function setupRequest(summary: string) {
  return `请帮我设置 ${BRAND_DISPLAY_NAME} 晨间日报，${summary}运行。`;
}

function buildInstruction(instruction: Instruction, summary: string, source: string) {
  const samePlan = `请用 ${BRAND_DISPLAY_NAME} Skill 核对这个工作台和邮箱的原晨间日报计划。若归属不明确，请先让我辨认。`;
  const prompts: Record<Instruction, string> = {
    setup: `${setupRequest(summary)}请用 ${BRAND_DISPLAY_NAME} Skill 先查找这个邮箱的日报任务。有符合安排的任务就沿用。如果已有任务的安排不同，告诉我当前安排，先问我再改。没有任务就帮我创建一条。每次运行的任务正文如下。\n\n「${RECURRING_TASK}」\n\n请按 Skill 的流程核对并登记任务，再告诉我实际的重复规则、时间和时区。这次只设置定时任务。`,
    change: `${samePlan}请在原计划上改期为${summary}。请按 Skill 的自动化接力流程回读并登记同一计划，告诉我实际的重复规则、运行时间和时区。找不到原计划就告诉我。这次只改期。`,
    pause: `${samePlan}请停用原计划并回读，确认停用后按 Skill 的自动化接力流程清空本地登记。找不到原计划就告诉我。这次只暂停计划。`,
    verify: `${samePlan}请按 Skill 的自动化接力流程回读并核对原计划，再登记已核实的计划，告诉我实际的启用状态和运行节奏。找不到原计划就告诉我。请保留原计划和节奏。这次只核对计划。`,
  };
  return `${prompts[instruction]}\n\n${source}`;
}

function keepEditingKeys(event: KeyboardEvent<HTMLElement>) {
  if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) event.stopPropagation();
}

function ScheduleFields({
  schedule,
  onChange,
  focusOnOpen,
}: {
  schedule: Schedule;
  onChange: (schedule: Schedule) => void;
  focusOnOpen?: (element: HTMLSelectElement) => void;
}) {
  const repeatField = useRef<HTMLSelectElement>(null);

  useEffect(() => {
    if (repeatField.current) focusOnOpen?.(repeatField.current);
  }, [focusOnOpen]);

  return (
    <div className="daily-schedule__fields">
      <label>
        <span>重复</span>
        <select ref={repeatField} value={schedule.repeat} onKeyDown={keepEditingKeys}
          onChange={(event) => onChange({ ...schedule, repeat: event.target.value === "daily" ? "daily" : "weekdays" })}>
          <option value="weekdays">周一至周五</option>
          <option value="daily">每天</option>
        </select>
      </label>
      <label>
        <span>时间</span>
        <input type="time" value={schedule.time} required onKeyDown={keepEditingKeys}
          onChange={(event) => onChange({ ...schedule, time: event.target.value })} />
      </label>
      <label>
        <span>时区</span>
        <select value={schedule.timeZone} onKeyDown={keepEditingKeys}
          onChange={(event) => onChange({ ...schedule, timeZone: event.target.value })}>
          {Array.from(COMMON_TIME_ZONES, ([zone, label]) => <option key={zone} value={zone}>{label}</option>)}
          {OTHER_TIME_ZONES.length > 0 && (
            <optgroup label="其他时区">
              {OTHER_TIME_ZONES.map((zone) => <option key={zone}>{zone}</option>)}
            </optgroup>
          )}
        </select>
      </label>
      <p className="daily-schedule__summary">
        {scheduleSummary(schedule)}
        {schedule.repeat === "weekdays" && " · 节假日照常"}
      </p>
    </div>
  );
}

function PromptCopy({
  prompt,
  copyLabel,
  fullTextLabel = "查看指令全文",
  disabled = false,
  transferred = false,
  disableDirectHandoff = false,
  onTransferred,
  checkButton,
}: {
  prompt: string;
  copyLabel: string;
  fullTextLabel?: string;
  disabled?: boolean;
  transferred?: boolean;
  disableDirectHandoff?: boolean;
  onTransferred?: () => void;
  checkButton?: ReactNode;
}) {
  const [showText, setShowText] = useState(false);
  const [feedback, setFeedback] = useState<"clipboard" | "agent_run" | "manual" | undefined>();
  const generation = useRef(0);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const textId = useId();
  const copyButton = useRef<HTMLButtonElement>(null);
  const agentCtx = useAgentHandoffContext();
  useEffect(() => () => {
    generation.current += 1;
  }, []);

  useEffect(() => {
    setFeedback(undefined);
  }, [prompt]);

  const enabledProviders = agentCtx ? agentCtx.providers.filter((p) => p.enabled) : [];
  const defaultAgent = agentCtx
    ? (enabledProviders.find((p) => p.providerId === agentCtx.defaultProviderId) ?? enabledProviders[0] ?? null)
    : null;
  const dailySlotKey = computeActiveSlotKey("daily_schedule");
  const activeDailyRun = agentCtx?.activeRunsBySlot[dailySlotKey];
  const isDailyStarting = Boolean(agentCtx?.startingSlots?.[dailySlotKey]);
  const isDailyRunning = Boolean(
    activeDailyRun && (activeDailyRun.status === "running" || activeDailyRun.status === "waiting_permission"),
  );
  const isDailyBusy = isDailyRunning || isDailyStarting;
  const runningAgentName = activeDailyRun
    ? (agentCtx?.providers.find((p) => p.providerId === activeDailyRun.providerId)?.displayName
      ?? defaultAgent?.displayName
      ?? "Agent")
    : (defaultAgent?.displayName ?? "Agent");

  const selectText = useCallback(() => {
    textarea.current?.focus();
    textarea.current?.select();
  }, []);

  useEffect(() => {
    if (showText && feedback === "manual") selectText();
  }, [feedback, selectText, showText]);

  const sendToAgent = async () => {
    if (!agentCtx || !defaultAgent || disableDirectHandoff || isDailyStarting) return;
    if (isDailyRunning && activeDailyRun) {
      agentCtx.openDrawerForRun(activeDailyRun.runId, {
        sourceKind: "daily_schedule",
        meta: { title: "晨间日报定时设置", emailIds: normalizeDailyScheduleEmailIds([]) },
        resetKey: "daily_schedule",
        prompt,
      });
      return;
    }
    const request = ++generation.current;
    const result = await agentCtx.startRun({
      sourceKind: "daily_schedule",
      prompt,
      meta: { title: "晨间日报定时设置", emailIds: normalizeDailyScheduleEmailIds([]) },
      resetKey: "daily_schedule",
    });
    if (generation.current !== request) return;
    if (result.ok) {
      setFeedback("agent_run");
      onTransferred?.();
    }
  };

  const copy = async () => {
    const request = ++generation.current;
    try {
      const result = await handoffAgentPrompt({
        sourceKind: "daily_schedule",
        prompt,
        meta: { emailIds: normalizeDailyScheduleEmailIds([]) },
      });
      if (generation.current !== request) return;
      if (result.delivery === "clipboard") {
        setFeedback("clipboard");
        onTransferred?.();
        return;
      }
      setShowText(true);
      setFeedback("manual");
      selectText();
    } catch {
      if (generation.current !== request) return;
      setShowText(true);
      setFeedback("manual");
      selectText();
    }
  };

  return (
    <div className="daily-schedule__prompt">
      <div className="daily-schedule__actions">
        {!disableDirectHandoff && agentCtx !== null && !disabled && (
          <span data-testid="daily-schedule-agent-run-btn">
            <AgentPromptAction
              sourceKind="daily_schedule"
              prompt={prompt}
              resetKey="daily_schedule"
              meta={{ title: "晨间日报定时设置", emailIds: normalizeDailyScheduleEmailIds([]) }}
            />
          </span>
        )}
        {!disableDirectHandoff && agentCtx !== null && disabled && defaultAgent && (
          <button
            type="button"
            className="btn btn-md btn-primary"
            disabled={!isDailyRunning || isDailyStarting}
            aria-busy={isDailyBusy || undefined}
            data-testid="daily-schedule-agent-run-btn"
            onClick={() => void sendToAgent()}
          >
            {isDailyRunning
              ? `${runningAgentName} 运行中…`
              : isDailyStarting
                ? `正在启动 ${defaultAgent.displayName}…`
                : `交给 ${defaultAgent.displayName}`}
          </button>
        )}
        <button type="button" ref={copyButton} className={`btn btn-md ${transferred || (!disableDirectHandoff && agentCtx !== null) ? "btn-secondary" : "btn-primary"}`}
          disabled={disabled} onClick={() => void copy()}>
          {transferred ? "重新复制" : copyLabel}
        </button>
        {checkButton}
        <button type="button" className="btn btn-sm btn-ghost" onClick={() => setShowText((open) => !open)}
          aria-expanded={showText} aria-controls={textId} disabled={disabled}>
          {showText ? "收起全文" : fullTextLabel}
        </button>
      </div>
      <div className="daily-schedule__message" role="status">
        {feedback === "manual" && showText && <p>剪贴板不可用，可以全选并手动复制。</p>}
        {feedback === "agent_run" && (
          <p>已启动 {runningAgentName} 协作分析，请在右侧实时会话抽屉中查看进度并按需审批。</p>
        )}
        {feedback === "clipboard" && (
          <p>{onTransferred ? "已复制。打开 Agent 的聊天框，粘贴并发送这条消息。" : "已复制每次任务正文"}</p>
        )}
      </div>
      {showText && (
        <div id={textId} className="daily-schedule__manual-copy">
          <textarea ref={textarea} rows={6} value={prompt} readOnly aria-label={fullTextLabel}
            onKeyDown={keepEditingKeys} />
          <div className="daily-schedule__actions">
            <button type="button" className="btn btn-md btn-secondary" onClick={selectText}>全选</button>
            {onTransferred && (
              <button type="button" className="btn btn-md btn-secondary" onClick={() => {
                generation.current += 1;
                setFeedback("clipboard");
                onTransferred();
                copyButton.current?.focus();
              }}>已手动复制</button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function HelpDisclosure({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  return (
    <div className="daily-schedule__disclosure">
      <button type="button" className="btn btn-sm btn-ghost" aria-expanded={open} aria-controls={detailsId}
        onClick={() => setOpen((value) => !value)}>
        {label}
      </button>
      {open && <div id={detailsId} className="daily-schedule__help">{children}</div>}
    </div>
  );
}

export function DailyScheduleGuide({
  onSkip,
  onViewReport,
  todayReportAvailable,
  initialExpanded = false,
}: DailyScheduleGuideProps) {
  const [expanded, setExpanded] = useState(initialExpanded);
  const focusForm = useRef(false);
  const [schedule, setSchedule] = useState<Schedule>(DEFAULT_SCHEDULE);
  const [status, setStatus] = useState<ScheduleStatus | null>(null);
  const [readFailed, setReadFailed] = useState(false);
  const [checking, setChecking] = useState(true);
  const [completedRead, setCompletedRead] = useState(0);
  const [requestedCheck, setRequestedCheck] = useState(false);
  const [transfer, setTransfer] = useState<{ prompt: string; read: number }>();
  const [managementAction, setManagementAction] = useState<ManagementAction>();
  const request = useRef<AbortController | null>(null);
  const startedReads = useRef(0);
  const headingId = useId();

  const checkStatus = useCallback(async () => {
    if (request.current) return;
    const controller = new AbortController();
    const revision = ++startedReads.current;
    request.current = controller;
    setChecking(true);
    try {
      const response = await fetch("/api/daily-schedule/status", {
        signal: controller.signal,
        cache: "no-store",
      });
      if (!response.ok) throw new Error("Could not read daily schedule status");
      const next = parseStatus(await response.json());
      if (controller.signal.aborted) return;
      setStatus(next);
      if (next.status === "external_ready") setRequestedCheck(false);
      setCompletedRead(revision);
      setReadFailed(false);
    } catch {
      if (!controller.signal.aborted) setReadFailed(true);
    } finally {
      if (request.current === controller) {
        request.current = null;
        setChecking(false);
      }
    }
  }, []);

  useEffect(() => {
    let away = false;
    const leave = () => { away = true; };
    const recheck = () => {
      if (!away || document.visibilityState === "hidden") return;
      away = false;
      request.current?.abort();
      request.current = null;
      void checkStatus();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") leave();
      else recheck();
    };
    void checkStatus();
    window.addEventListener("blur", leave);
    window.addEventListener("focus", recheck);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      request.current?.abort();
      request.current = null;
      window.removeEventListener("blur", leave);
      window.removeEventListener("focus", recheck);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [checkStatus]);

  const ready = status?.status === "external_ready";
  const needsReview = status?.status === "needs_action" && status.has_plan_hint;
  const setup = Boolean(status && !ready && !needsReview && expanded);
  const invite = Boolean(status && !ready && !needsReview && !expanded);
  const instruction = setup ? "setup" : needsReview ? "verify" : ready ? managementAction : undefined;
  const summary = scheduleSummary(schedule);
  const source = status ? `来源工作台 ${window.location.origin} · 邮箱 ${status.mailbox_hint}` : "";
  const prompt = instruction ? buildInstruction(instruction, summary, source) : undefined;
  const manualVerifyPrompt = setup ? buildInstruction("verify", summary, source) : undefined;
  const transferred = Boolean(transfer && (transfer.prompt === prompt || transfer.prompt === manualVerifyPrompt));
  const checkedAfterCopy = Boolean(transfer && transferred && completedRead > transfer.read);
  const notConfirmed = setup && (requestedCheck || checkedAfterCopy);
  const checkedAt = Date.parse(status?.verified_at ?? "");
  const focusSetup = useCallback((element: HTMLSelectElement) => {
    if (!focusForm.current) return;
    focusForm.current = false;
    element.focus();
  }, []);

  const updateSchedule = (next: Schedule) => {
    setSchedule(next);
    setTransfer(undefined);
  };
  const markTransferred = (text: string) => setTransfer({ prompt: text, read: startedReads.current });

  const checkButton = (
    <button type="button" className={`btn btn-md ${transferred ? "btn-primary" : "btn-secondary"}`}
      onClick={() => {
        if (setup) setRequestedCheck(true);
        void checkStatus();
      }} aria-disabled={checking} aria-busy={checking || undefined}>
      {readFailed ? "重试" : notConfirmed ? "再次检查" : "检查设置结果"}
    </button>
  );
  const renderInstruction = (kind: Instruction, text: string, showCheckButton: boolean) => (
    <PromptCopy key={text} prompt={text} copyLabel={INSTRUCTION_LABELS[kind]}
      disabled={(kind === "setup" || kind === "change") && !schedule.time}
      transferred={transfer?.prompt === text} onTransferred={() => markTransferred(text)}
      checkButton={showCheckButton ? checkButton : undefined} />
  );

  return (
    <section className="daily-schedule" aria-labelledby={headingId}>
      <div role="status" className="daily-schedule__message">
        {!status && <h3 id={headingId}>晨间日报定时设置</h3>}
        {ready && <h3 id={headingId}>{readFailed ? "晨间日报定时设置" : "日报计划已核对"}</h3>}
        {needsReview && <h3 id={headingId}>请让 Agent 再核对一次原计划</h3>}
        {checking && <p>正在读取日报设置…</p>}
        {!checking && readFailed && <p>暂时无法读取设置结果</p>}
        {!readFailed && ready && (
          <>
            <p>上次核对{status?.provider && ` · ${status.provider}`}{Number.isFinite(checkedAt) && ` · ${CHECKED_AT_FORMAT.format(checkedAt)}（Asia/Shanghai）`}</p>
            {todayReportAvailable === false && <p>今天的日报尚未生成。生成后会显示在这里。</p>}
          </>
        )}
        {!readFailed && needsReview && status?.expired && <p>上次核对已过期，计划可能仍在运行</p>}
        {!checking && !readFailed && status?.status === "disabled" && managementAction === "pause" && <p>本机尚无有效登记。</p>}
        {!checking && !readFailed && notConfirmed && (
          <p>还没看到 Agent 的确认。请让 Agent 核对并登记定时任务，然后再次检查。</p>
        )}
      </div>
      {readFailed && !ready && !prompt && checkButton}

      {invite && (
        <>
          <h3 id={headingId}>上班前，先看哪些邮件需要你处理</h3>
          <p>在常用 Agent 的聊天框里发条消息，请它帮你创建定时任务。到点生成的日报会出现在「今日聚焦」。</p>
          <div className="daily-schedule__actions">
            <button type="button" className={`btn btn-md ${onSkip ? "btn-secondary" : "btn-primary"}`} onClick={() => {
              focusForm.current = true;
              setExpanded(true);
            }}>
              {status?.status === "needs_action" ? "继续设置晨间日报" : "设置定时日报"}
            </button>
            {onSkip && <button type="button" className="btn btn-sm btn-ghost" onClick={onSkip}>稍后设置</button>}
          </div>
        </>
      )}

      {setup && (
        <>
          <h3 id={headingId}>在我的 Agent 中设置晨间日报</h3>
          {!notConfirmed && status?.status === "disabled" && initialExpanded && managementAction !== "pause" && <p>本机尚无有效登记。</p>}
          <p>在这台电脑上打开已接入 {BRAND_DISPLAY_NAME}、支持定时任务的 Agent。你可以用自己的话，带上页面显示的来源工作台和脱敏邮箱，也可以复制设置消息。</p>
          <ScheduleFields schedule={schedule} onChange={updateSchedule} focusOnOpen={focusSetup} />
          <p>所选时区决定触发时间，日报归属日期按北京时间计算。</p>
          <ol className="daily-schedule__steps">
            <li>在 Agent 的聊天框里发出请求。{schedule.time && `例如「${setupRequest(summary)} ${source}」`}</li>
            <li>Agent 会为你创建或复用定时任务。等它确认后，回到这里点「检查设置结果」。</li>
          </ol>
        </>
      )}

      {!ready && prompt && instruction && renderInstruction(instruction, prompt, true)}

      {ready && (
        <>
          <div className="daily-schedule__actions">
            {todayReportAvailable !== false && onViewReport && (
              <button type="button" className="btn btn-md btn-primary" onClick={onViewReport}>{todayReportAvailable ? "查看今日晨报" : "打开晨报工作台"}</button>
            )}
            {checkButton}
          </div>
          <HelpDisclosure label="在 Agent 中管理">
            <p>把所选消息发到原 Agent 的聊天框，由它更新或核对定时任务。</p>
            <div className="daily-schedule__actions">
              {MANAGEMENT_ACTIONS.map(({ id, label }) => (
                <button type="button" key={id} aria-pressed={managementAction === id}
                  className="btn btn-md btn-secondary"
                  onClick={() => { setManagementAction(id); setTransfer(undefined); }}>
                  {label}
                </button>
              ))}
            </div>
            {managementAction === "change" && <ScheduleFields schedule={schedule} onChange={updateSchedule} />}
            {managementAction && prompt && renderInstruction(managementAction, prompt, false)}
          </HelpDisclosure>
          <HelpDisclosure label="检查最近一次运行">
            <p>在原 Agent 的任务记录中查看晨间日报是否触发、运行结果和报错。</p>
          </HelpDisclosure>
        </>
      )}

      {!setup && source && prompt && (
        <p className="daily-schedule__source">
          当前邮箱：{status?.mailbox_hint}（复制指令时会自动附带本机连接信息）
        </p>
      )}

      {prompt && (
        <HelpDisclosure label={`Agent 找不到 ${BRAND_DISPLAY_NAME}`}>
          <p>请切换到安装 {BRAND_DISPLAY_NAME} 的这台电脑，在能使用 {BRAND_DISPLAY_NAME} Skill 的 Agent 会话里重新发送。</p>
        </HelpDisclosure>
      )}
      {manualVerifyPrompt && (
        <HelpDisclosure label="在 Agent 的任务页面手动设置">
          <p>如果 Agent 无法在聊天中创建任务，但提供任务页面，可以在那里填写以下内容。</p>
          <p><strong>任务名</strong>{" "}晨间日报</p>
          <p><strong>运行安排</strong>{" "}{summary}{schedule.repeat === "weekdays" && " · 节假日照常"}</p>
          <PromptCopy prompt={RECURRING_TASK} copyLabel="复制每次任务正文" fullTextLabel="查看每次任务正文" disableDirectHandoff />
          <p>保存并启用后，请具备调度读取能力的 Agent 核对同一计划。</p>
          <PromptCopy key={manualVerifyPrompt} prompt={manualVerifyPrompt} copyLabel="复制核对指令"
            fullTextLabel="查看核对指令全文" transferred={transfer?.prompt === manualVerifyPrompt}
            onTransferred={() => markTransferred(manualVerifyPrompt)} />
          <p>如果宿主没有调度能力，也可以把每次任务正文发给 Agent，按需生成当天日报。</p>
        </HelpDisclosure>
      )}
      {!invite && onSkip && <button type="button" className="btn btn-sm btn-ghost" onClick={onSkip}>稍后设置</button>}
    </section>
  );
}
