import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { migrationRootSpecs } from "../migration-v2/plan.js";
import { hashSourceValue, upgradeError } from "./catalog.js";
import { assertManagedPath } from "./input.js";

export function inventoryHash(plan) {
  return hashSourceValue({
    database: plan.source.database_sha256, wal: plan.source.wal_sha256,
    schema: plan.source.schema_hash, files: plan.files, config: plan.config.sha256,
  });
}

export function assertResourceTrees(home) {
  let files = 0;
  const walk = (path, count) => {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1)) {
      throw upgradeError("UPGRADE_RESOURCE_UNAVAILABLE", "Source resources must remain inside their managed roots");
    }
    if (stat.isDirectory()) for (const name of readdirSync(path).sort()) walk(join(path, name), count);
    else if (!stat.isFile()) throw upgradeError("UPGRADE_RESOURCE_UNAVAILABLE", "Unsupported source resource type");
    else if (count) files += 1;
  };
  for (const root of migrationRootSpecs(home)) {
    assertManagedPath(home, root.path, { directory: true });
    // Deployment policy can legitimately precede the first database.
    // Validate its paths as usual while counting only business resources.
    if (existsSync(root.path)) walk(root.path, root.kind !== "policy");
  }
  return files;
}
