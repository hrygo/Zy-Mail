import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";

import { CHROMIUM_DOWNLOAD_TIMEOUT_MS, probeBrowserRuntime } from "../auth/browser-runtime.js";
import { installerCommand } from "./process.js";

export { CHROMIUM_DOWNLOAD_TIMEOUT_MS };

function defaultBrowserReady({ versionDir, nodePath, env, managed }) {
  const result = probeBrowserRuntime({
    packageRoot: join(versionDir, "node_modules", "zymail"), nodePath, env,
  });
  if (result.ok || !managed) return result;
  const messages = {
    "system-deps": "Chromium system libraries are unavailable",
    "browser-missing": "Managed Chromium is unavailable",
    "launch-failed": "Managed Chromium could not launch",
  };
  return { ...result, error: messages[result.reason] };
}

function packagedPlaywrightCli(versionDir) {
  const candidates = [
    join(versionDir, "node_modules", "zymail", "node_modules", "playwright-core", "cli.js"),
    join(versionDir, "node_modules", "playwright-core", "cli.js"),
  ];
  return candidates.find(existsSync);
}

function posixQuote(value) {
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

function defaultInstallBrowser({ versionDir, nodePath, stream = false, env = process.env, managed = false, onDownloadProgress }) {
  const cliPath = packagedPlaywrightCli(versionDir);
  if (!cliPath) return { ok: false, error: "安装包里缺少浏览器运行组件" };
  const args = [cliPath, "install", "chromium", "--no-shell"];
  if (onDownloadProgress || (stream && !managed)) {
    return streamInstall(nodePath, args, { env, onDownloadProgress, forwardOutput: stream && !managed && !onDownloadProgress, managed });
  }
  const result = spawnSync(nodePath, args, {
    encoding: "utf8",
    env,
    windowsHide: true,
    // Same reasoning as the streaming path: a dead connection must not turn the
    // installer into something that never returns. Non-interactive callers have
    // no progress to watch, so they get the hard ceiling instead.
    timeout: CHROMIUM_DOWNLOAD_TIMEOUT_MS,
    maxBuffer: 20 * 1024 * 1024,
  });
  if (result.error?.code === "ETIMEDOUT") {
    return { ok: false, error: "浏览器组件下载超过 15 分钟仍未完成（网络不可达或过慢），已停止等待" };
  }
  return result.status === 0
    ? { ok: true }
    : { ok: false, error: managed ? "Chromium could not be downloaded from the approved mirror"
      : (result.stderr || result.stdout || "浏览器组件下载失败").trim().slice(0, 500) };
}

/**
 * Run the download with its output forwarded live. A first install spends most
 * of its wall clock here — over a slow link, minutes of a still screen that
 * looks exactly like a hang. The tail is kept so a failure can still be quoted.
 *
 * A download that stops producing output is treated as dead rather than waited
 * on forever: behind a corporate proxy the CDN connection can sit established
 * while delivering nothing, and an installer that never returns is worse than
 * one that returns with a retry command.
 */
const DOWNLOAD_STALL_MS = 180_000;

// The pinned CLI emits these per-archive rows to non-TTY stdout when the
// server provides a size. Emit only validated numbers from recognized rows.
const ARCHIVE_PROGRESS = /^\|[■ ]{80}\| +([0-9]{1,3})% of ([0-9]{1,5}(?:\.[0-9])?) MiB\r?$/u;
const ARCHIVE_START = /^Downloading .+ from /u;

function streamInstall(nodePath, args, { env, forwardOutput, onDownloadProgress, managed }) {
  return new Promise((resolve) => {
    const child = spawn(nodePath, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let tail = "";
    let partialLine = "";
    let hasArchiveProgress = false;
    let stopped = "";
    let idleTimer;
    let forceTimer;
    const stop = (reason) => {
      if (stopped) return;
      stopped = reason;
      child.kill("SIGTERM");
      forceTimer = setTimeout(() => child.kill("SIGKILL"), 750);
    };
    const deadline = setTimeout(() => stop("浏览器组件下载超过 15 分钟，已停止等待"), CHROMIUM_DOWNLOAD_TIMEOUT_MS);
    const arm = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => stop("浏览器组件下载停滞超过 3 分钟，已停止等待"), DOWNLOAD_STALL_MS);
    };
    const finish = (result) => {
      clearTimeout(idleTimer);
      clearTimeout(forceTimer);
      clearTimeout(deadline);
      resolve(result);
    };
    const forward = (chunk) => {
      arm();
      if (!managed) tail = (tail + chunk.toString()).slice(-4000);
      if (forwardOutput) process.stderr.write(chunk);
    };
    arm();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      forward(chunk);
      if (!onDownloadProgress) return;
      const lines = (partialLine + chunk).split("\n");
      partialLine = lines.pop();
      // Keep oversized, unrecognized lines ineligible until their newline.
      if (partialLine.length > 256) partialLine = "?";
      for (const line of lines) {
        if (hasArchiveProgress && ARCHIVE_START.test(line)) {
          // A following archive or retry may not report a size.
          hasArchiveProgress = false;
          onDownloadProgress({});
        }
        const match = ARCHIVE_PROGRESS.exec(line);
        if (!match) continue;
        const percent = Number(match[1]);
        const totalMiB = Number(match[2]);
        if (percent <= 100 && totalMiB > 0 && totalMiB <= 4096) {
          hasArchiveProgress = true;
          onDownloadProgress({ percent, totalMiB });
        }
      }
    });
    child.stderr.on("data", forward);
    const safeError = "Chromium could not be downloaded from the approved mirror";
    child.on("error", (error) => finish({ ok: false, error: managed ? safeError : error.message }));
    child.on("close", (code) => {
      if (stopped) return finish({ ok: false, error: stopped });
      if (code === 0) return finish({ ok: true });
      finish({ ok: false, error: managed ? safeError : (tail.trim().slice(0, 500) || "浏览器组件下载失败") });
    });
  });
}

