import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { promisify } from "node:util";

const environment = realpathSync(mkdtempSync(join(tmpdir(), "coremail-shared-installation-")));
process.env.ZYMAIL_HOME = join(environment, "test-product");
after(() => rmSync(environment, { recursive: true, force: true }));

const exec = promisify(execFile);
const moduleUrl = new URL("../src/install/shared-installation.js", import.meta.url);
const pathsUrl = new URL("../src/paths.js", import.meta.url);
const platformUrl = new URL("../src/platform/paths.js", import.meta.url);
const cli = new URL("../bin/zy-mail.js", import.meta.url);
const { installPaths } = await import("../src/install/paths.js");
const { readStoreLocation } = await import("../src/install/store-location.js");
const { claimInstallation, inspectInstallation } = await import(moduleUrl.href);
const sha256 = bytes => "sha256:" + createHash("sha256").update(bytes).digest("hex");

function sandbox() {
  const home = mkdtempSync(join(environment, "user-"));
  const localAppData = join(home, "AppData", "Local");
  mkdirSync(localAppData, { recursive: true });
  const userContext = { home, localAppData, platform: process.platform };
  const standard = installPaths(userContext);
  const env = { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: localAppData,
    XDG_DATA_HOME: "", ZYMAIL_NO_CONFIG_WARNING: "1" };
  delete env.ZYMAIL_HOME;
  return { home, userContext, standard, env };
}

function installActive({ standard, appRoot = standard.appRoot, dataHome = standard.zymailHome }) {
  const version = "1.22.3";
  const directory = join(appRoot, "versions", version);
  const product = join(directory, "node_modules", "zymail");
  const entry = Buffer.from("process.stdout.write('fixture')");
  const packageSha256 = sha256("approved package");
  mkdirSync(join(product, "bin"), { mode: 0o700, recursive: true });
  mkdirSync(join(product, "contracts"), { mode: 0o700, recursive: true });
  writeFileSync(join(product, "bin", "zy-mail.js"), entry);
  writeFileSync(join(product, "package.json"), JSON.stringify({ name: "zymail", version }));
  writeFileSync(join(product, "contracts", "coremail-managed-request-v2.schema.json"), "{}");
  writeFileSync(join(directory, ".runtime-identity.json"), JSON.stringify({
    schema_version: 1, version, build_id: "sha256:" + "b".repeat(32),
    package_sha256: packageSha256, entry_sha256: sha256(entry),
  }), { mode: 0o600 });
  symlinkSync(directory, join(appRoot, "current"), process.platform === "win32" ? "junction" : "dir");
  const db = join(dataHome, "data", "mail.db");
  mkdirSync(join(dataHome, "data"), { recursive: true, mode: 0o700 });
  writeFileSync(db, "fixture mailbox bytes");
  return { db, verifiedInstallation: { kind: "active", appRoot, dataHome, version, packageSha256 } };
}

function claimInChild(user, installation) {
  const code = "const { claimInstallation } = await import(process.argv[1]);"
    + "const value = await claimInstallation(JSON.parse(process.argv[2]));"
    + "process.stdout.write(JSON.stringify(value));";
  return exec(process.execPath, ["--input-type=module", "--eval", code, moduleUrl.href,
    JSON.stringify({ userContext: user.userContext, verifiedInstallation: installation })],
    { env: user.env }).then(result => JSON.parse(result.stdout));
}

function readChildHome(user, override) {
  const env = { ...user.env };
  if (override !== undefined) env.ZYMAIL_HOME = override;
  const code = "try {const { paths } = await import(process.argv[1]);"
    + "process.stdout.write(JSON.stringify({home:paths.home,db:paths.db}));}"
    + "catch (error) { process.stdout.write(JSON.stringify({code:error.code})); }";
  return exec(process.execPath, ["--input-type=module", "--eval", code, pathsUrl.href], { env })
    .then(result => JSON.parse(result.stdout));
}

test("discover_custom_home_keeps_original_store", async () => {
  const user = sandbox();
  const original = join(user.home, "existing mail");
  const appRoot = join(user.home, "custom application");
  const active = installActive({ standard: user.standard, dataHome: original, appRoot });
  writeFileSync(join(original, "config.toml"), "# fixture settings\n");
  const before = readFileSync(active.db);
  const claimed = await claimInstallation({ userContext: user.userContext, verifiedInstallation: active.verifiedInstallation });
  assert.equal(claimed.data_home, realpathSync(original));
  assert.equal(readStoreLocation({ userContext: user.userContext }).store_id, claimed.store_id);
  const status = inspectInstallation({ userContext: user.userContext });
  assert.equal(status.state, "matched");
  assert.equal(status.active_install.version, "1.22.3");
  assert.deepEqual(await readChildHome(user), { home: realpathSync(original), db: active.db });
  assert.deepEqual(await readChildHome(user, original), { home: realpathSync(original), db: active.db });
  assert.deepEqual(await readChildHome(user, user.standard.zymailHome), { code: "MANAGED_INSTALLATION_CONFLICT" });
  const setup = await exec(process.execPath, [fileURLToPath(cli), "setup", "--agent-json"], { env: user.env });
  assert.deepEqual(JSON.parse(setup.stdout).data, { config_exists: true, data_directory_ready: true });
  const script = "const { resolveCurrentPlatformPaths } = await import(process.argv[1]);"
    + "const { appRoot, zymailHome } = resolveCurrentPlatformPaths();"
    + "process.stdout.write(JSON.stringify({ appRoot, zymailHome }));";
  const { stdout } = await exec(process.execPath, ["--input-type=module", "--eval", script, platformUrl.href], { env: user.env });
  assert.deepEqual(JSON.parse(stdout), { appRoot, zymailHome: original });
  assert.deepEqual(readFileSync(active.db), before);
  assert.equal(existsSync(user.standard.zymailHome), false);
});

