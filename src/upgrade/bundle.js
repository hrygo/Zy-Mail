import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
// Bind the common runtime surface conservatively instead of guessing at a
// partial import graph. These roots ship in npm and both user bundle formats.
// npm deliberately omits package-lock.json; it cannot be a common runtime byte.
export const MIGRATION_RUNTIME_ROOTS = Object.freeze([
  "bin", "src", "scripts/pipeline", "contracts", "schemas/knowledge-v2", "templates",
]);
const EXCLUDED = new Set(["src/db/migrations/supported-upgrade-sources.json"]);
const REQUIRED = Object.freeze([
  "package.json", "bin/zy-mail.js", "src/db/schema-v2.sql", "src/db/schema-v2.js",
  "src/db/migrations/definitions.js",
  "src/upgrade/catalog.js", "src/upgrade/source.js", "src/upgrade/policy.js",
  "src/upgrade/legacy.js", "src/upgrade/legacy-baseline.json", "src/upgrade/source-catalog.json",
  "src/upgrade/input.js", "src/upgrade/input.schema.json", "src/upgrade/v2.js",
  "src/upgrade/service.js", "src/upgrade/prepare.js", "src/upgrade/verify.js",
  "src/upgrade/command.js", "scripts/pipeline/upgrade.js",
  ...["backup", "plan", "export", "transform", "import", "index", "verify", "rehearse"]
    .map((name) => `src/migration-v2/${name}.js`),
  "schemas/knowledge-v2/read-result.schema.json",
]);
const hash = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const failure = (path) => Object.assign(new Error(`Candidate runtime asset is missing or unsafe: ${path}`),
  { code: "UPGRADE_BUILD_CONFLICT" });
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

/** Reads source/runtime files only; no imports or application initialization. */
export function migrationBundleIdentity({ root = ROOT } = {}) {
  const base = resolve(root);
  const files = [];
  const pathOf = (path) => relative(base, path).split(sep).join("/");
  const statAt = (path) => {
    const rel = pathOf(path);
    if (rel === ".." || rel.startsWith("../")) throw failure(rel);
    let stat;
    try { stat = lstatSync(path); } catch { throw failure(rel); }
    if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) throw failure(rel);
    return stat;
  };
  if (!statAt(base).isDirectory()) throw failure(".");
  const checkedPath = (rel) => {
    let path = base;
    for (const part of rel.split("/")) {
      path = join(path, part);
      statAt(path);
    }
    return path;
  };
  for (const rel of REQUIRED) {
    if (!statAt(checkedPath(rel)).isFile()) throw failure(rel);
  }
  const visit = (path) => {
    const rel = pathOf(path);
    const name = path.split(sep).at(-1);
    if (EXCLUDED.has(rel) || name === ".DS_Store" || name.startsWith("._")) return;
    const stat = statAt(path);
    if (stat.isDirectory()) {
      for (const name of readdirSync(path).sort(compare)) visit(join(path, name));
      return;
    }
    const bytes = readFileSync(path);
    files.push({ path: rel, bytes: bytes.length, sha256: hash(bytes) });
  };
  visit(checkedPath("package.json"));
  for (const rel of MIGRATION_RUNTIME_ROOTS) {
    const path = checkedPath(rel);
    if (!statAt(path).isDirectory()) throw failure(rel);
    visit(path);
  }
  files.sort((a, b) => compare(a.path, b.path));
  const body = { schema_version: 1, algorithm: "runtime-closure-v1", files };
  return { ...body, migration_bundle_hash: hash(JSON.stringify(body)) };
}
