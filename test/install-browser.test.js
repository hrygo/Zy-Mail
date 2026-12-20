import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { probeBrowserRuntime } from "../src/auth/browser-runtime.js";
import { ensureChromiumRuntime } from "../src/install/browser.js";

function browserProbeFixture(t, { failLaunch = [], failClose = [] } = {}) {
  const versionDir = mkdtempSync(join(tmpdir(), "zymail-browser-probe-"));
  t.after(() => rmSync(versionDir, { recursive: true, force: true }));
  const packageRoot = join(versionDir, "node_modules", "zymail");
  const playwrightRoot = join(versionDir, "node_modules", "playwright-core");
  mkdirSync(packageRoot, { recursive: true });
  mkdirSync(playwrightRoot, { recursive: true });
  const log = join(versionDir, "probe.log");
  writeFileSync(join(playwrightRoot, "index.js"), `
    const { appendFileSync } = require("node:fs");
    const record = (event) => appendFileSync(${JSON.stringify(log)}, JSON.stringify(event) + "\\n");
    exports.chromium = {
      async launchPersistentContext(profile, { channel, headless, timeout }) {
        record({ phase: "launch", profile, channel, headless, timeout, temp: process.env.TMPDIR });
        if (${JSON.stringify(failLaunch)}.includes(channel)) throw new Error("Browser could not launch");
        return { async close() {
          record({ phase: "close", channel });
          if (${JSON.stringify(failClose)}.includes(channel)) throw new Error("Browser could not close");
        } };
      },
    };
  `);
  return { versionDir, playwrightRoot, events: () => readFileSync(log, "utf8").trim().split("\n").map(JSON.parse) };
}

test("reuses the pinned full Chromium only after an isolated launch and close", async (t) => {
  const fixture = browserProbeFixture(t);
  const result = await ensureChromiumRuntime({
    versionDir: fixture.versionDir,
    onDownloadStart: () => assert.fail("a working cache does not need a download"),
  });

  assert.deepEqual(result, { status: "ready", code: "BROWSER_READY", source: "cache" });
  const [launch, close] = fixture.events();
  assert.equal(launch.profile, "");
  assert.equal(launch.channel, "chromium");
  assert.equal(launch.headless, true);
  assert.ok(launch.timeout > 0 && launch.timeout <= 30_000);
  assert.deepEqual(close, { phase: "close", channel: "chromium" });
});

test("Linux Chromium probes shorten a nested launcher temp path and clean up on failure", {
  skip: process.platform !== "linux",
}, (t) => {
  const { versionDir, events } = browserProbeFixture(t, { failLaunch: ["chromium"] });
  const work = join(versionDir, "toolchain", "nested-standalone-launcher-staging");
  mkdirSync(work, { recursive: true });
  const result = probeBrowserRuntime({
    packageRoot: join(versionDir, "node_modules", "zymail"), env: { ...process.env, TMPDIR: work },
  });
  assert.equal(result.reason, "launch-failed");
  const [launch] = events();
  assert.match(launch.temp, /^\/tmp\/browser-probe-[A-Za-z0-9]+$/u);
  assert.equal(existsSync(launch.temp), false);
});

test("a failed Chromium probe acquires the pinned browser even if system browsers are available", async (t) => {
  const fixture = browserProbeFixture(t, { failClose: ["chromium"] });
  let attempts = 0;
  const result = await ensureChromiumRuntime({
    versionDir: fixture.versionDir,
    installBrowser: () => {
      attempts += 1;
      return { ok: false, error: "The pinned browser download failed" };
    },
  });

  assert.equal(attempts, 1);
  assert.equal(result.status, "needs_user_action");
  assert.equal(result.code, "PLAYWRIGHT_BROWSER_INSTALL_REQUIRED");
  assert.deepEqual(fixture.events().map(({ channel, phase }) => `${channel}:${phase}`), ["chromium:launch", "chromium:close"]);
});

