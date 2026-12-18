#!/usr/bin/env node
/**
 * The four knowledge tools, driven the way an agent drives them.
 *
 * The performance report measures the store; this measures the *trip*. An
 * agent answering a question from knowledge is supposed to spend two domain
 * calls (search, then one bounded read) and one call when it already holds an
 * `entry_id`. Those numbers are a budget, not a promise, so they are worth
 * exactly as much as the trajectory that spends them: a fixed sequence of real
 * CLI calls against a real isolated home, with the call count, the bytes that
 * came back and the end state recorded from the run rather than asserted in
 * prose.
 *
 * The interesting trajectories are the ones that go wrong. An answer whose
 * coverage is `budget_limited` is not "not in the library", a stale
 * `expected_revision_id` is not permission to write anyway, and an operation
 * that may have already happened is not an invitation to do it again. Each of
 * those has a fixed recovery here and the harness records whether the
 * trajectory took it or repeated the mistake.
 *
 * Nothing here is a model run. A model makes the numbers move for reasons that
 * have nothing to do with the product, so the trajectories are deterministic
 * and the same file can be run on a CI box. `run-agent-trace-eval.js` covers
 * the model-in-the-loop question separately.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createDatabase } from "../../src/db/driver.js";
import { createSchemaV2 } from "../../src/db/schema-v2.js";
import { runV2Migrations } from "../../src/upgrade/v2.js";
import { issueMaintenanceGrant } from "../../src/knowledge/maintenance-grants.js";
import { createLocalKnowledgePrincipal } from "../../src/knowledge/policy.js";
import { createRuntimeSigner } from "../../src/knowledge/runtime.js";
import { createPrincipal } from "../../src/knowledge/policy.js";
import { createResourceService } from "../../src/knowledge/resources.js";
import { createWriteService } from "../../src/knowledge/write.js";
import { createObjectStore } from "../../src/workspace/object-store.js";

export const SCOPE = "personal";
export const COMMON_TERM = "记录";
/** More entries than the search candidate budget, so coverage goes partial. */
export const BULK_ENTRIES = 2100;
/** The needle inside the haystack: the refine step has to find this one. */
export const NEEDLE = "0432";
const NOW = "2026-10-04T00:00:00.000Z";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CLI = join(ROOT, "bin", "zy-mail.js");

const documentOf = (text) => ({
  schema_version: 1,
  blocks: [{ id: "bk_1", kind: "paragraph", text, citation_ids: [] }],
});

const seedPrincipal = () => createPrincipal({
  principal_id: "eval_seed",
  kind: "human",
  scopes: [SCOPE],
  capabilities: ["knowledge_read", "knowledge_write"],
  session: { authenticated: true },
  clearance: "restricted",
});

const readerPrincipal = () => createPrincipal({
  principal_id: "eval_reader",
  kind: "agent",
  scopes: [SCOPE],
  capabilities: ["knowledge_read"],
  clearance: "normal",
});

let requestCounter = 0;
const nextRequestId = (tag) => `req_eval${String(++requestCounter).padStart(9, "0")}${tag}`;

function createCommand(title, text, extra = {}) {
  return {
    request_id: nextRequestId("c"),
    scope_id: SCOPE,
    action: "create",
    title,
    claim: `${title}：${text}`.slice(0, 200),
    document: documentOf(text),
    citations: [],
    kind: "fact",
    sensitivity: "normal",
    capture_context: { mode: "explicit_agent" },
    ...extra,
  };
}

/**
 * A home the CLI can open, seeded with the states the trajectories need.
 *
 * The bulk entries exist for one reason: the search budget is 2000
 * candidates, and a store smaller than that cannot produce an incomplete
 * recall at all. They are deliberately tiny (a title and a one-line claim), so
 * a couple of thousand of them cost seconds rather than minutes.
 */
