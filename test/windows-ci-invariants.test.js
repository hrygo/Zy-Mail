import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { STATIC_WINDOWS_SCRIPTS, verifyStaticBomContracts } from "../scripts/verify-windows-scripts.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (relPath) => readFileSync(resolve(ROOT, relPath), "utf8");

test("all static Windows PowerShell scripts satisfy their UTF-8 BOM contracts", () => {
  const results = verifyStaticBomContracts(ROOT);
  assert.equal(results.length, STATIC_WINDOWS_SCRIPTS.length);
});

test(".gitattributes enforces LF line endings for source, JSON, and script files", () => {
  const attrs = read(".gitattributes");
  for (const ext of ["*.js", "*.mjs", "*.json", "*.ps1", "*.sh", "*.md", "*.yml"]) {
    assert.match(attrs, new RegExp(`^\\${ext}\\s+text\\s+eol=lf$`, "m"), `.gitattributes must pin ${ext} to LF`);
  }
});

test("dsh-mail route timeout budget is at least WEBUI_TIMEOUT_MS to prevent timeout inversion (#43)", () => {
  const routes = read("packages/dsh-mail/src/email-routes.mjs");
  const status = read("packages/dsh-mail/src/status.mjs");
  const routeMatch = /AbortSignal\.timeout\(([0-9_]+)\)/.exec(routes);
  const webuiMatch = /const WEBUI_TIMEOUT_MS\s*=\s*([0-9_]+)/.exec(status);
  assert.ok(routeMatch, "email-routes.mjs must declare an AbortSignal.timeout budget");
  assert.ok(webuiMatch, "status.mjs must declare WEBUI_TIMEOUT_MS");
  const routeMs = Number(routeMatch[1].replaceAll("_", ""));
  const webuiMs = Number(webuiMatch[1].replaceAll("_", ""));
  assert.ok(
    routeMs >= webuiMs,
    `GET /api/dsh-mail/email timeout (${routeMs}ms) must be >= WEBUI_TIMEOUT_MS (${webuiMs}ms)`,
  );
});

test("browser runtime probe timeout exceeds launch timeout with cold-start headroom (#48)", () => {
  const source = read("src/auth/browser-runtime.js");
  const launchMatch = /const LAUNCH_TIMEOUT_MS\s*=\s*([0-9_]+)/.exec(source);
  const probeMatch = /const PROBE_TIMEOUT_MS\s*=\s*([0-9_]+)/.exec(source);
  assert.ok(launchMatch && probeMatch, "browser-runtime.js must declare LAUNCH_TIMEOUT_MS and PROBE_TIMEOUT_MS");
  const launchMs = Number(launchMatch[1].replaceAll("_", ""));
  const probeMs = Number(probeMatch[1].replaceAll("_", ""));
  assert.ok(launchMs >= 20_000, `LAUNCH_TIMEOUT_MS (${launchMs}ms) must allow AV-scanned cold start (>=20000ms)`);
  assert.ok(probeMs > launchMs, `PROBE_TIMEOUT_MS (${probeMs}ms) must exceed LAUNCH_TIMEOUT_MS (${launchMs}ms)`);
});
