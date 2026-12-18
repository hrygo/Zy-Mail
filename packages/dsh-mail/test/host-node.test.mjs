import test from "node:test";
import assert from "node:assert/strict";

import { findHostNode, hostNodeCandidates, HOST_NODE_SOURCE } from "../src/host-node.mjs";
import { nodeContractViolation, NODE_UNAVAILABLE } from "../src/launch.mjs";

const DIGEST = "a".repeat(64);
const MANIFEST = JSON.stringify({
  desktopVersion: "0.2.2-rc.3",
  platform: "darwin",
  arch: "arm64",
  payloadDigest: DIGEST,
  node: "24.21.0",
});

const BASE = {
  env: {
    DSH_HOME: "/iso/.dsh",
    HOME: "/home/u",
    DSH_PRIMARY_RUNTIME: "/app/Resources/runtime/primary-runtime",
  },
  platform: "darwin",
  resourcesPath: "/app/Resources",
  execPath: "/app/MacOS/DeepSeek Harness",
};

const ROOT_HOME = "/iso/.dsh/dsh-runtimes/dsh-primary-runtime";
const ROOT_DEFAULT = "/home/u/.dsh/dsh-runtimes/dsh-primary-runtime";
const ROOT_APP = "/app/Resources/runtime/primary-runtime";
const NODE_SUFFIX = "dependencies/node/bin/node";

/** Read-only filesystem double for the managed runtime tree. */
function hostDeps({ roots = [], manifest = MANIFEST, executable = true, nodeSuffix = NODE_SUFFIX } = {}) {
  const files = new Set();
  const contents = {};
  for (const root of roots) {
    contents[`${root}/runtime.json`] = typeof manifest === "function" ? manifest(root) : manifest;
    files.add(`${root}/${nodeSuffix}`);
  }
  return {
    isFile: (path) => files.has(path) || Object.hasOwn(contents, path),
    isDirectory: () => false,
    isExecutable: () => executable,
    readFile: (path) => {
      if (!Object.hasOwn(contents, path)) throw new Error(`ENOENT: ${path}`);
      return contents[path];
    },
  };
}

test("hostNodeCandidates prefers DSH_HOME, then the default home, then the bundled runtime", () => {
  const list = hostNodeCandidates(BASE);
  const paths = list.map((entry) => entry.executable);
  assert.equal(paths[0], `${ROOT_HOME}/${NODE_SUFFIX}`);
  assert.equal(paths[1], `${ROOT_DEFAULT}/${NODE_SUFFIX}`);
  assert.equal(paths[2], `${ROOT_APP}/${NODE_SUFFIX}`);
  // DSH_PRIMARY_RUNTIME, resourcesPath and the macOS execPath layout all point
  // at the same tree; a candidate is never probed twice.
  assert.equal(new Set(paths).size, paths.length);
  assert.ok(paths.every((path) => path.endsWith("/dependencies/node/bin/node")));
});

test("the DSH Electron executable is never a candidate", () => {
  const withElectron = hostNodeCandidates({
    ...BASE,
    env: { ...BASE.env, DSH_NODE_EXECUTABLE: "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" },
  });
  assert.ok(withElectron.every((entry) => !entry.executable.includes("/MacOS/DeepSeek Harness")));
  assert.ok(withElectron.every((entry) => !entry.executable.endsWith("Harness")));
});

test("findHostNode selects the first managed runtime and reports its source", () => {
  const found = findHostNode({ ...BASE, deps: hostDeps({ roots: [ROOT_HOME, ROOT_DEFAULT, ROOT_APP] }) });
  assert.equal(found.source, HOST_NODE_SOURCE);
  assert.equal(found.executable, `${ROOT_HOME}/${NODE_SUFFIX}`);
  assert.equal(found.runtimeRoot, ROOT_HOME);
});

test("a missing Node binary falls through to the next host-owned tree", () => {
  const deps = hostDeps({ roots: [ROOT_DEFAULT, ROOT_APP] });
  const found = findHostNode({ ...BASE, deps });
  assert.equal(found.runtimeRoot, ROOT_DEFAULT);
});