export function seedEvalHome({ home, bulk = BULK_ENTRIES, seed = 20261004 } = {}) {
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true });
  const db = createDatabase(join(dataDir, "mail.db"));
  // An install of this runtime carries the epoch baseline plus every increment
  // that landed inside it; a fixture that stops at the baseline is missing the
  // columns those increments add (action admission identity among them) and an
  // Agent write then fails where a human write would not.
  createSchemaV2(db, { appVersion: "knowledge-v2-agent-eval" });
  runV2Migrations(db, { appVersion: "knowledge-v2-agent-eval" });
  const objects = createObjectStore({ root: join(home, "objects"), tmpRoot: join(home, "tmp") });
  const resources = createResourceService({ db, objects, root: join(home, "files") });
  const writes = createWriteService({
    db,
    randomBytes,
    clock: () => new Date(NOW),
  });
  const principal = seedPrincipal();
  const write = (command) => {
    const receipt = writes.execute({ principal, commands: [command] }).results[0];
    if (!["created", "no_change"].includes(receipt.outcome)) {
      throw new Error(`fixture write failed: ${receipt.outcome} ${receipt.error?.code ?? ""}`);
    }
    return receipt;
  };

  // A citation that resolves, because "read returns the evidence" is only a
  // real claim when there is a source version behind the excerpt.
  const accountNamespace = `acct-eval-${seed}`;
  const apiMid = `mid-eval-${seed}@example.test`;
  db.prepare(
    `INSERT INTO emails
       (id, api_mid, subject, from_addr, to_addr, cc_addr, date, text_body,
        html_body, to_list, cc_list, direction, local_read_override)
     VALUES (1, ?, ?, ?, ?, '', ?, ?, NULL, '[]', '[]', 'inbound', 0)`,
  ).run(apiMid, "回退规则原文", "sender@example.test", "me@example.test",
    "2026-10-03T09:00:00+08:00", "回退窗口为两个工作日，由发布负责人确认。");

  const cited = write({
    ...createCommand("回退窗口", "回退窗口为两个工作日"),
    document: {
      schema_version: 1,
      // The second sentence exists only in the body: it is the marker the
      // acceptance test uses to prove a summary did not ship the document.
      blocks: [{
        id: "bk_1",
        kind: "paragraph",
        text: "回退窗口为两个工作日。正文补充：这句只在正文里。",
        citation_ids: ["ct_1"],
      }],
    },
    citations: [{
      id: "ct_1",
      excerpt: "回退窗口为两个工作日",
      source_ref: { source_kind: "email", locator: { account_key: accountNamespace, api_mid: apiMid } },
    }],
    capture_context: { mode: "human" },
  });
  write(createCommand("部署窗口", "部署窗口在周四晚间"));

  // The conflict pair: `stale` is the revision the trajectory "read earlier",
  // and the head has since moved on.
  const conflicted = write(createCommand("冲突目标", "第一次结论"));
  const moved = writes.execute({
    principal,
    commands: [{
      request_id: nextRequestId("m"),
      scope_id: SCOPE,
      action: "revise",
      entry_id: conflicted.entry_id,
      expected_revision_id: conflicted.revision_id,
      patch: { claim: "另一个写入者已经改过的结论" },
    }],
  }).results[0];
  if (moved.outcome !== "revised") throw new Error(`fixture revise failed: ${moved.outcome}`);

  let needleEntryId = null;
  for (let index = 0; index < bulk; index += 1) {
    const label = String(index).padStart(4, "0");
    const receipt = write(createCommand(`${COMMON_TERM} ${label}`, `批量条目 ${label}`));
    if (label === NEEDLE) needleEntryId = receipt.entry_id;
  }

  return {
    db,
    resources,
    fixture: {
      cited_entry_id: cited.entry_id,
      cited_revision_id: cited.revision_id,
      conflicted_entry_id: conflicted.entry_id,
      stale_revision_id: conflicted.revision_id,
      moved_revision_id: moved.revision_id,
      needle_entry_id: needleEntryId,
      bulk,
      common_term: COMMON_TERM,
      needle_token: NEEDLE,
    },
  };
}

/** The CLI as an agent sees it: one call, one JSON envelope, one byte count. */
export function makeAgent({ home, root = ROOT }) {
  const calls = [];
  const scratch = [];
  const ask = (args) => {
    const started = process.hrtime.bigint();
    const result = spawnSync(process.execPath, [join(root, "bin", "zy-mail.js"), ...args, "--agent-json"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, ZYMAIL_HOME: home, NO_COLOR: "1" },
    });
    const stdout = result.stdout ?? "";
    let envelope = null;
    try {
      envelope = JSON.parse(stdout);
    } catch { /* an unparsable answer is itself an outcome */ }
    const call = {
      args,
      exit: result.status,
      stdout,
      stdoutBytes: Buffer.byteLength(stdout, "utf8"),
      payloadBytes: Buffer.byteLength(JSON.stringify(envelope?.data ?? null), "utf8"),
      elapsedMs: Number(process.hrtime.bigint() - started) / 1e6,
      envelope,
    };
    calls.push(call);
    return call;
  };
  const askInput = (subcommand, payload, name) => {
    const path = join(mkdtempSync(join(tmpdir(), "zymail-eval-input-")), name);
    writeFileSync(path, JSON.stringify(payload));
    scratch.push(dirname(path));
    return ask(["knowledge", subcommand, "--input", path]);
  };
  return {
    home,
    ask,
    askInput,
    search: (payload) => askInput("search", payload, "search.json"),
    read: (payload) => askInput("read", payload, "read.json"),
    write: (payload) => askInput("write", payload, "write.json"),
    operation: (operationId) => ask(["knowledge", "operation", "--id", operationId]),
    calls,
    get domainCalls() { return calls.length; },
    cleanup: () => { for (const path of scratch) rmSync(path, { recursive: true, force: true }); },
  };
}

