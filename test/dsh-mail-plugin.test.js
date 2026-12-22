import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { convergeAgentEntry } from "../src/install/entry.js";
import { installPaths } from "../src/install/paths.js";
import {
  finalizeAgentSkill,
  installAgentSkill,
  rollbackAgentSkill,
} from "../src/install/skill.js";
import {
  detectDshProfiles,
  finalizeDshPlugin,
  inspectDshPlugin,
  installDshPlugin,
  isDshMailEnabledInPatch,
  resolveDshHome,
  rollbackDshPlugin,
  updateCordisPatchContent,
} from "../src/platform/skills/dsh-plugin.js";
import { detectSkillHosts } from "../src/platform/skills/hosts.js";
import { installSkillBundle } from "../src/platform/skills/installer.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");

function createFakeDshProfile(dshHome, profileName = "desktop", {
  bundles = ["core"],
  patchContent = "# Existing comment\nplugins:\n  - id: other-plugin\n    name: '@deepseek-ai/other'\n    config: {}\n",
} = {}) {
  const profileDir = join(dshHome, "profiles", profileName);
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(join(profileDir, "package.json"), `${JSON.stringify({
    name: `dsh-profile-${profileName}`,
    private: true,
    dependencies: {
      "@deepseek-ai/dsh-bundle-core": "0.3.23",
    },
    dsh: {
      profile: {
        bundles,
      },
    },
  }, null, 2)}\n`);
  if (patchContent !== null) {
    writeFileSync(join(profileDir, "cordis.patch.yml"), patchContent);
  }
  return profileDir;
}

test("resolveDshHome honors explicit dshHome or DSH_HOME and isolates custom home fixtures", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-dsh-home-"));
  const customDsh = join(home, "custom-dsh");
  mkdirSync(customDsh, { recursive: true });

  assert.equal(resolveDshHome({ home, env: { DSH_HOME: customDsh } }), customDsh);
  assert.equal(resolveDshHome({ home, env: {} }), join(home, ".dsh"));

  const hosts = detectSkillHosts({ home, env: { DSH_HOME: customDsh } });
  const dshHost = hosts.find((item) => item.id === "dsh");
  assert.ok(dshHost);
  assert.equal(dshHost.parent, customDsh);
  assert.equal(dshHost.deployable, false);
});

test("detectDshProfiles returns only initialized profiles with package.json in canonical order", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-dsh-profiles-"));
  const dshHome = join(home, ".dsh");
  createFakeDshProfile(dshHome, "web");
  createFakeDshProfile(dshHome, "desktop");
  createFakeDshProfile(dshHome, "legacy-desktop.bak-0132");
  createFakeDshProfile(dshHome, "web.backup");
  createFakeDshProfile(dshHome, "desktop.backup.json");
  // Uninitialized directory without package.json must be ignored so DSH's own initProfile is not broken.
  mkdirSync(join(dshHome, "profiles", "headless"), { recursive: true });

  const profiles = detectDshProfiles({ dshHome });
  assert.deepEqual(profiles.map((item) => item.name), ["desktop", "web"]);
});

test("profile discovery distinguishes a missing profiles directory from access failure", () => {
  const missing = Object.assign(new Error("missing"), { code: "ENOENT" });
  const denied = Object.assign(new Error("denied"), { code: "EACCES" });
  assert.deepEqual(detectDshProfiles({ dshHome: "/synthetic", readdir: () => { throw missing; } }), []);
  assert.throws(() => detectDshProfiles({ dshHome: "/synthetic", readdir: () => { throw denied; } }),
    error => error.code === "EACCES");
});

test("DSH enabled state ignores comments and rejects duplicate or nested disabled keys", () => {
  assert.equal(isDshMailEnabledInPatch("- id: dsh-mail\n  disabled: true # disabled: false\n"), false);
  assert.equal(isDshMailEnabledInPatch("- id: dsh-mail\n  # disabled: false\n  disabled: true\n"), false);
  assert.equal(isDshMailEnabledInPatch("- id: dsh-mail\n  config:\n    disabled: false\n  disabled: true\n"), false);
  assert.equal(isDshMailEnabledInPatch("- id: dsh-mail\n  disabled: false\n  disabled: true\n"), false);
  assert.equal(isDshMailEnabledInPatch("- id: dsh-mail\n  disabled: false # enabled\n"), true);
});

