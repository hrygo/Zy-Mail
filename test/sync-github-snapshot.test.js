import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { syncGitHubSnapshot } from "../scripts/sync-github-snapshot.mjs";

const remoteName = "fixture-owner/fixture-source";
const remoteUrl = `https://github.com/${remoteName}.git`;
const main = "refs/heads/main";

function git(root, env, ...args) {
  const result = spawnSync("git", args, { cwd: root, env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "zymail-github-snapshot-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const root = join(directory, "source");
  const bare = join(directory, "remote.git");
  const home = join(directory, "home");
  mkdirSync(root);
  mkdirSync(bare);
  mkdirSync(home);
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home,
    USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
    GIT_AUTHOR_NAME: "Local Author", GIT_AUTHOR_EMAIL: "local@example.invalid",
    GIT_COMMITTER_NAME: "Local Committer", GIT_COMMITTER_EMAIL: "committer@example.invalid" };
  const local = (...args) => git(root, env, ...args);
  const remote = (...args) => git(bare, env, ...args);

  local("init", "-q", "-b", "main");
  remote("init", "-q", "--bare", "-b", "main");
  local("commit", "--allow-empty", "-qm", "history before the shallow boundary");
  mkdirSync(join(root, "scripts"));
  writeFileSync(join(root, "scripts/scan-sensitive.js"), [
    'const fs = require("node:fs");',
    'const ok = !process.env.ZYMAIL_ALLOW_PUSH && !fs.readFileSync("content.txt", "utf8").includes("fixture-sensitive\\n");',
    'console.log(JSON.stringify({ ok, findings: ok ? [] : [{ rule: "fixture-sensitive" }] }));',
    'process.exitCode = ok ? 0 : 1;',
  ].join("\n"));
  writeFileSync(join(root, "content.txt"), "first tree\n");
  local("add", ".");
  local("commit", "-qm", "private history before first snapshot");
  const initialSource = local("rev-parse", "HEAD");
  const initialTree = local("rev-parse", "HEAD^{tree}");
  const initialSnapshot = local("commit-tree", initialTree, "-m", `Import audited Zy-Mail source snapshot\n\nLocal-source: ${initialSource}`);
  local("push", "--quiet", bare, `${initialSnapshot}:${main}`);
  mkdirSync(join(root, ".git", "hooks"), { recursive: true });
  writeFileSync(join(root, ".git", "hooks", "pre-push"), '#!/bin/sh\n[ "$ZYMAIL_ALLOW_PUSH" = 1 ]\n', { mode: 0o755 });
  local("remote", "add", "github", remoteUrl);
  local("tag", "private-local-tag");
  local("tag", "-a", "private-tag-on-snapshot", "-m", "This tag must not follow the snapshot", initialSnapshot);
  local("config", "push.followTags", "true");

  const state = { visibility: "private", fullName: remoteName, authorized: true, pushes: 0,
    beforePush: undefined, beforeTransport: undefined, apiCalls: 0 };
  const commitSource = (content) => {
    writeFileSync(join(root, "content.txt"), content);
    local("add", "content.txt");
    local("commit", "-qm", "private development message");
    return local("rev-parse", "HEAD");
  };
  const advanceRemote = (...args) => {
    const tip = remote("rev-parse", main);
    const tree = remote("rev-parse", `${tip}^{tree}`);
    const next = remote("commit-tree", tree, "-p", tip, "-m", "Unreviewed GitHub edit", ...args);
    remote("update-ref", main, next, tip);
    return next;
  };

  function spawn(command, args, options) {
    if (command === "gh") {
      state.apiCalls++;
      assert.equal(options.env.ZYMAIL_ALLOW_PUSH, undefined);
      assert.ok(args.includes("github.com"));
      const data = args.some((arg) => arg.endsWith("/git/ref/heads/main"))
        ? { ref: main, object: { type: "commit", sha: remote("rev-parse", main) } }
        : { id: 1234, full_name: state.fullName, visibility: state.visibility,
          private: state.visibility === "private", permissions: { push: state.authorized } };
      return { status: 0, stdout: JSON.stringify(data), stderr: "" };
    }
    const transport = command === "git" && args.some((arg) => ["ls-remote", "fetch", "push"].includes(arg));
    if (transport) {
      const isPush = args.includes("push");
      assert.ok(args.includes("credential.helper="));
      assert.ok(args.includes("credential.https://github.com.helper=!gh auth git-credential"));
      state.beforeTransport?.(args);
      assert.equal(options.env.ZYMAIL_ALLOW_PUSH, isPush ? "1" : undefined);
      if (isPush) {
        state.pushes++;
        state.beforePush?.();
      }
      assert.ok(args.some((arg) => arg === "github" || arg === remoteUrl));
      return spawnSync(command, args.map((arg) => arg === "github" || arg === remoteUrl ? bare : arg), options);
    }
    assert.equal(options.env.ZYMAIL_ALLOW_PUSH, undefined);
    return spawnSync(command, args, options);
  }

  return { local, remote, state, root, initialSource, initialTree, initialSnapshot, commitSource, advanceRemote,
    remoteHas: (oid) => spawnSync("git", ["cat-file", "-e", oid], { cwd: bare, env }).status === 0,
    makeRemoteSnapshot: (tree, source, parent) => git(bare, { ...env,
      GIT_AUTHOR_NAME: "Zy-Mail Snapshot", GIT_COMMITTER_NAME: "Zy-Mail Snapshot",
      GIT_AUTHOR_EMAIL: "snapshot@example.invalid", GIT_COMMITTER_EMAIL: "snapshot@example.invalid" },
    "commit-tree", tree, "-p", parent, "-m", `Sync audited Zy-Mail source snapshot\n\nLocal-source: ${source}`),
    sync: (mode = "dry-run", extraEnv = {}) => syncGitHubSnapshot({ root, env: { ...env, ...extraEnv },
      mode, initialSnapshot, spawn }),
  };
}

test("dry-run checks the current tree and leaves refs and the remote untouched", (t) => {
  const f = fixture(t);
  const source = f.commitSource("next source tree\n");
  const before = f.local("show-ref");
  const result = f.sync("dry-run", { ZYMAIL_ALLOW_PUSH: "1" });
  assert.equal(result.status, "would_push");
  assert.equal(result.local_source, source);
  assert.equal(result.source_tree, f.local("rev-parse", "HEAD^{tree}"));
  assert.equal(result.previous_snapshot, f.initialSnapshot);
  assert.equal(f.local("show-ref"), before);
  assert.equal(f.remote("rev-parse", main), f.initialSnapshot);
  assert.equal(f.state.pushes, 0);
});

test("push contains a single snapshot whose parent and tree match the reviewed inputs", (t) => {
  const f = fixture(t);
  const source = f.commitSource("next source tree\n");
  const actual = f.sync("push", { ZYMAIL_ALLOW_PUSH: "1" });
  assert.equal(actual.status, "pushed");
  const next = f.remote("rev-parse", main);
  assert.equal(actual.remote_snapshot, next);
  assert.equal(f.remote("rev-parse", `${next}^`), f.initialSnapshot);
  assert.equal(f.remote("rev-parse", `${next}^{tree}`), f.local("rev-parse", `${source}^{tree}`));
  assert.match(f.remote("show", "-s", "--format=%B", next), new RegExp(`\nLocal-source: ${source}$`));
  assert.equal(f.remote("rev-list", "--all", "--count"), "2");
  assert.equal(f.remote("tag"), "");
  assert.equal(f.local("rev-parse", "HEAD"), source);
  assert.equal(f.sync("push").status, "unchanged");
  assert.equal(f.state.pushes, 1);
});

test("a later commit with the same tree stays idempotent even with push mode", (t) => {
  const f = fixture(t);
  f.local("commit", "--allow-empty", "-qm", "private metadata only");
  assert.equal(f.sync("push").status, "unchanged");
  assert.equal(f.state.pushes, 0);
});

test("rejects dirty or non-main worktrees before contacting GitHub", (t) => {
  const f = fixture(t);
  writeFileSync(join(f.root, "untracked.txt"), "not committed\n");
  assert.throws(() => f.sync(), { code: "DIRTY_WORKTREE" });
  rmSync(join(f.root, "untracked.txt"));
  f.local("switch", "-qc", "temporary");
  assert.throws(() => f.sync(), { code: "NOT_MAIN" });
  assert.equal(f.state.apiCalls, 0);
});

test("rejects an unknown remote edit even when the tree is unchanged", (t) => {
  const f = fixture(t);
  const unknown = f.advanceRemote();
  assert.throws(() => f.sync(), { code: "UNKNOWN_SNAPSHOT" });
  assert.equal(f.remote("rev-parse", main), unknown);
});

test("requires one-time hook authorization for a changed tree", (t) => {
  const f = fixture(t);
  f.commitSource("one-time authorization\n");
  assert.throws(() => f.sync("push"), { code: "PUSH_AUTHORIZATION_REQUIRED" });
  assert.equal(f.state.pushes, 0);
});

test("rejects non-private repositories and URL rewrites before Git transport", (t) => {
  const f = fixture(t);
  f.state.beforeTransport = () => assert.fail("unexpected Git transport");
  f.state.visibility = "public";
  assert.throws(() => f.sync(), { code: "GITHUB_REPOSITORY_UNVERIFIED" });
  f.state.visibility = "private";
  f.state.authorized = false;
  assert.throws(() => f.sync(), { code: "GITHUB_REPOSITORY_UNVERIFIED" });
  f.state.authorized = true;
  f.state.fullName = "fixture-owner/another-repository";
  assert.throws(() => f.sync(), { code: "GITHUB_REPOSITORY_UNVERIFIED" });
  f.state.fullName = remoteName;
  f.local("config", "url.https://other.invalid/.pushInsteadOf", "https://github.com/");
  assert.throws(() => f.sync(), { code: "GITHUB_REMOTE_INVALID" });
});

test("rejects duplicate configured URLs even with an empty second value", (t) => {
  const f = fixture(t);
  f.local("config", "--add", "remote.github.pushurl", remoteUrl);
  f.local("config", "--add", "remote.github.pushurl", "");
  assert.throws(() => f.sync(), { code: "GITHUB_REMOTE_INVALID" });
  assert.equal(f.state.apiCalls, 0);
});

test("rejects failed scanning of the committed source and never opens a push", (t) => {
  const f = fixture(t);
  // Committed LF has the scanner fixture marker; a checkout using the
  // repository's EOL attribute would hide the match by rewriting it to CRLF.
  writeFileSync(join(f.root, ".gitattributes"), "content.txt text eol=crlf\n");
  f.local("add", ".gitattributes");
  f.commitSource("fixture-sensitive\r\n");
  assert.equal(f.local("status", "--short"), "");
  assert.throws(() => f.sync("push", { ZYMAIL_ALLOW_PUSH: "1" }), { code: "SENSITIVE_SCAN_FAILED" });
  assert.equal(f.state.pushes, 0);
});

test("rejects tracked paths excluded from the project's content scan", (t) => {
  const f = fixture(t);
  mkdirSync(join(f.root, "dist"));
  writeFileSync(join(f.root, "dist", "fixture.txt"), "committed output\n");
  f.local("add", "dist/fixture.txt");
  f.local("commit", "-qm", "tracked generated output");
  assert.throws(() => f.sync(), { code: "SENSITIVE_SCAN_FAILED" });
  assert.equal(f.state.pushes, 0);
});

test("rejects full-shape snapshot messages that point at a different local tree", (t) => {
  const f = fixture(t);
  const different = f.commitSource("different tree\n");
  const forged = f.makeRemoteSnapshot(f.initialTree, different, f.initialSnapshot);
  f.remote("update-ref", main, forged);
  assert.throws(() => f.sync(), { code: "UNKNOWN_SNAPSHOT" });
});

test("rejects a clean local main that moved behind the last published source", (t) => {
  const f = fixture(t);
  f.commitSource("a published source\n");
  f.sync("push", { ZYMAIL_ALLOW_PUSH: "1" });
  f.local("reset", "--hard", f.initialSource);
  assert.throws(() => f.sync(), { code: "SOURCE_DIVERGED" });
});

test("ships only snapshot commits after the local release line becomes shallow", (t) => {
  const f = fixture(t);
  const firstSource = f.commitSource("published before pruning\n");
  const first = f.sync("push", { ZYMAIL_ALLOW_PUSH: "1" }).remote_snapshot;
  const snapshotObject = join(f.root, ".git", "objects", first.slice(0, 2), first.slice(2));
  rmSync(snapshotObject);
  writeFileSync(join(f.root, ".git", "shallow"), `${f.initialSource}\n`);
  assert.equal(f.local("rev-parse", "--is-shallow-repository"), "true");
  const nextSource = f.commitSource("published from the retained line\n");
  assert.equal(f.local("rev-list", "--count", main), "3");
  const dry = f.sync();
  assert.equal(dry.status, "would_push");
  assert.equal(dry.previous_snapshot, first);
  assert.equal(existsSync(snapshotObject), false);
  const pushed = f.sync("push", { ZYMAIL_ALLOW_PUSH: "1" });
  assert.equal(pushed.status, "pushed");
  assert.equal(f.remote("rev-parse", `${main}^`), first);
  assert.equal(f.remote("rev-list", "--count", main), "3");
  assert.equal(f.remote("rev-parse", "--is-shallow-repository"), "false");
  assert.equal(f.remoteHas(f.initialSource), false);
  assert.equal(f.remoteHas(firstSource), false);
  assert.equal(f.remoteHas(nextSource), false);
  assert.equal(f.remote("tag"), "");
});

test("the push lease rejects a concurrent advance after verification", (t) => {
  const f = fixture(t);
  const source = f.commitSource("concurrent source\n");
  let concurrent;
  f.state.beforePush = () => { concurrent = f.advanceRemote(); };
  assert.throws(() => f.sync("push", { ZYMAIL_ALLOW_PUSH: "1" }), { code: "REMOTE_MOVED" });
  assert.equal(f.remote("rev-parse", main), concurrent);
  assert.equal(f.local("rev-parse", "HEAD"), source);
});
