#!/usr/bin/env node
/**
 * Every file the product needs must actually ship.
 *
 * `assertReleaseDirectory` proves the six published artifacts are intact: the
 * exact file set, manifest bytes and sha256 per artifact, SHA256SUMS, and a
 * sensitive scan of the whole directory. All of that runs *after* packaging, so
 * it cannot see a source file that was never packaged in the first place.
 *
 * Packaging copies `git ls-files` plus a hand-maintained allowlist of untracked
 * files. So the failure this catches is concrete and silent: a runtime module
 * that exists in the working tree, is reachable from a published entry point,
 * and would simply be absent from the artifact. The release builds, the
 * directory gate passes, and the installed product fails on first import.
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
  "scripts/coremail-managed.js", "scripts/coremail-managed-profile.js", "scripts/coremail-forge-release.js",
  "src/managed/worker.js", "src/managed/product-worker.js", "src/managed/dsh-host.js", "src/managed/dsh-granted-cli.js",
  "src/managed/shared-worker.js", "scripts/install.js",
];

// Mirrors SOURCE_EXCLUDED_PREFIXES in build-release.js. Read rather than
// imported because that script builds a release when it is imported.
const EXCLUDED_PREFIXES = (() => {
  const source = readFileSync(resolve(ROOT, "scripts/build-release.js"), "utf8");
  const start = source.indexOf("const SOURCE_EXCLUDED_PREFIXES");
  if (start < 0) return [];
  const block = source.slice(start, source.indexOf("];", start));
  return [...block.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
})();

const IMPORT_PATTERN = /(?:^|[\s;])(?:import|export)\s[^'"]*?from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|require\s*\(\s*["']([^"']+)["']\s*\)/g;
const MARKDOWN_LINK_PATTERN = /\]\(([^)#][^)]*)\)/g;

const trackedFiles = () => new Set(
  execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" })
    .split("\0")
    .filter(Boolean),
);

/**
 * The untracked files the build deliberately ships.
 *
 * Parsed out of the build script rather than duplicated, so the two cannot
 * drift. If the parse ever stops matching, the set goes empty and this gate
 * gets *stricter*, not laxer — the failure direction is the safe one.
 */
function untrackedAllowlist() {
  const source = readFileSync(resolve(ROOT, "scripts/build-release.js"), "utf8");
  const start = source.indexOf("const SOURCE_UNTRACKED_ALLOWLIST");
  if (start < 0) return new Set();
  const block = source.slice(start, source.indexOf("];", start));
  return new Set([...block.matchAll(/"([^"]+)"/g)].map((match) => match[1]));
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
      `  ${relative} is reachable from a published entry point but is neither `
      + "git-tracked nor in SOURCE_UNTRACKED_ALLOWLIST, so it would not be packaged\n",
    );
  }
  for (const [relative, specifiers] of danglingEntries) {
    process.stderr.write(`  ${relative} references missing ${specifiers.join(", ")}\n`);
  }
  process.stderr.write(
    "\n  Track the files, or add them to SOURCE_UNTRACKED_ALLOWLIST if shipping an\n"
    + "  untracked file is intentional. Do not silence this by narrowing the walk.\n",
  );
  process.exit(1);
}

const skillFiles = [...seen].filter((relative) => relative.startsWith("skill/")).length;
process.stdout.write(
  `release closure: ${seen.size} files reachable from ${ENTRY_POINTS.length} entry points `
  + `(${skillFiles} in skill/), all tracked or allowlisted\n`,
);
