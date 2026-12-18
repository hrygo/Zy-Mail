import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { assertPlaywrightAllowed, createPlaywrightDisabledError, isPlaywrightDisabled } from "./desktop-browser-guard.js";

export const CHROMIUM_DOWNLOAD_TIMEOUT_MS = 15 * 60_000;

const CHROMIUM_CHANNEL = "chromium";
const LAUNCH_TIMEOUT_MS = 25_000;
const PROBE_TIMEOUT_MS = 30_000;

function browserFailureReason(error) {
  const message = String(error?.message ?? error);
  if (/host system is missing dependencies|error while loading shared libraries|shared librar.*not found|cannot open shared object file/i.test(message)) {
    return "system-deps";
  }
  if (/executable doesn't exist|browser.*not found|playwright(?:-core)? install/i.test(message)) {
    return "browser-missing";
  }
  return "launch-failed";
}

// The staged Playwright package resolves its pinned Chromium revision.
// An empty profile path gives the probe a disposable Playwright profile.
const PROBE_SCRIPT = `
  const { createRequire } = require("node:module");
  const { join } = require("node:path");
  const [packageRoot, channel, timeout] = process.argv.slice(1);
  const load = createRequire(join(packageRoot, "package.json"));
  (async () => {
    const { chromium } = load("playwright-core");
    const context = await chromium.launchPersistentContext("", { channel, headless: true, timeout: Number(timeout) });
    await context.close();
  })().catch((error) => {
    console.error(error?.message ?? String(error));
    process.exitCode = 1;
  });
`;

export function probeBrowserRuntime({ packageRoot, nodePath = process.execPath, env = process.env }) {
  if (isPlaywrightDisabled(env)) {
    const disabledError = createPlaywrightDisabledError({ context: "probeBrowserRuntime" });
    return {
      ok: false,
      reason: "playwright-disabled",
      code: disabledError.code,
      error: disabledError.message,
    };
  }
  // An installer may set TMPDIR deep within its verified staging directory.
  // A short private parent keeps Chromium's Linux profile sockets usable.
  let scratch;
  if (process.platform === "linux") {
    try { scratch = mkdtempSync("/tmp/browser-probe-"); }
    catch { /* Use the configured temporary directory on restricted hosts. */ }
  }
  try {
    const result = spawnSync(nodePath, ["-e", PROBE_SCRIPT, packageRoot, CHROMIUM_CHANNEL, String(LAUNCH_TIMEOUT_MS)], {
      encoding: "utf8",
      env: scratch ? { ...env, TMPDIR: scratch } : env,
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    if (result.status === 0) return { ok: true };
    const error = String(result.stderr || result.stdout || result.error?.message || "浏览器组件启动失败").trim();
    return { ok: false, reason: browserFailureReason(error), error: error.slice(0, 500) };
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

export async function launchAuthBrowser(chromium, profilePath, options, {
  download,
  signal,
  launchTimeout = (maximum) => maximum,
} = {}) {
  assertPlaywrightAllowed({ context: "launchAuthBrowser" });
  const launch = () => {
    signal?.throwIfAborted();
    return chromium.launchPersistentContext(profilePath, { ...options, channel: CHROMIUM_CHANNEL, timeout: launchTimeout(LAUNCH_TIMEOUT_MS) });
  };

  try {
    return await launch();
  } catch (error) {
    signal?.throwIfAborted();
    if (!download || browserFailureReason(error) !== "browser-missing") throw error;
  }
  await download();
  return launch();
}