/**
 * Reuse the pinned Chromium when its disposable profile launches and closes.
 * If a browser needs installing, `auto` tries online download before a verified
 * offline bundle. Explicit sources constrain browser acquisition.
 */
export async function ensureChromiumRuntime({
  versionDir,
  nodePath = process.execPath,
  platform = process.platform,
  arch = process.arch,
  browserReady = defaultBrowserReady,
  installBrowser = defaultInstallBrowser,
  onDownloadStart = null,
  onDownloadProgress = null,
  onOfflineStart = null,
  chromiumSource = "auto",
  chromiumPackage = null,
  chromiumPackageName = "",
  installOfflineBrowser = null,
  browserEnv = process.env,
  managed = false,
} = {}) {
  const installCommand = installerCommand(platform);
  const normalizeProbe = (value) => typeof value === "boolean"
    ? { ok: value, reason: value ? null : "browser-missing" }
    : value || { ok: false, reason: "launch-failed", error: "浏览器组件启动自检没有返回结果" };
  const recovery = (probe, installation) => {
    const error = ((installation?.ok === false && installation.error) || probe?.error || "Chromium is not launchable").slice(0, 500);
    if (platform === "linux" && probe?.reason === "system-deps") {
      const cliPath = packagedPlaywrightCli(versionDir);
      return {
        status: "needs_user_action",
        code: "PLAYWRIGHT_SYSTEM_DEPS_REQUIRED",
        message: error,
        next_actions: [{
          code: "INSTALL_PLAYWRIGHT_SYSTEM_DEPS",
          command: cliPath ? `${posixQuote(nodePath)} ${posixQuote(cliPath)} install-deps chromium` : installCommand,
          interactive: true,
          requires_elevation: true,
          secret: false,
        }],
      };
    }
    if (installation && !installation.ok) {
      return {
        status: "needs_user_action",
        code: "PLAYWRIGHT_BROWSER_INSTALL_REQUIRED",
        message: error,
        next_actions: [{
          code: "INSTALL_PLAYWRIGHT_CHROMIUM",
          command: installCommand,
          interactive: false,
          requires_elevation: false,
          secret: false,
        }],
      };
    }
    return {
      status: "needs_user_action",
      code: "PLAYWRIGHT_BROWSER_LAUNCH_FAILED",
      message: error,
      next_actions: [{
        code: "RETRY_PLAYWRIGHT_PROBE",
          command: installCommand,
        interactive: false,
        requires_elevation: false,
        secret: false,
      }],
    };
  };

  const probeBrowser = async () => normalizeProbe(await browserReady({
    versionDir, nodePath, env: browserEnv, managed,
  }));
  const initial = await probeBrowser();
  if (initial.ok) return { status: "ready", code: "BROWSER_READY", source: "cache" };
  if (platform === "linux" && initial.reason === "system-deps") return recovery(initial);

  const available = Boolean(chromiumPackage && typeof installOfflineBrowser === "function");
  const policy = chromiumSource === "download" || chromiumSource === "offline" ? chromiumSource : "auto";
  const offlineHint = chromiumPackageName || "zymail-<version>-chromium-<platform>-<arch>.tgz";

  if (policy === "offline" && !available) {
    if (managed) return {
      status: "needs_user_action", code: "UPDATE_CHROMIUM_MIRROR_REQUIRED",
      message: "A working Chromium, an approved Chromium mirror or a verified browser bundle is required.",
      next_actions: [{ code: "CONFIGURE_MANAGED_CHROMIUM", description: "请联系部署方准备 Chromium 组件", interactive: true, secret: false }],
    };
    return {
      status: "needs_user_action",
      code: "PLAYWRIGHT_BROWSER_INSTALL_REQUIRED",
      message: `已指定只使用 Chromium 可选离线包，但本机没有找到与当前平台匹配的 ${offlineHint}。`,
      source: "offline",
      offline_available: false,
      offline_hint: offlineHint,
      next_actions: [{
        code: "PROVIDE_CHROMIUM_OFFLINE_PACKAGE",
        description: `把与本机平台匹配的 ${offlineHint} 放到安装器旁的 packages/ 目录后重跑安装器`,
        interactive: false,
        requires_elevation: false,
        secret: false,
      }],
    };
  }

  // `auto` prefers online download first and falls back to a verified optional
  // offline bundle if the download or launch probe fails.
  const order = policy === "download" ? ["download"]
    : policy === "offline" ? ["offline"]
      : available ? ["download", "offline"] : ["download"];

  let recoverProbe = initial;
  let recoverInstallation = null;
  for (const candidate of order) {
    if (candidate === "offline") {
      onOfflineStart?.();
      const offline = await installOfflineBrowser({
        packagePath: chromiumPackage, versionDir, nodePath, platform, arch,
        // The launch probe above failed, so anything already in the cache is
        // not a working browser. Let the verified tree replace it.
        replaceExisting: true,
      });
      if (!offline?.ok) {
        recoverProbe = initial;
        recoverInstallation = offline || { ok: false, error: "Chromium 可选离线包安装失败" };
        continue;
      }
      const verified = await probeBrowser();
      if (verified.ok) {
        return {
          status: "installed",
          code: "BROWSER_READY",
          source: "offline_bundle",
          offline: {
            sha256: offline.sha256,
            files: offline.files,
            bytes: offline.bytes,
            installed: offline.installed,
          },
        };
      }
      recoverProbe = verified;
      recoverInstallation = { ok: true };
      continue;
    }
    // Only announce a download when one is actually about to happen: a repeat
    // install finds the browser already in place and must stay quiet.
    onDownloadStart?.();
    const installation = await installBrowser({
      versionDir, nodePath, stream: Boolean(onDownloadStart), onDownloadProgress, env: browserEnv, managed,
    });
    if (!installation?.ok) {
      recoverProbe = initial;
      recoverInstallation = installation;
      continue;
    }
    const verified = await probeBrowser();
    if (verified.ok) return { status: "installed", code: "BROWSER_READY", source: "download" };
    recoverProbe = verified;
    // The install itself succeeded, so recovery must say "cannot launch" rather
    // than "download failed" — pointing the operator at the wrong fix.
    recoverInstallation = { ok: true };
  }

  return {
    ...recovery(recoverProbe, recoverInstallation),
    source: order[0] === "offline" ? "offline" : "download",
    offline_available: available,
    offline_hint: offlineHint,
  };
}
