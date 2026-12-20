#!/usr/bin/env node
/**
 * Local Desktop Packaging Toolkit for Zy-Mail (`coremail-standalone`, Tauri 2).
 *
 * Subcommands:
 *   doctor [--json]             Check all local packaging prerequisites and print fix commands.
 *   stage  [--no-bundle-node]   Build WebUI + stage zero-Playwright sidecar (+ Node binary).
 *   check                       Run stage + JS checks + `cargo clippy` + `cargo test`.
 *   build  [--debug] [--no-bundle] [--bundles <list>]
 *                               Stage sidecar and build local macOS (.app/.dmg) or Windows (.exe).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyBrand } from "./apply-brand.mjs";
import { inspectMachoNonSystemDeps, resolveDefaultBundleNodeBinary, stageDesktopSidecar } from "./stage-desktop-sidecar.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TAURI_DIR = resolve(ROOT, "desktop/src-tauri");
const STAGED_SIDECAR_DIR = resolve(TAURI_DIR, "staged-sidecar");
export const BRAND_OUT_DIR = resolve(ROOT, "desktop/.cache/brand");

export function buildToolchainEnv(baseEnv = process.env) {
  const sep = process.platform === "win32" ? ";" : ":";
  const extraPaths =
    process.platform === "win32"
      ? [join(homedir(), ".cargo", "bin")]
      : [join(homedir(), ".cargo", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  const existing = baseEnv.PATH || "";
  const merged = [...extraPaths.filter((p) => !existing.split(sep).includes(p)), existing]
    .filter(Boolean)
    .join(sep);
  return { ...baseEnv, PATH: merged };
}

function probeCommand(cmd, args = ["--version"], env = buildToolchainEnv()) {
  const res = spawnSync(cmd, args, { env, encoding: "utf8" });
  if (res.error || res.status !== 0) {
    return { ok: false, version: null, detail: res.error?.message || (res.stderr || "").trim() || "not found" };
  }
  const line = (res.stdout || res.stderr || "").trim().split(/\r?\n/)[0] || "ok";
  return { ok: true, version: line, detail: null };
}

function parseSemver(text) {
  const m = String(text || "").match(/(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

export function runDesktopDoctor({ rootDir = ROOT, env = buildToolchainEnv() } = {}) {
  const checks = [];
  const remediation = [];

  // 1. Node & npm
  const nodeProbe = probeCommand("node", ["--version"], env);
  const nodeVer = parseSemver(nodeProbe.version);
  const nodeOk = nodeProbe.ok && Boolean(nodeVer && nodeVer.major >= 20);
  checks.push({
    id: "node",
    label: "Node.js (>= 20, recommended 24 LTS)",
    required: true,
    ok: nodeOk,
    version: nodeProbe.version,
  });
  if (!nodeOk) {
    remediation.push("Install Node.js 24 LTS: brew install node@24");
  }

  const npmProbe = probeCommand("npm", ["--version"], env);
  checks.push({
    id: "npm",
    label: "npm",
    required: true,
    ok: npmProbe.ok,
    version: npmProbe.version,
  });

  // 2. Rust toolchain (rustc >= 1.80 + cargo)
  const rustcProbe = probeCommand("rustc", ["--version"], env);
  const rustVer = parseSemver(rustcProbe.version);
  const rustOk = rustcProbe.ok && Boolean(rustVer && (rustVer.major > 1 || rustVer.minor >= 80));
  checks.push({
    id: "rustc",
    label: "Rust compiler (rustc >= 1.80)",
    required: true,
    ok: rustOk,
    version: rustcProbe.version,
  });

  const cargoProbe = probeCommand("cargo", ["--version"], env);
  checks.push({
    id: "cargo",
    label: "Cargo package manager",
    required: true,
    ok: cargoProbe.ok,
    version: cargoProbe.version,
  });

  if (!rustOk || !cargoProbe.ok) {
    remediation.push(
      process.platform === "darwin"
        ? "Install Rust toolchain: bash scripts/setup-desktop-toolchain.sh  (or: brew install rustup && rustup-init -y)"
        : "Install Rust toolchain: https://rustup.rs",
    );
  }

  // 3. Tauri CLI (cargo tauri OR npx @tauri-apps/cli)
  const cargoTauri = cargoProbe.ok ? probeCommand("cargo", ["tauri", "--version"], env) : { ok: false, version: null };
  checks.push({
    id: "tauri_cli",
    label: "Tauri CLI v2 (`cargo tauri`)",
    required: true,
    ok: cargoTauri.ok,
    version: cargoTauri.version,
  });
  if (!cargoTauri.ok) {
    remediation.push('Install Tauri CLI v2: cargo install tauri-cli --version "^2" --locked');
  }

  // 4. Platform native build tools
  if (process.platform === "darwin") {
    const xcodeProbe = probeCommand("xcode-select", ["-p"], env);
    checks.push({
      id: "xcode_clt",
      label: "Xcode Command Line Tools",
      required: true,
      ok: xcodeProbe.ok,
      version: xcodeProbe.version,
    });
    if (!xcodeProbe.ok) {
      remediation.push("Install Xcode CLT: xcode-select --install");
    }

    for (const [id, cmd, label] of [
      ["clang", "clang", "Apple clang"],
      ["hdiutil", "hdiutil", "macOS DMG builder (hdiutil)"],
      ["codesign", "codesign", "macOS codesign"],
    ]) {
      const args = id === "clang" ? ["--version"] : id === "hdiutil" ? ["help"] : ["-h"];
      const res = spawnSync("which", [cmd], { env, encoding: "utf8" });
      const ok = res.status === 0;
      const ver = ok && id === "clang" ? probeCommand("clang", ["--version"], env).version : ok ? res.stdout.trim() : null;
      checks.push({ id, label, required: true, ok, version: ver });
    }

    const signingId = (env.APPLE_SIGNING_IDENTITY || "").trim();
    checks.push({
      id: "apple_signing",
      label: "Apple Developer ID signing identity (optional for local dev)",
      required: false,
      ok: Boolean(signingId),
      version: signingId || "unset (local ad-hoc / unsigned build)",
    });
  }

  // 4b. Portable standalone Node 24 LTS binary for release DMG/NSIS
  const bundleNodeCandidate = resolveDefaultBundleNodeBinary(rootDir);
  const nonSysDeps = inspectMachoNonSystemDeps(bundleNodeCandidate);
  const portableNodeOk = existsSync(bundleNodeCandidate) && nonSysDeps.length === 0;
  checks.push({
    id: "portable_node",
    label: "Portable standalone Node 24 LTS binary (zero Homebrew dylibs)",
    required: false,
    ok: portableNodeOk,
    version: portableNodeOk
      ? bundleNodeCandidate
      : `using local Node (${nonSysDeps.length} non-system dylibs; run setup-desktop-toolchain.sh for release DMG)`,
  });

  // 5. Workspace build & staged sidecar readiness
  const webuiDistBuilt = existsSync(resolve(rootDir, "webui/dist/index.html"));
  checks.push({
    id: "webui_dist",
    label: "WebUI production bundle (webui/dist/index.html)",
    required: false,
    ok: webuiDistBuilt,
    version: webuiDistBuilt ? "ready" : "not built (run `npm run desktop:stage`)",
  });

  const sidecarStaged = existsSync(resolve(rootDir, "desktop/src-tauri/staged-sidecar/stage-manifest.json"));
  const nodeName = process.platform === "win32" ? "node.exe" : "node";
  const sidecarNodeBundled = existsSync(resolve(rootDir, "desktop/src-tauri/staged-sidecar", nodeName));
  checks.push({
    id: "staged_sidecar",
    label: "Zero-Playwright staged sidecar + bundled Node",
    required: false,
    ok: sidecarStaged && sidecarNodeBundled,
    version: sidecarStaged && sidecarNodeBundled ? "ready" : "not staged (run `npm run desktop:stage`)",
  });

  const readyToBuild = checks.filter((c) => c.required).every((c) => c.ok);
  return {
    platform: process.platform,
    arch: process.arch,
    readyToBuild,
    checks,
    remediation,
  };
}

function printDoctorReport(report) {
  console.log(`\nZy-Mail Local Desktop Packaging Doctor (${report.platform}-${report.arch})`);
  for (const c of report.checks) {
    const icon = c.ok ? "✔" : c.required ? "✖" : "•";
    const ver = c.version ? ` — ${c.version}` : "";
    console.log(`  ${icon} ${c.label}${ver}`);
  }
  if (report.readyToBuild) {
    console.log("\nStatus: READY for local desktop build (`npm run desktop:build`).");
  } else {
    console.log("\nStatus: MISSING REQUIRED TOOLS. Run:");
    for (const cmd of report.remediation) {
      console.log(`  - ${cmd}`);
    }
  }
}

function runCommandOrThrow(cmd, args, { cwd = ROOT, env = buildToolchainEnv() } = {}) {
  const res = spawnSync(cmd, args, { cwd, env, stdio: "inherit" });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(" ")}`);
  }
}

export function assertViteBinaryReady(rootDir = ROOT) {
  const viteBin = join(
    rootDir,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "vite.cmd" : "vite",
  );
  if (!existsSync(viteBin)) {
    throw new Error(
      `Missing local Vite binary at ${viteBin}. ` +
        `Run "npm ci" in this workspace, or if this is a git worktree, symlink node_modules from the primary clone (e.g. ln -sfn <main-repo>/node_modules ${join(rootDir, "node_modules")}).`,
    );
  }
  return viteBin;
}

function runStage({ bundleNode = true, target = `${process.platform}-${process.arch}` } = {}) {
  const env = buildToolchainEnv();
  assertViteBinaryReady(ROOT);

  console.log("==> Generating build-time brand artifacts...");
  const brand = applyBrand({ outDir: BRAND_OUT_DIR });
  console.log(`✔ Brand artifacts OK: ${brand.brand.displayName} (${brand.outDir})`);
  const webuiEnv = { ...env, ZYMAIL_BRAND_VITE_DEFINE: brand.files.viteDefine };

  console.log("==> Building WebUI production bundle...");
  runCommandOrThrow("npm", ["run", "webui:build"], { cwd: ROOT, env: webuiEnv });

  console.log(`==> Staging zero-Playwright desktop sidecar (bundleNode=${bundleNode})...`);
  const manifest = stageDesktopSidecar({
    rootDir: ROOT,
    outDir: STAGED_SIDECAR_DIR,
    target,
    assertBudget: true,
    bundleNode,
    brandPluginDir: brand.files.pluginDir,
  });
  const jsMb = (manifest.payloadBytes / (1024 * 1024)).toFixed(2);
  const nodeMb = manifest.bundledNode ? (manifest.bundledNode.bytes / (1024 * 1024)).toFixed(2) : "0.00";
  console.log(`✔ Staged sidecar OK: JS=${jsMb} MB (<= 15 MB), Node=${nodeMb} MB (${manifest.bundledNode?.version || "not bundled"})`);
  return { manifest, brand };
}

function listBuiltArtifacts(debug = false) {
  const profile = debug ? "debug" : "release";
  const bundleDir = resolve(TAURI_DIR, "target", profile, "bundle");
  const found = [];
  if (!existsSync(bundleDir)) return found;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.endsWith(".app")) {
          found.push({ path: full, kind: "app" });
        } else {
          walk(full);
        }
      } else if (/\.(?:dmg|exe|msi|pkg)$/i.test(entry.name)) {
        found.push({ path: full, kind: "installer", bytes: statSync(full).size });
      }
    }
  };
  walk(bundleDir);
  return found;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [subcmd = "doctor", ...rest] = process.argv.slice(2);
  const env = buildToolchainEnv();

  if (subcmd === "doctor") {
    const report = runDesktopDoctor({ rootDir: ROOT, env });
    if (rest.includes("--json")) {
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    } else {
      printDoctorReport(report);
    }
    process.exit(report.readyToBuild ? 0 : 1);
  }

  if (subcmd === "stage") {
    const bundleNode = !rest.includes("--no-bundle-node");
    const targetIdx = rest.indexOf("--target");
    const target = targetIdx >= 0 ? rest[targetIdx + 1] : `${process.platform}-${process.arch}`;
    runStage({ bundleNode, target });
    process.exit(0);
  }

  if (subcmd === "check") {
    const staged = runStage({ bundleNode: true });
    const cargoEnv = { ...env, ZYMAIL_BRAND_RS: staged.brand.files.rustConstants };
    runCommandOrThrow("npm", ["run", "check:imports"], { cwd: ROOT, env });
    runCommandOrThrow("npm", ["run", "typecheck"], { cwd: ROOT, env });
    const report = runDesktopDoctor({ rootDir: ROOT, env });
    if (!report.checks.find((c) => c.id === "cargo")?.ok) {
      printDoctorReport(report);
      process.exit(1);
    }
    runCommandOrThrow("cargo", ["clippy", "--all-targets", "--", "-D", "warnings"], { cwd: TAURI_DIR, env: cargoEnv });
    runCommandOrThrow("cargo", ["test"], { cwd: TAURI_DIR, env: cargoEnv });
    console.log("✔ All desktop JS + Rust checks passed.");
    process.exit(0);
  }

  if (subcmd === "build") {
    const report = runDesktopDoctor({ rootDir: ROOT, env });
    if (!report.readyToBuild) {
      printDoctorReport(report);
      process.exit(1);
    }
    const staged = runStage({ bundleNode: true });
    const debug = rest.includes("--debug");
    const noBundle = rest.includes("--no-bundle");
    const bundlesIdx = rest.indexOf("--bundles");
    // Merge the generated brand overlay (productName, window titles, bundle
    // metadata) and compile the matching Rust brand constants.
    const tauriArgs = ["tauri", "build", "--config", staged.brand.files.tauriOverlay];
    const cargoEnv = { ...env, ZYMAIL_BRAND_RS: staged.brand.files.rustConstants };
    if (debug) tauriArgs.push("--debug");
    if (noBundle) {
      tauriArgs.push("--no-bundle");
    } else if (bundlesIdx >= 0 && rest[bundlesIdx + 1]) {
      tauriArgs.push("--bundles", rest[bundlesIdx + 1]);
    } else if (process.platform === "darwin") {
      tauriArgs.push("--bundles", "dmg,app");
    }

    runCommandOrThrow("cargo", tauriArgs, { cwd: TAURI_DIR, env: cargoEnv });
    const artifacts = listBuiltArtifacts(debug);
    if (artifacts.length > 0) {
      console.log("\n✔ Local desktop build artifacts:");
      for (const a of artifacts) {
        const sizeNote = a.bytes ? ` (${(a.bytes / (1024 * 1024)).toFixed(2)} MB)` : "";
        console.log(`  - ${a.path}${sizeNote}`);
      }
    }
    process.exit(0);
  }

  console.error(`Unknown subcommand: ${subcmd}. Expected: doctor | stage | check | build`);
  process.exit(2);
}
