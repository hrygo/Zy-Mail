import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http, { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";

const root = realpathSync(mkdtempSync(join(tmpdir(), "zymail-update-acceptance-")));
process.env.HOME = root;
process.env.ZYMAIL_HOME = join(root, ".zymail");
process.env.ZYMAIL_NO_CONFIG_WARNING = "1";
after(() => rmSync(root, { recursive: true, force: true }));

const [
  { waitForWebuiHealth }, { readVersionedReleaseRuntime }, { verifyOnlineInstall }, { createDatabase },
] = await Promise.all([
  import("../src/install/health.js"), import("../src/update/install-source.js"), import("../src/update/verify-install.js"),
  import("../src/db/driver.js"),
]);

const target = { version: "1.18.23", build_id: "sha256:" + "a".repeat(32), application_sha256: "b".repeat(64) };
const OLD = { ...target, version: "1.18.22", build_id: "sha256:" + "3".repeat(32) };
const SCRIPT = "console.log('target webui')";
const ASSET = "/assets/index-A1b2c3.js";
const HTML = '<html><head><script type="module" src="' + ASSET + '"></script></head></html>';
const READY_SERVICE = { ok: true, registered: true, enabled: true, active: true };
const SKILL_DIR = new URL("../skill", import.meta.url);

function write(path, contents) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

function runtime(paths, identity = target, cliVersion = identity.version) {
  const versionDir = join(paths.versionsDir, identity.version);
  const packageRoot = join(versionDir, "node_modules", "zymail");
  const entry = "console.log(" + JSON.stringify("zy-mail v" + cliVersion) + ");\n";
  write(join(packageRoot, "package.json"), JSON.stringify({ name: "zymail", version: identity.version, type: "module" }));
  write(join(packageRoot, "bin", "zy-mail.js"), entry);
  write(join(versionDir, ".runtime-identity.json"), JSON.stringify({
    schema_version: 1,
    version: identity.version,
    build_id: identity.build_id,
    package_sha256: "sha256:" + identity.application_sha256,
    entry_sha256: "sha256:" + createHash("sha256").update(entry).digest("hex"),
  }));
  const dist = join(packageRoot, "webui", "dist");
  write(join(dist, "index.html"), HTML);
  write(join(dist, "assets", "index-A1b2c3.js"), SCRIPT);
  return { packageRoot, versionDir, dist };
}

async function fixture(t, options = {}) {
  const home = mkdtempSync(join(root, "fixture-"));
  const appRoot = join(home, "runtime");
  const paths = { home, appRoot, currentLink: join(appRoot, "current"), versionsDir: join(appRoot, "versions"),
    zymailHome: join(home, ".zymail"), config: join(home, ".zymail", "config.toml") };
  const installed = runtime(paths, target, options.cliVersion);
  const active = options.oldCurrent ? runtime(paths, OLD) : installed;
  symlinkSync(active.versionDir, paths.currentLink, process.platform === "win32" ? "junction" : "dir");
  const installedSkill = join(home, ".agents", "skills", "zy-mail");
  mkdirSync(dirname(installedSkill), { recursive: true });
  cpSync(SKILL_DIR, join(installed.packageRoot, "skill"), { recursive: true });
  cpSync(SKILL_DIR, installedSkill, { recursive: true });

  const requests = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    if (request.url === "/api/health") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({
        status: "ok", service: "zy-mail-webui", version: target.version, build_id: target.build_id, ...options.health,
      }));
    } else if (request.url === "/") {
      response.setHeader("content-type", "text/html");
      response.end(options.html ?? HTML);
    } else if (request.url === ASSET) {
      if (options.redirect) {
        response.writeHead(302, { location: "/second-listener" }).end();
      } else {
        response.setHeader("content-type", options.assetType ?? "text/javascript");
        response.end(options.asset ?? SCRIPT);
      }
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const installerResult = {
    status: "ready",
    exit_code: 0,
    completion: { overall: "ready" },
    installation: { status: "installed", version: target.version },
    skill: { status: "installed", hosts: ["agents"], targets: [installedSkill] },
  };
  const verify = (overrides = {}) => verifyOnlineInstall({
    paths, target, config: { nodePath: process.execPath }, installerResult, installerExitCode: 0,
    port: server.address().port, healthTimeoutMs: 100, inspectService: () => READY_SERVICE, ...overrides,
  });
  return { home, paths, ...installed, installedSkill, requests, verify, port: server.address().port };
}

