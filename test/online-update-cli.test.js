import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { resolvePlatformPaths } from "../src/platform/paths.js";

const root = join(import.meta.dirname, "..");
const cliPath = join(root, "bin", "zy-mail.js");
const installationUrl = pathToFileURL(join(root, "src", "update", "installation.js")).href;
const configSpecifier = "../src/update/config.js";
const applySpecifier = "../src/update/apply.js";
const version = "1.18.23";
const buildId = `sha256:${"a".repeat(32)}`;
const candidateId = "b".repeat(64);

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "zymail-update-cli-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const local = join(home, "local");
  const mailbox = join(home, "mailbox");
  const install = resolvePlatformPaths({ home, xdgDataHome: local, localAppData: local,
    appData: join(home, "roaming"), zymailHome: mailbox });
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_DATA_HOME: local, LOCALAPPDATA: local,
    APPDATA: join(home, "roaming"), ZYMAIL_HOME: mailbox, NO_COLOR: "1", NODE_OPTIONS: "" };
  return { install, env };
}

function moduleUrl(source) {
  return `data:text/javascript,${encodeURIComponent(source)}`;
}

function runCli(env, args, replacements, { input, tty = false } = {}) {
  const targets = Object.entries(replacements).map(([path, source]) => [
    pathToFileURL(resolve(root, "bin", path)).href, moduleUrl(source)]);
  const registration = moduleUrl(`
    import { registerHooks } from "node:module";
    if (${tty}) { process.stdin.isTTY = true; process.stdout.isTTY = true; }
    const modules = new Map(${JSON.stringify(targets)});
    registerHooks({ resolve(specifier, context, next) {
      const result = next(specifier, context);
      if (context.parentURL?.startsWith("data:")) return result;
      const url = modules.get(result.url);
      return url ? { url, shortCircuit: true } : result;
    } });
  `);
  const result = spawnSync(process.execPath, ["--import", registration, cliPath, ...args], {
    cwd: root, env, input, encoding: "utf8", timeout: 10_000,
  });
  assert.ifError(result.error);
  const { stdout, stderr } = result;
  return { exitCode: result.status, stdout, stderr, envelope: args.includes("--agent-json") ? JSON.parse(stdout) : null };
}

function installFixture(install) {
  const versionDir = join(install.versionsDir, version);
  const packageRoot = join(versionDir, "node_modules", "zymail");
  const binDir = join(packageRoot, "bin");
  mkdirSync(binDir, { recursive: true });
  const entry = "// test runtime entry\n";
  const entryPath = join(binDir, "zy-mail.js");
  const identityPath = join(versionDir, ".runtime-identity.json");
  writeFileSync(entryPath, entry);
  writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "zymail", version }));
  writeFileSync(identityPath, JSON.stringify({ schema_version: 1, version,
    package_sha256: `sha256:${"f".repeat(64)}`,
    entry_sha256: `sha256:${createHash("sha256").update(entry).digest("hex")}`,
    build_id: buildId,
  }));
  symlinkSync(versionDir, install.currentLink, process.platform === "win32" ? "junction" : "dir");
  return { packageRoot, entryPath, identityPath };
}

function localModules(install, packageRoot, discoverSource) {
  return {
    [configSpecifier]: 'export const readManagedUpdateConfig = () => ({ enabled: true, channel: "development" });',
    "../src/update/installation.js": `import { readUpdateInstallation as read, resolveUpdateInstallPaths as resolve } from ${JSON.stringify(installationUrl)};
      const runningPackageRoot = ${JSON.stringify(packageRoot)};
      export const resolveUpdateInstallPaths = () => (${JSON.stringify(install)} ?? resolve({ runningPackageRoot }));
      export const readUpdateInstallation = ({ install }) => read({ install, runningPackageRoot });`,
    "../src/update/service.js": discoverSource ?? 'throw new Error("network discovery must not be loaded");',
  };
}

