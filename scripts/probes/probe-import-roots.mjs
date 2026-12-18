/**
 * Does an import refuse when no root authorizes it, and does refusing leave
 * nothing behind?
 *
 * The old behaviour treated an empty root list as "no restriction", so the
 * question this answers is not only whether the call is refused but whether
 * the refusal happens before any durable write. A gate that refuses after
 * storing the bytes would be a gate that still mails them.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createObjectStore } from "../../src/workspace/object-store.js";
import { newPublicId } from "../../src/workspace/ids.js";
import { importLocalAttachment } from "../../src/services/local-attachment-resource.js";
import { createTestDb } from "../../test/helpers/pipeline-fixtures.js";

const results = [];
function check(name, condition, detail = "") {
  results.push({ name, ok: Boolean(condition), detail });
}

const dir = mkdtempSync(join(tmpdir(), "zy-mail-roots-"));
try {
  const db = createTestDb();
  const store = createObjectStore({ root: join(dir, "objects"), tmpRoot: join(dir, "tmp") });
  const allowed = join(dir, "allowed");
  mkdirSync(allowed);
  const inside = join(allowed, "inside.txt");
  const outside = join(dir, "outside.txt");
  writeFileSync(inside, "inside bytes");
  writeFileSync(outside, "outside bytes");
  const base = { db, objectStore: store, actor: "agent:mcp" };

  // 1. No roots, default policy: refused, and nothing was stored.
  let refused = null;
  try {
    await importLocalAttachment({ ...base, path: outside, requestId: newPublicId("req") });
  } catch (error) {
    refused = error;
  }
  check("no root refuses the import", refused?.code === "IMPORT_SCOPE_REQUIRED", String(refused?.code));
  check("refusal is a 403", refused?.status === 403, String(refused?.status));
  check(
    "refusal names the remedy",
    /attachments\.import_roots/.test(String(refused?.message)) && /config\.toml/.test(String(refused?.message)),
    String(refused?.message).slice(0, 120),
  );
  check(
    "refusal wrote no resource row",
    db.prepare("SELECT COUNT(*) AS n FROM workspace_resources").get().n === 0,
  );

  // 2. No roots, explicit opt-out: allowed, and the receipt says it was not scoped.
  const unscoped = await importLocalAttachment({
    ...base,
    path: outside,
    requestId: newPublicId("req"),
    requireImportRoots: false,
  });
  check("opt-out allows the import", typeof unscoped?.resource_id === "string");
  check("receipt reports an unscoped import", unscoped?.import_root_scoped === false, String(unscoped?.import_root_scoped));

  // 3. A configured root confines the surface in both directions.
  const ok = await importLocalAttachment({
    ...base,
    path: inside,
    requestId: newPublicId("req"),
    importRoots: [allowed],
  });
  check("root allows a file inside it", ok?.filename === "inside.txt", String(ok?.filename));
  check("receipt reports a scoped import", ok?.import_root_scoped === true, String(ok?.import_root_scoped));

  let escaped = null;
  try {
    await importLocalAttachment({
      ...base,
      path: outside,
      requestId: newPublicId("req"),
      importRoots: [allowed],
    });
  } catch (error) {
    escaped = error;
  }
  check("root still refuses a file outside it", escaped?.code === "IMPORT_SCOPE_REQUIRED", String(escaped?.code));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

let failed = 0;
for (const r of results) {
  if (!r.ok) failed += 1;
  console.log((r.ok ? "ok   " : "FAIL ") + r.name + (r.detail ? "  [" + r.detail + "]" : ""));
}
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
