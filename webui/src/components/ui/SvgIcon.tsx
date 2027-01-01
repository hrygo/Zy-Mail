import type { CSSProperties } from "react";

export type UiIconName =
  | "alert-triangle"
  | "arrow-up-right"
  | "ban"
  | "bar-chart"
  | "bot"
  | "brain"
  | "calendar"
  | "check-circle"
  | "check-square"
  | "chevron-down"
  | "clipboard"
  | "clock"
  | "construction"
  | "eye"
  | "file-text"
  | "filter"
  | "folder"
  | "forward"
  | "gem"
  | "hourglass"
  | "image"
  | "inbox"
  | "lightbulb"
  | "link"
  | "mail"
  | "mail-open"
  | "message-square"
  | "moon"
  | "more-horizontal"
  | "paperclip"
  | "party-popper"
  | "pen"
  | "pin"
  | "plus"
  | "priority-p0"
  | "priority-p1"
  | "priority-p2"
  | "reply"
  | "reply-all"
  | "rocket"
  | "ruler"
  | "scale"
  | "search"
  | "send"
  | "shield-alert"
  | "shield-check"
  | "siren"
  | "sparkles"
  | "sun"
  | "tag"
  | "target"
  | "user"
  | "users"
  | "x"
  | "x-circle"
  | "zap";

interface UiIconProps {
  name: UiIconName;
  size?: number;
  className?: string;
  style?: CSSProperties;
  "aria-label"?: string;
}

export function UiIcon({ name, size = 14, className, style, "aria-label": ariaLabel }: UiIconProps) {
  const cls = className ? `ui-icon ${className}` : "ui-icon";
  const mergedStyle: CSSProperties = {
    width: size,
    height: size,
    ...style,
  };

  if (name === "priority-p0" || name === "priority-p1" || name === "priority-p2") {
    const toneClass = `ui-icon--${name}`;
    return (
      <svg
        className={`${cls} ${toneClass}`}
        style={mergedStyle}
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden={ariaLabel ? undefined : "true"}
        aria-label={ariaLabel}
      >
        <circle cx="8" cy="8" r="6" fill="currentColor" opacity="0.18" />
        <circle cx="8" cy="8" r="3.6" fill="currentColor" />
      </svg>
    );
  }

  return (
    <svg
      className={cls}
      style={mergedStyle}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden={ariaLabel ? undefined : "true"}
      aria-label={ariaLabel}
    >
      {renderPaths(name)}
    </svg>
  );
}