test("explicit offline keeps acquisition offline and skips branded browser reuse", async (t) => {
  const fixture = browserProbeFixture(t, { failLaunch: ["chromium"] });
  const result = await ensureChromiumRuntime({
    versionDir: fixture.versionDir,
    chromiumSource: "offline",
    onDownloadStart: () => assert.fail("offline does not attempt a download"),
  });

  assert.equal(result.next_actions[0].code, "PROVIDE_CHROMIUM_OFFLINE_PACKAGE");
  assert.deepEqual(fixture.events().map(({ channel }) => channel), ["chromium"]);
});

test("a managed install with downloads disabled requires pinned Chromium", async (t) => {
  const fixture = browserProbeFixture(t, { failLaunch: ["chromium"] });
  const result = await ensureChromiumRuntime({
    versionDir: fixture.versionDir,
    managed: true,
    chromiumSource: "offline",
    onDownloadStart: () => assert.fail("managed offline acquisition does not attempt a download"),
  });

  assert.equal(result.status, "needs_user_action");
  assert.equal(result.code, "UPDATE_CHROMIUM_MIRROR_REQUIRED");
  assert.deepEqual(fixture.events().map(({ channel }) => channel), ["chromium"]);
});

test("download progress reports only validated measurements for the current archive", async (t) => {
  const { versionDir, playwrightRoot } = browserProbeFixture(t);
  const progressLine = "|" + "■".repeat(24) + " ".repeat(56) + "|  32% of 117.5 MiB";
  writeFileSync(join(playwrightRoot, "cli.js"), `
    if (process.env.BROWSER_FIXTURE !== "staged" || process.argv.slice(2).join(" ") !== "install chromium --no-shell") process.exit(7);
    process.stdout.write(${JSON.stringify(progressLine.slice(0, 15))});
    setTimeout(() => {
      const line = ${JSON.stringify(progressLine)};
      console.log(line.slice(15));
      console.log("https://mirror.example.invalid/" + line);
      console.error(line);
      console.log(line.replace("32%", "101%"));
      console.log(line.replace("117.5 MiB", "0 MiB"));
      console.log("Downloading FFmpeg from https://mirror.example.invalid/");
    }, 20);
  `);
  const progress = [];
  let probes = 0;
  const result = await ensureChromiumRuntime({
    versionDir,
    browserEnv: { ...process.env, BROWSER_FIXTURE: "staged" },
    managed: true,
    browserReady: () => ++probes > 1,
    onDownloadProgress: (value) => progress.push(value),
  });

  assert.equal(result.source, "download");
  assert.equal(result.status, "installed");
  assert.deepEqual(progress, [{ percent: 32, totalMiB: 117.5 }, {}]);
});

test("browser provisioning skips downloads when Chromium is already ready", async () => {
  let installs = 0;
  const result = await ensureChromiumRuntime({
    versionDir: "/runtime",
    browserReady: () => ({ ok: true }),
    installBrowser: () => { installs += 1; return { ok: true }; },
  });
  assert.equal(result.status, "ready");
  assert.equal(installs, 0);
});

test("browser provisioning verifies a downloaded Chromium", async () => {
  let readyChecks = 0;
  const result = await ensureChromiumRuntime({
    versionDir: "/runtime",
    browserReady: () => { readyChecks += 1; return { ok: readyChecks > 1, reason: "browser-missing" }; },
    installBrowser: () => ({ ok: true }),
  });
  assert.equal(result.status, "installed");
  assert.equal(readyChecks, 2);
});

test("browser provisioning guides recovery when the download is unusable", async () => {
  const result = await ensureChromiumRuntime({
    versionDir: "/runtime",
    browserReady: () => ({ ok: false, reason: "browser-missing" }),
    installBrowser: () => ({ ok: false, error: "download failed" }),
  });
  assert.equal(result.status, "needs_user_action");
  assert.equal(result.code, "PLAYWRIGHT_BROWSER_INSTALL_REQUIRED");
  assert.match(result.message, /download failed/);
  assert.equal(result.next_actions[0].code, "INSTALL_PLAYWRIGHT_CHROMIUM");
});

