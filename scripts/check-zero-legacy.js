#!/usr/bin/env node
/**
 * Zero-legacy static gate for the new line.
 *
 * Fails closed when any retired Forge / standalone-WebUI-service artifact comes
 * back, or when an active code path or document still references its surface:
 *
 *   - src/managed/ must not exist
 *   - config/com.zymail.webui.plist must not exist
 *   - no embed-dsh (or the related proxy/managed-layer identifiers) in active
 *     code, workflows, contracts and non-historical docs
 *
 * Historical design/plan documents under docs/plans/ and docs/specs/design/
 * and CHANGELOG.md are exempt: they record why the surfaces were retired.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

export const BANNED_TERMS = Object.freeze([
  "dsh-work",
  "embed-dsh",
  "embed=dsh",
  "x-coremail-proxy-prefix",
  "x-coremail-proxy-token",
  "MANAGED_INSTALLATION_CONFLICT",
  "src/managed",
]);

export const RETIRED_PATHS = Object.freeze([
  "src/managed",
  "config/com.zymail.webui.plist",
  "scripts/install-service.js",
  "src/cli/webui-service.js",
  "src/cli/webui-url.js",
  "scripts/coremail-forge-release.js",
  "scripts/coremail-managed.js",
  "scripts/coremail-managed-profile.js",
  "src/install/shared-installation.js",
  "src/install/shared-release-install.js",
  "src/install/shared-service-handoff.js",
  "scripts/stage-node-mirror.js",
  "test/stage-node-mirror.test.js",
  // P4-02: retired standalone-service installer and online bootstrap assets.
  "install.sh",
  "setup.ps1",
  "src/install/service.js",
  "src/install/engine.js",
  "src/install/upgrade-service-recovery.js",
  "src/install/chromium-offline.js",
  "scripts/online-launcher.sh",
  "scripts/online-launcher.ps1",
  "scripts/online-launcher-inputs.js",
  "scripts/build-online-bootstrap.js",
  "scripts/build-online-release.js",
  // Scripts and modules that existed only to drive those retired entry points.
  "scripts/install.js",
  "scripts/build-chromium-offline.mjs",
  "scripts/release-private-offline.js",
  "scripts/release-private.js",
  "scripts/release-preflight.js",
  "scripts/verify-windows-scripts.mjs",
  "scripts/verify-upgrade-matrix.js",
  "scripts/run-upgrade-matrix-step.js",
  "scripts/upgrade-matrix-worker.js",
  "src/install/upgrade.js",
  "src/install/upgrade-coordinator.js",
  "src/install/upgrade-runtime.js",
  "src/install/upgrade-retention.js",
]);

const SCAN_ROOTS = [
  "src", "test", "scripts", "bin", "packages", "webui/src",
  "desktop/src-tauri/src", ".github", "config", "contracts", "skill",
];
const SCAN_TOP_FILES = ["package.json", "AGENTS.md", "README.md"];
const TEXT_EXTENSIONS = new Set([
  ".js", ".mjs", ".cjs", ".ts", ".tsx", ".json", ".md", ".yml", ".yaml",
  ".rs", ".toml", ".sh", ".ps1", ".html", ".css", ".txt",
]);
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "target", "build", ".worktrees"]);
const HISTORICAL = [/^docs\/plans\//, /^docs\/specs\/design\//, /^CHANGELOG\.md$/];
// The gate itself and its regression test must spell the banned terms out.
const SELF_FILES = new Set([
  "scripts/check-zero-legacy.js",
  "test/brand-architecture-convergence-gate.test.js",
]);

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") && entry.name !== ".github") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      yield* walk(path);
    } else if (entry.isFile()) {
      const dot = entry.name.lastIndexOf(".");
      const ext = dot >= 0 ? entry.name.slice(dot) : "";
      if (TEXT_EXTENSIONS.has(ext)) yield path;
    }
  }
}

export function scannedFiles(root = ROOT) {
  const files = [];
  for (const rootName of SCAN_ROOTS) {
    const absolute = join(root, rootName);
    if (existsSync(absolute)) files.push(...walk(absolute));
  }
  for (const name of SCAN_TOP_FILES) {
    if (existsSync(join(root, name))) files.push(join(root, name));
  }
  const docs = join(root, "docs");
  if (existsSync(docs)) {
    for (const path of walk(docs)) {
      const rel = relative(root, path).split("\\").join("/");
      if (HISTORICAL.some((pattern) => pattern.test(rel))) continue;
      files.push(path);
    }
  }
  return files;
}

export function checkZeroLegacy({ root = ROOT } = {}) {
  const violations = [];
  for (const retired of RETIRED_PATHS) {
    if (existsSync(join(root, retired))) violations.push(`retired path exists: ${retired}`);
  }
  for (const path of scannedFiles(root)) {
    const rel = relative(root, path).split("\\").join("/");
    if (SELF_FILES.has(rel)) continue;
    const source = readFileSync(path, "utf8");
    for (const term of BANNED_TERMS) {
      if (source.includes(term)) violations.push(`${rel}: banned term ${term}`);
    }
  }
  return { ok: violations.length === 0, violations };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const result = checkZeroLegacy();
  if (!result.ok) {
    for (const violation of result.violations) process.stderr.write(`zero-legacy gate: ${violation}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`zero-legacy gate: ok (no src/managed, no embed-dsh, no config/com.zymail.webui.plist)\n`);
  }
}
