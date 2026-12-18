import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { config, reloadConfig } from "../src/config.js";
import { paths } from "../src/paths.js";
import {
  configureFromObject,
  initConfigFromTemplate,
  updateConfigKeys,
} from "../src/setup/config-writer.js";

function withTempConfigHome(run) {
  const tempHome = mkdtempSync(join(tmpdir(), "zymail-config-writer-"));
  const originalHome = paths.home;
  const originalConfig = paths.config;
  try {
    paths.home = tempHome;
    paths.config = join(tempHome, "config.toml");
    run(tempHome);
  } finally {
    paths.home = originalHome;
    paths.config = originalConfig;
    reloadConfig();
    rmSync(tempHome, { recursive: true, force: true });
  }
}

const EXISTING_CONFIG = [
  "# Zy-Mail personal configuration",
  "# hand-written header note",
  "",
  "[user]",
  'name = ""                      # P0 classify + Agent prompt',
  'email = ""',
  'feishu_open_id = ""',
  "",
  "[custom]",
  'keep_me = "yes" # trailing keep',
  "",
  "[watched]",
  "senders = []                   # optional",
  "keywords = []",
  "",
].join("\n");

test("identity completion on an existing config preserves custom sections, header and trailing comments", () => {
  withTempConfigHome(() => {
    writeFileSync(paths.config, EXISTING_CONFIG, "utf-8");

    configureFromObject({ name: "赵六", email: "zhao@example.com" });

    const content = readFileSync(paths.config, "utf-8");
    assert.ok(content.includes("# Zy-Mail personal configuration"), "header comment line 1");
    assert.ok(content.includes("# hand-written header note"), "header comment line 2");
    assert.ok(content.includes("[custom]\nkeep_me = \"yes\" # trailing keep"), "unknown section verbatim");
    assert.ok(
      content.includes('name = "赵六"                      # P0 classify + Agent prompt'),
      "modified key keeps its inline comment",
    );
    assert.ok(content.includes("senders = []                   # optional"), "unmodified key comment verbatim");
    assert.ok(content.includes('feishu_open_id = ""'), "untouched key preserved");

    reloadConfig();
    assert.equal(config.user.name, "赵六");
    assert.equal(config.user.email, "zhao@example.com");
    assert.equal(config._raw.custom.keep_me, "yes");
  });
});