test("update rejects unknown and repeated arguments before opening config, status or registry", (t) => {
  const { install, env } = fixture(t);
  const replacements = { [configSpecifier]: 'throw new Error("config must not be loaded");' };
  for (const args of [[], ["apply"], ["status", "status"], ["check", "--registry", "https://example.invalid"],
    ["check", "--agent-json"], ["status", "--help", "--bogus"]]) {
    const { exitCode, envelope } = runCli(env, ["update", ...args, "--agent-json"], replacements);
    assert.notEqual(exitCode, 0);
    assert.equal(envelope.command, "update");
    assert.equal(envelope.code, "INPUT_INVALID");
    assert.ok(Object.values(envelope.side_effects).every((effect) => effect === false));
  }
  assert.equal(existsSync(install.zymailHome), false);
});

test("apply rejects malformed or repeated candidates and flags before loading configuration", (t) => {
  const { install, env } = fixture(t);
  const replacements = { [configSpecifier]: 'throw new Error("config must not be loaded");',
    [applySpecifier]: 'throw new Error("apply must not be loaded");' };
  const cases = [[], ["--candidate"], ["--candidate= "], ["--candidate", "b".repeat(63)],
    ["--candidate", "B".repeat(64)], ["--candidate", `${candidateId}\n`],
    ["--candidate", candidateId, "--candidate", candidateId],
    ["--candidate", candidateId, "--yes"], ["--candidate", candidateId, "extra"]];
  for (const args of cases) {
    const result = runCli(env, ["update", "apply", ...args, "--agent-json"], replacements, { tty: true });
    assert.equal(result.exitCode, 2);
    assert.equal(result.envelope.code, "INPUT_INVALID");
    assert.ok(Object.values(result.envelope.side_effects).every((effect) => effect === false));
  }
  assert.equal(existsSync(install.zymailHome), false);
});

test("apply hands off agent and piped requests before loading config or any installer", (t) => {
  const { install, env } = fixture(t);
  const replacements = { [configSpecifier]: 'throw new Error("config must not be loaded");',
    [applySpecifier]: 'throw new Error("apply must not be loaded");' };
  const command = `zy-mail update apply --candidate ${candidateId}`;
  const args = ["update", "apply", "--candidate", candidateId];
  const agent = runCli(env, [...args, "--agent-json"], replacements, { input: "yes\n", tty: true });
  assert.equal(agent.exitCode, 10);
  assert.equal(agent.envelope.status, "needs_user_action");
  assert.equal(agent.envelope.code, "UPDATE_CONFIRM_IN_TERMINAL");
  assert.deepEqual(agent.envelope.data, { candidate_id: candidateId });
  assert.deepEqual(agent.envelope.next_action, { code: "UPDATE_CONFIRM_IN_TERMINAL", command });
  assert.ok(Object.values(agent.envelope.side_effects).every((effect) => effect === false));
  const piped = runCli(env, args, replacements, { input: "yes\n" });
  assert.equal(piped.exitCode, 10);
  assert.match(piped.stdout, /终端/);
  assert.ok(piped.stdout.includes(command));
  assert.equal(existsSync(install.zymailHome), false);
});