test("browser provisioning points recovery at the GitHub Release native installers", async () => {
  const result = await ensureChromiumRuntime({
    versionDir: "/runtime",
    platform: "win32",
    browserReady: () => ({ ok: false, reason: "browser-missing" }),
    installBrowser: () => ({ ok: false, error: "download failed" }),
  });

  assert.equal(result.next_actions[0].command, "https://github.com/hrygo/Zy-Mail/releases/latest");
});

test("browser provisioning guides Linux system dependency recovery with the pinned CLI", async (t) => {
  const { versionDir, playwrightRoot } = browserProbeFixture(t);
  const cliPath = join(playwrightRoot, "cli.js");
  writeFileSync(cliPath, "");
  const result = await ensureChromiumRuntime({
    versionDir,
    platform: "linux",
    browserReady: () => ({
      ok: false,
      reason: "system-deps",
      error: "Host system is missing dependencies to run browsers",
    }),
    installBrowser: () => ({ ok: true }),
  });
  assert.equal(result.status, "needs_user_action");
  assert.equal(result.code, "PLAYWRIGHT_SYSTEM_DEPS_REQUIRED");
  assert.equal(result.next_actions[0].command, `'${process.execPath}' '${cliPath}' install-deps chromium`);
  assert.equal(result.next_actions[0].requires_elevation, true);
});

test("a present executable that cannot launch is never reported ready", async () => {
  const result = await ensureChromiumRuntime({
    versionDir: "/runtime",
    browserReady: () => ({ ok: false, reason: "launch-failed", error: "browser closed during launch" }),
    installBrowser: () => ({ ok: true }),
  });
  assert.equal(result.status, "needs_user_action");
  assert.equal(result.code, "PLAYWRIGHT_BROWSER_LAUNCH_FAILED");
});

test("a real download is announced and streamed, a cached browser is not", async () => {
  // A first install spends most of its wall clock in this download. Silence for
  // minutes is indistinguishable from a hang, so the human path has to say what
  // it is doing and stream the progress; a repeat install must stay quiet.
  const starts = [];
  const calls = [];
  let probes = 0;
  const result = await ensureChromiumRuntime({
    versionDir: "/runtime",
    browserReady: () => { probes += 1; return probes > 1 ? { ok: true } : { ok: false, reason: "browser-missing" }; },
    installBrowser: (options) => { calls.push(options); return { ok: true }; },
    onDownloadStart: () => starts.push(true),
  });

  assert.equal(result.status, "installed");
  assert.equal(starts.length, 1);
  assert.equal(calls[0].stream, true);

  starts.length = 0;
  calls.length = 0;
  await ensureChromiumRuntime({
    versionDir: "/runtime",
    browserReady: () => ({ ok: true }),
    installBrowser: (options) => { calls.push(options); return { ok: true }; },
    onDownloadStart: () => starts.push(true),
  });
  assert.equal(starts.length, 0);
  assert.equal(calls.length, 0);
});

// Online download is preferred in `auto` mode, with verified optional bundle
// fallback when the download or post-download launch fails; `--chromium=download`
// skips the bundle, and `--chromium=offline` refuses the network.
const offlineOk = () => ({
  ok: true, sha256: "a".repeat(64), files: 3, bytes: 42, installed: ["chromium-9999"],
});

test("auto downloads online first and skips the optional bundle when online succeeds", async () => {
  let probes = 0;
  let offlineInstalls = 0;
  const order = [];
  const result = await ensureChromiumRuntime({
    versionDir: "/runtime",
    chromiumSource: "auto",
    chromiumPackage: "/bundle.tgz",
    chromiumPackageName: "zymail-1.18.19-chromium-darwin-arm64.tgz",
    installOfflineBrowser: () => { order.push("offline"); offlineInstalls += 1; return offlineOk(); },
    installBrowser: () => { order.push("download"); return { ok: true }; },
    browserReady: () => { probes += 1; return probes > 1 ? { ok: true } : { ok: false, reason: "browser-missing" }; },
  });
  assert.equal(result.status, "installed");
  assert.equal(result.source, "download");
  assert.equal(offlineInstalls, 0);
  assert.deepEqual(order, ["download"]);
});

