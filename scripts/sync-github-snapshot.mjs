#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const INITIAL_SNAPSHOT = "a35fbce8acb4a23379f99c4b1edfad8ffc841455";
const MAIN = "refs/heads/main";
const REMOTE = "github";
const SNAPSHOT_SUBJECT = "Sync audited Zy-Mail source snapshot";
const INITIAL_SUBJECT = "Import audited Zy-Mail source snapshot";
const SNAPSHOT_NAME = "Zy-Mail Snapshot";
const SNAPSHOT_EMAIL = "snapshot@example.invalid";
const SHA = /^[0-9a-f]{40}$/u;
const GIT_REPOSITORY_ENV = /^GIT_(?:ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|CONFIG(?:_.*)?|DIR|GRAFT_FILE|IMPLICIT_WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|PREFIX|REPLACE_REF_BASE|SHALLOW_FILE|WORK_TREE)$/u;
const USAGE = "node scripts/sync-github-snapshot.mjs [--dry-run | --push]";

class SnapshotError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function fail(code, message) {
  throw new SnapshotError(code, message);
}

function commandRunner(root, env, spawn) {
  const options = { cwd: root, env, encoding: "utf8", timeout: 120_000, maxBuffer: 8 * 1024 * 1024 };
  const run = (command, args, overrides) => spawn(command, args, { ...options, ...overrides });
  const git = (args, overrides) => run("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args], overrides);
  return { run, git };
}

function output(result, code, message) {
  if (result.status !== 0) fail(code, message);
  return result.stdout.trimEnd();
}

function parseJson(value, code, message) {
  try {
    return JSON.parse(value);
  } catch {
    fail(code, message);
  }
}

function assertMain(git, expectedSource) {
  const branch = output(git(["symbolic-ref", "-q", "HEAD"]), "NOT_MAIN", "Check out the local main branch.");
  if (branch !== MAIN) fail("NOT_MAIN", "Check out the local main branch.");
  const source = output(git(["rev-parse", "--verify", MAIN]), "NOT_MAIN", "Local main must have a commit.");
  if (!SHA.test(source) || (expectedSource && source !== expectedSource)) {
    fail("SOURCE_MOVED", "Local main changed during verification. Start again from clean main.");
  }
  const status = output(git(["status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"]),
    "DIRTY_WORKTREE", "Unable to verify the worktree is clean.");
  const index = output(git(["ls-files", "-v", "-z"]), "DIRTY_WORKTREE", "Unable to verify the index.");
  // Assume-unchanged and sparse index entries can hide tracked changes from status.
  if (status || index.split("\0").some((entry) => entry !== "" && !entry.startsWith("H "))) {
    fail("DIRTY_WORKTREE", "Local main must have a clean, complete worktree and index.");
  }
  return source;
}

function fullNameFromUrl(url) {
  const match = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)$/u.exec(url);
  const repo = match?.[2].replace(/\.git$/u, "");
  if (!repo || repo === "." || repo === "..") return null;
  return `${match[1]}/${repo}`.toLowerCase();
}

function readRemote(git) {
  const code = "GITHUB_REMOTE_INVALID";
  const message = "The github remote must have one canonical GitHub fetch URL and one canonical push URL for the same repository, with no URL rewrites.";
  const readConfig = (result) => {
    if (result.status !== 0 || !result.stdout.endsWith("\0")) fail(code, message);
    const urls = result.stdout.slice(0, -1).split("\0");
    if (urls.length !== 1 || /\s/u.test(urls[0])) fail(code, message);
    return urls[0];
  };
  const rawFetch = readConfig(git(["config", "--null", "--get-all", `remote.${REMOTE}.url`]));
  const pushConfig = git(["config", "--null", "--get-all", `remote.${REMOTE}.pushurl`]);
  const rawPush = pushConfig.status === 1 ? rawFetch : readConfig(pushConfig);
  const fetch = git(["remote", "get-url", "--all", REMOTE]);
  const push = git(["remote", "get-url", "--push", "--all", REMOTE]);
  const fullName = fullNameFromUrl(rawFetch);
  if (!fullName || fullName !== fullNameFromUrl(rawPush) || fetch.status !== 0 || push.status !== 0
    || fetch.stdout !== `${rawFetch}\n` || push.stdout !== `${rawPush}\n`) {
    fail(code, message);
  }
  return { fetch: rawFetch, push: rawPush, fullName };
}

