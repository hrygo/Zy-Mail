import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import test from "node:test";
import { finalizeAgentSkill, installAgentSkill, rollbackAgentSkill } from "../src/install/skill.js";
import { activateVersion } from "../src/install/runtime.js";
import { loadSourceCatalog } from "../src/upgrade/catalog.js";
import { createUpgradeJournal } from "../src/upgrade/journal.js";
import { withCandidateJob } from "./helpers/upgrade-command-fixture.js";
import { withInterrupted } from "./helpers/upgrade-resume-fixture.js";

const read = path => JSON.parse(readFileSync(path, "utf8"));
// Skill publication and rollback are route-independent; use the current
// reviewed in-window source that this public snapshot can materialize.
const currentSource = { sourceVersion: loadSourceCatalog().releases.at(-1).version, variant: "fresh" };
const SOURCE = "---\nname: zy-mail\nx-entry-profile: cli\n---\nSynthetic target Skill\n";
const RETIRED_SOURCE = "---\nname: zy-mail\nx-entry-profile: mcp\n---\nSynthetic previous Skill\n";
async function withSkillJob(callback) {
  await withCandidateJob(async ctx => {
    const home = join(ctx.paths.home, "skill-host-home");
    const sourceDir = join(ctx.jobRoot, "skill-source");
    mkdirSync(sourceDir);
    writeFileSync(join(sourceDir, "SKILL.md"), SOURCE);
    const hosts = ["agents", "codex", "claude"].map(id => ({
      id, parent: join(home, `.${id}`), path: join(home, `.${id}`, "skills", "zy-mail"),
    }));
    for (const host of hosts) {
      mkdirSync(host.path, { recursive: true });
      writeFileSync(join(host.path, "SKILL.md"), `Synthetic previous ${host.id}\n`);
    }
    // This is the Skill transaction's phase fixture. DB phases are covered
    // separately by the coordinator/candidate tests.
    const log = () => createUpgradeJournal({ input: ctx.input, policy: ctx.policy });
    for (const phase of ["quiesced", "backed_up", "prepared", "verified", "db_switched"]) {
      log().begin(phase); log().complete(phase);
    }
    log().begin("runtime_switched");
    assert.equal((await activateVersion({ paths: { currentLink: join(ctx.appRoot, "current"),
      previousLink: join(ctx.appRoot, "previous") }, versionDir: ctx.versionDir })).ok, true);
    const options = { sourceDir, home, validate: false, onlyHosts: hosts.map(host => host.id),
      upgrade: { input: ctx.input, policy: ctx.policy } };
    await callback({ ...ctx, options, hosts });
  }, currentSource);
}

