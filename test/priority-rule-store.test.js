import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

import { createDatabase } from "../src/db/driver.js";
import { paths } from "../src/paths.js";
import { createPriorityRuleStore } from "../src/services/priority-rule-store.js";

const execFileAsync = promisify(execFile);
const FIRST_NOW = "2026-08-31T09:00:00.000+08:00";
const SECOND_NOW = "2026-08-31T09:05:00.000+08:00";

function makeRule(overrides = {}) {
  return {
    id: "rule-user-1",
    enabled: true,
    type: "sender",
    pattern: "finance@example.test",
    match: "exact",
    level: "P0",
    source: "user",
    ...overrides,
  };
}

function makeStoreContext({ senders = [], keywords = [], idFactory, fsOps } = {}) {
  const root = mkdtempSync(join(tmpdir(), "zymail-priority-rules-"));
  const filePath = join(root, "priority-rules.json");
  const configValue = { watched: { senders, keywords } };
  let tick = 0;
  const store = createPriorityRuleStore({
    pathsValue: { priorityRules: filePath },
    configValue,
    filePath,
    clock: () => FIRST_NOW,
    fsOps,
    idFactory: idFactory || (() => `generated-${++tick}`),
  });
  return {
    root,
    filePath,
    backupPath: `${filePath}.bak`,
    configValue,
    store,
  };
}

function cleanup(root) {
  rmSync(root, { recursive: true, force: true });
}

function siblingTempNames(root) {
  return readdirSync(root).filter((name) =>
    name.includes(".tmp-") || name.includes(".swap-") || name.includes(".backup-"));
}

test("paths.priorityRules points to the data priority-rules.json file", () => {
  assert.equal(paths.priorityRules, resolve(paths.home, "data", "priority-rules.json"));
});

test("a virtual read when both snapshots are absent creates no files", (t) => {
  const context = makeStoreContext({ senders: ["legacy@example.test"] });
  t.after(() => cleanup(context.root));
  assert.equal(context.store.load({ fresh: true }).rules[0].pattern, "legacy@example.test");
  assert.deepEqual(readdirSync(context.root), []);
});

test("first materialization rereads a peer's published snapshot after acquiring the lock", (t) => {
  const context = makeStoreContext({ senders: ["legacy@example.test"] });
  t.after(() => cleanup(context.root));
  let saved;
  const reader = createPriorityRuleStore({
    filePath: context.filePath,
    configValue: context.configValue,
    fsOps: {
      openSync(path, flags, mode) {
        if (!saved && path === `${context.filePath}.lock`) {
          saved = context.store.replace({ revision: 1, rules: [makeRule()] });
        }
        return openSync(path, flags, mode);
      },
    },
  });

  assert.deepEqual(reader.load({ materialize: true, fresh: true }), saved);
  assert.equal(saved.revision, 2);
  assert.deepEqual(JSON.parse(readFileSync(context.filePath, "utf8")), saved);
});

test("missing files migrate senders before keywords once and keep stable legacy ids", () => {
  const context = makeStoreContext({
    senders: ["  Alice@example.test ", "Alice@example.test", "Bob@example.test"],
    keywords: ["  Budget ", "Budget"],
  });

  try {
    const first = context.store.load({ materialize: true, strict: true });

    assert.equal(first.revision, 1);
    assert.deepEqual(first.rules.map(({ id, enabled, type, pattern, match, level, source, mode }) => ({
      id,
      enabled,
      type,
      pattern,
      match,
      level,
      source,
      mode,
    })), [
      {
        id: first.rules[0].id,
        enabled: true,
        type: "sender",
        pattern: "Alice@example.test",
        match: "contains",
        level: "P1",
        source: "legacy",
        mode: "watch",
      },
      {
        id: first.rules[1].id,
        enabled: true,
        type: "sender",
        pattern: "Bob@example.test",
        match: "contains",
        level: "P1",
        source: "legacy",
        mode: "watch",
      },
      {
        id: first.rules[2].id,
        enabled: true,
        type: "keyword",
        pattern: "Budget",
        match: "contains",
        level: "P1",
        source: "legacy",
        mode: "watch",
      },
    ]);

    const persisted = JSON.parse(readFileSync(context.filePath, "utf8"));
    assert.deepEqual(persisted, first);

    const secondConfig = {
      get watched() {
        throw new Error("watched config must not be read after materialization");
      },
    };
    const secondStore = createPriorityRuleStore({
      pathsValue: { priorityRules: context.filePath },
      configValue: secondConfig,
      filePath: context.filePath,
      clock: () => SECOND_NOW,
      idFactory: () => "must-not-be-used",
    });

    const second = secondStore.load({ materialize: true, strict: true });
    assert.deepEqual(second, first);
    assert.equal(JSON.stringify(second).includes(context.filePath), false);
  } finally {
    cleanup(context.root);
  }
});