test("onboarding routes identity completion through the section-aware updater", () => {
  const source = readFileSync(new URL("../src/onboard/index.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /initConfigFromTemplate/, "onboarding must never rebuild an existing config from the template");
  assert.match(source, /configureFromObject\(identity\)/, "identity must go through the section-aware updater");
});

test("initConfigFromTemplate is creation-only and fails closed when the config exists", () => {
  withTempConfigHome(() => {
    writeFileSync(paths.config, EXISTING_CONFIG, "utf-8");

    assert.throws(
      () => initConfigFromTemplate({ name: "Override", email: "override@example.com" }),
      /creation-only/i,
    );
    assert.equal(readFileSync(paths.config, "utf-8"), EXISTING_CONFIG, "existing config untouched");
    assert.equal(existsSync(`${paths.config}.bak`), false, "no backup churn on refusal");
  });

  withTempConfigHome(() => {
    const written = initConfigFromTemplate({ name: "Fresh", email: "fresh@example.com" });
    assert.equal(written, paths.config);
    reloadConfig();
    assert.equal(config.user.name, "Fresh");
    assert.equal(config.user.email, "fresh@example.com");
  });
});

test("duplicate sections fail closed and leave the original file recoverable", () => {
  const duplicateSections = [
    "[user]",
    'name = "First"',
    'email = "first@example.com"',
    "",
    "[user]",
    'name = "Second"',
    'email = "second@example.com"',
    "",
  ].join("\n");

  withTempConfigHome(() => {
    writeFileSync(paths.config, duplicateSections, "utf-8");

    assert.throws(
      () => configureFromObject({ name: "Third" }),
      /duplicate section \[user\] at lines 1 and 5/,
    );
    assert.equal(readFileSync(paths.config, "utf-8"), duplicateSections, "ambiguous config not overwritten");
    assert.equal(existsSync(`${paths.config}.bak`), false, "no backup created before validation passes");
  });
});

test("duplicate keys fail closed with their line locations", () => {
  const duplicateKeys = [
    "[user]",
    'name = "One"',
    'name = "Two"',
    'email = "a@example.com"',
    "",
  ].join("\n");

  withTempConfigHome(() => {
    writeFileSync(paths.config, duplicateKeys, "utf-8");

    assert.throws(
      () => configureFromObject({ email: "c@example.com" }),
      /duplicate key "name" in \[user\] at lines 2 and 3/,
    );
    assert.equal(readFileSync(paths.config, "utf-8"), duplicateKeys);
  });
});

test("updateConfigKeys is section-aware, comment-preserving, and fails closed on unknown keys", () => {
  withTempConfigHome(() => {
    writeFileSync(paths.config, EXISTING_CONFIG, "utf-8");

    assert.throws(
      () => updateConfigKeys({ mystery_key: "x" }),
      /cannot safely locate key "mystery_key"/,
    );
    assert.equal(readFileSync(paths.config, "utf-8"), EXISTING_CONFIG, "refusal happens before any write");

    updateConfigKeys({ name: "Updated Name" });
    const content = readFileSync(paths.config, "utf-8");
    assert.ok(content.includes('name = "Updated Name"                      # P0 classify + Agent prompt'));
    assert.ok(content.includes("[custom]\nkeep_me = \"yes\" # trailing keep"));
    assert.equal(existsSync(`${paths.config}.bak`), true, "backup kept on successful update");
  });
});

const MULTILINE_CONFIG = [
  "# Zy-Mail personal configuration",
  "",
  "[user]",
  'name = "Old"                      # identity note',
  'email = "old@example.invalid"',
  'feishu_open_id = ""',
  "",
  "[watched]",
  "senders = [",
  '  "a@example.invalid",',
  "]",
  "keywords = [",
  '  "invoice",',
  '  "urgent",   # trailing note',
  "]",
  "",
  "[custom]",
  'keep_me = "yes" # trailing keep',
  "",
].join("\n");

test("multiline senders update replaces the whole array span and leaves valid TOML", () => {
  withTempConfigHome(() => {
    writeFileSync(paths.config, MULTILINE_CONFIG, "utf-8");

    configureFromObject({ name: "New", email: "new@example.invalid", watched_senders: ["b@example.invalid"] });

    const content = readFileSync(paths.config, "utf-8");
    assert.ok(content.includes('senders = ["b@example.invalid"]'), "new value rendered single-line");
    assert.ok(!content.includes("a@example.invalid"), "old element removed, not orphaned");
    assert.ok(!content.includes("  ],"), "no dangling bracket inside the array body");
    // the untouched multiline keywords array keeps its own closing bracket intact
    assert.ok(content.includes("keywords = [\n"), "untouched multiline array preserved");
    assert.ok(content.includes('  "invoice",'), "untouched multiline elements preserved");
    assert.ok(content.includes('name = "New"                      # identity note'), "inline comment preserved");
    assert.ok(content.includes("# Zy-Mail personal configuration"), "header preserved");
    assert.ok(content.includes("[custom]\nkeep_me = \"yes\" # trailing keep"), "unknown section verbatim");
    assert.ok(content.includes('feishu_open_id = ""'), "untouched key preserved");

    reloadConfig();
    assert.deepEqual(config.watched.senders, ["b@example.invalid"]);
    assert.deepEqual(config._raw.watched.keywords, ["invoice", "urgent"]);
    assert.equal(config.user.name, "New");
    assert.equal(config._raw.custom.keep_me, "yes");
  });
});

test("multiline keywords update replaces the whole array span and leaves valid TOML", () => {
  withTempConfigHome(() => {
    writeFileSync(paths.config, MULTILINE_CONFIG, "utf-8");

    configureFromObject({ watched_keywords: ["billing"] });

    const content = readFileSync(paths.config, "utf-8");
    assert.ok(content.includes('keywords = ["billing"]'), "new value rendered single-line");
    assert.ok(!content.includes('"invoice"'), "old element removed, not orphaned");
    assert.ok(!content.includes('"urgent"'), "old element removed, not orphaned");
    assert.ok(!content.includes("# trailing note"), "element comment goes with the consumed span");
    assert.ok(content.includes("senders = [\n"), "untouched multiline array preserved");
    assert.ok(content.includes('  "a@example.invalid",'), "untouched multiline elements preserved");

    reloadConfig();
    assert.deepEqual(config.watched.keywords, ["billing"]);
    assert.deepEqual(config._raw.watched.senders, ["a@example.invalid"]);
  });
});

test("dangling multiline array content fails closed instead of being rewritten", () => {
  const orphaned = [
    "[watched]",
    'senders = ["b@example.invalid"]',
    '  "a@example.invalid",',
    "]",
    "",
  ].join("\n");

  withTempConfigHome(() => {
    writeFileSync(paths.config, orphaned, "utf-8");

    assert.throws(
      () => configureFromObject({ name: "Guard", email: "guard@example.invalid" }),
      /ambiguous TOML/i,
    );
    assert.equal(readFileSync(paths.config, "utf-8"), orphaned, "corrupt config not overwritten");
  });
});

test("prototype keys are rejected instead of writing a bogus [undefined] section", () => {
  withTempConfigHome(() => {
    writeFileSync(paths.config, EXISTING_CONFIG, "utf-8");

    assert.throws(
      () => configureFromObject({ constructor: "x" }),
      /Unsupported configuration field: constructor/,
    );
    assert.throws(
      () => configureFromObject(JSON.parse('{"__proto__":"x"}')),
      /Unsupported configuration field: __proto__/,
    );
    assert.throws(
      () => configureFromObject({ toString: "x" }),
      /Unsupported configuration field: toString/,
    );
    assert.throws(
      () => updateConfigKeys({ constructor: "x" }),
      /cannot safely locate key "constructor"/,
    );
    assert.equal(readFileSync(paths.config, "utf-8"), EXISTING_CONFIG, "refusal happens before any write");
    assert.ok(!readFileSync(paths.config, "utf-8").includes("[undefined]"));
  });
});

test("updateConfigKeys fails closed when the config does not exist", () => {
  withTempConfigHome(() => {
    assert.equal(existsSync(paths.config), false, "precondition: no config yet");

    assert.throws(
      () => updateConfigKeys({ name: "Ghost" }),
      /requires an existing config/i,
    );
    assert.equal(existsSync(paths.config), false, "updateConfigKeys must not create a config");
    assert.equal(existsSync(`${paths.config}.bak`), false, "no backup churn on refusal");
  });
});

test("values with quotes, backslashes and non-ASCII round-trip without residual escaping", () => {
  withTempConfigHome(() => {
    const trickyName = '赵 "测试" C:\\path\\张三';
    configureFromObject({ name: trickyName, email: "special@example.com" });

    const content = readFileSync(paths.config, "utf-8");
    assert.ok(
      content.includes('name = "赵 \\"测试\\" C:\\\\path\\\\张三"'),
      "value is stored TOML/JSON-escaped exactly once",
    );

    reloadConfig();
    assert.equal(config.user.name, trickyName, "no residual escaping on readback");

    configureFromObject({
      watched_senders: ['"Alice"', "D:\\备份\\mail", "李四"],
      obsidian_vault_path: "C:\\Vaults\\我的 vault",
    });
    reloadConfig();
    assert.deepEqual(config.watched.senders, ['"Alice"', "D:\\备份\\mail", "李四"]);
    assert.equal(config.obsidian.vaultPath, "C:\\Vaults\\我的 vault");

    configureFromObject({ name: 'Second "quote" 名字' });
    reloadConfig();
    assert.equal(config.user.name, 'Second "quote" 名字', "re-update does not double-escape");
  });
});
