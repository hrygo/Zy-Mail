import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

import { activateSkillBundle, installedProfile, installSkillBundle, rollbackSkillBundle, stageSkillBundle, verifySkillBundle } from "../src/platform/skills/installer.js";

function validBundle() {
  const root = mkdtempSync(join(tmpdir(), "zymail-skill-bundle-"));
  mkdirSync(join(root, "references"));
  writeFileSync(join(root, "SKILL.md"), "---\nname: zy-mail\ndescription: Test\nmetadata:\n  entry-profile: cli\n---\n\n[ref](references/ref.md)\n");
  writeFileSync(join(root, "references", "ref.md"), "# Reference\n");
  return root;
}

// These cases exercise installer mechanics — copy, symlink handling, rollback,
// hashing, staging location — not zy-mail's content policy. The synthetic
// bundle carries no reference chain on purpose, so the route gate is switched
// off explicitly. That gate exists to stop a degraded zy-mail skill from being
// published; production callers (src/install/skill.js) never disable it.
function installSyntheticBundle(options) {
  return installSkillBundle({ routes: false, ...options });
}

test("Skill installation creates independent copies and validates hashes", () => {
  const bundle = validBundle();
  const home = mkdtempSync(join(tmpdir(), "zymail-skill-install-"));
  const host = { id: "codex", path: join(home, ".codex", "skills", "zy-mail") };
  const result = installSyntheticBundle({ host, bundlePath: bundle });
  assert.equal(result.ok, true);
  assert.equal(lstatSync(host.path).isSymbolicLink(), false);
  assert.equal(readFileSync(join(host.path, "SKILL.md"), "utf8"), readFileSync(join(bundle, "SKILL.md"), "utf8"));
});

test("the portable stage and host use the Skill name and retain old profile discovery", (t) => {
  const bundle = validBundle();
  const home = mkdtempSync(join(tmpdir(), "zymail-skill-profile-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  t.after(() => rmSync(bundle, { recursive: true, force: true }));
  const host = { id: "codex", path: join(home, ".codex", "skills", "zy-mail") };
  mkdirSync(host.path, { recursive: true });
  writeFileSync(join(host.path, "SKILL.md"), "---\nname: zy-mail\ndescription: Legacy\nx-entry-profile: cli\n---\n");
  assert.equal(installedProfile(host), "cli");
  assert.equal(verifySkillBundle({ host, routes: false }).ok, true);
  assert.throws(() => stageSkillBundle({ host, bundlePath: host.path, routes: false }), /unexpected.*x-entry-profile/i);
  const staged = stageSkillBundle({ host, bundlePath: bundle, routes: false });
  assert.equal(basename(staged.stagedPath), "zy-mail");
  const receipt = activateSkillBundle({ host, stagedPath: staged.stagedPath });
  assert.equal(receipt.ok, true);
  assert.equal(installedProfile(host), "cli");
  assert.equal(verifySkillBundle({ host, routes: false }).ok, true);
});

test("legacy symlink is removed without touching its target and can be rolled back", () => {
  const bundle = validBundle();
  const home = mkdtempSync(join(tmpdir(), "zymail-skill-link-"));
  const target = join(home, ".claude", "skills", "zy-mail");
  const external = join(home, "shared-skill");
  mkdirSync(external, { recursive: true });
  writeFileSync(join(external, "SKILL.md"), "legacy\n");
  mkdirSync(join(home, ".claude", "skills"), { recursive: true });
  symlinkSync(external, target, "dir");
  const staged = installSyntheticBundle({ host: { id: "claude", path: target }, bundlePath: bundle });
  assert.equal(lstatSync(target).isSymbolicLink(), false);
  assert.equal(readFileSync(join(external, "SKILL.md"), "utf8"), "legacy\n");
  assert.equal(rollbackSkillBundle({ host: { id: "claude", path: target }, receipt: staged.receipt }).ok, true);
  assert.equal(lstatSync(target).isSymbolicLink(), true);
  assert.equal(existsSync(external), true);
});

test("activation keeps a recoverable previous directory", () => {
  const bundle = validBundle();
  const home = mkdtempSync(join(tmpdir(), "zymail-skill-backup-"));
  const target = join(home, "host", "zy-mail");
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "old.txt"), "old\n");
  const stage = join(home, "stage");
  mkdirSync(stage);
  writeFileSync(join(stage, "SKILL.md"), "new\n");
  const receipt = activateSkillBundle({ host: { id: "custom", path: target }, stagedPath: stage });
  assert.ok(receipt.backup_path);
  assert.equal(existsSync(join(receipt.backup_path, "old.txt")), true);
});

