import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { ensureCliPath } from "../src/install/path-integration.js";
import { finalizeAgentSkill, installAgentSkill } from "../src/install/skill.js";
import { installSkillBundle } from "../src/platform/skills/installer.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const INSTALL_SKILL_SCRIPT = fileURLToPath(new URL("../scripts/install-skill.js", import.meta.url));

function isolatedCommandEnv(home) {
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home,
    ZYMAIL_HOME: join(home, ".zymail"), npm_config_cache: join(home, "npm-cache") };
  if (process.platform === "win32") {
    for (const key of ["SystemRoot", "WINDIR", "ComSpec", "PATHEXT"]) {
      if (process.env[key]) env[key] = process.env[key];
    }
  }
  return env;
}

test("Unix PATH integration is idempotent and preserves existing profile content", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-path-"));
  const profile = join(home, ".zprofile");
  writeFileSync(profile, "export EDITOR=vim\n");

  const first = ensureCliPath({ home, platform: "darwin", shell: "/bin/zsh", currentPath: "/usr/bin" });
  const second = ensureCliPath({ home, platform: "darwin", shell: "/bin/zsh", currentPath: "/usr/bin" });
  const content = readFileSync(profile, "utf8");
  const interactiveContent = readFileSync(join(home, ".zshrc"), "utf8");

  assert.equal(first.changed, true);
  assert.equal(second.changed, false);
  assert.match(content, /export EDITOR=vim/);
  assert.equal(content.match(/>>> zy-mail >>>/g)?.length, 1);
  assert.equal(interactiveContent.match(/>>> zy-mail >>>/g)?.length, 1);
  assert(existsSync(`${profile}.zymail-backup`));
});

test("PATH integration persists even when the current process already has the CLI directory", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-path-"));
  const binDir = join(home, ".local", "bin");
  const result = ensureCliPath({ home, platform: "linux", shell: "/bin/sh", currentPath: `${binDir}:/usr/bin` });
  assert.equal(result.changed, true);
  assert.match(readFileSync(join(home, ".profile"), "utf8"), />>> zy-mail >>>/);
});

test("bash PATH integration covers login and interactive shells without double-prepending", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-path-"));
  writeFileSync(join(home, ".bash_profile"), "export EDITOR=vim\n");
  const result = ensureCliPath({ home, platform: "linux", shell: "/bin/bash" });
  assert.equal(result.changed, true);
  assert.deepEqual(result.profiles, [join(home, ".bash_profile"), join(home, ".bashrc")]);
  for (const profile of result.profiles) {
    const content = readFileSync(profile, "utf8");
    assert.match(content, /case ":\$PATH:"/);
    assert.equal(content.match(/>>> zy-mail >>>/g)?.length, 1);
  }
});

test("fish PATH integration writes only fish-native config and is idempotent", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-path-fish-"));
  const config = join(home, ".config", "fish", "config.fish");
  const first = ensureCliPath({ home, platform: "darwin", shell: "/opt/homebrew/bin/fish" });
  const second = ensureCliPath({ home, platform: "darwin", shell: "/opt/homebrew/bin/fish" });

  assert.equal(first.changed, true);
  assert.deepEqual(first.profiles, [config]);
  assert.equal(second.changed, false);
  const content = readFileSync(config, "utf8");
  assert.match(content, /fish_add_path --global --prepend/);
  assert.match(content, /set -gx PATH/);
  assert.equal(content.match(/>>> zy-mail >>>/g)?.length, 1);
  assert.equal(existsSync(join(home, ".zprofile")), false);
});

test("Windows PATH integration persists the wrapper directory instead of assuming setup preconfigured it", () => {
  const calls = [];
  const result = ensureCliPath({
    platform: "win32",
    paths: { wrapperPath: "C:\\Users\\tester\\AppData\\Roaming\\npm\\zy-mail.cmd" },
    readWindowsUserPath: () => "C:\\Windows\\System32",
    persistWindowsUserPath: (value) => calls.push(value),
  });

  assert.equal(result.status, "updated");
  assert.equal(result.changed, true);
  assert.deepEqual(calls, ["C:\\Windows\\System32;C:\\Users\\tester\\AppData\\Roaming\\npm"]);
});

