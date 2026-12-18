import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { readActiveReleaseRuntime, readManagedInstallSource } from "../update/install-source.js";
import {
  assertWindowsStoreAccess, canonicalStoreDirectory, installationAnchor, installationConflict, readStoreLocation,
} from "./store-location.js";

function usePaths(defaults, { appRoot = defaults.appRoot, dataHome = defaults.zymailHome } = {}) {
  const data = join(dataHome, "data");
  return {
    ...defaults, appRoot, zymailHome: dataHome, versionsDir: join(appRoot, "versions"),
    currentLink: join(appRoot, "current"), previousLink: join(appRoot, "previous"),
    config: join(dataHome, "config.toml"), data, db: join(data, "mail.db"), installLockPath: join(data, "install.lock"),
  };
}

function hasData(home) {
  try {
    return readdirSync(home).some(name => name !== ".DS_Store");
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw installationConflict();
  }
}

function isOrdinaryFile(path) {
  try { return lstatSync(path).isFile(); }
  catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function readActive(paths) {
  try { return readActiveReleaseRuntime(paths, { allowLegacy: true }); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw installationConflict();
  }
}

export function installationReference({ identity, package_sha256 }) {
  const { version, build_id, entry_sha256 } = identity;
  const install_id = createHash("sha256")
    .update(JSON.stringify([version, build_id, package_sha256, entry_sha256])).digest("hex");
  return { version, install_id };
}

/** This only describes installed bytes. A Forge connection still verifies the signed runtime and active policy. */
export function inspectInstallation({ userContext } = {}) {
  try {
    const { defaults } = installationAnchor(userContext);
    const location = readStoreLocation({ userContext });
    const paths = usePaths(defaults, { appRoot: location?.app_root, dataHome: location?.data_home });
    const active = readActive(paths);
    if (!active) {
      const source = readManagedInstallSource({ paths });
      return source.status === "fresh" && (location || !hasData(paths.zymailHome))
        ? { state: "absent", location }
        : { state: "conflict" };
    }
    const { build_id } = active.identity;
    const compatible = Boolean(build_id && active.package_sha256
      && isOrdinaryFile(join(active.packageRoot, "contracts", "coremail-managed-request-v2.schema.json")));
    return { state: compatible ? "matched" : "update_required", location,
      active_install: installationReference(active), runtime: active };
  } catch (error) {
    if (error.code !== "MANAGED_INSTALLATION_CONFLICT") throw error;
    return { state: "conflict" };
  }
}

function publishLocation(path, location) {
  const temporary = path + ".tmp-" + randomUUID();
  let fd;
  try {
    fd = openSync(temporary, "wx", 0o600);
    writeFileSync(fd, JSON.stringify(location) + "\n");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, path);
    if (process.platform !== "win32") {
      fd = openSync(dirname(path), "r");
      fsyncSync(fd);
    }
  } finally {
    if (fd !== undefined) closeSync(fd);
    try { unlinkSync(temporary); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

function claimUnderLock(anchor, userContext, installation, { standard = false } = {}) {
  const { kind, appRoot: app, dataHome: home } = installation ?? {};
  if (!["new", "active"].includes(kind)) throw installationConflict();
  const appRoot = canonicalStoreDirectory(app, { allowMissing: kind === "new" });
  const dataHome = canonicalStoreDirectory(home, { allowMissing: kind === "new" });
  const location = readStoreLocation({ userContext });
  if (location && (location.app_root !== appRoot || location.data_home !== dataHome)) throw installationConflict();

  const paths = usePaths(anchor.defaults, { appRoot, dataHome });
  const active = readActive(paths);
  if (kind === "active" && (!active?.package_sha256 || active.identity.version !== installation.version
    || active.package_sha256 !== installation.packageSha256)) throw installationConflict();
  if (location) return location;

  const { defaultHome, defaultApp } = checkForOtherStore(anchor, appRoot, dataHome);
  if (kind === "new" && ((!standard && (appRoot !== defaultApp || dataHome !== defaultHome)) || hasData(dataHome)
    || readManagedInstallSource({ paths }).status !== "fresh")) throw installationConflict();

  assertWindowsStoreAccess([appRoot, dataHome]);
  const created = { schema: "coremail-installation-v1", store_id: randomUUID(),
    user_home: anchor.userHome, app_root: appRoot, data_home: dataHome };
  publishLocation(anchor.path, created);
  return created;
}

function checkForOtherStore(anchor, appRoot, dataHome) {
  const defaultHome = canonicalStoreDirectory(anchor.defaults.zymailHome, { allowMissing: true });
  const defaultApp = canonicalStoreDirectory(anchor.defaults.appRoot, { allowMissing: true });
  if ((dataHome !== defaultHome && hasData(defaultHome)) || (appRoot !== defaultApp && readActive(usePaths(anchor.defaults)))) {
    throw installationConflict("Coremail found multiple possible installations or data directories");
  }
  return { defaultHome, defaultApp };
}

async function withInstallationLocationLock({ userContext, signal }, run) {
  signal?.throwIfAborted();
  const anchor = installationAnchor(userContext);
  const directory = canonicalStoreDirectory(anchor.defaults.appRoot, { allowMissing: true });
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lockPath = join(directory, "coremail-install-location.sqlite3");
  try {
    // Close only a newly created descriptor. Closing another descriptor for an
    // existing SQLite file can drop this process's advisory locks on POSIX.
    const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    closeSync(fd);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const stat = lstatSync(lockPath);
  if (!stat.isFile() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) {
    throw installationConflict();
  }
  assertWindowsStoreAccess([directory, lockPath]);

  // SQLite owns this lock for the lifetime of the process, including crashes.
  // Use a nonblocking attempt so another initializer can release it while this one awaits.
  const deadline = performance.now() + 30_000;
  while (true) {
    signal?.throwIfAborted();
    const db = new DatabaseSync(lockPath, { timeout: 0 });
    try {
      db.exec("BEGIN EXCLUSIVE");
    } catch (error) {
      db.close();
      if (error.errcode !== 5) throw error;
      if (performance.now() >= deadline) {
        throw Object.assign(new Error("Another Coremail installation is active"), { code: "INSTALL_IN_PROGRESS" });
      }
      await delay(25, undefined, { signal });
      continue;
    }
    try {
      return await run(anchor);
    } finally {
      db.close();
    }
  }
}

export function claimInstallation({ userContext, verifiedInstallation, signal }) {
  return withInstallationLocationLock({ userContext, signal }, anchor => claimUnderLock(anchor, userContext, verifiedInstallation));
}

function activeClaim(paths, active) {
  return {
    kind: "active", appRoot: paths.appRoot, dataHome: paths.zymailHome,
    version: active.identity.version, packageSha256: active.package_sha256,
  };
}

/** The standard installer calls this after checking its package and before taking the per-store lock. */
export function withStandardInstallation({ userContext, paths, signal }, run) {
  return withInstallationLocationLock({ userContext, signal }, async anchor => {
    const appRoot = canonicalStoreDirectory(paths.appRoot, { allowMissing: true });
    const dataHome = canonicalStoreDirectory(paths.zymailHome, { allowMissing: true });
    const location = readStoreLocation({ userContext });
    if (location) {
      if (location.app_root !== appRoot || location.data_home !== dataHome) throw installationConflict();
      return run(location);
    }
    checkForOtherStore(anchor, appRoot, dataHome);

    const active = readActive(paths);
    if (active?.package_sha256) {
      return run(claimUnderLock(anchor, userContext, activeClaim(paths, active)));
    }
    if (!active && !hasData(dataHome) && readManagedInstallSource({ paths }).status === "fresh") {
      return run(claimUnderLock(anchor, userContext, { kind: "new", appRoot, dataHome }, { standard: true }));
    }

    // A legacy installation can pass the standard upgrade checks even when it
    // has no release identity on disk yet. Bind it only once those checks and
    // activation have established a versioned installation.
    const result = await run();
    if (["ready", "needs_user_action"].includes(result?.status)) {
      const installed = readActive(paths);
      if (installed?.package_sha256) claimUnderLock(anchor, userContext, activeClaim(paths, installed));
    }
    return result;
  });
}
