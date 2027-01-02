#!/usr/bin/env node
/**
 * Stages the unified zero-Playwright Zy-Mail desktop runtime payload for the
 * `coremail-standalone` Tauri 2 native desktop shell.
 *
 * Gates enforced:
 * 1. Static import audit: zero top-level ESM static imports of `playwright-core` in `src/`.
 * 2. Zero-Playwright closure: `playwright-core` and browser binaries are stripped from staged payload.
 * 3. Stripped cold-boot smoke: staged `src/webui/server.js` imports cleanly with `ZYMAIL_DISABLE_PLAYWRIGHT=1`.
 * 4. Payload size budget: uncompressed JS + static payload (excluding Node binary) <= 15 MB.
 * 5. Optional `--bundle-node` / `--node-bin <path>`: copies Node runtime into `<outDir>/node[.exe]`,
 *    audits macOS Mach-O portability (`otool -L`), copies sibling `@rpath/libnode.*.dylib` in local dev
 *    mode (or fails fast under `--strict-standalone-node`), and runs cold-boot smoke with the staged binary.
 */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const MAX_JS_PAYLOAD_BYTES = 15 * 1024 * 1024; // 15 MB uncompressed (excluding Node binary)
const STATIC_PLAYWRIGHT_IMPORT_RE = /^\s*import\s+[^'"]*?\s+from\s+["']playwright-core(?:\/[^"']*)?["']/m;

const STAGE_COPY_DIRS = ["bin", "src", "contracts", "packages/dsh-mail", "skill", "templates", "schemas", "scripts/pipeline"];
const STAGE_OPTIONAL_DIRS = ["webui/dist"];
const STAGE_OPTIONAL_CONFIG_FILES = [
  "config/user.example.toml",
  "config/brand.public.json",
  "config/brand.schema.json",
  "config/update-channel.json",
  "config/update-channel-ca.pem",
];
const STAGE_COPY_FILES = ["package.json"];
const STAGE_HELPER_FILES = [
  "scripts/check-node.js",
  "scripts/install-skill.js",
  "scripts/validate-skill.js",
  "scripts/sensitive-name-list.js",
];
const DSH_PACKAGE_EXCLUDED_ROOTS = new Set(["test", "tests", "node_modules", "bootstrap", "offline"]);
const PLAYWRIGHT_PKG_RE = /^(?:@playwright\/|playwright(?:-|$))/i;
const TRIM_EXT_RE = /\.(?:map|d\.ts|d\.mts|d\.cts|md|markdown|ts)$/i;
const TRIM_DIR_SEGMENTS = new Set(["test", "tests", "__tests__", "docs", "example", "examples", "bench", "benchmark"]);

export function stageProductionNodeModules(rootDir, outDir) {
  const pkgPath = resolve(rootDir, "package.json");
  const rootNm = resolve(rootDir, "node_modules");
  if (!existsSync(pkgPath) || !existsSync(rootNm)) {
    return { packages: 0, bytes: 0 };
  }
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const queue = [];
  const requiredNames = new Set();
  const visited = new Set();
  const visitedRequired = new Map();
  const scannedDirs = new Map();
  const enqueue = (name, required) => {
    if (!name || PLAYWRIGHT_PKG_RE.test(name)) return;
    if (required) requiredNames.add(name);
    const prevRequired = visitedRequired.get(name);
    if (prevRequired === true || (prevRequired === false && !required)) return;
    queue.push({ name, required });
  };

  const scanPackageDir = (pkgDir, isRequired) => {
    let canonicalPkgDir;
    try {
      canonicalPkgDir = realpathSync(pkgDir);
    } catch {
      canonicalPkgDir = resolve(pkgDir);
    }
    const prevScanned = scannedDirs.get(canonicalPkgDir);
    if (prevScanned === true || (prevScanned === false && !isRequired)) return;
    scannedDirs.set(canonicalPkgDir, isRequired);

    const subPkgPath = join(pkgDir, "package.json");
    if (!existsSync(subPkgPath)) return;
    let subPkg;
    try {
      subPkg = JSON.parse(readFileSync(subPkgPath, "utf8"));
    } catch {
      // ignore malformed optional sub-package manifests
      return;
    }

    const resolveDep = (dep, depRequired) => {
      if (!dep || PLAYWRIGHT_PKG_RE.test(dep)) return;
      let cursor = pkgDir;
      let nestedDir = null;
      while (cursor !== rootNm && cursor.startsWith(rootNm)) {
        const candidate = join(cursor, "node_modules", dep);
        if (existsSync(candidate)) {
          nestedDir = candidate;
          break;
        }
        const parent = dirname(cursor);
        if (parent === cursor) break;
        cursor = parent;
      }
      if (nestedDir) {
        scanPackageDir(nestedDir, depRequired);
      } else {
        enqueue(dep, depRequired);
      }
    };

    const requiredPeers = Object.keys(subPkg.peerDependencies || {}).filter(
      (dep) => subPkg.peerDependenciesMeta?.[dep]?.optional !== true,
    );
    for (const dep of [
      ...Object.keys(subPkg.dependencies || {}),
      ...requiredPeers,
    ]) {
      resolveDep(dep, isRequired);
    }
    for (const dep of Object.keys(subPkg.optionalDependencies || {})) {
      resolveDep(dep, false);
    }
  };

  for (const name of Object.keys(pkg.dependencies || {})) {
    enqueue(name, true);
  }
  for (const name of Object.keys(pkg.optionalDependencies || {})) {
    enqueue(name, false);
  }

  while (queue.length > 0) {
    const item = queue.shift();
    const name = item?.name;
    if (!name || PLAYWRIGHT_PKG_RE.test(name)) continue;
    const isRequired = Boolean(item.required || requiredNames.has(name));
    const prevRequired = visitedRequired.get(name);
    if (prevRequired === true || (prevRequired === false && !isRequired)) continue;
    const srcDir = join(rootNm, name);
    if (!existsSync(srcDir)) {
      if (isRequired) {
        throw new Error(`MISSING_REQUIRED_NODE_MODULE: ${name}`);
      }
      continue;
    }
    visited.add(name);
    visitedRequired.set(name, isRequired);
    scanPackageDir(srcDir, isRequired);
  }

  const outNm = join(outDir, "node_modules");
  mkdirSync(outNm, { recursive: true });
  for (const name of visited) {
    const srcDir = join(rootNm, name);
    const dstDir = join(outNm, name);
    mkdirSync(dirname(dstDir), { recursive: true });
    cpSync(srcDir, dstDir, {
      recursive: true,
      dereference: true,
      filter: (src) => {
        const rel = relative(srcDir, src);
        if (!rel) return true;
        const parts = rel.split(/[/\\]/);
        for (const seg of parts) {
          const lowerSeg = seg.toLowerCase();
          if (
            lowerSeg === ".bin"
            || lowerSeg === "@playwright"
            || TRIM_DIR_SEGMENTS.has(lowerSeg)
            || PLAYWRIGHT_PKG_RE.test(seg)
          ) {
            return false;
          }
        }
        let st;
        try {
          st = statSync(src);
        } catch {
          return false;
        }
        if (st.isFile() && TRIM_EXT_RE.test(rel)) {
          return false;
        }
        return true;
      },
    });
  }

  return {
    packages: visited.size,
    bytes: directorySizeBytes(outNm),
  };
}

export function auditNoStaticPlaywrightImports(rootDir = ROOT) {
  const violations = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".git") continue;
        walk(full);
      } else if (/\.(?:js|mjs|cjs)$/i.test(entry.name)) {
        const text = readFileSync(full, "utf8");
        if (STATIC_PLAYWRIGHT_IMPORT_RE.test(text)) {
          violations.push(relative(rootDir, full));
        }
      }
    }
  };
  const srcDir = join(rootDir, "src");
  if (existsSync(srcDir)) walk(srcDir);
  return violations;
}

