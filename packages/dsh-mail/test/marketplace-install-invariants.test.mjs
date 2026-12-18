/**
 * Marketplace install contracts plus an isolated CLI and offline payload smoke.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { resolveProduct } from "../src/launch.mjs";
import { offlinePackagePath } from "../src/offline.mjs";
import { createOfflineBundle } from "../../../src/install/offline.js";

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(PACKAGE_ROOT, "..", "..");
const read = (...parts) => readFileSync(resolve(REPO_ROOT, ...parts), "utf8");

const manifest = JSON.parse(read("packages", "dsh-mail", "package.json"));
const product = JSON.parse(read("package.json"));
const patch = read("packages", "dsh-mail", "cordis.patch.yml");
const guide = read("packages", "dsh-mail", "assets", "install-guide.html");

test("DEC-1: the bundled patch enables the plugin by default with a literal value", () => {
  assert.match(patch, /^\s*disabled: false\s*$/mu);
  assert.doesNotMatch(patch, /disabled:\s*true/u);
  assert.doesNotMatch(patch, /disabled:\s*!!js/u);
  assert.match(patch, /^\s*- id: dsh-mail\s*$/mu);
});

test("I15: the bundle patch resolves its module by a package-relative path", () => {
  // Isolated DSH web profile, host 0.2.2-rc.3: a bare `name: dsh-mail` makes
  // the marketplace install (directory dsh-coremail) fail with
  // ERR_MODULE_NOT_FOUND and never activates the plugin. The host rewrites a
  // ./-prefixed name into a file URL anchored beside cordis.patch.yml, so both
  // dsh-coremail and the legacy dsh-mail link directory boot cleanly.
  const match = patch.match(/^\s*name:\s*([^\s]+)\s*$/mu);
  assert.ok(match, "bundle patch must declare a module name");
  assert.equal(match[1], "./src/index.mjs");
  assert.doesNotMatch(patch, /^\s*name:\s*dsh-(?:mail|coremail)\s*$/mu);
  assert.ok(existsSync(resolve(PACKAGE_ROOT, "src", "index.mjs")));
});

test("DEC-2: public package name and host plugin id stay decoupled (I13)", () => {
  assert.equal(manifest.name, "dsh-coremail");
  assert.equal(manifest.engines.node, ">=22.16");
  assert.equal(manifest.version, product.version);
  assert.equal(manifest.dependencies.zymail, product.version);
  assert.match(patch, /^\s*- id: dsh-mail\s*$/mu);
  assert.equal(manifest.dsh.bundle.patch, "./cordis.patch.yml");
  assert.ok(existsSync(resolve(REPO_ROOT, "packages", "dsh-mail", "src", "index.mjs")));
  assert.match(read("packages", "dsh-mail", "src", "email-routes.mjs"), /\/api\/dsh-mail\/email/u);
  const client = read("packages", "dsh-mail", "client.js");
  assert.match(client, new RegExp(`window\\.__ModuleLoader__\\.load\\(\\{\\s*id:\\s*${JSON.stringify(manifest.name)}`, "u"));
});

test("DEC-2: release gate rejects a mispacked old-name artifact", () => {
  const builder = read("scripts", "build-release.js");
  assert.match(builder, /RELEASE_BUNDLE_NAME_MISMATCH/u);
  assert.match(builder, /manifest\.name !== "dsh-coremail"/u);
});

test("I13: Track B bundle mounting keeps the original link key and patch id", () => {
  const plugin = read("src", "platform", "skills", "dsh-plugin.js");
  assert.match(plugin, /"packages", "dsh-mail"/u);
  assert.match(plugin, /- id: dsh-mail/u);
  assert.match(plugin, /"dsh-mail": `link:/u);
  // The new name may only appear in the dual-name verification compatibility
  // set; it must never become a link key, a patch id or a bundle directory.
  assert.doesNotMatch(plugin, /"dsh-coremail": `link:/u);
  assert.doesNotMatch(plugin, /- id: dsh-coremail/u);
  assert.doesNotMatch(plugin, /"packages", "dsh-coremail"/u);
  assert.match(plugin, /bundleNames\.has\(plugin\.name\)/u);
  const doctor = read("src", "doctor", "index.js");
  assert.match(doctor, /"packages", "dsh-mail"/u);
  assert.doesNotMatch(doctor, /dsh-coremail/u);
});

test("I14: non-DSH entry points never read the patch or the new package name", () => {
  for (const path of ["install.sh", "scripts/setup.ps1", "setup.ps1", "scripts/online-launcher.sh", "scripts/online-launcher.ps1"]) {
    const full = resolve(REPO_ROOT, path);
    if (!existsSync(full)) continue;
    const source = readFileSync(full, "utf8");
    assert.doesNotMatch(source, /dsh-coremail|cordis\.patch|disabled:\s*(?:true|false)/u, `${path} must stay DSH-free`);
  }
  assert.doesNotMatch(read("src", "install", "engine.js"), /dsh-coremail|cordis\.patch/u);
  assert.doesNotMatch(read("src", "install", "payload.js"), /dsh-coremail|cordis\.patch/u);
});

test("the bundled guide describes the panel-first journey, not a terminal handoff", () => {
  assert.doesNotMatch(guide, /方式 A：发行包一键安装|一键安装或更新/u);
  assert.doesNotMatch(guide, /<pre><code>\.\/install\.sh<\/code><\/pre>/u);
  assert.match(guide, /无需先运行/u);
  assert.match(guide, /默认启用/u);
  assert.match(guide, /在面板里填写/u);
  assert.match(guide, /在浏览器中登录/u);
  assert.doesNotMatch(guide, /当前版本点击面板主按钮会复制/u);
  // Terminal commands remain only as an explicit diagnostics fallback.
  assert.match(guide, /仅当面板动作失败/u);
  assert.match(guide, /zy-mail onboard/u);
});

test("I16: the host-Node contract is enforced on the packed track only (DEC-3)", () => {
  const launch = read("packages", "dsh-mail", "src", "launch.mjs");
  const status = read("packages", "dsh-mail", "src", "status.mjs");
  assert.match(launch, /PACKED_ROOT_SOURCES = .*"dependency", "installed"/u);
  assert.match(launch, /nodeContractViolation/u);
  assert.match(status, /NODE_UNAVAILABLE/u);
  assert.match(status, /UPGRADE_DSH_HOST/u);
  assert.match(status, /requireHostNode = true/u);
  // An explicit config Node and a Node discovered in the host's own managed
  // runtime are the only accepted sources on the packed track.
  assert.match(launch, /HOST_NODE_SOURCES = .*"config", HOST_NODE_SOURCE/u);
  assert.match(launch, /HOST_NODE_SOURCES\.has\(resolved\.nodeSource\)/u);
});

test("I17: panel actions are a fixed whitelist with no credential or path fields", () => {
  const routes = read("packages", "dsh-mail", "src", "email-routes.mjs");
  const setup = read("packages", "dsh-mail", "src", "setup.mjs");
  const client = read("packages", "dsh-mail", "client.js");
  assert.match(routes, /IDENTITY_KEYS = new Set\(\["action", "name", "email"\]\)/u);
  assert.match(routes, /LOGIN_KEYS = new Set\(\["action"\]\)/u);
  assert.match(setup, /\["configure", "--stdin-json"\]/u);
  assert.match(setup, /\["login", "--browser-only"\]/u);
  assert.match(setup, /stdinText: JSON\.stringify\(identity\)/u);
  assert.doesNotMatch(setup, /body\.password|payload\.password|\.cookie|keyring/u);
  assert.doesNotMatch(client, /type:\s*["']password["']|"password"\s*:/u);
  assert.doesNotMatch(routes, /eval\(|exec\(|spawn\(|child_process/u);
});

test("I18: browser-only login never resolves a password or waits on stdin", () => {
  const login = read("src", "auth", "login.js");
  const catalog = read("src", "cli", "command-catalog.js");
  assert.match(login, /browserOnly = options\.browserOnly === true/u);
  assert.match(login, /never resolves or stores a password/u);
  assert.match(login, /AUTH_BROWSER_LOGIN_TIMEOUT/u);
  assert.match(login, /AUTH_BROWSER_2FA_TIMEOUT/u);
  assert.match(catalog, /--browser-only/u);
  // The default terminal path is untouched: it still prompts and stores a password.
  assert.match(login, /savePassword\(password\)/u);
  assert.match(login, /await ask\("> "/u);
});

test("I19: the offline runtime bundle is optional, local-only and never published", () => {
  const offline = read("packages", "dsh-mail", "src", "offline.mjs");
  const entry = read("packages", "dsh-mail", "src", "index.mjs");
  const setup = read("packages", "dsh-mail", "src", "setup.mjs");
  const payload = read("src", "install", "payload.js");
  const cli = read("bin", "zy-mail.js");
  const ignore = read(".gitignore");
  const builder = read("scripts", "build-offline-bundle.mjs");
  const makefile = read("Makefile");

  // The bundle is discovered at a version-locked path inside this package;
  // no env var, config value or user-supplied path can widen the search.
  assert.match(offline, /zymail-\$\{version\}-offline\.tgz/u);
  assert.doesNotMatch(offline, /process\.env|config\.|url|http/u);
  assert.match(entry, /getOfflinePackage: \(\) => offlinePackagePath/u);
  // The local artifact requires no registry. The regular plugin still supports it.
  assert.match(setup, /installArgs\.push\("--package", offline\)/u);
  assert.match(setup, /installArgs\.push\("--registry", registry\)/u);
  // The install engine's default behaviour is not rewired.
  assert.match(payload, /const offline = typeof packagePath === "string" && packagePath !== ""/u);
  assert.match(payload, /if \(offline\) \{/u);
  assert.match(payload, /npm = resolveNpm\(/u);
  // CLI install must pass the install-path layout (bug fix), not the mailbox one.
  assert.match(cli, /paths: installPathSet/u);
  assert.match(cli, /const installPathSet = resolveCurrentPlatformPaths\(\)/u);
  // Binary payloads stay out of Git; only an explicit local build embeds them.
  assert.match(ignore, /packages\/dsh-mail\/offline\//u);
  assert.equal(manifest.files.includes("offline/*.tgz"), false);
  assert.match(makefile, /dist-offline:/u);
  assert.match(builder, /registry_requests: 0/u);
  assert.doesNotMatch(builder, /npm publish|registry\.npmjs/u);
});

test("I20: host-owned Node discovery is bounded, verified and packed-track only", () => {
  const launch = read("packages", "dsh-mail", "src", "launch.mjs");
  const hostNode = read("packages", "dsh-mail", "src", "host-node.mjs");
  const status = read("packages", "dsh-mail", "src", "status.mjs");

  // Discovery is gated to packed bundles; Track B and development checkouts
  // keep their existing resolution untouched.
  assert.match(launch, /if \(PACKED_ROOT_SOURCES\.has\(rootSource\)\)/u);
  assert.match(launch, /findHostNode\(\{ env, platform, resourcesPath, execPath, deps \}\)/u);
  // A found Node is reported, never silently treated as a PATH fallback.
  assert.match(hostNode, /HOST_NODE_SOURCE = "host-runtime"/u);
  assert.match(hostNode, /runtime\.json/u);
  assert.match(hostNode, /payloadDigest/u);
  assert.match(hostNode, /desktopVersion/u);
  assert.doesNotMatch(hostNode, /env\?\.DSH_NODE_EXECUTABLE|env\.DSH_NODE_EXECUTABLE/u);
  assert.doesNotMatch(hostNode, /findExecutableOnPath|standard_path|which node/u);
  // The contract and its rollback switch are still enforced by the status host.
  assert.match(status, /nodeContractViolation\(resolved\)/u);
  assert.match(status, /requireHostNode = true/u);
  assert.match(status, /UPGRADE_DSH_HOST/u);
});

test("I21: the bundled bootstrap root is build-verified, version-locked and last in resolution order", () => {
  const launch = read("packages", "dsh-mail", "src", "launch.mjs");
  const builder = read("scripts", "build-offline-bundle.mjs");
  const setup = read("packages", "dsh-mail", "src", "setup.mjs");
  const guide = read("packages", "dsh-mail", "assets", "install-guide.html");
  const ignore = read(".gitignore");
  const pluginManifest = JSON.parse(read("packages", "dsh-mail", "package.json"));

  // bootstrap is a packed track (so DEC-3 applies), but it is checked only
  // after every real installation: Track B and upgrades keep their old result.
  assert.match(launch, /PACKED_ROOT_SOURCES = .*"dependency", "installed", "bootstrap"/u);
  assert.match(launch, /resolveBootstrapRoot\(\{ packageDirectory(?:, platform)?, deps \}\)/u);
  assert.match(launch, /deps\.isDirectory\((?:api\.)?join\(candidate, "skill"\)\)/u);
  const installedAt = launch.indexOf("resolveInstalledProductRoot({ env, platform, deps })");
  const bootstrapAt = launch.indexOf("resolveBootstrapRoot({ packageDirectory, platform, deps })", installedAt);
  assert.ok(installedAt > 0 && bootstrapAt > installedAt);

  // The product tree comes from source and omits generated host-adapter caches.
  assert.match(builder, /collectProductTree\(\)/u);
  assert.match(builder, /HOST_ADAPTER_SPEC = "packages\/dsh-mail"/u);
  assert.match(builder, /has no --package support/u);
  assert.match(builder, /offline_install_self_test: "PAYLOAD_READY\/local_bundle"/u);
  assert.match(builder, /bootstrap\/node_modules\/zymail\/bin\/zy-mail\.js/u);
  assert.match(builder, /const pluginEntries = readNpmTarball\(packedPath\)/u);
  assert.match(builder, /verifyPluginInstall\(\{ npm: npm\.command, packedPath/u);

  // A missing bundle is a named error on the packed track, not a dead registry;
  // the registry branch itself stays intact (I19).
  assert.match(setup, /EMAIL_OFFLINE_BUNDLE_MISSING/u);
  assert.match(setup, /requireOfflinePackage \|\| resolveProduct\?\.\(\)\?\.rootSource === "bootstrap"/u);
  assert.match(setup, /installArgs\.push\("--registry", registry\)/u);

  // Delivery contract: both payloads ship, binaries stay out of Git, and the
  // guide describes the real state-machine order rather than a promised one.
  assert.equal(pluginManifest.files.includes("bootstrap/node_modules/"), false);
  assert.equal(pluginManifest.files.includes("offline/*.tgz"), false);
  assert.match(builder, /manifest\.files\.push\("bootstrap\/node_modules\/", "offline\/\*\.tgz"\)/u);
  assert.match(builder, /manifest\.private = true/u);
  assert.match(ignore, /packages\/dsh-mail\/bootstrap\//u);
  assert.match(guide, /bootstrap\//u);
  assert.match(guide, /准备并启动/u);
  assert.match(guide, /联网边界/u);
  assert.doesNotMatch(guide, /准备并打开|宿主已一并安装/u);
});

function collectDirectoryFiles(sourceDir, archivePrefix, outFiles, skip = () => false) {
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    const absolute = join(sourceDir, entry.name);
    const stat = lstatSync(absolute);
    if (stat.isSymbolicLink()) continue;
    const relativePath = `${archivePrefix}/${entry.name}`;
    if (skip(relativePath, entry.name)) continue;
    if (stat.isDirectory()) {
      collectDirectoryFiles(absolute, relativePath, outFiles, skip);
    } else if (stat.isFile()) {
      outFiles.push({
        path: relativePath,
        content: readFileSync(absolute),
        mode: (stat.mode & 0o111) !== 0 ? 0o755 : 0o644,
      });
    }
  }
}

function buildIsolatedProductFiles() {
  const files = [];
  const productPrefix = "node_modules/zymail";
  const addFile = (relPath, content, mode = 0o644) => {
    files.push({
      path: `${productPrefix}/${relPath}`,
      content: Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8"),
      mode,
    });
  };
  const copyRepoFile = (relPath, mode = 0o644) => {
    addFile(relPath, readFileSync(resolve(REPO_ROOT, relPath)), mode);
  };

  copyRepoFile("package.json");
  for (const dir of ["bin", "src", "contracts", "schemas", "templates", "skill"]) {
    collectDirectoryFiles(resolve(REPO_ROOT, dir), `${productPrefix}/${dir}`, files);
  }
  collectDirectoryFiles(
    resolve(REPO_ROOT, "scripts"),
    `${productPrefix}/scripts`,
    files,
    (relPath, name) => relPath.includes("/scripts/agent-eval") || name.endsWith(".py") || name === "run-agent-trace-eval.js",
  );
  for (const configFile of ["config/com.zymail.webui.plist", "config/user.example.toml"]) {
    copyRepoFile(configFile);
  }
  const webuiIndex = resolve(REPO_ROOT, "webui", "dist", "index.html");
  if (existsSync(webuiIndex)) {
    copyRepoFile("webui/dist/index.html");
  } else {
    addFile("webui/dist/index.html", "<!doctype html><html><body>Zy-Mail</body></html>\n");
  }

  addFile("policies/product-profile.json", `${JSON.stringify({
    kind: "zymail-product-profile",
    schema_version: 1,
    profile_id: "test-e2e-profile",
    webmail_url: "https://mail.example.invalid/",
    coremail_api_base: "https://mail.example.invalid/coremail",
    credential_service: "zymail-test-e2e",
    service_name: "com.zymail.webui",
  }, null, 2)}\n`, 0o600);
  addFile("policies/recipient-policy.json", `${JSON.stringify({
    kind: "zymail-recipient-policy",
    schema_version: 1,
    policy_version: "1.0.0",
    match_mode: "exact_email",
    issued_at: "2026-01-01T00:00:00.000Z",
    protected_recipients: ["protected@example.invalid"],
  }, null, 2)}\n`, 0o600);

  for (const dep of ["fflate", "ajv", "fast-deep-equal", "fast-uri", "json-schema-traverse", "require-from-string"]) {
    const depDir = resolve(REPO_ROOT, "node_modules", dep);
    if (existsSync(depDir)) collectDirectoryFiles(depDir, `node_modules/${dep}`, files);
  }
  return files;
}

function materializeFiles(targetRoot, files) {
  for (const file of files) {
    const destination = join(targetRoot, file.path);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, file.content, { mode: file.mode });
    if (process.platform !== "win32") chmodSync(destination, file.mode);
  }
}

test("a blank DSH profile resolves its bootstrap, saves identity, and prepares the offline payload without PATH", () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-mail-e2e-"));
  try {
    const version = product.version;
    const isolatedHome = join(root, "home");
    const dshHome = join(root, "dsh-home");
    const zymailHome = join(isolatedHome, ".zymail");
    const pluginDir = join(root, "plugin-dsh-coremail");
    mkdirSync(isolatedHome, { recursive: true });
    mkdirSync(join(pluginDir, "offline"), { recursive: true });

    // T1 prerequisite: DSH managed primary runtime with valid runtime.json.
    const runtimeRoot = join(dshHome, "dsh-runtimes", "dsh-primary-runtime");
    const hostNodeExecutable = process.platform === "win32"
      ? join(runtimeRoot, "dependencies", "node", "node.exe")
      : join(runtimeRoot, "dependencies", "node", "bin", "node");
    mkdirSync(dirname(hostNodeExecutable), { recursive: true });
    writeFileSync(join(runtimeRoot, "runtime.json"), `${JSON.stringify({
      desktopVersion: "0.2.2-rc.3",
      payloadDigest: "a".repeat(64),
      node: process.versions.node,
    }, null, 2)}\n`);
    if (process.platform === "win32") copyFileSync(process.execPath, hostNodeExecutable);
    else symlinkSync(process.execPath, hostNodeExecutable);

    // Materialize isolated bootstrap product tree + embedded offline bundle.
    const bundleFiles = buildIsolatedProductFiles();
    materializeFiles(join(pluginDir, "bootstrap"), bundleFiles);
    const { archive } = createOfflineBundle({ version, files: bundleFiles });
    const offlineTgz = join(pluginDir, "offline", `zymail-${version}-offline.tgz`);
    writeFileSync(offlineTgz, archive);

    const isolatedEnv = {
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      XDG_DATA_HOME: join(isolatedHome, ".local", "share"),
      LOCALAPPDATA: join(isolatedHome, "AppData", "Local"),
      APPDATA: join(isolatedHome, "AppData", "Roaming"),
      DSH_HOME: dshHome,
      ZYMAIL_HOME: zymailHome,
      ZYMAIL_PROFILE_TEST: "0",
      ZYMAIL_POLICY_TEST: "0",
      SHELL: "/bin/sh",
      PATH: "",
    };

    // T1: blank home discovers bootstrap + host-runtime Node without any PATH or nodePath config.
    const resolvedBefore = resolveProduct({
      config: {},
      packageDirectory: pluginDir,
      expectedVersion: version,
      env: isolatedEnv,
      resourcesPath: null,
      execPath: null,
    });
    assert.equal(resolvedBefore.ok, true, resolvedBefore.message);
    assert.equal(resolvedBefore.rootSource, "bootstrap");
    assert.equal(resolvedBefore.nodeSource, "host-runtime");
    assert.equal(offlinePackagePath({ packageDirectory: pluginDir, version }), offlineTgz);

    // The identity step only writes TOML. Browser login and payload install
    // initialize the organization profile through their own entry points.
    const configured = spawnSync(resolvedBefore.executable, [
      resolvedBefore.product.cliPath, "configure", "--stdin-json", "--agent-json",
    ], {
      cwd: resolvedBefore.product.root,
      env: isolatedEnv,
      input: JSON.stringify({ name: "E2E User", email: "e2e@example.invalid" }),
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(configured.status, 0, configured.stderr);
    const configureEnvelope = JSON.parse(configured.stdout);
    assert.equal(configureEnvelope.status, "ready");
    assert.equal(configureEnvelope.code, "CONFIGURED");
    assert.equal(existsSync(join(zymailHome, "config.toml")), true);
    assert.equal(existsSync(join(zymailHome, "policies", "product-profile.json")), false);
    assert.equal(existsSync(join(zymailHome, "policies", "recipient-policy.json")), false);

    // The explicit payload command installs with PATH="" and no npm.
    const installArgs = [
      resolvedBefore.product.cliPath,
      "install",
      "--payload-only",
      "--package",
      offlineTgz,
      "--agent-json",
    ];
    const installed = spawnSync(resolvedBefore.executable, installArgs, {
      cwd: resolvedBefore.product.root,
      env: isolatedEnv,
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(installed.status, 0, installed.stderr || installed.stdout);
    const installEnvelope = JSON.parse(installed.stdout);
    assert.equal(installEnvelope.status, "ready");
    assert.equal(installEnvelope.code, "PAYLOAD_READY");
    assert.equal(installEnvelope.data?.offline?.source, "local_bundle");
    assert.equal(installEnvelope.data?.policy?.profile_ready, true);
    assert.equal(installEnvelope.data?.path?.status, "skipped");

    const wrapperFile = process.platform === "win32"
      ? join(isolatedEnv.APPDATA, "npm", "zy-mail.cmd")
      : join(isolatedHome, ".local", "bin", "zy-mail");
    assert.equal(existsSync(wrapperFile), true);
    assert.equal(existsSync(join(isolatedHome, ".profile")), false);

    const resolvedAfter = resolveProduct({
      config: {},
      packageDirectory: pluginDir,
      expectedVersion: version,
      env: isolatedEnv,
      resourcesPath: null,
      execPath: null,
    });
    assert.equal(resolvedAfter.ok, true, resolvedAfter.message);
    assert.equal(resolvedAfter.rootSource, "installed");
    assert.equal(resolvedAfter.nodeSource, "host-runtime");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