test("updateCordisPatchContent preserves surrounding plugins and updates dsh-mail in place", () => {
  const initial = [
    "# Managed by DSH",
    "plugins:",
    "  - id: q11k",
    "    name: '@deepseek-ai/dsh-plugin-iam'",
    "    config:",
    "      baseUrl: !!js/undefined ''",
    "  - id: dsh-mail",
    "    name: dsh-mail",
    "    config: {}",
    "    disabled: true",
    "  - id: tail",
    "    name: '@deepseek-ai/tail'",
    "    config: {}",
    "",
  ].join("\n");

  assert.equal(isDshMailEnabledInPatch(initial), false);

  const updated = updateCordisPatchContent(initial, {
    zyMailRoot: "/opt/zy-mail/current/node_modules/zymail",
    nodePath: "/opt/homebrew/bin/node",
    enabled: true,
  });
  assert.equal(isDshMailEnabledInPatch(updated), true);
  assert.match(updated, /id: q11k/);
  assert.match(updated, /!!js\/undefined ''/);
  assert.match(updated, /id: tail/);
  assert.match(updated, /zyMailRoot: "\/opt\/zy-mail\/current\/node_modules\/zymail"/);
  assert.match(updated, /nodePath: "\/opt\/homebrew\/bin\/node"/);
  assert.doesNotMatch(updated, /disabled: true/);
});

test("installDshPlugin installs into initialized profiles, relocates legacy skill, verifies, and rolls back cleanly", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-dsh-install-"));
  const dshHome = join(home, ".dsh");
  const profileDir = createFakeDshProfile(dshHome, "desktop");
  const originalPkg = readFileSync(join(profileDir, "package.json"), "utf8");
  const originalPatch = readFileSync(join(profileDir, "cordis.patch.yml"), "utf8");

  const legacySkillDir = join(dshHome, "skills", "zy-mail");
  installSkillBundle({ host: { id: "dsh", parent: dshHome, path: legacySkillDir }, bundlePath: join(REPO_ROOT, "skill") });

  const result = installDshPlugin({
    home,
    zyMailRoot: REPO_ROOT,
    nodePath: process.execPath,
  });
  assert.equal(result.status, "installed");
  assert.equal(result.host_activation, "unverified");
  assert.deepEqual(result.profiles, ["desktop"]);
  assert.equal(existsSync(legacySkillDir), false, "legacy DSH skill copy must be relocated");
  assert.ok(result.relocated_legacy_skill);
  assert.equal(existsSync(join(result.relocated_legacy_skill.backup_path, "SKILL.md")), true);

  const linkPath = join(profileDir, "node_modules", "dsh-mail");
  assert.equal(lstatSync(linkPath).isSymbolicLink(), true);
  const pkg = JSON.parse(readFileSync(join(profileDir, "package.json"), "utf8"));
  assert.ok(pkg.dependencies["dsh-mail"].startsWith("link:"));
  assert.ok(pkg.dsh.profile.bundles.includes("dsh-mail"));

  const inspected = inspectDshPlugin({ home, zyMailRoot: REPO_ROOT });
  assert.equal(inspected.status, "ready");
  assert.equal(inspected.ready, true);

  const rolledBack = rollbackDshPlugin({ dshPlugin: result });
  assert.equal(rolledBack.ok, true);
  assert.equal(existsSync(linkPath), false);
  assert.equal(readFileSync(join(profileDir, "package.json"), "utf8"), originalPkg);
  assert.equal(readFileSync(join(profileDir, "cordis.patch.yml"), "utf8"), originalPatch);
  assert.equal(existsSync(join(legacySkillDir, "SKILL.md")), true);
});

test("installDshPlugin returns deferred when .dsh exists without initialized profiles", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-dsh-deferred-"));
  mkdirSync(join(home, ".dsh", "profiles", "desktop"), { recursive: true });
  const legacy = join(home, ".dsh", "skills", "zy-mail");
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, "SKILL.md"), "---\nname: zy-mail\n---\nuser-authored content\n");

  const result = installDshPlugin({
    home,
    zyMailRoot: REPO_ROOT,
    nodePath: process.execPath,
  });
  assert.equal(result.status, "deferred");
  assert.equal(result.code, "DSH_PROFILE_NOT_INITIALIZED");
  assert.equal(existsSync(join(home, ".dsh", "profiles", "desktop", "package.json")), false);
  assert.equal(readFileSync(join(legacy, "SKILL.md"), "utf8"), "---\nname: zy-mail\n---\nuser-authored content\n");
});