test("interactive apply presents the release before requiring an explicit yes", (t) => {
  const { install, env } = fixture(t);
  const marker = join(env.HOME, "approved");
  const replacements = {
    [configSpecifier]: 'export const readManagedUpdateConfig = () => ({ enabled: true });',
    [applySpecifier]: `import { writeFileSync } from "node:fs";
      export async function applyUpdate({ candidateId, config, confirm }) {
        if (!config.enabled || candidateId !== ${JSON.stringify(candidateId)}) throw new Error("invalid input");
        const approved = await confirm({ current_version: "1.18.23", target_version: "1.19.0",
          release_summary: "合成更新摘要\\n\\u001b[31m", resume: true });
        if (!approved) return { status: "cancelled", code: "UPDATE_CANCELLED", message: "Cancelled", data: {}, exitCode: 0 };
        writeFileSync(${JSON.stringify(marker)}, "approved");
        return { status: "ready", code: "UPDATE_READY", message: "Update complete", data: { job_id: "fixture-job" }, exitCode: 0 };
      }`,
  };
  const args = ["update", "apply", "--candidate", candidateId];
  for (const input of ["\n", "", "y\n", "\x03"]) {
    const result = runCli(env, args, replacements, { input, tty: true });
    assert.equal(result.exitCode, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /当前版本 1\.18\.23/);
    assert.match(result.stdout, /目标版本 1\.19\.0/);
    assert.match(result.stdout, /合成更新摘要/);
    assert.match(result.stdout, /暂时中断/);
    assert.match(result.stdout, /继续此前的更新作业/);
    assert.match(result.stdout, /已取消更新/);
    assert.doesNotMatch(result.stdout, /\u001b\[31m/);
    assert.equal(existsSync(marker), false);
    assert.equal(existsSync(install.zymailHome), false);
  }
  const approved = runCli(env, args, replacements, { input: "yes\n", tty: true });
  assert.equal(approved.exitCode, 0, approved.stderr);
  assert.match(approved.stdout, /Update complete/);
  assert.match(approved.stdout, /fixture-job/);
  assert.equal(existsSync(marker), true);
});

test("status returns local cached state and an unconfigured check leaves the isolated mailbox absent", (t) => {
  const { install, env } = fixture(t);
  const { packageRoot } = installFixture(install);
  const replacements = localModules(install, packageRoot);
  const status = runCli(env, ["update", "status", "--agent-json"], replacements);
  assert.equal(status.exitCode, 0);
  assert.equal(status.envelope.status, "ready");
  assert.equal(status.envelope.data.current_version, version);
  assert.equal(status.envelope.data.error.code, "UPDATE_CHECK_NOT_RUN");
  assert.equal(status.envelope.side_effects.local_read, true);
  assert.equal(status.envelope.side_effects.local_write, false);
  assert.equal(status.envelope.side_effects.remote_read, false);
  assert.equal(Object.hasOwn(status.envelope.data, "legacy_result"), false);

  const publicLatest = 'export const checkPublicReleaseUpdate = async ({ currentVersion }) => ({ schema: "zymail-release-latest-v1", source: "github-release-latest", status: "available", current_version: currentVersion, target_version: "2.1.0", tag: "v2.1.0", release_url: "https://github.com/hrygo/Zy-Mail/releases/tag/v2.1.0" });';
  const disabled = runCli(env, ["update", "check", "--agent-json"], {
    ...replacements,
    [configSpecifier]: 'export const readManagedUpdateConfig = () => null;',
    "../src/composition/update-public-release.js": publicLatest,
  });
  assert.equal(disabled.exitCode, 0);
  assert.equal(disabled.envelope.data.status, "not_configured");
  assert.equal(disabled.envelope.data.public_release?.status, "available");
  assert.equal(disabled.envelope.data.public_release?.current_version, version);
  assert.equal(disabled.envelope.data.public_release?.target_version, "2.1.0");
  assert.equal(disabled.envelope.data.public_release_error, null);
  assert.equal(disabled.envelope.side_effects.local_write, false);
  assert.equal(disabled.envelope.side_effects.remote_read, true);
  assert.equal(existsSync(install.zymailHome), false);
});

test("unconfigured update check reports a public release verification failure without a managed cache write", (t) => {
  const { install, env } = fixture(t);
  const { packageRoot } = installFixture(install);
  const replacements = localModules(install, packageRoot);
  const disabled = runCli(env, ["update", "check", "--agent-json"], {
    ...replacements,
    [configSpecifier]: 'export const readManagedUpdateConfig = () => null;',
    "../src/composition/update-public-release.js": 'export const checkPublicReleaseUpdate = async () => { throw Object.assign(new Error("digest"), { code: "UPDATE_DIGEST_MISMATCH" }); };',
  });
  assert.equal(disabled.exitCode, 0);
  assert.equal(disabled.envelope.data.status, "not_configured");
  assert.equal(disabled.envelope.data.public_release, null);
  assert.equal(disabled.envelope.data.public_release_error?.code, "UPDATE_DIGEST_MISMATCH");
  assert.equal(disabled.envelope.side_effects.local_write, false);
  assert.equal(disabled.envelope.side_effects.remote_read, true);
  assert.equal(existsSync(install.zymailHome), false);
});

test("update check uses matching installed identity, stores a failure and redacts the registry error", (t) => {
  const { install, env } = fixture(t);
  const { packageRoot } = installFixture(install);
  const replacements = localModules(install, packageRoot, `export const discoverUpdateRelease = async ({ config }) => {
    if (config.channel !== "development") throw new Error("unexpected configuration");
    throw Object.assign(new Error("https://test-service-secret.invalid/npm/ sensitive-value"), { code: "UPDATE_REGISTRY_AUTH_REQUIRED" });
  };`);

  const check = runCli(env, ["update", "check", "--agent-json"], replacements);
  assert.notEqual(check.exitCode, 0);
  assert.equal(check.envelope.status, "failed");
  assert.equal(check.envelope.code, "UPDATE_REGISTRY_AUTH_REQUIRED");
  assert.equal(check.envelope.data.status, "check_failed");
  assert.equal(check.envelope.side_effects.local_read, true);
  assert.equal(check.envelope.side_effects.local_write, true);
  assert.equal(check.envelope.side_effects.remote_read, true);
  assert.doesNotMatch(JSON.stringify(check.envelope), /test-service-secret|sensitive-value/);
  assert.equal(existsSync(join(install.data, "mail.db")), false);
  assert.equal(existsSync(join(install.data, "update-status.json")), true);

  const status = runCli(env, ["update", "status", "--agent-json"], localModules(install, packageRoot));
  assert.equal(status.exitCode, 0);
  assert.deepEqual(status.envelope.data, check.envelope.data);
});

test("stale processes, persistent write gates and changed runtime bytes pause update checks", (t) => {
  const { install, env } = fixture(t);
  const { packageRoot, entryPath } = installFixture(install);
  const replacements = localModules(install, packageRoot);
  const check = (modules = replacements) => runCli(env, ["update", "check", "--agent-json"], modules).envelope;
  assert.equal(check(localModules(install, root)).code, "UPDATE_CHECK_PAUSED");

  const upgrade = join(install.data, "upgrade");
  mkdirSync(upgrade, { recursive: true });
  const gate = join(upgrade, "maintenance.json");
  writeFileSync(gate, "unreadable gate qualifies as closed");
  assert.equal(check().code, "UPDATE_CHECK_PAUSED");
  rmSync(gate);

  const migration = join(install.data, "migration");
  mkdirSync(migration);
  const marker = join(migration, "activation-marker.json");
  writeFileSync(marker, JSON.stringify({ status: "activated_readonly" }));
  assert.equal(check().code, "UPDATE_CHECK_PAUSED");
  writeFileSync(marker, JSON.stringify({ status: "writes_enabled" }));
  writeFileSync(entryPath, "unexpected entry bytes");
  assert.equal(check().code, "UPDATE_ACTIVE_IDENTITY_UNAVAILABLE");
  assert.equal(existsSync(join(install.data, "update-check.lock")), false);
  assert.equal(existsSync(join(install.data, "update-status.json")), false);
});

test("checks from a relocated installed runtime even when the service environment omits its install root", (t) => {
  const { install, env } = fixture(t);
  const { packageRoot } = installFixture(install);
  const replacements = localModules(undefined, packageRoot, `export const discoverUpdateRelease = async () => ({
    indexSha256: "b".repeat(64),
    index: { schema_version: 1, version: "1.18.24", build_id: "sha256:" + "b".repeat(32), channel: "development",
      key_id: "fixture-ed25519", issued_at: "2026-11-19T00:00:00Z", source_revision: "a".repeat(40),
      minimum_source_version: "1.18.0", source_range: ">=1.18.0 <1.18.24", release_summary: "Offline test release",
      artifacts: {
        application: { name: "zymail", version: "1.18.24", bytes: 128, sha256: "c".repeat(64) },
        macos_linux: { name: "@zymail-release/install-unix", version: "1.18.24", bytes: 256,
          sha256: "d".repeat(64), release_manifest_sha256: "e".repeat(64) },
        windows: { name: "@zymail-release/install-windows", version: "1.18.24", bytes: 256,
          sha256: "f".repeat(64), release_manifest_sha256: "0".repeat(64) },
      },
    },
  });`);
  const detachedEnv = { ...env, XDG_DATA_HOME: "", LOCALAPPDATA: join(env.USERPROFILE, "another-local-root") };
  const { exitCode, envelope } = runCli(detachedEnv, ["update", "check", "--agent-json"], replacements);
  assert.equal(exitCode, 0, JSON.stringify(envelope));
  assert.equal(envelope.data.status, "available");
  assert.equal(envelope.data.candidate.version, "1.18.24");
  assert.equal(envelope.side_effects.local_write, true);
  assert.equal(envelope.side_effects.remote_read, true);
});

test("invalid managed configuration returns one sanitized failure", (t) => {
  const { env, install } = fixture(t);
  const { exitCode, envelope } = runCli(env, ["update", "status", "--agent-json"], {
    [configSpecifier]: `export const readManagedUpdateConfig = () => {
      throw Object.assign(new Error("https://hidden-config.example.invalid/"), { code: "UPDATE_CONFIG_UNTRUSTED" });
    };`,
  });
  assert.equal(exitCode, 1);
  assert.equal(envelope.code, "UPDATE_CONFIG_UNTRUSTED");
  assert.doesNotMatch(JSON.stringify(envelope), /hidden-config/);
  assert.equal(existsSync(install.zymailHome), false);
});

test("online update commands publish closed input schemas and preserve help introspection", (t) => {
  const { env } = fixture(t);
  for (const operation of ["status", "check"]) {
    const { exitCode, envelope } = runCli(env, ["schema", "update", operation, "--agent-json"], {});
    assert.equal(exitCode, 0);
    assert.deepEqual(envelope.data.input_schema, { type: "object", additionalProperties: false, properties: {} });
  }
  for (const [operation, classes] of [
    ["status", ["READ_LOCAL"]], ["check", ["READ_LOCAL", "READ_REMOTE", "WRITE_LOCAL"]],
  ]) {
    const help = runCli(env, ["update", operation, "--help", "--agent-json"], {});
    assert.equal(help.exitCode, 0);
    assert.equal(help.envelope.data.help.subcommand, operation);
    assert.deepEqual(help.envelope.data.help.side_effect_class, classes);
  }
  const apply = runCli(env, ["schema", "update", "apply", "--agent-json"], {});
  assert.equal(apply.exitCode, 0);
  assert.deepEqual(apply.envelope.data.input_schema.required, ["candidate"]);
  assert.equal(apply.envelope.data.input_schema.additionalProperties, false);
  assert.equal(apply.envelope.data.input_schema.properties.candidate.pattern, "^[a-f0-9]{64}$");
  const help = runCli(env, ["update", "apply", "--help", "--agent-json"], {});
  assert.equal(help.exitCode, 0);
  assert.equal(help.envelope.data.help.usage, "zy-mail update apply --candidate <id>");
  assert.deepEqual(help.envelope.data.help.side_effect_class, ["READ_LOCAL", "READ_REMOTE", "WRITE_LOCAL"]);
});