test("skill installation registers the canonical copy and framework links", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-skill-"));
  const sourceDir = join(home, "source-skill");
  mkdirSync(sourceDir);
  for (const hostDir of [".agents", ".codex", ".claude"]) mkdirSync(join(home, hostDir));
  writeFileSync(join(sourceDir, "SKILL.md"), "# Zy-Mail\n");

  const result = installAgentSkill({ sourceDir, home, platform: "linux" });

  assert.equal(result.status, "installed");
  assert.equal(readFileSync(join(home, ".agents", "skills", "zy-mail", "SKILL.md"), "utf8"), "# Zy-Mail\n");
  assert.equal(existsSync(join(home, ".codex", "skills", "zy-mail", "SKILL.md")), true);
  assert.equal(existsSync(join(home, ".claude", "skills", "zy-mail", "SKILL.md")), true);
});

test("skill installation keeps its rollback copy outside the scanned skills directory and removes it after commit", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-skill-backup-"));
  const sourceDir = join(home, "source-skill");
  const target = join(home, ".agents", "skills", "zy-mail");
  mkdirSync(sourceDir);
  mkdirSync(target, { recursive: true });
  writeFileSync(join(sourceDir, "SKILL.md"), "# New Zy-Mail\n");
  writeFileSync(join(target, "SKILL.md"), "# Old Zy-Mail\n");

  const installed = installAgentSkill({ sourceDir, home, platform: "linux" });
  const [receipt] = installed.receipts;

  assert.equal(receipt.backup_path, join(home, ".agents", ".zy-mail-backups", "zy-mail", receipt.backup_path.split("/").at(-1)));
  assert.equal(existsSync(receipt.backup_path), true);
  assert.equal(readFileSync(join(receipt.backup_path, "SKILL.md"), "utf8"), "# Old Zy-Mail\n");

  const finalized = finalizeAgentSkill({ skill: installed });
  assert.equal(finalized.ok, true);
  assert.equal(existsSync(receipt.backup_path), false);
});

test("skill installation does not invent host directories", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-skill-empty-"));
  const sourceDir = join(home, "source-skill");
  mkdirSync(sourceDir);
  writeFileSync(join(sourceDir, "SKILL.md"), "# Zy-Mail\n");

  const result = installAgentSkill({ sourceDir, home, platform: "linux" });

  assert.equal(result.status, "skipped");
  assert.equal(result.code, "SKILL_HOST_NOT_FOUND");
  assert.equal(existsSync(join(home, ".agents")), false);
});

test("a release install can register the canonical Skill on a blank account", (t) => {
  const home = mkdtempSync(join(tmpdir(), "zymail-skill-canonical-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const sourceDir = join(home, "source-skill");
  mkdirSync(sourceDir);
  writeFileSync(join(sourceDir, "SKILL.md"), "# Zy-Mail\n");
  const result = installAgentSkill({ sourceDir, home, platform: "linux", registerCanonicalWhenEmpty: true });
  assert.equal(result.status, "installed");
  assert.deepEqual(result.hosts, ["agents"]);
  assert.equal(readFileSync(join(result.canonical, "SKILL.md"), "utf8"), "# Zy-Mail\n");
  assert.equal(existsSync(join(home, ".codex")), false);
  assert.equal(existsSync(join(home, ".claude")), false);
});

function skillBundle(root, profile) {
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "SKILL.md"), `---\nname: zy-mail\ndescription: x\nx-entry-profile: ${profile}\n---\n\n# ${profile}\n`);
  return root;
}