export function directorySizeBytes(dir, { excludeNames = new Set() } = {}) {
  let total = 0;
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (current === dir && excludeNames.has(entry.name)) continue;
      const full = join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) total += statSync(full).size;
    }
  };
  if (existsSync(dir)) walk(dir);
  return total;
}

export function stripPlaywrightFromDir(stageDir) {
  const removed = [];
  const candidates = [
    join(stageDir, "node_modules", "@playwright"),
    join(stageDir, "node_modules", "playwright-core"),
    join(stageDir, "node_modules", "playwright"),
    join(stageDir, "node_modules", ".bin", "playwright-core"),
    join(stageDir, "node_modules", ".bin", "playwright"),
  ];
  for (const target of candidates) {
    if (existsSync(target)) {
      rmSync(target, { recursive: true, force: true });
      removed.push(relative(stageDir, target));
    }
  }
  return removed;
}

export function inspectMachoNonSystemDeps(binaryPath) {
  if (process.platform !== "darwin") return [];
  try {
    const out = execFileSync("otool", ["-L", binaryPath], { encoding: "utf8" });
    const lines = out.split(/\r?\n/).slice(1);
    const nonSystem = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const dep = trimmed.split(/\s+/)[0];
      if (!dep) continue;
      if (dep.startsWith("/usr/lib/") || dep.startsWith("/System/Library/")) continue;
      nonSystem.push(dep);
    }
    return nonSystem;
  } catch {
    return [];
  }
}

