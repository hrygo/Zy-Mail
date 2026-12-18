import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { installDshPlugin } from "../src/platform/skills/dsh-plugin.js";
import { convergeAgentEntry } from "../src/install/entry.js";

test("doctor distinguishes a valid DSH disk binding from an unverified running host", (t) => {
  const home = mkdtempSync(join(tmpdir(), "zymail-dsh-doctor-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repository = resolve(import.meta.dirname, "..");
  const runtimeRoot = join(home, ".local", "share", "zy-mail", "current", "node_modules");
  mkdirSync(runtimeRoot, { recursive: true });
  symlinkSync(repository, join(runtimeRoot, "zymail"), process.platform === "win32" ? "junction" : "dir");
  const profile = join(home, ".dsh", "profiles", "desktop");
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, "package.json"), JSON.stringify({ name: "synthetic-dsh", dsh: { profile: { bundles: [] } } }));
  installDshPlugin({ home, zyMailRoot: join(runtimeRoot, "zymail"), nodePath: process.execPath });
  const result = spawnSync(process.execPath, [join(repository, "bin", "zy-mail.js"), "doctor", "--agent-json"], {
    cwd: repository, encoding: "utf8",
    env: { ...process.env, HOME: home, USERPROFILE: home, DSH_HOME: join(home, ".dsh"),
      XDG_DATA_HOME: join(home, ".local", "share"), ZYMAIL_HOME: join(home, ".zymail"), NO_COLOR: "1" },
  });
  const report = JSON.parse(result.stdout);
  const dsh = report.data.components.skill.hosts.find((host) => host.id === "dsh");
  assert.equal(dsh.dsh_plugin.ready, true, "the filesystem binding is valid");
  assert.equal(dsh.dsh_plugin.profiles[0].node_ok, true);
  assert.equal(dsh.dsh_plugin.host_activation, "unverified");
  assert.equal(report.data.compatibility.skill_hash_matches, null,
    "a bundle-served Skill has no observed running-host hash");
  assert.equal(report.side_effects.remote_read, false);
});

test("Skill convergence output does not serialize other DSH plugin configuration", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "zymail-dsh-output-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repository = resolve(import.meta.dirname, "..");
  const profile = join(home, ".dsh", "profiles", "desktop");
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, "package.json"), JSON.stringify({ name: "synthetic-dsh", dsh: { profile: { bundles: [] } } }));
  const sentinel = "unrelated-private-profile-value";
  const patch = join(profile, "cordis.patch.yml");
  writeFileSync(patch, `- id: another-plugin\n  config:\n    apiKey: ${sentinel}\n`);
  const result = await convergeAgentEntry({ sourceDir: join(repository, "skill"), home,
    zyMailRoot: repository, nodePath: process.execPath });
  assert.equal(result.dsh_plugin.status, "installed");
  assert.equal(JSON.stringify(result).includes(sentinel), false);
  assert.match(readFileSync(patch, "utf8"), /unrelated-private-profile-value/u);
});

test("doctor reports the Skill hash as not applicable when no host is installed", (t) => {
  const home = mkdtempSync(join(tmpdir(), "zymail-no-host-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repository = resolve(import.meta.dirname, "..");
  const result = spawnSync(process.execPath, [join(repository, "bin", "zy-mail.js"), "doctor", "--agent-json"], {
    cwd: repository, encoding: "utf8",
    env: { ...process.env, HOME: home, USERPROFILE: home, DSH_HOME: join(home, ".dsh"),
      XDG_DATA_HOME: join(home, ".local", "share"), ZYMAIL_HOME: join(home, ".zymail"), NO_COLOR: "1" },
  });
  const report = JSON.parse(result.stdout);
  // A machine that only installed the CLI has nothing to compare against. It
  // must not be reported as a mismatch: that made healthy Linux installs look
  // broken in every doctor output.
  assert.equal(report.data.components.skill.hosts.length, 0);
  assert.equal(report.data.compatibility.skill_hash_matches, null);
});
