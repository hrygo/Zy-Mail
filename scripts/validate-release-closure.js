#!/usr/bin/env node
/**
 * Every file the product needs must actually ship.
 *
 * The npm package ships only Git-tracked files. A runtime module that exists
 * in the working tree, is reachable from a published entry point, and is not
 * tracked would be absent from the installed package: the build would pass and
 * the installed product would fail on first import.
 *
 * Published command and host scripts cover the JavaScript closure.
 * `skill/` ships as data rather than as imports, so `skill/SKILL.md` is
 * its own entry: a Skill pointing at a reference the package does not contain
 * is a dangling instruction the agent follows straight into a read error.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const ENTRY_POINTS = [
  "bin/zy-mail.js", "skill/SKILL.md",
];

// Development and user-data trees are never published package contents.
const EXCLUDED_PREFIXES = [
  ".git/", ".worktrees/", "data/", "dist/", "downloads/", "issues/", "node_modules/",
  "output/", "packages/", "policies/", "docs/reports/", ".omo/", ".vscode/", "webui/dist/",
];

const IMPORT_PATTERN = /(?:^|[\s;])(?:import|export)\s[^'"]*?from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|require\s*\(\s*["']([^"']+)["']\s*\)/g;
const MARKDOWN_LINK_PATTERN = /\]\(([^)#][^)]*)\)/g;

const trackedFiles = () => new Set(
  execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" })
    .split("\0")
    .filter(Boolean),
);

/** No untracked files are part of the npm package; every shipped module is tracked. */
function untrackedAllowlist() {
  return new Set();
}

/**
 * Resolve a reference to a file inside the repository, or null when it is not
 * ours to follow (a bare package specifier, or a URL scheme).
 *
 * `bareRelative` exists because the two graphs spell "relative" differently: a
 * JS import is always `./x` or `../x`, while a Markdown link is usually
 * `references/x.md`. Treating them alike skips the entire Skill reference tree,
 * and a checker that inspects nothing is indistinguishable from a clean bill of
 * health — which is how a real dangling reference survives review.
 */
function localTarget(importer, specifier, { bareRelative = false } = {}) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(specifier)) return null;
  if (specifier.startsWith("/")) { /* absolute in-repo path */ }
  else if (specifier.startsWith(".")) { /* relative import */ }
  else if (!bareRelative) return null;

  const base = specifier.startsWith("/")
    ? resolve(ROOT, `.${specifier}`)
    : resolve(dirname(importer), specifier);
  for (const candidate of [base, `${base}.js`, `${base}.mjs`, resolve(base, "index.js")]) {
    if (existsSync(candidate)) return candidate;
  }
  return base;
}

function walk(entryPoints) {
  const seen = new Set();
  const dangling = new Map();

  const visit = (file) => {
    const relative = file.slice(ROOT.length + 1);
    if (seen.has(relative) || EXCLUDED_PREFIXES.some((prefix) => relative.startsWith(prefix))) return;
    seen.add(relative);
    if (!existsSync(file)) return;

    let text = "";
    try {
      text = readFileSync(file, "utf8");
    } catch {
      return;
    }

    const isMarkdown = file.endsWith(".md");
    const specifiers = new Set();
    if (isMarkdown) {
      for (const match of text.matchAll(MARKDOWN_LINK_PATTERN)) {
        const target = match[1].split("#")[0];
        if (target && !/^[a-z][a-z0-9+.-]*:/i.test(target)) specifiers.add(target);
      }
    } else {
      for (const match of text.matchAll(IMPORT_PATTERN)) {
        const specifier = match[1] ?? match[2] ?? match[3];
        if (specifier) specifiers.add(specifier);
      }
    }

    const broken = [];
    for (const specifier of specifiers) {
      const target = localTarget(file, specifier, { bareRelative: isMarkdown });
      if (!target) continue;
      if (!existsSync(target)) {
        broken.push(specifier);
        continue;
      }
      visit(target);
    }
    if (broken.length) dangling.set(relative, broken);
  };

  for (const entry of entryPoints) {
    const file = resolve(ROOT, entry);
    if (existsSync(file)) visit(file);
    else dangling.set(entry, ["(entry point is missing)"]);
  }
  return { seen, dangling };
}

const { seen, dangling } = walk(ENTRY_POINTS);
const tracked = trackedFiles();
const allowlist = untrackedAllowlist();
const shippable = (relative) => tracked.has(relative) || allowlist.has(relative);

const unshipped = [...seen]
  .filter((relative) => existsSync(resolve(ROOT, relative)) && !shippable(relative))
  .sort();
const danglingEntries = [...dangling.entries()].sort();

if (unshipped.length || danglingEntries.length) {
  process.stderr.write("release closure: the package would not run as shipped\n");
  for (const relative of unshipped) {
    process.stderr.write(
      `  ${relative} is reachable from a published entry point but is not `
      + "git-tracked, so it would not be packaged\n",
    );
  }
  for (const [relative, specifiers] of danglingEntries) {
    process.stderr.write(`  ${relative} references missing ${specifiers.join(", ")}\n`);
  }
  process.stderr.write(
    "\n  Track the files so they can be packaged. Do not silence this by narrowing the walk.\n",
  );
  process.exit(1);
}

const skillFiles = [...seen].filter((relative) => relative.startsWith("skill/")).length;
process.stdout.write(
  `release closure: ${seen.size} files reachable from ${ENTRY_POINTS.length} entry points `
  + `(${skillFiles} in skill/), all tracked or allowlisted\n`,
);
