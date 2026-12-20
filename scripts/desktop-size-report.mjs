#!/usr/bin/env node
/**
 * Report the four measured desktop payload sizes required by the release gate:
 *
 *   - jsStaticPayloadBytes: staged JS/static payload, excluding node_modules
 *     and the bundled Node binary (budget: <= 15 MiB)
 *   - nodeModulesBytes: staged production node_modules
 *   - nodeBinaryBytes: bundled Node 24 runtime (binary plus copied dylibs)
 *   - compressedInstallerBytes: the compressed installer (DMG / NSIS EXE)
 *
 * The first three come from stage-desktop-sidecar.mjs's stage-manifest.json;
 * the compressed installer is measured from the built artifact itself. The
 * report is data only: it never creates or edits staged files.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

import { MAX_JS_PAYLOAD_BYTES } from "./stage-desktop-sidecar.mjs";

export const SIZE_REPORT_SCHEMA = "zymail-desktop-size-report-v1";

function fail(code, detail = "") {
  const error = new Error(detail ? `${code}: ${detail}` : code);
  error.code = code;
  return error;
}

function requireBytes(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw fail("SIZE_REPORT_INVALID", `${name} must be a byte count`);
  return value;
}

/**
 * @param {{ manifest: object, installerPath?: string | null }} input
 */
export function buildDesktopSizeReport({ manifest, installerPath = null } = {}) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw fail("SIZE_REPORT_INVALID", "stage manifest is missing");
  }
  const jsStaticPayloadBytes = requireBytes(manifest.payloadBytes, "payloadBytes");
  const nodeModulesBytes = requireBytes(manifest.nodeModulesBytes, "nodeModulesBytes");
  const nodeBinaryBytes = requireBytes(manifest.bundledNode?.bytes ?? 0, "bundledNode.bytes");
  if (jsStaticPayloadBytes > MAX_JS_PAYLOAD_BYTES) {
    throw fail(
      "DESKTOP_PAYLOAD_BUDGET_EXCEEDED",
      `staged JS payload is ${(jsStaticPayloadBytes / (1024 * 1024)).toFixed(2)} MiB (limit: 15.00 MiB)`,
    );
  }
  if (manifest.target === undefined || manifest.target === null) {
    throw fail("SIZE_REPORT_INVALID", "stage manifest must record its target");
  }

  let compressedInstaller = null;
  if (installerPath) {
    if (!existsSync(installerPath) || !statSync(installerPath).isFile()) {
      throw fail("INSTALLER_MISSING", installerPath);
    }
    compressedInstaller = {
      name: basename(installerPath),
      bytes: statSync(installerPath).size,
    };
  }

  return {
    schema: SIZE_REPORT_SCHEMA,
    target: manifest.target,
    jsStaticPayloadBytes,
    nodeModulesBytes,
    nodeBinaryBytes,
    compressedInstallerBytes: compressedInstaller ? compressedInstaller.bytes : null,
    compressedInstaller,
    budgetBytes: MAX_JS_PAYLOAD_BYTES,
    withinBudget: jsStaticPayloadBytes <= MAX_JS_PAYLOAD_BYTES,
    totalStagedBytes: jsStaticPayloadBytes + nodeModulesBytes + nodeBinaryBytes,
  };
}

export function formatSizeReportText(report) {
  const mib = (bytes) => `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  const installer = report.compressedInstallerBytes === null
    ? "not measured (no installer path supplied)"
    : `${mib(report.compressedInstallerBytes)} (${report.compressedInstaller?.name})`;
  return [
    `desktop size report (${report.target})`,
    `  JS/static payload: ${mib(report.jsStaticPayloadBytes)} (budget ${mib(report.budgetBytes)})`,
    `  node_modules:      ${mib(report.nodeModulesBytes)}`,
    `  Node binary:       ${mib(report.nodeBinaryBytes)}`,
    `  compressed installer: ${installer}`,
  ].join("\n");
}

function parseArgs(argv) {
  const options = { manifestPath: null, installerPath: null, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--stage-manifest") options.manifestPath = resolve(argv[++index]);
    else if (arg === "--installer") options.installerPath = resolve(argv[++index]);
    else if (arg === "--json") options.json = true;
    else throw fail("ARGUMENTS_INVALID", arg);
  }
  if (!options.manifestPath) throw fail("ARGUMENTS_INVALID", "--stage-manifest is required");
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!existsSync(options.manifestPath)) throw fail("STAGE_MANIFEST_MISSING", options.manifestPath);
  const manifest = JSON.parse(readFileSync(options.manifestPath, "utf8"));
  const report = buildDesktopSizeReport({ manifest, installerPath: options.installerPath });
  if (options.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else process.stdout.write(`${formatSizeReportText(report)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(`${error.code || "SIZE_REPORT_FAILED"}: ${error.message}\n`);
    process.exitCode = 1;
  }
}
