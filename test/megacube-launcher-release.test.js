process.env.ZYMAIL_MEGACUBE_REGISTRY_ORIGIN = "https://registry.example.test:18443";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { link, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { stageReleaseLaunchers, verifyReleaseLaunchers } from "../.agents/skills/zymail-megacube-release/scripts/launchers.mjs";
import { publishCandidate, runRelease } from "../.agents/skills/zymail-megacube-release/scripts/publish.mjs";
import { launcherRevisionDownloadBase } from "../scripts/lib/release-launcher-location.js";

const launcherNames = ["Zy-Mail-install.sh", "Zy-Mail-install.ps1"];
const releaseArgs = [
  "--directory", join(tmpdir(), "unused-artifacts"), "--version", "1.18.28", "--expected-dev", "1.18.27",
  "--key-id", "test", "--public-key", join(tmpdir(), "unused-key.pem"), "--ca-file", join(tmpdir(), "unused-ca.pem"),
];
const fixtureRegistry = "https://registry.example.invalid/zymail-registry/";
const fixtureEnv = {
  ZYMAIL_MEGACUBE_READER_PASSWORD: "fixture-reader-password",
  ZYMAIL_MEGACUBE_PUBLISHER_PASSWORD: "fixture-publisher-password",
};

test("a new MegaCube release requires a launcher delivery lane before reading npm artifacts or authenticating", async () => {
  assert.deepEqual(await runRelease(releaseArgs, fixtureEnv, fixtureRegistry, assert.fail), {
    status: "failed", phase: "launcher_local_verification", code: "MEGACUBE_LAUNCHERS_REQUIRED",
  });
});

test("launcher flags require exactly one delivery lane and do not apply to read-dev", async () => {
  const local = ["--launcher-directory", join(tmpdir(), "launcher-build")];
  const managed = ["--launcher-readback-directory", join(tmpdir(), "launcher-received")];
  for (const args of [[...releaseArgs, ...local], [...releaseArgs, ...managed],
    [...releaseArgs, ...local, ...managed, "--launcher-https"],
    [...releaseArgs, ...local, ...managed, "--launcher-version", "1.18.27"],
    ["--read-dev", "--ca-file", join(tmpdir(), "unused-ca.pem"), ...local, "--launcher-https"]]) {
    assert.deepEqual(await runRelease(args, fixtureEnv, fixtureRegistry, assert.fail), {
      status: "failed", phase: "input", code: "MEGACUBE_INPUT_INVALID",
    });
  }
});

test("an older release remains verifiable with just a reader and no launcher delivery", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "zymail-legacy-verification-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const args = [
    "--verify-only", "--authenticated-read", "--directory", root, "--version", "1.18.27", "--key-id", "test",
    "--public-key", join(root, "unused-key.pem"), "--ca-file", join(root, "unused-ca.pem"),
  ];
  assert.deepEqual(await runRelease(args, {
    ZYMAIL_MEGACUBE_READER_PASSWORD: fixtureEnv.ZYMAIL_MEGACUBE_READER_PASSWORD,
  }, fixtureRegistry, assert.fail), {
    status: "failed", phase: "local_verification", code: "MEGACUBE_OPERATION_FAILED",
  });
});

test("only historical readback accepts the earlier standalone launcher names", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "zymail-previous-launchers-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previous = ["install.sh", "setup.ps1"];
  for (const name of previous) await writeFile(join(root, name), name);
  await assert.rejects(stageReleaseLaunchers(root), { code: "MEGACUBE_LAUNCHER_FILE_INVALID" });
  const historical = await stageReleaseLaunchers(root, { allowPreviousNames: true });
  assert.deepEqual(historical.map(({ name }) => name), previous);
  for (const name of launcherNames) await writeFile(join(root, name), name);
  const current = await stageReleaseLaunchers(root, { allowPreviousNames: true });
  assert.deepEqual(current.map(({ name }) => name), launcherNames);
});

