/**
 * Native Zy-Mail App handoff helpers for CLI actions.
 *
 * The CLI never starts or owns the native App. It first asks the running app
 * over the local desktop-ipc-v1 control socket when a holder is attached, and
 * otherwise returns a fixed zy-mail:// deep link for the user to open. Every
 * transport failure is a value, so callers can preserve the headless/Linux
 * browser path. This module never reads mail, credentials or the database.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";

import { discoverDesktopControl } from "../../auth/desktop-attach.js";

export const NATIVE_APP_DOWNLOAD_URL = "https://github.com/hrygo/Zy-Mail/releases";
export const DEEP_LINK_SCHEME = "zy-mail";
export const DESKTOP_IPC_PROTOCOL = "desktop-ipc-v1";
export const DESKTOP_IPC_PROTOCOL_VERSION = "1.0";
export const DESKTOP_IPC_PATH = "/control/desktop-ipc";
export const DESKTOP_IPC_HEADER = "x-coremail-control-token";
export const DESKTOP_IPC_DEFAULT_TIMEOUT_MS = 1500;

const DESKTOP_IPC_ACTIONS = Object.freeze([
  "negotiate", "status_query", "unread_overview", "sync_request",
  "login_request", "draft_open_review", "focus_window", "cancel",
]);
const DESKTOP_IPC_CAPABILITIES = Object.freeze(DESKTOP_IPC_ACTIONS.filter((action) => action !== "negotiate"));
const IDEMPOTENT_ACTIONS = new Set(["sync_request", "login_request", "draft_open_review", "focus_window", "cancel"]);
const DRAFT_ID = /^dr_[A-Za-z0-9_-]{1,120}$/u;
const REQUEST_ID = /^[A-Za-z0-9._-]{1,96}$/u;
const DEEP_LINK = /^zy-mail:\/\/[A-Za-z0-9._~\-/]+$/u;
let sequence = 0;

function token(prefix) {
  sequence += 1;
  return prefix + "-" + Date.now().toString(36) + "-" + sequence.toString(36);
}

/** Fixed, safe deep links. They only navigate; approval happens inside the App. */
export function loginDeepLink() {
  return "zy-mail://auth/login";
}

export function openAppDeepLink() {
  return "zy-mail://open";
}

export function draftApprovalDeepLink(draftId) {
  if (typeof draftId !== "string" || !DRAFT_ID.test(draftId)) return null;
  return "zy-mail://draft/" + encodeURIComponent(draftId) + "/approve";
}

export function isDeepLink(value) {
  return typeof value === "string" && DEEP_LINK.test(value);
}

export function isNativeAppPlatform(platform = process.platform) {
  return platform === "darwin" || platform === "win32";
}

/** Best-effort installed check mirroring the native App discovery paths. */
export function nativeAppInstalled({ platform = process.platform, env = process.env, home = homedir(), exists = existsSync } = {}) {
  try {
    if (platform === "darwin") {
      return ["/Applications/Zy-Mail.app", join(home, "Applications", "Zy-Mail.app")].some((candidate) => exists(candidate));
    }
    if (platform === "win32") {
      const localAppData = env.LOCALAPPDATA;
      if (!localAppData) return false;
      return [
        join(localAppData, "Zy-Mail", "Zy-Mail.exe"),
        join(localAppData, "Programs", "Zy-Mail", "Zy-Mail.exe"),
        join(localAppData, "ZyMail", "app", "Zy-Mail.exe"),
      ].some((candidate) => exists(candidate));
    }
  } catch {
    return false;
  }
  return false;
}

export function deepLinkOpenerArgv(platform, url) {
  if (!isDeepLink(url)) return null;
  if (platform === "darwin") return ["/usr/bin/open", url];
  if (platform === "win32") return ["rundll32.exe", "url.dll,FileProtocolHandler", url];
  if (platform === "linux") return ["xdg-open", url];
  return null;
}

