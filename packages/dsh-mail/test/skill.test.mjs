import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { agentSkillLookup, ENTRY_PROFILE, loadBundledSkill, parseFrontmatter, registerBundledSkill, SKILL_NAME } from "../src/skill.mjs";

const PACKAGE_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
// The Skill lives in the product, not in this bundle: `skill/` is what
// `scripts/build-skill-profiles.js` renders from Zy-Mail's one source.
const PRODUCT_PROFILE = resolve(PACKAGE_ROOT, "..", "..", "skill");

test("frontmatter block scalars become one usable description", () => {
  const { attributes, body } = parseFrontmatter([
    "---",
    "name: zy-mail",
    "description: |",
    "  First line.",
    "  Second line.",
    "x-entry-profile: cli",
    "---",
    "",
    "# Body",
  ].join("\n"));
  assert.equal(attributes.name, "zy-mail");
  assert.equal(attributes["x-entry-profile"], "cli");
  assert.equal(attributes.description.replace(/\s+/gu, " "), "First line. Second line.");
  assert.match(body, /^# Body$/mu);
});

test("bundled Skill honors standard metadata and rejects a conflicting legacy marker", () => {
  const read = (...fields) => loadBundledSkill("/bundle", {
    readFile: () => ["---", "name: zy-mail", "description: Fixture", ...fields, "---", "# Body"].join("\r\n"),
  });
  assert.equal(read("metadata:", '  entry-profile: "cli"').ok, true);
  assert.equal(read("x-entry-profile: cli").ok, true);
  assert.equal(read("metadata:", "  entry-profile: mcp", "x-entry-profile: cli").code, "SKILL_PROFILE_MISMATCH");
});

test("the product's Skill profile loads with the CLI marker and a description", () => {
  const loaded = loadBundledSkill(PRODUCT_PROFILE);
  assert.equal(loaded.ok, true, loaded.ok === false ? loaded.detail : "");
  assert.equal(loaded.name, SKILL_NAME);
  assert.equal(loaded.directory, PRODUCT_PROFILE);
  assert.ok(loaded.description.length > 0);
  assert.match(loaded.content, /^---\nname: zy-mail/mu);
  assert.equal(parseFrontmatter(loaded.content).attributes.metadata["entry-profile"], "cli");
});

test("an MCP profile is refused rather than registered by accident", () => {
  // The mirror of the old rule: a host that runs commands must not be handed
  // instructions describing tools it does not have.
  const deps = {
    readFile: () => [
      "---",
      "name: zy-mail",
      "description: mcp profile",
      "x-entry-profile: mcp",
      "---",
      "body",
    ].join("\n"),
  };
  const loaded = loadBundledSkill("/bundle", deps);
  assert.equal(loaded.ok, false);
  assert.equal(loaded.code, "SKILL_PROFILE_MISMATCH");
});

test("a missing Skill file is a load failure, not a crash", () => {
  const loaded = loadBundledSkill("/bundle", {
    readFile() {
      throw new Error("ENOENT");
    },
  });
  assert.equal(loaded.ok, false);
  assert.equal(loaded.code, "SKILL_MISSING");
});

test("the entry profile constant is cli", () => {
  assert.equal(ENTRY_PROFILE, "cli");
});

test("the bundled Skill supplies the source and resource base required by the host loader", () => {
  const loaded = loadBundledSkill(PRODUCT_PROFILE);
  registerBundledSkill({ skills: {
    register(definition) {
      assert.equal(definition.source, "runtime");
      assert.equal(definition.content, loaded.content);
      assert.deepEqual(definition.resourceBase, { kind: "directory", path: PRODUCT_PROFILE });
      return () => {};
    },
  } }, loaded);
});

test("the agent lookup carries the working directory when the host offers one", async () => {
  const ctx = { workingDirectory: { ensure: async (agent) => `/ws/${agent}` } };
  assert.deepEqual(await agentSkillLookup(ctx, "agent-1"), { scope: "agent-1", cwd: "/ws/agent-1" });
});

test("the agent lookup falls back to the service registry, then to scope only", async () => {
  const viaGet = { get: (name) => (name === "workingDirectory" ? { ensure: async () => "/ws" } : undefined) };
  assert.deepEqual(await agentSkillLookup(viaGet, "a"), { scope: "a", cwd: "/ws" });

  assert.deepEqual(await agentSkillLookup({}, "a"), { scope: "a" });

  const failing = { workingDirectory: { ensure: async () => { throw new Error("no cwd"); } } };
  assert.deepEqual(await agentSkillLookup(failing, "a"), { scope: "a" });
});

test("a status probe without an agent asks nothing", async () => {
  assert.deepEqual(await agentSkillLookup({}, undefined), {});
});

function servedBy(provider, path) {
  const ctx = {
    skills: {
      register() {
        return () => {};
      },
      async get() {
        throw new TypeError('loaded skill "zy-mail" source must be a string');
      },
      async list() {
        return [{ name: SKILL_NAME, provider, path }];
      },
    },
  };
  return registerBundledSkill(ctx, loadBundledSkill(PRODUCT_PROFILE));
}

function writeSkill(directory, profile) {
  const path = join(directory, "SKILL.md");
  writeFileSync(path, `---\nname: zy-mail\ndescription: x\nx-entry-profile: ${profile}\n---\n\n# Body\n`, "utf8");
  return path;
}

test("an MCP profile served from a file is a conflict, even by another provider", async () => {
  const directory = mkdtempSync(join(tmpdir(), "dsh-mail-skill-"));
  const state = await servedBy("dsh-skills-manager-external", writeSkill(directory, "mcp")).state({ scope: "a", cwd: "/ws" });
  assert.equal(state.served_profile, "mcp");
  assert.equal(state.effective, false);
  assert.equal(state.shadowed, true);
});

test("the scoped CLI winner must include the release references and assets", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "dsh-mail-skill-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const copy = join(directory, "zy-mail");
  mkdirSync(copy);
  const loaded = loadBundledSkill(PRODUCT_PROFILE);
  const path = join(copy, "SKILL.md");
  writeFileSync(path, loaded.content);
  const lookup = { scope: "a", cwd: "/ws" };
  const registration = servedBy("dsh-skills-manager-external", path);
  const entryOnly = await registration.state(lookup);
  assert.equal(entryOnly.effective, true);
  assert.equal(entryOnly.in_sync, false);
  assert.equal(entryOnly.shadowed, false);

  cpSync(PRODUCT_PROFILE, copy, { recursive: true });
  assert.equal((await registration.state(lookup)).in_sync, true);
  writeFileSync(join(copy, "assets", "email-digest-template.md"), "edited asset");
  assert.equal((await registration.state(lookup)).in_sync, false);

  cpSync(PRODUCT_PROFILE, copy, { recursive: true });
  assert.equal((await registration.state(lookup)).in_sync, true);
  writeFileSync(join(copy, "assets", "email-digest-template-v2.md"), "edited v2 asset");
  assert.equal((await registration.state(lookup)).in_sync, false);

  unlinkSync(join(copy, "assets", "email-digest-template-v2.md"));
  assert.equal((await registration.state(lookup)).in_sync, false);
});

