import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { formatLoginError, loginCloseLines, loginSuccessLines } from "../src/auth/login.js";

test("login success copy makes the verified-save and API gates explicit", () => {
  const lines = loginSuccessLines().join("\n");

  assert.match(lines, /Session 已验证保存/);
  assert.match(lines, /Coremail API 验证/);
  assert.match(lines, /关闭认证浏览器/);
});

test("login errors tell the user what to do without exposing Session values", () => {
  const cases = [
    ["AUTH_BROWSER_CLOSED", "浏览器已关闭", "重新运行"],
    ["AUTH_2FA_NOT_CONFIRMED", "2FA 尚未确认", "完成验证"],
    ["AUTH_SESSION_PERSIST_FAILED", "Session 未写入本机", "重试"],
    ["AUTH_SESSION_READBACK_FAILED", "回读校验失败", "重试"],
    ["AUTH_SESSION_API_VERIFY_FAILED", "Coremail API 验证失败", "重试"],
  ];

  for (const [code, expected, action] of cases) {
    const message = formatLoginError({ code, message: `${code}: sid-for-test cookie-for-test` });
    assert.match(message, new RegExp(expected));
    assert.match(message, new RegExp(action));
    assert.doesNotMatch(message, /sid-for-test|cookie-for-test/);
  }
});

test("login recovery errors never point at the retired installer scripts", () => {
  const message = formatLoginError({ code: "UNKNOWN", message: "failed" });
  assert.match(message, /zy-mail login/);
  assert.match(message, /首次启动向导/);
  assert.doesNotMatch(message, /\.\\setup\.ps1|\.\/install\.sh/);
});

test("session verification errors explain how to retry without contradicting the closed browser", () => {
  const message = formatLoginError({ code: "AUTH_SESSION_API_VERIFY_FAILED" });

  assert.match(message, /重新运行 `zy-mail login`/);
  assert.match(message, /Session 已验证保存/);
  assert.doesNotMatch(message, /保持浏览器打开并重试/);
});

test("login close messages distinguish standalone verification from install continuation", () => {
  const standalone = loginCloseLines({ platform: "win32" }).join("\n");
  assert.match(standalone, /安全关闭/);
  assert.match(standalone, /zy-mail doctor --online --json/);
  assert.doesNotMatch(standalone, /install\.sh|setup\.ps1|安装器/);

  const installer = loginCloseLines({ continueInstall: true }).join("\n");
  assert.match(installer, /登录完成，继续完成安装流程/);
});