test("convergeAgentEntry and installAgentSkill wire dsh-mail without writing a duplicate Skill copy to .dsh", async () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-dsh-converge-"));
  mkdirSync(join(home, ".agents"), { recursive: true });
  createFakeDshProfile(join(home, ".dsh"), "desktop");

  const converged = await convergeAgentEntry({
    sourceDir: join(REPO_ROOT, "skill"),
    home,
    zyMailRoot: REPO_ROOT,
    nodePath: process.execPath,
    validate: true,
    profile: "cli",
  });
  assert.equal(converged.status, "installed");
  assert.deepEqual(converged.hosts, ["agents"]);
  assert.equal(existsSync(join(home, ".dsh", "skills", "zy-mail")), false);
  assert.equal(converged.skipped.some((item) => item.host === "dsh" && item.code === "SKILL_SERVED_BY_BUNDLE"), true);
  assert.equal(converged.dsh_plugin?.status, "installed");
  assert.deepEqual(converged.dsh_plugin?.profiles, ["desktop"]);
  assert.equal(inspectDshPlugin({ home, zyMailRoot: REPO_ROOT }).ready, true);

  // Also test when DSH is the only host on the machine.
  const dshOnlyHome = mkdtempSync(join(tmpdir(), "zymail-dsh-only-"));
  createFakeDshProfile(join(dshOnlyHome, ".dsh"), "desktop");
  const dshOnlySkill = installAgentSkill({
    sourceDir: join(REPO_ROOT, "skill"),
    home: dshOnlyHome,
    zyMailRoot: REPO_ROOT,
    nodePath: process.execPath,
    validate: true,
    profile: "cli",
  });
  assert.equal(dshOnlySkill.status, "skipped");
  assert.equal(dshOnlySkill.code, "SKILL_SERVED_BY_BUNDLE");
  assert.equal(dshOnlySkill.dsh_plugin?.status, "installed");
  finalizeAgentSkill({ skill: dshOnlySkill });
  assert.equal(inspectDshPlugin({ home: dshOnlyHome, zyMailRoot: REPO_ROOT }).ready, true);
  assert.equal(rollbackAgentSkill({ skill: dshOnlySkill }).ok, true);
});

test("installDshPlugin handles package.json and cordis.patch.yml containing UTF-8 BOM", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-dsh-bom-"));
  const dshHome = join(home, ".dsh");
  const profileDir = join(dshHome, "profiles", "desktop");
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(join(profileDir, "package.json"), `\uFEFF${JSON.stringify({
    name: "dsh-profile-desktop",
    dependencies: {},
    dsh: { profile: { bundles: [] } },
  }, null, 2)}\n`);
  writeFileSync(join(profileDir, "cordis.patch.yml"), "\uFEFF# patch\n");
  const result = installDshPlugin({
    home,
    dshHome,
    zyMailRoot: REPO_ROOT,
    nodePath: process.execPath,
  });
  assert.equal(result.status, "installed");
  assert.deepEqual(result.profiles, ["desktop"]);
  assert.equal(inspectDshPlugin({ home, dshHome, zyMailRoot: REPO_ROOT }).ready, true);
});

