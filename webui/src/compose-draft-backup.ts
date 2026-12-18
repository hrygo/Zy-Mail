/**
 * Same-origin safety copy of an unsaved compose draft.
 *
 * The server remains the source of truth; this copy only exists so a save that failed (or a
 * conflict the user has not resolved yet) cannot lose the text when the tab goes away. It is
 * cleared as soon as the same content is committed.
 */
export type ComposeDraftBackup = {
  compose_id: string;
  saved_at: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  html_body: string;
};

const KEY_PREFIX = "zymail.compose_backup.";
/**
 * Backup id for text typed into a window that never reached the server. It has no compose id yet,
 * so the copy is stored under this well-known id and offered the next time a compose window opens.
 */
export const PENDING_BACKUP_ID = "pending";
/** Above this size the copy is skipped instead of risking a quota error. */
const MAX_BYTES = 256 * 1024;

function storage(): Storage | null {
  try {
    // `window` first: Node exposes its own bare `localStorage` global, which stays unusable
    // unless it was started with a storage file.
    if (typeof window !== "undefined" && window.localStorage) return window.localStorage;
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function draftBackupKey(composeId: string): string {
  return `${KEY_PREFIX}${composeId}`;
}

export function writeDraftBackup(backup: ComposeDraftBackup): boolean {
  const store = storage();
  if (!store) return false;
  const serialized = JSON.stringify(backup);
  if (serialized.length > MAX_BYTES) return false;
  try {
    store.setItem(draftBackupKey(backup.compose_id), serialized);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether a safety copy is recent enough to still be worth offering. One that outlived its session
 * by weeks is more likely to confuse than to help.
 */
export function backupIsFresh(backup: ComposeDraftBackup, maxAgeMs: number): boolean {
  const savedAt = Date.parse(backup.saved_at);
  if (!Number.isFinite(savedAt)) return false;
  return Date.now() - savedAt <= maxAgeMs;
}

export function readDraftBackup(composeId: string): ComposeDraftBackup | null {
  const store = storage();
  if (!store) return null;
  let raw: string | null = null;
  try {
    raw = store.getItem(draftBackupKey(composeId));
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ComposeDraftBackup>;
    if (!parsed || typeof parsed !== "object" || typeof parsed.saved_at !== "string") return null;
    return {
      compose_id: composeId,
      saved_at: parsed.saved_at,
      to: Array.isArray(parsed.to) ? parsed.to.filter((value): value is string => typeof value === "string") : [],
      cc: Array.isArray(parsed.cc) ? parsed.cc.filter((value): value is string => typeof value === "string") : [],
      bcc: Array.isArray(parsed.bcc) ? parsed.bcc.filter((value): value is string => typeof value === "string") : [],
      subject: typeof parsed.subject === "string" ? parsed.subject : "",
      html_body: typeof parsed.html_body === "string" ? parsed.html_body : "",
    };
  } catch {
    return null;
  }
}

export function clearDraftBackup(composeId: string): void {
  const store = storage();
  if (!store) return;
  try {
    store.removeItem(draftBackupKey(composeId));
  } catch {
    // A missing safety copy is not a failure the user can act on.
  }
}

/** True when the copy is newer than the session the server returned and actually differs. */
export function backupIsNewer(
  backup: ComposeDraftBackup,
  session: { updated_at: string; subject: string; html_body: string; to: string[]; cc: string[]; bcc: string[] },
): boolean {
  const backupAt = Date.parse(backup.saved_at);
  const sessionAt = Date.parse(session.updated_at);
  if (!Number.isFinite(backupAt)) return false;
  if (Number.isFinite(sessionAt) && backupAt <= sessionAt) return false;
  return backup.subject !== session.subject
    || backup.html_body !== session.html_body
    || backup.to.join("\u0000") !== session.to.join("\u0000")
    || backup.cc.join("\u0000") !== session.cc.join("\u0000")
    || backup.bcc.join("\u0000") !== session.bcc.join("\u0000");
}

/** Field labels that differ between the local snapshot and the server revision. */
export function differingFieldLabels(
  local: { to: string[]; cc: string[]; bcc: string[]; subject: string; html_body: string },
  server: { to: string[]; cc: string[]; bcc: string[]; subject: string; html_body: string },
): string[] {
  const labels: string[] = [];
  if (local.to.join("\u0000") !== server.to.join("\u0000")) labels.push("收件人");
  if (local.cc.join("\u0000") !== server.cc.join("\u0000")) labels.push("抄送");
  if (local.bcc.join("\u0000") !== server.bcc.join("\u0000")) labels.push("密送");
  if (local.subject !== server.subject) labels.push("主题");
  if (local.html_body !== server.html_body) labels.push("正文");
  return labels;
}
