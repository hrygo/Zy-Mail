import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";

import {
  detectProductRoot,
  findExecutableOnPath,
  findFallbackNodeExecutable,
  LaunchError,
  nodeContractViolation,
  NODE_UNAVAILABLE,
  PACKED_ROOT_SOURCES,
  readProductInfo,
  resolveBootstrapRoot,
  resolveProduct,
  satisfiesNodeRange,
  PRODUCT_NOT_FOUND,
  SETUP_INVALID,
  SETUP_REQUIRED,
} from "../src/launch.mjs";
import { normalizeHostConfig } from "../src/config.mjs";
import { createCliWrapperContent } from "../../../src/install/wrapper.js";

const PRODUCT_MANIFEST = JSON.stringify({ name: "zymail", version: "1.18.6" });

/**
 * A tiny read-only filesystem double. Paths are POSIX-shaped literals so the
 * assertions describe the decision, not this machine's layout.
 */
function fakeDeps({ files = [], dirs = [], contents = {}, executable = true } = {}) {
  const fileSet = new Set(files);
  const dirSet = new Set(dirs);
  return {
    isFile: (path) => fileSet.has(path),
    isDirectory: (path) => dirSet.has(path),
    isExecutable: () => executable,
    readFile: (path) => {
      if (!(path in contents)) throw new Error(`ENOENT: ${path}`);
      return contents[path];
    },
  };
}

const PRODUCT_FILES = ["/repo/bin/zy-mail.js"];
const PRODUCT_DIRS = ["/repo", "/repo/bin", "/repo/packages", "/repo/packages/dsh-mail", "/opt/node/bin"];

function productDeps(overrides = {}) {
  return fakeDeps({
    files: [...PRODUCT_FILES, "/opt/node/bin/node", ...(overrides.files ?? [])],
    dirs: [...PRODUCT_DIRS],
    contents: { "/repo/package.json": PRODUCT_MANIFEST, ...(overrides.contents ?? {}) },
    ...overrides,
  });
}

test("a directory is a product root when it is Zy-Mail and the CLI entry exists", () => {
  const deps = productDeps();
  const info = readProductInfo("/repo", deps);
  assert.equal(info.ok, true);
  assert.equal(info.version, "1.18.6");
  assert.equal(info.cliPath, "/repo/bin/zy-mail.js");
  // The MCP entry is not part of the product contract any more, so a root that
  // only has the CLI is a complete product rather than an incomplete one.
  assert.equal("mcpPath" in info, false);

  assert.equal(readProductInfo("/repo/packages", deps).ok, false);
  assert.equal(readProductInfo("/repo/packages", deps).code, SETUP_INVALID);

  const noCli = fakeDeps({
    files: ["/repo/bin/zy-mail-mcp.js"],
    dirs: ["/repo"],
    contents: { "/repo/package.json": PRODUCT_MANIFEST },
  });
  assert.equal(readProductInfo("/repo", noCli).ok, false);
  assert.match(readProductInfo("/repo", noCli).message, /CLI entry is missing/u);
});

test("a linked install finds the product among its ancestors", () => {
  const detected = detectProductRoot("/repo/packages/dsh-mail", productDeps());
  assert.equal(detected.root, "/repo");
  assert.equal(detected.info.version, "1.18.6");
});

test("a bundle shipped inside the Zy-Mail package finds the product root", () => {
  // The convention that makes configuration unnecessary: the bundle travels
  // inside the product package, so `<install>/node_modules/zymail` is an
  // ancestor of the bundle and is already a validated product root.
  const deps = fakeDeps({
    files: [
      "/home/u/.local/share/zy-mail/versions/1.18.7/node_modules/zymail/bin/zy-mail.js",
      "/home/u/.local/share/zy-mail/versions/1.18.7/node_modules/zymail/packages/dsh-mail/package.json",
    ],
    dirs: [
      "/home/u/.local/share/zy-mail/versions/1.18.7/node_modules/zymail",
      "/home/u/.local/share/zy-mail/versions/1.18.7/node_modules/zymail/bin",
      "/home/u/.local/share/zy-mail/versions/1.18.7/node_modules/zymail/packages",
      "/home/u/.local/share/zy-mail/versions/1.18.7/node_modules/zymail/packages/dsh-mail",
    ],
    contents: {
      "/home/u/.local/share/zy-mail/versions/1.18.7/node_modules/zymail/package.json": PRODUCT_MANIFEST,
    },
  });
  const detected = detectProductRoot(
    "/home/u/.local/share/zy-mail/versions/1.18.7/node_modules/zymail/packages/dsh-mail",
    deps,
  );
  assert.equal(detected.root, "/home/u/.local/share/zy-mail/versions/1.18.7/node_modules/zymail");
  assert.equal(detected.info.version, "1.18.6");
});

