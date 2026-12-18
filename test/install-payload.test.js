import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync as nodeSpawnSync } from "node:child_process";
import test from "node:test";

import { createOfflineBundle } from "../src/install/offline.js";
import {
  installPayload,
  isActiveRuntimeUsable,
  packPackage,
  parseInstallArgs,
  resolveNpmCommand,
} from "../src/install/payload.js";
import { installPaths } from "../src/install/paths.js";
import { installRuntime, runtimeEntry } from "../src/install/runtime.js";
import { writeCliWrapper } from "../src/install/wrapper.js";

function makeRoot() {
  const home = mkdtempSync(join(tmpdir(), "zymail-payload-test-"));
  return { home, paths: installPaths({ home, platform: "linux" }) };
}

function writePackage(root, version = "1.2.3") {
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "zymail", version }), "utf8");
}

function fakePack(tarballName = "zymail-1.2.3.tgz") {
  return async ({ tempDir }) => {
    const tarball = join(tempDir, tarballName);
    writeFileSync(tarball, "tarball", "utf8");
    return { ok: true, tarball, version: "1.2.3", files: ["webui/dist/index.html", "bin/zy-mail.js", "skill/SKILL.md"] };
  };
}

function fakeRuntime(paths) {
  const versionDir = join(paths.versionsDir, "1.2.3");
  const entryPath = runtimeEntry(versionDir);
  mkdirSync(dirname(entryPath), { recursive: true });
  writeFileSync(entryPath, "#!/usr/bin/env node\n", "utf8");
  return { version: "1.2.3", versionDir, entryPath, commit() { this.committed = true; }, rollback() { this.rolledBack = true; } };
}

test("payload-only rejects an unknown flag without writing", () => {
  const parsed = parseInstallArgs(["--payload-only", "--write-everything"]);
  assert.equal(parsed.error.code, "INSTALL_INVALID_ARGUMENT");
  assert.match(parsed.error.message, /write-everything/);
});

test("payload-only requires --payload-only", () => {
  const parsed = parseInstallArgs([]);
  assert.equal(parsed.payloadOnly, false);
  assert.equal(parsed.error, undefined);
});

test("payload-only rejects a registry with userinfo", () => {
  const parsed = parseInstallArgs(["--payload-only", "--registry", "https://user:pass@registry.example.com"]);
  assert.equal(parsed.error.code, "INSTALL_INVALID_ARGUMENT");
  assert.match(parsed.error.message, /username|password/i);
});

test("payload-only accepts a clean registry and path options", () => {
  const parsed = parseInstallArgs([
    "--payload-only", "--registry", "https://registry.example.com", "--npm-path", "/opt/npm",
    "--integrate-path",
  ]);
  assert.deepEqual(parsed, {
    payloadOnly: true,
    registry: "https://registry.example.com",
    npmPath: "/opt/npm",
    integratePath: true,
  });
});