test("the active CLI, installed Skill and resources actually served through loopback match the target", async (t) => {
  const local = await fixture(t);
  write(local.paths.config, "[webui]\nport = " + local.port + "\n");
  const result = await local.verify({ port: undefined });
  assert.equal(result.ok, true);
  assert.equal(result.code, "OK");
  assert.equal(result.evidence.version, target.version);
  assert.equal(result.evidence.build_id, target.build_id);
  assert.deepEqual(local.requests, ["/api/health", "/", ASSET]);
  assert.ok(!JSON.stringify(result).includes(local.home));
});

test("relative Vite asset references verify against the same loopback bytes", async (t) => {
  const relativeAsset = "./" + ASSET.slice(1);
  const relativeHtml = HTML.replace(ASSET, relativeAsset);
  const local = await fixture(t, { html: relativeHtml });
  write(join(local.dist, "index.html"), relativeHtml);
  const result = await local.verify();
  assert.equal(result.ok, true);
  assert.deepEqual(result.evidence.webui_asset_sha256, [
    createHash("sha256").update(SCRIPT).digest("hex"),
  ]);
  assert.deepEqual(local.requests, ["/api/health", "/", ASSET]);
});

test("same-version verification reports doctor readiness separately from CLI version mismatch", async (t) => {
  const local = await fixture(t);
  const calls = [];
  const result = await local.verify({
    alreadyCurrent: true,
    spawn(_node, args) {
      calls.push(args.slice(1));
      if (args.includes("--version")) return { status: 0, stdout: "zy-mail v" + target.version };
      return { status: 1, stdout: JSON.stringify({ overall: "needs_action" }) };
    },
  });
  assert.deepEqual(calls, [["--version"], ["doctor", "--online", "--json"]]);
  assert.equal(result.code, "UPDATE_INSTALL_COMPLETION_REQUIRED");
  assert.equal(result.phase, "completion");
  assert.deepEqual(result.next_actions, [{ code: "RETRY_COMPLETION_CHECK", command: "zy-mail doctor --online" }]);
  assert.equal(local.requests.length, 0);
});

test("real acceptance traffic uses loopback even with a configured global HTTP proxy", {
  skip: typeof http.setGlobalProxyFromEnv !== "function",
}, async (t) => {
  const local = await fixture(t);
  let proxyHits = 0;
  const proxy = createServer((_request, response) => {
    proxyHits += 1;
    response.writeHead(502).end();
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => proxy.close(resolve)));
  const restore = http.setGlobalProxyFromEnv({ HTTP_PROXY: "http://127.0.0.1:" + proxy.address().port, NO_PROXY: "" });
  try {
    assert.equal((await local.verify()).ok, true);
    assert.equal(proxyHits, 0);
    assert.deepEqual(local.requests, ["/api/health", "/", ASSET]);
  } finally {
    restore();
  }
});

test("a successful JSON receipt cannot override nonzero process exit, a handoff or an inactive service", async (t) => {
  const local = await fixture(t);
  assert.equal((await local.verify({ installerExitCode: 10 })).code, "UPDATE_INSTALL_RECEIPT_NOT_READY");
  assert.equal((await local.verify({ inspectService: () => ({ ...READY_SERVICE, active: false }) })).code,
    "UPDATE_INSTALL_SERVICE_UNREADY");
  assert.deepEqual(local.requests, []);
});

test("rejects a mismatched active package, package digest, CLI, or deployed Skill", async (t) => {
  const old = await fixture(t, { oldCurrent: true });
  assert.equal((await old.verify()).code, "UPDATE_INSTALL_RUNTIME_MISMATCH");
  const wrongCli = await fixture(t, { cliVersion: OLD.version });
  assert.equal((await wrongCli.verify()).code, "UPDATE_INSTALL_CLI_MISMATCH");
  const local = await fixture(t);
  assert.equal((await local.verify({ target: { ...target, application_sha256: "c".repeat(64) } })).code,
    "UPDATE_INSTALL_RUNTIME_MISMATCH");
  writeFileSync(join(local.installedSkill, "SKILL.md"), "Changed installed Skill");
  assert.equal((await local.verify()).code, "UPDATE_INSTALL_SKILL_MISMATCH");
});

test("the old process's HTTP 200 cannot satisfy the required build identity", async (t) => {
  for (const health of [
    { version: OLD.version, build_id: OLD.build_id },
    { build_id: OLD.build_id },
    { version: undefined, build_id: undefined },
  ]) {
    const local = await fixture(t, { health });
    assert.equal((await local.verify()).code, "UPDATE_INSTALL_HEALTH_MISMATCH");
    assert.deepEqual([...new Set(local.requests)], ["/api/health"]);
  }
});