function assertSameRemote(git, expected) {
  const remote = readRemote(git);
  if (remote.fetch !== expected.fetch || remote.push !== expected.push) {
    fail("GITHUB_REMOTE_CHANGED", "The github remote URL changed during verification.");
  }
}

function transportArgs(url) {
  const args = ["-c", "http.followRedirects=false"];
  if (url.startsWith("https://")) {
    args.push("-c", "credential.helper=", "-c", "credential.https://github.com.helper=",
      "-c", "credential.https://github.com.helper=!gh auth git-credential");
  }
  return args;
}

function githubApi(run, endpoint, code, message) {
  const result = run("gh", ["api", "--hostname", "github.com", "--method", "GET", endpoint]);
  return parseJson(output(result, code, message), code, message);
}

function verifyRepository(run, remote, expectedId) {
  const code = "GITHUB_REPOSITORY_UNVERIFIED";
  const message = "GitHub must confirm the configured repository is private and the authenticated account has push permission.";
  const repo = githubApi(run, `repos/${remote.fullName}`, code, message);
  if (repo?.private !== true || repo.visibility !== "private" || repo.permissions?.push !== true
    || typeof repo.full_name !== "string" || repo.full_name.toLowerCase() !== remote.fullName
    || !Number.isSafeInteger(repo.id) || repo.id < 1
    || (expectedId !== undefined && repo.id !== expectedId)) {
    fail(code, message);
  }
  return repo.id;
}

function readRemoteTip(run, git, remote, expectedSnapshot) {
  const code = expectedSnapshot ? "REMOTE_MOVED" : "GITHUB_MAIN_UNVERIFIED";
  const message = expectedSnapshot ? "GitHub main changed during verification. Run the dry-run again."
    : "GitHub API and Git transport must agree on the main branch commit.";
  const api = githubApi(run, `repos/${remote.fullName}/git/ref/heads/main`, code, message);
  const tip = api?.object?.sha;
  if (api?.ref !== MAIN || api?.object?.type !== "commit" || !SHA.test(tip)
    || (expectedSnapshot && tip !== expectedSnapshot)) fail(code, message);
  const advertised = output(git([...transportArgs(remote.fetch), "ls-remote", "--exit-code", "--refs", REMOTE, MAIN]), code, message);
  if (advertised !== `${tip}\t${MAIN}`) fail(code, message);
  return tip;
}

function makeScanCheckout(git, scratch, root, env, tree) {
  const code = "SENSITIVE_SCAN_FAILED";
  const message = "Unable to prepare the committed tree for the sensitive-content scan.";
  const objects = output(git(["rev-parse", "--path-format=absolute", "--git-path", "objects"]), code, message);
  // Git accepts a quoted path here, including directories containing a path separator.
  const scanEnv = { ...env, GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects) };
  const options = { cwd: scratch, env: scanEnv };
  output(git(["init", "--quiet", "--template=", "--object-format=sha1"], options), code, message);
  const info = join(scratch, ".git", "info");
  mkdirSync(info, { recursive: true });
  // The scanner sees the exact blob bytes, independent of checkout filters or EOL rules.
  writeFileSync(join(info, "attributes"), "* -text -crlf -ident -filter -working-tree-encoding\n");
  output(git(["read-tree", tree], options), code, message);
  const index = output(git(["ls-files", "--stage", "-z"], options), code, message);
  for (const entry of index.split("\0").filter(Boolean)) {
    const path = entry.slice(entry.indexOf("\t") + 1);
    if (entry.startsWith("160000 ") || /^(?:\.git|node_modules|dist|webui\/dist)(?:\/|$)/u.test(path)) {
      fail(code, "The source tree contains a submodule or a path excluded by the sensitive-content scan.");
    }
  }
  // A symlink's blob is its target text. A plain file lets the scanner read those
  // bytes on every host without dereferencing the path or requiring link privileges.
  output(git(["-c", "core.autocrlf=false", "-c", "core.symlinks=false", "checkout-index", "--all"], options), code, message);
  if (env.ZYMAIL_SENSITIVE_NAME_LIST?.trim()) {
    const list = resolve(root, env.ZYMAIL_SENSITIVE_NAME_LIST.trim());
    let location;
    try {
      location = relative(root, realpathSync(list));
    } catch {
      fail(code, "The configured sensitive name list is unavailable.");
    }
    if (location === "" || (!location.startsWith(`..${sep}`) && location !== ".." && !isAbsolute(location))) {
      fail(code, "The sensitive name list must live outside the source repository.");
    }
    scanEnv.ZYMAIL_SENSITIVE_NAME_LIST = list;
  }
  return options;
}

