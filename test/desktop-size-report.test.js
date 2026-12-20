import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { MAX_JS_PAYLOAD_BYTES } from "../scripts/stage-desktop-sidecar.mjs";
import {
  SIZE_REPORT_SCHEMA,
  buildDesktopSizeReport,
  formatSizeReportText,
} from "../scripts/desktop-size-report.mjs";

const MiB = 1024 * 1024;

test("desktop size report surfaces the four measured sizes and enforces the 15 MiB payload budget", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zymail-size-report-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const installer = join(dir, "Zy-Mail-aarch64.dmg");
  writeFileSync(installer, Buffer.alloc(4096, 1));
  const manifest = {
    schema_version: 1,
    target: "darwin-arm64",
    payloadBytes: 9 * MiB,
    nodeModulesBytes: 21 * MiB,
    bundledNode: { fileName: "node", version: "v24.11.0", bytes: 100 * MiB },
  };
  const report = buildDesktopSizeReport({ manifest, installerPath: installer });
  assert.equal(report.schema, SIZE_REPORT_SCHEMA);
  assert.equal(report.target, "darwin-arm64");
  assert.equal(report.jsStaticPayloadBytes, 9 * MiB);
  assert.equal(report.nodeModulesBytes, 21 * MiB);
  assert.equal(report.nodeBinaryBytes, 100 * MiB);
  assert.equal(report.compressedInstallerBytes, 4096);
  assert.equal(report.compressedInstaller.name, "Zy-Mail-aarch64.dmg");
  assert.equal(report.budgetBytes, MAX_JS_PAYLOAD_BYTES);
  assert.equal(report.withinBudget, true);
  assert.equal(report.totalStagedBytes, 130 * MiB);
  const text = formatSizeReportText(report);
  assert.match(text, /JS\/static payload: 9\.00 MiB/);
  assert.match(text, /node_modules:\s+21\.00 MiB/);
  assert.match(text, /Node binary:\s+100\.00 MiB/);
  assert.match(text, /compressed installer: 0\.00 MiB \(Zy-Mail-aarch64\.dmg\)/);

  // Without an installer path the fourth metric is explicitly unmeasured.
  const degraded = buildDesktopSizeReport({ manifest });
  assert.equal(degraded.compressedInstallerBytes, null);
  assert.match(formatSizeReportText(degraded), /not measured/);
});

test("desktop size report fails closed over budget or missing installer", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zymail-size-report-bad-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const over = {
    target: "darwin-arm64",
    payloadBytes: MAX_JS_PAYLOAD_BYTES + 1,
    nodeModulesBytes: 1,
    bundledNode: { bytes: 1 },
  };
  assert.throws(() => buildDesktopSizeReport({ manifest: over }), /DESKTOP_PAYLOAD_BUDGET_EXCEEDED/);
  const ok = { target: "win32-x64", payloadBytes: 1, nodeModulesBytes: 1, bundledNode: { bytes: 1 } };
  assert.throws(
    () => buildDesktopSizeReport({ manifest: ok, installerPath: join(dir, "missing.exe") }),
    /INSTALLER_MISSING/,
  );
  assert.throws(() => buildDesktopSizeReport({ manifest: null }), /SIZE_REPORT_INVALID/);
});
