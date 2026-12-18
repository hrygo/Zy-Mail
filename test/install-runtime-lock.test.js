import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

// Isolate every module that may resolve the real ~/.zymail before importing src/.
const home = mkdtempSync(join(tmpdir(), "zymail-runtime-lock-test-"));
process.env.ZYMAIL_HOME = home;
process.env.HOME = home;

const { defaultInstallPackage } = await import("../src/install/runtime.js");
const { DEPENDENCY_LOCK_MEMBER } = await import("../src/install/npm-lock.js");
const { writeUpdateArchive } = await import("../src/update/archive.js");

const children = [];
after(async () => {
  for (const child of children) child.kill();
  rmSync(home, { recursive: true, force: true });
});

const digest = (bytes) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

async function makeTarball(directory, name, version, { dependencies = {}, lock = null, extra = [] } = {}) {
  mkdirSync(directory, { recursive: true });
  const tarball = join(directory, `${name}-${version}.tgz`);
  await writeUpdateArchive(tarball, [
    {
      path: "package/package.json",
      content: Buffer.from(JSON.stringify({ name, version, ...(Object.keys(dependencies).length ? { dependencies } : {}) })),
    },
    ...(lock === null ? [] : [{ path: DEPENDENCY_LOCK_MEMBER, content: Buffer.from(JSON.stringify(lock)) }]),
    ...extra,
  ]);
  return tarball;
}

function packageLock({ name, version, dependency, dependencyVersion, resolved, integrity }) {
  return {
    name,
    version,
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": { name, version, dependencies: { [dependency]: "^1.0.0" } },
      [`node_modules/${dependency}`]: { version: dependencyVersion, resolved, integrity },
    },
  };
}

function npmEnvironment(cache) {
  const userConfig = join(cache, "user.npmrc");
  const globalConfig = join(cache, "global.npmrc");
  mkdirSync(cache, { recursive: true });
  writeFileSync(userConfig, "");
  writeFileSync(globalConfig, "");
  return {
    ...process.env,
    npm_config_cache: cache,
    npm_config_userconfig: userConfig,
    npm_config_globalconfig: globalConfig,
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_update_notifier: "false",
    npm_config_fetch_retries: "0",
    npm_config_fetch_retry_mintimeout: "100",
    npm_config_fetch_retry_maxtimeout: "100",
  };
}

const c100Path = await makeTarball(join(home, "c-1.0.0"), "fixture-c", "1.0.0");
const c110Path = await makeTarball(join(home, "c-1.1.0"), "fixture-c", "1.1.0");
const tarballs = { c100: readFileSync(c100Path), c110: readFileSync(c110Path) };

// The installer waits for npm with spawnSync, so the registry must live in its
// own process; a same-process server would never get to answer.
const registryServer = join(home, "registry-server.mjs");
writeFileSync(registryServer, `
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
const config = JSON.parse(process.argv[2]);
const c100 = readFileSync(config.c100);
const c110 = readFileSync(config.c110);
const server = createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (config.tampered) {
    if (url.pathname === "/fixture-c/-/fixture-c-1.0.0.tgz") { res.end(Buffer.from("tampered bytes")); return; }
    res.statusCode = 404; res.end("not found"); return;
  }
  if (url.pathname === "/fixture-c") {
    const origin = "http://127.0.0.1:" + server.address().port;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ name: "fixture-c", "dist-tags": { latest: "1.1.0" }, versions: {
      "1.0.0": { name: "fixture-c", version: "1.0.0", dist: { tarball: origin + "/fixture-c/-/fixture-c-1.0.0.tgz", integrity: config.c100Integrity } },
      "1.1.0": { name: "fixture-c", version: "1.1.0", dist: { tarball: origin + "/fixture-c/-/fixture-c-1.1.0.tgz", integrity: config.c110Integrity } },
    } }));
    return;
  }
  if (url.pathname === "/fixture-c/-/fixture-c-1.0.0.tgz") { res.end(c100); return; }
  if (url.pathname === "/fixture-c/-/fixture-c-1.1.0.tgz") { res.end(c110); return; }
  res.statusCode = 404; res.end("not found");
});
server.listen(0, "127.0.0.1", () => {
  console.log(JSON.stringify({ origin: "http://127.0.0.1:" + server.address().port }));
});
`);

