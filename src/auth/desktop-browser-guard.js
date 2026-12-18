export const PLAYWRIGHT_DISABLED_CODE = "PLAYWRIGHT_DISABLED_IN_DESKTOP";

export function isPlaywrightDisabled(env = process.env) {
  const raw = String(env?.ZYMAIL_DISABLE_PLAYWRIGHT ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true";
}

export function createPlaywrightDisabledError({ webmailUrl, context } = {}) {
  const target = webmailUrl ? `（${webmailUrl}）` : "";
  const message = `${PLAYWRIGHT_DISABLED_CODE}: 桌面端已禁用 Playwright 浏览器回退，请使用原生桌面登录或在 Webmail${target} 中完成操作。`;
  const error = new Error(message);
  error.code = PLAYWRIGHT_DISABLED_CODE;
  error.status = 409;
  error.retryable = false;
  error.guidance = webmailUrl
    ? `请在浏览器打开 Webmail（${webmailUrl}）或通过桌面端原生登录窗口重试。`
    : "请通过桌面端原生登录窗口或浏览器打开 Webmail 重试。";
  if (webmailUrl) error.webmailUrl = webmailUrl;
  if (context) error.context = context;
  return error;
}

export function assertPlaywrightAllowed(options = {}) {
  if (isPlaywrightDisabled(options.env)) {
    throw createPlaywrightDisabledError(options);
  }
}