test("npm resolves beside node first, then from absolute PATH entries", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-npm-test-"));
  try {
    const nodePath = join(root, "node");
    const beside = join(root, "npm");
    writeFileSync(nodePath, "node", "utf8");
    chmodSync(nodePath, 0o755);
    writeFileSync(beside, "npm", "utf8");
    chmodSync(beside, 0o755);
    const local = resolveNpmCommand({ nodePath, platform: "linux", env: { PATH: "" } });
    assert.deepEqual(local, { ok: true, command: beside });

    const bin = join(root, "bin");
    mkdirSync(bin);
    const pathNpm = join(bin, "npm");
    writeFileSync(pathNpm, "npm", "utf8");
    chmodSync(pathNpm, 0o755);
    const fromPath = resolveNpmCommand({ nodePath: join(root, "missing-node"), platform: "linux", env: { PATH: bin } });
    assert.deepEqual(fromPath, { ok: true, command: pathNpm });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("payload-only fails with NPM_NOT_FOUND when no npm is executable", async () => {
  const { home, paths } = makeRoot();
  const packageRoot = join(home, "package");
  mkdirSync(packageRoot);
  writePackage(packageRoot);
  try {
    const result = await installPayload({
      packageRoot, paths, nodePath: "/definitely/missing/node", platform: "linux",
      resolveNpm: () => ({ ok: false, code: "NPM_NOT_FOUND" }),
      isActive: () => false,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "NPM_NOT_FOUND");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("packPackage packs the product root even when called from another directory", async () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-pack-test-"));
  try {
    const packageRoot = join(root, "package");
    mkdirSync(packageRoot);
    writePackage(packageRoot);
    const tempDir = join(root, "pack");
    mkdirSync(tempDir);
    writeFileSync(join(tempDir, "zymail-1.2.3.tgz"), "tarball", "utf8");
    const nodePath = join(root, "node");
    writeFileSync(nodePath, "node", "utf8");
    let invocation;
    const result = await packPackage({
      npmPath: "/tools/npm", packageRoot, tempDir, nodePath,
      spawnSync: (command, args, options) => {
        invocation = { command, args, options };
        return {
          status: 0,
          // Real npm 11 --json output is an object keyed by package name.
          stdout: JSON.stringify({ zymail: { filename: "zymail-1.2.3.tgz", files: ["webui/dist/index.html", "bin/zy-mail.js", "skill/SKILL.md"] } }),
          stderr: "",
        };
      },
    });
    assert.equal(result.ok, true);
    assert.equal(invocation.command, "/tools/npm");
    assert.equal(invocation.options.cwd, packageRoot);
    assert.deepEqual(invocation.args.slice(0, 3), ["pack", "--ignore-scripts", "--json"]);
    assert.ok(invocation.args.includes("--pack-destination"));
    assert.ok(invocation.options.env.PATH.startsWith(`${dirname(nodePath)}:`));
    assert.deepEqual(result.files, ["webui/dist/index.html", "bin/zy-mail.js", "skill/SKILL.md"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("packPackage rejects a missing required file", async () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-pack-test-"));
  try {
    const packageRoot = join(root, "package");
    mkdirSync(packageRoot);
    writePackage(packageRoot);
    const tempDir = join(root, "pack");
    mkdirSync(tempDir);
    writeFileSync(join(tempDir, "zymail-1.2.3.tgz"), "tarball", "utf8");
    const result = await packPackage({
      npmPath: "/tools/npm", packageRoot, tempDir,
      spawnSync: () => ({ status: 0, stdout: JSON.stringify([{ filename: "zymail-1.2.3.tgz", files: ["bin/zy-mail.js"] }]), stderr: "" }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "PAYLOAD_PACKAGE_INVALID");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("isActiveRuntimeUsable requires a complete versioned runtime with a matching CLI", () => {
  const { home, paths } = makeRoot();
  try {
    mkdirSync(paths.versionsDir, { recursive: true });
    const versionDir = join(paths.versionsDir, "1.2.3");
    const entry = runtimeEntry(versionDir);
    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(entry, "cli", "utf8");
    for (const file of ["webui/dist/index.html", "skill/SKILL.md"]) {
      const target = join(versionDir, "node_modules", "zymail", file);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, "fixture", "utf8");
    }
    symlinkSync(versionDir, paths.currentLink, "dir");
    assert.equal(isActiveRuntimeUsable({
      paths, nodePath: "/node", version: "1.2.3",
      spawnSync: () => ({ status: 0, stdout: "zy-mail v1.2.3\n", stderr: "" }),
    }), true);
    rmSync(join(versionDir, "node_modules", "zymail", "webui", "dist", "index.html"));
    assert.equal(isActiveRuntimeUsable({
      paths, nodePath: "/node", version: "1.2.3",
      spawnSync: () => ({ status: 0, stdout: "zy-mail v1.2.3\n", stderr: "" }),
    }), false);
    assert.equal(isActiveRuntimeUsable({
      paths, nodePath: "/node", version: "1.2.3",
      spawnSync: () => ({ status: 0, stdout: "zy-mail v1.2.2\n", stderr: "" }),
    }), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("payload-only activates the runtime and writes the wrapper", async () => {
  const { home, paths } = makeRoot();
  const packageRoot = join(home, "package");
  mkdirSync(packageRoot);
  writePackage(packageRoot);
  const runtime = fakeRuntime(paths);
  let activated;
  let installOptions;
  try {
    const result = await installPayload({
      packageRoot, paths, nodePath: process.execPath, platform: "linux",
      resolveNpm: () => ({ ok: true, command: "/tools/npm" }),
      isActive: () => false,
      pack: fakePack(),
      installRuntimeImpl: async (options) => { installOptions = options; return runtime; },
      activateVersionImpl: async () => { activated = runtime; return { ok: true, rollback() {} }; },
    });
    assert.equal(result.ok, true);
    assert.equal(result.code, "PAYLOAD_READY");
    assert.equal(result.version, "1.2.3");
    assert.equal(result.reused, false);
    assert.equal(installOptions.force, true);
    assert.equal(activated, runtime);
    assert.equal(runtime.committed, true);
    assert.equal(existsSync(paths.wrapperPath), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("payload-only leaves the active runtime, wrapper and database in place when a full upgrade is required", async (t) => {
  const cases = [
    ["earlier patch", "versions/1.2.2", "1.2.2"],
    ["earlier minor", "versions/1.1.9", "1.1.9"],
    ["outside upgrade window", "versions/1.0.9", "1.0.9"],
    ["newer than candidate", "versions/1.3.0", "1.3.0"],
    ["outside managed versions", "manual/1.2.3", "1.2.3"],
    ["inconsistent manifest", "versions/1.2.3", "1.2.2"],
  ];
  for (const [label, directory, installedVersion] of cases) {
    await t.test(label, async (t) => {
      const { home, paths } = makeRoot();
      t.after(() => rmSync(home, { recursive: true, force: true }));
      const packageRoot = join(home, "package");
      mkdirSync(packageRoot);
      writePackage(packageRoot);

      const installedDir = join(paths.appRoot, directory);
      const oldEntry = runtimeEntry(installedDir);
      mkdirSync(dirname(oldEntry), { recursive: true });
      writePackage(dirname(dirname(oldEntry)), installedVersion);
      writeFileSync(oldEntry, "existing CLI");
      symlinkSync(installedDir, paths.currentLink, process.platform === "win32" ? "junction" : "dir");
      const originalLink = readlinkSync(paths.currentLink);

      const databasePath = join(paths.zymailHome, "data", "mail.db");
      mkdirSync(dirname(databasePath), { recursive: true });
      writeFileSync(databasePath, "existing database");
      mkdirSync(dirname(paths.wrapperPath), { recursive: true });
      writeFileSync(paths.wrapperPath, "existing wrapper");

      let npmRequests = 0;
      const result = await installPayload({
        packageRoot, paths, nodePath: process.execPath,
        resolveNpm: () => { npmRequests += 1; return { ok: true, command: "/tools/npm" }; },
        pack: fakePack(),
        installRuntimeImpl: async () => fakeRuntime(paths),
      });

      assert.equal(result.code, "PAYLOAD_UPGRADE_REQUIRED");
      assert.equal(npmRequests, 0);
      assert.equal(readlinkSync(paths.currentLink), originalLink);
      assert.equal(existsSync(paths.previousLink), false);
      const candidateDir = join(paths.versionsDir, "1.2.3");
      assert.equal(existsSync(candidateDir), installedDir === candidateDir);
      assert.equal(readFileSync(oldEntry, "utf8"), "existing CLI");
      assert.equal(readFileSync(paths.wrapperPath, "utf8"), "existing wrapper");
      assert.equal(readFileSync(databasePath, "utf8"), "existing database");
    });
  }
});

test("payload-only leaves a database without runtime provenance for the full installer", async (t) => {
  const { home, paths } = makeRoot();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const packageRoot = join(home, "package");
  mkdirSync(packageRoot);
  writePackage(packageRoot);
  const database = join(paths.zymailHome, "data", "mail.db");
  mkdirSync(dirname(database), { recursive: true });
  writeFileSync(database, "existing database");
  let installAttempts = 0;
  const result = await installPayload({
    packageRoot, paths, nodePath: process.execPath,
    resolveNpm: () => { installAttempts += 1; return { ok: true, command: "/tools/npm" }; },
    pack: fakePack(),
    installRuntimeImpl: async () => fakeRuntime(paths),
  });
  assert.equal(result.code, "PAYLOAD_UPGRADE_REQUIRED");
  assert.equal(installAttempts, 0);
  assert.equal(readFileSync(database, "utf8"), "existing database");
  assert.equal(existsSync(paths.currentLink), false);
  assert.equal(existsSync(paths.wrapperPath), false);
});

test("payload-only can repair a missing target of a same-version active link", async (t) => {
  const { home, paths } = makeRoot();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const packageRoot = join(home, "package");
  mkdirSync(packageRoot);
  writePackage(packageRoot);
  const target = join(paths.versionsDir, "1.2.3");
  mkdirSync(paths.appRoot, { recursive: true });
  symlinkSync(target, paths.currentLink, process.platform === "win32" ? "junction" : "dir");
  assert.equal(existsSync(target), false);

  const result = await installPayload({
    packageRoot, paths, nodePath: process.execPath,
    resolveNpm: () => ({ ok: true, command: "/tools/npm" }),
    pack: fakePack(),
    installRuntimeImpl: async () => fakeRuntime(paths),
  });
  assert.equal(result.code, "PAYLOAD_READY");
  assert.equal(existsSync(runtimeEntry(paths.currentLink)), true);
  assert.equal(realpathSync(paths.currentLink), realpathSync(target));
});

test("payload-only rolls back activation and runtime when the wrapper fails", async () => {
  const { home, paths } = makeRoot();
  const packageRoot = join(home, "package");
  mkdirSync(packageRoot);
  writePackage(packageRoot);
  const runtime = fakeRuntime(paths);
  let activationRolledBack = false;
  try {
    const result = await installPayload({
      packageRoot, paths, nodePath: process.execPath, platform: "linux",
      resolveNpm: () => ({ ok: true, command: "/tools/npm" }),
      isActive: () => false,
      pack: fakePack(),
      installRuntimeImpl: async () => runtime,
      activateVersionImpl: async () => ({ ok: true, rollback() { activationRolledBack = true; } }),
      writeWrapper: () => { throw new Error("wrapper denied"); },
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "PAYLOAD_WRAPPER_FAILED");
    assert.equal(activationRolledBack, true);
    assert.equal(runtime.rolledBack, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("payload-only skips npm entirely when the active runtime is reusable", async () => {
  const { home, paths } = makeRoot();
  const packageRoot = join(home, "package");
  mkdirSync(packageRoot);
  writePackage(packageRoot);
  let packCalls = 0;
  let installCalls = 0;
  try {
    const result = await installPayload({
      packageRoot, paths, nodePath: process.execPath, platform: "linux",
      resolveNpm: () => { throw new Error("npm must not be resolved"); },
      isActive: () => true,
      pack: async () => { packCalls += 1; throw new Error("must not pack"); },
      installRuntimeImpl: async () => { installCalls += 1; throw new Error("must not install"); },
    });
    assert.equal(result.ok, true);
    assert.equal(result.reused, true);
    assert.equal(packCalls, 0);
    assert.equal(installCalls, 0);
    assert.equal(existsSync(paths.wrapperPath), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a reused payload repairs missing PATH integration when explicitly requested", async (t) => {
  const { home, paths } = makeRoot();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const packageRoot = join(home, "package");
  mkdirSync(packageRoot);
  writePackage(packageRoot);

  const result = await installPayload({
    packageRoot, paths, home, platform: "linux", integratePath: true,
    isActive: () => true,
    ensurePath({ home: selectedHome }) {
      assert.equal(selectedHome, home);
      return { status: "updated", changed: true };
    },
  });
  assert.equal(result.reused, true);
  assert.deepEqual(result.path, { status: "updated", changed: true });
});

test("payload-only does not modify shell profiles by default and integrates only on request", async () => {
  const { home, paths } = makeRoot();
  const packageRoot = join(home, "package");
  mkdirSync(packageRoot);
  writePackage(packageRoot);
  const runtime = fakeRuntime(paths);
  let ensureCalls = 0;
  try {
    const skipped = await installPayload({
      packageRoot, paths, nodePath: process.execPath, platform: "linux",
      resolveNpm: () => ({ ok: true, command: "/tools/npm" }),
      isActive: () => false,
      pack: fakePack(),
      installRuntimeImpl: async () => runtime,
      activateVersionImpl: async () => ({ ok: true, rollback() {} }),
      ensurePath: () => { ensureCalls += 1; return { status: "updated" }; },
    });
    assert.equal(skipped.path.status, "skipped");
    assert.equal(ensureCalls, 0);

    const integrated = await installPayload({
      packageRoot, paths, nodePath: process.execPath, platform: "linux", integratePath: true,
      resolveNpm: () => ({ ok: true, command: "/tools/npm" }),
      isActive: () => false,
      pack: fakePack(),
      installRuntimeImpl: async () => fakeRuntime(paths),
      activateVersionImpl: async () => ({ ok: true, rollback() {} }),
      ensurePath: () => { ensureCalls += 1; return { status: "updated" }; },
    });
    assert.equal(integrated.path.status, "updated");
    assert.equal(ensureCalls, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("payload install provisions the product profile carried by the package", async () => {
  const { home, paths } = makeRoot();
  const packageRoot = join(home, "product-root");
  const policyDir = join(packageRoot, "policies");
  mkdirSync(policyDir, { recursive: true });
  writePackage(packageRoot);
  writeFileSync(join(policyDir, "product-profile.json"), `${JSON.stringify({
    kind: "zymail-product-profile",
    schema_version: 1,
    profile_id: "test-profile",
    webmail_url: "https://mail.example.invalid/",
    coremail_api_base: "https://mail.example.invalid/coremail",
    credential_service: "zymail-test",
    service_name: "com.zymail.webui",
  }, null, 2)}\n`, "utf8");
  writeFileSync(join(policyDir, "recipient-policy.json"), `${JSON.stringify({
    kind: "zymail-recipient-policy",
    schema_version: 1,
    policy_version: "1.0.0",
    match_mode: "exact_email",
    issued_at: "2026-01-01T00:00:00.000Z",
    protected_recipients: ["person@example.invalid"],
  }, null, 2)}\n`, "utf8");

  // The policy and profile gates return a synthetic "ready" snapshot whenever
  // NODE_TEST_CONTEXT is set, which would skip provisioning entirely. These two
  // switches are the documented way to opt a test back into real disk state.
  const previousPolicyTest = process.env.ZYMAIL_POLICY_TEST;
  const previousProfileTest = process.env.ZYMAIL_PROFILE_TEST;
  process.env.ZYMAIL_POLICY_TEST = "0";
  process.env.ZYMAIL_PROFILE_TEST = "0";

  try {
    const result = await installPayload({
      packageRoot, paths, nodePath: process.execPath, platform: "linux",
      resolveNpm: () => ({ ok: true, command: "/tools/npm" }),
      isActive: () => false,
      pack: fakePack(),
      installRuntimeImpl: async () => fakeRuntime(paths),
      activateVersionImpl: async () => ({ ok: true, rollback() {} }),
    });
    assert.equal(result.ok, true);
    // Without this profile every user-facing command fails with
    // PROFILE_UNAVAILABLE, so a "successful" install would be a dead end.
    assert.equal(result.policy?.profile_ready, true, "the embedded profile is provisioned");
    assert.equal(result.policy?.policy_ready, true, "the embedded policy is provisioned");
    assert.equal(existsSync(join(paths.zymailHome, "policies", "product-profile.json")), true);
    assert.equal(existsSync(join(paths.zymailHome, "policies", "recipient-policy.json")), true);
  } finally {
    if (previousPolicyTest === undefined) delete process.env.ZYMAIL_POLICY_TEST;
    else process.env.ZYMAIL_POLICY_TEST = previousPolicyTest;
    if (previousProfileTest === undefined) delete process.env.ZYMAIL_PROFILE_TEST;
    else process.env.ZYMAIL_PROFILE_TEST = previousProfileTest;
    rmSync(home, { recursive: true, force: true });
  }
});

test("payload install without a bundled policy still succeeds", async () => {
  const { home, paths } = makeRoot();
  const packageRoot = join(home, "product-root");
  mkdirSync(packageRoot, { recursive: true });
  writePackage(packageRoot);

  try {
    const result = await installPayload({
      packageRoot, paths, nodePath: process.execPath, platform: "linux",
      resolveNpm: () => ({ ok: true, command: "/tools/npm" }),
      isActive: () => false,
      pack: fakePack(),
      installRuntimeImpl: async () => fakeRuntime(paths),
      activateVersionImpl: async () => ({ ok: true, rollback() {} }),
    });
    // A checkout without the internal config builds a bundle with no policy; the
    // runtime must still install, and the caller must see that no profile came.
    assert.equal(result.ok, true);
    assert.equal(result.policy, undefined);
    assert.equal(existsSync(join(paths.zymailHome, "policies", "product-profile.json")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("installRuntime passes npmPath and registry to the package installer", async () => {
  const { home, paths } = makeRoot();
  try {
    const packagePath = join(home, "zymail-1.2.3.tgz");
    writeFileSync(packagePath, "tarball", "utf8");
    let captured;
    const runtime = await installRuntime({
      version: "1.2.3", packagePath, paths, nodePath: process.execPath,
      npmPath: "/tools/npm", registry: "https://registry.example.com",
      installPackage: async (options) => {
        captured = options;
        const entry = runtimeEntry(options.stageDir);
        mkdirSync(dirname(entry), { recursive: true });
        writeFileSync(entry, "cli", "utf8");
      },
      verifyCli: async () => true,
    });
    assert.equal(captured.npmPath, "/tools/npm");
    assert.equal(captured.registry, "https://registry.example.com");
    assert.equal(runtime.reused, undefined);
    runtime.commit?.();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("payload-only tries online first and falls back to offline bundle when online fails", async (t) => {
  const { home, paths } = makeRoot();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const packageRoot = join(home, "package");
  mkdirSync(packageRoot, { recursive: true });
  writePackage(packageRoot, "1.2.3");
  const fallbackBundle = join(home, "zymail-1.2.3-offline.tgz");
  const { archive } = createOfflineBundle({
    version: "1.2.3",
    files: [
      { path: "node_modules/zymail/package.json", content: Buffer.from(JSON.stringify({ name: "zymail", version: "1.2.3" })), mode: 0o644 },
      { path: "node_modules/zymail/bin/zy-mail.js", content: Buffer.from("console.log('zy-mail v1.2.3');\n"), mode: 0o755 },
      { path: "node_modules/zymail/skill/SKILL.md", content: Buffer.from("# Skill\n"), mode: 0o644 },
      { path: "node_modules/zymail/webui/dist/index.html", content: Buffer.from("<html></html>\n"), mode: 0o644 },
    ],
  });
  writeFileSync(fallbackBundle, archive);

  let onlineAttempts = 0;
  const result = await installPayload({
    packageRoot,
    paths,
    nodePath: process.execPath,
    platform: "linux",
    fallbackPackagePath: fallbackBundle,
    resolveNpm: () => {
      onlineAttempts += 1;
      return { ok: false, code: "NPM_NOT_FOUND" };
    },
    isActive: () => false,
    installRuntimeImpl: (options) => installRuntime({ ...options, verifyCli: async () => true }),
    activateVersionImpl: async () => ({ ok: true, rollback() {} }),
  });
  assert.equal(onlineAttempts, 1);
  assert.equal(result.ok, true);
  assert.equal(result.code, "PAYLOAD_READY");
  assert.equal(result.offline?.source, "local_bundle");
  assert.equal(result.offline?.fallback, true);
});

test("payload-only returns one JSON envelope and no stdout noise", () => {
  const result = nodeSpawnSync(process.execPath, ["bin/zy-mail.js", "install", "--agent-json"], {
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1" },
  });
  assert.equal(result.status, 2);
  assert.doesNotThrow(() => JSON.parse(result.stdout));
  assert.equal(result.stdout.trim().startsWith("{"), true);
  assert.equal(result.stderr.trim(), "");
});

test("payload-only cannot repair an identically versioned runtime while an online job is retained", async (t) => {
  const { home, paths } = makeRoot();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const packageRoot = join(home, "package");
  mkdirSync(packageRoot);
  writePackage(packageRoot);
  const retained = join(paths.zymailHome, "data", "online-update", "transaction.json");
  mkdirSync(dirname(retained), { recursive: true });
  writeFileSync(retained, JSON.stringify({ job_id: "synthetic" }));
  const result = await installPayload({ packageRoot, paths, isActive: assert.fail, writeWrapper: assert.fail });
  assert.equal(result.code, "PAYLOAD_UPGRADE_REQUIRED");
  assert.equal(result.reason, "retained_update");
  assert.equal(existsSync(retained), true);
});