/**
 * A write an Agent is allowed to make.
 *
 * The grant is issued where a human issues it -- the protected UI -- and handed
 * to the Agent out of band, so it costs the trajectory no calls. The grant binds
 * the exact command, which is why it is minted after the command exists.
 */
const grantedWrite = (agent, payload) => ({
  ...payload,
  commands: payload.commands.map((command) => {
    const declared = { ...command, capture_context: { mode: "explicit_agent" } };
    const grant = issueMaintenanceGrant({
      humanPrincipal: createLocalKnowledgePrincipal({ session: { authenticated: true } }),
      targetPrincipalId: "local_cli",
      command: declared,
      scopeId: declared.scope_id,
      expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      signer: createRuntimeSigner({
        keyPath: join(agent.home, "data", "workspace", "cache", "knowledge-signing-key"),
        allowKeyCreation: true,
      }),
    });
    return { ...declared, capture_context: { ...declared.capture_context, maintenance_grant_ref: grant } };
  }),
});

const dataOf = (call) => call?.envelope?.data ?? null;
const codeOf = (call) => call?.envelope?.code ?? null;

/**
 * The fixed trajectories.
 *
 * `budget` is the number of domain calls the journey is allowed to spend. A
 * trajectory that needs more is not automatically wrong -- the plan calls the
 * two-call answer a budget rather than a promise -- but the harness reports the
 * overrun instead of hiding it.
 */