test("the product root carries the Node range the product declares", () => {
  const declared = readProductInfo("/repo", productDeps({
    contents: { "/repo/package.json": JSON.stringify({ name: "zymail", version: "1.18.6", engines: { node: ">=22.16.0" } }) },
  }));
  assert.equal(declared.nodeRange, ">=22.16.0");

  const silent = readProductInfo("/repo", productDeps());
  assert.equal(silent.nodeRange, null, "no engines field means no claim, not a verdict");
});

test("the Node the status reports is judged against that range", () => {
  assert.equal(satisfiesNodeRange("22.16.0", ">=22.16.0"), true);
  assert.equal(satisfiesNodeRange("22.15.9", ">=22.16.0"), false);
  assert.equal(satisfiesNodeRange("23.0.0", "^22.16.0"), false, "a caret range has an upper bound");
  assert.equal(satisfiesNodeRange("22.17.0", "~22.16.0"), false, "a tilde range pins the minor");
  assert.equal(satisfiesNodeRange("22.17.0", null), null, "an absent range yields no verdict");
  assert.equal(satisfiesNodeRange(null, ">=22.16.0"), null);
});

test("a packed install has no ancestor product root", () => {
  const deps = fakeDeps({
    files: ["/profile/node_modules/dsh-mail/src/index.mjs"],
    dirs: ["/profile", "/profile/node_modules", "/profile/node_modules/dsh-mail", "/profile/node_modules/dsh-mail/src"],
    contents: { "/profile/package.json": JSON.stringify({ name: "profile" }) },
  });
  assert.equal(detectProductRoot("/profile/node_modules/dsh-mail", deps), null);
});

test("PATH lookup returns the first executable candidate", () => {
  const deps = fakeDeps({
    files: ["/a/node", "/b/node"],
    dirs: ["/a", "/b"],
  });
  assert.equal(findExecutableOnPath("node", { PATH: "/missing:/a:/b" }, "linux", deps), "/a/node");
  assert.equal(findExecutableOnPath("node", { PATH: "" }, "linux", deps), null);
  assert.equal(findExecutableOnPath("node", {}, "linux", deps), null);
});