test("sync uses the definition's resource base rather than a nearby copy of the release", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "dsh-mail-skill-resource-base-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const resources = join(directory, "resources");
  mkdirSync(resources);
  const loaded = loadBundledSkill(PRODUCT_PROFILE);
  let resourceBase = { kind: "directory", path: resources };
  const ctx = { skills: {
    register: () => () => {},
    get: async () => ({ provider: "external", path: loaded.path, content: loaded.content, resourceBase }),
  } };
  const registration = registerBundledSkill(ctx, loaded);
  assert.equal((await registration.state()).in_sync, false);
  for (const name of ["agents", "assets", "references"]) {
    cpSync(join(PRODUCT_PROFILE, name), join(resources, name), { recursive: true });
  }
  assert.equal((await registration.state()).in_sync, true);
  writeFileSync(join(resources, "references", "query.md"), readFileSync(join(PRODUCT_PROFILE, "references", "query.md")) + "\nchanged");
  assert.equal((await registration.state()).in_sync, false);
  resourceBase = { kind: "virtual", path: resources };
  const unknown = await registration.state();
  assert.equal(unknown.effective, true);
  assert.equal(unknown.in_sync, null);
});

test("a registered host winner can expose the standard metadata without a file", async () => {
  const ctx = { skills: {
    register: () => () => {},
    get: async () => ({ provider: "external", metadata: { "entry-profile": "cli" } }),
  } };
  const state = await registerBundledSkill(ctx, loadBundledSkill(PRODUCT_PROFILE)).state({ scope: "a" });
  assert.equal(state.served_profile, "cli");
  assert.equal(state.effective, true);
  assert.equal(state.in_sync, null);
});

test("an unreadable winner is unknown rather than a conflict", async () => {
  const state = await servedBy("some-other-provider", undefined).state({ scope: "a" });
  assert.equal(state.served_profile, null);
  assert.equal(state.effective, null);
  assert.equal(state.shadowed, false);
});

test("runtime Skill fallback does not report a changed or unreadable bundle as in sync", async () => {
  const directory = mkdtempSync(join(tmpdir(), "dsh-mail-skill-live-"));
  const path = writeSkill(directory, "cli");
  const loaded = loadBundledSkill(directory);
  const registration = registerBundledSkill({ skills: {
    register: () => () => {},
    get: async () => { throw new Error("definition unavailable"); },
    list: async () => [{ name: SKILL_NAME, provider: "runtime" }],
  } }, loaded);
  assert.equal((await registration.state()).effective, null);
  assert.equal((await registration.state()).in_sync, null);
  writeFileSync(path, `${loaded.content}\nchanged after registration\n`);
  assert.equal((await registration.state()).in_sync, null);
  unlinkSync(path);
  assert.equal((await registration.state()).in_sync, null);
});

test("a definition whose frontmatter was stripped is judged by its file", async () => {
  const directory = mkdtempSync(join(tmpdir(), "dsh-mail-skill-"));
  const path = writeSkill(directory, "mcp");
  const ctx = {
    skills: {
      register() {
        return () => {};
      },
      async get() {
        // The DSH skills manager hands back the body with attributes parsed away.
        return { name: SKILL_NAME, provider: "dsh-skills-manager-external", path, content: "# Body\n" };
      },
      async list() {
        return [];
      },
    },
  };
  const state = await registerBundledSkill(ctx, loadBundledSkill(PRODUCT_PROFILE)).state({ scope: "a" });
  assert.equal(state.served_profile, "mcp");
  assert.equal(state.effective, false);
  assert.equal(state.shadowed, true);
  assert.equal(state.provider, "dsh-skills-manager-external");
});

test("a release missing a declared resource cannot pass its own inventory check", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "dsh-mail-skill-damaged-release-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  cpSync(PRODUCT_PROFILE, directory, { recursive: true });
  unlinkSync(join(directory, "assets", "email-digest-example.md"));
  const loaded = loadBundledSkill(directory);
  const ctx = { skills: {
    register: () => () => {},
    get: async () => ({ provider: "runtime", path: loaded.path, content: loaded.content,
      resourceBase: { kind: "directory", path: directory } }),
  } };
  const state = await registerBundledSkill(ctx, loaded).state();
  assert.equal(state.effective, true);
  assert.equal(state.in_sync, false);
});