test("replace checks the expected revision before validating or writing", () => {
  const context = makeStoreContext();

  try {
    const initial = context.store.load({ materialize: true, strict: true });
    const before = readFileSync(context.filePath, "utf8");

    assert.throws(
      () => context.store.replace({ revision: initial.revision + 1, rules: "invalid", now: SECOND_NOW }),
      (error) => error?.code === "PRIORITY_RULES_CONFLICT" && error.currentRevision === initial.revision,
    );
    assert.equal(readFileSync(context.filePath, "utf8"), before);

    const replaced = context.store.replace({
      revision: initial.revision,
      rules: [makeRule()],
      now: SECOND_NOW,
    });
    assert.equal(replaced.revision, initial.revision + 1);
    assert.deepEqual(replaced.rules, [makeRule({ mode: "fixed" })]);
    assert.equal(replaced.updated_at, SECOND_NOW);
  } finally {
    cleanup(context.root);
  }
});

test("old-client replacement preserves an omitted mode only for an existing ID at the same level", () => {
  const context = makeStoreContext();
  try {
    const peer = createPriorityRuleStore({ filePath: context.filePath, configValue: context.configValue });
    const existing = peer.replace({ revision: 1, rules: [
      makeRule({ level: "P1", mode: "fixed" }),
      makeRule({ id: "changed-level", level: "P2", mode: "fixed", pattern: "level@example.test" }),
      makeRule({ id: "explicit-mode", level: "P1", mode: "fixed", pattern: "explicit@example.test" }),
    ] });

    const replaced = context.store.replace({ revision: existing.revision, rules: [
      makeRule({ id: " rule-user-1 ", level: " p1 ", enabled: false }),
      makeRule({ id: "changed-level", level: "P1", pattern: "level@example.test" }),
      makeRule({ id: "explicit-mode", level: "P1", mode: "watch", pattern: "explicit@example.test" }),
      makeRule({ id: "new-rule", level: "P1", pattern: "new@example.test" }),
    ] });

    assert.deepEqual(replaced.rules.map(({ mode }) => mode), ["fixed", "watch", "watch", "watch"]);
    assert.equal(replaced.rules[0].enabled, false);
    assert.deepEqual(peer.load({ fresh: true }).rules, replaced.rules);
  } finally {
    cleanup(context.root);
  }
});

test("replace rejects a cached revision after another store saved a newer revision", () => {
  const context = makeStoreContext();
  try {
    const initial = context.store.load({ materialize: true });
    const peer = createPriorityRuleStore({ filePath: context.filePath, configValue: context.configValue });
    const saved = peer.replace({ revision: initial.revision, rules: [makeRule()] });

    assert.throws(
      () => context.store.replace({ revision: initial.revision, rules: [] }),
      (error) => error?.code === "PRIORITY_RULES_CONFLICT" && error.currentRevision === saved.revision,
    );
    assert.deepEqual(context.store.load({ fresh: true }), saved);
  } finally {
    cleanup(context.root);
  }
});

test("append merges with rules persisted by another store after the last read", () => {
  const context = makeStoreContext();
  try {
    const initial = context.store.load({ materialize: true });
    const peer = createPriorityRuleStore({ filePath: context.filePath, configValue: context.configValue });
    const saved = peer.replace({ revision: initial.revision, rules: [makeRule()] });

    const appended = context.store.append(makeRule({ id: "appended", pattern: "new@example.test", level: "P1" }));
    assert.equal(appended.revision, saved.revision + 1);
    assert.deepEqual(appended.rules, [...saved.rules, makeRule({
      id: "appended", pattern: "new@example.test", level: "P1", mode: "watch",
    })]);
    assert.deepEqual(peer.load({ fresh: true }), appended);
  } finally {
    cleanup(context.root);
  }
});