test("health identity alone cannot substitute for current homepage and asset bytes", async (t) => {
  for (const options of [
    { html: HTML.replace(ASSET, "/assets/previous.js") },
    { asset: "old build" },
    { redirect: true },
    { assetType: "text/html" },
  ]) {
    const local = await fixture(t, options);
    assert.equal((await local.verify()).code, "UPDATE_INSTALL_WEBUI_MISMATCH");
    assert.ok(!local.requests.includes("/second-listener"));
  }
});

test("running package identity is read from the version directory and absent on an alias", async (t) => {
  const local = await fixture(t, { oldCurrent: true });
  const oldPackage = join(local.paths.versionsDir, OLD.version, "node_modules", "zymail");
  const alias = join(local.paths.currentLink, "node_modules", "zymail");
  assert.equal(readVersionedReleaseRuntime(alias), null);
  const observedOld = readVersionedReleaseRuntime(oldPackage);
  assert.equal(observedOld.identity.version, OLD.version);
  rmSync(local.paths.currentLink);
  symlinkSync(local.versionDir, local.paths.currentLink, process.platform === "win32" ? "junction" : "dir");
  assert.equal(readVersionedReleaseRuntime(oldPackage).identity.build_id, OLD.build_id);
  assert.equal(readVersionedReleaseRuntime(local.packageRoot).identity.build_id, target.build_id);
});

test("real WebUI health retains old fields and freezes startup identity", async (t) => {
  const local = await fixture(t, { oldCurrent: true });
  const oldPackage = join(local.paths.versionsDir, OLD.version, "node_modules", "zymail");
  for (const directory of ["src", "contracts", "schemas", "templates"]) {
    cpSync(new URL("../" + directory, import.meta.url), join(oldPackage, directory), { recursive: true });
  }
  const linkType = process.platform === "win32" ? "junction" : "dir";
  symlinkSync(realpathSync(new URL("../node_modules", import.meta.url)), join(oldPackage, "node_modules"), linkType);
  const alias = join(local.paths.currentLink, "node_modules", "zymail", "src", "webui", "server.js");
  const { buildWebuiServer } = await import(pathToFileURL(alias));
  const db = createDatabase(":memory:");
  const app = await buildWebuiServer({ db, onlineUpdates: { readConfig: () => ({ enabled: false }) } });
  t.after(async () => { await app.close(); db.close(); });
  await app.listen({ host: "127.0.0.1", port: 0 });
  rmSync(local.paths.currentLink);
  symlinkSync(local.versionDir, local.paths.currentLink, linkType);
  const result = await waitForWebuiHealth({ port: app.server.address().port, expectedService: "zy-mail-webui" });
  assert.equal(result.ok, true);
  assert.equal(result.body.version, OLD.version);
  assert.equal(result.body.build_id, OLD.build_id);
  assert.equal(result.body.service, "zy-mail-webui");
  assert.ok(Object.hasOwn(result.body, "dataVersion"));
  assert.ok(Object.hasOwn(result.body, "sync"));
});

test("verifyOnlineInstall uses Windows cold-start timeouts for CLI and health checks and honors overrides", async (t) => {
  for (const [label, platform, overrideCli, overrideHealth, expectedCliTimeout, expectedHealthTimeout] of [
    ["win32 default", "win32", undefined, undefined, 30_000, 30_000],
    ["linux default", "linux", undefined, undefined, 10_000, 10_000],
    ["explicit overrides", "win32", 42_000, 15_000, 42_000, 15_000],
  ]) {
    await t.test(label, async (childTest) => {
      const local = await fixture(childTest);
      let seenCliTimeout;
      let seenHealthTimeout;
      const result = await local.verify({
        platform,
        cliTimeoutMs: overrideCli,
        healthTimeoutMs: overrideHealth,
        spawn: (_command, _args, options) => {
          seenCliTimeout = options?.timeout;
          return { status: 0, stdout: `zy-mail v${target.version}\n` };
        },
        healthImpl: (options) => {
          seenHealthTimeout = options?.timeoutMs;
          return waitForWebuiHealth(options);
        },
      });
      assert.equal(result.ok, true);
      assert.equal(seenCliTimeout, expectedCliTimeout);
      assert.equal(seenHealthTimeout, expectedHealthTimeout);
    });
  }
});
