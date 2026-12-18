import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { installPaths } from "../src/install/paths.js";
import { createFixtureWorkspace, removeFixtureWorkspace, startProbeFixture } from "./helpers/coremail-managed-fixture.js";
import { approve, call, openApproval, owner } from "./helpers/coremail-shared-control.js";
import { nativeDshClient, nativeDshFixture } from "./helpers/coremail-managed-native-dsh.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const supported = ["darwin-arm64", "win32-x64", "win32-arm64", "linux-x64", "linux-arm64"].includes(process.platform + "-" + process.arch);

test("offline preparation leaves Coremail inactive, affirmative setup installs one standard data directory",
  { skip: !supported, timeout: process.platform === "win32" ? 300_000 : 150_000 }, async t => {
    const fixture = createFixtureWorkspace();
    const env = { ...process.env, ...fixture.env, COREMAIL_MANAGED_FIXTURE: "release",
      LOCALAPPDATA: join(fixture.home, "appdata"), TMPDIR: fixture.root, TMP: fixture.root, TEMP: fixture.root };
    mkdirSync(env.LOCALAPPDATA, { mode: 0o700 });
    Object.assign(process.env, { HOME: fixture.home, USERPROFILE: fixture.home, LOCALAPPDATA: env.LOCALAPPDATA,
      ZYMAIL_HOME: fixture.productHome });
    delete env.ZYMAIL_HOME;
    env.APPDATA = join(fixture.home, "roaming");
    const { buildManagedReleaseFixture, readCoremailFixtureVersion } = await import("./helpers/coremail-managed-release-fixture.js");
    const { processGone } = await import("../src/managed/local-store.js");
    const { createDatabase } = await import("../src/db/driver.js");
    const { checkGrantReference, managedDshCall } = await import("../src/managed/dsh-transport.js");
    const releases = [];
    const hosts = [];
    let probe;
    let browser;
    t.after(async () => {
      try {
        await browser?.close().catch(() => {});
        await Promise.allSettled(hosts.map(host => host.stop()));
        for (const release of releases) await call(env, "deactivate", release).catch(() => {});
        await probe?.close();
      } finally { removeFixtureWorkspace(fixture.root); }
    });
    probe = await startProbeFixture(fixture);

    const revision = process.env.COREMAIL_SHARED_FIXTURE_REVISION ?? execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
    const version = await readCoremailFixtureVersion(ROOT, revision);
    const { materials, envelope } = await buildManagedReleaseFixture({
      root: fixture.root, trustDir: fixture.trustDir, releaseKeys: probe.signer, inline: true, sourceRevision: revision,
      version,
    });
    const signedOrg = probe.material("signed-org", version);
    for (const name of ["enterprise-profile.json", "recipient-policy.json"]) copyFileSync(join(signedOrg, name), join(materials, name));

    const paths = installPaths({ home: fixture.home, localAppData: env.LOCALAPPDATA, appData: env.APPDATA });
    const prepared = await call(env, "prepare", { materials_dir: materials });
    assert.equal(probe.requestCount, 0);
    assert.equal(existsSync(paths.zymailHome), false);
    assert.equal(existsSync(paths.appRoot), false);

    const request = { candidate_install: prepared.candidate_install,
      owner: { ...owner("web"), session_id: randomUUID() } };
    const probeResult = await call(env, "probe", request);
    assert.equal(existsSync(paths.zymailHome), false);
    const setupId = "first-coremail-setup";
    const jobPath = join(paths.appRoot, "coremail-first-install-v1.json");
    const interrupt = `import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const rename = fs.renameSync;
      fs.renameSync = (source, target) => {
        rename(source, target);
        if (target === process.env.COREMAIL_INTERRUPT_AFTER_JOB) process.exit(87);
      };
      syncBuiltinESMExports();`;
    const child = spawn(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(interrupt),
      join(ROOT, "scripts", "coremail-managed.js"), "begin-setup", "--stdin-json", "--agent-json"], {
      env: { ...env, COREMAIL_INTERRUPT_AFTER_JOB: jobPath }, stdio: ["pipe", "ignore", "ignore"],
      signal: AbortSignal.timeout(25_000),
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify({ protocol: "coremail-managed-v2", ...request, proof: probeResult.proof, request_id: setupId }));
    assert.deepEqual(await once(child, "close"), [87, null]);
    const reservation = readFileSync(jobPath);
    assert.equal(JSON.parse(reservation).candidate_id, prepared.candidate_install.install_id);
    assert.equal(existsSync(paths.currentLink), false);
    const retry = await call(env, "probe", request);
    const setup = await call(env, "begin-setup", { ...request, proof: retry.proof, request_id: setupId });
    releases.push({ ...request, setup_request_id: setupId });
    assert.deepEqual(readFileSync(jobPath), reservation);
    const dataHome = paths.zymailHome;
    assert.equal(existsSync(paths.currentLink), true);
    assert.equal(existsSync(paths.wrapperPath), true);
    assert.equal(existsSync(join(paths.currentLink, "node_modules", ".bin")), false);
    const runtimeIdentity = JSON.parse(readFileSync(join(paths.currentLink, ".runtime-identity.json"), "utf8"));
    const upgradePolicy = JSON.parse(readFileSync(join(paths.currentLink, "node_modules", "zymail",
      "src", "db", "migrations", "supported-upgrade-sources.json"), "utf8"));
    assert.equal(runtimeIdentity.source_revision, revision);
    assert.equal(runtimeIdentity.policy_hash, upgradePolicy.policy_hash);
    assert.equal(runtimeIdentity.migration_bundle_hash, upgradePolicy.migration_bundle_hash);
    assert.equal(existsSync(join(dataHome, "data", "mail.db")), true);
    assert.equal(existsSync(join(fixture.productHome, "data", "mail.db")), false);
    const first = await call(env, "status", {});
    assert.equal(first.state, "running");
    assert.equal(first.service_mode, "on_demand");
    assert.equal(first.store_id, JSON.parse(reservation).store_id);
    assert.equal(existsSync(join(dataHome, "config.toml")), false);

    const page = await openApproval(setup.setup_url);
    assert.equal((await (await page.send("setup")).json()).identity_ready, false);
    const currentJobs = await fetch(new URL("/api/jobs", page.url), { headers: { cookie: page.cookie } });
    assert.equal(currentJobs.status, 403);
    const address = "new-mailbox@example.invalid";
    const sessionPath = join(dataHome, "data", "api-session.json");
    const writeSession = savedAt => writeFileSync(sessionPath, JSON.stringify({
      sid: "isolated-fixture", cookieString: "fixture=1", verified_account: address, savedAt,
    }), { mode: 0o600 });
    const configured = await page.send("identity", { name: "Fixture", email: address });
    assert.equal(configured.status, 200);
    assert.equal((await configured.json()).login_required, true);
    assert.match(readFileSync(join(dataHome, "config.toml"), "utf8"), /new-mailbox@example.invalid/u);
    appendFileSync(join(dataHome, "config.toml"), "\n[webui]\nbackground_sync = false\n");
    // Exercise the verified local session shape using a synthetic fixture only.
    writeSession(new Date().toISOString());
    const firstApproval = await (await page.send("setup")).json();
    assert.equal(firstApproval.login_required, false);
    assert.equal(firstApproval.connection_approved, false);
    assert.equal((await page.send("approve")).status, 200);
    const active = { owner: request.owner, active_install: setup.active_install };
    const { proof } = await call(env, "probe", active);
    const requestId = "first-activation";
    const activity = { ...active, activation_request_id: requestId };
    releases.push(activity);
    const linked = await call(env, "activate", { ...active, proof, lease_ms: 120_000, request_id: requestId });
    assert.equal(linked.mailbox, "authenticated");
    assert.equal(linked.store_id, first.store_id);
    assert.equal(linked.instance.id, first.instance_id);
    assert.equal(probe.mailboxCount, 0);
    assert.equal(envelope.payload.checked.runtime.managed.shared.protocol, "coremail-managed-v2");

    const subject = "Coremail first installation fixture";
    const db = createDatabase(join(dataHome, "data", "mail.db"));
    try {
      db.prepare("INSERT INTO emails(message_id,subject,from_name,date,is_read) VALUES(?,?,?,?,?)")
        .run("first-install-fixture-mail", subject, "Fixture", "2026-12-02T01:00:00Z", 0);
    } finally { db.close(); }

  const desktop = { ...active, owner: { ...owner("desktop"), session_id: randomUUID() } };
    const desktopProbe = await call(env, "probe", desktop);
    const desktopSetup = await call(env, "begin-setup",
      { ...desktop, proof: desktopProbe.proof, request_id: "desktop-setup" });
    releases.push({ ...desktop, setup_request_id: "desktop-setup" });
    await approve(desktopSetup.setup_url);
    const second = await call(env, "activate",
      { ...desktop, proof: desktopProbe.proof, lease_ms: 120_000, request_id: "desktop-activation" });
    const desktopActivity = { ...desktop, activation_request_id: "desktop-activation" };
    releases.push(desktopActivity);
    assert.equal(second.store_id, linked.store_id);
    assert.equal(second.instance.pid, linked.instance.pid);
    const configFor = (connection, activated) => ({
      protocol: "coremail-managed-v2", install: active.active_install, store_id: activated.store_id,
      owner: connection.owner, instance: { id: activated.instance.id, port: activated.instance.port },
      grant: activated.grant, zyMailRoot: activated.dsh_mail.zyMailRoot, nodePath: activated.dsh_mail.nodePath,
      clientSha256: activated.dsh_mail.client_sha256,
    });
    const configs = [configFor(active, linked), configFor(desktop, second)];
    const references = configs.map(({ protocol, install, store_id, owner, grant, instance }) =>
      checkGrantReference({ protocol, install, store_id, owner, grant, instance }));
    for (const reference of references) {
      assert.equal((await managedDshCall(reference, "search", { query: subject })).matches[0]?.subject, subject);
    }

    let browserPages = [];
    if (process.env.COREMAIL_DSH_EXECUTABLE) {
      const launch = nativeDshFixture(process.env.COREMAIL_DSH_EXECUTABLE, fixture);
      hosts.push(...configs.map(request => launch(request.owner.profile_id)));
      const descriptions = [linked.dsh_mail, second.dsh_mail];
      const mounts = await Promise.all(hosts.map((host, index) => host.exchange("mount", {
        entry: descriptions[index].entry, config: configs[index], withLifecycle: index === 0,
      })));
      const state = await Promise.all(hosts.map(host => host.exchange("check", { mailbox: "authenticated", query: subject })));
      assert.deepEqual(state.map(result => result.instance_id), [linked.instance.id, linked.instance.id]);
      for (const [index, host] of hosts.entries()) {
        const response = await host.request(mounts[index].client_url);
        if (response.status !== 200) {
          const error = await response.json().catch(() => null);
          assert.fail("native Client " + configs[index].owner.profile_id + " returned "
            + response.status + " " + (error?.error?.code ?? "without a coded result"));
        }
        await response.arrayBuffer();
      }
      const { chromium } = await import("playwright-core");
      browser = await chromium.launch({ env: { PATH: process.env.PATH, ...fixture.env, TMPDIR: fixture.root } });
      browserPages = await Promise.all(hosts.map(async (host, index) => {
        const page = await nativeDshClient(browser, host);
        return { page, mounted: await page.load(mounts[index].client_url) };
      }));
      for (const { page, mounted } of browserPages) {
        const result = await page.use(mounted, subject);
        assert.equal(result.status, 200);
        assert.equal(result.body.recent_mails[0]?.subject, subject);
      }
      await hosts[0].exchange("withdraw");
      const headers = { "x-dsh-mail-mount": mounts[0].mount_id };
      assert.equal((await hosts[0].request("/api/dsh-mail/email", headers)).status, 404);
      assert.equal((await hosts[0].request(mounts[0].client_url)).status, 404);
      assert.equal((await managedDshCall(references[0], "status")).mailbox, "authenticated");
      assert.equal((await browserPages[1].page.use(browserPages[1].mounted)).status, 200);

      const remounted = await hosts[0].exchange("mount", {
        entry: descriptions[0].entry, config: configs[0], withLifecycle: true,
      });
      const web = browserPages[0];
      assert.equal((await web.page.use(web.mounted)).status, 403);
      web.mounted = await web.page.load(remounted.client_url);
      assert.equal((await web.page.use(web.mounted, subject)).status, 200);
    }

    writeSession("2000-01-01T00:00:00.000Z");
    for (const reference of references) {
      assert.equal((await managedDshCall(reference, "status")).mailbox, "login_required");
    }
    const reauth = { ...active, setup_request_id: "resume-mailbox-login" };
    const reauthProof = await call(env, "probe", active);
    const reauthSetup = await call(env, "begin-setup",
      { ...active, proof: reauthProof.proof, request_id: reauth.setup_request_id });
    releases.push(reauth);
    const reauthPage = await openApproval(reauthSetup.setup_url);
    const expired = await (await reauthPage.send("setup")).json();
    assert.equal(expired.login_required, true);
    assert.equal(expired.connection_approved, true);
    const connectionPage = await browser?.newPage();
    if (connectionPage) {
      await connectionPage.goto(reauthSetup.setup_url);
      await connectionPage.getByRole("button", { name: "登录 Coremail" }).waitFor({ timeout: 5000 });
      assert.equal(await connectionPage.getByRole("button", { name: "允许连接" }).isVisible(), false);
    }

    writeSession(new Date().toISOString());
    const resumed = await (await reauthPage.send("setup")).json();
    assert.equal(resumed.login_required, false);
    assert.equal(resumed.connection_approved, true);
    if (connectionPage) {
      await connectionPage.goto("about:blank");
      await connectionPage.goto(reauthSetup.setup_url);
      await connectionPage.getByText("已允许连接，可以返回宿主应用。", { exact: true }).waitFor({ timeout: 5000 });
      assert.equal(await connectionPage.getByRole("button", { name: "允许连接" }).isVisible(), false);
      await connectionPage.close();
    }
    for (const reference of references) {
      assert.equal((await managedDshCall(reference, "search", { query: subject })).matches[0]?.subject, subject);
    }
    assert.equal((await call(env, "deactivate", reauth)).stop_state, "still_in_use");

    const cli = join(paths.currentLink, "node_modules", "zymail", "bin", "zy-mail.js");
    const result = execFileSync(process.execPath, [cli, "setup", "--agent-json"], { env, encoding: "utf8" });
    assert.deepEqual(JSON.parse(result).data, { config_exists: true, data_directory_ready: true });

    const { inspectVerifiedInstallUpgrade, runInstallUpgrade } = await import("../src/install/upgrade.js");
    const { loadSourceCatalog } = await import("../src/upgrade/catalog.js");
    const build = { target_version: runtimeIdentity.version, build_id: runtimeIdentity.build_id,
      source_revision: runtimeIdentity.source_revision, package_sha256: runtimeIdentity.package_sha256,
      policy_hash: runtimeIdentity.policy_hash, migration_bundle_hash: runtimeIdentity.migration_bundle_hash };
    const inspection = await inspectVerifiedInstallUpgrade({ paths, build, policy: upgradePolicy, catalog: loadSourceCatalog() });
    assert.equal(inspection.source.route, "reinstall");
    const takeover = { paths, inspection, versionDir: realpathSync(paths.currentLink), adapters: {
      inspectService: () => ({ active: false, registered: false, enabled: false }),
    } };
    assert.equal((await runInstallUpgrade(takeover)).code, "UPGRADE_ON_DEMAND_REATTACH_REQUIRED");
    const reuse = await runInstallUpgrade({ ...takeover, reuseOnDemand: true });
    assert.equal(reuse.no_op, true);
    assert.equal(reuse.state.status, "current");
    assert.equal(existsSync(join(dataHome, "data", "upgrade", "jobs")), false);

    const disconnect = { ...activity, disconnect: true };
    assert.equal((await call(env, "deactivate", disconnect)).stop_state, "still_in_use");
    await assert.rejects(managedDshCall(references[0], "status"), { code: "MANAGED_GRANT_REQUIRED" });
    await call(env, "activate", { ...active, proof, lease_ms: 120_000, request_id: "after-disconnect" }, "MANAGED_CONSENT_REQUIRED");
    assert.equal((await managedDshCall(references[1], "status")).mailbox, "authenticated");
    if (hosts.length) {
      await hosts[0].exchange("revoked");
      assert.equal((await browserPages[0].page.use(browserPages[0].mounted)).status, 403);
      assert.equal((await browserPages[1].page.use(browserPages[1].mounted)).status, 200);
      await Promise.all(hosts.map(host => host.exchange("unmount")));
    }

    const reconnect = { ...active, owner: { ...active.owner, generation: active.owner.generation + 1 } };
    const { proof: reconnectProof } = await call(env, "probe", reconnect);
    const reconnectSetup = { ...reconnect, setup_request_id: "approve-again" };
    releases.push(reconnectSetup);
    const { setup_url } = await call(env, "begin-setup",
      { ...reconnect, proof: reconnectProof, request_id: reconnectSetup.setup_request_id });
    await approve(setup_url);
    const reactivated = { ...reconnect, activation_request_id: "reconnect" };
    releases.push(reactivated);
    const newer = await call(env, "activate",
      { ...reconnect, proof: reconnectProof, lease_ms: 120_000, request_id: reactivated.activation_request_id });
    assert.equal(newer.store_id, linked.store_id);
    assert.equal(newer.instance.id, linked.instance.id);
    assert.equal((await call(env, "deactivate", disconnect)).stop_state, "still_in_use");
    const { protocol, install, store_id, owner: reconnectedOwner, grant, instance } = configFor(reconnect, newer);
    const reconnected = checkGrantReference({ protocol, install, store_id, owner: reconnectedOwner, grant, instance });
    assert.equal((await managedDshCall(reconnected, "search", { query: subject })).matches[0]?.subject, subject);
    assert.equal((await managedDshCall(references[1], "status")).mailbox, "authenticated");
    assert.equal((await call(env, "deactivate", reactivated)).stop_state, "still_in_use");

    assert.equal((await call(env, "deactivate", desktopActivity)).stop_state, "stopped");
    assert.equal(processGone(linked.instance.pid), true);
    assert.equal((await call(env, "status", {})).store_id, first.store_id);
    assert.equal(existsSync(join(dataHome, "config.toml")), true);

    const legacyProtocol = "coremail-managed-v1";
    const { installation: legacy } = await call(env, "prepare", { protocol: legacyProtocol, materials_dir: materials });
    const legacyRef = { protocol: legacyProtocol, install: { version: legacy.version, install_id: legacy.install_id } };
    const legacyOwner = { profile_id: "web", session_id: randomUUID(), generation: 1 };
    const { proof: legacyProof } = await call(env, "probe", { ...legacyRef, owner: legacyOwner });
    const legacyKey = "legacy-after-shared-install";
    await call(env, "activate", { ...legacyRef, owner: legacyOwner, request_id: legacyKey, proof: legacyProof, lease_ms: 30_000 },
      "MANAGED_UPDATE_REQUIRED");
    const after = await call(env, "status", { ...legacyRef, owner: legacyOwner, activation_request_id: legacyKey });
    assert.equal(after.request, "unknown");
    assert.equal(after.holders, 0);
    assert.equal(existsSync(join(fixture.dshHome, legacyProtocol, "data")), false);
    assert.equal((await call(env, "status", {})).store_id, first.store_id);
  });