function killedInstall(ctx, target, { before = false } = {}) {
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
import fs from "node:fs";
import {syncBuiltinESMExports} from "node:module";
import {installAgentSkill} from ${JSON.stringify(new URL("../src/install/skill.js", import.meta.url).pathname)};
const original = fs.renameSync;
fs.renameSync = (...args) => {
  if (${JSON.stringify(before)} && ${JSON.stringify(target)} === args[1]) process.kill(process.pid,"SIGKILL");
  const result = original(...args);
  if (${JSON.stringify(target)} === args[1]) process.kill(process.pid,"SIGKILL");
  return result;
};
syncBuiltinESMExports();
installAgentSkill(${JSON.stringify(ctx.options)});
`], { env: { ...process.env, ZYMAIL_HOME: ctx.paths.home }, encoding: "utf8", timeout: 120_000 });
  assert.equal(child.signal, "SIGKILL", child.stdout + child.stderr);
}

test("three-host Skill recovery preserves each original copy after SIGKILL during the second publication", async () => {
  await withSkillJob(async ctx => {
    killedInstall(ctx, ctx.hosts[1].path);
    assert.equal(readFileSync(join(ctx.hosts[0].path, "SKILL.md"), "utf8"), SOURCE);
    assert.equal(readFileSync(join(ctx.hosts[1].path, "SKILL.md"), "utf8"), SOURCE);
    assert.equal(readFileSync(join(ctx.hosts[2].path, "SKILL.md"), "utf8"), "Synthetic previous claude\n");
    const result = installAgentSkill(ctx.options);
    assert.equal(result.status, "installed");
    assert.deepEqual(result.hosts, ["agents", "codex", "claude"]);
    for (const receipt of result.receipts) {
      assert.equal(readFileSync(join(receipt.target, "SKILL.md"), "utf8"), SOURCE);
      assert.equal(readFileSync(join(receipt.backup_path, "SKILL.md"), "utf8"),
        `Synthetic previous ${receipt.host}\n`);
    }
    const repeated = installAgentSkill(ctx.options);
    assert.deepEqual(repeated.receipts, result.receipts, "retry cannot replace the original rollback copies");
  });
});

test("legacy MCP Skill copies survive interrupted CLI cutover, retry, and rollback", async () => {
  await withSkillJob(async ctx => {
    for (const host of ctx.hosts.slice(0, 2)) {
      writeFileSync(join(host.path, "SKILL.md"), RETIRED_SOURCE);
    }
    killedInstall(ctx, ctx.hosts[1].path);
    const result = installAgentSkill(ctx.options);
    assert.equal(result.status, "installed");
    for (const receipt of result.receipts.slice(0, 2)) {
      assert.equal(receipt.replaced_profile, "mcp");
      assert.equal(receipt.entry_profile, "cli");
      assert.equal(readFileSync(join(receipt.backup_path, "SKILL.md"), "utf8"), RETIRED_SOURCE);
      assert.equal(readFileSync(join(receipt.target, "SKILL.md"), "utf8"), SOURCE);
    }
    assert.deepEqual(installAgentSkill(ctx.options).receipts, result.receipts);
    assert.equal(rollbackAgentSkill({ skill: result }).ok, true);
    for (const host of ctx.hosts.slice(0, 2)) {
      assert.equal(readFileSync(join(host.path, "SKILL.md"), "utf8"), RETIRED_SOURCE);
    }
  });
});

test("installation upgrade completes with an existing retired MCP Skill", async () => {
  await withInterrupted(async ctx => {
    const home = join(ctx.paths.home, "agent-host-home");
    const target = join(home, ".codex", "skills", "zy-mail");
    const sourceDir = join(ctx.jobRoot, "cli-skill");
    mkdirSync(target, { recursive: true });
    mkdirSync(sourceDir);
    writeFileSync(join(target, "SKILL.md"), RETIRED_SOURCE);
    writeFileSync(join(sourceDir, "SKILL.md"), SOURCE);
    const result = await ctx.runInstallUpgrade({ ...ctx.args, adapters: { ...ctx.adapters,
      installSkill: ({ upgrade }) => installAgentSkill({
        home, sourceDir, validate: false, onlyHosts: ["codex"], upgrade,
      }),
    } });
    assert.equal(result.status, "ready", JSON.stringify(result));
    assert.equal(readFileSync(join(target, "SKILL.md"), "utf8"), SOURCE);
    assert.equal(result.skill.receipts[0].replaced_profile, "mcp");
    assert.equal(readFileSync(join(result.skill.receipts[0].backup_path, "SKILL.md"), "utf8"), RETIRED_SOURCE);
    assert.equal(read(ctx.paths.activation_marker).status, "writes_enabled");
    assert.equal(existsSync(ctx.paths.maintenance_marker), false);
    assert.equal(ctx.events.includes("normal"), true);
  }, currentSource);
});

test("a target changed after a partial Skill publication is retained and named as a conflict", async () => {
  await withSkillJob(async ctx => {
    killedInstall(ctx, ctx.hosts[1].path);
    const file = join(ctx.hosts[0].path, "SKILL.md");
    writeFileSync(file, "Synthetic concurrent edit\n");
    assert.throws(() => installAgentSkill(ctx.options), error => error.code === "UPGRADE_SKILL_CONFLICT");
    assert.equal(readFileSync(file, "utf8"), "Synthetic concurrent edit\n");
    assert.equal(readFileSync(join(ctx.hosts[2].path, "SKILL.md"), "utf8"), "Synthetic previous claude\n");
  });
});

test("Skill transaction identity cannot be replaced by another package or profile on retry", async () => {
  await withSkillJob(async ctx => {
    installAgentSkill(ctx.options);
    const file = join(ctx.hosts[0].path, "SKILL.md");
    const before = readFileSync(file, "utf8");
    const foreign = structuredClone(ctx.options);
    foreign.upgrade.input.to.package_sha256 = `sha256:${"f".repeat(64)}`;
    assert.throws(() => installAgentSkill(foreign), error => /^UPGRADE_/.test(error.code));
    // A profile other than cli is refused before the journal is consulted: the
    // product distributes one entry, so there is no identity a retry could
    // legitimately switch to.
    assert.throws(() => installAgentSkill({ ...ctx.options, profile: "mcp", replaceProfile: true }),
      error => error.code === "SKILL_PROFILE_UNSUPPORTED" || /^UPGRADE_/.test(error.code ?? ""));
    assert.equal(readFileSync(file, "utf8"), before);
  });
});

test("legacy linked Skill copies retain their link metadata and external contents during recovery", async () => {
  await withSkillJob(async ctx => {
    const external = join(ctx.options.home, "legacy-canonical-skill");
    mkdirSync(external);
    writeFileSync(join(external, "SKILL.md"), "Synthetic linked original\n");
    const linked = { ...ctx.hosts[0], path: join(ctx.hosts[0].parent, "skills", "linked-placeholder") };
    // The recognized target is recreated as a historical directory link.
    renameSync(ctx.hosts[0].path, linked.path);
    symlinkSync(external, ctx.hosts[0].path, "junction");
    killedInstall(ctx, ctx.hosts[1].path);
    const result = installAgentSkill(ctx.options);
    const receipt = result.receipts[0];
    assert.equal(receipt.previous.type, "symlink");
    assert.equal(receipt.previous.link, external);
    assert.equal(readFileSync(join(external, "SKILL.md"), "utf8"), "Synthetic linked original\n");
    assert.ok(existsSync(receipt.backup_path), "the original link itself is retained");
    assert.equal(lstatSync(receipt.backup_path).isSymbolicLink(), true);
    assert.equal(readlinkSync(receipt.backup_path), external);
    assert.equal(rollbackAgentSkill({ skill: result }).ok, true);
    assert.equal(lstatSync(ctx.hosts[0].path).isSymbolicLink(), true);
    assert.equal(readFileSync(join(external, "SKILL.md"), "utf8"), "Synthetic linked original\n");
  });
});

for (const before of [true, false]) {
  test(`Skill recovery preserves original copies when killed ${before ? "before" : "after"} the original rename`, async () => {
    await withSkillJob(async ctx => {
      const backup = join(ctx.hosts[0].parent, ".zy-mail-backups", "zy-mail",
        `upgrade-${basename(ctx.jobRoot)}`, "original");
      killedInstall(ctx, backup, { before });
      const result = installAgentSkill(ctx.options);
      assert.equal(result.status, "installed");
      assert.equal(readFileSync(join(result.receipts[0].backup_path, "SKILL.md"), "utf8"), "Synthetic previous agents\n");
      assert.equal(rollbackAgentSkill({ skill: result }).ok, true);
      for (const host of ctx.hosts) assert.equal(readFileSync(join(host.path, "SKILL.md"), "utf8"), `Synthetic previous ${host.id}\n`);
    });
  });
}

test("a new host without an old bundle resumes a publication without inventing a backup", async () => {
  await withSkillJob(async ctx => {
    const host = ctx.hosts[0];
    renameSync(host.path, join(host.parent, "previous-fixture"));
    killedInstall(ctx, host.path);
    const result = installAgentSkill(ctx.options);
    assert.equal(result.receipts[0].previous, null);
    assert.equal(result.receipts[0].backup_path, null);
    assert.equal(installAgentSkill(ctx.options).status, "installed");
  });
});

test("a source bundle edited after partial publication is refused before remaining hosts change", async () => {
  await withSkillJob(async ctx => {
    killedInstall(ctx, ctx.hosts[1].path);
    writeFileSync(join(ctx.options.sourceDir, "SKILL.md"), SOURCE + "Changed source\n");
    assert.throws(() => installAgentSkill(ctx.options), error => error.code === "UPGRADE_SKILL_CONFLICT");
    assert.equal(readFileSync(join(ctx.hosts[2].path, "SKILL.md"), "utf8"), "Synthetic previous claude\n");
  });
});

test("concurrent receipt metadata is retained instead of overwritten during Skill recovery", async () => {
  await withSkillJob(async ctx => {
    killedInstall(ctx, ctx.hosts[1].path);
    const intent = read(join(ctx.jobRoot, "skill-intent.json"));
    const receiptPath = intent.entries[0].receipt.receipt_path;
    writeFileSync(receiptPath, '{"synthetic":"concurrent metadata"}\n');
    assert.throws(() => installAgentSkill(ctx.options), error => error.code === "UPGRADE_SKILL_CONFLICT");
    assert.equal(readFileSync(receiptPath, "utf8"), '{"synthetic":"concurrent metadata"}\n');
    assert.equal(readFileSync(join(ctx.hosts[2].path, "SKILL.md"), "utf8"), "Synthetic previous claude\n");
  });
});

test("Skill cutover rejects nested external links and changed original backups", async () => {
  await withSkillJob(async ctx => {
    killedInstall(ctx, ctx.hosts[1].path);
    const intent = read(join(ctx.jobRoot, "skill-intent.json"));
    writeFileSync(join(intent.entries[0].backup, "SKILL.md"), "Changed original\n");
    assert.throws(() => installAgentSkill(ctx.options), error => error.code === "UPGRADE_SKILL_CONFLICT");
    assert.equal(readFileSync(join(ctx.hosts[2].path, "SKILL.md"), "utf8"), "Synthetic previous claude\n");
  });
  await withSkillJob(async ctx => {
    const external = join(ctx.options.home, "external.txt");
    writeFileSync(external, "External private contents\n");
    symlinkSync(external, join(ctx.hosts[2].path, "nested-link.txt"));
    assert.throws(() => installAgentSkill(ctx.options), error => error.code === "UPGRADE_SKILL_CONFLICT");
    assert.equal(existsSync(join(ctx.jobRoot, "skill-intent.json")), false);
    assert.equal(readFileSync(join(ctx.hosts[0].path, "SKILL.md"), "utf8"), "Synthetic previous agents\n");
  });
});

test("successful Skill finalization removes a retained legacy link without touching its destination", async () => {
  await withSkillJob(async ctx => {
    const external = join(ctx.options.home, "external-skill");
    mkdirSync(external);
    writeFileSync(join(external, "SKILL.md"), "Original external Skill\n");
    renameSync(ctx.hosts[0].path, join(ctx.hosts[0].parent, "previous-fixture"));
    symlinkSync(external, ctx.hosts[0].path, "junction");
    const skill = installAgentSkill(ctx.options);
    assert.equal(finalizeAgentSkill({ skill }).ok, true);
    assert.equal(existsSync(skill.receipts[0].backup_path), false);
    assert.equal(readFileSync(join(external, "SKILL.md"), "utf8"), "Original external Skill\n");
    assert.equal(readFileSync(join(ctx.hosts[0].path, "SKILL.md"), "utf8"), SOURCE);
  });
});

test("a completed Skill phase is verified without changing its copies or durable receipts", async () => {
  await withSkillJob(async ctx => {
    const result = installAgentSkill(ctx.options);
    createUpgradeJournal({ input: ctx.input, policy: ctx.policy }).complete("runtime_switched", { skill_backups: result });
    const paths = [join(ctx.jobRoot, "skill-intent.json"),
      ...result.receipts.flatMap(receipt => [
        join(receipt.target, "SKILL.md"), join(receipt.backup_path, "SKILL.md"),
        receipt.receipt_path, join(ctx.jobRoot, `skill-${receipt.host}.json`),
      ])];
    const snapshot = () => paths.map(path => ({ bytes: readFileSync(path).toString("base64"),
      mtime: statSync(path, { bigint: true }).mtimeNs.toString() }));
    const before = snapshot();
    const verified = installAgentSkill({ ...ctx.options, upgrade: { ...ctx.options.upgrade, verify_only: true } });
    assert.deepEqual(verified, result);
    assert.deepEqual(snapshot(), before);
  });
});

test("upgrade recovery verifies the DSH binding and never journals unrelated profile content", async () => {
  await withSkillJob(async ctx => {
    const profile = join(ctx.options.home, ".dsh", "profiles", "desktop");
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "package.json"), JSON.stringify({
      name: "synthetic-dsh-profile", dsh: { profile: { bundles: [] } },
    }));
    const sentinel = "unrelated-private-profile-value";
    writeFileSync(join(profile, "cordis.patch.yml"), `- id: other-plugin\n  config:\n    value: ${sentinel}\n`);
    const options = { ...ctx.options, zyMailRoot: resolve(import.meta.dirname, ".."),
      onlyHosts: [...ctx.options.onlyHosts, "dsh"] };
    const installed = installAgentSkill(options);
    assert.equal(installed.dsh_plugin.status, "installed");
    assert.equal(installed.dsh_plugin.code, "DSH_PLUGIN_INSTALLED");
    assert.deepEqual(installed.dsh_plugin.profiles, ["desktop"]);
    assert.equal(installed.dsh_plugin.host_activation, "unverified");
    const backupDir = installed.dsh_plugin.receipts[0].backup_dir;
    assert.equal(existsSync(backupDir), true, "backup must remain until the upgrade finishes");
    assert.equal(JSON.stringify(installed).includes(sentinel), false);
    assert.equal(readFileSync(join(ctx.jobRoot, "dsh-intent.json"), "utf8").includes(sentinel), false);
    const patch = join(profile, "cordis.patch.yml");
    const before = { bytes: readFileSync(patch, "utf8"), mtime: statSync(patch, { bigint: true }).mtimeNs };
    assert.deepEqual(installAgentSkill(options), installed, "resume must reuse the completed DSH transaction");
    assert.equal(readFileSync(patch, "utf8"), before.bytes);
    assert.equal(statSync(patch, { bigint: true }).mtimeNs, before.mtime);
    writeFileSync(patch, `${before.bytes}# subsequent user change\n`);
    assert.throws(() => installAgentSkill(options), error => error.code === "UPGRADE_SKILL_CONFLICT");
    assert.match(readFileSync(patch, "utf8"), /subsequent user change/);
    assert.equal(existsSync(backupDir), true, "a conflict must retain the backup");
    writeFileSync(patch, before.bytes);
    createUpgradeJournal({ input: ctx.input, policy: ctx.policy }).complete("runtime_switched", { skill_backups: installed });
    const verifyOptions = { ...options, upgrade: { ...options.upgrade, verify_only: true } };
    assert.deepEqual(installAgentSkill(verifyOptions), installed);

    writeFileSync(patch, before.bytes.replace(JSON.stringify(process.execPath), JSON.stringify("/bin/true")));
    assert.throws(() => installAgentSkill(verifyOptions), error => error.code === "UPGRADE_SKILL_CONFLICT");
    assert.match(readFileSync(patch, "utf8"), /\/bin\/true/);
    writeFileSync(patch, before.bytes);

    const link = join(profile, "node_modules", "dsh-mail");
    const wrongTarget = join(ctx.options.home, "stale-dsh-bundle");
    mkdirSync(wrongTarget);
    rmSync(link);
    symlinkSync(wrongTarget, link, "dir");
    assert.throws(() => installAgentSkill(verifyOptions), error => error.code === "UPGRADE_SKILL_CONFLICT");
    assert.equal(readlinkSync(link), wrongTarget, "verification must not silently repair or replace the link");
  });
});