test("inspection rejects stale, broken and inconsistent bindings across profiles", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-dsh-inspect-"));
  const dshHome = join(home, ".dsh");
  const desktop = createFakeDshProfile(dshHome, "desktop");
  const web = createFakeDshProfile(dshHome, "web");
  const root = join(installPaths({ home }).currentLink, "node_modules", "zymail");
  const oldRoot = join(home, "old", "node_modules", "zymail");
  for (const [dir, version] of [[root, "1.2.1"], [oldRoot, "1.2.0"]]) {
    mkdirSync(join(dir, "packages", "dsh-mail"), { recursive: true });
    mkdirSync(join(dir, "bin"), { recursive: true });
    mkdirSync(join(dir, "skill"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "zymail", version }));
    writeFileSync(join(dir, "packages", "dsh-mail", "package.json"), JSON.stringify({ name: "dsh-mail", version }));
    writeFileSync(join(dir, "bin", "zy-mail.js"), "");
    writeFileSync(join(dir, "skill", "SKILL.md"), "");
  }
  installDshPlugin({ home, zyMailRoot: root });
  assert.equal(inspectDshPlugin({ home }).ready, true);
  const link = join(web, "node_modules", "dsh-mail");
  const linkType = process.platform === "win32" ? "junction" : "dir";
  rmSync(link);
  symlinkSync(join(oldRoot, "packages", "dsh-mail"), link, linkType);
  let result = inspectDshPlugin({ home, zyMailRoot: root });
  assert.equal(result.ready, false);
  assert.equal(result.profiles.find((item) => item.profile === "desktop").ready, true);
  assert.equal(result.profiles.find((item) => item.profile === "web").ready, false);
  rmSync(link);
  symlinkSync(join(home, "missing"), link, linkType);
  assert.equal(inspectDshPlugin({ home, zyMailRoot: root }).ready, false);
  rmSync(link);
  symlinkSync(join(root, "packages", "dsh-mail"), link, linkType);
  const manifestPath = join(desktop, "package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.dependencies["dsh-mail"] = `link:${oldRoot}/packages/dsh-mail`;
  writeFileSync(manifestPath, JSON.stringify(manifest));
  assert.equal(inspectDshPlugin({ home, zyMailRoot: root }).ready, false);
  manifest.dependencies["dsh-mail"] = `link:${root}/packages/dsh-mail`;
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const patchPath = join(desktop, "cordis.patch.yml");
  writeFileSync(patchPath, readFileSync(patchPath, "utf8").replace(JSON.stringify(root), JSON.stringify(oldRoot)));
  assert.equal(inspectDshPlugin({ home, zyMailRoot: root }).ready, false);
  writeFileSync(patchPath, readFileSync(patchPath, "utf8").replace(JSON.stringify(oldRoot), JSON.stringify(root)).replace("disabled: false", "disabled: true"));
  assert.equal(inspectDshPlugin({ home }).ready, false);
  writeFileSync(patchPath, readFileSync(patchPath, "utf8").replace("disabled: true", "disabled: false"));
  const validPatch = readFileSync(patchPath, "utf8");
  assert.equal(inspectDshPlugin({ home }).ready, true);
  const duplicate = (text, key) => text.replace(new RegExp(`^(\\s*${key}:.*)$`, "mu"), "$1\n$1");
  writeFileSync(patchPath, duplicate(validPatch, "nodePath"));
  assert.equal(inspectDshPlugin({ home }).ready, false, "duplicate Node keys are ambiguous");
  writeFileSync(patchPath, duplicate(validPatch, "zyMailRoot"));
  assert.equal(inspectDshPlugin({ home }).ready, false, "duplicate product root keys are ambiguous");
  writeFileSync(patchPath, validPatch.replace(JSON.stringify(process.execPath), JSON.stringify(join(home, "missing-node"))));
  const missingNode = inspectDshPlugin({ home });
  assert.equal(missingNode.ready, false);
  assert.equal(missingNode.profiles.find((item) => item.profile === "desktop").node_ok, false);
  writeFileSync(patchPath, validPatch);
  writeFileSync(join(root, "packages", "dsh-mail", "package.json"), JSON.stringify({ name: "dsh-mail", version: "1.2.0" }));
  assert.equal(inspectDshPlugin({ home }).ready, false);
});

test("installation refuses locked profiles and lingering plugin-manager runs before changing any profile or legacy skill", () => {
  for (const conflict of ["lock", "run"]) {
    const home = mkdtempSync(join(tmpdir(), "zymail-dsh-conflict-"));
    const dshHome = join(home, ".dsh");
    const desktop = createFakeDshProfile(dshHome, "desktop");
    const web = createFakeDshProfile(dshHome, "web");
    const legacy = join(dshHome, "skills", "zy-mail");
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, "SKILL.md"), "---\nname: zy-mail\n---\nlegacy\n");
    const before = readFileSync(join(desktop, "package.json"), "utf8");
    const conflictPath = conflict === "lock" ? join(web, "package.json.lock") : join(web, ".plugin-manager", "run.json");
    mkdirSync(join(web, ".plugin-manager"), { recursive: true });
    writeFileSync(conflictPath, "existing");
    assert.throws(() => installDshPlugin({ home, zyMailRoot: REPO_ROOT }), error =>
      error.code === (conflict === "lock" ? "DSH_PROFILE_BUSY" : "DSH_PLUGIN_MANAGER_BUSY"));
    assert.equal(readFileSync(conflictPath, "utf8"), "existing");
    assert.equal(readFileSync(join(desktop, "package.json"), "utf8"), before);
    assert.equal(existsSync(join(desktop, "package.json.lock")), false);
    assert.equal(existsSync(join(legacy, "SKILL.md")), true);
  }
});

