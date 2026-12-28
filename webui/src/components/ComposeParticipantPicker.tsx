import React, { useMemo } from "react";

import type { HumanComposeMode, HumanComposeSource } from "../workspace/types";
import { UiIcon } from "./ui/SvgIcon";

type ParticipantLists = { to: string[]; cc: string[] };

export type ComposeParticipantPickerProps = {
  mode: HumanComposeMode;
  source: HumanComposeSource | null;
  senderEmail: string;
  recipients: ParticipantLists;
  onCarry: (participants: ParticipantLists) => void;
  disabled?: boolean;
};

function normalize(value: string): string {
  const match = value.trim().match(/<([^<>]+)>$/u);
  return (match ? match[1] : value).trim().toLowerCase();
}

function unique(values: string[], excluded: Set<string>): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const address = normalize(value);
    if (!address || excluded.has(address) || seen.has(address)) continue;
    seen.add(address);
    result.push(address);
  }
  return result;
}

function sourceDateLabel(value: string | null): string {
  if (!value) return "时间未知";
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat("zh-CN", {
        timeZone: "Asia/Shanghai",
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).format(date)
    : value;
}

export function ComposeParticipantPicker({
  mode,
  source,
  senderEmail,
  recipients,
  onCarry,
  disabled = false,
}: ComposeParticipantPickerProps) {
  const excluded = useMemo(() => new Set([
    normalize(senderEmail),
    ...recipients.to.map(normalize),
    ...recipients.cc.map(normalize),
  ].filter(Boolean)), [recipients.cc, recipients.to, senderEmail]);
  const sourceTo = source?.to || [];
  const sourceCc = source?.cc || [];
  const replyAllCc = useMemo(() => unique([...sourceTo, ...sourceCc], excluded), [excluded, sourceCc, sourceTo]);
  const forwardTo = useMemo(() => unique(sourceTo, new Set([normalize(senderEmail), ...recipients.to.map(normalize)])), [recipients.to, senderEmail, sourceTo]);
  const forwardCc = useMemo(() => unique(sourceCc, new Set([
    normalize(senderEmail),
    ...recipients.to.map(normalize),
    ...recipients.cc.map(normalize),
    ...forwardTo.map(normalize),
  ])), [forwardTo, recipients.cc, recipients.to, senderEmail, sourceCc]);

  if (!source || mode === "new") return null;

  return (
    <section className="compose-participant-context" aria-label="原邮件上下文">
      <div className="compose-participant-context__header">
        <div className="compose-participant-context__summary">
          <span className="compose-participant-context__tag">
            {mode === "reply" ? <><UiIcon name="reply" size={13} /> 回复上下文</> : <><UiIcon name="forward" size={13} /> 转发上下文</>}
          </span>
          <strong className="compose-participant-context__subject" title={source.subject || "（无主题）"}>
            {source.subject || "（无主题）"}
          </strong>
          <span className="compose-participant-context__meta-text">
            来自：{source.from.name || source.from.email || "未知联系人"} · 原收件人 {sourceTo.length} 人 · 抄送 {sourceCc.length} 人
            {source.attachment_count > 0 ? ` · 附件 ${source.attachment_count} 个` : ""}
            {source.date ? ` · ${sourceDateLabel(source.date)}` : ""}
          </span>
        </div>
        <div className="compose-participant-context__actions">
          {mode === "reply" ? (
            <button
              type="button"
              className="btn btn-secondary btn-sm compose-context-btn"
              data-testid="compose-reply-all"
              onClick={() => onCarry({ to: [], cc: replyAllCc })}
              disabled={disabled || replyAllCc.length === 0}
            >
              {replyAllCc.length ? `回复全部（添加 ${replyAllCc.length} 位）` : "已包含全部参与人"}
            </button>
          ) : (
            <>
              <button
                type="button"
                className="btn btn-secondary btn-sm compose-context-btn"
                data-testid="compose-carry-to"
                onClick={() => onCarry({ to: forwardTo, cc: [] })}
                disabled={disabled || forwardTo.length === 0}
              >
                {forwardTo.length ? `带出原收件人（${forwardTo.length}）` : "原收件人已带出"}
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm compose-context-btn"
                data-testid="compose-carry-cc"
                onClick={() => onCarry({ to: [], cc: forwardCc })}
                disabled={disabled || forwardCc.length === 0}
              >
                {forwardCc.length ? `带出原抄送（${forwardCc.length}）` : "原抄送已带出"}
              </button>
            </>
          )}
        </div>
      </div>
      <p className="compose-participant-context__hint">
        {mode === "reply" ? "默认仅回复发件人；需要其他参与人时，可明确选择回复全部。" : "参与人只会在你明确点击后带入，可逐个移除或继续搜索添加。"}
      </p>
    </section>
  );
}
