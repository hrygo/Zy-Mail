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

test("dsh-mail state route timeout budget covers the longest status and setup probe (#43)", () => {
  const routes = read("packages/dsh-mail/src/email-routes.mjs");
  const status = read("packages/dsh-mail/src/status.mjs");
  const setup = read("packages/dsh-mail/src/setup.mjs");
  const routeMatch = /AbortSignal\.timeout\(([0-9_]+)\)/.exec(routes);
  const versionMatch = /const VERSION_TIMEOUT_MS\s*=\s*([0-9_]+)/.exec(status);
  const sessionMatch = /const SESSION_TIMEOUT_MS\s*=\s*([0-9_]+)/.exec(status);
  const doctorMatch = /const DOCTOR_TIMEOUT_MS\s*=\s*([0-9_]+)/.exec(setup);
  const queryMatch = /const QUERY_TIMEOUT_MS\s*=\s*([0-9_]+)/.exec(setup);
  assert.ok(routeMatch, "email-routes.mjs must declare an AbortSignal.timeout budget");
  assert.ok(versionMatch, "status.mjs must declare VERSION_TIMEOUT_MS");
  assert.ok(sessionMatch, "status.mjs must declare SESSION_TIMEOUT_MS");
  assert.ok(doctorMatch, "setup.mjs must declare DOCTOR_TIMEOUT_MS");
  assert.ok(queryMatch, "setup.mjs must declare QUERY_TIMEOUT_MS");
  const toMs = (match) => Number(match[1].replaceAll("_", ""));
  const routeMs = toMs(routeMatch);
  const probeMs = Math.max(toMs(versionMatch), toMs(sessionMatch), toMs(doctorMatch), toMs(queryMatch));
  assert.ok(
    routeMs >= probeMs,
    `GET /api/dsh-mail/email timeout (${routeMs}ms) must be >= the longest probe budget (${probeMs}ms)`,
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
