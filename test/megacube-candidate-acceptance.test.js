process.env.ZYMAIL_MEGACUBE_REGISTRY_ORIGIN = "https://registry.example.test:18443";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { runCandidateAcceptance, verifyCandidateAcceptance } from
  "../.agents/skills/zymail-megacube-release/scripts/candidate-acceptance.mjs";
import { runRelease } from "../.agents/skills/zymail-megacube-release/scripts/publish.mjs";
import { buildDelivery } from "../scripts/build-delivery.js";
import { launcherRevision } from "../scripts/lib/release-launcher-location.js";
import { ONLINE_USER_LAUNCHERS } from "../src/release/bundle-layout.js";
import { ONLINE_RELEASE_ARTIFACT_NAMES, ONLINE_RELEASE_INDEX_NAME } from "../src/release/online-index.js";
import { defaultProductProfileDocument } from "../src/product-profile.js";
import { writeUpdateArchive } from "../src/update/archive.js";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const fileFact = (name, bytes) => ({ name, bytes: Buffer.byteLength(bytes), sha256: digest(bytes) });
const unixLauncher = Buffer.from("#!/bin/sh\n");
const windowsLauncher = Buffer.from("\ufeff# Windows fixture\r\n");
const names = Object.values(ONLINE_RELEASE_ARTIFACT_NAMES);
const candidate = {
  status: "staged", version: "1.19.2", before: "1.19.1", after: "1.19.1", channel: "development", tag: "dev",
  build_id: `sha256:${"a".repeat(32)}`, minimum_source_version: "1.18.0",
  registry_url: "https://live.example.test/registry/",
  artifacts: names.map((name) => fileFact(name, `fixture ${name}`)),
  launchers: {
    revision: "1".repeat(64),
    artifacts: [fileFact(ONLINE_USER_LAUNCHERS["macos-linux"], unixLauncher),
      fileFact(ONLINE_USER_LAUNCHERS.windows, windowsLauncher)],
  },
};
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const sourceIdentity = (version) => ({ version, build_id: null, entry_sha256: `sha256:${"b".repeat(64)}` });
const onlineVersion = "1.23.1";
const targetVersion = "1.24.2";
const migrationFixture = { sha256: "e".repeat(64), schema_epoch: 2 };

async function signedIndex(stage, path) {
  const index = {
    schema_version: 1, key_id: "fixture", channel: stage.channel, issued_at: "2026-11-20T00:00:00Z",
    version: stage.version, build_id: stage.build_id, source_revision: "a".repeat(40),
    minimum_source_version: stage.minimum_source_version,
    source_range: `>=${stage.minimum_source_version} <${stage.version}`, release_summary: "Test release",
    artifacts: Object.fromEntries(Object.entries(ONLINE_RELEASE_ARTIFACT_NAMES).map(([role, name], i) => [role, {
      ...stage.artifacts[i], name, version: stage.version,
      ...(role === "application" ? {} : { release_manifest_sha256: "2".repeat(64) }),
    }])),
  };
  const json = Buffer.from(JSON.stringify(index));
  const signature = sign(null, json, privateKey);
  await writeUpdateArchive(path, [
    { path: "package/package.json", content: Buffer.from(JSON.stringify({ name: ONLINE_RELEASE_INDEX_NAME, version: index.version })) },
    { path: "package/release.json", content: json }, { path: "package/release.sig", content: signature },
  ]);
  return { archive: await readFile(path), json };
}

function readyReceipt(stage, fields = {}) {
  const source = fields.source_version ? sourceIdentity(fields.source_version) : null;
  return {
    status: 0,
    stdout: JSON.stringify({
      schema_version: 1, status: "ready", code: "UPDATE_INSTALL_READY", exit_code: 0,
      message: "fixture only", data: {
        phase: "ready", completion: "ready", channel: stage.channel, target_version: stage.version,
        build_id: stage.build_id, application_sha256: stage.artifacts[0].sha256,
        candidate_id: digest(JSON.stringify([stage.index_sha256, source])), install_method: "npm",
        webui_url: "fixture only", ...fields,
      },
    }),
  };
}