// Exercise the normal CLI and its auth subprocess. Replace the browser and
// Coremail endpoint at their boundaries so either can only return test data.
function runBrowserLogin(t, {
  browserOnly = true,
  profilePresent = true,
  coldBrowser = false,
  systemBrowser = null,
  rejectSession = false,
  expireDuringTwoFactor = false,
  separateApiOrigin = false,
  authenticatedOrigin = "web",
  foreignCookie = false,
  interruptDuringVerification = false,
  retainPriorSession = false,
  timeoutDuringVerification = false,
  apiHttpStatus = 200,
} = {}) {
  const home = mkdtempSync(join(tmpdir(), "zymail-browser-login-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const zymailHome = join(home, ".zymail");
  const sessionPath = join(zymailHome, "data", "api-session.json");
  const profilePath = join(zymailHome, "policies", "product-profile.json");
  const apiOrigin = separateApiOrigin ? "https://api.example.invalid" : "https://mail.example.invalid";
  const inboxOrigin = authenticatedOrigin === "api" ? apiOrigin
    : authenticatedOrigin === "foreign" ? "https://foreign.example.invalid" : "https://mail.example.invalid";
  const profile = {
    kind: "zymail-product-profile",
    schema_version: 1,
    profile_id: "fixture-profile",
    webmail_url: "https://mail.example.invalid/",
    coremail_api_base: apiOrigin + "/coremail",
    credential_service: "fixture-mail",
    service_name: "fixture.webui",
  };
  if (profilePresent) {
    mkdirSync(join(zymailHome, "policies"), { recursive: true });
    writeFileSync(profilePath, JSON.stringify(profile));
  }
  const downloadMarker = join(home, "download-marker");
  const browserMarker = join(home, "browser-marker");
  const pingMarker = join(home, "ping-marker");
  const liveStateMarker = join(home, "live-session-during-verification");
  const previous = {
    sid: "older-synthetic-sid",
    cookieString: "coremail_sid=older-synthetic-sid",
    auth: null,
    savedAt: "2026-01-01T00:00:00.000Z",
  };
  const hasPrevious = rejectSession || interruptDuringVerification || retainPriorSession;
  if (hasPrevious) {
    mkdirSync(join(zymailHome, "data"), { recursive: true });
    writeFileSync(sessionPath, JSON.stringify(previous));
  }

  const browser = `
    import { existsSync, writeFileSync } from "node:fs";
    let probes = 0;
    const alreadyAuthenticated = ${hasPrevious};
    const expireDuringTwoFactor = ${expireDuringTwoFactor};
    const startedAt = Date.now();
    let timeAdvanceMs = 0;
    if (expireDuringTwoFactor) Date.now = () => startedAt + timeAdvanceMs;
    function state() {
      if (alreadyAuthenticated || probes >= 6) return "authenticated";
      return probes >= 4 ? "two_factor" : "login_form";
    }
    const context = { pages: () => [page], close: async () => {}, cookies: async (urls) => {
      const cookies = [{ name: "coremail_sid", value: "new-synthetic-sid" }];
      if (${foreignCookie} && ![urls].flat().includes(${JSON.stringify(apiOrigin + "/coremail/s/json")})) {
        cookies.push({ name: "other_sso_cookie", value: "synthetic-foreign-cookie" });
      }
      return cookies;
    } };
    const page = {
      goto: async (url) => { if (new URL(url).hostname !== "mail.example.invalid") throw Error("unexpected navigation"); },
      isClosed: () => false,
      url: () => {
        probes += 1;
        if (expireDuringTwoFactor && probes === 2) timeAdvanceMs = 298_000;
        if (expireDuringTwoFactor && probes === 5) timeAdvanceMs = 300_001;
        if (state() === "login_form") return "https://mail.example.invalid/";
        const origin = state() === "two_factor" ? "https://mail.example.invalid" : ${JSON.stringify(inboxOrigin)};
        return origin + "/?sid=new-synthetic-sid" + (state() === "two_factor" ? "#verify" : "");
      },
      $: async (selector) => {
        if (state() === "login_form" && selector === "#uid:visible") return {};
        if (state() === "two_factor" && selector === ".sms-verify-wrap:visible") return {};
        if (state() === "authenticated" && selector === "#mailList") return {};
        return null;
      },
      title: async () => "private-browser-title",
      evaluate: async () => null,
      context: () => context,
    };
    export const chromium = { launchPersistentContext: async (directory, { channel, headless }) => {
      if (headless) throw Error("browser must be visible");
      if (channel === "chromium" && ${coldBrowser} && !existsSync(${JSON.stringify(downloadMarker)})) {
        throw Error("Executable doesn't exist");
      }
      if (channel !== "chromium" && channel !== ${JSON.stringify(systemBrowser)}) throw Error("Browser not found");
      writeFileSync(${JSON.stringify(browserMarker)}, JSON.stringify({ channel, directory }));
      return context;
    } };
  `;
  const credentials = `
    export const configuredEmail = () => "fixture@example.invalid";
    export const configuredWebUrl = () => "https://mail.example.invalid/";
    export function getPassword() { throw Error("secret lookup forbidden"); }
    export function savePassword() { throw Error("secret write forbidden"); }
    export function askSecret() { throw Error("terminal prompt forbidden"); }
  `;
  const payload = `
    import { mkdirSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    export async function provisionEmbeddedPolicy({ policyRoot }) {
      mkdirSync(policyRoot, { recursive: true });
      writeFileSync(join(policyRoot, "product-profile.json"), ${JSON.stringify(JSON.stringify(profile))});
    }
  `;
  const preload = `
    import { existsSync, readFileSync, writeFileSync } from "node:fs";
    import { registerHooks } from "node:module";
    if (process.argv.slice(2).join(" ") === "install chromium --no-shell") {
      writeFileSync(${JSON.stringify(downloadMarker)}, "stub Chromium installed");
      process.stdout.write("private-download-diagnostic");
      process.exit(0);
    }
    const fakeModules = {
      "playwright-core": ${JSON.stringify(browser)},
      "./credentials.js": ${JSON.stringify(credentials)},
      "../install/payload.js": ${JSON.stringify(payload)},
    };
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (context.parentURL?.endsWith("/src/auth/login.js") && Object.hasOwn(fakeModules, specifier)) {
          return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(fakeModules[specifier]) };
        }
        return nextResolve(specifier, context);
      },
    });
    if (${timeoutDuringVerification}) {
      const realSetTimeout = globalThis.setTimeout;
      globalThis.setTimeout = (fn, wait, ...args) => realSetTimeout(fn, wait === 10_000 ? 5 : wait, ...args);
    }
    globalThis.fetch = async (url, options) => {
      const target = new URL(url);
      if (target.origin !== ${JSON.stringify(apiOrigin)} || target.searchParams.get("func") !== "mbox:listMessages"
          || target.searchParams.get("sid") !== "new-synthetic-sid" || options.headers.Cookie !== "coremail_sid=new-synthetic-sid") {
        throw Error("unexpected remote call");
      }
      writeFileSync(${JSON.stringify(pingMarker)}, "stub Coremail request received");
      const sessionPath = ${JSON.stringify(sessionPath)};
      writeFileSync(${JSON.stringify(liveStateMarker)}, existsSync(sessionPath) ? readFileSync(sessionPath) : "null");
      if (${interruptDuringVerification}) {
        process.emit("SIGTERM");
        await new Promise(setImmediate);
      }
      if (${timeoutDuringVerification}) {
        await new Promise((resolve, reject) => {
          if (options.signal.aborted) return reject(options.signal.reason);
          options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
        });
      }
      return Response.json(
        { code: ${JSON.stringify(rejectSession ? "FA_INVALID_SESSION" : "S_OK")} },
        { status: ${apiHttpStatus} },
      );
    };
  `;
  const command = spawnSync(process.execPath, [
    fileURLToPath(new URL("../bin/zy-mail.js", import.meta.url)),
    "login",
    ...(browserOnly ? ["--browser-only"] : []),
    "--agent-json",
  ], {
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      ZYMAIL_HOME: zymailHome,
      ZYMAIL_AGENT_JSON: "0",
      ZYMAIL_PROFILE_TEST: "0",
      DEBUG: "",
      PATH: "",
      NODE_OPTIONS: "--import=data:text/javascript," + encodeURIComponent(preload),
    },
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.ifError(command.error);
  assert.equal(existsSync(join(zymailHome, "data", "browser.lock")), false, "the auth subprocess releases its lock");
  return { command, sessionPath, previous, profilePath, downloadMarker, browserMarker, zymailHome, pingMarker, liveStateMarker };
}

test("browser-only CLI waits on the login form, completes 2FA, and reports the verified session", (t) => {
  const { command, sessionPath } = runBrowserLogin(t);
  const receipt = JSON.parse(command.stdout);

  assert.equal(receipt.code, "LOGIN_READY");
  assert.equal(receipt.status, "ready");
  assert.equal(command.status, 0);
  assert.equal(JSON.parse(readFileSync(sessionPath, "utf8")).sid, "new-synthetic-sid");
  assert.doesNotMatch(command.stdout + command.stderr, /new-synthetic-sid|private-browser-title|mail\.example\.invalid/);
});

test("a server-rejected browser login preserves the old session timestamp and returns an auth error", (t) => {
  const { command, sessionPath, previous } = runBrowserLogin(t, { rejectSession: true });
  const receipt = JSON.parse(command.stdout);

  assert.deepEqual(JSON.parse(readFileSync(sessionPath, "utf8")), previous);
  assert.equal(receipt.code, "AUTH_SESSION_API_VERIFY_FAILED");
  assert.equal(receipt.status, "failed");
  assert.equal(command.status, 1);
  assert.doesNotMatch(command.stdout + command.stderr, /new-synthetic-sid|older-synthetic-sid|private-browser-title|mail\.example\.invalid/);
});

test("browser-only CLI uses the same wait budget for the login form and 2FA", (t) => {
  const { command, sessionPath } = runBrowserLogin(t, { expireDuringTwoFactor: true });
  const receipt = JSON.parse(command.stdout);

  assert.equal(receipt.code, "AUTH_BROWSER_2FA_TIMEOUT");
  assert.equal(receipt.status, "failed");
  assert.equal(command.status, 1);
  assert.equal(existsSync(sessionPath), false);
});

test("browser-only CLI cold-starts Chromium and only emits the receipt on stdout", (t) => {
  const { command, downloadMarker, profilePath } = runBrowserLogin(t, { coldBrowser: true, profilePresent: false });
  const receipt = JSON.parse(command.stdout);

  assert.equal(existsSync(downloadMarker), true);
  assert.equal(existsSync(profilePath), true);
  assert.equal(receipt.code, "LOGIN_READY");
  assert.equal(command.status, 0);
  assert.doesNotMatch(command.stdout + command.stderr, /private-download-diagnostic|private-browser-title|mail\.example\.invalid/);
});

test("browser-only login provisions pinned Chromium and keeps the Zy-Mail profile when Chrome is installed", (t) => {
  const { command, downloadMarker, browserMarker, zymailHome } = runBrowserLogin(t, {
    coldBrowser: true, systemBrowser: "chrome",
  });

  assert.equal(command.status, 0);
  assert.equal(JSON.parse(command.stdout).code, "LOGIN_READY");
  assert.deepEqual(JSON.parse(readFileSync(browserMarker, "utf8")), {
    channel: "chromium", directory: join(zymailHome, "browser-data"),
  });
  assert.equal(existsSync(downloadMarker), true);
});

test("plain login on a profile-free machine leaves profile provisioning to the installer", (t) => {
  const { command, profilePath, sessionPath } = runBrowserLogin(t, { browserOnly: false, profilePresent: false });

  assert.equal(command.status, 1);
  assert.equal(existsSync(profilePath), false);
  assert.equal(existsSync(sessionPath), false);
});

test("browser-only login accepts both configured origins and exports only API-scoped cookies", (t) => {
  for (const authenticatedOrigin of ["web", "api"]) {
    const { command, sessionPath } = runBrowserLogin(t, { separateApiOrigin: true, authenticatedOrigin, foreignCookie: true });
    assert.equal(JSON.parse(command.stdout).code, "LOGIN_READY", authenticatedOrigin);
    assert.equal(JSON.parse(readFileSync(sessionPath, "utf8")).cookieString, "coremail_sid=new-synthetic-sid");
    assert.doesNotMatch(command.stdout + command.stderr, /synthetic-foreign-cookie/);
  }
});

test("browser-only login discards an authenticated-looking page on an unconfigured origin before probing", (t) => {
  const { command, sessionPath, pingMarker } = runBrowserLogin(t, { authenticatedOrigin: "foreign" });
  assert.equal(JSON.parse(command.stdout).code, "AUTH_SESSION_ORIGIN_MISMATCH");
  assert.equal(existsSync(sessionPath), false);
  assert.equal(existsSync(pingMarker), false);
});

test("an interrupted login keeps the previous session even if a Coremail probe later succeeds", (t) => {
  const { command, sessionPath, previous } = runBrowserLogin(t, { interruptDuringVerification: true });
  assert.equal(JSON.parse(command.stdout).code, "AUTH_LOGIN_INTERRUPTED");
  assert.equal(command.status, 130);
  assert.deepEqual(JSON.parse(readFileSync(sessionPath, "utf8")), previous);
});

test("a non-success HTTP response cannot verify a new session", (t) => {
  const { command, sessionPath } = runBrowserLogin(t, { apiHttpStatus: 503 });
  assert.equal(JSON.parse(command.stdout).code, "AUTH_SESSION_API_VERIFY_FAILED");
  assert.equal(existsSync(sessionPath), false);
});

test("live session changes only after its candidate passes Coremail verification", (t) => {
  for (const retainPriorSession of [false, true]) {
    const { command, sessionPath, previous, liveStateMarker } = runBrowserLogin(t, { retainPriorSession });
    assert.equal(JSON.parse(command.stdout).code, "LOGIN_READY");
    assert.deepEqual(JSON.parse(readFileSync(liveStateMarker, "utf8")), retainPriorSession ? previous : null);
    assert.equal(JSON.parse(readFileSync(sessionPath, "utf8")).sid, "new-synthetic-sid");
    assert.deepEqual(readdirSync(dirname(sessionPath)).sort(), ["api-session.json", "downloads", "mailbox-auth.json"]);
  }
});

test("an API verification timeout leaves the live session intact and cleans up the candidate", (t) => {
  const { command, sessionPath, previous, liveStateMarker } = runBrowserLogin(t, {
    retainPriorSession: true,
    timeoutDuringVerification: true,
  });
  assert.equal(JSON.parse(command.stdout).code, "AUTH_SESSION_API_VERIFY_FAILED");
  assert.deepEqual(JSON.parse(readFileSync(liveStateMarker, "utf8")), previous);
  assert.deepEqual(JSON.parse(readFileSync(sessionPath, "utf8")), previous);
  assert.deepEqual(readdirSync(dirname(sessionPath)).sort(), ["api-session.json", "downloads"]);
});