test("managed launcher verification compares both files and rejects reuse of the source file", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "zymail-launcher-release-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "original");
  const readbackDirectory = join(root, "readback");
  await mkdir(directory);
  await mkdir(readbackDirectory);
  for (const name of launcherNames) {
    await writeFile(join(directory, name), name);
    await writeFile(join(readbackDirectory, name), name);
  }
  const launchers = await stageReleaseLaunchers(directory);
  const verify = (output) => verifyReleaseLaunchers({ launchers, readbackDirectory: output });
  const receipt = await verify(readbackDirectory);
  assert.equal(receipt.delivery, "managed_distribution");
  assert.match(receipt.revision, /^[a-f0-9]{64}$/u);
  assert.equal((await verify(readbackDirectory)).revision, receipt.revision);
  assert.deepEqual(receipt.artifacts.map(({ name, bytes }) => ({ name, bytes })),
    launcherNames.map((name) => ({ name, bytes: name.length })));
  await assert.rejects(verify(directory), { code: "MEGACUBE_LAUNCHER_READBACK_NOT_INDEPENDENT", launcher: "Zy-Mail-install.sh" });

  await writeFile(join(readbackDirectory, "Zy-Mail-install.ps1"), "ZY-MAIL-INSTALL.PS1");
  await assert.rejects(verify(readbackDirectory), { code: "MEGACUBE_LAUNCHER_DIGEST_MISMATCH", launcher: "Zy-Mail-install.ps1" });
  await rm(join(readbackDirectory, "Zy-Mail-install.ps1"));
  await assert.rejects(verify(readbackDirectory), { code: "MEGACUBE_LAUNCHER_FILE_INVALID", launcher: "Zy-Mail-install.ps1" });
  await link(join(directory, "Zy-Mail-install.ps1"), join(readbackDirectory, "Zy-Mail-install.ps1"));
  await assert.rejects(verify(readbackDirectory), { code: "MEGACUBE_LAUNCHER_READBACK_NOT_INDEPENDENT", launcher: "Zy-Mail-install.ps1" });
});

test("the existing MegaCube revision can still be audited through its original directory", () => {
  const origin = "https://registry.example.test:18443";
  const revision = "b59c270cae13ce328084704123708f5c1df5e2c6b2564ccf828a1eb8d8976e26";
  const options = { registryUrl: `${origin}/zymail-registry/`, channel: "development", revision };
  assert.equal(launcherRevisionDownloadBase(options), `${origin}/zymail-install/development/1.21.1`);
  assert.equal(launcherRevisionDownloadBase({ ...options, channel: "production" }),
    `${origin}/zymail-install/production/${revision}`);
  assert.throws(() => launcherRevisionDownloadBase({ ...options, launcherVersion: "../escape" }), /LAUNCHER_VERSION_INVALID/u);
});

test("public launcher verification uses the requested legacy directory and rejects redirects and changed bytes", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "zymail-launcher-https-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const name of launcherNames) await writeFile(join(directory, name), name);
  const launchers = await stageReleaseLaunchers(directory);
  const version = "1.18.28";
  const ca = Buffer.from("fixture CA");
  const urls = launcherNames.map((name) => `https://registry.example.invalid/zymail-install/development/${version}/${name}`);
  for (const responses of [
    [{ statusCode: 200 }, { statusCode: 200 }],
    [{ statusCode: 302, location: "https://elsewhere.example.invalid" }],
    [{ statusCode: 200 }, { statusCode: 200, body: "ZY-MAIL-INSTALL.PS1" }],
    [{ statusCode: 200, body: "Zy-Mail-install.sh\n" }],
  ]) {
    let requests = 0;
    const verification = verifyReleaseLaunchers({
      launchers, registryUrl: fixtureRegistry, channel: "development", launcherVersion: version, ca,
      requestHttps(url, options, onResponse) {
        const index = requests++;
        assert.equal(url.href, urls[index]);
        assert.equal(options.ca, ca);
        assert.equal(options.rejectUnauthorized, true);
        assert.equal(options.agent, false);
        assert.equal(options.method, "GET");
        assert.equal(options.headers.authorization, undefined);
        const { statusCode, body = launcherNames[index], location } = responses[index];
        const request = new EventEmitter();
        request.end = () => onResponse(Object.assign(Readable.from([Buffer.from(body)]), {
          statusCode, headers: { location },
        }));
        return request;
      },
    });
    const redirect = responses.find(({ statusCode }) => statusCode !== 200);
    const changed = responses.findIndex(({ body }) => body !== undefined);
    if (redirect) await assert.rejects(verification, { code: "MEGACUBE_LAUNCHER_HTTP_ERROR", status: 302 });
    else if (changed >= 0) await assert.rejects(verification,
      { code: "MEGACUBE_LAUNCHER_DIGEST_MISMATCH", launcher: launcherNames[changed] });
    else {
      const receipt = await verification;
      assert.equal(receipt.delivery, "public_https");
      assert.deepEqual(receipt.artifacts.map(({ url }) => url), urls);
    }
    assert.equal(requests, responses.length);
  }
});

