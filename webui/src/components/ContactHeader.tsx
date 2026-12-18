import React, { useState } from "react";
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
  const [copiedTooltip, setCopiedTooltip] = useState<string | null>(null);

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

  const handleCopySingle = (email: string, e: React.MouseEvent) => {
    e.stopPropagation();
    navigator.clipboard.writeText(email);
    setCopiedTooltip(`已复制: ${email}`);
    setTimeout(() => setCopiedTooltip(null), 2200);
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
    navigator.clipboard.writeText(allEmails);
    setCopiedTooltip("已复制全员邮箱地址");
    setTimeout(() => setCopiedTooltip(null), 2200);
  };

  return (
    <div
      onClick={() => totalRecipients > 0 && setExpanded(!expanded)}
      title={totalRecipients > 0 ? (expanded ? "点击收起联系人列表" : "点击展开联系人列表") : undefined}
      className={`contact-header-shell ${totalRecipients > 0 ? "contact-header-shell--interactive" : ""}`}
    >
      {/* Toast Feedback Banner */}
      {copiedTooltip && (
        <div className="contact-header-toast">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3">
            <polyline points="20 6 9 17 4 12" />
          </svg>
          <span>{copiedTooltip}</span>
        </div>
      )}

      {/* Main Sender & Date Header Row */}
      <div className="contact-header-main">
        {/* Sender Info Block */}
        <div className="contact-header-sender">
          {/* Avatar with Gradient */}
          <div
            className="contact-header-avatar"
            style={{ background: senderContact.color }}
          >
            {senderContact.initial}
          </div>

          <div className="contact-header-sender-lines">
            <div className="contact-header-sender-row">
              <span className="contact-header-name">
                {senderContact.name}
              </span>
              <span
                onClick={(e) => handleCopySingle(senderContact.email, e)}
                className="contact-header-email-pill"
                title="点击复制发件人邮箱"
              >
                &lt;{senderContact.email}&gt;
                <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                  <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                </svg>
              </span>
            </div>
          </div>
        </div>

        {/* Date & Global Actions */}
        <div className="contact-header-meta">
          {dateStr && (
            <div className="contact-header-date">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <circle cx="12" cy="12" r="10" />
                <polyline points="12 6 12 12 16 14" />
              </svg>
              <span>{formatFullChineseDateTime(dateStr)}</span>
            </div>
          )}

          {totalRecipients > 0 && (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={(e) => {
                e.stopPropagation();
                setExpanded((prev) => !prev);
              }}
              className={`btn btn-xs contact-header-action-btn ${expanded ? "btn-tint-blue" : "btn-ghost"}`}
            >
              <span>
                {expanded
                  ? "收起联系人 ▴"
                  : `至 ${toContacts[0]?.name || "收件人"}${totalRecipients > 1 ? ` 等 ${totalRecipients} 人` : ""} ▾`}
              </span>
            </button>
          )}

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              handleCopyAll(e);
            }}
            title="复制发件人、收件人和抄送全员邮箱"
            className="btn btn-xs btn-ghost contact-header-action-btn"
          >
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
            </svg>
            <span>复制全员</span>
          </button>
        </div>
      </div>

      {/* Expanded Recipients & CC Detail Drawer */}
      {expanded && totalRecipients > 0 && (
        <div className="contact-header-drawer">
          {/* To Section */}
          {toContacts.length > 0 && (
            <div className="contact-header-drawer-group">
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                    padding: "3px 10px",
                    borderRadius: "var(--radius-sm)",
                    background: "var(--status-info-bg)",
                    color: "var(--status-info-fg)",
                    fontWeight: "var(--weight-bold)",
                    fontSize: "var(--font-xs)",
                    border: "1px solid var(--status-info-border)",
                  }}
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" style={{ flexShrink: 0 }}>
                    <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
                    <circle cx="12" cy="7" r="4" />
                  </svg>
                  收件人 ({toContacts.length} 人)
                </span>
              </div>

              <div style={{ display: "flex", flexWrap: "wrap", gap: 5, width: "100%" }}>
                {toContacts.map((contact, idx) => (
                  <div
                    key={idx}
                    onClick={(e) => handleCopySingle(contact.email, e)}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 5,
                      background: "var(--surface-default)",
                      border: "1px solid var(--border-card)",
                      padding: "3px 8px",
                      borderRadius: "var(--radius-sm)",
                      color: "var(--text-secondary)",
                      cursor: "pointer",
                      fontSize: "var(--font-xs)",
                      boxShadow: "var(--shadow-contact-chip)",
                      transition: "all 0.15s ease",
                      maxWidth: "100%",
                      boxSizing: "border-box",
                    }}
                    title={`点击复制: ${contact.email}`}
                  >
                    <span
                      style={{
                        width: 16,
                        height: 16,
                        borderRadius: "var(--radius-full)",
                        background: contact.color,
                        color: "var(--color-white)",
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                        fontSize: "var(--font-2xs)",
                        fontWeight: "var(--weight-bold)",
                        flexShrink: 0,
                      }}
                    >
                      {contact.initial}
                    </span>
                    <strong style={{ color: "var(--text-primary)", fontWeight: "var(--weight-bold)", whiteSpace: "nowrap" }}>{contact.name}</strong>
                    <span style={{ color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      &lt;{contact.email}&gt;
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* CC Section */}
          {ccContacts.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                    padding: "3px 10px",
                    borderRadius: "var(--radius-sm)",
                    background: "var(--surface-recipient-cc)",
                    color: "var(--text-recipient-cc)",
                    fontWeight: "var(--weight-bold)",
                    fontSize: "var(--font-xs)",
                    border: "1px solid var(--border-recipient-cc)",
                  }}
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" style={{ flexShrink: 0 }}>
                    <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
                    <circle cx="9" cy="7" r="4" />
                    <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
                    <path d="M16 3.13a4 4 0 0 1 0 7.75" />
                  </svg>
                  抄送 ({ccContacts.length} 人)
                </span>
              </div>

              <div style={{ display: "flex", flexWrap: "wrap", gap: 5, width: "100%" }}>
                {ccContacts.map((contact, idx) => (
                  <div
                    key={idx}
                    onClick={(e) => handleCopySingle(contact.email, e)}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 5,
                      background: "var(--surface-default)",
                      border: "1px solid var(--border-card)",
                      padding: "3px 8px",
                      borderRadius: "var(--radius-sm)",
                      color: "var(--text-secondary)",
                      cursor: "pointer",
                      fontSize: "var(--font-xs)",
                      boxShadow: "var(--shadow-contact-chip)",
                      transition: "all 0.15s ease",
                      maxWidth: "100%",
                      boxSizing: "border-box",
                    }}
                    title={`点击复制: ${contact.email}`}
                  >
                    <span
                      style={{
                        width: 16,
                        height: 16,
                        borderRadius: "var(--radius-full)",
                        background: contact.color,
                        color: "var(--color-white)",
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                        fontSize: "var(--font-2xs)",
                        fontWeight: "var(--weight-bold)",
                        flexShrink: 0,
                      }}
                    >
                      {contact.initial}
                    </span>
                    <strong style={{ color: "var(--text-primary)", fontWeight: "var(--weight-bold)", whiteSpace: "nowrap" }}>{contact.name}</strong>
                    <span style={{ color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      &lt;{contact.email}&gt;
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