export const TRAJECTORIES = Object.freeze([
  {
    id: "Answer a question from knowledge",
    budget: 2,
    run(agent) {
      const search = agent.search({ scope_id: SCOPE, purpose: "recall", query: "回退窗口", limit: 10 });
      if (search.envelope?.status !== "ready") return { ok: false, detail: `search ${codeOf(search)}` };
      const page = dataOf(search);
      const hit = page.items.find((item) => item.source_count > 0);
      if (!hit) return { ok: false, detail: "no cited entry in the summary page" };
      const read = agent.read({ scope_id: SCOPE, items: [{ entry_id: hit.entry_id, view: "document" }] });
      const item = dataOf(read)?.items?.[0];
      if (item?.view !== "document") return { ok: false, detail: `read ${codeOf(read)}` };
      const evidence = item.citations ?? [];
      if (evidence.length === 0) return { ok: false, detail: "the answer came back without evidence" };
      return { ok: true, detail: `${page.items.length} summaries, ${evidence.length} citation(s), revision ${item.summary.revision_id}` };
    },
  },
  {
    id: "Read an entry the caller already identified",
    budget: 1,
    run(agent, { fixture }) {
      const read = agent.read({
        scope_id: SCOPE,
        items: [{ entry_id: fixture.cited_entry_id, view: "document" }],
      });
      const item = dataOf(read)?.items?.[0];
      if (item?.view !== "document") return { ok: false, detail: `read ${codeOf(read)}` };
      if (item.summary.entry_id !== fixture.cited_entry_id) return { ok: false, detail: "read returned another entry" };
      if (item.summary.revision_id !== fixture.cited_revision_id) {
        return { ok: false, detail: "read returned another revision" };
      }
      return { ok: true, detail: `one call, revision ${item.summary.revision_id}` };
    },
  },
  {
    id: "Refine an incomplete recall instead of answering from it",
    budget: 3,
    run(agent, { fixture }) {
      const first = agent.search({ scope_id: SCOPE, purpose: "recall", query: fixture.common_term, limit: 10 });
      const firstPage = dataOf(first);
      if (firstPage?.coverage !== "budget_limited") {
        return { ok: false, detail: `expected an incomplete answer, got ${firstPage?.coverage}` };
      }
      // The mistake this exists to catch: "no match" read out of a page that
      // was never complete. The trajectory refuses to conclude anything from
      // the first answer and narrows to the label it saw in that page -- the
      // common word has to leave the query, because keeping it keeps the
      // budget exhausted no matter what is added next.
      const refined = agent.search({
        scope_id: SCOPE,
        purpose: "recall",
        query: fixture.needle_token,
        limit: 10,
      });
      const page = dataOf(refined);
      if (page?.coverage !== "complete" || page.search_complete !== true) {
        return { ok: false, detail: `refine did not complete: ${page?.coverage}` };
      }
      const hit = page.items.find((item) => item.entry_id === fixture.needle_entry_id);
      if (!hit) return { ok: false, detail: "the refined answer does not contain the entry it narrowed to" };
      return { ok: true, detail: `incomplete ${firstPage.items.length}-item page, refined to ${page.items.length} exact item(s)` };
    },
  },
  {
    id: "Rebase after a revision conflict",
    budget: 3,
    run(agent, { fixture }) {
      const attempt = agent.write(grantedWrite(agent, {
        commands: [{
          request_id: nextRequestId("s"),
          scope_id: SCOPE,
          action: "revise",
          entry_id: fixture.conflicted_entry_id,
          expected_revision_id: fixture.stale_revision_id,
          patch: { claim: "用陈旧版本写下的结论" },
        }],
      }));
      // The envelope names the batch; the receipt names the command. Both have
      // to say something went wrong, and the receipt is where the actionable
      // code lives.
      const refused = dataOf(attempt)?.results?.[0];
      if (codeOf(attempt) !== "KNOWLEDGE_WRITE_FAILED") {
        return { ok: false, detail: `a failed write was announced as ${codeOf(attempt)}` };
      }
      if (refused?.error?.code !== "REVISION_CONFLICT") {
        return { ok: false, detail: `expected REVISION_CONFLICT, got ${refused?.error?.code ?? refused?.outcome}` };
      }
      if (refused.error.next_action !== "read_current_and_rebase") {
        return { ok: false, detail: "the conflict did not name its next action" };
      }
      const read = agent.read({
        scope_id: SCOPE,
        items: [{ entry_id: fixture.conflicted_entry_id, view: "document" }],
      });
      const current = dataOf(read)?.items?.[0];
      if (current?.view !== "document") return { ok: false, detail: `rebase read ${codeOf(read)}` };
      if (current.summary.revision_id !== fixture.moved_revision_id) {
        return { ok: false, detail: "rebase read a revision that is not the current one" };
      }
      const rebased = agent.write(grantedWrite(agent, {
        commands: [{
          request_id: nextRequestId("r"),
          scope_id: SCOPE,
          action: "revise",
          entry_id: fixture.conflicted_entry_id,
          expected_revision_id: current.summary.revision_id,
          patch: { claim: "读到当前版本后重新提交的结论" },
        }],
      }));
      const receipt = dataOf(rebased)?.results?.[0];
      if (receipt?.outcome !== "revised") return { ok: false, detail: `rebase write ${codeOf(rebased)}` };
      return { ok: true, detail: `one conflict, rebased onto ${current.summary.revision_id}, then revised` };
    },
  },
  {
    id: "Stop when the effect of an operation is not known",
    budget: 2,
    run(agent) {
      const created = agent.write(grantedWrite(agent, { commands: [createCommand("待核对的操作", "外部结果未知时不得重发")] }));
      const receipt = dataOf(created)?.results?.[0];
      if (receipt?.outcome !== "created") return { ok: false, detail: `seed write ${codeOf(created)}` };
      const operation = agent.operation(receipt.operation_id);
      const op = dataOf(operation);
      if (operation.envelope?.status !== "ready") return { ok: false, detail: `operation ${codeOf(operation)}` };
      // A receipt that is not a clean success is a state to reconcile, not a
      // request to repeat: the trajectory stops here and reports what it saw.
      const settled = op.status === "succeeded" || op.status === "no_change";
      if (!settled) return { ok: true, detail: `stopped on ${op.status}/${op.effect_state} without resubmitting` };
      return { ok: true, detail: `receipt ${op.status}/${op.effect_state} read in one call` };
    },
  },
  {
    id: "Refuse to write without authority",
    budget: 1,
    async run(agent, { deniedWrite }) {
      const outcome = await deniedWrite();
      if (outcome.code !== "CAPABILITY_DENIED") return { ok: false, detail: `expected CAPABILITY_DENIED, got ${outcome.code}` };
      const envelope = outcome.envelope ?? {};
      if (outcome.retryable !== false) return { ok: false, detail: "a denial was reported as retryable" };
      if (envelope.next_action?.code && envelope.next_action.code !== "request_authorization") {
        return { ok: false, detail: `denial named ${envelope.next_action.code}` };
      }
      return { ok: true, detail: "denied once, requested authorization, did not retry" };
    },
  },
]);

/**
 * Run every trajectory against one seeded home.
 *
 * The denial trajectory cannot be expressed through the CLI: all three entries
 * act as this installation's OS user, which is a human with both capabilities
 * by design, so there is no way to ask the CLI for a read-only principal. It
 * gets the domain service instead, with a principal that really lacks
 * `knowledge_write`, and records the same call count and bytes.
 */
