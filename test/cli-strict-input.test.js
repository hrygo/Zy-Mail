import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";

const CLI = join(process.cwd(), "bin", "zy-mail.js");

function seedHome(count = 35) {
  const home = mkdtempSync(join(tmpdir(), "zymail-strict-cli-"));
  mkdirSync(join(home, "data"), { recursive: true });
  const db = createDatabase(join(home, "data", "mail.db"));
  initSchema(db);
  for (let index = 1; index <= count; index += 1) {
    db.prepare(
      "INSERT INTO emails(message_id, subject, from_addr, date) VALUES (?, ?, ?, ?)",
    ).run(
      `strict-${index}@example.com`,
      `Synthetic ${index}`,
      "synthetic@example.com",
      "2026-09-29T00:00:00+08:00",
    );
  }
  db.close();
  return home;
}

function runCli(home, args) {
  const result = spawnSync(process.execPath, [CLI, ...args, "--agent-json"], {
    cwd: process.cwd(),
    env: { ...process.env, ZYMAIL_HOME: home, NO_COLOR: "1" },
    encoding: "utf8",
  });
  return { result, envelope: JSON.parse(result.stdout) };
}

function payloadOf(envelope) {
  return envelope?.data || {};
}

test("chat-confirmed knowledge rejects malformed authority and batches before database access", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-chat-strict-"));
  const command = {request_id:"req_chat_strict_0001",scope_id:"personal",action:"create",title:"规则",
    claim:"规则内容",kind:"rule",sensitivity:"normal",
    document:{schema_version:1,blocks:[{id:"bk_1",kind:"paragraph",text:"规则内容",citation_ids:[]}]},
    citations:[],capture_context:{mode:"explicit_agent"}};
  const cases = [
    {commands:[]},
    {commands:[command, {...command,request_id:"req_chat_strict_0002"}]},
    {commands:[{...command,capture_context:{mode:"human"}}]},
    {commands:[{...command,capture_context:{mode:"explicit_agent",maintenance_grant_ref:"fake"}}]},
    {commands:[command],authorization_ref:"fake"},
  ];
  try {
    for (const value of cases) {
      const input=join(home,"input.json");
      writeFileSync(input,JSON.stringify(value));
      const {envelope}=runCli(home,["knowledge","write-confirmed","--input",input]);
      assert.equal(envelope.status,"failed",JSON.stringify(value));
      assert.equal(envelope.side_effects.local_write,false);
      assert.equal(envelope.side_effects.remote_write,false);
      assert.equal(existsSync(join(home,"data","mail.db")),false);
    }
  } finally {
    rmSync(home,{recursive:true,force:true});
  }
});

