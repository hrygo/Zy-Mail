import "./helpers/agent-test-env.js";

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, it } from "node:test";

import {
  AGENT_TEST_PROCESS_ROOT,
  ORIGINAL_HOST_HOME,
  createIsolatedAgentTestContext,
} from "./helpers/agent-test-env.js";
import { paths } from "../src/paths.js";

describe("T00: agent-test-env pre-import sandbox isolation", () => {
  const contexts = [];

  afterEach(async () => {
    while (contexts.length > 0) {
      const ctx = contexts.pop();
      await ctx.cleanup();
    }
  });

  it("redirects all 7 path env vars and strips provider API keys before src/paths.js loads", () => {
    for (const key of [
      "ZYMAIL_HOME",
      "HOME",
      "USERPROFILE",
      "XDG_CONFIG_HOME",
      "XDG_DATA_HOME",
      "APPDATA",
      "LOCALAPPDATA",
    ]) {
      assert.ok(process.env[key], `${key} must be populated`);
      assert.ok(
        resolve(process.env[key]).startsWith(resolve(AGENT_TEST_PROCESS_ROOT)),
        `${key} must reside inside AGENT_TEST_PROCESS_ROOT`,
      );
    }

    assert.equal("OPENAI_API_KEY" in process.env, false);
    assert.equal("ANTHROPIC_API_KEY" in process.env, false);

    assert.ok(
      resolve(paths.home).startsWith(resolve(AGENT_TEST_PROCESS_ROOT)),
      "paths.home must be frozen inside the isolated sandbox root",
    );
    if (ORIGINAL_HOST_HOME) {
      assert.notEqual(resolve(paths.home), resolve(ORIGINAL_HOST_HOME, ".zymail"));
      assert.equal(resolve(paths.home).startsWith(resolve(ORIGINAL_HOST_HOME, ".zymail")), false);
    }
  });

  it("allocates per-test isolated SQLite DB, attachmentRoot, and env, and cleans up immediately", async () => {
    const ctxA = createIsolatedAgentTestContext();
    const ctxB = createIsolatedAgentTestContext();
    contexts.push(ctxA, ctxB);

    assert.notEqual(ctxA.zymailHome, ctxB.zymailHome);
    assert.notEqual(ctxA.attachmentRoot, ctxB.attachmentRoot);
    assert.equal(existsSync(ctxA.zymailHome), true);
    assert.equal(existsSync(ctxA.attachmentRoot), true);
    assert.equal(existsSync(ctxA.dbPath), true);

    const row = ctxA.db.prepare("SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table'").get();
    assert.ok(Number(row.cnt) >= 51, "initialized schema must have baseline tables");

    assert.equal(ctxA.env.ZYMAIL_HOME, ctxA.zymailHome);
    assert.equal("OPENAI_API_KEY" in ctxA.env, false);
    assert.equal("ANTHROPIC_API_KEY" in ctxA.env, false);

    const removedRoot = ctxA.caseRoot;
    await ctxA.cleanup();
    assert.equal(existsSync(removedRoot), false, "cleanup() must delete per-test directory immediately");
  });
});
