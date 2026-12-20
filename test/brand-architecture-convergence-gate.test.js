import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import test, { after } from "node:test";

// Zero-legacy gate for the Forge managed layer and the retired dsh-work surface.
const root = resolve(import.meta.dirname, "..");
const isolated = mkdtempSync(join(tmpdir(), "zymail-architecture-gate-"));
const previousHome = process.env.HOME;
const previousZymailHome = process.env.ZYMAIL_HOME;
process.env.HOME = isolated;
process.env.ZYMAIL_HOME = join(isolated, ".zymail");
after(() => {
  if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
  if (previousZymailHome === undefined) delete process.env.ZYMAIL_HOME; else process.env.ZYMAIL_HOME = previousZymailHome;
  rmSync(isolated, { recursive: true, force: true });
});

const BANNED_TERMS = [
  "dsh-work",
  "embed-dsh",
  "embed=dsh",
  "x-coremail-proxy-prefix",
  "x-coremail-proxy-token",
  "MANAGED_INSTALLATION_CONFLICT",
  "src/managed",
];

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

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") && entry.name !== ".github") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      yield* walk(path);
    } else if (entry.isFile() && TEXT_EXTENSIONS.has(entry.name.slice(entry.name.lastIndexOf(".")))) {
      yield path;
    }
  }
}

function scannedFiles() {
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

test("the Forge managed layer and its contracts are gone", () => {
  assert.equal(existsSync(join(root, "src/managed")), false);
  for (const file of [
    "config/com.zymail.webui.plist",
    "scripts/install-service.js",
    "src/cli/webui-service.js",
    "src/cli/webui-url.js",
    "src/webui/routes/install-setup-page.js",
    "test/webui-service-cli.test.js",
  ]) {
    assert.equal(existsSync(join(root, file)), false, `${file} must stay retired`);
  }
  for (const file of [
    "scripts/coremail-forge-release.js",
    "scripts/coremail-managed.js",
    "scripts/coremail-managed-profile.js",
    "src/install/shared-installation.js",
    "src/install/shared-release-install.js",
    "src/install/shared-service-handoff.js",
    "src/webui/routes/coremail-connections.js",
    "src/webui/routes/coremail-connection-page.js",
  ]) {
    assert.equal(existsSync(join(root, file)), false, file);
  }
  const contracts = readdirSync(join(root, "contracts"));
  assert.deepEqual(contracts.filter((name) => /^coremail-(forge|managed)-.*\.schema\.json$/.test(name)), []);
});

test("no dsh-work, embed-dsh, proxy or managed-layer references remain in active code and docs", () => {
  const violations = [];
  for (const path of scannedFiles()) {
    if (path === join(root, "test/brand-architecture-convergence-gate.test.js")) continue;
    // The gate script itself must spell out the terms it bans.
    if (path === join(root, "scripts/check-zero-legacy.js")) continue;
    const source = readFileSync(path, "utf8");
    for (const term of BANNED_TERMS) {
      if (source.includes(term)) violations.push(`${relative(root, path)}: ${term}`);
    }
  }
  assert.deepEqual(violations, []);
});

test("the only desktop holder is coremail-standalone and coordination state lives under ZYMAIL_HOME/run", () => {
  const handshake = readFileSync(join(root, "src/auth/runtime-handshake.js"), "utf8");
  assert.match(handshake, /VALID_SHELL_IDS = new Set\(\["coremail-standalone"\]\)/);
  const attach = readFileSync(join(root, "src/infrastructure/desktop-ipc/instance-lock.js"), "utf8");
  assert.match(attach, /join\(.*"run"\)/);
  const legacy = readFileSync(join(root, "src/install/legacy-systemd-takeover.js"), "utf8");
  assert.match(legacy, /coremail-installation-v1\.json/);
  const rust = readFileSync(join(root, "desktop/src-tauri/src/ipc_server.rs"), "utf8");
  assert.match(rust, /RUN_DIR_NAME: &str = "run"/);
});

test("P4-02 retired standalone-service installer paths stay gone", async () => {
  const { RETIRED_PATHS } = await import("../scripts/check-zero-legacy.js");
  const retired = [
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
  ];
  for (const path of retired) {
    assert.ok(RETIRED_PATHS.includes(path), `${path} must stay in RETIRED_PATHS`);
    assert.equal(existsSync(join(root, path)), false, `${path} must stay retired`);
  }
});

test("the zero-legacy static gate is a required CI fast task", async () => {
  const { checkZeroLegacy } = await import("../scripts/check-zero-legacy.js");
  const result = checkZeroLegacy();
  assert.deepEqual(result.violations, []);
  assert.equal(result.ok, true);
  const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
  assert.match(ci, /node scripts\/check-zero-legacy\.js/);
  const fast = readFileSync(join(root, "scripts/ci.js"), "utf8");
  assert.match(fast, /"scripts\/check-zero-legacy\.js"/);
});