test("resolution answers where and which Node, and hands out no start command", () => {
  const config = normalizeHostConfig({ nodePath: "/opt/node/bin/node" });
  const resolved = resolveProduct({
    config,
    packageDirectory: "/repo/packages/dsh-mail",
    env: {},
    platform: "linux",
    deps: productDeps(),
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.rootSource, "package");
  assert.equal(resolved.nodeSource, "config");
  assert.equal(resolved.executable, "/opt/node/bin/node");
  assert.deepEqual(resolved.product, {
    root: "/repo",
    version: "1.18.6",
    cliPath: "/repo/bin/zy-mail.js",
    nodeRange: null,
  });
  // A resolved host starts no process: the CLI is invoked per command, so there
  // is no argv, cwd or environment to hand anyone.
  assert.equal("spec" in resolved, false);
});

test("an explicitly configured but unusable root fails closed instead of falling back", () => {
  const config = normalizeHostConfig({ zyMailRoot: "/not-zy-mail", nodePath: "/opt/node/bin/node" });
  const resolved = resolveProduct({
    config,
    packageDirectory: "/repo/packages/dsh-mail",
    platform: "linux",
    deps: productDeps(),
  });
  assert.equal(resolved.ok, false);
  assert.equal(resolved.code, SETUP_INVALID);
  assert.match(resolved.message, /zyMailRoot/u);
});

test("no detected product, no dependency and no configured root is PRODUCT_NOT_FOUND", () => {
  const config = normalizeHostConfig({});
  const resolved = resolveProduct({
    config,
    packageDirectory: "/nowhere/dsh-mail",
    platform: "linux",
    deps: fakeDeps({ dirs: ["/nowhere"], files: [] }),
  });
  assert.equal(resolved.ok, false);
  assert.equal(resolved.code, PRODUCT_NOT_FOUND);
  assert.deepEqual(resolved.hints, ["ZYMAIL_ROOT"]);
});

test("a configured node that is not executable is refused", () => {
  const config = normalizeHostConfig({ nodePath: "/opt/node/bin/node" });
  const resolved = resolveProduct({
    config,
    packageDirectory: "/repo/packages/dsh-mail",
    platform: "linux",
    deps: productDeps({ executable: false }),
  });
  assert.equal(resolved.ok, false);
  assert.equal(resolved.code, SETUP_INVALID);
  assert.deepEqual(resolved.hints, ["ZYMAIL_NODE"]);
});

test("node is discovered on PATH when it is not configured", () => {
  const config = normalizeHostConfig({});
  const resolved = resolveProduct({
    config,
    packageDirectory: "/repo/packages/dsh-mail",
    env: { PATH: "/opt/node/bin" },
    platform: "linux",
    deps: productDeps(),
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.nodeSource, "path");
  assert.equal(resolved.executable, "/opt/node/bin/node");
});

test("LaunchError carries a stable code", () => {
  const error = new LaunchError("nope", SETUP_REQUIRED);
  assert.equal(error.code, SETUP_REQUIRED);
  assert.equal(error.message, "nope");
});

function dependencyDeps({ version = "1.19.0", engines = ">=22.16.0", skill = true } = {}) {
  return fakeDeps({
    files: [
      "/opt/zymail/bin/zy-mail.js",
      "/opt/node/bin/node",
    ],
    dirs: ["/opt/zymail", "/opt/zymail/bin", ...(skill ? ["/opt/zymail/skill"] : []), "/opt/dsh-mail", "/opt/node/bin"],
    contents: {
      "/opt/zymail/package.json": JSON.stringify({ name: "zymail", version, engines: { node: engines } }),
    },
  });
}

function dependencyRequire() {
  return {
    resolve(id) {
      if (id === "zymail/package.json") return "/opt/zymail/package.json";
      throw new Error(`not found: ${id}`);
    },
  };
}

test("resolveDependencyRoot finds zymail through the package dependency", async () => {
  const { resolveDependencyRoot } = await import("../src/launch.mjs");
  const result = resolveDependencyRoot({
    packageDirectory: "/opt/dsh-mail",
    createRequire: () => dependencyRequire(),
    deps: dependencyDeps(),
  });
  assert.equal(result.ok, true);
  assert.equal(result.root, "/opt/zymail");
  assert.equal(result.info.version, "1.19.0");
});

test("resolveDependencyRoot reports PRODUCT_NOT_FOUND and rejects incomplete dependencies", async () => {
  const { resolveDependencyRoot } = await import("../src/launch.mjs");
  const missing = resolveDependencyRoot({
    packageDirectory: "/opt/dsh-mail",
    createRequire: () => ({ resolve() { throw new Error("not found"); } }),
    deps: dependencyDeps(),
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "PRODUCT_NOT_FOUND");

  const incomplete = resolveDependencyRoot({
    packageDirectory: "/opt/dsh-mail",
    createRequire: () => dependencyRequire(),
    deps: dependencyDeps({ skill: false }),
  });
  assert.equal(incomplete.ok, false);
  assert.equal(incomplete.code, SETUP_INVALID);
});

test("resolveLaunch finds zymail through the package dependency", () => {
  const config = normalizeHostConfig({});
  const resolved = resolveProduct({
    config,
    packageDirectory: "/opt/dsh-mail",
    expectedVersion: "1.19.0",
    nodeVersion: "22.17.0",
    env: { PATH: "/opt/node/bin" },
    platform: "linux",
    createRequire: () => dependencyRequire(),
    deps: dependencyDeps(),
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.rootSource, "dependency");
  assert.equal(resolved.product.root, "/opt/zymail");
  assert.equal(resolved.product.version, "1.19.0");
});

test("dependency version mismatch fails closed", () => {
  const config = normalizeHostConfig({});
  const resolved = resolveProduct({
    config,
    packageDirectory: "/opt/dsh-mail",
    expectedVersion: "1.19.0",
    nodeVersion: "22.17.0",
    env: { PATH: "/opt/node/bin" },
    platform: "linux",
    createRequire: () => dependencyRequire(),
    deps: dependencyDeps({ version: "1.18.6" }),
  });
  assert.equal(resolved.ok, false);
  assert.equal(resolved.code, "VERSION_MISMATCH");
  assert.equal(resolved.product_version, "1.18.6");
  assert.equal(resolved.expected_version, "1.19.0");
});

test("the product engines range is checked against the resolved Node", () => {
  const config = normalizeHostConfig({});
  const resolved = resolveProduct({
    config,
    packageDirectory: "/opt/dsh-mail",
    expectedVersion: "1.19.0",
    nodeVersion: "22.15.0",
    env: { PATH: "/opt/node/bin" },
    platform: "linux",
    createRequire: () => dependencyRequire(),
    deps: dependencyDeps(),
  });
  assert.equal(resolved.ok, false);
  assert.equal(resolved.code, "NODE_VERSION");
});

test("the DSH host's Node version is not mistaken for the configured CLI executable", () => {
  const config = normalizeHostConfig({});
  const resolved = resolveProduct({
    config,
    packageDirectory: "/opt/dsh-mail",
    expectedVersion: "1.19.0",
    env: { PATH: "/opt/node/bin" },
    platform: "linux",
    createRequire: () => dependencyRequire(),
    deps: dependencyDeps({ engines: ">=999.0.0" }),
  });
  assert.equal(resolved.ok, true, "the child Node version is determined by the runtime probe, not Electron's Node");
});

test("cordis.patch.yml enables dsh-mail by default (DEC-1)", () => {
  const patch = readFileSync(new URL("../cordis.patch.yml", import.meta.url), "utf8");
  assert.match(patch, /- id: dsh-mail\s*\n\s*name: \.\/src\/index\.mjs\s*\n\s*config: \{\}\s*\n\s*disabled: false/u);
  assert.doesNotMatch(patch, /disabled:\s*true/u);
});

test("zero-config GUI fallback resolves the standard installed runtime and wrapper Node when PATH is empty", () => {
  const config = normalizeHostConfig({});
  const deps = fakeDeps({
    files: [
      "/home/alice/.local/share/zy-mail/current/node_modules/zymail/bin/zy-mail.js",
      "/home/alice/.local/bin/zy-mail",
      "/opt/homebrew/bin/node",
    ],
    dirs: [
      "/home/alice/.local/share/zy-mail/current/node_modules/zymail",
      "/home/alice/.local/share/zy-mail/current/node_modules/zymail/bin",
      "/home/alice/.local/share/zy-mail/current/node_modules/zymail/skill",
    ],
    contents: {
      "/home/alice/.local/share/zy-mail/current/node_modules/zymail/package.json": JSON.stringify({
        name: "zymail",
        version: "1.19.0",
        engines: { node: ">=22.16.0" },
      }),
      "/home/alice/.local/bin/zy-mail": [
        "#!/bin/sh",
        'ZYMAIL_NODE="/opt/homebrew/bin/node"',
        'ZYMAIL_ENTRY="/home/alice/.local/share/zy-mail/current/node_modules/zymail/bin/zy-mail.js"',
        'exec "$ZYMAIL_NODE" "$ZYMAIL_ENTRY" "$@"',
      ].join("\n"),
    },
  });
  const resolved = resolveProduct({
    config,
    packageDirectory: "/profile/node_modules/dsh-mail",
    expectedVersion: "1.19.0",
    nodeVersion: "22.20.0",
    env: { HOME: "/home/alice", PATH: "" },
    platform: "darwin",
    createRequire: () => ({ resolve() { throw new Error("not found"); } }),
    deps,
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.rootSource, "installed");
  assert.equal(resolved.nodeSource, "wrapper");
  assert.equal(resolved.executable, "/opt/homebrew/bin/node");
  assert.equal(resolved.product.root, "/home/alice/.local/share/zy-mail/current/node_modules/zymail");
});

test("GUI Node discovery parses actual generated Unix wrappers and quoted paths without executing them", () => {
  for (const platform of ["darwin", "linux"]) {
    const home = "/tmp/zy-mail test home-fixture";
    const nodePath = `${home}/node user's dir/bin/node`;
    const wrapper = `${home}/.local/bin/zy-mail`;
    const content = createCliWrapperContent({ paths: { currentLink: `${home}/runtime` }, nodePath, platform });
    const deps = fakeDeps({ files: [nodePath], contents: { [wrapper]: content } });
    assert.deepEqual(findFallbackNodeExecutable({ env: { HOME: home, PATH: "" }, platform, deps }),
      { executable: nodePath, source: "wrapper" });
  }
});

test("GUI Node discovery parses the real generated Windows wrapper", () => {
  const home = "C:\\Users\\Fixture User";
  const appData = `${home}\\AppData\\Roaming`;
  const wrapper = `${appData}\\npm\\zy-mail.cmd`;
  const nodePath = "C:\\Program Files\\nodejs\\node.exe";
  const content = createCliWrapperContent({ paths: { currentLink: `${home}\\app\\current` }, nodePath, platform: "win32" });
  const deps = fakeDeps({ files: [nodePath], contents: { [wrapper]: content } });
  assert.deepEqual(findFallbackNodeExecutable({ env: { USERPROFILE: home, APPDATA: appData, PATH: "" }, platform: "win32", deps }),
    { executable: nodePath, source: "wrapper" });
});

test("wrapper discovery rejects dynamic expressions even if their literal path exists", () => {
  const home = "/tmp/zymail-wrapper-test-fixture";
  const wrapper = `${home}/.local/bin/zy-mail`;
  for (const value of ["/tmp/$HOME/node", "/tmp/$(whoami)/node", "/tmp/`whoami`/node"]) {
    const deps = fakeDeps({ files: [value], contents: { [wrapper]: `ZYMAIL_NODE="${value}"\n` } });
    assert.equal(findFallbackNodeExecutable({ env: { HOME: home, PATH: "" }, platform: "linux", deps }), null);
  }
  const safeNode = `${home}/node $literal`;
  const escaped = fakeDeps({ files: [safeNode], contents: { [wrapper]: `ZYMAIL_NODE="${home}/node \\$literal"\n` } });
  assert.equal(findFallbackNodeExecutable({ env: { HOME: home, PATH: "" }, platform: "linux", deps: escaped })?.executable, safeNode);
  const notExecutable = fakeDeps({ files: [safeNode], executable: false, contents: { [wrapper]: `ZYMAIL_NODE='${safeNode}'\n` } });
  assert.equal(findFallbackNodeExecutable({ env: { HOME: home, PATH: "" }, platform: "linux", deps: notExecutable }), null);
  const winHome = "C:\\Users\\Fixture";
  const winWrapper = `${winHome}\\AppData\\Roaming\\npm\\zy-mail.cmd`;
  const dynamicNode = "C:\\%USERPROFILE%\\node.exe";
  const windows = fakeDeps({ files: [dynamicNode], contents: { [winWrapper]: `@echo off\r\n"${dynamicNode}" "C:\\ZyMail\\bin\\zy-mail.js" %*\r\n` } });
  assert.equal(findFallbackNodeExecutable({ env: { USERPROFILE: winHome, PATH: "" }, platform: "win32", deps: windows }), null);
});

// DEC-3: only the packed/marketplace track requires a host-injected Node.
test("node contract rejects a packed install that fell back to a PATH Node", () => {
  for (const rootSource of ["dependency", "installed"]) {
    for (const nodeSource of ["path", "wrapper", "standard_path"]) {
      const resolved = { ok: true, rootSource, nodeSource, product: {}, executable: "/usr/bin/node" };
      assert.equal(nodeContractViolation(resolved), NODE_UNAVAILABLE);
    }
  }
});

test("node contract accepts the host-injected Node on a packed install", () => {
  assert.equal(nodeContractViolation({ ok: true, rootSource: "dependency", nodeSource: "config" }), null);
  assert.equal(nodeContractViolation({ ok: true, rootSource: "installed", nodeSource: "config" }), null);
});

test("node contract leaves Track B and linked development installs untouched", () => {
  for (const [rootSource, nodeSource] of [["config", "path"], ["config", "config"], ["package", "path"], ["package", "wrapper"]]) {
    assert.equal(nodeContractViolation({ ok: true, rootSource, nodeSource }), null);
  }
  assert.equal(nodeContractViolation({ ok: false, code: SETUP_REQUIRED }), null);
});

const HOST_RUNTIME_ROOT = "/opt/dsh-home/dsh-runtimes/dsh-primary-runtime";
const HOST_RUNTIME_MANIFEST = JSON.stringify({
  desktopVersion: "0.2.2-rc.3",
  payloadDigest: "a".repeat(64),
  node: "24.21.0",
});

function packedDeps({ withHostRuntime = true, executable = true } = {}) {
  const files = ["/opt/zymail/bin/zy-mail.js", "/opt/node/bin/node"];
  const contents = {
    "/opt/zymail/package.json": JSON.stringify({ name: "zymail", version: "1.19.0", engines: { node: ">=22.16.0" } }),
  };
  if (withHostRuntime) {
    files.push(`${HOST_RUNTIME_ROOT}/dependencies/node/bin/node`);
    contents[`${HOST_RUNTIME_ROOT}/runtime.json`] = HOST_RUNTIME_MANIFEST;
  }
  return fakeDeps({
    files,
    dirs: ["/opt/zymail", "/opt/zymail/bin", "/opt/zymail/skill", "/opt/dsh-mail", "/opt/node/bin"],
    contents,
    executable,
  });
}

function packedResolve({ config = normalizeHostConfig({}), ...overrides } = {}) {
  return resolveProduct({
    config,
    packageDirectory: "/opt/dsh-mail",
    expectedVersion: "1.19.0",
    nodeVersion: "22.17.0",
    env: { PATH: "/opt/node/bin", DSH_HOME: "/opt/dsh-home" },
    platform: "linux",
    resourcesPath: null,
    execPath: "/opt/other/bin/node",
    createRequire: () => dependencyRequire(),
    deps: packedDeps(),
    ...overrides,
  });
}

test("a packed install without nodePath uses the host's own managed Node", () => {
  const resolved = packedResolve();
  assert.equal(resolved.ok, true, resolved.message);
  assert.equal(resolved.rootSource, "dependency");
  assert.equal(resolved.nodeSource, "host-runtime");
  assert.equal(resolved.executable, `${HOST_RUNTIME_ROOT}/dependencies/node/bin/node`);
  assert.equal(nodeContractViolation(resolved), null);
});

test("an explicit nodePath still wins over host-owned Node discovery", () => {
  const resolved = packedResolve({ config: normalizeHostConfig({ nodePath: "/opt/node/bin/node" }) });
  assert.equal(resolved.ok, true, resolved.message);
  assert.equal(resolved.nodeSource, "config");
  assert.equal(resolved.executable, "/opt/node/bin/node");
});

test("without a host runtime the packed track still falls back to PATH and fails the contract", () => {
  const resolved = packedResolve({ deps: packedDeps({ withHostRuntime: false }) });
  assert.equal(resolved.ok, true, resolved.message);
  assert.equal(resolved.nodeSource, "path");
  assert.equal(nodeContractViolation(resolved), NODE_UNAVAILABLE);
});

test("host-owned Node discovery never rewrites Track B resolution", () => {
  const resolved = packedResolve({ config: normalizeHostConfig({ zyMailRoot: "/opt/zymail" }) });
  assert.equal(resolved.ok, true, resolved.message);
  assert.equal(resolved.rootSource, "config");
  assert.equal(resolved.nodeSource, "path");
  assert.equal(resolved.executable, "/opt/node/bin/node");
});

const BOOTSTRAP_ROOT = "/opt/dsh-mail/bootstrap/node_modules/zymail";

function bootstrapDeps({ skill = true, version = "1.19.0", installedVersion = null } = {}) {
  const dirs = [
    "/opt", "/opt/dsh-mail", "/opt/dsh-mail/bootstrap",
    "/opt/dsh-mail/bootstrap/node_modules", BOOTSTRAP_ROOT, `${BOOTSTRAP_ROOT}/bin`,
  ];
  if (skill) dirs.push(`${BOOTSTRAP_ROOT}/skill`);
  const installed = "/home/isolated/.local/share/zy-mail/current/node_modules/zymail";
  const installedFiles = installedVersion ? [`${installed}/package.json`, `${installed}/bin/zy-mail.js`] : [];
  return fakeDeps({
    files: [`${BOOTSTRAP_ROOT}/package.json`, `${BOOTSTRAP_ROOT}/bin/zy-mail.js`, "/opt/node/bin/node", ...installedFiles],
    dirs: installedVersion ? [...dirs, installed, `${installed}/skill`] : dirs,
    contents: {
      [`${BOOTSTRAP_ROOT}/package.json`]: JSON.stringify({ name: "zymail", version }),
      ...(installedVersion ? { [`${installed}/package.json`]: JSON.stringify({ name: "zymail", version: installedVersion }) } : {}),
    },
  });
}

function bootstrapResolve(overrides = {}) {
  return resolveProduct({
    config: normalizeHostConfig({ nodePath: "/opt/node/bin/node" }),
    packageDirectory: "/opt/dsh-mail",
    expectedVersion: "1.19.0",
    platform: "linux",
    env: { HOME: "/home/isolated", PATH: "/opt/node/bin", XDG_DATA_HOME: "" },
    deps: bootstrapDeps(),
    ...overrides,
  });
}

test("resolveBootstrapRoot accepts only a complete bundled product tree", () => {
  const found = resolveBootstrapRoot({ packageDirectory: "/opt/dsh-mail", deps: bootstrapDeps() });
  assert.equal(found?.ok, true);
  assert.equal(found.root, BOOTSTRAP_ROOT);
  assert.equal(resolveBootstrapRoot({ packageDirectory: "/opt/dsh-mail", deps: bootstrapDeps({ skill: false }) }), null);
  assert.equal(resolveBootstrapRoot({ packageDirectory: "", deps: bootstrapDeps() }), null);
});

test("a clean marketplace machine resolves its first CLI from the bundled bootstrap tree", () => {
  const resolved = bootstrapResolve();
  assert.equal(resolved.ok, true, resolved.message);
  assert.equal(resolved.rootSource, "bootstrap");
  assert.equal(resolved.product.root, BOOTSTRAP_ROOT);
  assert.equal(resolved.product.cliPath, `${BOOTSTRAP_ROOT}/bin/zy-mail.js`);
  assert.equal(resolved.nodeSource, "config");
  assert.equal(PACKED_ROOT_SOURCES.has(resolved.rootSource), true);
});

test("an incomplete bootstrap tree never masks PRODUCT_NOT_FOUND", () => {
  const resolved = bootstrapResolve({ deps: bootstrapDeps({ skill: false }) });
  assert.equal(resolved.ok, false);
  assert.equal(resolved.code, PRODUCT_NOT_FOUND);
});

test("a version-locked bootstrap tree cannot serve a different plugin version", () => {
  const resolved = bootstrapResolve({ deps: bootstrapDeps({ version: "1.18.0" }) });
  assert.equal(resolved.ok, false);
  assert.equal(resolved.code, "VERSION_MISMATCH");
  assert.equal(resolved.product_version, "1.18.0");
  assert.equal(resolved.expected_version, "1.19.0");
});

test("only the isolated login path can select the same-version bundle over an installed runtime", () => {
  const deps = bootstrapDeps({ installedVersion: "1.19.0" });
  assert.equal(bootstrapResolve({ deps }).rootSource, "installed");
  assert.equal(bootstrapResolve({ deps, preferBootstrapForLogin: true }).rootSource, "bootstrap");
  const mismatch = bootstrapResolve({ deps: bootstrapDeps({ installedVersion: "1.18.0" }), preferBootstrapForLogin: true });
  assert.equal(mismatch.code, "VERSION_MISMATCH");
});

test("the bootstrap root is subject to the same host-Node contract as other packed roots", () => {
  assert.equal(nodeContractViolation({ ok: true, rootSource: "bootstrap", nodeSource: "host-runtime" }), null);
  assert.equal(nodeContractViolation({ ok: true, rootSource: "bootstrap", nodeSource: "config" }), null);
  assert.equal(nodeContractViolation({ ok: true, rootSource: "bootstrap", nodeSource: "path" }), NODE_UNAVAILABLE);
});

test("packaged upgrade can resolve its exact candidate over the standard active root only", () => {
  const installed = "/home/isolated/.local/share/zy-mail/current/node_modules/zymail";
  const active = "/home/isolated/.local/share/zy-mail/versions/1.18.0/node_modules/zymail";
  const deps = { ...bootstrapDeps({ installedVersion: "1.18.0" }),
    realpath: (path) => path === installed ? active : path };
  const config = normalizeHostConfig({ zyMailRoot: installed, nodePath: "/opt/node/bin/node" });
  const createRequire = () => ({ resolve: () => `${BOOTSTRAP_ROOT}/package.json` });
  assert.equal(bootstrapResolve({ config, deps, createRequire }).code, "VERSION_MISMATCH");
  for (const updateSource of ["bootstrap", "dependency"]) {
    const selected = bootstrapResolve({ config, deps, createRequire, updateSource });
    assert.equal(selected.ok, true, selected.message);
    assert.equal(selected.rootSource, updateSource);
    assert.equal(selected.product.version, "1.19.0");
    const custom = normalizeHostConfig({ zyMailRoot: "/custom/product", nodePath: "/opt/node/bin/node" });
    assert.equal(bootstrapResolve({ config: custom, deps, createRequire, updateSource }).code, "SETUP_INVALID");
  }
});