test("processes serialize replacements and a fresh reader can use the backup during a Windows swap", async (t) => {
  const context = makeStoreContext();
  const peer = createPriorityRuleStore({ filePath: context.filePath, configValue: context.configValue });
  const original = peer.load({ materialize: true });
  const continuePath = join(context.root, "continue");
  const storeUrl = new URL("../src/services/priority-rule-store.js", import.meta.url).href;
  const children = [];
  t.after(async () => {
    writeFileSync(continuePath, "");
    await Promise.allSettled(children);
    cleanup(context.root);
  });

  const workerScript = `
    import { existsSync, renameSync, writeFileSync } from "node:fs";
    const [storeUrl, filePath, revision, readyPath, continuePath, serializedRule] = process.argv.slice(1);
    const { createPriorityRuleStore } = await import(storeUrl);
    const store = createPriorityRuleStore({ filePath, configValue: {}, fsOps: continuePath ? {
      platform: "win32",
      renameSync(from, to) {
        renameSync(from, to);
        if (from !== filePath) return;
        writeFileSync(readyPath, "");
        const interval = new Int32Array(new SharedArrayBuffer(4));
        const stop = Date.now() + 5000;
        while (!existsSync(continuePath)) {
          if (Date.now() >= stop) throw new Error("test writer timed out");
          Atomics.wait(interval, 0, 0, 10);
        }
      },
    } : undefined });
    if (!continuePath) writeFileSync(readyPath, "");
    try {
      const result = store.replace({ revision: Number(revision), rules: [JSON.parse(serializedRule)] });
      console.log(JSON.stringify({ revision: result.revision }));
    } catch (error) {
      console.log(JSON.stringify({ code: error.code, currentRevision: error.currentRevision }));
    }
  `;
  function startWriter(readyPath, gatePath, rule) {
    const child = execFileAsync(process.execPath, [
      "--input-type=module", "-e", workerScript, storeUrl, context.filePath,
      String(original.revision), readyPath, gatePath, JSON.stringify(rule),
    ], { timeout: 8000 });
    children.push(child);
    void child.catch(() => {});
    return child;
  }
  async function waitFor(path) {
    const end = Date.now() + 5000;
    while (!existsSync(path) && Date.now() < end) await delay(10);
    assert.equal(existsSync(path), true, `process did not reach ${path}`);
  }

  const winnerRule = makeRule({ id: "winner", mode: "fixed", level: "P2" });
  const winnerReady = join(context.root, "winner-ready");
  const winner = startWriter(winnerReady, continuePath, winnerRule);
  await waitFor(winnerReady);
  assert.equal(existsSync(context.filePath), false);

  const duringSwap = peer.load({ materialize: true, fresh: true });
  assert.deepEqual(duringSwap, { ...original, recovered: true });
  assert.equal(existsSync(context.filePath), false);
  const probe = createDatabase(`${context.filePath}.lock`, { timeout: 0 });
  try {
    assert.throws(() => probe.exec("BEGIN IMMEDIATE"), (error) => (error.errcode & 0xff) === 5);
  } finally {
    probe.close();
  }

  const contenderReady = join(context.root, "contender-ready");
  const contender = startWriter(contenderReady, "", makeRule({ id: "contender", level: "P1" }));
  await waitFor(contenderReady);
  writeFileSync(continuePath, "");

  const revision = original.revision + 1;
  assert.deepEqual(JSON.parse((await winner).stdout), { revision });
  assert.deepEqual(JSON.parse((await contender).stdout), { code: "PRIORITY_RULES_CONFLICT", currentRevision: revision });
  assert.deepEqual(peer.load({ fresh: true }).rules, [winnerRule]);
  assert.deepEqual(JSON.parse(readFileSync(context.backupPath, "utf8")), original);
});