function firstRunHandoff(stage, fields = {}) {
  const receipt = JSON.parse(readyReceipt(stage).stdout);
  return { status: 10, stdout: JSON.stringify({
    ...receipt, status: "needs_user_action", code: "UPDATE_INSTALL_HANDOFF", exit_code: 10,
    data: {
      ...receipt.data, phase: "configuration", completion: "unknown",
      next_actions: [{ code: "CONFIG_REQUIRED", interactive: true, command: "zy-mail onboard" }],
      ...fields,
    },
  }) };
}

async function provisionDefaults(paths, policyFields = {}) {
  const directory = join(paths.zymailHome, "policies");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "product-profile.json"), JSON.stringify(defaultProductProfileDocument()));
  await writeFile(join(directory, "recipient-policy.json"), JSON.stringify({
    kind: "zymail-recipient-policy", schema_version: 1, policy_version: "0.0.0", protected_recipients: [], ...policyFields,
  }));
}

async function marketPackage(path, version) {
  const root = fileURLToPath(new URL("../packages/dsh-mail/", import.meta.url));
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const names = [
    "cordis.patch.yml", "client.js", "icon.svg", "README.md", "DEVELOPMENT.md", "assets/install-guide.html",
    ...(await readdir(join(root, "src"))).map((name) => `src/${name}`),
    ...(await readdir(join(root, "locale"))).map((name) => `locale/${name}`),
  ];
  const files = await Promise.all(names.map(async (name) => ({
    path: `package/${name}`, content: await readFile(join(root, name)),
  })));
  await writeUpdateArchive(path, [
    ...files,
    { path: "package/package.json", content: Buffer.from(JSON.stringify({ ...manifest, version, dependencies: { zymail: version } })) },
  ]);
  return readFile(path);
}