export function resolveDefaultBundleNodeBinary(rootDir = ROOT, target = `${process.platform}-${process.arch}`) {
  const envOverride = (process.env.ZYMAIL_BUNDLE_NODE_BIN || "").trim();
  if (envOverride && existsSync(envOverride)) {
    return envOverride;
  }
  const nodeName = target.startsWith("win32") ? "node.exe" : "node";
  const cached = resolve(rootDir, "desktop/.cache/node", target, "bin", nodeName);
  if (existsSync(cached)) {
    return cached;
  }
  return process.execPath;
}

export function runStrippedColdBootSmoke(stageDir, nodePath = process.execPath) {
  const absStageDir = resolve(stageDir);
  const probe = `
    import { pathToFileURL } from "node:url";
    const guard = await import(pathToFileURL(process.argv[1]).href);
    const surface = await import(pathToFileURL(process.argv[2]).href);
    const checkNode = await import(pathToFileURL(process.argv[3]).href);
    const acp = await import(pathToFileURL(process.argv[4]).href);
    const validateSkill = await import(pathToFileURL(process.argv[5]).href);
    const sensitiveNames = await import(pathToFileURL(process.argv[6]).href);
    if (typeof checkNode.classify !== "function") throw new Error("scripts/check-node.js missing classify()");
    if (typeof acp.probeAcpHandshake !== "function") throw new Error("acp-driver.js missing probeAcpHandshake()");
    if (typeof validateSkill.validatePublishedArtifact !== "function") throw new Error("scripts/validate-skill.js missing validatePublishedArtifact()");
    if (typeof sensitiveNames.loadDeniedNames !== "function") throw new Error("scripts/sensitive-name-list.js missing loadDeniedNames()");
    if (!guard.isPlaywrightDisabled()) throw new Error("ZYMAIL_DISABLE_PLAYWRIGHT not active");
    const res = surface.resolveRuntimeSurface({ handshake: { shellId: "coremail-standalone" } });
    if (res.surface !== "standalone-desktop") throw new Error("Unexpected surface: " + res.surface);
    console.log(JSON.stringify({ ok: true, surface: res.surface, playwrightDisabled: res.playwrightDisabled, acpDriverLoaded: true, helpersLoaded: true }));
  `;
  const guardPath = join(absStageDir, "src/auth/desktop-browser-guard.js");
  const surfacePath = join(absStageDir, "src/webui/routes/runtime-surface.js");
  const checkNodePath = join(absStageDir, "scripts/check-node.js");
  const acpDriverPath = join(absStageDir, "src/adapters/sidecar/services/agent-runtime/acp-driver.js");
  const validateSkillPath = join(absStageDir, "scripts/validate-skill.js");
  const sensitiveNamesPath = join(absStageDir, "scripts/sensitive-name-list.js");
  const output = execFileSync(
    nodePath,
    [
      "--input-type=module",
      "-e",
      probe,
      guardPath,
      surfacePath,
      checkNodePath,
      acpDriverPath,
      validateSkillPath,
      sensitiveNamesPath,
    ],
    {
      cwd: absStageDir,
      encoding: "utf8",
      env: { ...process.env, ZYMAIL_DISABLE_PLAYWRIGHT: "1" },
    },
  );
  return JSON.parse(output.trim());
}

