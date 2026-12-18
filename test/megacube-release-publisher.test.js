import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const testHome = await mkdtemp(join(tmpdir(), "zymail-publisher-tests-"));
process.env.ZYMAIL_HOME = testHome;
after(() => rm(testHome, { recursive: true, force: true }));
const { publishCandidate, runRelease } = await import("../.agents/skills/zymail-megacube-release/scripts/publish.mjs");

function fixture({ initial = "1.18.24", version = "1.18.25", missing = [], onVerify, failAfterUpload } = {}) {
  const events = [];
  const artifacts = ["application", "unix", "windows", "dsh-coremail", "index"];
  const pending = new Set(missing);
  let current = initial;
  const input = {
    artifacts, expected: initial, version,
    resolveDev() {
      events.push("read-dev");
      return current;
    },
    download(artifact, { allowMissing }) {
      events.push(`read-${artifact}`);
      if (!allowMissing && artifact === failAfterUpload) {
        throw Object.assign(new Error("digest mismatch"), { code: "UPDATE_REGISTRY_DIGEST_MISMATCH" });
      }
      return !pending.has(artifact);
    },
    publish(artifact) {
      events.push(`publish-${artifact}`);
      pending.delete(artifact);
    },
    verify() {
      events.push("verify");
      current = onVerify ?? current;
      return "fixture-index-sha256";
    },
    verifyAcceptance() {
      events.push("verify-acceptance");
      return { status: "accepted" };
    },
    promote() {
      events.push("promote");
      current = version;
    },
  };
  return { input, events };
}

test("MegaCube verifies all five exact versions while staging and promotes only after launcher acceptance", async () => {
  const { input, events } = fixture({ missing: ["windows"] });
  assert.deepEqual(await publishCandidate({ ...input, stageOnly: true }), {
    before: "1.18.24", after: "1.18.24", indexSha256: "fixture-index-sha256", publishedCount: 1,
  });
  assert.deepEqual(events, [
    "read-dev", "read-application", "read-unix", "read-windows", "read-dsh-coremail", "read-index",
    "publish-windows", "read-windows", "verify", "read-dev",
  ]);
  events.length = 0;
  assert.deepEqual(await publishCandidate(input), {
    before: "1.18.24", after: "1.18.25", indexSha256: "fixture-index-sha256", publishedCount: 0,
    acceptance: { status: "accepted" },
  });
  assert.deepEqual(events, [
    "read-dev", "read-application", "read-unix", "read-windows", "read-dsh-coremail", "read-index",
    "verify", "verify-acceptance", "read-dev", "promote", "read-dev",
  ]);
});

test("MegaCube resumes a transient readback on the same upload while staging", async () => {
  const { input, events } = fixture({ missing: ["windows"] });
  const download = input.download;
  let postUploadReads = 0;
  input.download = (artifact, options) => {
    if (artifact === "windows" && !options.allowMissing) {
      postUploadReads++;
      if (postUploadReads === 1) {
        throw Object.assign(new Error("connection reset"), { code: "UPDATE_REGISTRY_NETWORK" });
      }
    }
    return download(artifact, options);
  };

  const receipt = await publishCandidate({ ...input, stageOnly: true });

  assert.equal(receipt.publishedCount, 1);
  assert.equal(receipt.after, "1.18.24");
  assert.equal(postUploadReads, 2);
  assert.equal(events.filter((event) => event === "publish-windows").length, 1);
  assert.ok(events.includes("verify") && !events.includes("promote"));
});

test("MegaCube retries a transient read once and keeps dev untouched if it still fails", async () => {
  const { input, events } = fixture({ missing: ["windows"] });
  const download = input.download;
  let postUploadReads = 0;
  input.download = (artifact, options) => {
    if (artifact === "windows" && !options.allowMissing) {
      postUploadReads++;
      throw Object.assign(new Error("readback timed out"), { code: "UPDATE_REGISTRY_TIMEOUT" });
    }
    return download(artifact, options);
  };

  await assert.rejects(publishCandidate({ ...input, stageOnly: true }), { code: "UPDATE_REGISTRY_TIMEOUT" });

  assert.equal(postUploadReads, 2);
  assert.equal(events.filter((event) => event === "publish-windows").length, 1);
  assert.equal(events.includes("promote"), false);
});

