import React, { useEffect, useRef, useState } from "react";
import { formatFullChineseDateTime } from "../thread-view";

export type ContactInfo = {
  name: string;
  email: string;
  initial: string;
  color: string;
};

// Avatar gradients are named token recipes so their stops stay under the token audits.
const AVATAR_COLORS = [
  "var(--gradient-avatar-emerald)",
  "var(--gradient-avatar-sky)",
  "var(--gradient-avatar-indigo)",
  "var(--gradient-avatar-purple)",
  "var(--gradient-avatar-rose)",
  "var(--gradient-avatar-amber)",
];

function stringToColor(str: string): string {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = str.charCodeAt(i) + ((hash << 5) - hash);
  }
  const index = Math.abs(hash) % AVATAR_COLORS.length;
  return AVATAR_COLORS[index];
}

export function parseContactString(input?: string): ContactInfo[] {
  if (!input) return [];

  let rawItems: string[] = [];
  try {
    const parsed = JSON.parse(input);
    if (Array.isArray(parsed)) {
      rawItems = parsed.map((s) => String(s)).filter(Boolean);
    } else if (typeof parsed === "string") {
      rawItems = [parsed];
    }
  } catch {
    rawItems = input.split(/[,;]/).map((s) => s.trim()).filter(Boolean);
  }

  return rawItems.map((item) => {
    let name = "";
    let email = "";

    const match = item.match(/^\s*(?:"?([^"<]+?)"?\s*)?<([^>]+)>\s*$/);
    if (match) {
      name = (match[1] || "").trim();
      email = (match[2] || "").trim();
    }

    if (!email) {
      email = item.trim();
    }
    if (!name) {
      name = email.split("@")[0] || email;
    }

    const initial = (name[0] || email[0] || "?").toUpperCase();
    const color = stringToColor(email || name);

    return { name, email, initial, color };
  });
}

interface ContactHeaderProps {
  fromName?: string;
  fromAddr?: string;
  toListRaw?: string;
  ccListRaw?: string;
  toAddrRaw?: string;
  dateStr?: string;
}