test("replace only permits sender contains rules that came from legacy migration", () => {
  const emptyContext = makeStoreContext();
  const legacyContext = makeStoreContext({ senders: ["legacy@example.test"] });

  try {
    const empty = emptyContext.store.load({ materialize: true, strict: true });
    assert.throws(
      () => emptyContext.store.replace({
        revision: empty.revision,
        rules: [makeRule({ match: "contains", source: "legacy" })],
        now: SECOND_NOW,
      }),
      (error) => error?.code === "PRIORITY_RULES_INVALID",
    );

    const migrated = legacyContext.store.load({ materialize: true, strict: true });
    const updated = legacyContext.store.replace({
      revision: migrated.revision,
      rules: [{ ...migrated.rules[0], level: "P0", mode: undefined }],
      now: SECOND_NOW,
    });
    assert.equal(updated.rules[0].match, "contains");
    assert.equal(updated.rules[0].source, "legacy");
    assert.equal(updated.rules[0].level, "P0");
    assert.equal(updated.rules[0].mode, "fixed");
  } finally {
    cleanup(emptyContext.root);
    cleanup(legacyContext.root);
  }
});

test("a fresh read sees external changes and interprets missing legacy modes without writing", () => {
  const context = makeStoreContext();
  try {
    const initial = context.store.load({ materialize: true, strict: true });
    const external = {
      ...initial,
      revision: initial.revision + 1,
      rules: [
        makeRule({ level: "P1" }),
        makeRule({ id: "rule-user-2", level: "P0", pattern: "other@example.test" }),
      ],
    };
    const serialized = JSON.stringify(external);
    writeFileSync(context.filePath, serialized);

    const current = context.store.load({ materialize: false, strict: true, fresh: true });
    assert.equal(current.revision, external.revision);
    assert.deepEqual(current.rules.map(({ mode }) => mode), ["watch", "fixed"]);
    assert.equal(readFileSync(context.filePath, "utf8"), serialized);
  } finally {
    cleanup(context.root);
  }
});

test("append is idempotent by normalized semantic rule and leaves watched config unchanged", () => {
  const context = makeStoreContext({ senders: ["legacy@example.test"] });

  try {
    const initial = context.store.load({ materialize: true, strict: true });
    const first = context.store.append({
      enabled: true,
      type: "keyword",
      pattern: "  Budget Review ",
      match: " CONTAINS ",
      level: "P2",
      source: "user",
    }, { now: SECOND_NOW });

    assert.equal(first.revision, initial.revision + 1);
    assert.equal(first.rules.length, 2);
    assert.equal(first.rules[1].pattern, "Budget Review");

    const duplicate = context.store.append({
      id: "another-id",
      enabled: false,
      type: "KEYWORD",
      pattern: "budget review",
      match: "contains",
      level: "P0",
      source: "user",
    }, { now: "2026-08-31T09:10:00.000+08:00" });

    assert.equal(duplicate.revision, first.revision);
    assert.equal(duplicate.rules.length, first.rules.length);
    assert.equal(duplicate.rules[1].id, first.rules[1].id);
    assert.deepEqual(context.configValue.watched, { senders: ["legacy@example.test"], keywords: [] });
  } finally {
    cleanup(context.root);
  }
});

test("append rejects a new semantic rule that reuses an existing rule id", () => {
  const context = makeStoreContext();

  try {
    const initial = context.store.load({ materialize: true, strict: true });
    const first = context.store.append(makeRule(), { now: SECOND_NOW });

    assert.throws(
      () => context.store.append(makeRule({
        id: first.rules[0].id,
        pattern: "other@example.test",
      }), { now: "2026-08-31T09:10:00.000+08:00" }),
      (error) => error?.code === "PRIORITY_RULES_INVALID",
    );
    assert.equal(context.store.load({ materialize: false, strict: true }).revision, initial.revision + 1);
  } finally {
    cleanup(context.root);
  }
});

test("replacement keeps a durable 0600 backup and removes staging files", () => {
  const context = makeStoreContext();

  try {
    const initial = context.store.load({ materialize: true, strict: true });
    const replaced = context.store.replace({
      revision: initial.revision,
      rules: [makeRule({ id: "rule-next", level: "P1" })],
      now: SECOND_NOW,
    });

    assert.equal(JSON.parse(readFileSync(context.filePath, "utf8")).revision, replaced.revision);
    assert.deepEqual(JSON.parse(readFileSync(context.backupPath, "utf8")), initial);
    assert.equal(statSync(context.filePath).mode & 0o777, 0o600);
    assert.equal(statSync(context.backupPath).mode & 0o777, 0o600);
    assert.deepEqual(siblingTempNames(context.root), []);
  } finally {
    cleanup(context.root);
  }
});