test("MegaCube recovers a transient dev read after issuing one promotion", async () => {
  const { input, events } = fixture();
  const resolveDev = input.resolveDev;
  let readsAfterPromotion = 0;
  input.resolveDev = () => {
    if (events.includes("promote") && ++readsAfterPromotion === 1) {
      throw Object.assign(new Error("upstream unavailable"), { status: 503 });
    }
    return resolveDev();
  };

  const receipt = await publishCandidate(input);

  assert.equal(receipt.after, "1.18.25");
  assert.equal(readsAfterPromotion, 2);
  assert.equal(events.filter((event) => event === "promote").length, 1);
});

test("MegaCube requires a resumed job to reconcile an ambiguous write on the registry", async () => {
  const { input, events } = fixture();
  const promote = input.promote;
  input.promote = () => {
    promote();
    throw Object.assign(new Error("connection reset after request"), { code: "ECONNRESET" });
  };

  await assert.rejects(publishCandidate(input), { code: "ECONNRESET" });
  assert.equal(events.filter((event) => event === "promote").length, 1);

  const resumed = await publishCandidate(input);

  assert.equal(resumed.before, "1.18.25");
  assert.equal(resumed.after, "1.18.25");
  assert.equal(resumed.publishedCount, 0);
  assert.equal(events.filter((event) => event === "promote").length, 1);
});

test("MegaCube refuses promotion on readback failure and on dev drift", async () => {
  const badPayload = fixture({ missing: ["windows"], failAfterUpload: "windows" });
  await assert.rejects(publishCandidate({ ...badPayload.input, stageOnly: true }), /digest mismatch/u);
  assert.equal(badPayload.events.includes("verify"), false);
  assert.equal(badPayload.events.includes("promote"), false);
  assert.equal(badPayload.events.filter((event) => event === "read-windows").length, 2);

  const movedDev = fixture({ onVerify: "1.18.26" });
  await assert.rejects(publishCandidate(movedDev.input), { code: "MEGACUBE_DEV_CHANGED" });
  assert(movedDev.events.includes("verify"));
  assert.equal(movedDev.events.includes("promote"), false);
});

test("MegaCube refuses promotion without staged artifacts and accepted launcher runs", async () => {
  const unstaged = fixture({ missing: ["index"] });
  await assert.rejects(publishCandidate(unstaged.input), { code: "MEGACUBE_ARTIFACT_MISSING" });
  assert.equal(unstaged.events.includes("publish-index"), false);

  const missingAcceptance = fixture();
  delete missingAcceptance.input.verifyAcceptance;
  await assert.rejects(publishCandidate(missingAcceptance.input), { code: "MEGACUBE_ACCEPTANCE_REQUIRED" });
  assert.equal(missingAcceptance.events.includes("promote"), false);

  const rejected = fixture();
  rejected.input.verifyAcceptance = async () => {
    throw Object.assign(new Error("mismatched launcher"), { code: "MEGACUBE_ACCEPTANCE_INVALID" });
  };
  await assert.rejects(publishCandidate(rejected.input), { code: "MEGACUBE_ACCEPTANCE_INVALID" });
  assert.equal(rejected.events.includes("promote"), false);
});

test("MegaCube retries verify the current release without publication or tag updates", async () => {
  const { input, events } = fixture({ initial: "1.18.25" });
  assert.equal((await publishCandidate({ ...input, expected: "1.18.24" })).publishedCount, 0);
  assert.deepEqual(events, [
    "read-dev", "read-application", "read-unix", "read-windows", "read-dsh-coremail", "read-index", "verify", "verify-acceptance",
    "read-dev", "read-dev",
  ]);
});

