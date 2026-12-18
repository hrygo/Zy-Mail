import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { ensureCliPath } from "../src/install/path-integration.js";
import { finalizeAgentSkill, installAgentSkill } from "../src/install/skill.js";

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