test("installation releases profile locks after failure and retains unrelated plugin configuration", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-dsh-error-"));
  const dshHome = join(home, ".dsh");
  const desktop = createFakeDshProfile(dshHome, "desktop");
  const web = createFakeDshProfile(dshHome, "web");
  const original = readFileSync(join(desktop, "package.json"), "utf8");
  const patch = readFileSync(join(desktop, "cordis.patch.yml"), "utf8");
  const sentinel = "SYNTHETIC_PRIVATE_PROFILE_CONTENT";
  writeFileSync(join(web, "package.json"), `{"private":"${sentinel}", INVALID}`);
  assert.throws(() => installDshPlugin({ home, zyMailRoot: REPO_ROOT }), error =>
    error.code === "DSH_PROFILE_INVALID" && !error.message.includes(sentinel));
  assert.equal(readFileSync(join(desktop, "package.json"), "utf8"), original);
  assert.equal(readFileSync(join(desktop, "cordis.patch.yml"), "utf8"), patch);
  for (const profile of [desktop, web]) assert.equal(existsSync(join(profile, "package.json.lock")), false);
});

test("a concurrent edit during an immediate rollback is preserved with recovery evidence", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-dsh-immediate-conflict-"));
  const dshHome = join(home, ".dsh");
  const desktop = createFakeDshProfile(dshHome, "desktop");
  const web = createFakeDshProfile(dshHome, "web");
  const patchPath = join(desktop, "cordis.patch.yml");
  const webManifest = join(web, "package.json");
  writeFileSync(webManifest, "invalid json");
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const original = fs.readFileSync;
    fs.readFileSync = (path, ...rest) => {
      if (path === ${JSON.stringify(webManifest)}) fs.appendFileSync(${JSON.stringify(patchPath)}, "# user edit\\n");
      return original(path, ...rest);
    };
    syncBuiltinESMExports();
    const { installDshPlugin } = await import(${JSON.stringify(new URL("../src/platform/skills/dsh-plugin.js", import.meta.url).href)});
    try { installDshPlugin({ home: ${JSON.stringify(home)}, zyMailRoot: ${JSON.stringify(REPO_ROOT)} }); process.exit(2); }
    catch (error) { if (error.code !== "DSH_PLUGIN_ROLLBACK_CONFLICT") process.exit(3); }
  `], { encoding: "utf8", timeout: 20_000 });
  assert.equal(child.status, 0, child.stderr);
  assert.match(readFileSync(patchPath, "utf8"), /# user edit/);
  assert.equal(existsSync(join(dshHome, ".zy-mail-backups", "dsh-mail", "profiles", "desktop")), true);
});

test("a profile lock release failure is reported instead of successful installation", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-dsh-lock-release-"));
  const profile = createFakeDshProfile(join(home, ".dsh"), "desktop");
  const lockPath = `${join(profile, "package.json")}.lock`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const original = fs.rmSync;
    fs.rmSync = (path, ...rest) => {
      if (path === ${JSON.stringify(lockPath)}) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return original(path, ...rest);
    };
    syncBuiltinESMExports();
    const { installDshPlugin } = await import(${JSON.stringify(new URL("../src/platform/skills/dsh-plugin.js", import.meta.url).href)});
    try { installDshPlugin({ home: ${JSON.stringify(home)}, zyMailRoot: ${JSON.stringify(REPO_ROOT)} }); process.exit(2); }
    catch (error) { if (error.code !== "DSH_PROFILE_LOCK_RELEASE_FAILED") process.exit(3); }
  `], { encoding: "utf8", timeout: 20_000 });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(existsSync(lockPath), true);
});

test("a redacted upgrade receipt cannot be used as an independent DSH rollback", () => {
  const result = rollbackDshPlugin({ dshPlugin: { receipts: [{ backup_dir: "/synthetic/backup" }] } });
  assert.equal(result.ok, false);
  assert.equal(result.results[0].code, "DSH_PLUGIN_ROLLBACK_REQUIRES_COORDINATOR");
});