test("MegaCube fails without injected credentials before reading artifacts or invoking helpers", async () => {
  assert.deepEqual(await runRelease([
    "--directory", "/unused-artifacts", "--version", "1.18.25", "--expected-dev", "1.18.24",
    "--key-id", "test", "--public-key", "/unused-key", "--ca-file", "/unused-ca",
  ], { ZYMAIL_MEGACUBE_KEYCHAIN_HELPER: "obsolete-helper" }, "https://127.0.0.1:1/", assert.fail), {
    status: "failed", phase: "credentials", code: "MEGACUBE_CREDENTIALS_NOT_PROVISIONED",
  });
});

test("MegaCube prefers the injected publisher credential over a configured credential directory", async (t) => {
  const emptyLaunchers = await mkdtemp(join(tmpdir(), "zymail-empty-launchers-"));
  t.after(() => rm(emptyLaunchers, { recursive: true, force: true }));
  assert.deepEqual(await runRelease([
    "--directory", "/unused-artifacts", "--version", "1.18.26", "--expected-dev", "1.18.25",
    "--key-id", "test", "--public-key", "/unused-key", "--ca-file", "/unused-ca",
    "--launcher-directory", emptyLaunchers, "--launcher-readback-directory", emptyLaunchers, "--stage-only",
  ], {
    ZYMAIL_MEGACUBE_PUBLISHER_PASSWORD: "fixture-publisher-password",
    CREDENTIALS_DIRECTORY: "unused-credential-directory",
  }, "https://127.0.0.1:1/", assert.fail), {
    status: "failed", phase: "launcher_local_verification", code: "MEGACUBE_LAUNCHER_FILE_INVALID",
    launcher: "Zy-Mail-install.sh",
  });
});

test("MegaCube reads dev without using credentials and reports a closed registry", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "zymail-anonymous-dev-test-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const caFile = join(folder, "fixture-ca.pem");
  await writeFile(caFile, "fixture CA");
  const registryUrl = "https://registry.example.invalid/zymail-registry/";
  for (const statusCode of [200, 401, 403, 404]) {
    const receipt = await runRelease(["--read-dev", "--ca-file", caFile], {
      ZYMAIL_MEGACUBE_PUBLISHER_PASSWORD: "fixture-publisher-password",
      ZYMAIL_MEGACUBE_READER_PASSWORD: "fixture-reader-password",
    }, registryUrl, assert.fail, ({ config, getCredential }) => {
      assert.equal(config.registryUrl, registryUrl);
      assert.equal(config.credential, null);
      assert.equal(getCredential, undefined);
      return { resolveIndexVersion() {
        if (statusCode === 200) return "1.18.27";
        const code = statusCode === 404 ? "UPDATE_REGISTRY_NOT_FOUND" : "UPDATE_REGISTRY_AUTH_REQUIRED";
        throw Object.assign(new Error(code), { code, statusCode });
      } };
    });
    if (statusCode === 401 || statusCode === 403) {
      assert.deepEqual(receipt, {
        status: "failed", phase: "dev_readback", code: "MEGACUBE_ANONYMOUS_READ_REQUIRED", http_status: statusCode,
      });
    } else {
      assert.deepEqual(receipt, {
        status: "read", channel: "development", tag: "dev", dev: statusCode === 200 ? "1.18.27" : null,
      });
    }
  }
});

