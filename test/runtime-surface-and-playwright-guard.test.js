import test from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runtimeSurfaceRoutes, resolveRuntimeSurface } from "../src/webui/routes/runtime-surface.js";
import {
  assertPlaywrightAllowed,
  createPlaywrightDisabledError,
  isPlaywrightDisabled,
  PLAYWRIGHT_DISABLED_CODE,
} from "../src/auth/desktop-browser-guard.js";
import { probeBrowserRuntime, launchAuthBrowser } from "../src/auth/browser-runtime.js";
import { formatLoginError } from "../src/auth/login.js";
import { auditNoStaticPlaywrightImports, stageDesktopSidecar } from "../scripts/stage-desktop-sidecar.mjs";

test("resolveRuntimeSurface distinguishes standalone-desktop, embed-dsh, and browser-cli", () => {
  const standalone = resolveRuntimeSurface({
    handshake: { shellId: "coremail-standalone" },
    env: { ZYMAIL_DISABLE_PLAYWRIGHT: "1" },
  });
  assert.equal(standalone.surface, "standalone-desktop");
  assert.equal(standalone.holder, "coremail-standalone");
  assert.equal(standalone.desktopCapabilities.tray, true);
  assert.equal(standalone.desktopCapabilities.autostart, true);
  assert.equal(standalone.playwrightDisabled, true);

  const embedByHandshake = resolveRuntimeSurface({
    handshake: { shellId: "dsh-work" },
    env: {},
  });
  assert.equal(embedByHandshake.surface, "embed-dsh");
  assert.equal(embedByHandshake.desktopCapabilities.tray, false);
  assert.equal(embedByHandshake.desktopCapabilities.autostart, false);

  const embedByProxyHeader = resolveRuntimeSurface({
    handshake: null,
    proxyPrefix: "/api/dsh-mail/app",
    env: {},
  });
  assert.equal(embedByProxyHeader.surface, "embed-dsh");
  assert.equal(embedByProxyHeader.desktopCapabilities.tray, false);

  const cli = resolveRuntimeSurface({ handshake: null, env: {} });
  assert.equal(cli.surface, "browser-cli");
  assert.equal(cli.holder, null);
  assert.equal(cli.desktopCapabilities.tray, false);
});

test("GET /api/runtime/surface returns authoritative surface payload with no-store cache header", async () => {
  const app = Fastify({ logger: false });
  let currentHandshake = { shellId: "coremail-standalone" };
  await app.register(runtimeSurfaceRoutes, { getHandshake: () => currentHandshake });

  const resStandalone = await app.inject({ method: "GET", url: "/api/runtime/surface" });
  assert.equal(resStandalone.statusCode, 200);
  assert.equal(resStandalone.headers["cache-control"], "no-store");
  assert.equal(resStandalone.json().surface, "standalone-desktop");

  currentHandshake = null;
  const resEmbed = await app.inject({
    method: "GET",
    url: "/api/runtime/surface?embed=dsh",
    headers: { "x-coremail-proxy-prefix": "/api/dsh-mail/app" },
  });
  assert.equal(resEmbed.statusCode, 200);
  assert.equal(resEmbed.json().surface, "embed-dsh");
  assert.equal(resEmbed.json().desktopCapabilities.tray, false);

  await app.close();
});

test("ZYMAIL_DISABLE_PLAYWRIGHT=1 blocks Playwright fallback with structured PLAYWRIGHT_DISABLED_IN_DESKTOP", async () => {
  assert.equal(isPlaywrightDisabled({ ZYMAIL_DISABLE_PLAYWRIGHT: "1" }), true);
  assert.equal(isPlaywrightDisabled({ ZYMAIL_DISABLE_PLAYWRIGHT: "0" }), false);

  assert.throws(
    () => assertPlaywrightAllowed({ env: { ZYMAIL_DISABLE_PLAYWRIGHT: "1" }, webmailUrl: "https://mail.corp.example" }),
    (err) => err.code === PLAYWRIGHT_DISABLED_CODE && err.status === 409 && err.webmailUrl === "https://mail.corp.example",
  );

  const probe = probeBrowserRuntime({ packageRoot: process.cwd(), env: { ZYMAIL_DISABLE_PLAYWRIGHT: "1" } });
  assert.equal(probe.ok, false);
  assert.equal(probe.reason, "playwright-disabled");
  assert.equal(probe.code, PLAYWRIGHT_DISABLED_CODE);

  const prev = process.env.ZYMAIL_DISABLE_PLAYWRIGHT;
  process.env.ZYMAIL_DISABLE_PLAYWRIGHT = "1";
  try {
    await assert.rejects(
      () => launchAuthBrowser({}, "/tmp/profile", {}),
      (err) => err.code === PLAYWRIGHT_DISABLED_CODE,
    );
  } finally {
    if (prev === undefined) delete process.env.ZYMAIL_DISABLE_PLAYWRIGHT;
    else process.env.ZYMAIL_DISABLE_PLAYWRIGHT = prev;
  }

  const formatted = formatLoginError(createPlaywrightDisabledError());
  assert.match(formatted, /Playwright|Webmail/);
});

test("stage-desktop-sidecar passes static Playwright import audit, budget <= 15 MB, and stripped cold-boot smoke", () => {
  const violations = auditNoStaticPlaywrightImports();
  assert.deepEqual(violations, []);

  const scratch = mkdtempSync(join(tmpdir(), "zymail-stage-test-"));
  try {
    const manifest = stageDesktopSidecar({
      outDir: scratch,
      target: `${process.platform}-${process.arch}`,
      assertBudget: true,
    });
    assert.equal(manifest.playwrightStripped, true);
    assert.equal(manifest.smoke.ok, true);
    assert.equal(manifest.smoke.surface, "standalone-desktop");
    assert.equal(manifest.smoke.playwrightDisabled, true);
    assert.ok(manifest.payloadBytes <= manifest.budgetBytes);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
