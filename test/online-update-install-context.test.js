import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";

import { defaultInstallPackage } from "../src/install/runtime.js";
import { encodeUstarFileHeader } from "../src/install/offline.js";
import { runInstall } from "../src/install/engine.js";
import { resolvePlatformPaths } from "../src/platform/paths.js";
import { assertManagedInstallSource, readManagedInstallContext } from "../src/update/install-context.js";
import { managedChromiumEnvironment, withManagedNpmContext } from "../src/update/npm-context.js";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** A minimal, valid npm tarball without the optional dependency-lock carrier. */
function npmTarball(version) {
  const files = [
    { path: "package/package.json", content: Buffer.from(JSON.stringify({ name: "zymail", version })) },
    { path: "package/bin/zy-mail.js", content: Buffer.from(`console.log('${version}')\n`) },
  ];
  const chunks = [];
  for (const file of files) {
    chunks.push(encodeUstarFileHeader({ path: file.path, bytes: file.content.length, mode: 0o644 }), file.content);
    const padding = (512 - (file.content.length % 512)) % 512;
    if (padding > 0) chunks.push(Buffer.alloc(padding));
  }
  chunks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(chunks));
}
const targetId = `sha256:${"a".repeat(32)}`;
const oldSource = { version: "1.18.22", build_id: null, entry_sha256: `sha256:${"b".repeat(64)}` };
const jobId = "up_11111111-2222-4333-8444-555555555555";
const fixtureConfig = { enabled: true, channel: "development", nodePath: process.execPath, npmPath: process.execPath,
  registryUrl: "https://registry.example.invalid/private/", dependencyRegistryUrl: "https://mirror.example.invalid/npm/",
  chromiumMirrorUrl: "https://mirror.example.invalid/browsers/", proxy: "http://proxy.example.invalid/",
  credential: { service: "zy-mail-update", account: "fixture" } };

