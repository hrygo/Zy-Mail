import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";

import { SIDE_EFFECT_CLASSES } from "../src/cli/agent-result.js";
import { COMMAND_CATALOG } from "../src/cli/command-catalog.js";
import { createFakeLarkCli } from "./helpers/cli-fixtures.js";

const CLI = join(process.cwd(), "bin", "zy-mail.js");

test("every catalog command declares side effects the contract can express", () => {
  for (const entry of COMMAND_CATALOG) {
    assert.ok(
      Array.isArray(entry.sideEffectClass) && entry.sideEffectClass.length > 0,
      `${entry.name} declares no side effect class; the wrapper refuses to guess once`,
    );
    for (const effectClass of entry.sideEffectClass) {
      assert.ok(SIDE_EFFECT_CLASSES[effectClass], `${entry.name}: unknown class ${effectClass}`);
    }
    for (const [subcommand, classes] of Object.entries(entry.subcommandSideEffectClass ?? {})) {
      assert.ok(
        (entry.subcommands ?? []).some((declared) => declared.name.split(" ")[0] === subcommand),
        `${entry.name}: override for undeclared subcommand ${subcommand}`,
      );
      for (const effectClass of classes) {
        assert.ok(SIDE_EFFECT_CLASSES[effectClass], `${entry.name}.${subcommand}: unknown class ${effectClass}`);
      }
    }
    for (const [flag, classes] of Object.entries(entry.flagSideEffectClass ?? {})) {
      assert.ok(
        (entry.options ?? []).some((option) => option.flag.startsWith(flag)),
        `${entry.name}: rule for undocumented flag ${flag}`,
      );
      for (const effectClass of classes) {
        assert.ok(SIDE_EFFECT_CLASSES[effectClass], `${entry.name}${flag}: unknown class ${effectClass}`);
      }
    }
  }
});

test("query reconciliation and linked todo completion declare their possible effects", () => {
  const query = COMMAND_CATALOG.find((entry) => entry.name === "query");
  const todo = COMMAND_CATALOG.find((entry) => entry.name === "todo");
  assert.ok(query.sideEffectClass.includes("READ_REMOTE"));
  assert.ok(query.sideEffectClass.includes("WRITE_LOCAL"));
  assert.deepEqual(query.subcommandSideEffectClass.delivery, ["READ_LOCAL"]);
  assert.deepEqual(query.subcommandSideEffectClass.contacts, ["READ_LOCAL"]);
  assert.deepEqual(query.flagSideEffectClass["--reconcile"], ["READ_REMOTE", "WRITE_LOCAL"]);
  assert.deepEqual(query.flagSideEffectClass["--remote"], ["READ_REMOTE"]);
  assert.deepEqual(query.subcommandSideEffectClass.search, ["READ_LOCAL"]);
  const attachment = COMMAND_CATALOG.find((entry) => entry.name === "attachment");
  assert.deepEqual(attachment.subcommandSideEffectClass.repair, ["READ_LOCAL", "READ_REMOTE", "WRITE_LOCAL"]);
  assert.ok(todo.sideEffectClass.includes("WRITE_REMOTE"));
  assert.deepEqual(todo.subcommandSideEffectClass.list, ["READ_LOCAL"]);
});

test("a read command on a missing database claims no local write", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-side-effects-"));
  try {
    for (const args of [["mail", "context", "--email", "1"], ["query", "search", "--limit", "1"], ["capabilities"]]) {
      const { stdout } = spawnSync(process.execPath, [CLI, ...args, "--agent-json"], {
        cwd: process.cwd(),
        env: { ...process.env, ZYMAIL_HOME: home, NO_COLOR: "1" },
        encoding: "utf8",
      });
      const envelope = JSON.parse(stdout);
      assert.equal(envelope.side_effects.local_write, false, args.join(" "));
      assert.equal(envelope.side_effects.remote_read, false, args.join(" "));
      assert.equal(envelope.side_effects.remote_write, false, args.join(" "));
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("sync-tasks reports a remote write when a linked task is created", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-side-effects-sync-"));
  try {
    mkdirSync(join(home, "data"), { recursive: true });
    const marker = join(home, "created");
    writeFileSync(join(home, "config.toml"), '[user]\nfeishu_open_id = "fixture"\n[feishu]\ntask_creation_enabled = true\n');
    const { fakeBin } = createFakeLarkCli(home, `
      const { writeFileSync } = require("node:fs");
      const command = process.argv.slice(2, 4).join(" ");
      if (command === "task +get-my-tasks") console.log(JSON.stringify({ ok: true, data: { items: [] } }));
      else if (command === "auth status") console.log(JSON.stringify({ identities: { user: { openId: "fixture" } } }));
      else if (command === "task +create") {
        writeFileSync(process.env.ZY_TEST_CREATE_MARKER, "created");
        console.log(JSON.stringify({ data: { guid: "fixture-guid" } }));
      } else process.exit(1);
    `);
    const seed = `
      import { createDatabase } from "./src/db/driver.js";
      import { initSchema } from "./src/db/index.js";
      import { join } from "node:path";
      const db = createDatabase(join(process.env.ZYMAIL_HOME, "data", "mail.db"));
      initSchema(db);
      db.prepare("INSERT INTO emails (message_id, subject, direction) VALUES ('<fixture@example.test>', 'fixture', 'inbound')").run();
      db.prepare("INSERT INTO action_items (email_id, description, deadline, priority, status, version, created_at, updated_at) VALUES (1, '提交测试资料', '2027-01-01', 'high', 'pending', 0, datetime('now'), datetime('now'))").run();
      db.close();
    `;
    const env = { ...process.env, HOME: home, ZYMAIL_HOME: home, npm_config_cache: join(home, "npm-cache"), PATH: `${fakeBin}${delimiter}${process.env.PATH}`, ZY_TEST_CREATE_MARKER: marker, NO_COLOR: "1" };
    const seeded = spawnSync(process.execPath, ["--input-type=module", "-e", seed], { cwd: process.cwd(), env, encoding: "utf8" });
    assert.equal(seeded.status, 0, seeded.stderr);
    const result = spawnSync(process.execPath, [CLI, "sync-tasks", "--agent-json"], { cwd: process.cwd(), env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(marker), true, "the fixture must take the remote-create path");
    assert.equal(JSON.parse(result.stdout).side_effects.remote_write, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