test("MegaCube can audit the private legacy lane with an explicit reader identity", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "zymail-read-dev-test-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const caFile = join(folder, "fixture-ca.pem");
  await writeFile(caFile, "fixture CA");
  const registryUrl = "https://registry.example.invalid/zymail-registry/";
  const identityPath = "-/user/org.couchdb.user:reader";
  const env = { ZYMAIL_MEGACUBE_READER_PASSWORD: "fixture-reader-password" };

  for (const dev of ["1.18.27", null]) {
    const requests = [];
    const requestRegistry = async (url, path, options) => {
      assert.equal(url, registryUrl);
      assert.equal(options.ca.toString(), "fixture CA");
      requests.push([options.method ?? "GET", path]);
      if (path === identityPath) {
        assert.equal(options.body.name, "reader");
        return { token: "fixture-reader-token" };
      }
      assert.equal(options.authorization, "Bearer fixture-reader-token");
      if (path === "-/whoami") return { username: "reader" };
      assert.fail("Unexpected publisher request");
    };
    const openReader = ({ config, getCredential }) => {
      assert.deepEqual(config.credential, { service: "megacube-release", account: "reader" });
      assert.equal(getCredential(), "fixture-reader-token");
      return { resolveIndexVersion() {
        if (dev === null) throw Object.assign(new Error("tag missing"), { code: "UPDATE_REGISTRY_NOT_FOUND" });
        return dev;
      } };
    };
    const args = ["--read-dev", "--authenticated-read", "--ca-file", caFile];
    assert.deepEqual(await runRelease(args, env, registryUrl, requestRegistry, openReader), {
      status: "read", channel: "development", tag: "dev", dev,
    });
    assert.deepEqual(requests, [["PUT", identityPath], ["GET", "-/whoami"]]);
  }
});

test("MegaCube forbids using the authenticated audit lane to promote a release", async () => {
  assert.deepEqual(await runRelease([
    "--authenticated-read", "--directory", "/unused-artifacts", "--version", "1.18.25", "--expected-dev", "1.18.24",
    "--key-id", "test", "--public-key", "/unused-key", "--ca-file", "/unused-ca",
  ], {}, "https://127.0.0.1:1/", assert.fail), {
    status: "failed", phase: "input", code: "MEGACUBE_INPUT_INVALID",
  });
});

test("MegaCube rejects combining read-dev with publication arguments before authentication", async () => {
  assert.deepEqual(await runRelease([
    "--read-dev", "--ca-file", join(tmpdir(), "unused-ca.pem"), "--expected-dev", "1.18.26",
  ], {}, "https://registry.example.invalid/"), {
    status: "failed", phase: "input", code: "MEGACUBE_INPUT_INVALID",
  });
});

test("MegaCube can preflight all five exact versions anonymously before building", async (t) => {
  const caFile = join(testHome, "preflight-ca.pem");
  await writeFile(caFile, "fixture CA");
  const registryUrl = "https://registry.example.invalid/zymail-registry/";
  const version = "1.21.5";
  const args = ["--preflight-registry", "--version", version, "--ca-file", caFile];
  const packages = [
    "zymail", "@zymail-release/install-unix", "@zymail-release/install-windows", "dsh-coremail", "@zymail-release/index",
  ];
  const routes = [
    "zymail", "@zymail-release%2finstall-unix", "@zymail-release%2finstall-windows", "dsh-coremail", "@zymail-release%2findex",
  ].map((name) => `${name}/${version}`);
  await t.test("distinguishes exact manifests from versions that have yet to be published", async () => {
    const requests = [];
    const before = await readdir(testHome);
    const receipt = await runRelease(args, { CREDENTIALS_DIRECTORY: "unused-credentials" }, registryUrl,
      (url, path, options) => {
        assert.equal(url, registryUrl);
        assert.equal(options.ca.toString(), "fixture CA");
        assert.equal(options.method, "GET");
        assert.equal(options.authorization, undefined);
        assert.equal(options.body, undefined);
        requests.push(path);
        const name = packages[routes.indexOf(path)];
        assert.ok(name);
        if (name === "dsh-coremail") throw Object.assign(new Error("private registry response"), { status: 404 });
        return { name, version };
      }, assert.fail);
    assert.deepEqual(requests, routes);
    assert.deepEqual(receipt, {
      status: "preflight_passed", channel: "development", version,
      packages: packages.map((name) => ({ name, status: name === "dsh-coremail" ? "absent" : "readable" })),
    });
    assert.deepEqual(await readdir(testHome), before);
  });
  for (const status of [401, 403]) {
    await t.test(`locates a denied package and redacts HTTP ${status} details`, async () => {
      const receipt = await runRelease(args, {}, registryUrl, (_url, path) => {
        const name = packages[routes.indexOf(path)];
        if (name === "@zymail-release/install-windows") {
          throw Object.assign(new Error("private registry response"), status === 401 ? { status } : { statusCode: status });
        }
        return { name, version };
      }, assert.fail);
      assert.deepEqual(receipt, {
        status: "failed", phase: "registry_preflight", code: "MEGACUBE_ANONYMOUS_READ_REQUIRED",
        package: "@zymail-release/install-windows", http_status: status,
      });
    });
  }
  await t.test("requires both the requested package name and version", async () => {
    for (const manifest of [{ name: "different", version }, { name: "zymail", version: "1.21.4" }]) {
      assert.deepEqual(await runRelease(args, {}, registryUrl, () => manifest, assert.fail), {
        status: "failed", phase: "registry_preflight", code: "MEGACUBE_REGISTRY_MANIFEST_INVALID", package: "zymail",
      });
    }
  });
  await t.test("rejects unsupported options before touching the registry", async () => {
    const invalid = [
      ...["--read-dev", "--stage-only", "--verify-only", "--status", "--authenticated-read", "--historical-four-pack"]
        .map((flag) => [...args, flag]),
      ...["--directory", "--expected-dev", "--public-key", "--key-id", "--launcher-directory", "--acceptance-directory",
        "--set-latest"].map((flag) => [...args, flag, caFile]),
      ["--preflight-registry", "--ca-file", caFile],
      ["--preflight-registry", "--version", version],
    ];
    for (const invalidArgs of invalid) {
      assert.deepEqual(await runRelease(invalidArgs, {}, registryUrl, assert.fail, assert.fail), {
        status: "failed", phase: "input", code: "MEGACUBE_INPUT_INVALID",
      });
    }
    assert.deepEqual(await runRelease(["--preflight-registry", "--version", "1.21.5-rc.1", "--ca-file", caFile],
      {}, registryUrl, assert.fail, assert.fail), {
      status: "failed", phase: "input", code: "UPGRADE_SOURCE_UNSUPPORTED",
    });
  });
});