test("DSH initialization after a deferred upgrade is detected without modifying the new profile", async () => {
  await withSkillJob(async ctx => {
    const dshHome = join(ctx.options.home, ".dsh");
    mkdirSync(dshHome, { recursive: true });
    const options = { ...ctx.options, zyMailRoot: resolve(import.meta.dirname, ".."),
      onlyHosts: [...ctx.options.onlyHosts, "dsh"] };
    assert.equal(installAgentSkill(options).dsh_plugin.status, "deferred");
    const profile = join(dshHome, "profiles", "desktop");
    mkdirSync(profile, { recursive: true });
    const manifest = join(profile, "package.json");
    const original = JSON.stringify({ name: "new-profile", dsh: { profile: { bundles: [] } } });
    writeFileSync(manifest, original);
    assert.throws(() => installAgentSkill(options), error => error.code === "UPGRADE_SKILL_CONFLICT");
    assert.equal(readFileSync(manifest, "utf8"), original);
  });
});

test("interrupted DSH publication retains evidence and never overwrites later profile edits", async () => {
  for (const target of ["link", "manifest", "patch"]) {
    await withSkillJob(async ctx => {
      const profile = join(ctx.options.home, ".dsh", "profiles", "desktop");
      mkdirSync(profile, { recursive: true });
      const manifest = join(profile, "package.json");
      const patch = join(profile, "cordis.patch.yml");
      writeFileSync(manifest, JSON.stringify({ name: "synthetic-dsh", dsh: { profile: { bundles: [] } } }));
      writeFileSync(patch, "- id: other-plugin\n  config: {}\n");
      const options = { ...ctx.options, zyMailRoot: resolve(import.meta.dirname, ".."),
        onlyHosts: [...ctx.options.onlyHosts, "dsh"] };
      const destination = target === "link" ? join(profile, "node_modules", "dsh-mail")
        : target === "manifest" ? manifest : patch;
      killedInstall({ ...ctx, options }, destination);
      assert.equal(read(join(ctx.jobRoot, "dsh-intent.json")).status, "pending");
      // Model the host's normal stale-PID lock recovery before retrying.
      rmSync(`${manifest}.lock`);
      // Simulate a user editing while the installer was not running.
      writeFileSync(patch, "# user edit after interruption\n");
      assert.throws(() => installAgentSkill(options), error => error.code === "UPGRADE_SKILL_CONFLICT");
      assert.equal(readFileSync(patch, "utf8"), "# user edit after interruption\n");
      assert.equal(existsSync(join(ctx.jobRoot, "dsh-intent.json")), true);
    });
  }
});