function fixture(t, changes = {}) {
  const dir = mkdtempSync(join(tmpdir(), "zymail-managed-context-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const releaseRoot = join(dir, "release");
  const application = npmTarball("1.18.23");
  const relPath = "packages/zymail-1.18.23.tgz";
  const packagePath = join(releaseRoot, relPath);
  mkdirSync(dirname(packagePath), { recursive: true });
  writeFileSync(packagePath, application);
  const contextPath = join(dir, "context.json");
  const binding = { schema_version: 1, channel: "development", index_sha256: "c".repeat(64), source: oldSource,
    target: { version: "1.18.23", build_id: targetId, application_sha256: sha(application) }, resume: false, ...changes };
  writeFileSync(contextPath, JSON.stringify(binding), { mode: 0o600 });
  const releaseManifest = { schema_version: 2, cli_version: "1.18.23", build: { build_id: targetId },
    files: [{ path: relPath, bytes: Buffer.byteLength(application), sha256: sha(application) }] };
  const arguments_ = { contextPath, packagePath, releaseRoot, version: "1.18.23", bundleBuild: { build_id: targetId },
    releaseManifest, readConfig: () => fixtureConfig };
  return { dir, packagePath, contextPath, binding, arguments_ };
}

test("managed install context binds the policy channel, toolchain, exact package digest and build", (t) => {
  const { binding, contextPath, packagePath, arguments_ } = fixture(t);
  assert.deepEqual(readManagedInstallContext(arguments_).binding, binding);
  assert.throws(() => readManagedInstallContext({ ...arguments_, contextPath: "relative.json" }), { code: "UPDATE_CONTEXT_INVALID" });
  assert.throws(() => readManagedInstallContext({ ...arguments_, readConfig: () => ({ ...fixtureConfig, channel: "production" }) }),
    { code: "UPDATE_CONTEXT_CHANNEL_CHANGED" });
  assert.throws(() => readManagedInstallContext({ ...arguments_, readConfig: () => ({ ...fixtureConfig, npmPath: "npm" }) }),
    { code: "UPDATE_TOOLCHAIN_INVALID" });
  assert.throws(() => readManagedInstallContext({ ...arguments_, bundleBuild: { build_id: oldSource.entry_sha256 } }),
    { code: "UPDATE_CONTEXT_TARGET_CHANGED" });
  writeFileSync(packagePath, "different bytes");
  assert.throws(() => readManagedInstallContext(arguments_), { code: "UPDATE_CONTEXT_TARGET_CHANGED" });
  writeFileSync(contextPath, JSON.stringify({ ...binding, fallback: true }));
  assert.throws(() => readManagedInstallContext(arguments_), { code: "UPDATE_CONTEXT_INVALID" });
});

test("managed source comparison fails closed unless an exact retained job or fresh onboarding state applies", (t) => {
  const { binding } = fixture(t);
  const targetRuntime = { version: binding.target.version, build_id: targetId,
    package_sha256: `sha256:${binding.target.application_sha256}` };
  const exactTarget = () => ({ status: "installed", identity: targetRuntime });
  const latest = (value) => () => ({ status: "installed", identity: value });
  const recordedOriginal = { version: oldSource.version, runtime: { ...oldSource } };
  const build = { target_version: binding.target.version, build_id: targetId, package_sha256: targetRuntime.package_sha256 };
  const inspection = { source: recordedOriginal, build };
  assert.doesNotThrow(() => assertManagedInstallSource({ binding, inspection, readSource: latest(oldSource) }));
  assert.throws(() => assertManagedInstallSource({ binding, inspection, readSource: latest({ ...oldSource, entry_sha256: "stale" }) }),
    { code: "UPDATE_CONTEXT_SOURCE_CHANGED" });
  assert.throws(() => assertManagedInstallSource({ binding: { ...binding, resume: true }, inspection, readSource: exactTarget }),
    { code: "UPDATE_CONTEXT_SOURCE_CHANGED" });
  const recoveryInspection = { ...inspection, recovery_job: { job_id: jobId, input: { from: recordedOriginal, to: build } } };
  assert.doesNotThrow(() => assertManagedInstallSource({ binding: { ...binding, resume: true, job_id: jobId },
    inspection: recoveryInspection, readSource: exactTarget }));
  assert.throws(() => assertManagedInstallSource({ binding: { ...binding, resume: true, job_id: jobId },
    inspection: { ...recoveryInspection, recovery_job: { ...recoveryInspection.recovery_job, job_id: "another-job" } },
    readSource: exactTarget }), { code: "UPDATE_CONTEXT_SOURCE_CHANGED" });
  const freshBinding = { ...binding, source: null, resume: true };
  assert.doesNotThrow(() => assertManagedInstallSource({ binding: freshBinding,
    inspection: { build, source: { version: binding.target.version, route: "fresh", runtime: targetRuntime } }, readSource: exactTarget }));
  assert.throws(() => assertManagedInstallSource({ binding: freshBinding,
    inspection: { build, source: { version: binding.target.version, route: "reinstall", runtime: targetRuntime } }, readSource: exactTarget }),
    { code: "UPDATE_CONTEXT_SOURCE_CHANGED" });
});

test("a fresh Chromium handoff can reuse only the single staged target without an active pointer", (t) => {
  const { dir, binding } = fixture(t, { source: null, resume: true, job_id: null });
  const target = binding.target;
  const versionsDir = join(dir, "versions");
  const versionDir = join(versionsDir, target.version);
  const packageRoot = join(versionDir, "node_modules", "zymail");
  const paths = { versionsDir, db: join(dir, "data", "mail.db"), wrapperPath: join(dir, "wrapper") };
  const package_sha256 = `sha256:${target.application_sha256}`;
  const entry = "// verified staged package fixture";
  mkdirSync(join(packageRoot, "bin"), { recursive: true });
  writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "zymail", version: target.version }));
  writeFileSync(join(packageRoot, "bin", "zy-mail.js"), entry);
  writeFileSync(join(versionDir, ".runtime-identity.json"), JSON.stringify({ schema_version: 1, version: target.version,
    package_sha256, build_id: target.build_id, entry_sha256: `sha256:${sha(entry)}` }));

  const inspection = { build: { target_version: target.version, build_id: target.build_id, package_sha256 },
    pointers: { current: { exists: false }, previous: { exists: false } },
    source: { version: null, runtime: null, route: "fresh" } };
  const request = { binding, paths, inspection, readSource: () => ({ status: "unknown", identity: null }) };
  assert.doesNotThrow(() => assertManagedInstallSource(request));
  mkdirSync(join(versionsDir, "unexpected-runtime"));
  assert.throws(() => assertManagedInstallSource(request), { code: "UPDATE_CONTEXT_SOURCE_CHANGED" });
});