test("MegaCube registry preflight CLI skips the writer lock and exits with one sanitized receipt", async () => {
  const home = join(testHome, "preflight-cli-home");
  const temp = join(testHome, "preflight-cli-temp");
  await mkdir(home, { mode: 0o700 });
  await mkdir(temp, { mode: 0o700 });
  const publisher = fileURLToPath(new URL("../.agents/skills/zymail-megacube-release/scripts/publish.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [publisher, "--preflight-registry", "--version", "1.21.5",
    "--ca-file", join(temp, "missing-ca.pem")], {
    encoding: "utf8",
    env: { HOME: home, ZYMAIL_HOME: join(home, ".zymail"), XDG_DATA_HOME: join(home, ".local", "share"), TMPDIR: temp },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  assert.deepEqual(JSON.parse(result.stdout), {
    status: "failed", phase: "registry_preflight", code: "MEGACUBE_OPERATION_FAILED",
  });
  assert.deepEqual(await readdir(home), []);
  assert.deepEqual(await readdir(temp), []);
});

function latestRegistry(initial) {
  const tags = new Map(Object.entries(initial));
  const requests = [];
  const request = async (url, path, options) => {
    const method = options.method ?? "GET";
    requests.push([method, path]);
    if (path === "-/user/org.couchdb.user:publisher") {
      assert.equal(method, "PUT");
      return { token: "fixture-publisher-token" };
    }
    if (path === "-/whoami") {
      assert.equal(options.authorization, "Bearer fixture-publisher-token");
      return { username: "publisher" };
    }
    const tagsMatch = /^-\/package\/(.+)\/dist-tags$/u.exec(path);
    if (tagsMatch) return { latest: tags.get(decodeURIComponent(tagsMatch[1])) };
    const putMatch = /^-\/package\/(.+)\/dist-tags\/latest$/u.exec(path);
    if (putMatch) {
      assert.equal(method, "PUT");
      tags.set(decodeURIComponent(putMatch[1]), options.body);
      return null;
    }
    assert.equal(method, "GET");
    assert.match(path, /^(?:@zymail-release%2f[a-z-]+|zymail|dsh-coremail)\/\d+\.\d+\.\d+$/u);
    return {};
  };
  return { tags, requests, request };
}

test("MegaCube refuses to write latest from the standalone publisher without delivery evidence", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "zymail-latest-test-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const caFile = join(folder, "fixture-ca.pem");
  await writeFile(caFile, "fixture CA");
  const registryUrl = "https://registry.example.invalid/zymail-registry/";
  const names = ["zymail", "@zymail-release/install-unix", "@zymail-release/install-windows", "dsh-coremail", "@zymail-release/index"];
  const before = Object.fromEntries(names.map((name) => [name, "1.18.23"]));
  const { tags, requests, request } = latestRegistry(before);
  assert.deepEqual(await runRelease(["--set-latest", "1.20.4", "--ca-file", caFile],
    { ZYMAIL_MEGACUBE_PUBLISHER_PASSWORD: "fixture-publisher-password" }, registryUrl, request), {
    status: "failed", phase: "latest_readback", code: "MEGACUBE_LATEST_USE_PRIVATE_RELEASE",
  });
  assert.deepEqual(Object.fromEntries(tags), before);
  assert.deepEqual(requests.filter(([method]) => method === "PUT"), []);
});

test("MegaCube reports latest_current without credentials or writes", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "zymail-latest-current-test-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const caFile = join(folder, "fixture-ca.pem");
  await writeFile(caFile, "fixture CA");
  const names = ["zymail", "@zymail-release/install-unix", "@zymail-release/install-windows", "dsh-coremail", "@zymail-release/index"];
  const current = Object.fromEntries(names.map((name) => [name, "1.20.4"]));
  const { requests, request } = latestRegistry(current);
  assert.deepEqual(await runRelease(["--set-latest", "1.20.4", "--ca-file", caFile], {},
    "https://registry.example.invalid/zymail-registry/", request), {
    status: "latest_current", version: "1.20.4", tag: "latest", before: current, after: current,
  });
  assert.deepEqual(requests.filter(([method]) => method === "PUT"), []);
});