/** Open a fixed zy-mail:// deep link through the platform URL opener. */
export async function openNativeDeepLink(url, { platform = process.platform, spawnImpl = spawn } = {}) {
  if (!isDeepLink(url)) return { ok: false, via: "deep-link", code: "DEEP_LINK_INVALID" };
  const argv = deepLinkOpenerArgv(platform, url);
  if (!argv) return { ok: false, via: "deep-link", deep_link: url, code: "DEEP_LINK_UNSUPPORTED_PLATFORM" };
  return await new Promise((resolveReq) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolveReq(value);
    };
    let child;
    try {
      child = spawnImpl(argv[0], argv.slice(1), { detached: true, stdio: "ignore", windowsHide: true });
    } catch (error) {
      done({ ok: false, via: "deep-link", deep_link: url, code: "DEEP_LINK_OPEN_FAILED", message: String(error?.message || error) });
      return;
    }
    if (!child || typeof child.once !== "function") {
      done({ ok: true, via: "deep-link", deep_link: url });
      return;
    }
    child.once("error", (error) => {
      done({ ok: false, via: "deep-link", deep_link: url, code: "DEEP_LINK_OPEN_FAILED", message: String(error?.message || error) });
    });
    child.once("spawn", () => {
      try { child.unref(); } catch {}
      done({ ok: true, via: "deep-link", deep_link: url });
    });
    const timer = setTimeout(() => done({ ok: true, via: "deep-link", deep_link: url }), 800);
    if (typeof timer.unref === "function") timer.unref();
  });
}

/**
 * Probe the native App: an attached control socket means running; otherwise
 * report installed/missing so callers can pick a deep link or a browser path.
 */
export async function probeNativeApp({
  platform = process.platform,
  env = process.env,
  home = homedir(),
  discoverImpl = discoverDesktopControl,
  timeoutMs = 1200,
} = {}) {
  const platformSupported = isNativeAppPlatform(platform);
  const installed = nativeAppInstalled({ platform, env, home });
  if (!platformSupported) {
    return { state: "missing", installed: false, running: false, platform_supported: false };
  }
  let attached = null;
  try {
    attached = await discoverImpl({ env, timeoutMs });
  } catch {
    attached = null;
  }
  if (attached) {
    return {
      state: "running", installed: true, running: true, platform_supported: true,
      holder: attached.holder ?? null,
      auth_broker: Boolean(attached.authBroker),
    };
  }
  return { state: installed ? "installed" : "missing", installed, running: false, platform_supported: true };
}

export function buildDesktopIpcRequest({
  action,
  params,
  capabilities,
  timeoutMs = DESKTOP_IPC_DEFAULT_TIMEOUT_MS,
  idempotencyKey = null,
  requestId = null,
  principal = { kind: "cli" },
} = {}) {
  if (!DESKTOP_IPC_ACTIONS.includes(action)) return null;
  if (!principal || principal.kind !== "cli") return null;
  const request = {
    schema_version: 1,
    protocol: DESKTOP_IPC_PROTOCOL,
    protocol_version: DESKTOP_IPC_PROTOCOL_VERSION,
    kind: "request",
    request_id: requestId !== null && REQUEST_ID.test(String(requestId)) ? String(requestId) : token("cli"),
    principal,
    action,
    timeout_ms: Math.max(100, Math.min(30000, Math.trunc(Number(timeoutMs)) || DESKTOP_IPC_DEFAULT_TIMEOUT_MS)),
  };
  if (action === "negotiate") {
    const requested = Array.isArray(capabilities) ? capabilities.filter((item) => DESKTOP_IPC_CAPABILITIES.includes(item)) : [...DESKTOP_IPC_CAPABILITIES];
    request.capabilities = [...new Set(requested)];
    return request;
  }
  if (IDEMPOTENT_ACTIONS.has(action)) {
    const key = idempotencyKey !== null && REQUEST_ID.test(String(idempotencyKey)) && String(idempotencyKey).length >= 8
      ? String(idempotencyKey)
      : token("cli-" + action);
    request.idempotency_key = key;
  }
  if (action === "draft_open_review") {
    if (typeof params?.draft_id !== "string" || !DRAFT_ID.test(params.draft_id)) return null;
    request.params = { draft_id: params.draft_id };
  } else if (action === "cancel") {
    if (typeof params?.target_request_id !== "string" || !REQUEST_ID.test(params.target_request_id)) return null;
    request.params = { target_request_id: params.target_request_id };
  } else if (params && Object.keys(params).length > 0) {
    return null;
  }
  return request;
}

