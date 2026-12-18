import assert from "node:assert/strict";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const BUNDLE_SOURCE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OLD_VERSION = "7.3.0";
const NEW_VERSION = "7.4.0";

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), "dsh-mail-upgrade-lifecycle-"));
  const isolatedHome = join(base, "home");
  const current = join(base, "current");
  const fakeNode = join(base, process.platform === "win32" ? "node.exe" : "node");
  mkdirSync(isolatedHome, { recursive: true });
  writeFileSync(fakeNode, "fixture only: subprocess execution is mocked\n");
  if (process.platform !== "win32") chmodSync(fakeNode, 0o700);

  const isolatedEnv = {
    HOME: isolatedHome,
    USERPROFILE: isolatedHome,
    APPDATA: join(isolatedHome, "AppData", "Roaming"),
    LOCALAPPDATA: join(isolatedHome, "AppData", "Local"),
    ZYMAIL_HOME: join(isolatedHome, ".zymail"),
    ZYMAIL_HOME_DIR: join(isolatedHome, ".zymail"),
    PATH: "",
  };
  const previousEnv = Object.fromEntries(Object.keys(isolatedEnv).map((key) => [key, process.env[key]]));
  Object.assign(process.env, isolatedEnv);
  t.after(() => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(base, { recursive: true, force: true });
  });

  function createRelease(version) {
    const release = join(base, "versions", version);
    const product = join(release, "node_modules", "zymail");
    const bundle = join(product, "packages", "dsh-mail");
    mkdirSync(join(product, "bin"), { recursive: true });
    cpSync(join(BUNDLE_SOURCE, "..", "..", "skill"), join(product, "skill"), { recursive: true });
    writeFileSync(join(product, "package.json"), JSON.stringify({ name: "zymail", version, engines: { node: ">=0.0.0" } }));
    writeFileSync(join(product, "bin", "zy-mail.js"), "throw new Error('fixture CLI must never execute');\n");
    writeFileSync(join(product, "skill", "SKILL.md"), [
      "---",
      "name: zy-mail",
      `description: Isolated fixture ${version}`,
      "x-entry-profile: cli",
      "---",
      `# Skill from ${version}`,
      "",
    ].join("\n"));
    cpSync(BUNDLE_SOURCE, bundle, { recursive: true });
    const manifestPath = join(bundle, "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.version = version;
    manifest.dependencies.zymail = version;
    writeFileSync(manifestPath, JSON.stringify(manifest));
    return { release, product, bundle };
  }

  function activate(release) {
    const stage = `${current}.next`;
    symlinkSync(release, stage, process.platform === "win32" ? "junction" : "dir");
    if (process.platform === "win32") rmSync(current, { recursive: true, force: true });
    renameSync(stage, current);
  }

  return {
    base,
    current,
    fakeNode,
    currentProduct: join(current, "node_modules", "zymail"),
    createRelease,
    activate,
  };
}

function host(registry, expectedVersion) {
  const disposers = [];
  const provided = new Map();
  const tools = new Map();
  const spawns = [];
  const ctx = {
    logger: { debug() {}, warn() {}, error() {} },
    skills: {
      register(definition) {
        assert.equal(registry.skill, null, "the previous host must release its skill");
        registry.skill = definition;
        const dispose = () => { if (registry.skill === definition) registry.skill = null; };
        disposers.push(dispose);
        return dispose;
      },
      async get() { return registry.skill && { ...registry.skill, provider: "runtime" }; },
      async list() { return []; },
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition);
        disposers.push(() => tools.delete(definition.name));
      },
    },
    subprocess: {
      spawn({ argv, cwd }) {
        spawns.push({ argv, cwd });
        let stdout;
        if (argv[1] === "-e") stdout = process.versions.node;
        else if (argv[2] === "--version") stdout = `zy-mail v${expectedVersion}`;
        else if (argv[2] === "webui" && argv[3] === "status") stdout = JSON.stringify({ data: { state: "stopped" } });
        else throw new Error("unexpected fixture subprocess");
        return {
          done: Promise.resolve({ exitCode: 0 }),
          collected: {
            stdout: { readFrom: () => ({ text: stdout }) },
            stderr: { readFrom: () => ({ text: "" }) },
          },
        };
      },
    },
    provide(name, value) { provided.set(name, value); },
    get() { return undefined; },
    inject() {},
  };
  return {
    ctx,
    provided,
    tools,
    spawns,
    dispose() { for (const dispose of disposers.reverse()) dispose(); },
  };
}

