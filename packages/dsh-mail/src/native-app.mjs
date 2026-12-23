/**
 * Native 小原 Mail (zy-mail) desktop app integration.
 *
 * The plugin no longer opens a browser workbench or starts a long-running
 * service. Its human actions ask the installed native app to come to the front
 * (desktop-ipc first, then the fixed zy-mail:// deep link). When the app is not
 * installed the panel shows installation guidance instead.
 *
 * Everything here is navigation only: no credential, no mail body, no path and
 * no approval authority ever travels through a deep link.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { discoverStandaloneAttach } from "./coexistence-attach.mjs";

/** Public release page; the asset names are listed in docs/QUICK_START.md. */
export const NATIVE_APP_DOWNLOAD_URL = "https://github.com/hrygo/Zy-Mail/releases/latest";
export const NATIVE_APP_HOLDER = "coremail-standalone";
export const NATIVE_APP_BUNDLE_ID = "com.zymail.desktop";
export const DEEP_LINK_SCHEME = "zy-mail";

const MAIL_ID = /^[1-9][0-9]{0,17}$/u;
const DRAFT_ID = /^dr_[A-Za-z0-9_-]{1,120}$/u;
const REQUEST_ID = /^[A-Za-z0-9._-]{1,96}$/u;
const BUNDLE_ID_PLIST_PATTERN = /<key>\s*CFBundleIdentifier\s*<\/key>\s*<string>\s*com\.zymail\.desktop\s*<\/string>/u;
/** Canonical 1.x workbench views, in the same spelling the WebUI reads. */
export const WORKBENCH_VIEWS = Object.freeze(["today", "mail", "search", "compose", "mail-drafts", "actions", "knowledge-workbench"]);
const VIEW_IDS = new Set(WORKBENCH_VIEWS);

/**
 * The navigation-only routes fixed by contracts/deep-link-v1.schema.json
 * and desktop/src-tauri/src/deep_link.rs. Note that the desktop parser rejects
 * query/fragment, so the optional requestId is a record field, never a URL
 * component.
 */
export function deepLinkOpen() {
  return "zy-mail://open";
}

export function deepLinkLogin() {
  return "zy-mail://auth/login";
}

export function deepLinkMail(messageId) {
  const id = String(messageId ?? "");
  return MAIL_ID.test(id) ? "zy-mail://mail/" + id : null;
}

export function deepLinkDraftApprove(draftId) {
  const id = String(draftId ?? "");
  return DRAFT_ID.test(id) ? "zy-mail://draft/" + id + "/approve" : null;
}

/** Navigation-only view link, e.g. zy-mail://view/today. No query is carried. */
export function deepLinkView(view) {
  const id = String(view ?? "");
  return VIEW_IDS.has(id) ? "zy-mail://view/" + id : null;
}

/**
 * Build the deep-link record for a logical action without ever interpolating
 * caller text. Returns null for an unknown action or an invalid target id.
 */
export function deepLinkFor(action, targetId = null, requestId = null) {
  let url = null;
  if (action === "open") url = deepLinkOpen();
  else if (action === "login" || action === "auth-login") url = deepLinkLogin();
  else if (action === "mail") url = deepLinkMail(targetId);
  else if (action === "draft-approve" || action === "review_draft") url = deepLinkDraftApprove(targetId);
  else if (action === "view" || action === "open_view") url = deepLinkView(targetId);
  if (url === null) return null;
  if (requestId !== null && !REQUEST_ID.test(String(requestId))) return null;
  return { schema_version: 1, scheme: DEEP_LINK_SCHEME, action: action === "review_draft" ? "draft-approve" : action === "login" ? "auth-login" : action === "open_view" ? "view" : action, ...(targetId === null ? {} : { targetId: String(targetId) }), ...(requestId === null ? {} : { requestId: String(requestId) }) };
}

/** Where the native app is normally installed on each supported platform. */
export function nativeAppCandidatePaths({ platform = process.platform, home = homedir(), env = process.env } = {}) {
  if (platform === "darwin") {
    return [
      join("/Applications", "小原 Mail.app"),
      join(home, "Applications", "小原 Mail.app"),
      join("/Applications", "Zy-Mail.app"),
      join(home, "Applications", "Zy-Mail.app"),
    ];
  }
  if (platform === "win32") {
    const localAppData = typeof env.LOCALAPPDATA === "string" && env.LOCALAPPDATA.trim() !== ""
      ? env.LOCALAPPDATA
      : join(home, "AppData", "Local");
    return [
      join(localAppData, "小原 Mail", "小原 Mail.exe"),
      join(localAppData, "Programs", "小原 Mail", "小原 Mail.exe"),
      join(localAppData, "Zy-Mail", "Zy-Mail.exe"),
      join(localAppData, "Programs", "Zy-Mail", "Zy-Mail.exe"),
      join(localAppData, "ZyMail", "app", "Zy-Mail.exe"),
    ];
  }
  // Linux has no native app in this release; the guide explains the CLI path.
  return [];
}

