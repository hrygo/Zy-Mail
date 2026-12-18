import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { config, reloadConfig } from "../src/config.js";
import { paths } from "../src/paths.js";
import { CONFIGURE_SCHEMA, configureFromObject } from "../src/setup/config-writer.js";

test("configuration written during the process becomes visible after reload", () => {
  const tempHome = mkdtempSync(join(tmpdir(), "zymail-configure-"));
  const originalHome = paths.home;
  const originalConfig = paths.config;
  const originalProfile = paths.profileCurrent;

  try {
    paths.home = tempHome;
    paths.config = join(tempHome, "config.toml");
    // `webmail.url` is product-fixed and is read from the profile document,
    // not from config.toml. Redirection only covers paths.home and paths.config,
    // so without this the assertions below measure whatever profile the
    // machine running the tests happens to have installed.
    paths.profileCurrent = join(tempHome, "policies", "product-profile.json");
    configureFromObject({
      name: "Test User",
      email: "test.user@example.com",
    });
    reloadConfig();

    assert.equal(config.user.name, "Test User");
    assert.equal(config.user.email, "test.user@example.com");
    assert.equal(config.webmail.url, "https://mail.example.invalid/");
  } finally {
    paths.home = originalHome;
    paths.config = originalConfig;
    paths.profileCurrent = originalProfile;
    reloadConfig();
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test("legacy product-fixed settings remain preserved but cannot change runtime", () => {
  const tempHome = mkdtempSync(join(tmpdir(), "zymail-fixed-profile-"));
  const originalHome = paths.home;
  const originalConfig = paths.config;
  const originalProfile = paths.profileCurrent;

  try {
    paths.home = tempHome;
    paths.config = join(tempHome, "config.toml");
    paths.profileCurrent = join(tempHome, "policies", "product-profile.json");
    writeFileSync(paths.config, [
      "[user]",
      'name = "Legacy User"',
      'email = "legacy.user@example.com"',
      "",
      "[webmail]",
      'url = "https://untrusted.example.com/"',
      "",
      "[credentials]",
      'service = "legacy-service"',
      'account = "legacy-account"',
      "",
      "[automation]",
      'provider = "legacy-agent"',
      'patrol_schedule_id = "patrol-1"',
      'daily_schedule_id = "daily-1"',
      'verified_at = "2026-08-26T12:00:00+08:00"',
      "",
    ].join("\n"), "utf8");
    reloadConfig();

    assert.equal(config.webmail.url, "https://mail.example.invalid/");
    assert.equal(config.webmail.base, "https://mail.example.invalid/coremail");
    assert.equal(config.credentials.service, "zymail-public");
    assert.equal(config.credentials.account, "legacy-account");
    assert.equal(config.automation.enabled, true);
    assert.match(readFileSync(paths.config, "utf8"), /untrusted\.example\.com/);
  } finally {
    paths.home = originalHome;
    paths.config = originalConfig;
    paths.profileCurrent = originalProfile;
    reloadConfig();
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test("configureFromObject rejects secret and unknown fields", () => {
  assert.throws(
    () => configureFromObject({ name: "T", email: "t@example.com", password: "secret" }),
    /unsupported configuration field: password/i,
  );
  assert.throws(
    () => configureFromObject({ name: "T", email: "t@example.com", arbitrary: "value" }),
    /unsupported configuration field: arbitrary/i,
  );
  assert.throws(
    () => configureFromObject({ name: "T", email: "t@example.com", webmail_url: "https://mail.example.com" }),
    /unsupported configuration field: webmail_url/i,
  );
  assert.throws(
    () => configureFromObject({ name: "T", email: "t@example.com", feishu_cli: "lark-cli" }),
    /unsupported configuration field: feishu_cli/i,
  );
});

test("configureFromObject validates identity", () => {
  assert.throws(() => configureFromObject({ name: "", email: "bad" }), /name is required/i);
  assert.throws(() => configureFromObject({ name: "T", email: "bad" }), /valid email/i);
  assert.throws(() => configureFromObject({ name: "x".repeat(201), email: "t@example.com" }), /name is too long/i);
});

test("every public configuration field declares one owner", () => {
  assert.deepEqual(new Set(Object.values(CONFIGURE_SCHEMA).map((field) => field.owner)), new Set(["user", "agent_receipt"]));
  assert.equal(CONFIGURE_SCHEMA.obsidian_email_dir.owner, "user");
  assert.equal(CONFIGURE_SCHEMA.automation_enabled.owner, "user");
  assert.equal(CONFIGURE_SCHEMA.automation_verified_at.owner, "agent_receipt");
});

test("configureFromObject atomically updates every non-secret enhancement field", () => {
  const tempHome = mkdtempSync(join(tmpdir(), "zymail-enhancements-"));
  const originalHome = paths.home;
  const originalConfig = paths.config;
  const vaultPath = join(tempHome, "vault");

  try {
    paths.home = tempHome;
    paths.config = join(tempHome, "config.toml");
    configureFromObject({
      name: "Enhancement User",
      email: "enhancement.user@example.com",
    });
    writeFileSync(paths.config, `${readFileSync(paths.config, "utf8")}\n# preserve-this-comment\n`, "utf8");

    configureFromObject({
      watched_senders: ["Alice", "alice@example.com"],
      watched_keywords: ["预算", "架构"],
      obsidian_vault_path: vaultPath,
      obsidian_email_dir: "3-Resources/邮件",
      feishu_open_id: "ou_example",
      feishu_mode: "user",
      feishu_chat_id: "",
      automation_enabled: true,
      automation_provider: "codex",
      automation_patrol_id: "patrol-1",
      automation_daily_id: "daily-1",
      automation_verified_at: "2026-08-26T12:00:00+08:00",
    });
    reloadConfig();

    assert.equal(config.user.name, "Enhancement User");
    assert.equal(config.user.email, "enhancement.user@example.com");
    assert.deepEqual(config.watched.senders, ["Alice", "alice@example.com"]);
    assert.deepEqual(config.watched.keywords, ["预算", "架构"]);
    assert.equal(config.obsidian.vaultPath, vaultPath);
    assert.equal(config.obsidian.emailDir, join(vaultPath, "3-Resources/邮件"));
    assert.equal(config.feishu.userId, "ou_example");
    assert.equal(config.feishu.as, "user");
    assert.equal(config.automation.enabled, true);
    assert.equal(config.automation.provider, "codex");
    assert.equal(config.automation.patrolScheduleId, "patrol-1");
    assert.equal(config.automation.dailyScheduleId, "daily-1");
    assert.equal(config.automation.verifiedAt, "2026-08-26T12:00:00+08:00");
    assert.match(readFileSync(paths.config, "utf8"), /preserve-this-comment/);
    assert.equal(existsSync(`${paths.config}.bak`), true);
  } finally {
    paths.home = originalHome;
    paths.config = originalConfig;
    reloadConfig();
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test("configuration round-trips escaped Windows paths", () => {
  const tempHome = mkdtempSync(join(tmpdir(), "zymail-windows-config-"));
  const originalHome = paths.home;
  const originalConfig = paths.config;
  const windowsVaultPath = "C:\\Users\\RUNNER~1\\AppData\\Local\\ZyMail\\vault";

  try {
    paths.home = tempHome;
    paths.config = join(tempHome, "config.toml");
    configureFromObject({
      name: "Windows User",
      email: "windows.user@example.com",
    });
    configureFromObject({ obsidian_vault_path: windowsVaultPath });
    reloadConfig();

    assert.equal(config.obsidian.vaultPath, windowsVaultPath);
  } finally {
    paths.home = originalHome;
    paths.config = originalConfig;
    reloadConfig();
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test("configureFromObject validates enhancement shapes and safe path boundaries", () => {
  assert.throws(() => configureFromObject({ watched_senders: "Alice" }), /array/i);
  assert.throws(() => configureFromObject({ watched_keywords: ["x".repeat(201)] }), /too long/i);
  assert.throws(() => configureFromObject({ watched_senders: Array(101).fill("x") }), /too many/i);
  assert.throws(() => configureFromObject({ obsidian_vault_path: "bad\u0000path" }), /control/i);
  assert.throws(() => configureFromObject({ obsidian_email_dir: "../outside" }), /relative path/i);
  assert.throws(() => configureFromObject({ feishu_mode: "admin" }), /user or bot/i);
  assert.throws(() => configureFromObject({ automation_enabled: "yes" }), /boolean/i);
  assert.throws(() => configureFromObject({ automation_verified_at: "yesterday" }), /ISO/i);
  assert.throws(() => configureFromObject({ token: "secret" }), /unsupported configuration field: token/i);
});

test("a new enhancement-only configuration still requires identity", () => {
  const tempHome = mkdtempSync(join(tmpdir(), "zymail-enhancement-identity-"));
  const originalHome = paths.home;
  const originalConfig = paths.config;
  try {
    paths.home = tempHome;
    paths.config = join(tempHome, "config.toml");
    assert.throws(
      () => configureFromObject({ watched_senders: "Alice" }),
      /array/i,
      "field diagnostics must remain specific before the missing-identity check",
    );
    assert.throws(
      () => configureFromObject({ watched_keywords: ["架构"] }),
      /name and email are required/i,
    );
  } finally {
    paths.home = originalHome;
    paths.config = originalConfig;
    reloadConfig();
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test("fresh and untouched legacy template classification rules remain disabled", () => {
  const tempHome = mkdtempSync(join(tmpdir(), "zymail-template-watched-"));
  const originalHome = paths.home;
  const originalConfig = paths.config;
  try {
    paths.home = tempHome;
    paths.config = join(tempHome, "config.toml");
    configureFromObject({ name: "Template User", email: "template@example.com" });
    reloadConfig();
    assert.deepEqual(config.watched, { senders: [], keywords: [] });

    writeFileSync(paths.config, `${readFileSync(paths.config, "utf8")}\n# user-added-rule\n`, "utf8");
    reloadConfig();
    assert.deepEqual(config.watched, { senders: [], keywords: [] });
  } finally {
    paths.home = originalHome;
    paths.config = originalConfig;
    reloadConfig();
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test("zy-mail configure reads non-secret configuration from stdin JSON", () => {
  const tempHome = mkdtempSync(join(tmpdir(), "zymail-configure-cli-"));
  try {
    const result = spawnSync(process.execPath, ["bin/zy-mail.js", "configure", "--stdin-json"], {
      cwd: new URL("..", import.meta.url),
      env: { ...process.env, ZYMAIL_HOME: tempHome },
      input: JSON.stringify({
        name: "CLI User",
        email: "cli.user@example.com",
      }),
      encoding: "utf8",
    });

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { status: "configured" });
    const configPath = join(tempHome, "config.toml");
    assert.equal(existsSync(configPath), true);
    const content = readFileSync(configPath, "utf8");
    assert.match(content, /email = "cli\.user@example\.com"/);
  } finally {
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test("the shipped automation receipt configures a plan through the public CLI", (t) => {
  const tempHome = mkdtempSync(join(tmpdir(), "zymail-configure-automation-"));
  t.after(() => rmSync(tempHome, { recursive: true, force: true }));
  const reference = readFileSync(new URL("../skill/references/automation-handoff.md", import.meta.url), "utf8");
  const input = reference.match(/```json\s+([\s\S]+?)\s+```/u)?.[1];
  assert.ok(input);
  writeFileSync(join(tempHome, "config.toml"), '[identity]\nname = "CLI User"\nemail = "cli.user@example.test"\n');
  const result = spawnSync(process.execPath, ["bin/zy-mail.js", "configure", "--stdin-json", "--agent-json"], {
    cwd: new URL("..", import.meta.url),
    env: { ...process.env, ZYMAIL_HOME: tempHome },
    input,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const receipt = JSON.parse(result.stdout);
  assert.equal(receipt.code, "CONFIGURED");
  assert.equal(receipt.side_effects.local_write, true);
  assert.equal(receipt.side_effects.remote_write, false);
  assert.equal(receipt.side_effects.external_notification, false);
  const content = readFileSync(join(tempHome, "config.toml"), "utf8");
  assert.match(content, /\[automation\]/u);
  assert.match(content, /^daily_schedule_id = "daily-plan-example"$/mu);
});

test("zy-mail configure rejects oversized stdin before parsing", () => {
  const result = spawnSync(process.execPath, ["bin/zy-mail.js", "configure", "--stdin-json"], {
    cwd: new URL("..", import.meta.url),
    input: JSON.stringify({ name: "x".repeat(70_000), email: "t@example.com" }),
    encoding: "utf8",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /too large/i);
});