export function ContactHeader({
  fromName,
  fromAddr,
  toListRaw,
  ccListRaw,
  toAddrRaw,
  dateStr,
}: ContactHeaderProps) {
  const [expanded, setExpanded] = useState<boolean>(false);
  const [copyFeedback, setCopyFeedback] = useState<{
    message: string;
    tone: "success" | "warning";
  } | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyGenerationRef = useRef(0);

  useEffect(() => () => {
    copyGenerationRef.current += 1;
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  const showCopyFeedback = (message: string, tone: "success" | "warning" = "success") => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    setCopyFeedback({ message, tone });
    copyTimerRef.current = setTimeout(() => {
      setCopyFeedback(null);
      copyTimerRef.current = null;
    }, 2200);
  };

  const writeClipboard = (text: string, successMessage: string) => {
    if (!text) return;
    const generation = ++copyGenerationRef.current;
    let writePromise: Promise<void> | undefined;
    try {
      writePromise = navigator.clipboard?.writeText(text);
    } catch {
      showCopyFeedback("复制失败，请手动复制", "warning");
      return;
    }
    if (!writePromise) {
      showCopyFeedback("复制失败，请手动复制", "warning");
      return;
    }
    void writePromise.then(
      () => {
        if (generation !== copyGenerationRef.current) return;
        showCopyFeedback(successMessage, "success");
      },
      () => {
        if (generation !== copyGenerationRef.current) return;
        showCopyFeedback("复制失败，请手动复制", "warning");
      },
    );
  };

  // Parse sender
  const senderEmail = fromAddr || "";
  const senderName = fromName || senderEmail.split("@")[0] || "发件人";
  const senderContact: ContactInfo = {
    name: senderName,
    email: senderEmail,
    initial: (senderName[0] || senderEmail[0] || "发").toUpperCase(),
    color: stringToColor(senderEmail || senderName),
  };

  // Parse recipients
  const toContacts = parseContactString(toListRaw || toAddrRaw);
  const ccContacts = parseContactString(ccListRaw);
  const totalRecipients = toContacts.length + ccContacts.length;
  const hasAnyEmail = Boolean(
    senderContact.email
    || toContacts.some((c) => c.email)
    || ccContacts.some((c) => c.email),
  );

  const handleCopySingle = (email: string, e: React.MouseEvent) => {
    e.stopPropagation();
    writeClipboard(email, `已复制: ${email}`);
  };

  const handleCopyAll = (e: React.MouseEvent) => {
    e.stopPropagation();
    const allEmails = [
      senderContact.email,
      ...toContacts.map((c) => c.email),
      ...ccContacts.map((c) => c.email),
    ]
      .filter(Boolean)
      .join(", ");
    writeClipboard(allEmails, "已复制全员邮箱地址");
  };

  return (
    <div className="contact-header-shell">
      {/* Persistent live region for screen readers; visual pill renders only while active. */}
      <div className="contact-header-toast-region" role="status" aria-live="polite">
        {copyFeedback && (
          <div
            className={`contact-header-toast${copyFeedback.tone === "warning" ? " contact-header-toast--warning" : ""}`}
            onClick={(e) => e.stopPropagation()}
          >
            {copyFeedback.tone === "warning" ? (
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden="true">
                <circle cx="12" cy="12" r="10" />
                <line x1="12" y1="8" x2="12" y2="12" />
                <line x1="12" y1="16" x2="12.01" y2="16" />
              </svg>
            ) : (
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" aria-hidden="true">
                <polyline points="20 6 9 17 4 12" />
              </svg>
            )}
            <span>{copyFeedback.message}</span>
          </div>
        )}
      </div>

      {/* Main Sender & Date Header Row */}
      <div
        className={`contact-header-main${totalRecipients > 0 ? " contact-header-main--interactive" : ""}`}
        onClick={() => totalRecipients > 0 && setExpanded(!expanded)}
        title={totalRecipients > 0 ? (expanded ? "点击收起联系人列表" : "点击展开联系人列表") : undefined}
      >
        {/* Sender Info Block */}
        <div className="contact-header-sender">
          {/* Avatar with Gradient */}
          <div
            className="contact-header-avatar"
            style={{ background: senderContact.color }}
            aria-hidden="true"
          >
            {senderContact.initial}
          </div>

          <div className="contact-header-sender-lines">
            <div className="contact-header-sender-row">
              <span className="contact-header-name">
                {senderContact.name}
              </span>
              {senderContact.email && (
                <button
                  type="button"
                  onClick={(e) => handleCopySingle(senderContact.email, e)}
                  className="contact-header-email-pill"
                  title="点击复制发件人邮箱"
                  aria-label={`复制发件人 ${senderContact.name} 的邮箱 ${senderContact.email}`}
                >
                  <span className="contact-header-email-text">&lt;{senderContact.email}&gt;</span>
                  <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                    <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                  </svg>
                </button>
              )}
              {totalRecipients > 0 && (
                <>
                  <span className="contact-header-sep" aria-hidden="true">·</span>
                  <button
                    type="button"
                    aria-expanded={expanded}
                    onClick={(e) => {
                      e.stopPropagation();
                      setExpanded((prev) => !prev);
                    }}
                    className={`btn btn-xs contact-header-action-btn ${expanded ? "btn-tint-blue" : "btn-ghost"}`}
                  >
                    {expanded ? (
                      <span>收起联系人 ▴</span>
                    ) : (
                      <>
                        <span className="contact-header-recipient-summary">
                          {toContacts[0] ? `至 ${toContacts[0].name}` : `抄送 ${ccContacts[0]?.name || "抄送人"}`}
                        </span>
                        {totalRecipients > 1 && <span className="contact-header-recipient-count">{` 等 ${totalRecipients} 人`}</span>}
                        <span aria-hidden="true"> ▾</span>
                      </>
                    )}
                  </button>
                </>
              )}
            </div>
          </div>
        </div>

        {/* Date & Copy-All Actions */}
        <div className="contact-header-meta">
          {dateStr && (
            <div className="contact-header-date">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <circle cx="12" cy="12" r="10" />
                <polyline points="12 6 12 12 16 14" />
              </svg>
              <span>{formatFullChineseDateTime(dateStr)}</span>
            </div>
          )}

          <button
            type="button"
            onClick={handleCopyAll}
            disabled={!hasAnyEmail}
            title="复制发件人、收件人和抄送全员邮箱"
            className="btn btn-xs btn-ghost contact-header-action-btn"
          >
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
            </svg>
            <span>复制全员</span>
          </button>
        </div>
      </div>

      {/* Expanded Recipients & CC Detail Drawer */}
      {expanded && totalRecipients > 0 && (
        <div
          className="contact-header-drawer"
          onClick={(e) => e.stopPropagation()}
        >
          {/* To Section */}
          {toContacts.length > 0 && (
            <div className="contact-header-drawer-group">
              <div className="contact-header-drawer-head">
                <span className="contact-header-group-badge contact-header-group-badge--to">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" className="contact-header-badge-icon" aria-hidden="true">
                    <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
                    <circle cx="12" cy="7" r="4" />
                  </svg>
                  收件人 ({toContacts.length} 人)
                </span>
              </div>

              <div className="contact-header-chip-list">
                {toContacts.map((contact, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={(e) => handleCopySingle(contact.email, e)}
                    className="contact-header-recipient-chip"
                    title={`点击复制: ${contact.email}`}
                    aria-label={`复制收件人 ${contact.name} 的邮箱 ${contact.email}`}
                  >
                    <span
                      className="contact-header-recipient-avatar"
                      style={{ background: contact.color }}
                      aria-hidden="true"
                    >
                      {contact.initial}
                    </span>
                    <strong className="contact-header-recipient-name">{contact.name}</strong>
                    <span className="contact-header-recipient-email">
                      &lt;{contact.email}&gt;
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* CC Section */}
          {ccContacts.length > 0 && (
            <div className="contact-header-drawer-group">
              <div className="contact-header-drawer-head">
                <span className="contact-header-group-badge contact-header-group-badge--cc">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" className="contact-header-badge-icon" aria-hidden="true">
                    <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
                    <circle cx="9" cy="7" r="4" />
                    <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
                    <path d="M16 3.13a4 4 0 0 1 0 7.75" />
                  </svg>
                  抄送 ({ccContacts.length} 人)
                </span>
              </div>

              <div className="contact-header-chip-list">
                {ccContacts.map((contact, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={(e) => handleCopySingle(contact.email, e)}
                    className="contact-header-recipient-chip"
                    title={`点击复制: ${contact.email}`}
                    aria-label={`复制抄送人 ${contact.name} 的邮箱 ${contact.email}`}
                  >
                    <span
                      className="contact-header-recipient-avatar"
                      style={{ background: contact.color }}
                      aria-hidden="true"
                    >
                      {contact.initial}
                    </span>
                    <strong className="contact-header-recipient-name">{contact.name}</strong>
                    <span className="contact-header-recipient-email">
                      &lt;{contact.email}&gt;
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
