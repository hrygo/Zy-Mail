import "./helpers/agent-test-env.js";

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";

import {
  AGENT_TEST_PROCESS_ROOT,
  ORIGINAL_HOST_HOME,
  createIsolatedAgentTestContext,
} from "./helpers/agent-test-env.js";
import {
  writeMockAgentLauncher,
  writeMockNodeInlineLauncher,
} from "./helpers/mock-agent-launcher.js";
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

  it("renders safe Windows .cmd launchers and rejects unsafe Windows characters / invalid env keys (R3-B13)", () => {
    const ctx = createIsolatedAgentTestContext();
    contexts.push(ctx);
    const binDir = join(ctx.caseRoot, "win-launchers");
    const fakeScript = join(ctx.caseRoot, "dir\\", "agent.mjs");
    const cmdPath = writeMockAgentLauncher(binDir, "my-agent", {
      platform: "win32",
      execPath: "C:\\Program Files\\nodejs\\node.exe",
      scriptPath: fakeScript,
      extraArgs: ["--pct", "100%PATH%", "C:\\trailing\\"],
      env: {
        GOOD_VAR: "a%b%c",
        EMPTY_SKIP: undefined,
      },
    });
    assert.equal(cmdPath.endsWith(".cmd"), true);
    const text = readFileSync(cmdPath, "utf8");
    assert.ok(text.includes("\r\n"), "Windows .cmd must use CRLF line endings");
    assert.ok(text.includes("setlocal EnableExtensions DisableDelayedExpansion"));
    assert.ok(text.includes('set "ERRORLEVEL="'));
    assert.ok(text.includes("exit /b %ERRORLEVEL%"));
    assert.ok(text.includes('set "GOOD_VAR=a%%b%%c"'), `expected % -> %% in env value, got:\n${text}`);
    assert.ok(text.includes('"100%%PATH%%"'), `expected % -> %% in arg value, got:\n${text}`);
    assert.ok(text.includes('"C:\\trailing\\\\"'), `expected doubled trailing backslash, got:\n${text}`);
    assert.equal(text.includes("EMPTY_SKIP"), false);

    // Rejects unsafe chars (", \r, \n, \0) in args and env values
    for (const badVal of ['has"quote', "has\rcr", "has\nlf", "has\0nul"]) {
      assert.throws(
        () => writeMockAgentLauncher(binDir, "bad-arg", {
          platform: "win32",
          scriptPath: fakeScript,
          extraArgs: [badVal],
        }),
        RangeError,
      );
      assert.throws(
        () => writeMockAgentLauncher(binDir, "bad-env", {
          platform: "win32",
          scriptPath: fakeScript,
          env: { OK_KEY: badVal },
        }),
        RangeError,
      );
    }

    // Rejects invalid env keys on both win32 and POSIX
    for (const badKey of ["1BAD", "BAD-KEY", "BAD KEY", "BAD=KEY", ""]) {
      assert.throws(
        () => writeMockAgentLauncher(binDir, "bad-key-win", {
          platform: "win32",
          scriptPath: fakeScript,
          env: { [badKey]: "ok" },
        }),
        RangeError,
      );
      assert.throws(
        () => writeMockAgentLauncher(binDir, "bad-key-posix", {
          platform: "darwin",
          scriptPath: fakeScript,
          env: { [badKey]: "ok" },
        }),
        RangeError,
      );
    }
  });

  it("executes POSIX launcher cleanly with args and env vars and preserves exit code (R3-B13)", () => {
    const ctx = createIsolatedAgentTestContext();
    contexts.push(ctx);
    const binDir = join(ctx.caseRoot, "posix-launchers");
    const outFile = join(ctx.caseRoot, "posix-out.json");
    const launcherPath = writeMockNodeInlineLauncher(
      binDir,
      "echo-exit",
      [
        `import { writeFileSync } from "node:fs";`,
        `writeFileSync(process.env.OUT_FILE, JSON.stringify({ args: process.argv.slice(2), envVal: process.env.TEST_VAL }), "utf8");`,
        `process.exit(Number(process.env.EXIT_CODE || 0));`,
        ``,
      ].join("\n"),
      {
        platform: "darwin",
        extraArgs: ["--fixed", "a'b"],
        env: {
          OUT_FILE: outFile,
          TEST_VAL: "hello 'world' $HOME",
          EXIT_CODE: "42",
        },
      },
    );

    const rendered = readFileSync(launcherPath, "utf8");
    assert.ok(rendered.startsWith("#!/bin/sh\n"));
    assert.ok(rendered.includes("export TEST_VAL="));
    assert.ok(rendered.includes("exec "));

    if (process.platform !== "win32") {
      const res = spawnSync(launcherPath, ["--runtime", "val 2"], {
        encoding: "utf8",
        env: ctx.env,
      });
      assert.equal(res.status, 42, `expected exit code 42, got ${res.status} (stderr=${res.stderr})`);
      const payload = JSON.parse(readFileSync(outFile, "utf8"));
      assert.deepEqual(payload.args, ["--fixed", "a'b", "--runtime", "val 2"]);
      assert.equal(payload.envVal, "hello 'world' $HOME");
    }
  });
});
