import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { installPaths, isWindowsUncPath } from "./paths.js";

export const STORE_LOCATION_FILE = "coremail-installation-v1.json";
export const STORE_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const RECORD_FIELDS = ["schema", "store_id", "user_home", "app_root", "data_home"];
const READ_LIMIT = 32 * 1024;
let upgradeWorkspace;

export function installationConflict(message = "The Coremail installation or data directory could not be verified") {
  return Object.assign(new Error(message), { code: "MANAGED_INSTALLATION_CONFLICT" });
}

export function localInstallationUser() {
  return { home: homedir(), localAppData: process.env.LOCALAPPDATA, platform: process.platform };
}

function assertLocalAbsolute(path) {
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0")
    || (process.platform === "win32" && (!/^[a-z]:[/\\]/iu.test(path) || isWindowsUncPath(path)))) {
    throw installationConflict();
  }
}

function assertOwnedStat(stat, { directory = false } = {}) {
  if (directory ? !stat.isDirectory() : !stat.isFile()) throw installationConflict();
  const uid = process.getuid?.();
  if (uid !== undefined && (stat.uid !== uid || (stat.mode & (directory ? 0o022 : 0o077)) !== 0)) {
    throw installationConflict();
  }
}

/** Resolve aliases before binding ownership. A missing leaf is safe only below an owned local directory. */
export function canonicalStoreDirectory(path, { allowMissing = false } = {}) {
  assertLocalAbsolute(path);
  const full = resolve(path);
  try {
    const actual = realpathSync(full);
    assertOwnedStat(lstatSync(actual), { directory: true });
    return actual;
  } catch (error) {
    if (error.code !== "ENOENT" || !allowMissing || dirname(full) === full) throw installationConflict();
    try {
      // A peer installer may have created the directory since realpath failed.
      // A dangling link or junction still fails the directory check.
      assertOwnedStat(lstatSync(full), { directory: true });
      return canonicalStoreDirectory(full);
    } catch (missing) {
      if (missing.code !== "ENOENT") throw installationConflict();
    }
    return join(canonicalStoreDirectory(dirname(full), { allowMissing: true }), basename(full));
  }
}

/** Compare Windows aliases by directory identity, including on case-sensitive volumes. */
export function sameLocalDirectory(left, right) {
  if (left === right) return true;
  if (process.platform !== "win32") return false;
  assertLocalAbsolute(left);
  assertLocalAbsolute(right);
  try {
    const a = lstatSync(left, { bigint: true });
    const b = lstatSync(right, { bigint: true });
    return a.isDirectory() && b.isDirectory() && a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
}

/** Windows needs the current account's ACL rather than POSIX mode bits. */
export function assertWindowsStoreAccess(paths, { privateRead = false } = {}) {
  if (process.platform !== "win32") return;
  const script = String.raw`
    $ErrorActionPreference = 'Stop'
    $PSModuleAutoloadingPreference = 'None'
    Import-Module Microsoft.PowerShell.Management, Microsoft.PowerShell.Security, Microsoft.PowerShell.Utility
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $user = $identity.User.Value
    $administrators = 'S-1-5-32-544'
    $trusted = @($user, 'S-1-5-18', $administrators)
    $owners = @($user)
    # An elevated token can create files owned by the local Administrators group.
    if ($identity.Owner.Value -eq $administrators) { $owners += $administrators }
    $restricted = 0x500D0156
    if ($env:COREMAIL_STORE_PRIVATE_READ -eq '1') { $restricted = 0x001F01FF }
    foreach ($path in (ConvertFrom-Json $env:COREMAIL_STORE_PATHS)) {
      $drive = New-Object System.IO.DriveInfo ([IO.Path]::GetPathRoot($path))
      if ($drive.DriveType -ne [IO.DriveType]::Fixed) { exit 2 }
      if (!(Test-Path -LiteralPath $path)) { continue }
      $acl = Get-Acl -LiteralPath $path
      if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $owners) { exit 3 }
      foreach ($entry in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
        if ($entry.AccessControlType -eq 'Allow' -and $entry.IdentityReference.Value -notin $trusted -and
          ([int64]$entry.FileSystemRights -band $restricted) -ne 0) { exit 4 }
      }
    }
    exit 0`;
  const shellDir = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0");
  // A cold start can spend time discovering optional modules in an isolated profile.
  const result = spawnSync(join(shellDir, "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
      env: { ...process.env, PSModulePath: join(shellDir, "Modules"),
        COREMAIL_STORE_PATHS: JSON.stringify(paths), COREMAIL_STORE_PRIVATE_READ: privateRead ? "1" : "0" },
      stdio: "ignore", timeout: 10_000, windowsHide: true,
    });
  if (result.status === 0) return;
  if (result.error?.code === "ETIMEDOUT") throw installationConflict("Checking Coremail storage permissions on Windows timed out");
  if (result.status === 2) throw installationConflict("Coremail requires storage on a fixed local Windows disk");
  if (result.status === 3) throw installationConflict("The current Windows user must own the Coremail storage");
  if (result.status === 4) throw installationConflict("The Coremail storage grants access to another Windows identity");
  throw installationConflict("Coremail could not check Windows storage permissions");
}

export function installationAnchor(userContext = localInstallationUser()) {
  const { home, localAppData, platform = process.platform } = userContext;
  if (platform !== process.platform) throw installationConflict();
  const userHome = canonicalStoreDirectory(home);
  const defaults = installPaths({ home: userHome, localAppData, platform });
  return { userHome, defaults, path: join(defaults.appRoot, STORE_LOCATION_FILE) };
}

function readBoundedLocation(path) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    assertOwnedStat(stat);
    if (stat.size < 1 || stat.size > READ_LIMIT) throw installationConflict();
    const data = Buffer.alloc(stat.size + 1);
    const length = readSync(fd, data, 0, data.length, 0);
    if (length !== stat.size) throw installationConflict();
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, length)));
  } finally {
    closeSync(fd);
  }
}