test("MegaCube refuses to move latest backwards or to an unpublished version", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "zymail-latest-guard-test-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const caFile = join(folder, "fixture-ca.pem");
  await writeFile(caFile, "fixture CA");
  const registryUrl = "https://registry.example.invalid/zymail-registry/";
  const names = ["zymail", "@zymail-release/install-unix", "@zymail-release/install-windows", "dsh-coremail", "@zymail-release/index"];
  const current = Object.fromEntries(names.map((name) => [name, "1.20.4"]));
  const downgrade = latestRegistry(current);
  assert.deepEqual(await runRelease(["--set-latest", "1.20.3", "--ca-file", caFile], {},
    registryUrl, downgrade.request), {
    status: "failed", phase: "latest_readback", code: "MEGACUBE_LATEST_DOWNGRADE",
  });
  const missing = latestRegistry(Object.fromEntries(names.map((name) => [name, "1.18.23"])));
  const request = async (url, path, options) => {
    if (/-package\/.+\/dist-tags$/u.test(path)) return { latest: "1.18.23" };
    if (path === "dsh-coremail/1.20.4") throw Object.assign(new Error("not found"), { status: 404 });
    return missing.request(url, path, options);
  };
  assert.deepEqual(await runRelease(["--set-latest", "1.20.4", "--ca-file", caFile],
    { ZYMAIL_MEGACUBE_PUBLISHER_PASSWORD: "fixture-publisher-password" }, registryUrl, request), {
    status: "failed", phase: "latest_readback", code: "MEGACUBE_LATEST_VERSION_MISSING",
  });
});

test("MegaCube rejects latest promotion combined with publication arguments", async () => {
  assert.deepEqual(await runRelease([
    "--set-latest", "1.20.4", "--ca-file", "/unused-ca", "--directory", "/unused-artifacts",
  ], {}, "https://127.0.0.1:1/", assert.fail), {
    status: "failed", phase: "input", code: "MEGACUBE_INPUT_INVALID",
  });
});