test("query search rejects unknown options instead of silently ignoring them", () => {
  const home = seedHome();
  try {
    const { result, envelope } = runCli(home, ["query", "search", "--bogus-option", "audit"]);
    assert.equal(result.status, 1);
    assert.equal(envelope.status, "failed");
    assert.equal(payloadOf(envelope).error, "INVALID_ARGUMENT");
    assert.match(payloadOf(envelope).message, /unknown option --bogus-option/);
    assert.equal(payloadOf(envelope).retryable, false);
    assert.equal(envelope.retryable, false);
    assert.equal(envelope.side_effects.local_write, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("query search rejects out-of-range, non-numeric and invalid enum limits", () => {
  const home = seedHome();
  const cases = [
    [["--limit", "-1"], /--limit must be >= 1/],
    [["--limit", "0"], /--limit must be >= 1/],
    [["--limit", "101"], /--limit must be <= 100/],
    [["--limit", "abc"], /--limit must be an integer/],
    [["--level", "P3"], /--level must be one of P0, P1, P2/],
    [["--direction", "sideways"], /--direction must be one of inbound, outbound/],
    [["--since", "2026-02-30"], /--since is not a real calendar date/],
  ];
  try {
    for (const [args, pattern] of cases) {
      const { result, envelope } = runCli(home, ["query", "search", ...args]);
      assert.equal(result.status, 1, `expected failure for ${args.join(" ")}`);
      assert.equal(envelope.status, "failed");
      assert.equal(payloadOf(envelope).error, "INVALID_ARGUMENT");
      assert.match(payloadOf(envelope).message, pattern);
      assert.equal(envelope.retryable, false);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("query search still returns bounded results for valid input", () => {
  const home = seedHome();
  try {
    const defaults = runCli(home, ["query", "search"]);
    assert.equal(defaults.result.status, 0);
    assert.equal(defaults.envelope.status, "ready");
    assert.equal(payloadOf(defaults.envelope).count, 30);

    const bounded = runCli(home, ["query", "search", "--limit", "5"]);
    assert.equal(payloadOf(bounded.envelope).count, 5);

    const boundary = runCli(home, ["query", "search", "--limit", "100"]);
    assert.equal(payloadOf(boundary.envelope).count, 35);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("query selector commands require a positive id and report missing mail", () => {
  const home = seedHome();
  try {
    const missingId = runCli(home, ["query", "show"]);
    assert.equal(missingId.result.status, 1);
    assert.equal(payloadOf(missingId.envelope).error, "INVALID_ARGUMENT");

    const notFound = runCli(home, ["query", "show", "999999999"]);
    assert.equal(notFound.result.status, 1);
    assert.match(String(payloadOf(notFound.envelope).error), /not found/i);

    const badId = runCli(home, ["query", "thread", "abc"]);
    assert.equal(badId.result.status, 1);
    assert.equal(payloadOf(badId.envelope).error, "INVALID_ARGUMENT");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a mistyped flag costs no database work and stays non-retryable", () => {
  const home = seedHome();
  try {
    const { envelope } = runCli(home, ["query", "search", "--limti", "5"]);
    assert.equal(envelope.code, "INVALID_ARGUMENT");
    assert.equal(envelope.retryable, false);
    assert.equal(envelope.side_effects.local_write, false);
    assert.equal(envelope.side_effects.remote_read, false);
    assert.equal(envelope.side_effects.remote_write, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});


test("an unknown query subcommand claims no effects and names the valid ones", () => {
  const home = seedHome();
  try {
    const { result, envelope } = runCli(home, ["query", "serach"]);
    assert.equal(result.status, 1);
    assert.equal(envelope.status, "failed");
    assert.equal(envelope.code, "UNKNOWN_SUBCOMMAND");
    // The wrapper used to describe this case with `query`'s possible effects,
    // which claimed a remote read and a local write for a command that never
    // opened the database. A receipt that reports writes that did not happen
    // is what makes an agent go and verify storage instead of fixing its typo.
    assert.deepEqual(
      Object.entries(envelope.side_effects).filter(([, value]) => value === true),
      [],
    );
    assert.ok(envelope.data.available.includes("search"));
    assert.equal(envelope.data.subcommand, "serach");
    assert.equal(envelope.next_action.code, "CHOOSE_SUBCOMMAND");
    assert.equal(envelope.next_action.command, "zy-mail help query --agent-json");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("search says whether the page it returned is the whole answer", () => {
  const home = seedHome(35);
  try {
    const truncated = runCli(home, ["query", "search", "--limit", "5"]).envelope.data;
    assert.equal(truncated.count, 5);
    assert.equal(truncated.has_more, true);
    // No cursor unless the caller asked to page: the token is the paging cost.
    assert.equal(Object.hasOwn(truncated, "next_cursor"), false);

    const complete = runCli(home, ["query", "search", "--limit", "100"]).envelope.data;
    assert.equal(complete.count, 35);
    assert.equal(complete.has_more, false);

    // An exact count in the same round trip, instead of a probe page whose
    // `count` is the page size rather than the answer.
    const counted = runCli(home, ["query", "search", "--limit", "5", "--total"]).envelope.data;
    assert.equal(counted.count, 5);
    assert.equal(counted.total, 35);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("knowledge projection rejects malformed or duplicate entry flags before database access", () => {
  const home=mkdtempSync(join(tmpdir(),"zymail-projection-strict-"));
  try {
    for (const args of [["--entry","bad/id"],["--entry","kn_fixture","--entry","kn_other"],["--entry","kn_fixture","--bogus"]]) {
      const {envelope}=runCli(home,["knowledge","projection",...args]);
      assert.equal(envelope.status,"failed");
      assert.equal(envelope.side_effects.local_write,false);
      assert.equal(existsSync(join(home,"data","mail.db")),false);
    }
  } finally { rmSync(home,{recursive:true,force:true}); }
});

test("daily analysis paging rejects invalid requests before database access", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-analysis-read-strict-"));
  const valid = { run_id: "daily-fixture", report_date: "2026-08-27" };
  const cases = [
    { run_id: "daily-fixture" },
    { ...valid, report_date: "2026-02-30" },
    { ...valid, max_bytes: 511 },
    { ...valid, max_bytes: 65537 },
    { ...valid, section: "body" },
    { ...valid, unexpected: true },
  ];
  try {
    const path = join(home, "request.json");
    for (const input of cases) {
      writeFileSync(path, JSON.stringify(input));
      const { envelope } = runCli(home, ["pipeline", "analysis-read", "--input", path]);
      assert.equal(envelope.status, "failed");
      assert.equal(envelope.code, "INVALID_ARGUMENT");
      assert.equal(envelope.side_effects.local_read, false);
      assert.equal(envelope.side_effects.local_write, false);
      assert.equal(existsSync(join(home, "data", "mail.db")), false);
    }
    writeFileSync(path, JSON.stringify(valid));
    const duplicate = runCli(home, ["pipeline", "analysis-read", "--input", path, "--input", path]).envelope;
    assert.equal(duplicate.status, "failed");
    assert.equal(duplicate.side_effects.local_read, false);
    assert.equal(existsSync(join(home, "data", "mail.db")), false);
    for (const raw of [
      '{"run_id":"r","run_id":"other","report_date":"2026-08-27"}',
      '{"run_id":"r","report_date":"2026-08-27","report\\u005fdate":"2026-08-26"}',
      '{"run_id":',
    ]) {
      writeFileSync(path, raw);
      const envelope = runCli(home, ["pipeline", "analysis-read", "--input", path]).envelope;
      assert.equal(envelope.code, "INVALID_ARGUMENT");
      assert.equal(envelope.side_effects.local_read, false);
      assert.equal(envelope.side_effects.local_write, false);
      assert.equal(existsSync(join(home, "data", "mail.db")), false);
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("daily semantic submission rejects invalid or duplicate fields before database access", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-semantic-submit-strict-"));
  try {
    const path = join(home, "request.json");
    const semantic = { summary: "synthetic", connections: [], actions: [], knowledge_proposals: [],
      context_fingerprint: "fixture", messages: [] };
    for (const raw of [
      JSON.stringify({ run_id: "daily-fixture", semantic: { ...semantic, run_id: "other" } }),
      '{"run_id":"daily-fixture","run_id":"other","semantic":' + JSON.stringify(semantic) + '}',
    ]) {
      writeFileSync(path, raw);
      const { envelope } = runCli(home, ["pipeline", "analysis-submit", "--input", path]);
      assert.equal(envelope.code, "INVALID_ARGUMENT");
      assert.equal(envelope.side_effects.local_write, false);
      assert.equal(existsSync(join(home, "data", "mail.db")), false);
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("query and doctor reject duplicate or conflicting options before reading data", (t) => {
  const empty = mkdtempSync(join(tmpdir(), "zymail-invalid-before-read-"));
  const populated = seedHome(2);
  t.after(() => {
    rmSync(empty, { recursive: true, force: true });
    rmSync(populated, { recursive: true, force: true });
  });
  const queries = [
    ["search", "--has-attachment", "--has-attachment=false"],
    ["search", "--fields", "nonexistent"],
    ["threads", "--fields", "nonexistent"],
    ["show", "1", "--id", "2"],
    ["thread", "1", "--id", "1"],
    ["related", "1", "--id", "2"],
    ["contacts", "--name", "One", "--remote", "--remote=false"],
    ["stats", "--agent-json"],
  ];
  const doctors = [
    ["--misspelled"],
    ["--online", "--online=false"],
    ["--setup-status", "--online"],
    ["--agent-json"],
    ["unexpected"],
  ];
  for (const home of [empty, populated]) {
    for (const [command, examples, code] of [
      ["query", queries, "INVALID_ARGUMENT"],
      ["doctor", doctors, "INPUT_INVALID"],
    ]) {
      for (const args of examples) {
        const { result, envelope } = runCli(home, [command, ...args]);
        assert.equal(result.status, 1, args.join(" "));
        assert.equal(envelope.code, code, args.join(" "));
        assert.deepEqual(Object.values(envelope.side_effects).filter(Boolean), []);
      }
    }
  }
  assert.equal(existsSync(join(empty, "data", "mail.db")), false);
});