function scanTree(run, options) {
  const result = run(process.execPath, ["scripts/scan-sensitive.js"], options);
  const code = "SENSITIVE_SCAN_FAILED";
  const message = "The sensitive-content scan of the committed tree did not pass.";
  const evidence = parseJson(output(result, code, message), code, message);
  if (evidence?.ok !== true || !Array.isArray(evidence.findings) || evidence.findings.length !== 0) fail(code, message);
}

function fetchSnapshot(git, remote, tip, options) {
  if (git(["cat-file", "-t", tip], options).stdout.trimEnd() === "commit") return;
  output(git([...transportArgs(remote.fetch), "-c", "fetch.negotiationAlgorithm=noop", "fetch",
    "--no-write-fetch-head", "--no-tags", "--no-prune", "--no-prune-tags", "--no-recurse-submodules",
    "--no-auto-maintenance", "--no-write-commit-graph", "--refmap=", REMOTE, MAIN], options),
  "GITHUB_FETCH_FAILED", "Unable to fetch GitHub main for snapshot verification.");
}

function snapshotSource(git, tip, initialSnapshot, options) {
  const code = "UNKNOWN_SNAPSHOT";
  const message = "GitHub main is outside the verified source snapshot history.";
  const raw = output(git(["log", "--first-parent", "--no-notes", "--no-show-signature", "-z",
    "--format=%H%x00%P%x00%T%x00%an%x00%ae%x00%cn%x00%ce%x00%B", tip], options), code, message);
  const parts = raw.split("\0");
  let expected = tip;
  let source;
  let sourceTree;
  for (let index = 0; index + 7 < parts.length; index += 8) {
    const [commit, parent, tree, authorName, authorEmail, committerName, committerEmail, body] = parts.slice(index, index + 8);
    const initial = commit === initialSnapshot;
    const subject = initial ? INITIAL_SUBJECT : SNAPSHOT_SUBJECT;
    const revision = body.match(/\n\nLocal-source: ([0-9a-f]{40})\n$/u)?.[1];
    if (commit !== expected || !SHA.test(tree) || !revision || body !== `${subject}\n\nLocal-source: ${revision}\n`
      || (initial ? parent !== "" : (!SHA.test(parent) || authorName !== SNAPSHOT_NAME || committerName !== SNAPSHOT_NAME
        || authorEmail !== SNAPSHOT_EMAIL || committerEmail !== SNAPSHOT_EMAIL))) fail(code, message);
    source ??= revision;
    sourceTree ??= tree;
    if (initial) return { source, sourceTree };
    expected = parent;
  }
  fail(code, message);
}