test("DSH upgrade recovery detects a Node alias retargeted after publication", async t => {
  if (process.platform === "win32") return t.skip("requires POSIX symlink and /bin/true");
  await withSkillJob(async ctx => {
    const profile = join(ctx.options.home, ".dsh", "profiles", "desktop");
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "package.json"), JSON.stringify({ name: "synthetic-dsh", dsh: { profile: { bundles: [] } } }));
    const alias = join(ctx.options.home, "node-alias");
    symlinkSync(process.execPath, alias);
    const options = { ...ctx.options, zyMailRoot: resolve(import.meta.dirname, ".."), nodePath: alias,
      onlyHosts: [...ctx.options.onlyHosts, "dsh"] };
    installAgentSkill(options);
    const patch = join(profile, "cordis.patch.yml");
    const before = readFileSync(patch, "utf8");
    rmSync(alias);
    symlinkSync("/bin/true", alias);
    assert.throws(() => installAgentSkill(options), error => error.code === "UPGRADE_SKILL_CONFLICT");
    assert.equal(readFileSync(patch, "utf8"), before);
    assert.equal(readlinkSync(alias), "/bin/true");
    const replacement = join(ctx.options.home, "replacement-node");
    const quotedNode = `'${process.execPath.replace(/'/gu, `'\\''`)}'`;
    writeFileSync(replacement, `#!/bin/sh\nexec ${quotedNode} "$@"\n`, { mode: 0o700 });
    rmSync(alias);
    symlinkSync(replacement, alias);
    assert.throws(() => installAgentSkill(options), error => error.code === "UPGRADE_SKILL_CONFLICT");
    assert.equal(readFileSync(patch, "utf8"), before);
  });
});

