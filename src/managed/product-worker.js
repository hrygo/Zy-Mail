import { realpathSync } from "node:fs";
import { loadSession } from "../auth/session-store.js";
import { pingSession } from "../auth/session-health.js";
import { coremailFetch } from "../auth/coremail-transport.js";
import { closeDb, getDb, initSchema } from "../db/index.js";
import { paths } from "../paths.js";
import { assertProductProfileAvailable } from "../product-profile.js";
import { searchMail } from "../services/agent-mail-query.js";
import { hash, managedError } from "./lease.js";
import { trustedPath } from "./local-store.js";

const SESSION_CHECK_MS = 30_000;

function readSavedSession() {
  const file = trustedPath(paths.session, { missing: true });
  if (!file || file.size > 64 * 1024 || (process.getuid && (file.mode & 0o077) !== 0)) return null;
  const real = realpathSync(paths.session);
  if (process.platform === "win32" ? real.toLowerCase() !== paths.session.toLowerCase() : real !== paths.session) return null;
  const session = loadSession();
  if (typeof session?.sid !== "string" || !session.sid || typeof session.cookieString !== "string" || !session.cookieString) return null;
  return { session, identity: hash(JSON.stringify([session.sid, session.cookieString, session.savedAt ?? null])) };
}

function brief(row) {
  const subject = String(row.subject ?? "").replace(/\s+/gu, " ").trim().slice(0, 72) || "（无主题）";
  const sender = String(row.from_name ?? "").replace(/[<>"]/gu, "").trim().slice(0, 28) || "未知发件人";
  const date = typeof row.date === "string" && Number.isFinite(Date.parse(row.date)) ? row.date : null;
  return {
    id: row.id, subject, sender, unread: row.is_read === 0,
    ...(date ? { date } : {}),
    ...(["P0", "P1", "P2"].includes(row.level) ? { level: row.level } : {}),
  };
}

export function searchCachedMail(db, query) {
  const result = searchMail(db, {
    keyword: query, keywordMode: /\s/u.test(query) ? "all_words" : "phrase", limit: 8,
    fields: "subject,from_name,date,is_read,level", total: true,
  });
  return { matches: result.results.map(brief), total: result.total };
}

/** Open the verified runtime's private cache and existing product services. */
export async function openProductWorker({ coremailApiBase, version, signal }) {
  const profile = assertProductProfileAvailable();
  if (profile.coremailApiBase !== coremailApiBase) {
    throw managedError("MANAGED_INSTALL_CHANGED", "The Coremail worker profile does not match the signed enterprise profile");
  }
  let confirmed = null;
  let pending = null;
  const mailbox = () => {
    const saved = readSavedSession();
    return saved && confirmed?.identity === saved.identity && confirmed.until > Date.now() ? "authenticated" : "login_required";
  };
  async function refreshMailbox() {
    signal.throwIfAborted();
    const saved = readSavedSession();
    if (!saved) { confirmed = null; return "login_required"; }
    if (confirmed?.identity === saved.identity && confirmed.until > Date.now()) {
      return confirmed.ok ? "authenticated" : "login_required";
    }
    if (pending?.identity !== saved.identity) {
      const probe = pingSession(saved.session, {
        base: coremailApiBase, timeoutMs: 1600, signal,
        fetchImpl: (url, options) => coremailFetch(url, { ...options, redirect: "error" }),
      });
      pending = { identity: saved.identity, probe };
    }
    const probe = pending;
    const outcome = await probe.probe;
    if (pending === probe) pending = null;
    signal.throwIfAborted();
    if (readSavedSession()?.identity !== saved.identity) return "login_required";
    confirmed = { identity: saved.identity, ok: outcome.ok, until: Date.now() + (outcome.ok ? SESSION_CHECK_MS : 1000) };
    return outcome.ok ? "authenticated" : "login_required";
  }

  const hasDatabase = Boolean(trustedPath(paths.db, { missing: true }));
  const db = getDb(undefined, { requireCurrentSchema: hasDatabase });
  try {
    if (!hasDatabase) initSchema(db, { appVersion: version });
    await refreshMailbox();
    return {
      mailbox() { return confirmed?.ok ? mailbox() : "login_required"; },
      refreshMailbox,
      async search(query) {
        if (await refreshMailbox() !== "authenticated") {
          throw managedError("MANAGED_LOGIN_REQUIRED", "The Coremail mailbox requires an authenticated session");
        }
        return searchCachedMail(db, query);
      },
      close: closeDb,
    };
  } catch (error) {
    closeDb();
    throw error;
  }
}