function postDesktopIpc(control, request, { timeoutMs, requestImpl = http.request } = {}) {
  return new Promise((resolveReq) => {
    const payload = JSON.stringify(request);
    const headers = {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(payload)),
      [DESKTOP_IPC_HEADER]: control.controlToken,
    };
    let options;
    if (typeof control.controlSocketPath === "string" && control.controlSocketPath.trim() !== "") {
      options = { socketPath: control.controlSocketPath, path: DESKTOP_IPC_PATH, method: "POST", headers };
    } else if (control.controlSocketPath && Number.isInteger(control.controlSocketPath.port)) {
      options = {
        hostname: "127.0.0.1",
        port: control.controlSocketPath.port,
        path: DESKTOP_IPC_PATH,
        method: "POST",
        headers: { ...headers, host: "127.0.0.1:" + control.controlSocketPath.port },
      };
    } else {
      resolveReq(null);
      return;
    }
    const req = requestImpl(options, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        if (res.statusCode !== 200) {
          resolveReq(null);
          return;
        }
        try {
          resolveReq(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch {
          resolveReq(null);
        }
      });
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolveReq(null);
    });
    req.on("error", () => resolveReq(null));
    req.end(payload);
  });
}

/**
 * Perform one user-visible action on a running native App via desktop-ipc-v1.
 * Returns {ok, via, code, result}. Transport failure is never thrown.
 */
export async function requestNativeAppAction({
  action,
  params,
  timeoutMs = DESKTOP_IPC_DEFAULT_TIMEOUT_MS,
  discoverImpl = discoverDesktopControl,
  requestImpl = http.request,
  env = process.env,
} = {}) {
  if (!IDEMPOTENT_ACTIONS.has(action)) {
    return { ok: false, via: "desktop-ipc", code: "INVALID_REQUEST" };
  }
  let control;
  try {
    control = await discoverImpl({ env, timeoutMs, requestImpl });
  } catch {
    control = null;
  }
  if (!control) return { ok: false, via: "desktop-ipc", code: "NATIVE_APP_NOT_RUNNING" };
  const negotiate = buildDesktopIpcRequest({ action: "negotiate", capabilities: [action], timeoutMs });
  const negotiated = await postDesktopIpc(control, negotiate, { timeoutMs, requestImpl });
  if (!negotiated || negotiated.ok !== true || negotiated.action !== "negotiate") {
    return { ok: false, via: "desktop-ipc", code: negotiated?.error?.code || "DESKTOP_IPC_UNAVAILABLE", state: "running" };
  }
  const granted = Array.isArray(negotiated.result?.capabilities) ? negotiated.result.capabilities : [];
  if (!granted.includes(action)) {
    return { ok: false, via: "desktop-ipc", code: "UNSUPPORTED_CAPABILITY", state: "running" };
  }
  const request = buildDesktopIpcRequest({ action, params, timeoutMs });
  if (!request) return { ok: false, via: "desktop-ipc", code: "INVALID_REQUEST", state: "running" };
  const response = await postDesktopIpc(control, request, { timeoutMs, requestImpl });
  if (!response) return { ok: false, via: "desktop-ipc", code: "DESKTOP_IPC_UNAVAILABLE", state: "running" };
  if (response.ok !== true) {
    return { ok: false, via: "desktop-ipc", code: response?.error?.code || "DESKTOP_IPC_UNAVAILABLE", state: "running" };
  }
  return { ok: true, via: "desktop-ipc", code: "OK", result: response.result ?? null, state: "running" };
}