async function loadHost(bundle, config, registry, expectedVersion) {
  const plugin = await import(pathToFileURL(join(bundle, "src", "index.mjs")).href);
  const instance = host(registry, expectedVersion);
  plugin.apply(instance.ctx, config);
  return instance;
}

test("an old host fails closed after current switches until the new bundle and skill are loaded", async (t) => {
  const f = fixture(t);
  const old = f.createRelease(OLD_VERSION);
  const next = f.createRelease(NEW_VERSION);
  const registry = { skill: null };
  const config = { zyMailRoot: f.currentProduct, nodePath: f.fakeNode };
  f.activate(old.release);

  const oldHost = await loadHost(old.bundle, config, registry, OLD_VERSION);
  const oldSkill = registry.skill;
  assert.match(oldSkill.content, /# Skill from 7\.3\.0/u);
  const before = await oldHost.tools.get("zymail_status").execute({}, {});
  assert.equal(before.runtime.state, "ready");
  assert.equal(before.runtime.product_version, OLD_VERSION);
  oldHost.spawns.length = 0;

  f.activate(next.release);
  const stale = await oldHost.tools.get("zymail_status").execute({}, {});
  assert.equal(stale.runtime.state, "invalid");
  assert.equal(stale.runtime.code, "VERSION_MISMATCH");
  assert.equal(stale.skill.registered, true);
  assert.equal(stale.skill.in_sync, false);
  assert.deepEqual(oldHost.spawns, [], "the mismatched host must not invoke the CLI or Node");
  assert.equal(registry.skill, oldSkill);
  assert.match(registry.skill.content, /# Skill from 7\.3\.0/u);

  oldHost.dispose();
  assert.equal(registry.skill, null);
  assert.equal(realpathSync(join(f.currentProduct, "packages", "dsh-mail")), realpathSync(next.bundle));
  const newHost = await loadHost(next.bundle, config, registry, NEW_VERSION);
  assert.match(registry.skill.content, /# Skill from 7\.4\.0/u);
  const resolved = newHost.provided.get("zymail").resolveProduct();
  assert.equal(resolved.ok, true);
  assert.equal(resolved.product.version, NEW_VERSION);
  assert.equal(resolved.product.root, f.currentProduct);
  const after = await newHost.tools.get("zymail_status").execute({}, {});
  assert.equal(after.runtime.state, "ready");
  assert.equal(after.runtime.product_version, NEW_VERSION);
  assert.equal(after.skill.effective, true);
  assert.equal(after.skill.in_sync, true);
  assert.ok(newHost.spawns.some(({ argv }) => argv[2] === "--version"));
  assert.ok(newHost.spawns.every(({ cwd }) => cwd === f.currentProduct));
  assert.ok(newHost.spawns.some(({ argv }) => argv[1] === join(f.currentProduct, "bin", "zy-mail.js")));
  newHost.dispose();
});

test("a newly loaded bundle rejects a different configured product without registering a skill or invoking the CLI", async (t) => {
  const f = fixture(t);
  const old = f.createRelease(OLD_VERSION);
  const next = f.createRelease(NEW_VERSION);
  const registry = { skill: null };
  f.activate(next.release);

  const mismatched = await loadHost(old.bundle, { zyMailRoot: f.currentProduct, nodePath: f.fakeNode }, registry, OLD_VERSION);
  assert.equal(registry.skill, null);
  const resolved = mismatched.provided.get("zymail").resolveProduct();
  assert.equal(resolved.ok, false);
  assert.equal(resolved.code, "VERSION_MISMATCH");
  const status = await mismatched.tools.get("zymail_status").execute({}, {});
  assert.equal(status.runtime.code, "VERSION_MISMATCH");
  assert.deepEqual(mismatched.spawns, []);
  mismatched.dispose();
});