function zymailDataRoot({ home = homedir(), env = process.env } = {}) {
  const configured = typeof env?.ZYMAIL_HOME === "string" ? env.ZYMAIL_HOME.trim() : "";
  return configured ? resolve(configured) : join(home, ".zymail");
}

function detectFromCliWrapperMetadata({ home, env, exists, readFile }) {
  const root = zymailDataRoot({ home, env });
  const metadataCandidates = [
    join(root, "run", "cli-wrapper.json"),
    join(root, "cli-wrapper.json"),
  ];
  for (const metadataPath of metadataCandidates) {
    try {
      if (!exists(metadataPath)) continue;
      const parsed = JSON.parse(readFile(metadataPath, "utf8"));
      const appExecutable = typeof parsed?.appExecutablePath === "string" ? parsed.appExecutablePath.trim() : "";
      if (appExecutable && exists(appExecutable)) return true;
    } catch {
      // Unreadable or malformed metadata is ignored; never throws from a probe.
    }
  }
  return false;
}

function detectMacosBundleByIdentifier({ home, exists, readdir, readFile }) {
  const appDirs = ["/Applications", join(home, "Applications")];
  for (const dir of appDirs) {
    let entries;
    try {
      entries = readdir(dir);
    } catch {
      continue;
    }
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      const name = typeof entry === "string" ? entry : entry?.name;
      if (typeof name !== "string" || !name.endsWith(".app")) continue;
      const infoPlistPath = join(dir, name, "Contents", "Info.plist");
      try {
        if (!exists(infoPlistPath)) continue;
        const plist = readFile(infoPlistPath, "utf8");
        if (typeof plist === "string" && BUNDLE_ID_PLIST_PATTERN.test(plist)) return true;
      } catch {
        // Ignore unreadable bundles.
      }
    }
  }
  return false;
}

export function detectNativeAppInstalled({
  platform = process.platform,
  home = homedir(),
  env = process.env,
  exists = existsSync,
  readdir = readdirSync,
  readFile = readFileSync,
  candidates,
} = {}) {
  if (platform !== "darwin" && platform !== "win32") return false;
  const list = Array.isArray(candidates) ? candidates : nativeAppCandidatePaths({ platform, home, env });
  for (const candidate of list) {
    if (typeof candidate !== "string" || candidate === "") continue;
    try {
      if (exists(candidate)) return true;
    } catch {
      // An unreadable candidate is not proof of installation.
    }
  }
  if (Array.isArray(candidates)) return false;
  if (detectFromCliWrapperMetadata({ home, env, exists, readFile })) return true;
  if (platform === "darwin" && detectMacosBundleByIdentifier({ home, exists, readdir, readFile })) return true;
  return false;
}

function readGuideUrl(guideUrl) {
  let value = guideUrl;
  try {
    if (typeof value === "function") value = value();
  } catch {
    return null;
  }
  return typeof value === "string" && value !== "" ? value : null;
}

/**
 * One read-only probe for the native app: installed and/or running.
 *
 * `discover` defaults to the existing instance-lock holder discovery, so a
 * running app is detected through its control channel instead of a process
 * scan. The returned object is safe to put in state and in zymail_status: it
 * carries no executable path, origin or token.
 */
export function createNativeAppService({
  platform = process.platform,
  home = homedir(),
  env = process.env,
  guideUrl = null,
  discover = discoverStandaloneAttach,
  exists = existsSync,
  readdir = readdirSync,
  readFile = readFileSync,
  timeoutMs = 800,
} = {}) {
  const supported = platform === "darwin" || platform === "win32";

  async function probe({ signal, withAttach = false } = {}) {
    let attached = null;
    if (typeof discover === "function") {
      try {
        attached = await discover({ env, timeoutMs, ...(signal ? { signal } : {}) });
      } catch {
        attached = null;
      }
    }
    const running = Boolean(attached && attached.attached === true && typeof attached.origin === "string");
    const installed = running || detectNativeAppInstalled({ platform, home, env, exists, readdir, readFile });
    const view = {
      state: running ? "running" : installed ? "installed" : "missing",
      installed,
      running,
      holder: running ? (typeof attached.holder === "string" ? attached.holder : NATIVE_APP_HOLDER) : null,
      platform_supported: supported,
      deep_links: { open: deepLinkOpen(), login: deepLinkLogin() },
      download_url: NATIVE_APP_DOWNLOAD_URL,
      install_guide_url: readGuideUrl(guideUrl),
    };
    // Internal callers (status) may need the loopback origin to read /api/status;
    // that detail is never part of the public state or zymail_status output.
    if (withAttach && running) {
      view.attach = { origin: attached.origin, port: attached.port ?? null, holder: view.holder };
    }
    return view;
  }

  return {
    probe,
    downloadUrl: NATIVE_APP_DOWNLOAD_URL,
    guideUrl: () => readGuideUrl(guideUrl),
    supported,
  };
}