test("the bundled App runtime is enough for an isolated DSH_HOME with no runtime tree", () => {
  const deps = hostDeps({ roots: [ROOT_APP] });
  const found = findHostNode({ ...BASE, deps });
  assert.equal(found.runtimeRoot, ROOT_APP);
  assert.equal(found.executable, `${ROOT_APP}/${NODE_SUFFIX}`);
});

test("a directory without the host runtime.json manifest is not evidence of a host Node", () => {
  const deps = hostDeps({ roots: [ROOT_HOME] });
  const original = deps.readFile;
  deps.readFile = (path) => (path.endsWith("runtime.json") ? (() => { throw new Error("ENOENT"); })() : original(path));
  assert.equal(findHostNode({ ...BASE, deps }), null);
});

test("a forged or incomplete runtime manifest is rejected", () => {
  for (const manifest of [
    JSON.stringify({ desktopVersion: "0.2.2-rc.3", node: "24.21.0" }),
    JSON.stringify({ desktopVersion: "0.2.2-rc.3", payloadDigest: "not-a-digest", node: "24.21.0" }),
    JSON.stringify({ desktopVersion: "", payloadDigest: DIGEST, node: "24.21.0" }),
    JSON.stringify({ desktopVersion: "0.2.2-rc.3", payloadDigest: DIGEST, node: "nightly" }),
    "not json",
  ]) {
    assert.equal(findHostNode({ ...BASE, deps: hostDeps({ roots: [ROOT_HOME], manifest }) }), null);
  }
});

test("a non-executable Node is rejected on POSIX", () => {
  const deps = hostDeps({ roots: [ROOT_HOME], executable: false });
  assert.equal(findHostNode({ ...BASE, deps }), null);
});

test("Windows uses node.exe and does not require the X_OK probe", () => {
  const win = {
    env: { DSH_HOME: "C:\\iso\\.dsh", USERPROFILE: "C:\\Users\\u" },
    platform: "win32",
    resourcesPath: "C:\\app\\resources",
    execPath: "C:\\app\\DeepSeek Harness.exe",
  };
  const root = "C:\\iso\\.dsh\\dsh-runtimes\\dsh-primary-runtime";
  const deps = {
    isFile: (path) => path.endsWith("runtime.json") || path === `${root}\\dependencies\\node\\node.exe`,
    isDirectory: () => false,
    isExecutable: () => { throw new Error("must not probe X_OK on Windows"); },
    readFile: () => MANIFEST,
  };
  const found = findHostNode({ ...win, deps });
  assert.equal(found?.source, HOST_NODE_SOURCE);
  assert.equal(found?.executable, `${root}\\dependencies\\node\\node.exe`);
});

test("no host Node at all returns null instead of inventing one", () => {
  const deps = hostDeps({ roots: [] });
  assert.equal(findHostNode({ ...BASE, deps }), null);
  assert.equal(findHostNode({ ...BASE }), null);
  assert.deepEqual(findHostNode({ ...BASE, deps: { isFile: () => true } }), null);
});

test("a discovered host Node satisfies DEC-3, a PATH Node still does not", () => {
  assert.equal(nodeContractViolation({ ok: true, rootSource: "dependency", nodeSource: HOST_NODE_SOURCE }), null);
  assert.equal(nodeContractViolation({ ok: true, rootSource: "installed", nodeSource: HOST_NODE_SOURCE }), null);
  assert.equal(nodeContractViolation({ ok: true, rootSource: "dependency", nodeSource: "config" }), null);
  assert.equal(nodeContractViolation({ ok: true, rootSource: "dependency", nodeSource: "path" }), NODE_UNAVAILABLE);
  assert.equal(nodeContractViolation({ ok: true, rootSource: "dependency", nodeSource: "wrapper" }), NODE_UNAVAILABLE);
  // Track B and a linked checkout remain exempt from the contract altogether.
  assert.equal(nodeContractViolation({ ok: true, rootSource: "config", nodeSource: "path" }), null);
  assert.equal(nodeContractViolation({ ok: true, rootSource: "package", nodeSource: "path" }), null);
});
