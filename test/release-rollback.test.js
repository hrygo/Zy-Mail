import assert from "node:assert/strict";
import test from "node:test";

import { createInstallReceipt, rollbackInstall } from "../src/release/verify.js";
import { installAgentSkill, rollbackAgentSkill } from "../src/install/skill.js";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("install receipt restores runtime and every Skill host", async () => {
  const receipt = createInstallReceipt({
    version: "1.6.0",
    previousVersion: "1.5.5",
    currentLink: "current",
    skillReceipts: [{ host: "codex", target: "skill-codex" }, { host: "claude", target: "skill-claude" }],
  });
  const calls = [];
  const result = await rollbackInstall(receipt, {
    restoreRuntime: async (value) => { calls.push(["runtime", value.previous_version]); return { ok: true }; },
    restoreSkill: async (value) => { calls.push(["skill", value.host]); return { ok: true }; },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [["runtime", "1.5.5"], ["skill", "codex"], ["skill", "claude"]]);
});

test("failed runtime rollback stops before touching Skills", async () => {
  const receipt = createInstallReceipt({ version: "1.6.0", skillReceipts: [{ host: "codex", target: "skill" }] });
  let skillCalled = false;
  const result = await rollbackInstall(receipt, {
    restoreRuntime: async () => ({ ok: false }),
    restoreSkill: async () => { skillCalled = true; return { ok: true }; },
  });
  assert.equal(result.ok, false);
  assert.equal(skillCalled, false);
});

test("agent Skill rollback resolves installed host IDs to their receipt targets", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-agent-skill-rollback-"));
  const sourceDir = join(root, "source");
  const home = join(root, "home");
  mkdirSync(sourceDir, { recursive: true });
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(join(sourceDir, "SKILL.md"), "---\nname: test\ndescription: Test\n---\n");

  const installed = installAgentSkill({ sourceDir, home, platform: "linux" });
  assert.equal(installed.status, "installed");
  assert.equal(readFileSync(join(home, ".codex", "skills", "zy-mail", "SKILL.md"), "utf8").includes("name: test"), true);
  assert.equal(rollbackAgentSkill({ skill: installed }).ok, true);
});