test("a bundle-served host is reported instead of written", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-skill-routing-"));
  for (const hostDir of [".codex", ".dsh"]) mkdirSync(join(home, hostDir));
  const cliBundle = skillBundle(join(home, "bundle-cli"), "cli");

  const result = installAgentSkill({
    sourceDir: cliBundle,
    home,
    platform: "linux",
  });

  assert.equal(result.status, "installed");
  assert.deepEqual(result.hosts, ["codex"]);
  assert.deepEqual(result.profiles, ["cli"]);
  assert.match(readFileSync(join(home, ".codex", "skills", "zy-mail", "SKILL.md"), "utf8"), /# cli/);
  // DSH reads the Skill its dsh-mail bundle registers from the installed
  // product, so a copy here would be a second version of the same instructions.
  assert.equal(existsSync(join(home, ".dsh", "skills", "zy-mail")), false);
  assert.deepEqual(result.skipped.map((item) => [item.host, item.code]), [["dsh", "SKILL_SERVED_BY_BUNDLE"]]);
});

test("a machine whose only Skill host is bundle-served installs nothing, and says why", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-skill-routing-skip-"));
  mkdirSync(join(home, ".dsh"));
  const cliBundle = skillBundle(join(home, "bundle-cli"), "cli");

  const result = installAgentSkill({ sourceDir: cliBundle, home, platform: "linux" });

  assert.equal(result.status, "skipped");
  assert.equal(result.code, "SKILL_SERVED_BY_BUNDLE");
  assert.deepEqual(result.hosts, []);
  assert.deepEqual(result.skipped.map((item) => item.code), ["SKILL_SERVED_BY_BUNDLE"]);
});

test("a profile other than cli is refused instead of half-installed", () => {
  // One entry, one profile. A caller that asks for the MCP profile is asking for
  // a Skill whose commands this product does not ship, so the run must fail
  // before any host copy is written.
  const home = mkdtempSync(join(tmpdir(), "zymail-skill-profile-"));
  for (const hostDir of [".codex", ".agents"]) mkdirSync(join(home, hostDir));
  const cliBundle = skillBundle(join(home, "bundle-cli"), "cli");

  assert.throws(
    () => installAgentSkill({ sourceDir: cliBundle, home, platform: "linux", profile: "mcp" }),
    (error) => error.code === "SKILL_PROFILE_UNSUPPORTED",
  );
  assert.equal(existsSync(join(home, ".codex", "skills", "zy-mail")), false);
});