test("later rollback preserves concurrent profile edits and backup", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-dsh-later-rollback-"));
  const profile = createFakeDshProfile(join(home, ".dsh"), "desktop");
  const result = installDshPlugin({ home, zyMailRoot: REPO_ROOT });
  const manifestPath = join(profile, "package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.dependencies["another-plugin"] = "1.0.0";
  const edited = JSON.stringify(manifest);
  writeFileSync(manifestPath, edited);
  const rollback = rollbackDshPlugin({ dshPlugin: result });
  assert.equal(rollback.ok, false);
  assert.equal(readFileSync(manifestPath, "utf8"), edited);
  assert.equal(existsSync(result.receipts[0].backup_dir), true);
});

test("published rollback evidence contains hashes instead of other plugin configuration", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-dsh-private-receipt-"));
  const profile = createFakeDshProfile(join(home, ".dsh"), "desktop");
  const sentinel = "PRIVATE_OTHER_PLUGIN_SENTINEL";
  const manifestPath = join(profile, "package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.otherPlugin = { privateSetting: sentinel };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const patchPath = join(profile, "cordis.patch.yml");
  writeFileSync(patchPath, `${readFileSync(patchPath, "utf8")}# ${sentinel}\n`);
  const result = installDshPlugin({ home, zyMailRoot: REPO_ROOT });
  const receipt = result.receipts[0];
  for (const key of ["published_manifest", "published_patch", "published_link"]) {
    assert.match(receipt[key], /^[a-f0-9]{64}$/u);
    assert.equal(receipt[key].includes(sentinel), false);
  }
  writeFileSync(patchPath, `${readFileSync(patchPath, "utf8")}# changed\n`);
  assert.equal(rollbackDshPlugin({ dshPlugin: result }).ok, false);
  assert.match(readFileSync(patchPath, "utf8"), /# changed/u);
});

test("installation leaves an unowned same-name directory in place", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-dsh-legacy-preserve-"));
  const dshHome = join(home, ".dsh");
  createFakeDshProfile(dshHome, "desktop");
  const legacy = join(dshHome, "skills", "zy-mail");
  mkdirSync(legacy, { recursive: true });
  const custom = "---\nname: zy-mail\n---\nuser customization\n";
  writeFileSync(join(legacy, "SKILL.md"), custom);
  const result = installDshPlugin({ home, zyMailRoot: REPO_ROOT });
  finalizeDshPlugin({ dshPlugin: result });
  assert.equal(result.relocated_legacy_skill, null);
  assert.equal(readFileSync(join(legacy, "SKILL.md"), "utf8"), custom);
});

test("a changed installer-owned Skill and a new link at its former path survive installation and rollback", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-dsh-legacy-rollback-"));
  const dshHome = join(home, ".dsh");
  const profile = createFakeDshProfile(dshHome, "desktop");
  const target = join(dshHome, "skills", "zy-mail");
  const host = { id: "dsh", parent: dshHome, path: target };
  const bundlePath = join(REPO_ROOT, "skill");
  installSkillBundle({ host, bundlePath });
  const change = join(target, "assets", "email-digest-example.md");
  writeFileSync(change, "customized asset");
  const updated = installDshPlugin({ home, zyMailRoot: REPO_ROOT });
  assert.equal(updated.relocated_legacy_skill, null);
  assert.equal(readFileSync(change, "utf8"), "customized asset");

  installSkillBundle({ host, bundlePath });
  const relocated = installDshPlugin({ home, zyMailRoot: REPO_ROOT });
  assert.ok(relocated.relocated_legacy_skill);
  symlinkSync(bundlePath, target, process.platform === "win32" ? "junction" : "dir");
  const patch = readFileSync(join(profile, "cordis.patch.yml"), "utf8");
  const rollback = rollbackDshPlugin({ dshPlugin: relocated });
  assert.equal(rollback.ok, false);
  assert.equal(rollback.results[0].code, "DSH_LEGACY_SKILL_ROLLBACK_FAILED");
  assert.equal(lstatSync(target).isSymbolicLink(), true);
  assert.equal(readFileSync(join(profile, "cordis.patch.yml"), "utf8"), patch);
  assert.ok(existsSync(join(relocated.relocated_legacy_skill.backup_path, "SKILL.md")));
});