export function syncGitHubSnapshot({ root = ROOT, mode = "dry-run", env = process.env,
  initialSnapshot = INITIAL_SNAPSHOT, spawn = spawnSync } = {}) {
  if (mode !== "dry-run" && mode !== "push") fail("INVALID_ARGUMENT", USAGE);
  const repositoryRoot = realpathSync(root);
  const authorized = env.ZYMAIL_ALLOW_PUSH === "1";
  const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) => key !== "ZYMAIL_ALLOW_PUSH"
    && !GIT_REPOSITORY_ENV.test(key)));
  Object.assign(childEnv, { GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" });
  const scratch = mkdtempSync(join(tmpdir(), "zymail-snapshot-"));
  childEnv.GIT_GRAFT_FILE = join(scratch, "no-grafts");
  try {
    const { run, git } = commandRunner(repositoryRoot, childEnv, spawn);
    const source = assertMain(git);
    const tree = output(git(["rev-parse", `${source}^{tree}`]), "SOURCE_UNVERIFIED", "Unable to read the local source tree.");
    const remote = readRemote(git);
    const repositoryId = verifyRepository(run, remote);
    const tip = readRemoteTip(run, git, remote);
    const scanCheckout = makeScanCheckout(git, scratch, repositoryRoot, childEnv, tree);
    const objectOptions = mode === "push" && authorized ? {} : {
      env: { ...scanCheckout.env, GIT_OBJECT_DIRECTORY: join(scratch, ".git", "objects") },
    };
    fetchSnapshot(git, remote, tip, objectOptions);
    const previous = snapshotSource(git, tip, initialSnapshot, objectOptions);
    const oldSourceType = git(["cat-file", "-t", previous.source]).stdout.trimEnd();
    const oldTree = git(["rev-parse", "--verify", `${previous.source}^{tree}`]).stdout.trimEnd();
    if (oldSourceType !== "commit" || oldTree !== previous.sourceTree) {
      fail("UNKNOWN_SNAPSHOT", "The remote Local-source commit could not be matched to its recorded tree in the local repository.");
    }
    if (git(["merge-base", "--is-ancestor", previous.source, source]).status !== 0) {
      fail("SOURCE_DIVERGED", "Local main is behind or diverged from the previous snapshot source commit.");
    }
    scanTree(run, scanCheckout);
    assertMain(git, source);
    assertSameRemote(git, remote);
    verifyRepository(run, remote, repositoryId);
    readRemoteTip(run, git, remote, tip);
    assertMain(git, source);
    const receipt = { schema_version: 1, mode, repository_id: repositoryId, remote: REMOTE, ref: MAIN,
      local_source: source, source_tree: tree, previous_snapshot: tip, previous_local_source: previous.source,
      sensitive_scan: "passed" };
    if (tree === previous.sourceTree) return { ...receipt, status: "unchanged", remote_snapshot: tip };
    if (mode === "dry-run") return { ...receipt, status: "would_push", remote_snapshot: tip };
    if (!authorized) fail("PUSH_AUTHORIZATION_REQUIRED", "Set ZYMAIL_ALLOW_PUSH=1 for this one --push invocation.");

    const stamp = new Date().toISOString();
    const snapshot = output(git(["-c", "i18n.commitEncoding=UTF-8", "commit-tree", tree, "-p", tip, "--no-gpg-sign", "-F", "-"], {
      env: { ...childEnv, GIT_AUTHOR_NAME: SNAPSHOT_NAME, GIT_COMMITTER_NAME: SNAPSHOT_NAME,
        GIT_AUTHOR_EMAIL: SNAPSHOT_EMAIL, GIT_COMMITTER_EMAIL: SNAPSHOT_EMAIL,
        GIT_AUTHOR_DATE: stamp, GIT_COMMITTER_DATE: stamp },
      input: `${SNAPSHOT_SUBJECT}\n\nLocal-source: ${source}\n`,
    }), "SNAPSHOT_CREATE_FAILED", "Unable to create the GitHub snapshot commit.");
    if (!SHA.test(snapshot) || git(["rev-list", "--parents", "-n", "1", snapshot]).stdout.trimEnd() !== `${snapshot} ${tip}`
      || git(["rev-parse", `${snapshot}^{tree}`]).stdout.trimEnd() !== tree) {
      fail("SNAPSHOT_CREATE_FAILED", "The new commit must have the verified tree and a single parent equal to GitHub main.");
    }
    assertSameRemote(git, remote);
    // The direct parent check guarantees a fast-forward. The explicit lease
    // also rejects deletion or rollback of main after verification.
    const push = git([...transportArgs(remote.push), "-c", `remote.${REMOTE}.mirror=false`, "-c", "push.pushOption=",
      "push", "--porcelain", "--no-follow-tags", "--no-signed", "--recurse-submodules=no",
      `--force-with-lease=${MAIN}:${tip}`, REMOTE, `${snapshot}:${MAIN}`],
    { env: { ...childEnv, ZYMAIL_ALLOW_PUSH: "1" } });
    if (push.status !== 0) {
      if (push.stdout?.includes("(stale info)")) fail("REMOTE_MOVED", "GitHub main changed before it could be updated.");
      fail("PUSH_UNVERIFIED", "Git did not confirm the update. Check the remote with --dry-run before retrying.");
    }
    try {
      verifyRepository(run, remote, repositoryId);
      readRemoteTip(run, git, remote, snapshot);
    } catch {
      fail("PUSH_UNVERIFIED", "Git sent the update, but GitHub readback could not confirm it. Check the remote with --dry-run.");
    }
    return { ...receipt, status: "pushed", remote_snapshot: snapshot };
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

function main(args) {
  try {
    if (args.length === 1 && args[0] === "--help") {
      console.log(USAGE);
      return;
    }
    if (args.length > 1 || (args.length === 1 && !["--dry-run", "--push"].includes(args[0]))) {
      fail("INVALID_ARGUMENT", USAGE);
    }
    console.log(JSON.stringify(syncGitHubSnapshot({ mode: args[0] === "--push" ? "push" : "dry-run" }), null, 2));
  } catch (error) {
    const known = error instanceof SnapshotError;
    console.log(JSON.stringify({ schema_version: 1, status: "error", code: known ? error.code : "SNAPSHOT_FAILED",
      message: known ? error.message : "Snapshot synchronization could not be completed." }, null, 2));
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
