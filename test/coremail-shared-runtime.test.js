import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createFixtureWorkspace, removeFixtureWorkspace, startProbeFixture } from "./helpers/coremail-managed-fixture.js";
import { installPaths } from "../src/install/paths.js";
import { verifyForgeClosure } from "../scripts/lib/coremail-forge-closure.js";
import { approve, call, owner } from "./helpers/coremail-shared-control.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const protocol = "coremail-managed-v2";
const exec = promisify(execFile);
const target = ["darwin-arm64", "win32-x64", "win32-arm64", "linux-x64", "linux-arm64"]
  .includes(process.platform + "-" + process.arch);

test("an already running standard installation enrolls in place and serves both profiles from its original store",
  { skip: !target, timeout: 150_000 }, async t => {
    const fixture = createFixtureWorkspace();
    const env = { ...process.env, ...fixture.env, COREMAIL_MANAGED_FIXTURE: "release", LOCALAPPDATA: join(fixture.home, "appdata"),
      APPDATA: join(fixture.home, "roaming"), TMPDIR: fixture.root, TEMP: fixture.root, TMP: fixture.root };
    mkdirSync(env.LOCALAPPDATA, { mode: 0o700 });
    Object.assign(process.env, { HOME: fixture.home, USERPROFILE: fixture.home, LOCALAPPDATA: env.LOCALAPPDATA,
      ZYMAIL_HOME: fixture.productHome });
    const { claimInstallation } = await import("../src/install/shared-installation.js");
    const { installOfflinePackage } = await import("../src/install/offline.js");
    const { activateVersion, writeVerifiedRuntimeIdentity } = await import("../src/install/runtime.js");
    const { buildManagedReleaseFixture, readCoremailFixtureVersion } = await import("./helpers/coremail-managed-release-fixture.js");
    const controls = [];
    let probe;
    let nativeChild;
    let nativeExit;
    t.after(async () => {
      try {
        for (const ref of controls) {
          await call(env, "deactivate", ref).catch(() => {});
        }
        if (nativeChild?.pid && nativeChild.exitCode === null && nativeChild.signalCode === null) nativeChild.kill();
        await nativeExit;
        await probe?.close();
      } finally {
        removeFixtureWorkspace(fixture.root);
      }
    });

    probe = await startProbeFixture(fixture);
    const buildRevision = process.env.COREMAIL_SHARED_FIXTURE_REVISION ?? execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: ROOT, encoding: "utf8",
    }).trim();
    const fixtureVersion = await readCoremailFixtureVersion(ROOT, buildRevision);
    const { materials, envelope, lock, officialTrust } = await buildManagedReleaseFixture({
      root: fixture.root, trustDir: fixture.trustDir, releaseKeys: probe.signer, inline: true,
      sourceRevision: buildRevision, version: fixtureVersion,
    });
    const identity = probe.material("signed-profile", fixtureVersion);
    for (const name of ["enterprise-profile.json", "recipient-policy.json"]) copyFileSync(join(identity, name), join(materials, name));

    const native = installPaths({ home: fixture.home, localAppData: env.LOCALAPPDATA, appData: env.APPDATA });
    const dataHome = fixture.productHome;
    const prepared = await call(env, "prepare", { materials_dir: materials });
    assert.equal(prepared.state, "prepared");
    assert.equal(probe.requestCount, 0);
    assert.equal(existsSync(join(dataHome, "data")), false);
    assert.equal(existsSync(native.currentLink), false);

    const version = prepared.candidate_install.version;
    const staged = join(fixture.dshHome, protocol, "versions", version);
    const installed = join(native.versionsDir, version);
    const { offlineArchive } = await verifyForgeClosure({
      lock, envelope, root: materials, publicKey: probe.signer.publicKey, officialTrust,
      allowSynthetic: true, expectedTarget: envelope.payload.spec.target, includeRuntimeBytes: true,
    });
    const offline = join(fixture.root, "standard-offline.tgz");
    writeFileSync(offline, offlineArchive, { mode: 0o600 });
    installOfflinePackage({ stageDir: installed, packagePath: offline, expectedVersion: version });
    writeFileSync(join(installed, "node_modules", ".package-lock.json"), '{"lockfileVersion":3}', { mode: 0o600 });
    if (process.platform !== "win32") {
      const bin = join(installed, "node_modules", ".bin");
      mkdirSync(bin, { mode: 0o700 });
      symlinkSync("../playwright-core/cli.js", join(bin, "playwright-core"));
    }
    const product = join(installed, "node_modules", "zymail");
    const entry = join(product, "bin", "zy-mail.js");
    const digest = "sha256:" + envelope.payload.checked.runtime.assets.application.sha256;
    writeVerifiedRuntimeIdentity({ versionDir: installed, version, packageSha256: digest,
      buildId: envelope.payload.checked.runtime.build_id });
    assert.equal((await activateVersion({ paths: native, versionDir: installed })).ok, true);
    const policyDir = join(dataHome, "policies");
    mkdirSync(policyDir, { mode: 0o700 });
    copyFileSync(join(identity, "recipient-policy.json"), join(policyDir, "recipient-policy.json"));
    writeFileSync(join(policyDir, "product-profile.json"), JSON.stringify(probe.profile.product_profile), { mode: 0o600 });
    const store = await claimInstallation({ verifiedInstallation: {
      kind: "active", appRoot: native.appRoot, dataHome, version, packageSha256: digest,
    } });

    const address = "existing-mailbox@example.invalid";
    writeFileSync(join(dataHome, "config.toml"), '[user]\nname = "Fixture"\nemail = "' + address
      + '"\n[webui]\nbackground_sync = false\nopen_browser = false\n', { mode: 0o600 });
    const dbModule = new URL("../src/db/index.js", import.meta.url).href;
    await exec(process.execPath, ["--input-type=module", "--eval", [
      "const { getDb, initSchema, closeDb } = await import(process.argv[1]);",
      "const db = getDb(); initSchema(db);",
      "db.prepare('INSERT INTO emails (message_id, subject, from_name, date, is_read) VALUES (?, ?, ?, ?, ?)')",
      ".run('existing-fixture-mail','Existing shared email','Fixture','2026-12-02T01:00:00Z',0); closeDb();",
    ].join(""), dbModule], { env });
    writeFileSync(join(dataHome, "data", "api-session.json"), JSON.stringify({
      sid: "isolated-fixture", cookieString: "fixture=1", verified_account: address, savedAt: new Date().toISOString(),
    }), { mode: 0o600 });
    const status = await call(env, "status", {});
    assert.equal(status.state, "stopped");
    assert.equal(status.store_id, store.store_id);
    assert.equal(existsSync(native.zymailHome), false);
    const active_install = status.active_install;
    const configBefore = readFileSync(join(dataHome, "config.toml"));
    const nativeEnv = { ...env };
    delete nativeEnv.ZYMAIL_HOME;
    nativeChild = spawn(process.execPath, [entry, "webui", "--no-open", "--port", "0"], {
      env: nativeEnv, stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
    });
    nativeExit = once(nativeChild, "exit");
    const startup = new Promise(resolve => {
      let answer = "";
      nativeChild.stdout.on("data", chunk => {
        answer += chunk;
        if (answer.includes("WebUI is available")) resolve();
      });
    });
    await Promise.race([startup, nativeExit.then(() => assert.fail("The standard Coremail process exited during startup"))]);
    assert.equal((await call(env, "status", {})).service_mode, "standalone");
    assert.equal(existsSync(join(native.appRoot, ".coremail-trust")), false);

    const candidate = { owner: owner("web"), candidate_install: prepared.candidate_install };
    const candidateProbe = await call(env, "probe", candidate);
    const nativeSetup = await call(env, "begin-setup", { ...candidate, proof: candidateProbe.proof, request_id: "connect-web" });
    assert.deepEqual(nativeSetup.active_install, active_install);
    assert.deepEqual(readFileSync(join(dataHome, "config.toml")), configBefore);
    renameSync(staged, join(fixture.root, "reviewed-candidate"));

    const profiles = ["web", "desktop"];
    const grants = [];
    for (const profile of profiles) {
      const common = { owner: owner(profile), active_install };
      const { proof } = await call(env, "probe", common);
      const setup = profile === "web" ? nativeSetup
        : await call(env, "begin-setup", { ...common, proof, request_id: "connect-" + profile });
      assert.equal(setup.state, "setup_required");
      const activation = { ...common, proof, request_id: "activate-" + profile, lease_ms: 120_000 };
      await approve(setup.setup_url);
      controls.push({ ...common, activation_request_id: activation.request_id });
      const result = await call(env, "activate", activation);
      assert.equal(result.mailbox, "authenticated");
      assert.equal(result.dsh_mail.version, version);
      assert.equal(result.store_id, store.store_id);
      assert.equal(result.service_mode, "standalone");
      assert.equal(result.instance.pid, nativeChild.pid);
      grants.push({ result, owner: owner(profile), input: activation });
    }
    assert.equal(grants[0].result.instance.id, grants[1].result.instance.id);
    const cached = await call(env, "activate", grants[0].input);
    assert.equal(cached.grant, grants[0].result.grant);
    const { managedDshCall, checkGrantReference } = await import("../src/managed/dsh-transport.js");
    const client = ({ result, owner }) => checkGrantReference({
      protocol, install: active_install, store_id: result.store_id, owner, grant: result.grant,
      instance: { id: result.instance.id, port: result.instance.port },
    });
    const installedCli = pathToFileURL(join(product, "src", "managed", "dsh-granted-cli.js"));
    const { invokeGrantedCli } = await import(installedCli.href);
    for (const person of grants) {
      const matching = await managedDshCall(client(person), "search", { query: "existing shared" });
      assert.deepEqual(matching.matches.map(email => email.subject), ["Existing shared email"]);
      const receipt = await invokeGrantedCli(process.execPath, client(person), { action: "search", query: "existing shared" });
      assert.equal(receipt.cli_version, version);
      assert.deepEqual(receipt.data, matching);
    }
    assert.equal((await call(env, "deactivate", controls[0])).stop_state, "still_in_use");
    await assert.rejects(managedDshCall(client(grants[0]), "status"), { code: "MANAGED_GRANT_REQUIRED" });
    assert.equal((await managedDshCall(client(grants[1]), "status")).mailbox, "authenticated");
    assert.equal((await call(env, "deactivate", controls[1])).stop_state, "still_in_use");
    assert.equal((await call(env, "status", {})).state, "running");
    assert.equal(nativeChild.exitCode, null);
    assert.equal(probe.anonymous, true);
    assert.equal(probe.mailboxCount, 0);
  });