test("Windows takes over same-version npm launchers and leaves the ordinary CLI usable after disconnect",
  { skip: process.platform !== "win32", timeout: 300_000 }, async t => {
    const fixture = createFixtureWorkspace();
    const env = { ...process.env, ...fixture.env, COREMAIL_MANAGED_FIXTURE: "release",
      LOCALAPPDATA: join(fixture.home, "appdata"), APPDATA: join(fixture.home, "roaming"),
      TMPDIR: fixture.root, TMP: fixture.root, TEMP: fixture.root };
    mkdirSync(env.LOCALAPPDATA, { mode: 0o700 });
    const saved = Object.fromEntries(["HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "ZYMAIL_HOME"]
      .map(key => [key, process.env[key]]));
    for (const key of Object.keys(saved)) process.env[key] = env[key];
    delete env.ZYMAIL_HOME;
    const releases = [];
    let probe;
    t.after(async () => {
      try {
        for (const release of releases.reverse()) await call(env, "deactivate", release).catch(() => {});
        await probe?.close();
      } finally {
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        removeFixtureWorkspace(fixture.root);
      }
    });
    const { buildManagedReleaseFixture } = await import("./helpers/coremail-managed-release-fixture.js");
    const { installOfflinePackage, OFFLINE_POLICY_DEFAULT_FILES } = await import("../src/install/offline.js");
    const { activateVersion, writeVerifiedRuntimeIdentity } = await import("../src/install/runtime.js");
    const { withStandardInstallation } = await import("../src/install/shared-installation.js");
    const { writeCliWrapper } = await import("../src/install/wrapper.js");
    const { createDatabase } = await import("../src/db/driver.js");
    const { processGone } = await import("../src/managed/local-store.js");
    const { readForgeRuntimeBundle } = await import("../scripts/lib/coremail-forge-runtime.js");
    probe = await startProbeFixture(fixture);
    const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
    const version = "1.24.3";
    const organization = probe.material("same-version-org", version);
    const defaults = [
      { path: OFFLINE_POLICY_DEFAULT_FILES.profile, content: Buffer.from(JSON.stringify(probe.profile.product_profile)) },
      { path: OFFLINE_POLICY_DEFAULT_FILES.policy, content: readFileSync(join(organization, "recipient-policy.json")) },
    ];
    const { materials, lock, spec, officialTrust } = await buildManagedReleaseFixture({
      root: fixture.root, trustDir: fixture.trustDir, releaseKeys: probe.signer, inline: true,
      sourceRevision: revision, version: JSON.parse(readFileSync(join(ROOT, "package.json"))).version, nextVersion: version,
      runtimeEntries: defaults,
    });
    for (const name of ["enterprise-profile.json", "recipient-policy.json"]) copyFileSync(join(organization, name), join(materials, name));
    const { offlineArchive, runtime } = await readForgeRuntimeBundle({ lock, target: spec.target, root: materials, officialTrust });
    const paths = installPaths({ home: fixture.home, localAppData: env.LOCALAPPDATA, appData: env.APPDATA });
    const versionDir = join(paths.versionsDir, version);
    const npmBins = join(versionDir, "node_modules", ".bin");
    const launchers = ["semver", "semver.cmd", "semver.ps1", "marked", "marked.cmd", "marked.ps1"];
    const dataHome = paths.zymailHome;
    const email = "existing-mailbox@example.invalid";
    const subject = "Existing Windows Coremail fixture";
    const config = join(dataHome, "config.toml");
    const originalConfig = `[user]\nname = "Fixture"\nemail = "${email}"\n[webui]\nbackground_sync = false\n`;
    await withStandardInstallation({ paths }, async () => {
      installOfflinePackage({ stageDir: versionDir, packagePath: offlineArchive, expectedVersion: version });
      for (const { path } of defaults) unlinkSync(join(versionDir, path));
      // The workflow's native npm ci generated these launchers for the very dependencies in the signed fixture.
      mkdirSync(npmBins);
      for (const name of launchers) copyFileSync(join(ROOT, "node_modules", ".bin", name), join(npmBins, name));
      const policy = JSON.parse(readFileSync(join(versionDir, "node_modules", "zymail", "src", "db", "migrations",
        "supported-upgrade-sources.json")));
      writeVerifiedRuntimeIdentity({ versionDir, version, packageSha256: "sha256:" + runtime.assets.application.sha256,
        buildId: runtime.build_id, sourceRevision: lock.source_revision, policy });
      assert.equal((await activateVersion({ paths, versionDir })).ok, true);
      writeCliWrapper({ paths });
      mkdirSync(join(dataHome, "policies"), { recursive: true, mode: 0o700 });
      copyFileSync(join(organization, "recipient-policy.json"), join(dataHome, "policies", "recipient-policy.json"));
      writeFileSync(join(dataHome, "policies", "product-profile.json"), JSON.stringify(probe.profile.product_profile));
      mkdirSync(join(dataHome, "data"), { recursive: true, mode: 0o700 });
      writeFileSync(config, originalConfig);
      writeFileSync(join(dataHome, "data", "api-session.json"), JSON.stringify({ sid: "isolated-fixture",
        cookieString: "fixture=1", verified_account: email, savedAt: new Date().toISOString() }));
      const db = createDatabase(join(dataHome, "data", "mail.db"));
      try {
        db.prepare("INSERT INTO emails(message_id,subject,date,is_read) VALUES(?,?,?,?)")
          .run("windows-existing-store", subject, "2026-12-05T01:00:00Z", 0);
      } finally { db.close(); }
    });
    const ordinaryCli = () => {
      const cmd = join(env.SystemRoot, "System32", "cmd.exe");
      const stdout = execFileSync(cmd, ["/d", "/s", "/c", `""${paths.wrapperPath}" setup --agent-json"`], {
        env, cwd: fixture.root, encoding: "utf8", windowsVerbatimArguments: true, timeout: 15_000,
      });
      return JSON.parse(stdout).data;
    };
    const ordinaryBefore = ordinaryCli();
    assert.deepEqual(ordinaryBefore, { config_exists: true, data_directory_ready: true });
    const existing = await call(env, "status", {});
    const prepared = await call(env, "prepare", { materials_dir: materials });
    assert.equal(probe.requestCount, 0);
    const request = { candidate_install: prepared.candidate_install, owner: owner("existing-windows") };
    const { proof } = await call(env, "probe", request);
    const setupRequest = { ...request, proof, request_id: "windows-same-version" };
    for (const name of launchers.slice(0, 3)) {
      const path = join(npmBins, name);
      const original = readFileSync(path);
      try {
        appendFileSync(path, "\n");
        await call(env, "begin-setup", setupRequest, "MANAGED_INSTALLED_RUNTIME_CHANGED");
      } finally { writeFileSync(path, original); }
    }
    const cmdShim = join(npmBins, "semver.cmd");
    const originalCmd = readFileSync(cmdShim);
    try {
      copyFileSync(join(npmBins, "marked.cmd"), cmdShim);
      await call(env, "begin-setup", setupRequest, "MANAGED_INSTALLED_RUNTIME_CHANGED");
    } finally { writeFileSync(cmdShim, originalCmd); }

    const setup = await call(env, "begin-setup", setupRequest);
    const active = { owner: request.owner, active_install: setup.active_install };
    releases.push({ ...active, setup_request_id: setupRequest.request_id });
    assert.deepEqual(setup.active_install, existing.active_install);
    assert.equal(realpathSync(paths.currentLink), realpathSync(versionDir));
    await approve(setup.setup_url);
    const activeProof = await call(env, "probe", active);
    const requestId = "activate-existing-windows";
    const linked = await call(env, "activate", { ...active, proof: activeProof.proof, request_id: requestId, lease_ms: 120_000 });
    const release = { ...active, activation_request_id: requestId, disconnect: true };
    releases.push(release);
    assert.equal(linked.dsh_mail.version, version);
    assert.equal(linked.mailbox, "authenticated");
    assert.equal((await call(env, "deactivate", release)).stop_state, "stopped");
    assert.equal(processGone(linked.instance.pid), true);
    assert.deepEqual(ordinaryCli(), ordinaryBefore);
    assert.equal(readFileSync(config, "utf8"), originalConfig);
    for (const name of launchers) assert.deepEqual(readFileSync(join(npmBins, name)), readFileSync(join(ROOT, "node_modules", ".bin", name)));
    const retained = createDatabase(join(dataHome, "data", "mail.db"));
    try {
      assert.equal(retained.prepare("SELECT subject FROM emails WHERE message_id = ?").get("windows-existing-store")?.subject, subject);
    } finally { retained.close(); }
    assert.equal(probe.mailboxCount, 0);
  });

test("a signed next version upgrades one data root and both approved profiles reconnect",
  { skip: !supported, timeout: process.platform === "win32" ? 300_000 : 180_000 }, async t => {
    const fixture = createFixtureWorkspace();
    const env = { ...process.env, ...fixture.env, COREMAIL_MANAGED_FIXTURE: "release",
      LOCALAPPDATA: join(fixture.home, "appdata"), APPDATA: join(fixture.home, "roaming"),
      TMPDIR: fixture.root, TMP: fixture.root, TEMP: fixture.root };
    mkdirSync(env.LOCALAPPDATA, { mode: 0o700 });
    Object.assign(process.env, { HOME: fixture.home, USERPROFILE: fixture.home, LOCALAPPDATA: env.LOCALAPPDATA,
      ZYMAIL_HOME: fixture.productHome });
    delete env.ZYMAIL_HOME;
    const { buildManagedReleaseFixture, readCoremailFixtureVersion } = await import("./helpers/coremail-managed-release-fixture.js");
    const { processGone } = await import("../src/managed/local-store.js");
    const { createDatabase } = await import("../src/db/driver.js");
    const hosts = [];
    const releases = [];
    let probe;
    let browser;
    t.after(async () => {
      try {
        await browser?.close().catch(() => {});
        await Promise.allSettled(hosts.map(host => host.stop()));
        for (const release of releases.reverse()) await call(env, "deactivate", release).catch(() => {});
        await probe?.close();
      } finally { removeFixtureWorkspace(fixture.root); }
    });
    probe = await startProbeFixture(fixture, { mailbox: { sid: "isolated-fixture", cookieString: "fixture=1" } });
    const { newPublicId } = await import("../src/workspace/ids.js");
    const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
    const version = await readCoremailFixtureVersion(ROOT, revision);
    const [major, minor, patch] = version.split(".").map(Number);
    const nextVersion = `${major}.${minor}.${patch + 1}`;
    const common = { root: fixture.root, releaseKeys: probe.signer, inline: true, sourceRevision: revision,
      version, officialSigningKeys: generateKeyPairSync("ed25519") };
    const first = await buildManagedReleaseFixture({ ...common, trustDir: fixture.trustDir });
    const next = await buildManagedReleaseFixture({ ...common, nextVersion, materials: join(fixture.root, "upgrade-materials") });
    const org = probe.material("signed-org", version);
    for (const delivery of [first, next]) {
      for (const file of ["enterprise-profile.json", "recipient-policy.json"]) copyFileSync(join(org, file), join(delivery.materials, file));
    }
    const [prepared, candidate] = await Promise.all([first, next].map(delivery => call(env, "prepare", { materials_dir: delivery.materials })));
    assert.equal(probe.requestCount, 0);
    const paths = installPaths({ home: fixture.home, localAppData: env.LOCALAPPDATA, appData: env.APPDATA });
  const users = [owner("web"), owner("desktop")];
    const setupRequest = { owner: users[0], candidate_install: prepared.candidate_install };
    const startProbe = await call(env, "probe", setupRequest);
    const setup = await call(env, "begin-setup", { ...setupRequest, proof: startProbe.proof, request_id: "upgrade-first-setup" });
    releases.push({ ...setupRequest, setup_request_id: setup.setup_request_id });
    const page = await openApproval(setup.setup_url);
    const email = "upgrade-fixture@example.invalid";
    assert.equal((await page.send("identity", { name: "Fixture", email })).status, 200);
    const config = join(paths.zymailHome, "config.toml");
    appendFileSync(config, `\n[webui]\nbackground_sync = false\n[attachments]\nimport_roots = [${JSON.stringify(fixture.root)}]\n`);
    const session = join(paths.zymailHome, "data", "api-session.json");
    writeFileSync(session, JSON.stringify({ sid: "isolated-fixture", cookieString: "fixture=1", verified_account: email,
      savedAt: new Date().toISOString() }), { mode: 0o600 });
    assert.equal((await page.send("approve")).status, 200);
    const desktop = { owner: users[1], active_install: setup.active_install };
    const desktopProbe = await call(env, "probe", desktop);
    const desktopSetup = await call(env, "begin-setup", { ...desktop, proof: desktopProbe.proof, request_id: "upgrade-second-setup" });
    releases.push({ ...desktop, setup_request_id: desktopSetup.setup_request_id });
    await approve(desktopSetup.setup_url);

    const db = createDatabase(join(paths.zymailHome, "data", "mail.db"));
    const subject = "Coremail upgrade fixture mail";
    try { db.prepare("INSERT INTO emails(message_id,subject,from_name,date,is_read) VALUES(?,?,?,?,?)")
      .run("upgrade-fixture-mail", subject, "Fixture", "2026-12-02T01:00:00Z", 0); } finally { db.close(); }
    const cli = join(paths.currentLink, "node_modules", "zymail", "bin", "zy-mail.js");
    const runCli = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args, "--agent-json"], { env, encoding: "utf8" }));
    const file = join(fixture.root, "draft-attachment.txt");
    const contents = "Coremail isolated draft attachment";
    writeFileSync(file, contents);
    const input = join(fixture.root, "draft.json");
    writeFileSync(input, JSON.stringify({ request_id: newPublicId("req"), actor: "external_agent", to: ["recipient@example.invalid"],
      subject: "Coremail upgrade fixture draft", html_body: "<p>Retain this draft.</p>", attachments: [file] }));
    const draft = runCli("draft", "prepare", "--input", input);
    assert.equal(draft.code, "DRAFT_PREPARED");
    const beforeDraft = runCli("draft", "show", draft.data.draft.draft_id).data;
    const originalConfig = readFileSync(config);
    const originalSession = readFileSync(session);

    const attach = async (active_install, request_id) => Promise.all(users.map(async owner => {
      const active = { owner, active_install };
      const { proof } = await call(env, "probe", active);
      const grant = await call(env, "activate", { ...active, proof, request_id, lease_ms: 120_000 });
      releases.push({ ...active, activation_request_id: request_id });
      return { ...grant, config: { protocol: "coremail-managed-v2", install: active_install, owner,
        store_id: grant.store_id, instance: { id: grant.instance.id, port: grant.instance.port }, grant: grant.grant,
        zyMailRoot: grant.dsh_mail.zyMailRoot, nodePath: grant.dsh_mail.nodePath, clientSha256: grant.dsh_mail.client_sha256 } };
    }));
    const { checkGrantReference, managedDshCall } = await import("../src/managed/dsh-transport.js");
    const grantReference = ({ protocol, install, store_id, owner, grant, instance }) => checkGrantReference({ protocol, install, store_id, owner, grant, instance });
    const readBoth = async links => {
      assert.equal(links[0].instance.id, links[1].instance.id);
      if (hosts.length) {
        const mounts = await Promise.all(hosts.map((host, i) => host.exchange("mount", { entry: links[i].dsh_mail.entry, config: links[i].config })));
        const checked = await Promise.all(hosts.map(host => host.exchange("check", { mailbox: "authenticated", query: subject })));
        assert.deepEqual(checked.map(row => row.instance_id), links.map(link => link.instance.id));
        return mounts;
      }
      for (const link of links) {
        const data = await managedDshCall(grantReference(link.config), "search", { query: subject });
        assert.equal(data.matches[0]?.subject, subject);
      }
      return [];
    };
    const old = await attach(setup.active_install, "before-upgrade");
    if (process.env.COREMAIL_DSH_EXECUTABLE) {
      const launch = nativeDshFixture(process.env.COREMAIL_DSH_EXECUTABLE, fixture);
      hosts.push(...users.map(user => launch(user.profile_id)));
    }
    await readBoth(old);
    const candidateRequest = { owner: users[0], candidate_install: candidate.candidate_install };
    const candidateProof = await call(env, "probe", candidateRequest);
    const update = { ...candidateRequest, active_install: setup.active_install, proof: candidateProof.proof };
    await call(env, "upgrade", { ...update, owner: users[1] }, "MANAGED_PROOF_INVALID");
    const concurrent = await Promise.all([call(env, "upgrade", update), call(env, "upgrade", update)]);
    const upgraded = concurrent.find(receipt => !receipt.reused);
    const retry = concurrent.find(receipt => receipt.reused);
    assert.ok(upgraded && retry);
    assert.equal(upgraded.active_install.version, nextVersion);
    assert.equal(upgraded.service_mode, "on_demand");
    assert.equal(upgraded.store_id, old[0].store_id);
    assert.equal(upgraded.reused, false);
    assert.equal(processGone(old[0].instance.pid), true);
    assert.equal((await call(env, "status", { active_install: upgraded.active_install })).state, "stopped");
    assert.deepEqual(retry, { ...upgraded, reused: true });
    for (const link of old) await assert.rejects(managedDshCall(grantReference(link.config), "status"), { code: "MANAGED_GRANT_REQUIRED" });
    assert.deepEqual(readFileSync(config), originalConfig);
    assert.deepEqual(readFileSync(session), originalSession);
    assert.deepEqual(runCli("draft", "show", draft.data.draft.draft_id).data, beforeDraft);
    const hash = createHash("sha256").update(contents).digest("hex");
    assert.equal(readFileSync(join(paths.zymailHome, "data", "workspace", "objects", "sha256", hash.slice(0, 2), hash.slice(2, 4), hash), "utf8"), contents);

    const current = await attach(upgraded.active_install, "after-upgrade");
    for (const link of current) {
      assert.equal(link.store_id, upgraded.store_id);
      assert.equal(link.dsh_mail.version, nextVersion);
      assert.ok(link.instance.generation > old[0].instance.generation);
    }
    await assert.rejects(managedDshCall(grantReference({ ...current[0].config, grant: old[0].grant }), "status"),
      { code: "MANAGED_GRANT_REQUIRED" });
    const mounts = await readBoth(current);
    await Promise.all(hosts.map((host, i) => host.exchange("stale", { foreignMount: mounts[1 - i].mount_id })));
    const clients = [];
    if (hosts.length) {
      const { chromium } = await import("playwright-core");
      browser = await chromium.launch({ env: { PATH: process.env.PATH, ...fixture.env, TMPDIR: fixture.root } });
      clients.push(...await Promise.all(hosts.map(async (host, i) => {
        const client = await nativeDshClient(browser, host);
        const mount = await client.load(mounts[i].client_url);
        const result = await client.use(mount, subject);
        assert.equal(result.status, 200);
        assert.equal(result.body.recent_mails[0]?.subject, subject);
        return { client, mount };
      })));
    }
    const release = (owner, disconnect) => call(env, "deactivate", { active_install: upgraded.active_install, owner,
      activation_request_id: "after-upgrade", ...(disconnect && { disconnect: true }) });
    assert.equal((await release(users[0], true)).stop_state, "still_in_use");
    await assert.rejects(managedDshCall(grantReference(current[0].config), "status"), { code: "MANAGED_GRANT_REQUIRED" });
    assert.equal((await managedDshCall(grantReference(current[1].config), "status")).mailbox, "authenticated");
    for (const [i, { client, mount }] of clients.entries()) {
      assert.equal((await client.use(mount)).status, i === 0 ? 403 : 200);
    }
    await Promise.all(hosts.map(host => host.exchange("unmount")));
    assert.equal((await release(users[1])).stop_state, "stopped");
    assert.equal(processGone(current[0].instance.pid), true);
    assert.equal(probe.mailboxCount, 0);
    assert.equal(probe.anonymous, true);
  });
