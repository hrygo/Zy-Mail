const RECOVERABLE_NAVIGATION_ERROR = /ERR_ABORTED|frame was detached|Target page, context or browser has been closed/i;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function browserClosedError() {
  const error = new Error("AUTH_BROWSER_CLOSED: 认证浏览器已关闭，Session 尚未完成验证。");
  error.code = "AUTH_BROWSER_CLOSED";
  return error;
}

function assertPageOpen(page) {
  try {
    if (typeof page?.isClosed === "function" && page.isClosed()) throw browserClosedError();
  } catch (error) {
    if (error?.code === "AUTH_BROWSER_CLOSED") throw error;
    throw browserClosedError();
  }
}

async function firstVisible(page, selectors) {
  for (const selector of selectors) {
    try {
      const element = await page.$(selector);
      if (element) return selector;
    } catch {}
  }
  return null;
}

export async function detectLoginState(page) {
  const url = (() => {
    try { return page.url(); }
    catch { return ""; }
  })();

  const smsSelector = await firstVisible(page, [".sms-verify-wrap:visible", ".j-wrap:visible"]);
  if (smsSelector) return { state: "two_factor", url, smsSelector };

  const inboxSelector = await firstVisible(page, ["#mailList", ".maillist-container", ".main-content"]);
  if (inboxSelector) return { state: "authenticated", url, inboxSelector };

  if (url.includes("sid=") && !/#verify(?:$|[|?&])/.test(url)) {
    return { state: "authenticated", url };
  }
  const loginSelector = await firstVisible(page, ["#fakePassword:visible", "#uid:visible"]);
  if (loginSelector) return { state: "login_form", url, loginSelector };
  return { state: "unknown", url };
}

/**
 * Poll the page until one of the requested login states is observable.
 * Returning a state is intentionally separate from terminal input: callers
 * must still require `authenticated` before persisting a Session.
 */
export async function waitForLoginState(page, options = {}) {
  const states = new Set(Array.isArray(options.states) ? options.states : ["authenticated", "two_factor"]);
  const rawTimeoutMs = Number(options.timeoutMs ?? 15000);
  const rawPollMs = Number(options.pollMs ?? 250);
  const timeoutMs = Number.isFinite(rawTimeoutMs) ? Math.max(0, rawTimeoutMs) : 15000;
  const pollMs = Number.isFinite(rawPollMs) ? Math.max(1, rawPollMs) : 250;
  const deadline = Date.now() + timeoutMs;
  let detected = { state: "unknown", url: "" };

  while (true) {
    assertPageOpen(page);
    detected = await detectLoginState(page);
    assertPageOpen(page);
    if (states.has(detected.state)) return detected;
    if (Date.now() >= deadline) return detected;
    await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
  }
}

export async function recoverLoginNavigation(page, error) {
  const message = error?.message || String(error);
  if (!RECOVERABLE_NAVIGATION_ERROR.test(message)) throw error;

  const detected = await detectLoginState(page);
  if (detected.state === "two_factor" || detected.state === "authenticated") {
    return detected;
  }
  const uncertain = new Error(`AUTH_NAVIGATION_UNCERTAIN: ${message}`);
  uncertain.code = "AUTH_NAVIGATION_UNCERTAIN";
  uncertain.cause = error;
  throw uncertain;
}