function renderPaths(name: UiIconName) {
  switch (name) {
    case "sparkles":
      return (
        <>
          <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z" />
          <path d="M19 3v3M20.5 4.5h-3M5 17v3M6.5 18.5h-3" />
        </>
      );
    case "lightbulb":
      return (
        <>
          <path d="M9 18h6" />
          <path d="M10 22h4" />
          <path d="M12 2a7 7 0 0 0-4 12.7c.6.5 1 1.2 1 2V17h6v-.3c0-.8.4-1.5 1-2A7 7 0 0 0 12 2z" />
        </>
      );
    case "mail":
      return (
        <>
          <rect x="2" y="4" width="20" height="16" rx="2.5" />
          <path d="M22 6l-10 7L2 6" />
        </>
      );
    case "mail-open":
      return (
        <>
          <path d="M21.2 8.4c.5.38.8.97.8 1.6v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V10a2 2 0 0 1 .8-1.6l8-6a2 2 0 0 1 2.4 0l8 6z" />
          <path d="M22 10l-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 10" />
        </>
      );
    case "inbox":
      return (
        <>
          <polyline points="22 12 16 12 14 15 10 15 8 12 2 12" />
          <path d="M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
        </>
      );
    case "send":
      return (
        <>
          <path d="M22 2L11 13" />
          <path d="M22 2l-7 20-4-9-9-4 20-7z" />
        </>
      );
    case "reply":
      return (
        <>
          <polyline points="9 14 4 9 9 4" />
          <path d="M20 20v-7a4 4 0 0 0-4-4H4" />
        </>
      );
    case "reply-all":
      return (
        <>
          <polyline points="7 14 2 9 7 4" />
          <polyline points="12 14 7 9 12 4" />
          <path d="M22 20v-7a4 4 0 0 0-4-4H7" />
        </>
      );
    case "forward":
      return (
        <>
          <polyline points="15 14 20 9 15 4" />
          <path d="M4 20v-7a4 4 0 0 1 4-4h12" />
        </>
      );
    case "pen":
      return (
        <>
          <path d="M12 20h9" />
          <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
        </>
      );
    case "link":
      return (
        <>
          <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
          <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
        </>
      );
    case "clipboard":
      return (
        <>
          <rect x="8" y="2" width="8" height="4" rx="1" />
          <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
          <path d="M9 12h6M9 16h4" />
        </>
      );
    case "paperclip":
      return (
        <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
      );
    case "calendar":
      return (
        <>
          <rect x="3" y="4" width="18" height="18" rx="2" />
          <path d="M16 2v4M8 2v4M3 10h18" />
        </>
      );
    case "folder":
      return (
        <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
      );
    case "image":
      return (
        <>
          <rect x="3" y="3" width="18" height="18" rx="2" />
          <circle cx="8.5" cy="8.5" r="1.5" />
          <polyline points="21 15 16 10 5 21" />
        </>
      );
    case "file-text":
      return (
        <>
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <polyline points="14 2 14 8 20 8" />
          <line x1="8" y1="13" x2="16" y2="13" />
          <line x1="8" y1="17" x2="13" y2="17" />
        </>
      );
    case "ban":
      return (
        <>
          <circle cx="12" cy="12" r="9" />
          <line x1="5.6" y1="5.6" x2="18.4" y2="18.4" />
        </>
      );
    case "shield-check":
      return (
        <>
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
          <polyline points="9 12 11 14 15 10" />
        </>
      );
    case "shield-alert":
      return (
        <>
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
          <line x1="12" y1="8" x2="12" y2="12" />
          <line x1="12" y1="16" x2="12.01" y2="16" />
        </>
      );
    case "sun":
      return (
        <>
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
        </>
      );
    case "moon":
      return <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />;
    case "chevron-down":
      return <polyline points="6 9 12 15 18 9" />;
    case "more-horizontal":
      return (
        <>
          <circle cx="5" cy="12" r="1.5" fill="currentColor" stroke="none" />
          <circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none" />
          <circle cx="19" cy="12" r="1.5" fill="currentColor" stroke="none" />
        </>
      );
    case "message-square":
      return (
        <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
      );
    case "users":
      return (
        <>
          <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
          <circle cx="9" cy="7" r="4" />
          <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
          <path d="M16 3.13a4 4 0 0 1 0 7.75" />
        </>
      );
    case "user":
      return (
        <>
          <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
          <circle cx="12" cy="7" r="4" />
        </>
      );
    case "check-square":
      return (
        <>
          <polyline points="9 11 12 14 22 4" />
          <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" />
        </>
      );
    case "check-circle":
      return (
        <>
          <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
          <polyline points="22 4 12 14.01 9 11.01" />
        </>
      );
    case "filter":
      return <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3" />;
    case "x":
      return (
        <>
          <line x1="18" y1="6" x2="6" y2="18" />
          <line x1="6" y1="6" x2="18" y2="18" />
        </>
      );
    case "plus":
      return (
        <>
          <path d="M12 5v14" />
          <path d="M5 12h14" />
        </>
      );
    case "x-circle":
      return (
        <>
          <circle cx="12" cy="12" r="10" />
          <line x1="15" y1="9" x2="9" y2="15" />
          <line x1="9" y1="9" x2="15" y2="15" />
        </>
      );
    case "alert-triangle":
      return (
        <>
          <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
          <line x1="12" y1="9" x2="12" y2="13" />
          <line x1="12" y1="17" x2="12.01" y2="17" />
        </>
      );
    case "zap":
      return <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />;
    case "hourglass":
      return (
        <>
          <path d="M5 2h14M5 22h14" />
          <path d="M17 2v4a5 5 0 0 1-5 5 5 5 0 0 1-5-5V2" />
          <path d="M7 22v-4a5 5 0 0 1 5-5 5 5 0 0 1 5 5v4" />
        </>
      );
    case "bot":
      return (
        <>
          <rect x="3" y="8" width="18" height="12" rx="3" />
          <path d="M12 8V4H9" />
          <circle cx="9" cy="14" r="1" fill="currentColor" stroke="none" />
          <circle cx="15" cy="14" r="1" fill="currentColor" stroke="none" />
        </>
      );
    case "clock":
      return (
        <>
          <circle cx="12" cy="12" r="9" />
          <polyline points="12 7 12 12 15.5 14" />
        </>
      );
    case "rocket":
      return (
        <>
          <path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z" />
          <path d="M12 15l-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z" />
          <path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0" />
          <path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5" />
        </>
      );
    case "search":
      return (
        <>
          <circle cx="11" cy="11" r="7.5" />
          <line x1="21" y1="21" x2="16.65" y2="16.65" />
        </>
      );
    case "siren":
      return (
        <>
          <path d="M7 18v-6a5 5 0 1 1 10 0v6" />
          <path d="M5 21a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v1H5v-1z" />
          <path d="M12 2v2M4.93 4.93l1.41 1.41M19.07 4.93l-1.41 1.41M2 12h2M20 12h2" />
        </>
      );
    case "target":
      return (
        <>
          <circle cx="12" cy="12" r="9" />
          <circle cx="12" cy="12" r="5" />
          <circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none" />
        </>
      );
    case "party-popper":
      return (
        <>
          <path d="M5.8 11.3L2 22l10.7-3.79" />
          <path d="M4 3h.01M22 8h.01M15 2h.01M22 20h.01" />
          <path d="M22 2l-2.24.75a2.9 2.9 0 0 0-1.96 3.12c.1.86-.57 1.63-1.45 1.63h-.38c-.86 0-1.6.6-1.76 1.44L14 10" />
          <path d="M11 13c1.93 1.93 2.83 4.17 2 5-.83.83-3.07-.07-5-2-1.93-1.93-2.83-4.17-2-5 .83-.83 3.07.07 5 2z" />
        </>
      );
    case "tag":
      return (
        <>
          <path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z" />
          <line x1="7" y1="7" x2="7.01" y2="7" />
        </>
      );
    case "brain":
      return (
        <>
          <path d="M9.5 2A2.5 2.5 0 0 1 12 4.5v15a2.5 2.5 0 0 1-4.96.44 2.5 2.5 0 0 1-2.96-3.08 3 3 0 0 1-.34-5.58 2.5 2.5 0 0 1 1.32-4.24 2.5 2.5 0 0 1 4.44-1.54z" />
          <path d="M14.5 2A2.5 2.5 0 0 0 12 4.5v15a2.5 2.5 0 0 0 4.96.44 2.5 2.5 0 0 0 2.96-3.08 3 3 0 0 0 .34-5.58 2.5 2.5 0 0 0-1.32-4.24 2.5 2.5 0 0 0-4.44-1.54z" />
        </>
      );
    case "scale":
      return (
        <>
          <line x1="12" y1="3" x2="12" y2="21" />
          <path d="M5 7h14" />
          <path d="M5 7l-2.5 6a3.5 3.5 0 0 0 5 0L5 7z" />
          <path d="M19 7l-2.5 6a3.5 3.5 0 0 0 5 0L19 7z" />
          <line x1="8" y1="21" x2="16" y2="21" />
        </>
      );
    case "gem":
      return (
        <>
          <polygon points="6 3 18 3 22 9 12 22 2 9 6 3" />
          <line x1="2" y1="9" x2="22" y2="9" />
          <polyline points="12 22 8 9 12 3 16 9 12 22" />
        </>
      );
    case "construction":
      return (
        <>
          <rect x="2" y="6" width="20" height="8" rx="1" />
          <path d="M17 14v7M7 14v7M17 3v3M7 3v3M10 14L2.3 6.3M14 6l7.7 7.7M8 6l8 8" />
        </>
      );
    case "ruler":
      return (
        <>
          <path d="M21.3 8.7l-6-6a1 1 0 0 0-1.4 0l-11 11a1 1 0 0 0 0 1.4l6 6a1 1 0 0 0 1.4 0l11-11a1 1 0 0 0 0-1.4z" />
          <path d="M14.5 5.5l2 2M11.5 8.5l2 2M8.5 11.5l2 2M5.5 14.5l2 2" />
        </>
      );
    case "bar-chart":
      return (
        <>
          <line x1="18" y1="20" x2="18" y2="10" />
          <line x1="12" y1="20" x2="12" y2="4" />
          <line x1="6" y1="20" x2="6" y2="14" />
        </>
      );
    case "pin":
      return (
        <>
          <path d="M12 17v5" />
          <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1z" />
        </>
      );
    case "arrow-up-right":
      return (
        <>
          <line x1="7" y1="17" x2="17" y2="7" />
          <polyline points="7 7 17 7 17 17" />
        </>
      );
    case "eye":
      return (
        <>
          <path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z" />
          <circle cx="12" cy="12" r="3" />
        </>
      );
    default:
      return null;
  }
}
