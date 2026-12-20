import assert from "node:assert/strict";
import test from "node:test";

import {
  COMMAND_CATALOG,
  canonicalCommand,
  getCommand,
} from "../src/cli/command-catalog.js";

test("command catalog covers the public CLI and exposes stable metadata", () => {
  assert.ok(COMMAND_CATALOG.length >= 20);
  for (const command of COMMAND_CATALOG) {
    assert.match(command.name, /^[a-z][a-z0-9-]*$/);
    assert.ok(Array.isArray(command.aliases));
    assert.equal(typeof command.description, "string");
    assert.ok(Array.isArray(command.options));
    assert.ok(Array.isArray(command.sideEffectClass));
    assert.ok(command.sideEffectClass.length > 0);
    assert.equal(typeof command.supportsAgentJson, "boolean");
    assert.equal(typeof command.resultSchema, "string");
    assert.ok(Array.isArray(command.deprecatedOptions));
  }
  assert.equal(getCommand("daily").name, "daily");
  assert.equal(canonicalCommand("backfill-threads"), "backfill-threads");
  assert.equal(new Set(COMMAND_CATALOG.map(({ name }) => name)).size, COMMAND_CATALOG.length);
  assert.deepEqual(getCommand("webui").subcommands.map(({ name }) => name), ["start", "stop", "status", "uninstall", "takeover"]);
  assert.equal(getCommand("install").group, "install");
  assert.equal(getCommand("install").script, null);
  assert.deepEqual(getCommand("install").options.map(({ flag }) => flag), [
    "--payload-only",
    "--registry <url>",
    "--npm-path <path>",
    "--package <path>",
    "--integrate-path",
  ]);
  assert.equal(getCommand("install").supportsAgentJson, true);
  assert.deepEqual(getCommand("policy").subcommands.map(({ name }) => name), [
    "pack --input <dir> --output <zip>",
    "install <zip>",
    "update <zip>",
    "status",
    "rollback <version>",
  ]);
});

test("command aliases resolve to one canonical command", () => {
  assert.equal(canonicalCommand("--help"), "help");
  assert.equal(canonicalCommand("-h"), "help");
  assert.equal(canonicalCommand("--version"), "version");
  assert.equal(getCommand("version").supportsAgentJson, true);
});

test("catalog describes the read, write and maintenance boundaries agents can actually choose", () => {
  const knowledge = getCommand("knowledge");
  assert.ok(knowledge.sideEffectClass.includes("WRITE_LOCAL"));
  for (const name of ["search", "read", "operation"]) {
    assert.deepEqual(knowledge.subcommandSideEffectClass[name], ["READ_LOCAL"]);
  }
  assert.deepEqual(knowledge.subcommandSideEffectClass.write, ["READ_LOCAL", "WRITE_LOCAL"]);

  const query = getCommand("query");
  assert.deepEqual(query.subcommandSideEffectClass.delivery, ["READ_LOCAL"]);
  assert.deepEqual(query.subcommandSideEffectClass.contacts, ["READ_LOCAL"]);
  assert.deepEqual(query.flagSideEffectClass["--reconcile"], ["READ_REMOTE", "WRITE_LOCAL"]);
  assert.deepEqual(query.flagSideEffectClass["--remote"], ["READ_REMOTE"]);
  for (const name of ["daily", "init", "mechanical"]) {
    assert.deepEqual(getCommand(name).flagSideEffectClass["--fetch"], ["READ_REMOTE", "WRITE_REMOTE"]);
  }
  assert.ok(!getCommand("daily").sideEffectClass.includes("NOTIFY_EXTERNAL"));

  const backfill = getCommand("backfill-threads");
  assert.match(backfill.help, /RFC/);
  assert.doesNotMatch(backfill.help, /标题归一化/);
  assert.ok(backfill.options.some(({ flag }) => flag === "--dry-run"));
  assert.ok(backfill.options.some(({ flag }) => flag.startsWith("--backup")));
});