export function readStoreLocation({ userContext } = {}) {
  const user = userContext ?? localInstallationUser();
  const defaults = installPaths(user);
  const path = join(defaults.appRoot, STORE_LOCATION_FILE);
  let stat;
  try { stat = lstatSync(path); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw installationConflict();
  }

  try {
    const anchor = installationAnchor(user);
    assertOwnedStat(stat);
    const anchorDirectory = canonicalStoreDirectory(anchor.defaults.appRoot);
    assertWindowsStoreAccess([anchorDirectory, anchor.path]);
    const location = readBoundedLocation(join(anchorDirectory, STORE_LOCATION_FILE));
    if (!location || typeof location !== "object" || Object.keys(location).length !== RECORD_FIELDS.length
      || !RECORD_FIELDS.every(key => Object.hasOwn(location, key)) || location.schema !== "coremail-installation-v1"
      || !STORE_ID.test(location.store_id) || !sameLocalDirectory(location.user_home, anchor.userHome)
      || canonicalStoreDirectory(location.app_root, { allowMissing: true }) !== location.app_root
      || canonicalStoreDirectory(location.data_home, { allowMissing: true }) !== location.data_home) {
      throw installationConflict();
    }
    assertWindowsStoreAccess([location.app_root, location.data_home]);
    return location;
  } catch {
    throw installationConflict();
  }
}

export function resolveStoreHome(raw, location, home = homedir()) {
  // An empty override can be a failed sandbox setup. It must fail before
  // opening the normal mailbox.
  if (raw !== undefined && raw.trim() === "") {
    throw new Error(
      "ZYMAIL_HOME is set but empty. Refusing to fall back to the real mailbox at "
      + "`" + resolve(home, ".zymail") + "`. Set it to a directory, or unset it to use the default.",
    );
  }
  if (!location) return raw === undefined ? resolve(home, ".zymail") : resolve(raw.trim());
  if (raw !== undefined && canonicalStoreDirectory(resolve(raw.trim()), { allowMissing: true }) !== location.data_home) {
    throw installationConflict("ZYMAIL_HOME does not match the Coremail installation's data directory");
  }
  return location.data_home;
}

/** The installed upgrade child binds its validated job before loading migrations. */
export function bindUpgradeWorkspace(dataHome, jobRoot) {
  const location = readStoreLocation();
  if (!location) return;
  const home = canonicalStoreDirectory(dataHome);
  const workspace = canonicalStoreDirectory(jobRoot);
  if (location.data_home !== home || dirname(workspace) !== join(home, "data", "upgrade", "jobs")) {
    throw installationConflict("The upgrade workspace does not belong to the Coremail installation");
  }
  upgradeWorkspace = workspace;
}

export function resolveProcessStoreHome(raw) {
  return upgradeWorkspace ?? resolveStoreHome(raw, readStoreLocation());
}