test("a retired MCP Skill is backed up and replaced by the CLI Skill", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-skill-retired-"));
  try {
    const target = skillBundle(join(home, ".codex", "skills", "zy-mail"), "mcp");
    const sourceDir = skillBundle(join(home, "bundle-cli"), "cli");
    const original = readFileSync(join(target, "SKILL.md"), "utf8");

    const result = installAgentSkill({ sourceDir, home, platform: "linux" });
    assert.equal(result.status, "installed");
    assert.equal(result.receipts[0].replaced_profile, "mcp");
    assert.equal(readFileSync(join(result.receipts[0].backup_path, "SKILL.md"), "utf8"), original);
    assert.match(readFileSync(join(target, "SKILL.md"), "utf8"), /# cli/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("a retired MCP Skill is never accepted as an installation target", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-skill-retired-target-"));
  try {
    mkdirSync(join(home, ".codex"));
    const sourceDir = skillBundle(join(home, "bundle-mcp"), "mcp");
    assert.throws(() => installAgentSkill({ sourceDir, home, platform: "linux" }), /SKILL_PROFILE_INVALID/);
    assert.equal(existsSync(join(home, ".codex", "skills", "zy-mail")), false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("Skill installer accepts only an explicit cli profile and rejects missing values", () => {
  const script = fileURLToPath(new URL("../scripts/install-skill.js", import.meta.url));
  for (const [args, expectedStatus] of [
    [[], 0],
    [["--profile", "cli"], 0],
    [["--profile=cli"], 0],
    [["--profile", "mcp"], 2],
    [["--profile"], 2],
    [["--profile=mcp"], 2],
    [["--profile", "cli", "--profile", "mcp"], 2],
    [["--actor"], 2],
  ]) {
    const home = mkdtempSync(join(tmpdir(), "zymail-skill-args-"));
    try {
      mkdirSync(join(home, ".codex"));
      const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home,
        ZYMAIL_HOME: join(home, ".zymail"), npm_config_cache: join(home, "npm-cache") };
      if (process.platform === "win32") {
        for (const key of ["SystemRoot", "WINDIR", "ComSpec", "PATHEXT"]) {
          if (process.env[key]) env[key] = process.env[key];
        }
      }
      const result = spawnSync(process.execPath, [script, ...args], { env, encoding: "utf8" });
      assert.equal(result.status, expectedStatus, `${args.join(" ")}: ${result.stderr}`);
      assert.equal(existsSync(join(home, ".codex", "skills", "zy-mail", "SKILL.md")), expectedStatus === 0);
    } finally { rmSync(home, { recursive: true, force: true }); }
  }
});

test("install-skill accepts the app bundle root/node and becomes read-only when current", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-app-converge-"));
  try {
    mkdirSync(join(home, ".agents"), { recursive: true });
    mkdirSync(join(home, ".codex"), { recursive: true });
    const profile = join(home, ".dsh", "profiles", "desktop");
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "package.json"), `${JSON.stringify({
      name: "dsh-profile-desktop",
      dependencies: {},
      dsh: { profile: { bundles: [] } },
    }, null, 2)}\n`);
    const env = isolatedCommandEnv(home);
    const args = [INSTALL_SKILL_SCRIPT, "--zy-mail-root", REPO_ROOT, "--node-path", process.execPath,
      "--home", home, "--profile", "cli", "--if-needed"];

    const first = spawnSync(process.execPath, args, { env, encoding: "utf8" });
    assert.equal(first.status, 0, first.stderr);
    const firstResult = JSON.parse(first.stdout);
    assert.equal(firstResult.status, "installed");
    assert.equal(firstResult.dsh_plugin?.status, "installed");
    assert.match(readFileSync(join(profile, "cordis.patch.yml"), "utf8"), new RegExp(JSON.stringify(REPO_ROOT).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(readFileSync(join(profile, "cordis.patch.yml"), "utf8"), new RegExp(JSON.stringify(process.execPath).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    const manifest = readFileSync(join(profile, "package.json"), "utf8");
    const patch = readFileSync(join(profile, "cordis.patch.yml"), "utf8");

    const second = spawnSync(process.execPath, args, { env, encoding: "utf8" });
    assert.equal(second.status, 0, second.stderr);
    const secondResult = JSON.parse(second.stdout);
    assert.equal(secondResult.status, "unchanged");
    assert.deepEqual([...secondResult.unchanged].sort(), ["agents", "codex"]);
    assert.equal(secondResult.dsh_plugin?.status, "unchanged");
    assert.equal(readFileSync(join(profile, "package.json"), "utf8"), manifest);
    assert.equal(readFileSync(join(profile, "cordis.patch.yml"), "utf8"), patch);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("install-skill uses its executing bundle and never prefers a versioned current runtime", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-app-source-of-truth-"));
  try {
    mkdirSync(join(home, ".codex"), { recursive: true });
    const profile = join(home, ".dsh", "profiles", "desktop");
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "package.json"), `${JSON.stringify({
      name: "dsh-profile-desktop",
      dependencies: {},
      dsh: { profile: { bundles: [] } },
    }, null, 2)}\n`);

    const currentRoot = process.platform === "win32"
      ? join(home, "AppData", "Local", "ZyMail", "app", "current")
      : join(home, ".local", "share", "zy-mail", "current");
    const fakeRuntime = join(currentRoot, "node_modules", "zymail");
    const version = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).version;
    mkdirSync(join(fakeRuntime, "packages", "dsh-mail"), { recursive: true });
    writeFileSync(join(fakeRuntime, "package.json"), JSON.stringify({ name: "zymail", version }));
    writeFileSync(join(fakeRuntime, "packages", "dsh-mail", "package.json"),
      JSON.stringify({ name: "dsh-coremail", version }));

    const run = spawnSync(process.execPath, [INSTALL_SKILL_SCRIPT,
      "--node-path", process.execPath, "--home", home, "--if-needed"],
    { env: isolatedCommandEnv(home), encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const result = JSON.parse(run.stdout);
    assert.equal(result.dsh_plugin?.status, "installed");
    assert.equal(result.dsh_plugin?.zy_mail_root, REPO_ROOT);
    assert.doesNotMatch(readFileSync(join(profile, "cordis.patch.yml"), "utf8"), /node_modules[\\/]zymail/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("an old MCP Skill, legacy DSH copy and current-runtime binding converge to the App bundle", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-app-takeover-e2e-"));
  try {
    mkdirSync(join(home, ".codex"), { recursive: true });
    mkdirSync(join(home, ".agents"), { recursive: true });
    const oldSkill = skillBundle(join(home, ".codex", "skills", "zy-mail"), "mcp");
    writeFileSync(join(oldSkill, "SKILL.md"), "---\nname: zy-mail\ndescription: old\nx-entry-profile: mcp\n---\n\n# old\n");

    const dshHome = join(home, ".dsh");
    const profile = join(dshHome, "profiles", "desktop");
    const oldRuntime = join(home, ".local", "share", "zy-mail", "current", "node_modules", "zymail");
    const oldBundle = join(oldRuntime, "packages", "dsh-mail");
    mkdirSync(oldBundle, { recursive: true });
    writeFileSync(join(oldRuntime, "package.json"), JSON.stringify({ name: "zymail", version: "1.30.0" }));
    writeFileSync(join(oldBundle, "package.json"), JSON.stringify({ name: "dsh-mail", version: "1.30.0" }));
    mkdirSync(join(profile, "node_modules"), { recursive: true });
    writeFileSync(join(profile, "package.json"), `${JSON.stringify({
      name: "dsh-profile-desktop",
      dependencies: { "dsh-mail": `link:${oldBundle}` },
      dsh: { profile: { bundles: ["dsh-mail"] } },
    }, null, 2)}\n`);
    writeFileSync(join(profile, "cordis.patch.yml"), [
      "- id: dsh-mail",
      "  config:",
      `    zyMailRoot: ${JSON.stringify(oldRuntime)}`,
      `    nodePath: ${JSON.stringify(join(home, "old-node"))}`,
      "  disabled: false",
      "",
    ].join("\n"));
    symlinkSync(oldBundle, join(profile, "node_modules", "dsh-mail"), process.platform === "win32" ? "junction" : "dir");

    const legacyDshSkill = join(dshHome, "skills", "zy-mail");
    installSkillBundle({
      host: { id: "dsh", parent: dshHome, path: legacyDshSkill },
      bundlePath: join(REPO_ROOT, "skill"),
    });
    assert.equal(existsSync(join(legacyDshSkill, "SKILL.md")), true);

    const args = [INSTALL_SKILL_SCRIPT, "--zy-mail-root", REPO_ROOT,
      "--node-path", process.execPath, "--home", home, "--profile", "cli", "--if-needed"];
    const first = spawnSync(process.execPath, args, { env: isolatedCommandEnv(home), encoding: "utf8" });
    assert.equal(first.status, 0, first.stderr);
    const result = JSON.parse(first.stdout);
    assert.equal(result.status, "installed");
    assert.equal(result.dsh_plugin?.status, "installed");
    assert.deepEqual(result.dsh_plugin?.profiles, ["desktop"]);

    const manifest = JSON.parse(readFileSync(join(profile, "package.json"), "utf8"));
    assert.equal(manifest.dependencies["dsh-mail"], `link:${join(REPO_ROOT, "packages", "dsh-mail")}`);
    assert.equal(
      realpathSync(join(profile, "node_modules", "dsh-mail")),
      realpathSync(join(REPO_ROOT, "packages", "dsh-mail")),
    );
    const patch = readFileSync(join(profile, "cordis.patch.yml"), "utf8");
    assert.match(patch, new RegExp(JSON.stringify(REPO_ROOT).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.doesNotMatch(patch, /node_modules[\\/]zymail/);
    assert.match(readFileSync(join(home, ".codex", "skills", "zy-mail", "SKILL.md"), "utf8"), /entry-profile: cli/);
    assert.equal(readFileSync(join(home, ".agents", "skills", "zy-mail", "SKILL.md"), "utf8"),
      readFileSync(join(REPO_ROOT, "skill", "SKILL.md"), "utf8"));
    assert.equal(existsSync(legacyDshSkill), false);
    assert.equal(existsSync(oldRuntime), true, "the obsolete standalone runtime is not destructively deleted");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("install-skill rejects an invalid app root or incompatible node runtime", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-app-invalid-"));
  try {
    const env = isolatedCommandEnv(home);
    const missingRoot = spawnSync(process.execPath, [INSTALL_SKILL_SCRIPT,
      "--zy-mail-root", join(home, "missing"), "--node-path", process.execPath, "--home", home],
    { env, encoding: "utf8" });
    assert.equal(missingRoot.status, 2);
    assert.match(missingRoot.stderr, /--zy-mail-root/);

    const missingNode = spawnSync(process.execPath, [INSTALL_SKILL_SCRIPT,
      "--zy-mail-root", REPO_ROOT, "--node-path", join(home, "missing-node"), "--home", home],
    { env, encoding: "utf8" });
    assert.equal(missingNode.status, 2);
    assert.match(missingNode.stderr, /--node-path/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("the App-managed CLI refuses standalone install/update and keeps the App as source of truth", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-app-managed-cli-"));
  const cli = join(REPO_ROOT, "bin", "zy-mail.js");
  const env = { ...isolatedCommandEnv(home), ZYMAIL_DESKTOP_BUNDLE_ROOT: REPO_ROOT };
  try {
    for (const args of [
      ["install", "--payload-only", "--agent-json"],
      ["update", "apply", "--candidate", "a".repeat(64), "--agent-json"],
    ]) {
      const result = spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8" });
      assert.equal(result.status, 10, result.stderr);
      const envelope = JSON.parse(result.stdout);
      assert.equal(envelope.status, "needs_user_action");
      assert.equal(envelope.code, "DESKTOP_APP_SOURCE_OF_TRUTH");
      assert.equal(envelope.retryable, false);
      assert.equal(envelope.next_action.code, "UPDATE_NATIVE_APP");
      assert.equal(envelope.next_action.command, "zy-mail update check");
    }
    assert.equal(existsSync(join(home, ".local", "share", "zy-mail")), false);
    assert.equal(existsSync(join(home, ".local", "bin", "zy-mail")), false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("convergence removes only empty upgrade transaction shells", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-upgrade-shells-"));
  try {
    mkdirSync(join(home, ".codex"), { recursive: true });
    const backups = join(home, ".codex", ".zy-mail-backups", "zy-mail");
    const emptyUpgrade = join(backups, "upgrade-empty");
    const emptyChildren = join(backups, "upgrade-empty-children");
    const retainedUpgrade = join(backups, "upgrade-retained");
    mkdirSync(join(emptyUpgrade), { recursive: true });
    mkdirSync(join(emptyChildren, "original"), { recursive: true });
    mkdirSync(join(emptyChildren, "staged"), { recursive: true });
    mkdirSync(join(retainedUpgrade, "original"), { recursive: true });
    writeFileSync(join(retainedUpgrade, "original", "SKILL.md"), "recovery evidence\n");

    const run = spawnSync(process.execPath, [INSTALL_SKILL_SCRIPT,
      "--zy-mail-root", REPO_ROOT, "--node-path", process.execPath, "--home", home, "--if-needed"],
    { env: isolatedCommandEnv(home), encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const result = JSON.parse(run.stdout);
    assert.equal(result.cleanup.removed.includes(emptyUpgrade), true);
    assert.equal(result.cleanup.removed.includes(emptyChildren), true);
    assert.equal(existsSync(emptyUpgrade), false);
    assert.equal(existsSync(emptyChildren), false);
    assert.equal(existsSync(join(retainedUpgrade, "original", "SKILL.md")), true);
    assert.equal(result.cleanup.retained.includes(retainedUpgrade), true);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