test("public launcher verification addresses the launcher revision by default", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "zymail-launcher-revision-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const name of launcherNames) await writeFile(join(directory, name), name);
  const receipt = await verifyReleaseLaunchers({
    launchers: await stageReleaseLaunchers(directory), registryUrl: fixtureRegistry, channel: "development",
    requestHttps(url, _options, respond) {
      const request = new EventEmitter();
      request.end = () => {
        respond(Object.assign(Readable.from([Buffer.from(url.pathname.split("/").at(-1))]), { statusCode: 200 }));
      };
      return request;
    },
  });
  assert.match(receipt.revision, /^[a-f0-9]{64}$/u);
  assert.deepEqual(receipt.artifacts.map(({ url }) => url), launcherNames.map(
    (name) => `https://registry.example.invalid/zymail-install/development/${receipt.revision}/${name}`,
  ));
});

test("MegaCube verifies launcher delivery after the signed packages and before rechecking dev", async () => {
  for (const canPromote of [false, true]) {
    const events = [];
    let dev = "1.18.27";
    const version = "1.18.28";
    const launcherReceipt = { delivery: "managed_distribution", artifacts: [] };
    const candidate = publishCandidate({
      artifacts: ["application", "unix", "windows", "index"], version, expected: dev,
      resolveDev: () => { events.push("dev"); return dev; },
      download: (name) => { events.push(name); return true; },
      publish: assert.fail,
      verify: () => { events.push("signature"); return "index-digest"; },
      verifyLaunchers() {
        events.push("launchers");
        if (canPromote) return launcherReceipt;
        throw Object.assign(new Error("launcher readback mismatch"), { code: "MEGACUBE_LAUNCHER_DIGEST_MISMATCH" });
      },
      verifyAcceptance(checked) {
        assert.deepEqual(checked, { indexSha256: "index-digest", launchers: launcherReceipt });
        events.push("acceptance");
        return { status: "accepted" };
      },
      promote: () => { events.push("promote"); dev = version; },
    });
    const expected = ["dev", "application", "unix", "windows", "index", "signature", "launchers"];
    if (canPromote) {
      assert.equal((await candidate).launchers, launcherReceipt);
      expected.push("acceptance", "dev", "promote", "dev");
    } else {
      await assert.rejects(candidate, { code: "MEGACUBE_LAUNCHER_DIGEST_MISMATCH" });
      assert.equal(dev, "1.18.27");
    }
    assert.deepEqual(events, expected);
  }
});

