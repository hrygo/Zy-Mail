import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";

import { credentialProvider, serviceProvider } from "../src/platform/index.js";
import { probeCredentials as probeDarwin } from "../src/platform/credentials/darwin.js";
import { probeCredentials as probeLinux } from "../src/platform/credentials/linux.js";
import { probeCredentials as probeWindows } from "../src/platform/credentials/win32.js";
import { detectSkillHosts, SUPPORTED_SKILL_HOSTS } from "../src/platform/skills/hosts.js";

test("credential and service providers expose platform-neutral contracts", () => {
  assert.equal(typeof credentialProvider("darwin").getPassword, "function");
  assert.equal(typeof credentialProvider("linux").setPassword, "function");
  assert.equal(typeof credentialProvider("win32").deletePassword, "function");
  assert.equal(credentialProvider("plan9"), null);
  assert.equal(typeof serviceProvider("darwin").installUserService, "function");
  assert.equal(serviceProvider("plan9"), null);
});

test("credential probes use executable arrays and return bounded diagnostics", () => {
  for (const probe of [probeDarwin, probeLinux, probeWindows]) {
    const result = probe({ exec: (command, args) => {
      assert.equal(typeof command, "string");
      assert.ok(Array.isArray(args));
      return "";
    } });
    assert.equal(result.ok, true);
    assert.equal(typeof result.manager, "string");
  }
});

test("skill host discovery ignores unknown or absent parent directories", () => {
  const home = join("fixture-root", "skill-hosts");
  const existing = new Set([join(home, ".agents"), join(home, ".hermes")]);
  const hosts = detectSkillHosts({ home, exists: (path) => existing.has(path) });
  assert.deepEqual(hosts.map((host) => host.id), ["agents", "hermes"]);
  assert.equal(hosts.some((host) => host.id === "unknown"), false);
});

/**
 * The cross-host contract, pinned.
 *
 * Every host is assumed to load skills from `<home>/<dir>/skills/<name>`. That
 * assumption is what makes one installer serve five hosts, and it is also the
 * thing that fails silently: install into a directory the host never reads and
 * the installer still reports success while the skill simply never loads.
 *
 * The existing discovery test pins two hosts by hand (`.agents`, `.hermes`) and
 * never mentions the other three, so adding or removing a host — or moving one
 * off the shared layout — would not have failed anything. `openclaw` appeared
 * nowhere in the test directory at all, only in the Windows release script.
 */
test("every supported host is discovered, and every one uses the same layout", () => {
  const home = join("fixture-root", "skill-hosts");
  const expected = [
    ["agents", ".agents"],
    ["codex", ".codex"],
    ["claude", ".claude"],
    ["hermes", ".hermes"],
    ["openclaw", ".openclaw"],
    ["workbuddy", ".workbuddy"],
    ["codebuddy", ".codebuddy"],
    ["antigravity", join(".gemini", "antigravity")],
    ["opencode", join(".config", "opencode")],
    // DSH keeps its own Skill root and always takes the MCP profile; the shared
    // layout is the same, the entry is not.
    ["dsh", ".dsh"],
  ];
  assert.deepEqual(SUPPORTED_SKILL_HOSTS, expected.map(([id]) => id));

  // All parents present: all must be found, each on the shared layout.
  const all = detectSkillHosts({ home, env: {}, platform: "darwin", exists: () => true });
  assert.deepEqual(all.map((host) => host.id), expected.map(([id]) => id));
  for (const [id, directory] of expected) {
    const host = all.find((entry) => entry.id === id);
    assert.equal(host.parent, join(home, directory), `${id} parent`);
    assert.equal(host.path, join(home, directory, "skills", "zy-mail"), `${id} layout`);
  }

  // A host whose parent is absent is skipped rather than created, so a machine
  // without a given agent never gets a directory it will never read.
  const one = detectSkillHosts({ home, exists: (path) => path === join(home, ".openclaw") });
  assert.deepEqual(one.map((host) => host.id), ["openclaw"]);

  // The three core hosts are always offered; the other two are opt-in by
  // presence, because nothing on the machine suggests those agents are installed.
  const core = detectSkillHosts({ home, exists: () => false, includeCoreDefaults: true });
  assert.deepEqual(core.map((host) => host.id), ["agents", "codex", "claude"]);
});
