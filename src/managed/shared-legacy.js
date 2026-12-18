import { readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { managedError } from "./lease.js";
import { managedRoot, trustedPath } from "./local-store.js";
import { PROTOCOL, SHA256 } from "./protocol.js";

export function hasLegacyManagedData(dshHome, canonicalHome) {
  if (!dshHome) return false;
  const legacy = managedRoot(dshHome, PROTOCOL);
  const directory = join(legacy, "data");
  try {
    if (!trustedPath(directory, { directory: true, privateDirectory: true, missing: true })) return false;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !SHA256.test(entry.name)) return true;
      const home = join(directory, entry.name);
      trustedPath(home, { directory: true, privateDirectory: true });
      if (realpathSync(home) !== canonicalHome && readdirSync(home).length > 0) return true;
    }
    return false;
  } catch {
    // An unreadable or ambiguous business directory also needs its original files preserved.
    return true;
  }
}

export function legacyManagedConflict() {
  return managedError("MANAGED_INSTALLATION_CONFLICT", "Coremail found another data directory that needs review before connecting");
}