test("the formal terminal modes share the unified release receipt and require explicit evidence", { skip: process.platform === "win32" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "zymail-terminal-delivery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const driver = join(root, "driver.cjs");
  const terminal = fileURLToPath(new URL("../.agents/skills/zymail-megacube-release/scripts/terminal-release.sh", import.meta.url));
  const environment = join(root, "environment");
  const evidence = join(root, "smoke.json");
  const digest = "a".repeat(64);
  await mkdir(bin);
  await writeFile(environment, "");
  await writeFile(join(bin, "node"), '#!/bin/sh\nexec "$FIXTURE_NODE" "$FIXTURE_DRIVER" "$@"\n', { mode: 0o700 });
  await writeFile(driver, `
const assert = require("node:assert/strict");
const { basename, join } = require("node:path");
const [script, phase, ...args] = process.argv.slice(2);
assert.equal(basename(script), "release-private.js");
const option = (key) => args[args.indexOf(key) + 1];
assert.equal(option("--release-root"), process.env.FIXTURE_ROOT);
assert.equal(option("--env-file"), join(process.env.FIXTURE_ROOT, "environment"));
assert.equal(option("--expected-index-tag"), "latest");
assert.equal(phase, process.env.FIXTURE_PHASE);
if (phase === "deliver") assert.equal(option("--evidence"), join(process.env.FIXTURE_ROOT, "smoke.json"));
else assert.equal(option("--authorize"), "a".repeat(64));
console.log(JSON.stringify({ status: phase, receipt: "release-job.json" }));
`);
  const run = (mode, phase, extra = []) => spawnSync("/bin/sh", [terminal, "--mode", mode, "--release-root", root,
    "--env-file", environment, ...extra], {
    encoding: "utf8", env: {
      PATH: `${bin}:${process.env.PATH}`, FIXTURE_NODE: process.execPath, FIXTURE_DRIVER: driver,
      FIXTURE_ROOT: root, FIXTURE_PHASE: phase, ZYMAIL_MEGACUBE_PUBLISHER_PASSWORD: "fixture",
    },
  });
  assert.notEqual(run("latest", "promote").status, 0);
  assert.notEqual(run("deliver", "deliver").status, 0);
  for (const [mode, phase, extra] of [
    ["latest", "promote", ["--authorize", digest]], ["deliver", "deliver", ["--evidence", evidence]],
    ["rollback", "rollback", ["--authorize", digest]],
  ]) {
    const result = run(mode, phase, extra);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { status: phase, receipt: "release-job.json" });
  }
});

test("savePublicReadback persists verified launcher bytes and skips saving on digest mismatch", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "zymail-launcher-save-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const name of launcherNames) await writeFile(join(directory, name), `${name}-payload`);
  const launchers = await stageReleaseLaunchers(directory);

  const saved = new Map();
  const receipt = await verifyReleaseLaunchers({
    launchers, registryUrl: fixtureRegistry, channel: "development",
    savePublicReadback: (name, bytes) => { saved.set(name, bytes.toString("utf8")); },
    requestHttps(url, _options, respond) {
      const name = url.pathname.split("/").at(-1);
      const request = new EventEmitter();
      request.end = () => respond(Object.assign(Readable.from([Buffer.from(`${name}-payload`)]), { statusCode: 200 }));
      return request;
    },
  });
  assert.equal(receipt.delivery, "public_https");
  assert.deepEqual(saved.get("Zy-Mail-install.sh"), "Zy-Mail-install.sh-payload");
  assert.deepEqual(saved.get("Zy-Mail-install.ps1"), "Zy-Mail-install.ps1-payload");

  const rejected = new Map();
  await assert.rejects(verifyReleaseLaunchers({
    launchers, registryUrl: fixtureRegistry, channel: "development",
    savePublicReadback: (name, bytes) => { rejected.set(name, bytes.toString("utf8")); },
    requestHttps(_url, _options, respond) {
      const request = new EventEmitter();
      request.end = () => respond(Object.assign(Readable.from([Buffer.from("corrupted")]), { statusCode: 200 }));
      return request;
    },
  }), { code: "MEGACUBE_LAUNCHER_DIGEST_MISMATCH", launcher: "Zy-Mail-install.sh" });
  assert.equal(rejected.size, 0);
});