test("--chromium=download ignores a bundle that is sitting right there", async () => {
  let probes = 0;
  const order = [];
  const result = await ensureChromiumRuntime({
    versionDir: "/runtime",
    chromiumSource: "download",
    chromiumPackage: "/bundle.tgz",
    installOfflineBrowser: () => { order.push("offline"); return offlineOk(); },
    installBrowser: () => { order.push("download"); return { ok: true }; },
    browserReady: () => { probes += 1; return probes > 1 ? { ok: true } : { ok: false, reason: "browser-missing" }; },
  });
  assert.equal(result.status, "installed");
  assert.equal(result.source, "download");
  assert.deepEqual(order, ["download"]);
});

test("--chromium=offline with no bundle asks for the file, never the network", async () => {
  let downloads = 0;
  const result = await ensureChromiumRuntime({
    versionDir: "/runtime",
    chromiumSource: "offline",
    chromiumPackageName: "zymail-1.18.19-chromium-darwin-arm64.tgz",
    installBrowser: () => { downloads += 1; return { ok: true }; },
    browserReady: () => ({ ok: false, reason: "browser-missing" }),
  });
  assert.equal(result.status, "needs_user_action");
  assert.equal(result.source, "offline");
  assert.equal(result.offline_available, false);
  assert.equal(downloads, 0);
  assert.match(result.message, /可选离线包/);
  assert.equal(result.next_actions[0].code, "PROVIDE_CHROMIUM_OFFLINE_PACKAGE");
});

test("auto falls back to the optional bundle when online download fails", async () => {
  let probes = 0;
  const order = [];
  const result = await ensureChromiumRuntime({
    versionDir: "/runtime",
    chromiumSource: "auto",
    chromiumPackage: "/bundle.tgz",
    chromiumPackageName: "zymail-1.18.19-chromium-darwin-arm64.tgz",
    installOfflineBrowser: () => { order.push("offline"); return offlineOk(); },
    installBrowser: () => { order.push("download"); return { ok: false, error: "network unreachable" }; },
    browserReady: () => { probes += 1; return probes > 1 ? { ok: true } : { ok: false, reason: "browser-missing" }; },
  });
  assert.equal(result.status, "installed");
  assert.equal(result.source, "offline_bundle");
  assert.equal(result.offline.sha256, "a".repeat(64));
  assert.deepEqual(order, ["download", "offline"]);
});

test("auto falls back to the optional bundle when downloaded Chromium fails launch probe", async () => {
  let probes = 0;
  const order = [];
  const result = await ensureChromiumRuntime({
    versionDir: "/runtime",
    chromiumSource: "auto",
    chromiumPackage: "/bundle.tgz",
    chromiumPackageName: "zymail-1.18.19-chromium-darwin-arm64.tgz",
    installOfflineBrowser: () => { order.push("offline"); return offlineOk(); },
    installBrowser: () => { order.push("download"); return { ok: true }; },
    browserReady: () => {
      probes += 1;
      return probes >= 3 ? { ok: true } : { ok: false, reason: "launch-failed", error: "broken download" };
    },
  });
  assert.equal(result.status, "installed");
  assert.equal(result.source, "offline_bundle");
  assert.deepEqual(order, ["download", "offline"]);
});

test("a failed download reports that the offline route is still available", async () => {
  const result = await ensureChromiumRuntime({
    versionDir: "/runtime",
    chromiumSource: "download",
    chromiumPackage: "/bundle.tgz",
    chromiumPackageName: "zymail-1.18.19-chromium-darwin-arm64.tgz",
    installOfflineBrowser: offlineOk,
    installBrowser: () => ({ ok: false, error: "download failed" }),
    browserReady: () => ({ ok: false, reason: "browser-missing" }),
  });
  assert.equal(result.status, "needs_user_action");
  assert.equal(result.code, "PLAYWRIGHT_BROWSER_INSTALL_REQUIRED");
  assert.equal(result.offline_available, true);
  assert.match(result.offline_hint, /chromium/);
});