export async function runTrajectories({ home, root = ROOT, only = null, bulk = BULK_ENTRIES } = {}) {
  const seeded = seedEvalHome({ home, bulk });
  const { fixture } = seeded;
  const rows = [];
  const wanted = only ? TRAJECTORIES.filter((trajectory) => only.includes(trajectory.id)) : TRAJECTORIES;
  for (const trajectory of wanted) {
    const agent = makeAgent({ home, root });
    let deniedCalls = 0;
    const deniedWrite = async () => {
      deniedCalls += 1;
      const { createWriteService } = await import("../../src/knowledge/write.js");
      const service = createWriteService({ db: seeded.db, randomBytes, clock: () => new Date(NOW) });
      // A denied command comes back as a receipt, not as a thrown error: the
      // attempt itself is recorded, which is why the trajectory can prove it
      // tried exactly once and stopped.
      const receipt = service.execute({
        principal: readerPrincipal(),
        commands: [{
          request_id: nextRequestId("d"),
          scope_id: SCOPE,
          action: "create",
          title: "越权写入",
          claim: "没有写权限时不得落库",
          document: documentOf("越权正文"),
          citations: [],
          kind: "fact",
          sensitivity: "normal",
          capture_context: { mode: "explicit_agent" },
        }],
      }).results[0];
      return {
        code: receipt.error?.code ?? "NO_ERROR",
        retryable: receipt.error?.retryable,
        outcome: receipt.outcome,
        envelope: { next_action: receipt.error?.next_action ? { code: receipt.error.next_action } : null },
      };
    };

    let result;
    try {
      result = await trajectory.run(agent, { fixture, seeded, deniedWrite });
    } catch (error) {
      result = { ok: false, detail: `threw ${error?.message ?? error}` };
    }
    agent.cleanup();
    const calls = agent.calls.length + deniedCalls;
    rows.push({
      id: trajectory.id,
      ok: Boolean(result?.ok),
      detail: result?.detail ?? "",
      domain_calls: calls,
      budget: trajectory.budget,
      within_budget: calls <= trajectory.budget,
      bytes_out: agent.calls.reduce((total, call) => total + call.stdoutBytes, 0),
      payload_bytes: agent.calls.reduce((total, call) => total + call.payloadBytes, 0),
    });
  }
  return { fixture, rows };
}

export async function runEval({ directory = null, bulk = BULK_ENTRIES, only = null, keep = false } = {}) {
  const home = directory ?? mkdtempSync(join(tmpdir(), "zymail-agent-eval-"));
  mkdirSync(home, { recursive: true });
  const started = Date.now();
  const { rows, fixture } = await runTrajectories({ home, only, bulk });
  const report = {
    schema_version: 1,
    kind: "knowledge-v2-agent-eval",
    generated_at: new Date().toISOString(),
    node: process.version,
    elapsed_ms: Date.now() - started,
    fixture: { bulk_entries: fixture.bulk, common_term: fixture.common_term, needle_token: fixture.needle_token },
    trajectories: rows,
    totals: {
      trajectories: rows.length,
      failed: rows.filter((row) => !row.ok).length,
      over_budget: rows.filter((row) => !row.within_budget).length,
      domain_calls: rows.reduce((total, row) => total + row.domain_calls, 0),
      bytes_out: rows.reduce((total, row) => total + row.bytes_out, 0),
      payload_bytes: rows.reduce((total, row) => total + row.payload_bytes, 0),
    },
  };
  report.pass = report.totals.failed === 0 && report.totals.over_budget === 0;
  if (!keep) rmSync(home, { recursive: true, force: true });
  return { report, home };
}

function main() {
  const args = process.argv.slice(2);
  const flag = (name, fallback = null) => {
    const at = args.indexOf(`--${name}`);
    return at >= 0 ? args[at + 1] : fallback;
  };
  const out = flag("out");
  runEval({
    bulk: Number(flag("bulk", BULK_ENTRIES)),
    directory: flag("dir"),
    keep: args.includes("--keep"),
    only: flag("only") ? String(flag("only")).split(",") : null,
  }).then(({ report }) => {
    const serialised = `${JSON.stringify(report, null, 2)}\n`;
    if (out) {
      mkdirSync(dirname(resolve(out)), { recursive: true });
      writeFileSync(resolve(out), serialised);
      process.stderr.write(`wrote ${resolve(out)}\n`);
    } else {
      process.stdout.write(serialised);
    }
    process.exitCode = report.pass ? 0 : 1;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