test("managed Windows staging gets the full npm deadline and keeps the older runtime through onboarding", async (t) => {
  const entry = "// legacy fixture";
  const source = { ...oldSource, entry_sha256: `sha256:${sha(entry)}` };
  const { dir, binding, arguments_ } = fixture(t, { source });
  const paths = resolvePlatformPaths({ home: dir, xdgDataHome: dir, localAppData: dir, appData: dir });
  const currentDir = join(paths.versionsDir, source.version);
  const packageRoot = join(currentDir, "node_modules", "zymail");
  mkdirSync(join(packageRoot, "bin"), { recursive: true });
  writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "zymail", version: source.version }));
  writeFileSync(join(packageRoot, "bin", "zy-mail.js"), entry);
  symlinkSync(currentDir, paths.currentLink, process.platform === "win32" ? "junction" : "dir");

  const npmTimeouts = [];
  const result = await runInstall({
    mode: "agent", packagePath: arguments_.packagePath, releaseManifest: arguments_.releaseManifest,
    releaseRoot: arguments_.releaseRoot, version: binding.target.version, paths,
    managedInstall: { binding, config: fixtureConfig },
    upgradePreflightImpl: async () => ({ status: "ready", source: { version: source.version, route: "fresh", runtime: source },
      build: { target_version: binding.target.version, build_id: binding.target.build_id,
        package_sha256: `sha256:${binding.target.application_sha256}` } }),
    installRuntimeImpl: async ({ installPackage }) => {
      const versionDir = join(paths.versionsDir, binding.target.version);
      await installPackage({ stageDir: versionDir, platform: "win32" });
      return { versionDir };
    },
    installPackageImpl: async ({ timeout }) => { npmTimeouts.push(timeout); },
    ensureBrowserImpl: async () => ({ status: "ready" }),
    onboardStatusImpl: () => ({ status: "needs_user_action", phase: "authentication", next_actions: [] }),
    activateVersionImpl: () => assert.fail("The known older source must remain active through onboarding"),
  });
  assert.equal(result.status, "needs_user_action", JSON.stringify(result));
  assert.deepEqual(npmTimeouts, [120_000]);
  assert.equal(result.installation.status, "staged");
  assert.equal(JSON.parse(readFileSync(join(paths.currentLink, "node_modules", "zymail", "package.json"))).version, source.version);
});

test("managed npm process gets a blank cwd, private configs and cache, with no ambient or release credentials", (t) => {
  const { dir } = fixture(t);
  const stageDir = join(dir, "runtime-stage");
  let scratch;
  const caFile = join(dir, "test-ca.pem");
  const config = { ...fixtureConfig, caFile };
  const env = { ...process.env, NPM_CONFIG_USERCONFIG: "untrusted", npm_config_registry: "untrusted", NODE_OPTIONS: "ambiguous",
    NODE_EXTRA_CA_CERTS: "untrusted", HTTPS_PROXY: "untrusted", FAKE_RELEASE_BEARER: "private", PLAYWRIGHT_DOWNLOAD_HOST: "untrusted" };

  withManagedNpmContext({ config, stageDir, env }, ({ cwd, args, env: childEnv }) => {
    scratch = cwd;
    assert.equal(existsSync(join(cwd, "package.json")), false);
    assert.ok(args.includes("--registry"));
    assert.ok(args.includes(config.dependencyRegistryUrl));
    assert.ok(args.includes("--cafile"));
    assert.ok(args.includes(caFile));
    assert.ok(args.includes("--https-proxy"));
    assert.ok(args.includes(config.proxy));
    for (const option of ["--userconfig", "--globalconfig"]) {
      const filename = args[args.indexOf(option) + 1];
      assert.equal(readFileSync(filename, "utf8"), "");
    }
    assert.ok(args.includes("--cache"));
    assert.equal(childEnv.HOME, childEnv.USERPROFILE);
    for (const key of ["NPM_CONFIG_USERCONFIG", "npm_config_registry", "NODE_OPTIONS", "NODE_EXTRA_CA_CERTS",
      "HTTPS_PROXY", "FAKE_RELEASE_BEARER", "PLAYWRIGHT_DOWNLOAD_HOST"]) assert.equal(childEnv[key], undefined);
  });
  assert.equal(existsSync(scratch), false);
  assert.throws(() => withManagedNpmContext({ config: { ...config, dependencyRegistryUrl: null }, stageDir }, () => {}),
    { code: "UPDATE_DEPENDENCY_MIRROR_REQUIRED" });
});