function startRegistry({ tampered = false } = {}) {
  const child = spawn(process.execPath, [registryServer, JSON.stringify({
    c100: c100Path,
    c110: c110Path,
    c100Integrity: digest(tarballs.c100),
    c110Integrity: digest(tarballs.c110),
    tampered,
  })], { stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  return new Promise((resolve, reject) => {
    let buffer = "";
    let stderr = "";
    const timer = setTimeout(() => reject(new Error(`registry server did not start: ${stderr}`)), 10_000);
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      for (const line of buffer.split("\n")) {
        if (!line) continue;
        try {
          const parsed = JSON.parse(line);
          clearTimeout(timer);
          resolve({ origin: parsed.origin, child });
          return;
        } catch {
          // Wait for the rest of the line.
        }
      }
    });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
  });
}

test("npm ci installs the version and integrity recorded by the release lock", async () => {
  const registry = await startRegistry();
  const directory = join(home, "anchored");
  const lock = packageLock({
    name: "fixture-b",
    version: "1.0.0",
    dependency: "fixture-c",
    dependencyVersion: "1.0.0",
    resolved: `${registry.origin}/fixture-c/-/fixture-c-1.0.0.tgz`,
    integrity: digest(tarballs.c100),
  });
  const packagePath = await makeTarball(directory, "fixture-b", "1.0.0", {
    dependencies: { "fixture-c": "^1.0.0" },
    lock,
    extra: [{ path: "package/bin/zy-mail.js", content: Buffer.from("console.log('fixture')\n") }],
  });
  const stageDir = join(directory, "stage");

  await defaultInstallPackage({
    stageDir,
    packagePath,
    version: "1.0.0",
    registry: registry.origin,
    env: npmEnvironment(join(directory, "npm-cache")),
  });

  const installed = JSON.parse(readFileSync(join(stageDir, "node_modules", "fixture-c", "package.json"), "utf8"));
  assert.equal(installed.version, "1.0.0");
  assert.equal(readFileSync(join(stageDir, "node_modules", "fixture-b", "bin", "zy-mail.js"), "utf8"), "console.log('fixture')\n");
  assert.equal(existsSync(join(stageDir, "package.json")), false, "npm's project metadata is not part of the runtime");
  assert.equal(existsSync(join(stageDir, "package-lock.json")), false);
});

test("a package without the carrier keeps resolving its caret range", async () => {
  const registry = await startRegistry();
  const directory = join(home, "legacy");
  const packagePath = await makeTarball(directory, "fixture-b", "1.0.0", {
    dependencies: { "fixture-c": "^1.0.0" },
  });

  await defaultInstallPackage({
    stageDir: join(directory, "stage"),
    packagePath,
    version: "1.0.0",
    registry: registry.origin,
    env: npmEnvironment(join(directory, "npm-cache")),
  });

  const installed = JSON.parse(readFileSync(join(directory, "stage", "node_modules", "fixture-c", "package.json"), "utf8"));
  assert.equal(installed.version, "1.1.0");
});

test("substituted registry bytes fail the lock's integrity check", async () => {
  const registry = await startRegistry({ tampered: true });
  const directory = join(home, "tampered");
  const lock = packageLock({
    name: "fixture-b",
    version: "1.0.0",
    dependency: "fixture-c",
    dependencyVersion: "1.0.0",
    // The carrier records the public host; the installer rewrites it to the
    // selected mirror, and the digest still describes the genuine bytes.
    resolved: "https://registry.npmjs.org/fixture-c/-/fixture-c-1.0.0.tgz",
    integrity: digest(tarballs.c100),
  });
  const packagePath = await makeTarball(directory, "fixture-b", "1.0.0", {
    dependencies: { "fixture-c": "^1.0.0" },
    lock,
  });

  await assert.rejects(defaultInstallPackage({
    stageDir: join(directory, "stage"),
    packagePath,
    version: "1.0.0",
    registry: registry.origin,
    env: npmEnvironment(join(directory, "npm-cache")),
  }), /EINTEGRITY|integrity|RUNTIME_INSTALL_FAILED/u);
});
