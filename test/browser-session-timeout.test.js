import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import * as processes from "../src/install/process.js";

const browserSessionUrl = new URL("../src/auth/browser-session.js", import.meta.url).href;
let playwrightCli;
let fallbackCli;
let fallbackRuns = 0;
mock.module("node:module", {
  namedExports: {
    createRequire: (url) => url === browserSessionUrl
      ? { resolve: () => playwrightCli }
      : nodeModule.createRequire(url),
  },
});
mock.module("../src/install/process.js", {
  namedExports: {
    ...processes,
    safeSpawn(command, args, options) {
      if (command === "npx" || command === "npx.cmd") {
        fallbackRuns += 1;
        return processes.safeSpawn(process.execPath, [fallbackCli], options);
      }
      return processes.safeSpawn(command, args, options);
    },
  },
});
const { installPlaywrightBrowser, runWithTimeoutAndCleanup } = await import(browserSessionUrl);
const { createRequire } = await import("node:module");

function installFixture(t, cliSource, fallbackSource = "process.exit(1)") {
  const root = mkdtempSync(join(tmpdir(), "zymail-browser-installer-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  playwrightCli = join(root, "cli.js");
  fallbackCli = join(root, "npx.cjs");
  writeFileSync(join(root, "package.json"), JSON.stringify({ type: "commonjs" }));
  writeFileSync(playwrightCli, cliSource);
  writeFileSync(fallbackCli, fallbackSource);
  assert.equal(createRequire(browserSessionUrl).resolve("playwright-core/package.json"), playwrightCli);
  return root;
}

async function waitForFile(path) {
  for (let attempt = 0; attempt < 100 && !existsSync(path); attempt++) await delay(20);
  assert.ok(existsSync(path), "fixture subprocess did not start");
}

test("timeout cleanup settles the login task before the wrapper rejects", async () => {
  const events = [];
  let finishTask;
  const task = new Promise((resolve) => {
    finishTask = () => {
      events.push("task-finished");
      resolve("late-result");
    };
  });

  await assert.rejects(
    () => runWithTimeoutAndCleanup(() => task, {
      timeoutMs: 5,
      timeoutMessage: "login timed out",
      onTimeout: async () => {
        events.push("cleanup-requested");
        finishTask();
      },
    }),
    /login timed out/,
  );

  assert.deepEqual(events, ["cleanup-requested", "task-finished"]);
});

test("Chromium installer waits for cancellation cleanup and never runs npx afterward", { skip: process.platform === "win32" }, async (t) => {
  const root = installFixture(t, "", "process.exit(0)");
  const started = join(root, "started");
  const finished = join(root, "terminated");
  writeFileSync(playwrightCli, `
    const fs = require('node:fs');
    const archive = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'download-'));
    process.on('SIGTERM', () => setTimeout(() => {
      fs.writeFileSync(${JSON.stringify(finished)}, 'terminated');
      process.exit(1);
    }, 25));
    fs.writeFileSync(${JSON.stringify(started)}, archive);
    setTimeout(() => { fs.rmdirSync(archive); process.exit(0); }, 5000);
  `);

  const cancellation = new AbortController();
  const result = installPlaywrightBrowser({ quiet: true, signal: cancellation.signal })
    .then(() => null, (error) => error);
  await waitForFile(started);
  cancellation.abort(new Error("private cancellation details"));
  assert.equal((await result)?.message, "Chromium download cancelled");
  assert.ok(existsSync(finished), "returned before the installer could handle SIGTERM");
  assert.equal(existsSync(readFileSync(started, "utf8")), false);
});

test("Chromium installer escalates an expired download which ignores SIGTERM", { skip: process.platform === "win32" }, async (t) => {
  const root = installFixture(t, "", "process.exit(0)");
  const started = join(root, "pid");
  writeFileSync(playwrightCli, `
    process.on('SIGTERM', () => {});
    require('node:fs').writeFileSync(${JSON.stringify(started)}, String(process.pid));
    setTimeout(() => process.exit(1), 5000);
  `);

  await assert.rejects(installPlaywrightBrowser({ quiet: true, timeoutMs: 700 }), (error) => {
    assert.equal(error.message, "Chromium download timed out");
    return true;
  });
  assert.throws(() => process.kill(Number(readFileSync(started, "utf8")), 0), { code: "ESRCH" });
});

test("Chromium installer surfaces a pinned CLI failure without downloading another Playwright package", async (t) => {
  installFixture(t, "process.exit(2)", "process.exit(0)");
  await assert.rejects(installPlaywrightBrowser({ quiet: true, timeoutMs: 3000 }), /Chromium download failed/);
  assert.equal(fallbackRuns, 0);
});

test("Chromium installer starts no subprocess for an already cancelled download", async (t) => {
  const root = installFixture(t, "", "");
  const started = join(root, "started");
  const writeMarker = `require('node:fs').writeFileSync(${JSON.stringify(started)}, 'started');`;
  writeFileSync(playwrightCli, writeMarker);
  writeFileSync(fallbackCli, writeMarker);

  await assert.rejects(installPlaywrightBrowser({ quiet: true, signal: AbortSignal.abort() }), {
    message: "Chromium download cancelled",
  });
  assert.equal(existsSync(started), false);
});
