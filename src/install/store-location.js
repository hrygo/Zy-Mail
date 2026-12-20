import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

let upgradeWorkspace;

/** Resolve the persistent data root: explicit ZYMAIL_HOME, otherwise ~/.zymail. */
export function resolveStoreHome(raw, home = homedir()) {
  // An empty override can be a failed sandbox setup. It must fail before
  // opening the normal mailbox.
  if (raw !== undefined && raw.trim() === "") {
    throw new Error(
      "ZYMAIL_HOME is set but empty. Refusing to fall back to the real mailbox at "
      + "`" + resolve(home, ".zymail") + "`. Set it to a directory, or unset it to use the default.",
    );
  }
  return raw === undefined ? resolve(home, ".zymail") : resolve(raw.trim());
}

/** The installed upgrade child binds its validated job before loading migrations. */
export function bindUpgradeWorkspace(dataHome, jobRoot) {
  const home = resolve(dataHome);
  const workspace = resolve(jobRoot);
  if (dirname(workspace) !== join(home, "data", "upgrade", "jobs")) {
    throw Object.assign(new Error("The upgrade workspace does not belong to the Coremail installation"), {
      code: "UPGRADE_JOB_CONFLICT",
    });
  }
  upgradeWorkspace = workspace;
}

export function resolveProcessStoreHome(raw) {
  return upgradeWorkspace ?? resolveStoreHome(raw);
}