test("race_creates_one_store", async () => {
  const user = sandbox();
  const first = { kind: "new", appRoot: user.standard.appRoot, dataHome: user.standard.zymailHome };
  assert.equal(inspectInstallation({ userContext: user.userContext }).state, "absent");
  const [left, right] = await Promise.all([claimInChild(user, first), claimInChild(user, first)]);
  assert.equal(left.store_id, right.store_id);
  assert.equal(readStoreLocation({ userContext: user.userContext }).store_id, left.store_id);
  assert.equal(existsSync(join(user.standard.zymailHome, "data", "mail.db")), false);
  assert.equal((await claimInChild(user, first)).store_id, left.store_id);
});

test("Windows accepts the same account directory with another case spelling", { skip: process.platform !== "win32" }, async () => {
  const user = sandbox();
  const active = installActive({ standard: user.standard });
  const claimed = await claimInstallation({ userContext: user.userContext, verifiedInstallation: active.verifiedInstallation });
  const alternate = { ...user.userContext, home: user.home.toUpperCase() };
  assert.deepEqual(readStoreLocation({ userContext: alternate }), claimed);
  assert.equal(inspectInstallation({ userContext: alternate }).state, "matched");

  const other = { ...user.userContext, home: sandbox().home };
  assert.throws(() => readStoreLocation({ userContext: other }), { code: "MANAGED_INSTALLATION_CONFLICT" });
});

test("ambiguous_root_preserves_both", async () => {
  const user = sandbox();
  const active = installActive({ standard: user.standard, dataHome: join(user.home, "existing mail") });
  const otherDir = join(user.standard.zymailHome, "data");
  mkdirSync(otherDir, { recursive: true });
  const otherDb = join(otherDir, "mail.db");
  writeFileSync(otherDb, "another store");
  const before = [readFileSync(active.db), readFileSync(otherDb)];
  await assert.rejects(claimInstallation({ userContext: user.userContext, verifiedInstallation: active.verifiedInstallation }),
    { code: "MANAGED_INSTALLATION_CONFLICT" });
  assert.deepEqual([readFileSync(active.db), readFileSync(otherDb)], before);
  assert.equal(readStoreLocation({ userContext: user.userContext }), null);
});

test("an unrecognized default store and a same-version digest mismatch preserve existing data", async () => {
  const user = sandbox();
  const dataHome = user.standard.zymailHome;
  mkdirSync(dataHome, { mode: 0o700 });
  writeFileSync(join(dataHome, "config.toml"), "# synthetic existing settings\n");
  assert.equal(inspectInstallation({ userContext: user.userContext }).state, "conflict");
  await assert.rejects(claimInstallation({ userContext: user.userContext,
    verifiedInstallation: { kind: "new", appRoot: user.standard.appRoot, dataHome } }), { code: "MANAGED_INSTALLATION_CONFLICT" });
  const active = installActive({ standard: user.standard });
  await assert.rejects(claimInstallation({ userContext: user.userContext,
    verifiedInstallation: { ...active.verifiedInstallation, packageSha256: sha256("other package") } }),
  { code: "MANAGED_INSTALLATION_CONFLICT" });
  assert.equal(readStoreLocation({ userContext: user.userContext }), null);
  assert.equal(readFileSync(join(dataHome, "config.toml"), "utf8"), "# synthetic existing settings\n");
});

test("a foreign or modified location is rejected before loading the mailbox", async () => {
  const user = sandbox();
  const target = sandbox();
  const active = installActive({ standard: user.standard });
  const created = await claimInstallation({ userContext: user.userContext, verifiedInstallation: active.verifiedInstallation });
  const name = "coremail-installation-v1.json";
  const contents = JSON.parse(readFileSync(join(user.standard.appRoot, name), "utf8"));
  mkdirSync(target.standard.appRoot, { recursive: true });
  writeFileSync(join(target.standard.appRoot, name), JSON.stringify(contents), { mode: 0o600 });
  assert.throws(() => readStoreLocation({ userContext: target.userContext }), { code: "MANAGED_INSTALLATION_CONFLICT" });
  assert.equal(inspectInstallation({ userContext: target.userContext }).state, "conflict");
  assert.equal(readStoreLocation({ userContext: user.userContext }).store_id, created.store_id);
});


test("the standard installer and a simultaneous Forge claim resume the same reservation after interruption", async () => {
  const user = sandbox();
  const installation = { kind: "new", appRoot: user.standard.appRoot, dataHome: user.standard.zymailHome };
  const start = "const { withStandardInstallation } = await import(process.argv[1]);"
    + "await withStandardInstallation(JSON.parse(process.argv[2]), () => process.exit(87));";
  const paths = { ...user.standard, data: join(user.standard.zymailHome, "data"),
    db: join(user.standard.zymailHome, "data", "mail.db") };
  await assert.rejects(exec(process.execPath, ["--input-type=module", "--eval", start, moduleUrl.href,
    JSON.stringify({ userContext: user.userContext, paths })], { env: user.env }), { code: 87 });

  const reservation = readStoreLocation({ userContext: user.userContext });
  assert.ok(reservation.store_id);
  assert.equal((await claimInChild(user, installation)).store_id, reservation.store_id);
  assert.equal(inspectInstallation({ userContext: user.userContext }).state, "absent");
  assert.equal(existsSync(paths.db), false);
});