test("activation failure after publishing restores the previous directory and removes the new copy", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-skill-rollback-"));
  const target = join(home, "host", "zy-mail");
  const stage = join(home, "stage");
  mkdirSync(target, { recursive: true });
  mkdirSync(stage);
  writeFileSync(join(target, "old.txt"), "old\n");
  writeFileSync(join(stage, "SKILL.md"), "new\n");
  // Receipts live in the host-private state root now; blocking that write still
  // has to roll the published copy back.
  mkdirSync(join(home, ".zy-mail-backups", "zy-mail", "receipt.json"), { recursive: true });

  assert.throws(
    () => activateSkillBundle({ host: { id: "custom", path: target }, stagedPath: stage }),
    /EISDIR|directory/i,
  );
  assert.equal(readFileSync(join(target, "old.txt"), "utf8"), "old\n");
  assert.equal(existsSync(join(target, "SKILL.md")), false);
  assert.deepEqual(readdirSync(join(home, "host")), ["zy-mail"]);
});

test("staging, rollback and receipt copies stay outside the host scan directory", () => {
  const bundle = validBundle();
  const home = mkdtempSync(join(tmpdir(), "zymail-skill-state-"));
  const host = { id: "codex", path: join(home, ".codex", "skills", "zy-mail") };
  const skillsDir = join(home, ".codex", "skills");
  const stateRoot = join(home, ".codex", ".zy-mail-backups", "zy-mail");

  const installed = installSyntheticBundle({ host, bundlePath: bundle });
  assert.equal(installed.ok, true);
  assert.deepEqual(readdirSync(skillsDir), ["zy-mail"]);
  assert.equal(installed.receipt.receipt_path, join(stateRoot, "receipt.json"));
  assert.equal(existsSync(join(stateRoot, "receipt.json")), true);

  // Reinstalling (the upgrade path) must keep the same boundary.
  installSyntheticBundle({ host, bundlePath: bundle });
  assert.deepEqual(readdirSync(skillsDir), ["zy-mail"]);
});

test("legacy in-directory backups, staging copies and receipts are relocated", () => {
  const bundle = validBundle();
  const home = mkdtempSync(join(tmpdir(), "zymail-skill-legacy-"));
  const skillsDir = join(home, ".codex", "skills");
  const target = join(skillsDir, "zy-mail");
  const legacyDir = join(skillsDir, "zy-mail.backup-20026-47285f87f1");
  const legacyStage = join(skillsDir, "zy-mail.staging-37741-5d148fbb74");
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(join(legacyDir, "SKILL.md"), "---\nname: zy-mail\ndescription: Legacy copy\n---\n");
  mkdirSync(legacyStage, { recursive: true });
  writeFileSync(join(legacyStage, "SKILL.md"), "---\nname: zy-mail\ndescription: Legacy staging\n---\n");
  writeFileSync(join(skillsDir, "zy-mail.receipt.json"), "{}\n");
  const unrelated = join(skillsDir, "zy-mail.backup-notes");
  mkdirSync(unrelated, { recursive: true });

  const installed = installSyntheticBundle({ host: { id: "codex", path: target }, bundlePath: bundle });

  assert.deepEqual(readdirSync(skillsDir).sort(), ["zy-mail", "zy-mail.backup-notes"]);
  assert.equal(installed.relocated_legacy.length, 3);
  const legacyRoot = join(home, ".codex", ".zy-mail-backups", "zy-mail", "legacy");
  assert.equal(existsSync(join(legacyRoot, "zy-mail.backup-20026-47285f87f1", "SKILL.md")), true);
  assert.equal(existsSync(join(legacyRoot, "zy-mail.staging-37741-5d148fbb74", "SKILL.md")), true);
  assert.equal(existsSync(join(legacyRoot, "zy-mail.receipt.json")), true);
});

test("Windows rollback records and restores legacy directory links as junctions", () => {
  const bundle = validBundle();
  const home = mkdtempSync(join(tmpdir(), "zymail-skill-junction-"));
  const target = join(home, ".codex", "skills", "zy-mail");
  const external = join(home, "shared-skill");
  mkdirSync(external, { recursive: true });
  writeFileSync(join(external, "SKILL.md"), "legacy\n");
  mkdirSync(join(home, ".codex", "skills"), { recursive: true });
  symlinkSync(external, target, "dir");

  const installed = installSyntheticBundle({
    host: { id: "codex", path: target },
    bundlePath: bundle,
    platform: "win32",
  });
  assert.equal(installed.receipt.previous.link_type, "junction");
  assert.equal(rollbackSkillBundle({
    host: { id: "codex", path: target },
    receipt: installed.receipt,
    platform: "win32",
  }).ok, true);
  assert.equal(lstatSync(target).isSymbolicLink(), true);
  assert.equal(readFileSync(join(target, "SKILL.md"), "utf8"), "legacy\n");
});
