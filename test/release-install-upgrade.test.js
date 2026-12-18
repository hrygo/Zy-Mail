import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { installSkillBundle } from "../src/platform/skills/installer.js";

function bundle() {
  const root = mkdtempSync(join(tmpdir(), "zymail-release-skill-"));
  mkdirSync(join(root, "references"));
  writeFileSync(join(root, "SKILL.md"), "---\nname: zy-mail\ndescription: Test\n---\n\n[ref](references/ref.md)\n");
  writeFileSync(join(root, "references", "ref.md"), "ref\n");
  return root;
}

// This case asserts that an upgrade fans out byte-identical copies across
// hosts. The synthetic bundle has no reference chain, so zy-mail's route gate
// is switched off explicitly — that gate guards published zy-mail content, not
// the copy mechanics under test here. Production callers never disable it.
function installSyntheticBundle(options) {
  return installSkillBundle({ routes: false, ...options });
}

test("successful upgrade writes hash-identical independent host copies", () => {
  const source = bundle();
  const home = mkdtempSync(join(tmpdir(), "zymail-release-upgrade-"));
  const hosts = ["agents", "codex", "claude"].map((id) => ({ id, path: join(home, `.${id}`, "skills", "zy-mail") }));
  const results = hosts.map((host) => installSyntheticBundle({ host, bundlePath: source }));
  const expected = readFileSync(join(source, "SKILL.md"), "utf8");
  for (const host of hosts) assert.equal(readFileSync(join(host.path, "SKILL.md"), "utf8"), expected);
  assert.equal(new Set(results.map((result) => result.receipt.activated_sha256["SKILL.md"])).size, 1);
});