test("installation leaves an external same-name Skill link in place", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-dsh-external-skill-"));
  const dshHome = join(home, ".dsh");
  createFakeDshProfile(dshHome, "desktop");
  const legacy = join(dshHome, "skills", "zy-mail");
  mkdirSync(join(dshHome, "skills"));
  symlinkSync(join(REPO_ROOT, "skill"), legacy, process.platform === "win32" ? "junction" : "dir");
  assert.equal(installDshPlugin({ home, zyMailRoot: REPO_ROOT }).relocated_legacy_skill, null);
  assert.equal(lstatSync(legacy).isSymbolicLink(), true);
});

test("installation keeps an explicitly disabled profile and its prior Skill", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-dsh-disabled-skill-"));
  const dshHome = join(home, ".dsh");
  const profile = createFakeDshProfile(dshHome, "desktop", { patchContent: "- id: dsh-mail\n  disabled: true\n" });
  const legacy = join(dshHome, "skills", "zy-mail");
  installSkillBundle({ host: { id: "dsh", parent: dshHome, path: legacy }, bundlePath: join(REPO_ROOT, "skill") });
  const result = installDshPlugin({ home, zyMailRoot: REPO_ROOT });
  assert.equal(result.status, "installed");
  assert.match(readFileSync(join(profile, "cordis.patch.yml"), "utf8"), /disabled: true/u);
  assert.equal(result.relocated_legacy_skill, null);
  assert.equal(existsSync(join(legacy, "SKILL.md")), true);
  assert.equal(inspectDshPlugin({ home, zyMailRoot: REPO_ROOT }).profiles[0].enabled, false);
});

test("separate installations retain independent profile backups", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-dsh-distinct-backup-"));
  createFakeDshProfile(join(home, ".dsh"), "desktop");
  const first = installDshPlugin({ home, zyMailRoot: REPO_ROOT });
  const second = installDshPlugin({ home, zyMailRoot: REPO_ROOT });
  assert.notEqual(first.receipts[0].backup_dir, second.receipts[0].backup_dir);
  finalizeDshPlugin({ dshPlugin: first });
  assert.equal(existsSync(second.receipts[0].backup_dir), true);
  assert.equal(rollbackDshPlugin({ dshPlugin: second }).ok, true);
});

test("startup convergence leaves already-current DSH bindings read-only", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-dsh-current-"));
  try {
    createFakeDshProfile(join(home, ".dsh"), "desktop");
    const first = installDshPlugin({ home, zyMailRoot: REPO_ROOT, nodePath: process.execPath });
    finalizeDshPlugin({ dshPlugin: first });
    const manifestPath = join(home, ".dsh", "profiles", "desktop", "package.json");
    const patchPath = join(home, ".dsh", "profiles", "desktop", "cordis.patch.yml");
    const manifest = readFileSync(manifestPath, "utf8");
    const patch = readFileSync(patchPath, "utf8");

    const second = installDshPlugin({
      home,
      zyMailRoot: REPO_ROOT,
      nodePath: process.execPath,
      skipIfCurrent: true,
    });
    assert.equal(second.status, "unchanged");
    assert.equal(second.code, "DSH_PLUGIN_CURRENT");
    assert.deepEqual(second.receipts, []);
    assert.equal(readFileSync(manifestPath, "utf8"), manifest);
    assert.equal(readFileSync(patchPath, "utf8"), patch);
    assert.equal(existsSync(join(home, ".dsh", ".zy-mail-backups", "dsh-mail", "profiles")), false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("staged DSH host skill bundle contains email-digest-template-v2.md identical to templates/email-digest-v2.md", async () => {
  const { loadBundledSkill, registerBundledSkill } = await import("../packages/dsh-mail/src/skill.mjs");
  const skillRoot = join(REPO_ROOT, "skill");
  const loaded = loadBundledSkill(skillRoot);
  assert.equal(loaded.ok, true);
  assert.equal(
    readFileSync(join(skillRoot, "assets", "email-digest-template-v2.md"), "utf8"),
    readFileSync(join(REPO_ROOT, "templates", "email-digest-v2.md"), "utf8"),
  );
  const state = await registerBundledSkill({
    skills: {
      register: () => () => {},
      get: async () => ({
        provider: "runtime",
        path: loaded.path,
        content: loaded.content,
        resourceBase: { kind: "directory", path: skillRoot },
      }),
    },
  }, loaded).state();
  assert.equal(state.effective, true);
  assert.equal(state.in_sync, true);
});