test("a detected DSH host with a missing target bundle blocks the Skill cutover", async () => {
  await withSkillJob(async ctx => {
    const profile = join(ctx.options.home, ".dsh", "profiles", "desktop");
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "package.json"), JSON.stringify({ name: "synthetic-dsh", dsh: { profile: { bundles: [] } } }));
    const before = readFileSync(join(ctx.hosts[0].path, "SKILL.md"), "utf8");
    assert.throws(() => installAgentSkill({ ...ctx.options, zyMailRoot: join(ctx.options.home, "missing-product"),
      onlyHosts: [...ctx.options.onlyHosts, "dsh"] }), error => error.code === "UPGRADE_SKILL_CONFLICT");
    assert.equal(readFileSync(join(ctx.hosts[0].path, "SKILL.md"), "utf8"), before);
  });
});

test("missing completed Skill evidence is refused without preparing a replacement transaction", async () => {
  await withSkillJob(async ctx => {
    createUpgradeJournal({ input: ctx.input, policy: ctx.policy }).complete("runtime_switched");
    assert.throws(() => installAgentSkill({ ...ctx.options,
      upgrade: { ...ctx.options.upgrade, verify_only: true } }), error => error.code === "UPGRADE_SKILL_CONFLICT");
    assert.equal(existsSync(join(ctx.jobRoot, "skill-intent.json")), false);
    assert.equal(readFileSync(join(ctx.hosts[0].path, "SKILL.md"), "utf8"), "Synthetic previous agents\n");
  });
});

test("the same bundled Skill bytes from another extraction path reuse the original transaction", async () => {
  await withSkillJob(async ctx => {
    killedInstall(ctx, ctx.hosts[1].path);
    const sourceDir = join(ctx.jobRoot, "same-bundle-other-extraction");
    cpSync(ctx.options.sourceDir, sourceDir, { recursive: true });
    const result = installAgentSkill({ ...ctx.options, sourceDir });
    assert.equal(result.status, "installed");
    for (const receipt of result.receipts) {
      assert.equal(readFileSync(join(receipt.backup_path, "SKILL.md"), "utf8"),
        `Synthetic previous ${receipt.host}\n`);
    }
  });
});
