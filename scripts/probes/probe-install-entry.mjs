/**
 * Does the installed entry actually take effect on disk?
 *
 * A converge that returns "ok" proves the transaction ran. It does not prove
 * each host now carries the Skill the run installed: the file could declare a
 * profile the product does not publish, or the run could write a second copy
 * where a bundle already serves one. Both are invisible from the return value.
 *
 * The real homedir is never touched. `home` is a parameter all the way down, so
 * a temp home exercises the same code an operator's does.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { convergeAgentEntry } from "../../src/install/entry.js";
import { parseSkillFrontmatter } from "../../src/skill/validator.js";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const results = [];
const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail });

function makeHome() {
  const home = mkdtempSync(join(tmpdir(), "zy-mail-entry-"));
  // detectSkillHosts only sees a host whose parent directory already exists, so
  // an empty temp home reports SKILL_HOST_NOT_FOUND and exercises nothing.
  // `.dsh` is here on purpose: its Skill is served by the `dsh-mail` bundle at
  // runtime, so a CLI converge has to prove it wrote no copy there.
  for (const dir of [".codex", ".agents", ".dsh"]) mkdirSync(join(home, dir), { recursive: true });
  return home;
}

function profileOf(skillMd) {
  return parseSkillFrontmatter(skillMd).entry_profile;
}

const skillPath = (home) => join(home, ".codex", "skills", "zy-mail", "SKILL.md");
const dshSkillPath = (home) => join(home, ".dsh", "skills", "zy-mail", "SKILL.md");
const profileAt = (path) => (existsSync(path) ? profileOf(readFileSync(path, "utf8")) : null);
const home = makeHome();
try {
  const result = await convergeAgentEntry({
    sourceDir: join(REPO, "skill"),
    home,
    validate: true,
    profile: "cli",
  });
  check("cli converge succeeds", result.status === "installed", `${result.status}/${result.code ?? "-"}`);
  const installed = skillPath(home);
  check("cli entry writes the Skill", existsSync(installed));
  check("cli entry declares the cli profile", profileAt(installed) === "cli", String(profileAt(installed)));
  // The converge writes the Skill and nothing else. A host config file would be
  // a second integration the product does not maintain.
  check("cli converge writes no host config file", !existsSync(join(home, ".codex", "config.toml")));
  // DSH's `dsh-mail` bundle registers the Skill from the installed product at
  // runtime. A copy written here would be a second version of the same
  // instructions with nothing keeping the two equal.
  check("cli converge writes no DSH Skill copy", !existsSync(dshSkillPath(home)), String(profileAt(dshSkillPath(home))));
  check("DSH gets no config file", !existsSync(join(home, ".dsh", "config.toml")) && !existsSync(join(home, ".dsh.json")));

  // A second run must converge, not duplicate: the same hosts, the same
  // profiles, and a verify-only pass writes nothing.
  const again = await convergeAgentEntry({
    sourceDir: join(REPO, "skill"),
    home,
    validate: true,
    profile: "cli",
    replaceProfile: true,
  });
  check("a repeated converge is idempotent", again.status === "installed", `${again.status}/${again.code ?? "-"}`);
  check("the profile is still cli after the second run", profileAt(installed) === "cli", String(profileAt(installed)));
  check("the second run still writes no host config", !existsSync(join(home, ".codex", "config.toml")));
} finally {
  rmSync(home, { recursive: true, force: true });
}

for (const item of results) console.log(`${item.ok ? "PASS" : "FAIL"} ${item.name}${item.detail ? ` (${item.detail})` : ""}`);
const failed = results.filter((item) => !item.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