test("retry and upgrade share only the npm content cache for the same approved mirror", (t) => {
  const { dir } = fixture(t);
  const stageDir = join(dir, "runtime-stage");
  const appRoot = join(dir, "app");
  const scope = (config, read) => withManagedNpmContext({ config, appRoot, stageDir }, ({ cwd, args }) => {
    assert.ok(args.includes("--prefer-offline"));
    return read(args[args.indexOf("--cache") + 1], cwd);
  });
  let first;
  scope(fixtureConfig, (cache, cwd) => {
    first = cwd;
    writeFileSync(join(cache, "cached-package"), "fixture");
  });
  scope(fixtureConfig, (cache, cwd) => {
    assert.notEqual(cwd, first);
    assert.equal(existsSync(first), false);
    assert.equal(readFileSync(join(cache, "cached-package"), "utf8"), "fixture");
  });
  scope({ ...fixtureConfig, dependencyRegistryUrl: "https://other-mirror.invalid/npm/" }, (cache) => {
    assert.equal(existsSync(join(cache, "cached-package")), false);
  });
});

test("Chromium environment uses only managed mirror and proxy inputs while preserving the browser cache home", () => {
  const env = { HOME: process.cwd(), NPM_CONFIG_USERCONFIG: "outside", PLAYWRIGHT_CHROMIUM_DOWNLOAD_HOST: "outside",
    PLAYWRIGHT_DOWNLOAD_HOST: "outside", NODE_TLS_REJECT_UNAUTHORIZED: "0", HTTPS_PROXY: "outside" };
  const managed = managedChromiumEnvironment({ config: { ...fixtureConfig, caFile: "/managed/ca.pem" }, env });
  assert.equal(managed.HOME, env.HOME);
  assert.equal(managed.PLAYWRIGHT_DOWNLOAD_HOST, fixtureConfig.chromiumMirrorUrl.replace(/\/$/, ""));
  assert.equal(managed.PLAYWRIGHT_CHROMIUM_DOWNLOAD_HOST, undefined);
  assert.equal(managed.HTTPS_PROXY, fixtureConfig.proxy);
  assert.equal(managed.NODE_EXTRA_CA_CERTS, "/managed/ca.pem");
  assert.equal(managed.NODE_TLS_REJECT_UNAUTHORIZED, undefined);
  assert.equal(managed.NPM_CONFIG_USERCONFIG, undefined);
});

test("managed install subprocess receives approved npm argv and sanitized environment", async (t) => {
  const { dir, packagePath } = fixture(t);
  const stageDir = join(dir, "runtime-stage");
  const npmPath = join(dir, "npm-fixture.mjs");
  const captured = join(dir, "npm-receipt.json");
  mkdirSync(stageDir);
  writeFileSync(npmPath, `import { existsSync, writeFileSync } from "node:fs";
    writeFileSync(${JSON.stringify(captured)}, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2),
      userConfig: process.env.NPM_CONFIG_USERCONFIG, nodeOptions: process.env.NODE_OPTIONS,
      configExists: existsSync(process.argv[process.argv.indexOf("--userconfig") + 1]) }));`);
  await defaultInstallPackage({ stageDir, packagePath, managedConfig: { ...fixtureConfig, npmPath },
    env: { ...process.env, NODE_OPTIONS: "--invalid-managed-node-option", NPM_CONFIG_USERCONFIG: "outside" } });
  const receipt = JSON.parse(readFileSync(captured, "utf8"));
  assert.deepEqual(receipt.args.slice(0, 4), ["install", "--prefix", stageDir, "--omit=dev"]);
  for (const arg of ["--ignore-scripts", "--no-bin-links", "--no-audit", "--no-fund", fixtureConfig.dependencyRegistryUrl, packagePath]) {
    assert.ok(receipt.args.includes(arg));
  }
  assert.equal(receipt.configExists, true);
  assert.equal(receipt.userConfig, undefined);
  assert.equal(receipt.nodeOptions, undefined);
  assert.equal(existsSync(receipt.cwd), false);
});

test("explicit malformed managed argv fails before obtaining the install lock", (t) => {
  const { dir, packagePath } = fixture(t);
  const home = join(dir, "profile");
  const context = join(dir, "context.json");
  for (const malformed of [
    ["--managed-context", "relative.json"],
    ["--managed-context", context, "--managed-context", context],
    ["--managed-context", context, "--profile", "legacy"],
  ]) {
    const run = spawnSync(process.execPath, ["scripts/install.js", "--agent", "--json", "--package", packagePath,
      ...malformed], { cwd: join(import.meta.dirname, ".."), encoding: "utf8", timeout: 10_000,
      env: { ...process.env, HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir,
        ZYMAIL_HOME: home, NODE_OPTIONS: "", ZYMAIL_NO_CONFIG_WARNING: "1" } });
    assert.ifError(run.error);
    assert.notEqual(run.status, 0);
    assert.equal(JSON.parse(run.stdout).error.code, "UPDATE_CONTEXT_INVALID");
  }
  assert.equal(existsSync(join(home, "data", "install.lock")), false);
});