async function fixture(t, patch = {}) {
  const directory = await mkdtemp(join(tmpdir(), "zymail-candidate-acceptance-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stage = { ...structuredClone(candidate), ...patch };
  const { archive, json } = await signedIndex(stage, join(directory, "fixture-index.tgz"));
  stage.index_sha256 = digest(json);
  const plugin = await marketPackage(join(directory, "plugin.tgz"), stage.version);
  stage.artifacts.push(fileFact("dsh-coremail", plugin), fileFact(ONLINE_RELEASE_INDEX_NAME, archive));
  const stagePath = join(directory, "staged.json");
  await Promise.all([
    writeFile(stagePath, JSON.stringify(stage)),
    writeFile(join(directory, ONLINE_USER_LAUNCHERS["macos-linux"]), unixLauncher),
    writeFile(join(directory, ONLINE_USER_LAUNCHERS.windows), windowsLauncher),
  ]);
  const config = {
    enabled: true, channel: stage.channel, indexTag: stage.tag, registryUrl: "https://isolated.example.test/registry/",
    credential: null, trustedKeys: { fixture: publicKey },
  };
  const events = [];
  let stateNumber = 0;
  function isolatedPaths() {
    const state = join(directory, `first-run-${++stateNumber}`);
    return { zymailHome: join(state, "home"), appRoot: join(state, "app") };
  }

  async function produce({ platform = "darwin", scenario = "fresh", launcher, launcherBuild, collectorArgs = [], ...overrides } = {}) {
    const path = launcher ?? join(directory, ONLINE_USER_LAUNCHERS[platform === "win32" ? "windows" : "macos-linux"]);
    const paths = isolatedPaths();
    return runCandidateAcceptance(["--staged-release", stagePath, "--launcher", path, "--scenario", scenario,
      ...(launcherBuild ? ["--launcher-build", launcherBuild] : []), ...collectorArgs], {
      platform, readConfig: () => launcherBuild ? { ...config, indexTag: "latest" } : config,
      readSource: () => scenario === "upgrade" ? sourceIdentity(stage.before) : null,
      readPaths: () => paths,
      openRegistry: () => ({
        async downloadIndex({ destination }) {
          events.push("index");
          await writeFile(destination, archive);
          return stage.version;
        },
      }),
      async runLauncher(launcherPath, launcherPlatform) {
        events.push("launcher");
        assert.equal(launcherPath, path);
        assert.equal(launcherPlatform, platform);
        if (scenario === "first-run") {
          await provisionDefaults(paths);
          const options = launcherBuild ? {
            setup_url: "http://127.0.0.1:12345/setup",
            continue_command: `zy-mail update apply --candidate ${digest(JSON.stringify([stage.index_sha256, null]))}`,
          } : {};
          return firstRunHandoff(stage, options);
        }
        return readyReceipt(stage, scenario === "upgrade" ? { source_version: stage.before } : {});
      },
      ...overrides,
    });
  }

  function save(proof, name = `${proof.platform}-${proof.scenario}`) {
    return writeFile(join(directory, `${name}.json`), JSON.stringify(proof));
  }

  return { directory, stage, stagePath, config, archive, plugin, events, produce, save, isolatedPaths };
}

async function latestBuild(directory, launchers = candidate.launchers.artifacts) {
  const path = join(directory, "latest-launcher-build.json");
  await writeFile(path, JSON.stringify({
    schema_version: 1, channel: "development", index_tag: "latest", launcher_revision: launcherRevision(launchers),
    launchers: Object.fromEntries(launchers.map(({ name, bytes, sha256 }) => [name, { bytes, sha256 }])),
  }));
  return path;
}

async function archivedSource(directory, version) {
  const path = join(directory, "archived-install.sh");
  const bytes = "#!/bin/sh\n# archived source fixture\n";
  const readyPath = join(directory, "source-ready.json");
  const ready = {
    schema_version: 1, status: "ready", code: "UPDATE_INSTALL_READY", exit_code: 0,
    data: { phase: "ready", completion: "ready", target_version: version },
    launcher_sha256: digest(bytes), health: { status: "ok", version, port: 28644 },
    migration_fixture: migrationFixture,
  };
  await Promise.all([writeFile(path, bytes), writeFile(readyPath, JSON.stringify(ready))]);
  return { ready, readyPath, args: ["--old-launcher", path, "--old-launcher-sha256", digest(bytes), "--source-ready", readyPath] };
}

test("latest upgrade binds the archived launcher, current online version and live migration evidence", async (t) => {
  const { directory, stage, events, produce, save } = await fixture(t, { version: targetVersion, latest_before: onlineVersion });
  const launcherBuild = await latestBuild(directory);
  const source = onlineVersion;
  assert.notEqual(stage.before, source);
  const archived = await archivedSource(directory, source);
  const options = { scenario: "upgrade", launcherBuild, collectorArgs: archived.args };

  await assert.rejects(produce({ ...options, collectorArgs: [] }), { code: "MEGACUBE_ACCEPTANCE_SOURCE_EVIDENCE" });
  await assert.rejects(produce({ ...options, collectorArgs: archived.args.map((value, i) => i === 3 ? "0".repeat(64) : value) }),
    { code: "MEGACUBE_ACCEPTANCE_SOURCE_EVIDENCE" });
  await assert.rejects(produce(options), { code: "MEGACUBE_ACCEPTANCE_SOURCE" });
  assert.ok(!events.includes("launcher"));

  const probes = [];
  const live = {
    readSource: () => sourceIdentity(source),
    readHealth(port, version) {
      probes.push(["health", port, version]);
      return { status: "ok", version, port };
    },
    readMigration() {
      probes.push(["migration"]);
      return migrationFixture;
    },
    runLauncher: () => readyReceipt(stage, { source_version: source }),
  };
  await writeFile(archived.readyPath, JSON.stringify({ ...archived.ready, migration_fixture: undefined }));
  await assert.rejects(produce({ ...options, ...live }), { code: "MEGACUBE_ACCEPTANCE_SOURCE_EVIDENCE" });
  await writeFile(archived.readyPath, JSON.stringify(archived.ready));
  await assert.rejects(produce({ ...options, ...live, readHealth: () => ({ ...archived.ready.health, version: stage.before }) }),
    { code: "MEGACUBE_ACCEPTANCE_SOURCE_EVIDENCE" });
  let probesTaken = 0;
  await assert.rejects(produce({ ...options, ...live, readMigration: () => ++probesTaken === 1
    ? migrationFixture : { ...migrationFixture, sha256: "f".repeat(64) } }), { code: "MEGACUBE_ACCEPTANCE_MIGRATION" });
  probes.length = 0;
  const proof = await produce({ ...options, ...live });
  assert.equal(proof.source.version, source);
  assert.equal(proof.source_evidence.launcher_sha256, archived.ready.launcher_sha256);
  assert.equal(proof.source_evidence.health.version, source);
  assert.equal(proof.migration.health.version, stage.version);
  assert.deepEqual(proof.migration.fixture, migrationFixture);
  assert.deepEqual(probes, [["health", 28644, source], ["migration"], ["health", 28644, stage.version], ["migration"]]);
  for (const platform of ["darwin", "win32"]) {
    await save(await produce({ platform, scenario: "first-run", launcherBuild }));
    await save(await produce({ platform, scenario: "fresh", launcherBuild }));
    await save(await produce({ ...options, ...live, platform }));
  }
  assert.equal((await verifyCandidateAcceptance(directory, proof.candidate)).status, "accepted");
  await save({ ...proof, migration: undefined });
  await assert.rejects(verifyCandidateAcceptance(directory, proof.candidate), { code: "MEGACUBE_ACCEPTANCE_MIGRATION" });
});

test("latest first-run and fresh can replay a historical candidate without a known upgrade baseline", async (t) => {
  const { directory, produce } = await fixture(t, { version: onlineVersion, before: null, after: null });
  const launcherBuild = await latestBuild(directory);
  const firstRun = await produce({ scenario: "first-run", launcherBuild });
  assert.equal(firstRun.receipt.status, "needs_user_action");
  assert.equal((await produce({ launcherBuild })).receipt.status, "ready");
  await assert.rejects(produce({ scenario: "upgrade", launcherBuild }), { code: "MEGACUBE_ACCEPTANCE_SOURCE_BASELINE" });
  await assert.rejects(verifyCandidateAcceptance(directory, firstRun.candidate), { code: "MEGACUBE_ACCEPTANCE_SOURCE_BASELINE" });
});

test("release status reports all missing and invalid native runs without publisher authentication", async (t) => {
  const { directory, stage, stagePath, produce, save } = await fixture(t);
  await save(await produce({ platform: "linux", scenario: "first-run" }));
  await save({ ...(await produce({ platform: "win32", scenario: "upgrade" })), source: null });
  const caFile = join(directory, "ca.pem");
  await writeFile(caFile, "fixture CA");
  const args = ["--status", "--staged-release", stagePath, "--acceptance-directory", directory, "--ca-file", caFile];
  const readStatus = (dev) => runRelease(args, {}, stage.registry_url, assert.fail, ({ config }) => {
    assert.equal(config.credential, null);
    return { resolveIndexVersion: () => dev };
  });

  const review = await readStatus(stage.before);
  assert.equal(review.status, "checked");
  assert.equal(review.version, stage.version);
  assert.equal(review.dev, stage.before);
  assert.equal(review.next_action, "run_acceptance");
  assert.deepEqual(review.acceptance.runs.map(({ platform, scenario }) => [platform, scenario]), [["macos-linux", "first-run"]]);
  assert.deepEqual(review.acceptance.pending.map(({ platform, scenario, status, code }) => [platform, scenario, status, code]), [
    ["macos-linux", "fresh", "missing", "MEGACUBE_ACCEPTANCE_MISSING"],
    ["macos-linux", "upgrade", "missing", "MEGACUBE_ACCEPTANCE_MISSING"],
    ["windows", "first-run", "missing", "MEGACUBE_ACCEPTANCE_MISSING"],
    ["windows", "fresh", "missing", "MEGACUBE_ACCEPTANCE_MISSING"],
    ["windows", "upgrade", "invalid", "MEGACUBE_ACCEPTANCE_SOURCE"],
  ]);
  assert.equal((await readStatus(stage.version)).next_action, "verify");
  assert.equal((await readStatus("1.19.3")).next_action, "resolve_dev_change");
  for (const platform of ["linux", "win32"]) {
    for (const scenario of ["first-run", "fresh", "upgrade"]) {
      await save(await produce({ platform, scenario }));
    }
  }
  assert.equal((await readStatus(stage.before)).next_action, "promote");
});

test("the legacy MegaCube publisher cannot promote latest even with its former complete evidence", async (t) => {
  const registryUrl = "https://registry.example.test:18443/zymail-registry/";
  const { directory, stage, stagePath, archive, plugin, produce, save } = await fixture(t, {
    version: targetVersion, latest_before: onlineVersion,
    registry_url: registryUrl,
    launchers: { ...candidate.launchers, revision: launcherRevision(candidate.launchers.artifacts) },
  });
  const launcherDirectory = join(directory, "latest");
  await mkdir(launcherDirectory);
  const ca = "-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----\n";
  const caFile = join(directory, "ca.pem");
  const pdfPath = join(directory, "source.pdf");
  const pngPath = join(directory, "source.png");
  const output = join(directory, "delivery");
  const deliveryPath = join(directory, "delivery.json");
  const remoteLaunchers = {
    [ONLINE_USER_LAUNCHERS["macos-linux"]]: Buffer.concat([unixLauncher, Buffer.from("# latest\n")]),
    [ONLINE_USER_LAUNCHERS.windows]: Buffer.concat([windowsLauncher, Buffer.from("# latest\r\n")]),
  };
  const launchers = Object.entries(remoteLaunchers).map(([name, bytes]) => fileFact(name, bytes));
  const revision = launcherRevision(launchers);
  assert.notEqual(revision, stage.launchers.revision);
  const buildPath = await latestBuild(directory, launchers);
  const oldVersion = onlineVersion;
  const { args: collectorArgs } = await archivedSource(directory, oldVersion);
  await Promise.all([writeFile(caFile, ca), writeFile(pdfPath, "%PDF-fake"), writeFile(pngPath, "PNG-fake"),
    ...Object.entries(remoteLaunchers).map(([name, bytes]) => writeFile(join(launcherDirectory, name), bytes))]);
  for (const [platform, role, prefix] of [
    ["linux", "macos-linux", "macos-linux"], ["darwin", "macos-linux", "macos"], ["win32", "windows", "windows"],
  ]) {
    for (const scenario of ["first-run", "fresh", "upgrade"]) {
      const launcher = join(launcherDirectory, ONLINE_USER_LAUNCHERS[role]);
      await save(await produce({ platform, scenario, launcher, launcherBuild: buildPath, ...(scenario === "upgrade" && {
        collectorArgs, readSource: () => sourceIdentity(oldVersion),
        readHealth: (port, version) => ({ status: "ok", version, port }),
        readMigration: () => migrationFixture, runLauncher: () => readyReceipt(stage, { source_version: oldVersion }),
      }) }), `${prefix}-${scenario}`);
    }
  }
  const manifest = await buildDelivery({
    version: stage.version, pdfPath, pngPath, output, launcherOriginalsDir: launcherDirectory,
    expectedLauncherRevision: revision, verifyRemote: true,
    profile: { profile: { registry_url: registryUrl, channel: "development", index_tag: "latest" }, ca },
    fetchImpl: async (url) => remoteLaunchers[url.split("/").at(-1)],
  });
  await writeFile(deliveryPath, JSON.stringify(manifest));
  const args = ["--set-latest", stage.version, "--ca-file", caFile, "--staged-release", stagePath,
    "--acceptance-directory", directory, "--delivery-receipt", deliveryPath, "--latest-launcher-build", buildPath];

  const artifactBytes = new Map([
    ...names.map((name) => [name, Buffer.from("fixture " + name)]),
    ["dsh-coremail", plugin], [ONLINE_RELEASE_INDEX_NAME, archive],
  ]);
  const response = await runRelease([...args, "--latest-state", join(directory, "legacy-latest.json")],
    { ZYMAIL_MEGACUBE_PUBLISHER_PASSWORD: "fixture-password" }, registryUrl, async (_url, path, options) => {
      assert.notEqual(options?.method, "PUT");
      if (path.includes("/dist-tags")) return { latest: stage.before, dev: stage.version };
      return {};
    }, () => ({
      downloadPackage: ({ name, destination }) => writeFile(destination, artifactBytes.get(name)),
    }), assert.fail);
  assert.equal(response.code, "MEGACUBE_LATEST_USE_PRIVATE_RELEASE");
});

test("candidate acceptance requires first-run handoff evidence alongside ready native runs", async (t) => {
  const { directory, stage, events, produce, save } = await fixture(t);
  for (const platform of ["linux", "win32"]) {
    for (const scenario of ["fresh", "upgrade"]) {
      const proof = await produce({ platform, scenario });
      assert.equal(proof.os, platform);
      assert.equal(proof.receipt.code, "UPDATE_INSTALL_READY");
      assert.equal(proof.receipt.data.install_method, "npm");
      assert.ok(!JSON.stringify(proof).includes("fixture only"));
      await save(proof);
    }
  }
  assert.deepEqual(events, ["index", "launcher", "index", "index", "launcher", "index",
    "index", "launcher", "index", "index", "launcher", "index"]);
  await assert.rejects(verifyCandidateAcceptance(directory, stage), { code: "MEGACUBE_ACCEPTANCE_MISSING" });
  for (const platform of ["linux", "win32"]) {
    const firstRun = await produce({ platform, scenario: "first-run" });
    assert.equal(firstRun.receipt.data.next_actions[0].command, "zy-mail onboard");
    assert.match(firstRun.policy_defaults.profile_sha256, /^[a-f0-9]{64}$/u);
    await save(firstRun);
  }
  const accepted = await verifyCandidateAcceptance(directory, stage);
  assert.equal(accepted.status, "accepted");
  assert.equal(accepted.runs.length, 6);
  assert.ok(accepted.runs.every(({ install_method }) => install_method === "npm"));
  assert.deepEqual(accepted.runs.filter(({ scenario }) => scenario === "upgrade")
    .map(({ source_version }) => source_version), [stage.before, stage.before]);
});

test("matrix refuses drift, missing proofs, duplicated runs, mislabeled operating systems, and incomplete readiness", async (t) => {
  const { directory, stage, produce, save } = await fixture(t);
  const unix = await produce();
  const windows = await produce({ platform: "win32" });
  await save(unix);
  await save(windows);
  await assert.rejects(verifyCandidateAcceptance(directory, stage), { code: "MEGACUBE_ACCEPTANCE_MISSING" });
  const unixUpgrade = await produce({ scenario: "upgrade" });
  await save(unixUpgrade);
  const windowsUpgrade = await produce({ platform: "win32", scenario: "upgrade" });
  await save(windowsUpgrade);
  await save(await produce({ scenario: "first-run" }));
  const windowsFirstRun = await produce({ platform: "win32", scenario: "first-run" });
  await save(windowsFirstRun);
  await save({ ...windowsFirstRun, policy_defaults: undefined });
  await assert.rejects(verifyCandidateAcceptance(directory, stage), { code: "MEGACUBE_ACCEPTANCE_PROOF" });
  await save(windowsFirstRun);
  assert.equal((await verifyCandidateAcceptance(directory, stage)).status, "accepted");
  for (const patch of [
    { run_id: unix.run_id }, { os: "darwin" }, { scenario: "fresh" },
    { candidate: { ...windowsUpgrade.candidate, before: "1.19.0" } },
    { candidate: { ...windowsUpgrade.candidate, launchers: { ...stage.launchers, revision: "e".repeat(64) } } },
    { candidate: { ...windowsUpgrade.candidate, artifacts: stage.artifacts.slice(0, 3) } },
    { receipt: { ...windowsUpgrade.receipt, data: { ...windowsUpgrade.receipt.data, completion: "needs_action" } } },
  ]) {
    await save({ ...windowsUpgrade, ...patch }, "windows-upgrade");
    await assert.rejects(verifyCandidateAcceptance(directory, stage), { code: /^MEGACUBE_ACCEPTANCE_/u });
  }
});

test("a first run reaching ready needs no second fresh proof when there is no upgrade window", async (t) => {
  const { directory, stage, produce, save, events, isolatedPaths } = await fixture(t, { minimum_source_version: candidate.version });
  await assert.rejects(produce({ scenario: "upgrade" }), { code: "MEGACUBE_ACCEPTANCE_SOURCE" });
  assert.deepEqual(events, []);
  for (const platform of ["darwin", "win32"]) {
    const paths = isolatedPaths();
    await save(await produce({ platform, scenario: "first-run", readPaths: () => paths, async runLauncher() {
      await provisionDefaults(paths);
      return readyReceipt(stage);
    } }));
  }
  assert.equal((await verifyCandidateAcceptance(directory, stage)).runs.length, 2);
});

test("first-run collection rejects prior state, policy handoffs, and invalid or missing defaults", async (t) => {
  const { stage, produce, isolatedPaths } = await fixture(t);
  const seeded = isolatedPaths();
  await provisionDefaults(seeded);
  await assert.rejects(produce({ scenario: "first-run", readPaths: () => seeded, runLauncher: () => assert.fail() }),
    { code: "MEGACUBE_ACCEPTANCE_INITIAL_STATE" });

  for (const fields of [
    { phase: "policy", error_code: "PROFILE_UNAVAILABLE", next_actions: [{ code: "INSTALL_PRIVATE_POLICY_PACKAGE" }] },
    { next_actions: [{ code: "CONFIG_REQUIRED", interactive: true, command: "unexpected" }] },
    { build_id: `sha256:${"f".repeat(32)}` },
  ]) {
    await assert.rejects(produce({ scenario: "first-run", runLauncher: () => firstRunHandoff(stage, fields) }),
      { code: "MEGACUBE_ACCEPTANCE_RECEIPT" });
  }

  await assert.rejects(produce({ scenario: "first-run", runLauncher: () => firstRunHandoff(stage) }),
    { code: "MEGACUBE_ACCEPTANCE_POLICY_DEFAULTS" });
  const paths = isolatedPaths();
  await assert.rejects(produce({ scenario: "first-run", readPaths: () => paths, async runLauncher() {
    await provisionDefaults(paths, { protected_recipients: ["protected@example.invalid"] });
    return firstRunHandoff(stage);
  } }), { code: "MEGACUBE_ACCEPTANCE_POLICY_DEFAULTS" });
});

test("launcher preflight rejects live, credentialed, inactive, or non-HTTPS registries before execution", async (t) => {
  const { stage, config, events, produce } = await fixture(t);
  for (const patch of [{ registryUrl: stage.registry_url.slice(0, -1) }, { enabled: false },
    { indexTag: "candidate" }, { credential: { service: "zy-mail-update", account: "fixture" } },
    { registryUrl: "http://isolated.example.test/registry/" }]) {
    await assert.rejects(produce({ readConfig: () => ({ ...config, ...patch }) }), { code: "MEGACUBE_ACCEPTANCE_POLICY" });
  }
  assert.deepEqual(events, []);
});

test("producer refuses index tarball drift even when the same signed index is selected", async (t) => {
  const { stage, archive, events, produce } = await fixture(t);
  let reads = 0;
  await assert.rejects(produce({ openRegistry: () => ({
    async downloadIndex({ destination }) {
      const bytes = reads++ === 0 ? archive : Buffer.concat([archive, Buffer.alloc(1)]);
      await writeFile(destination, bytes);
      return stage.version;
    },
  }) }), { code: "MEGACUBE_ACCEPTANCE_INDEX" });
  assert.equal(reads, 2);
  assert.deepEqual(events, ["launcher"]);
});

test("producer refuses unsafe launcher paths and changes after executing the approved bytes", async (t) => {
  const { directory, stage, produce, events } = await fixture(t);
  const launcher = join(directory, ONLINE_USER_LAUNCHERS["macos-linux"]);
  await assert.rejects(produce({ launcher: join(directory, "other.sh") }), { code: "MEGACUBE_ACCEPTANCE_LAUNCHER" });
  if (process.platform !== "win32") {
    const links = join(directory, "links");
    await mkdir(links);
    const linked = join(links, ONLINE_USER_LAUNCHERS["macos-linux"]);
    await symlink(launcher, linked);
    await assert.rejects(produce({ launcher: linked }), { code: "MEGACUBE_ACCEPTANCE_LAUNCHER" });
  }
  assert.deepEqual(events, []);
  await assert.rejects(produce({ async runLauncher() {
    await writeFile(launcher, "changed bytes");
    return readyReceipt(stage);
  } }), { code: "MEGACUBE_ACCEPTANCE_LAUNCHER" });
});

test("producer requires actual exit zero and complete matching machine readiness", async (t) => {
  const { stage, produce } = await fixture(t);
  for (const child of [
    { ...readyReceipt(stage), status: 1 }, { ...readyReceipt(stage), signal: "SIGTERM" },
    { ...readyReceipt(stage), stdout: "not JSON" }, readyReceipt(stage, { target_version: "1.19.1" }),
    readyReceipt(stage, { completion: "needs_action" }), readyReceipt(stage, { source_version: null }),
    readyReceipt(stage, { candidate_id: "d".repeat(64) }),
  ]) {
    await assert.rejects(produce({ runLauncher: () => child }), { code: "MEGACUBE_ACCEPTANCE_RECEIPT" });
  }
  await assert.rejects(produce({ scenario: "upgrade", runLauncher: () => readyReceipt(stage, {
    source_version: "1.19.0",
  }) }), { code: "MEGACUBE_ACCEPTANCE_RECEIPT" });
  const { produce: outside, stage: outsideStage } = await fixture(t, { before: "1.17.0", after: "1.17.0" });
  assert.equal((await outside({
    scenario: "upgrade", readSource: () => sourceIdentity("1.19.0"),
    runLauncher: () => readyReceipt(outsideStage, { source_version: "1.19.0" }),
  })).receipt.data.source_version, "1.19.0");
});

test("producer refuses a wrong local install scenario or a non-preferred upgrade source before executing", async (t) => {
  const { events, stage, produce } = await fixture(t);
  await assert.rejects(produce({ readSource: () => sourceIdentity(stage.before) }), { code: "MEGACUBE_ACCEPTANCE_SOURCE" });
  await assert.rejects(produce({ scenario: "upgrade", readSource: () => null }), { code: "MEGACUBE_ACCEPTANCE_SOURCE" });
  await assert.rejects(produce({ scenario: "upgrade", readSource: () => sourceIdentity("1.19.0") }), {
    code: "MEGACUBE_ACCEPTANCE_SOURCE",
  });
  assert.deepEqual(events, ["index", "index", "index"]);
});

test("failed installer handoff exposes only an allowlisted code and actual exit code", async (t) => {
  const { produce } = await fixture(t);
  const result = (nextActions, error_code) => ({ status: 10, stderr: "private trace", stdout: JSON.stringify({
    schema_version: 1, code: "PRIVATE_INSTALLER_ERROR", exit_code: 10, status: "needs_user_action", message: "private path",
    data: { next_actions: nextActions, error_code },
  }) });
  await assert.rejects(produce({ runLauncher: () => result([{ code: "CONFIG_REQUIRED", command: "private argument" }]) }), {
    message: "MEGACUBE_ACCEPTANCE_RECEIPT", code: "MEGACUBE_ACCEPTANCE_RECEIPT", installerCode: "CONFIG_REQUIRED", nativeExitCode: 10,
  });
  await assert.rejects(produce({ runLauncher: () => result([{ code: "PRIVATE_ACTION" }]) }), {
    message: "MEGACUBE_ACCEPTANCE_RECEIPT", code: "MEGACUBE_ACCEPTANCE_RECEIPT", installerCode: undefined, nativeExitCode: 10,
  });
  await assert.rejects(produce({ runLauncher: () => result([{ code: "REPLACE_INSTALLED_POLICY_PACKAGE" }], "POLICY_INVALID") }), {
    message: "MEGACUBE_ACCEPTANCE_RECEIPT", code: "MEGACUBE_ACCEPTANCE_RECEIPT", installerCode: "POLICY_INVALID", nativeExitCode: 10,
  });
});