export function stageDesktopSidecar({
  rootDir = ROOT,
  outDir = resolve(ROOT, "desktop/src-tauri/staged-sidecar"),
  target = `${process.platform}-${process.arch}`,
  assertBudget = true,
  bundleNode = false,
  strictStandaloneNode = false,
  nodeBinaryPath = null,
  dryRun = false,
  brandPluginDir = null,
} = {}) {
  const violations = auditNoStaticPlaywrightImports(rootDir);
  if (violations.length > 0) {
    throw new Error(`STATIC_PLAYWRIGHT_IMPORT_FOUND: ${violations.join(", ")}`);
  }

  if (dryRun) {
    return { ok: true, dryRun: true, target, violations: [], bundleNode };
  }

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  for (const rel of STAGE_COPY_DIRS) {
    const src = resolve(rootDir, rel);
    if (!existsSync(src)) throw new Error(`MISSING_REQUIRED_STAGE_DIR: ${rel}`);
    const packageRoot = rel === "packages/dsh-mail" ? src : null;
    const templateRoot = rel === "templates" ? src : null;
    cpSync(src, resolve(outDir, rel), {
      recursive: true,
      filter: (p) => {
        if (packageRoot) {
          const packageRelative = relative(packageRoot, p);
          if (!packageRelative) return true;
          return !DSH_PACKAGE_EXCLUDED_ROOTS.has(packageRelative.split(/[/\\]/u)[0]);
        }
        if (templateRoot) {
          const templateRelative = relative(templateRoot, p);
          if (!templateRelative) return true;
          const normalized = templateRelative.replace(/\\/gu, "/");
          const name = basename(p);
          if (name === ".DS_Store" || name.startsWith("._")) return false;
          if (normalized === "email/signature.html") return false;
        }
        return true;
      },
    });
  }
  for (const rel of STAGE_OPTIONAL_DIRS) {
    const src = resolve(rootDir, rel);
    if (existsSync(src)) {
      cpSync(src, resolve(outDir, rel), { recursive: true });
    }
  }
  for (const rel of STAGE_OPTIONAL_CONFIG_FILES) {
    const src = resolve(rootDir, rel);
    if (existsSync(src)) {
      const dst = resolve(outDir, rel);
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(src, dst);
    }
  }
  // Optional apply-brand staging copy: overlay the rebranded plugin locale
  // strings (display name only) onto the staged dsh-mail payload.
  if (brandPluginDir) {
    const localeSrc = resolve(brandPluginDir, "locale");
    const localeDst = resolve(outDir, "packages/dsh-mail/locale");
    if (!existsSync(localeSrc)) {
      throw new Error(`MISSING_BRAND_PLUGIN_DIR: ${brandPluginDir}`);
    }
    for (const entry of readdirSync(localeSrc)) {
      if (!entry.endsWith(".json")) continue;
      cpSync(resolve(localeSrc, entry), resolve(localeDst, entry), { force: true });
    }
  }
  for (const rel of STAGE_COPY_FILES) {
    const src = resolve(rootDir, rel);
    if (existsSync(src)) {
      const pkg = JSON.parse(readFileSync(src, "utf8"));
      if (pkg.dependencies?.["playwright-core"]) {
        delete pkg.dependencies["playwright-core"];
      }
      if (pkg.optionalDependencies?.["playwright-core"]) {
        delete pkg.optionalDependencies["playwright-core"];
      }
      writeFileSync(resolve(outDir, rel), JSON.stringify(pkg, null, 2) + "\n", "utf8");
    }
  }

  for (const rel of STAGE_HELPER_FILES) {
    const src = resolve(rootDir, rel);
    if (existsSync(src)) {
      const dst = resolve(outDir, rel);
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(src, dst);
    }
  }

  const stripped = stripPlaywrightFromDir(outDir);
  const payloadBytes = directorySizeBytes(outDir);
  if (assertBudget && payloadBytes > MAX_JS_PAYLOAD_BYTES) {
    throw new Error(
      `DESKTOP_PAYLOAD_BUDGET_EXCEEDED: staged JS payload is ${(payloadBytes / (1024 * 1024)).toFixed(2)} MB (limit: 15.00 MB)`,
    );
  }

  const prodModules = stageProductionNodeModules(rootDir, outDir);
  const nodeModulesBytes = prodModules.bytes;
  if (existsSync(join(outDir, "node_modules", "playwright-core"))) {
    throw new Error("PLAYWRIGHT_FOUND_IN_STAGED_NODE_MODULES");
  }

  let bundledNode = null;
  let smokeNodePath = process.execPath;
  if (bundleNode) {
    const resolvedSrc = nodeBinaryPath || resolveDefaultBundleNodeBinary(rootDir, target);
    if (!existsSync(resolvedSrc)) {
      throw new Error(`MISSING_NODE_BINARY: ${resolvedSrc}`);
    }
    const realSrc = realpathSync(resolvedSrc);
    const nonSystemDeps = inspectMachoNonSystemDeps(realSrc);
    const portable = nonSystemDeps.length === 0;
    if (strictStandaloneNode && !portable) {
      throw new Error(
        `NODE_NOT_STANDALONE_PORTABLE: ${realSrc} links ${nonSystemDeps.length} non-system dylib(s) (e.g. ${nonSystemDeps[0]}). Run 'bash scripts/setup-desktop-toolchain.sh' to cache official standalone Node 24 LTS.`,
      );
    }

    const isWinTarget = target.startsWith("win32") || process.platform === "win32";
    const destName = isWinTarget ? "node.exe" : "node";
    const destNodePath = resolve(outDir, destName);
    copyFileSync(realSrc, destNodePath);
    if (!isWinTarget) {
      chmodSync(destNodePath, 0o755);
    }

    let extraLibBytes = 0;
    const copiedRpathLibs = [];
    if (process.platform === "darwin" && !portable) {
      const srcLibDir = resolve(dirname(realSrc), "..", "lib");
      for (const dep of nonSystemDeps) {
        if (dep.startsWith("@rpath/")) {
          const libName = basename(dep);
          const candidate = resolve(srcLibDir, libName);
          if (existsSync(candidate)) {
            const destLib = resolve(outDir, libName);
            copyFileSync(realpathSync(candidate), destLib);
            chmodSync(destLib, 0o755);
            extraLibBytes += statSync(destLib).size;
            copiedRpathLibs.push(libName);
          }
        }
      }
    }

    const nodeVersion = execFileSync(destNodePath, ["--version"], { encoding: "utf8" }).trim();
    bundledNode = {
      fileName: destName,
      version: nodeVersion,
      bytes: statSync(destNodePath).size + extraLibBytes,
      portable,
      nonSystemDepsCount: nonSystemDeps.length,
      copiedRpathLibs,
    };
    smokeNodePath = destNodePath;
  }

  const smoke = runStrippedColdBootSmoke(outDir, smokeNodePath);
  const manifest = {
    schema_version: 1,
    target,
    stagedAt: new Date().toISOString(),
    playwrightStripped: true,
    strippedEntries: stripped,
    payloadBytes,
    nodeModulesBytes,
    nodeModulesPackages: prodModules.packages,
    budgetBytes: MAX_JS_PAYLOAD_BYTES,
    ...(bundledNode
      ? {
          bundledNode,
          totalStagedBytes: payloadBytes + nodeModulesBytes + bundledNode.bytes,
        }
      : {
          totalStagedBytes: payloadBytes + nodeModulesBytes,
        }),
    smoke,
    brandPluginApplied: Boolean(brandPluginDir),
  };
  writeFileSync(resolve(outDir, "stage-manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  return manifest;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const targetIdx = args.indexOf("--target");
  const outIdx = args.indexOf("--out-dir");
  const nodeBinIdx = args.indexOf("--node-bin");
  const target = targetIdx >= 0 ? args[targetIdx + 1] : `${process.platform}-${process.arch}`;
  const outDir = outIdx >= 0 ? resolve(args[outIdx + 1]) : resolve(ROOT, "desktop/src-tauri/staged-sidecar");
  const assertBudget = args.includes("--assert-budget") || !args.includes("--no-budget");
  const bundleNode = args.includes("--bundle-node") || nodeBinIdx >= 0;
  const strictStandaloneNode = args.includes("--strict-standalone-node");
  const nodeBinaryPath = nodeBinIdx >= 0 ? resolve(args[nodeBinIdx + 1]) : null;
  const dryRun = args.includes("--dry-run");
  const brandPluginIdx = args.indexOf("--brand-plugin-dir");
  const brandPluginDir = brandPluginIdx >= 0 ? resolve(args[brandPluginIdx + 1]) : null;
  const result = stageDesktopSidecar({
    target,
    outDir,
    assertBudget,
    bundleNode,
    strictStandaloneNode,
    nodeBinaryPath,
    dryRun,
    brandPluginDir,
  });
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}