test("the durable backup remains available when replacePath uses Windows replacement semantics", () => {
  const context = makeStoreContext({ fsOps: { platform: "win32" } });

  try {
    const initial = context.store.load({ materialize: true, strict: true });
    context.store.replace({
      revision: initial.revision,
      rules: [makeRule({ id: "rule-win32" })],
      now: SECOND_NOW,
    });

    assert.deepEqual(JSON.parse(readFileSync(context.backupPath, "utf8")), initial);
    assert.deepEqual(siblingTempNames(context.root), []);
  } finally {
    cleanup(context.root);
  }
});

test("a valid backup recovers a corrupt primary without destroying the corrupt file", () => {
  const context = makeStoreContext();

  try {
    const initial = context.store.load({ materialize: true, strict: true });
    const firstRevision = context.store.replace({
      revision: initial.revision,
      rules: [makeRule()],
      now: SECOND_NOW,
    });
    context.store.replace({
      revision: firstRevision.revision,
      rules: [makeRule({ id: "rule-recovered", level: "P1" })],
      now: "2026-08-31T09:10:00.000+08:00",
    });
    const corruptPrimary = "{ definitely not valid priority rules";
    writeFileSync(context.filePath, corruptPrimary, { mode: 0o600 });

    const store = createPriorityRuleStore({
      pathsValue: { priorityRules: context.filePath },
      configValue: {
        get watched() {
          throw new Error("recovery must not read watched config");
        },
      },
      filePath: context.filePath,
      clock: () => SECOND_NOW,
      idFactory: () => "must-not-be-used",
    });
    const recovered = store.load({ materialize: true, strict: true });

    assert.equal(recovered.recovered, true);
    assert.deepEqual(recovered.rules, firstRevision.rules);
    assert.equal(readFileSync(context.filePath, "utf8"), corruptPrimary);
    assert.equal(JSON.stringify(recovered).includes(context.filePath), false);
  } finally {
    cleanup(context.root);
  }
});

test("when primary and backup are both corrupt, non-strict load degrades without writing", () => {
  const context = makeStoreContext();

  try {
    const corruptPrimary = "bad primary";
    const corruptBackup = "bad backup";
    writeFileSync(context.filePath, corruptPrimary, { mode: 0o600 });
    writeFileSync(context.backupPath, corruptBackup, { mode: 0o600 });

    const store = createPriorityRuleStore({
      pathsValue: { priorityRules: context.filePath },
      configValue: { watched: { senders: ["must-not-migrate"], keywords: [] } },
      filePath: context.filePath,
      clock: () => FIRST_NOW,
    });
    const degraded = store.load({ materialize: true, strict: false });

    assert.deepEqual(degraded.rules, []);
    assert.equal(degraded.degraded, true);
    assert.equal(readFileSync(context.filePath, "utf8"), corruptPrimary);
    assert.equal(readFileSync(context.backupPath, "utf8"), corruptBackup);
    assert.equal(JSON.stringify(degraded).includes(context.filePath), false);
    assert.deepEqual(siblingTempNames(context.root), []);

    assert.throws(() => store.load({ materialize: false, strict: true }), (error) => {
      assert.equal(error?.code, "PRIORITY_RULES_INVALID");
      assert.equal(String(error?.message).includes(context.filePath), false);
      return true;
    });
  } finally {
    cleanup(context.root);
  }
});

test("store tests never require or expose the real user data path", () => {
  const context = makeStoreContext();

  try {
    const snapshot = context.store.load({ materialize: true, strict: true });
    assert.equal(snapshot.filePath, undefined);
    assert.equal(snapshot.path, undefined);
    assert.equal(JSON.stringify(snapshot).includes("/.zymail/"), false);
    assert.equal(existsSync(join(context.root, "priority-rules.json")), true);
  } finally {
    cleanup(context.root);
  }
});
