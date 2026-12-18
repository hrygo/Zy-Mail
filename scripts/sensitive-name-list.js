/**
 * Load the list of names that must never reach a published artifact.
 *
 * The list is deliberately kept out of the repository. A deny list of real
 * colleagues stored in the repository is itself a copy of the names it exists
 * to keep out of the repository, and it would ship in history forever. So it
 * lives in a file the caller points at, and a path inside the working tree is
 * refused rather than read.
 *
 * The cost of that choice is honest and worth stating: with the variable unset
 * the rule is inert, so a CI runner that does not set it enforces nothing. What
 * it buys is that a developer cannot commit the list by accident, and the
 * local scan -- the one that runs before a release is built -- does catch a
 * name that has crept into the tree.
 */
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

export const NAME_LIST_ENV = "ZYMAIL_SENSITIVE_NAME_LIST";

function inside(root, candidate) {
  const path = relative(root, candidate);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path));
}

export function loadDeniedNames(repositoryRoot, env = process.env) {
  const configured = String(env[NAME_LIST_ENV] || "").trim();
  if (configured === "") return [];
  const path = resolve(configured);
  const root = resolve(repositoryRoot);
  if (inside(root, path)) {
    throw new Error(
      `SENSITIVE_SCAN_FAILED: ${NAME_LIST_ENV} points inside the repository (${path}); `
      + "the list must live outside the tree so it cannot be committed or shipped",
    );
  }
  if (!existsSync(path)) {
    throw new Error(`SENSITIVE_SCAN_FAILED: ${NAME_LIST_ENV} points at a file that does not exist (${path})`);
  }
  // Deduped here rather than in the scanner so the entry numbers a finding
  // reports line up with what the operator sees in their own file.
  return [...new Set(readFileSync(path, "utf8")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#")))];
}
