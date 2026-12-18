import { createHash } from "node:crypto";

/**
 * Canonical digest of a JSON-shaped value.
 *
 * This lives outside `catalog.js` on purpose. `catalog.js` reaches
 * `src/db/driver.js` to open databases, and `db/driver.js` loads `node:sqlite`,
 * which makes Node print an ExperimentalWarning the first time the module is
 * evaluated. Release-build verification (`release/build-info.js`) only needs the
 * digest, so importing the catalog for it dragged the database layer — and that
 * warning — into every `install --agent-json` run, where a single-line JSON
 * contract has to keep stderr empty.
 */
export function hashSourceValue(value) {
  return `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;
}
