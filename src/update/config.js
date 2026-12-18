import { execFileSync } from "node:child_process";
import { createHash, createPublicKey } from "node:crypto";
import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { join, posix, win32 } from "node:path";

import {
  CHANNEL_ID, RELEASE_SHA256, REGISTRY_TRANSPORT_HTTPS, REGISTRY_TRANSPORT_MANAGED_HTTP,
  channelUtcMillis, isPositiveSafeInteger, isUpdateChannelTag,
} from "../release/channel-manifest.js";
import { parseStableVersion } from "../upgrade/policy.js";
import { readPublicUpdateBinding } from "./channel-binding.js";
import { readActiveReleaseRuntime } from "./install-source.js";

const MAX_CONFIG_BYTES = 32 * 1024;
const CREDENTIAL_SERVICE = "zy-mail-update";
const DISABLED = Object.freeze({ enabled: false, channel: null });
const CONFIG_PROVENANCE = new WeakMap();
const CHANNEL_STATE_PATHS = new WeakMap();
const POLICY_DIGESTS = new WeakMap();
const POSIX_PATHS = new Map([
  ["darwin", "/Library/Application Support/Zy-Mail/updates.json"],
  ["linux", "/etc/zy-mail/updates.json"],
]);
export const MANAGED_UPDATE_POLICY_FIELDS = Object.freeze([
  "enabled", "channel", "index_tag", "registry_url", "node_path", "npm_path", "trusted_keys", "ca_file",
  "proxy", "credential", "dependency_registry_url", "chromium_mirror_url",
  "registry_transport", "profile_id", "channel_trusted_keys", "trust_epoch", "min_sequence",
  "min_app_version", "trust_not_after", "revoked_key_ids", "revoked_index_sha256",
]);
const FIELDS = new Set(MANAGED_UPDATE_POLICY_FIELDS);
export const BUNDLED_UPDATE_PROFILE = "config/update-channel.json";
export const BUNDLED_UPDATE_CA = "config/update-channel-ca.pem";
const BUNDLED_FIELDS = new Set([
  "schema_version", "channel", "index_tag", "registry_url", "trusted_keys", "custom_ca",
  "proxy", "credential", "dependency_registry_url", "chromium_mirror_url",
  "registry_transport", "profile_id",
]);
const HTTP_TRUST_FIELDS = [
  "channel_trusted_keys", "trust_epoch", "min_sequence", "min_app_version", "trust_not_after",
  "revoked_key_ids", "revoked_index_sha256",
];
const ACCOUNT = /^[A-Za-z0-9._@-]{1,128}$/;
const PUBLIC_PEM = /^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----(?:\r?\n)?$/;
const MAC_READ_RIGHTS = new Set([
  "read", "list", "search", "execute", "readattr", "readextattr", "readsecurity", "synchronize",
  "file_inherit", "directory_inherit", "limit_inherit", "only_inherit", "inherited",
]);

// This operating-system alias avoids per-user drive mappings and executable
// lookup through PATH or a caller-provided SystemRoot. Resolve it before spawn.
const WINDOWS_POWERSHELL = "\\\\?\\GLOBALROOT\\SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

export const WINDOWS_READER = String.raw`
$ErrorActionPreference = 'Stop'
$trustedOwners = @(
  'S-1-5-18',
  'S-1-5-32-544',
  'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
)

function Assert-ManagedAcl($path, $directory, $ancestor) {
  if ($directory) { $security = [IO.Directory]::GetAccessControl($path) }
  else { $security = [IO.File]::GetAccessControl($path) }

  $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($security.GetSecurityDescriptorBinaryForm(), 0)
  if ($trustedOwners -notcontains $descriptor.Owner.Value -or $null -eq $descriptor.DiscretionaryAcl) {
    throw 'Untrusted owner or DACL'
  }
  # Generic write/all, delete, delete-child, write-owner, and write-DACL are
  # unsafe throughout the path. ProgramData and other ancestors may permit
  # sibling creation and attribute writes. The managed directory and file
  # additionally disallow write data, append data, write attributes and EA.
  $dangerous = 0x500d0040
  if (-not $ancestor) { $dangerous = $dangerous -bor 0x116 }
  foreach ($ace in $descriptor.DiscretionaryAcl) {
    # Windows PowerShell 5.1 needs integer operands for byte-backed AceFlags.
    if ([int]$ace.AceFlags -band [int][Security.AccessControl.AceFlags]::InheritOnly) { continue }
    if ($ace -isnot [Security.AccessControl.QualifiedAce]) { throw 'Unsupported ACE' }
    if ($ace.AceQualifier -eq 'AccessAllowed' -and ($ace.AccessMask -band $dangerous) -and
        $trustedOwners -notcontains $ace.SecurityIdentifier.Value) {
      throw 'Untrusted write access'
    }
  }
}

function Test-ManagedPath($path, $allowMissing) {
  # Accept fixed local volumes. Mapped drives, junctions and symlinks can
  # redirect the check to a path managed by a different security principal.
  if ($path -notmatch '^[A-Za-z]:\\' -or [IO.Path]::GetFullPath($path) -ne $path) {
    throw 'Path must be canonical and local'
  }
  $root = [IO.Path]::GetPathRoot($path)
  if ([IO.DriveInfo]::new($root).DriveType -ne 'Fixed') { throw 'Drive is not local' }
  $parts = $path.Substring($root.Length).Split([char]92)
  $current = $root
  $ancestors = [Collections.Generic.List[string]]::new()
  for ($i = -1; $i -lt $parts.Length; $i++) {
    if ($i -ge 0) { $current = [IO.Path]::Combine($current, $parts[$i]) }
    try { $attributes = [IO.File]::GetAttributes($current) }
    catch {
      $failure = $_.Exception.GetBaseException()
      if ($allowMissing -and ($failure -is [IO.FileNotFoundException] -or $failure -is [IO.DirectoryNotFoundException])) {
        return $false
      }
      throw
    }
    $isDirectory = $i -lt ($parts.Length - 1)
    if (($attributes -band [IO.FileAttributes]::ReparsePoint) -or
        [bool]($attributes -band [IO.FileAttributes]::Directory) -ne $isDirectory) {
      throw 'Unexpected managed path entry'
    }
    $ancestor = $i -lt ($parts.Length - 2)
    Assert-ManagedAcl $current $isDirectory $ancestor
    if ($ancestor) { $ancestors.Add($current) }
  }
  # Recheck earlier ancestors after the protected descendants exist. A
  # nonempty directory cannot be converted into a reparse point (MS-FSA
  # 2.1.5.10.37), and the ACLs above prevent descent entries being removed.
  foreach ($checked in $ancestors) {
    if ([IO.File]::GetAttributes($checked) -band [IO.FileAttributes]::ReparsePoint) {
      throw 'Unexpected managed path entry'
    }
  }
  return $true
}

try {
  if ($encodedPath) { $path = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encodedPath)) }
  else {
    $programData = [Environment]::GetFolderPath([Environment+SpecialFolder]::CommonApplicationData)
    if (-not $programData) { throw 'CommonApplicationData unavailable' }
    $leaf = if ($readOfflineInstallReceipt) { 'offline-install.json' } else { 'updates.json' }
    $path = [IO.Path]::Combine($programData, 'Zy-Mail', $leaf)
  }
  if (-not (Test-ManagedPath $path (-not $certificate))) {
    [Console]::WriteLine('MISSING')
  } elseif ($certificate) {
    [Console]::WriteLine('TRUSTED')
  } else {
    $file = [IO.File]::Open($path, 'Open', 'Read', 'Read')
    try {
      if ($file.Length -lt 1 -or $file.Length -gt 32768) { [Console]::WriteLine('INVALID') }
      else {
        $reader = [IO.BinaryReader]::new($file)
        $bytes = $reader.ReadBytes([int]$file.Length)
        [Console]::WriteLine('OK:' + [Convert]::ToBase64String($bytes))
      }
    } finally { $file.Dispose() }
  }
} catch {
  [Console]::WriteLine('UNSAFE')
}
`;

function invalid(field) {
  throw Object.assign(new Error("Invalid managed update configuration: " + field), { code: "UPDATE_CONFIG_INVALID" });
}

function untrusted() {
  throw Object.assign(new Error("Managed update configuration must be readable and administrator-controlled"),
    { code: "UPDATE_CONFIG_UNTRUSTED" });
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseEndpoint(value, field, { proxy = false, protocol = "https:" } = {}) {
  if (typeof value !== "string" || value.length > 4096 || /[\s\\?#%\x00-\x1f\x7f]/u.test(value)) invalid(field);
  const raw = /^(https?):\/\/[^/@]+(\/.*)?$/u.exec(value);
  const url = URL.parse(value);
  if (!raw || !url || url.username || url.password || (!proxy && url.protocol !== protocol)) invalid(field);
  const parts = (raw[2] ?? "/").slice(1).split("/");
  if (parts.at(-1) === "") parts.pop();
  if (parts.some((part) => !/^[A-Za-z0-9@._~-]+$/.test(part) || part === "." || part === "..")
      || (proxy && parts.length > 0)) invalid(field);
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url.href;
}

function isLocalAbsolute(path, platform) {
  if (typeof path !== "string" || path.length > 4096 || /[\x00-\x1f\x7f]/u.test(path)) return false;
  if (platform === "win32") {
    return /^[A-Za-z]:\\/.test(path) && win32.normalize(path) === path
      && !/[:"<>|?*]/.test(path.slice(2)) && !path.split("\\").slice(1).some((part) => /[ .]$/.test(part));
  }
  return posix.isAbsolute(path) && posix.normalize(path) === path;
}

function parsePath(value, field, platform) {
  if (!isLocalAbsolute(value, platform)) invalid(field);
  return value;
}

function parseKeys(value, field = "trusted_keys") {
  if (!isRecord(value)) invalid(field);
  const entries = Object.entries(value);
  if (entries.length < 1 || entries.length > 16) invalid(field);
  for (const [id, pem] of entries) {
    if (!CHANNEL_ID.test(id) || typeof pem !== "string" || !PUBLIC_PEM.test(pem)) invalid(field);
    try {
      if (createPublicKey(pem).asymmetricKeyType !== "ed25519") invalid(field);
    } catch {
      invalid(field);
    }
  }
  return Object.freeze(Object.fromEntries(entries));
}

function parseCredential(value) {
  if (value == null) return null;
  if (!isRecord(value) || Object.keys(value).length !== 2 || !Object.hasOwn(value, "service")
      || !Object.hasOwn(value, "account") || value.service !== CREDENTIAL_SERVICE
      || typeof value.account !== "string" || !ACCOUNT.test(value.account)) invalid("credential");
  return Object.freeze({ service: value.service, account: value.account });
}

function parseSource(config) {
  if (!isUpdateChannelTag(config.channel, config.index_tag)) invalid("channel or index_tag");
  const transport = Object.hasOwn(config, "registry_transport") ? config.registry_transport : REGISTRY_TRANSPORT_HTTPS;
  const managedHttp = transport === REGISTRY_TRANSPORT_MANAGED_HTTP;
  if (!managedHttp && transport !== REGISTRY_TRANSPORT_HTTPS) invalid("registry_transport");
  if ((managedHttp || Object.hasOwn(config, "profile_id"))
      && (typeof config.profile_id !== "string" || !CHANNEL_ID.test(config.profile_id))) invalid("profile_id");
  if (managedHttp && (config.channel !== "production" || config.proxy != null || config.credential != null
      || config.ca_file != null || config.custom_ca === true)) invalid("managed HTTP requires anonymous production reads");
  return {
    channel: config.channel,
    indexTag: config.index_tag,
    registryUrl: parseEndpoint(config.registry_url, "registry_url", { protocol: managedHttp ? "http:" : "https:" }),
    ...(Object.hasOwn(config, "registry_transport") && { registryTransport: transport }),
    ...(config.profile_id !== undefined && { profileId: config.profile_id }),
    trustedKeys: parseKeys(config.trusted_keys),
    credential: parseCredential(config.credential),
    proxy: config.proxy == null ? null : parseEndpoint(config.proxy, "proxy", { proxy: true }),
    dependencyRegistryUrl: config.dependency_registry_url == null
      ? null : parseEndpoint(config.dependency_registry_url, "dependency_registry_url"),
    chromiumMirrorUrl: config.chromium_mirror_url == null
      ? null : parseEndpoint(config.chromium_mirror_url, "chromium_mirror_url"),
  };
}

function parseRevocations(config, field, pattern) {
  const values = Object.hasOwn(config, field) ? config[field] : [];
  if (!Array.isArray(values) || values.length > 128 || new Set(values).size !== values.length
      || values.some((value) => typeof value !== "string" || !pattern.test(value))) invalid(field);
  return Object.freeze(values);
}

function parseHttpTrust(config, source) {
  if (source.registryTransport !== REGISTRY_TRANSPORT_MANAGED_HTTP) {
    if (HTTP_TRUST_FIELDS.some((field) => Object.hasOwn(config, field))) invalid("HTTP release channel trust");
    return {};
  }
  const channelTrustedKeys = parseKeys(config.channel_trusted_keys, "channel_trusted_keys");
  const keyIdentity = (key) => createPublicKey(key).export({ format: "der", type: "spki" }).toString("base64");
  const indexKeys = new Set(Object.values(source.trustedKeys).map(keyIdentity));
  if (Object.values(channelTrustedKeys).some((key) => indexKeys.has(keyIdentity(key)))) invalid("channel_trusted_keys");
  if (!isPositiveSafeInteger(config.trust_epoch)) invalid("trust_epoch");
  if (!isPositiveSafeInteger(config.min_sequence)) invalid("min_sequence");
  try { parseStableVersion(config.min_app_version); } catch { invalid("min_app_version"); }
  if (!Number.isFinite(channelUtcMillis(config.trust_not_after))) invalid("trust_not_after");
  return {
    channelTrustedKeys,
    trustEpoch: config.trust_epoch,
    minSequence: config.min_sequence,
    minAppVersion: config.min_app_version,
    trustNotAfter: config.trust_not_after,
    revokedKeyIds: parseRevocations(config, "revoked_key_ids", CHANNEL_ID),
    revokedIndexSha256: parseRevocations(config, "revoked_index_sha256", RELEASE_SHA256),
  };
}

function parseJson(bytes) {
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { invalid("expected UTF-8 JSON"); }
}

function parseConfig(bytes, platform, nodePath) {
  const config = parseJson(bytes);
  if (!isRecord(config) || typeof config.enabled !== "boolean"
      || Object.keys(config).some((field) => !FIELDS.has(field))) {
    invalid("unexpected or missing fields");
  }
  if (!config.enabled && Object.keys(config).length === 1) return DISABLED;
  const source = parseSource(config);
  const hasNode = Object.hasOwn(config, "node_path");
  if (hasNode !== Object.hasOwn(config, "npm_path")) invalid("node_path and npm_path must be supplied together");
  const selectedNode = parsePath(hasNode ? config.node_path : nodePath, "node_path", platform);
  const result = Object.freeze({
    enabled: config.enabled,
    ...source,
    ...parseHttpTrust(config, source),
    nodePath: selectedNode,
    npmPath: hasNode ? parsePath(config.npm_path, "npm_path", platform) : adjacentNpm(selectedNode, platform),
    caFile: config.ca_file == null ? null : parsePath(config.ca_file, "ca_file", platform),
  });
  return config.enabled ? result : DISABLED;
}

export function parseBundledUpdateProfile(profile) {
  if (!isRecord(profile) || profile.schema_version !== 1 || typeof profile.custom_ca !== "boolean"
      || Object.keys(profile).some((field) => !BUNDLED_FIELDS.has(field))) {
    invalid("bundled update profile");
  }
  return parseSource(profile);
}

function requireBundledFile(path, { optional = false } = {}) {
  let stat;
  try { stat = lstatSync(path); }
  catch (error) {
    if (optional && error.code === "ENOENT") return false;
    invalid("bundled update file");
  }
  if (!stat.isFile() || stat.size < 1 || stat.size > MAX_CONFIG_BYTES || realpathSync(path) !== path) {
    invalid("bundled update file");
  }
  return true;
}

export function adjacentNpm(nodePath, platform) {
  const pathApi = platform === "win32" ? win32 : posix;
  const path = pathApi.join(pathApi.dirname(nodePath), platform === "win32" ? "npm.cmd" : "npm");
  try {
    accessSync(path, platform === "win32" ? constants.F_OK : constants.X_OK);
    return statSync(path).isFile() ? path : null;
  } catch {
    return null;
  }
}

function readActiveUpdateProfile(installPaths, nodePath, platform) {
  let runtime;
  try { runtime = readActiveReleaseRuntime(installPaths); } catch { return DISABLED; }
  if (!runtime) return DISABLED;

  const path = join(runtime.packageRoot, BUNDLED_UPDATE_PROFILE);
  if (!requireBundledFile(path, { optional: true })) return DISABLED;
  const profile = parseJson(readFileSync(path));
  const source = parseBundledUpdateProfile(profile);
  if (source.registryTransport === REGISTRY_TRANSPORT_MANAGED_HTTP) return DISABLED;
  const caFile = profile.custom_ca ? join(runtime.packageRoot, BUNDLED_UPDATE_CA) : null;
  if (caFile) requireBundledFile(caFile);
  const config = Object.freeze({
    enabled: true,
    ...source,
    indexTag: readPublicUpdateBinding({ installPaths, source }) ?? source.indexTag,
    nodePath: parsePath(nodePath, "node_path", platform),
    npmPath: adjacentNpm(nodePath, platform),
    caFile,
  });
  CONFIG_PROVENANCE.set(config, "active-package");
  return config;
}

function checkMacAcl(path, execFile) {
  let output;
  try {
    output = execFile("/bin/ls", ["-lde", path], { encoding: "utf8", env: { LC_ALL: "C" }, maxBuffer: 32 * 1024, timeout: 3000 });
  } catch {
    untrusted();
  }
  for (const rule of output.trimEnd().split("\n").slice(1)) {
    const match = /^\s*\d+:\s+.+?\s+(allow|deny)\s+([a-z_,]+)$/u.exec(rule);
    if (!match || (match[1] === "allow" && match[2].split(",").some((right) => !MAC_READ_RIGHTS.has(right)))) untrusted();
  }
}

function checkPosixPath(path, { platform, trustRoot, administratorUid, execFile }, { missing = false } = {}) {
  if (!isLocalAbsolute(path, platform) || !isLocalAbsolute(trustRoot, platform)) untrusted();
  const relative = posix.relative(trustRoot, path);
  if (!relative || relative === ".." || relative.startsWith("../")) untrusted();
  const parts = relative.split("/");
  let current = trustRoot;
  for (let index = -1; index < parts.length; index++) {
    if (index >= 0) current = posix.join(current, parts[index]);
    let stat;
    try { stat = lstatSync(current); } catch (error) {
      if (missing && error.code === "ENOENT") return null;
      untrusted();
    }
    const file = index === parts.length - 1;
    if (stat.uid !== administratorUid || (stat.mode & 0o022) || !(file ? stat.isFile() : stat.isDirectory())) untrusted();
    if (platform === "darwin") checkMacAcl(current, execFile);
    if (file) return stat;
  }
}

function readPosixConfig(path, options) {
  const before = checkPosixPath(path, options, { missing: true });
  if (!before) return null;
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.ino !== before.ino || opened.dev !== before.dev
        || opened.uid !== options.administratorUid || (opened.mode & 0o022)) untrusted();
    const content = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    let length = 0;
    let read;
    while (length < content.length && (read = readSync(fd, content, length, content.length - length, null)) > 0) length += read;
    return content.subarray(0, length);
  } catch {
    untrusted();
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function resolveSystemPowerShell(realpath = realpathSync.native) {
  const executable = realpath(WINDOWS_POWERSHELL);
  if (!isLocalAbsolute(executable, "win32")) untrusted();
  return executable;
}

function windowsResult(path, options, certificate = false) {
  if (path != null && !isLocalAbsolute(path, "win32")) untrusted();
  let output;
  try {
    const executable = resolveSystemPowerShell(options.realpath);
    const systemRoot = win32.resolve(executable, "../../../..");
    const encodedPath = path == null ? "" : Buffer.from(path, "utf8").toString("base64");
    const encoded = Buffer.from("$encodedPath = '" + encodedPath + "'\n$certificate = $"
      + (certificate ? "true" : "false") + "\n$readOfflineInstallReceipt = $"
      + (options.offlineInstallReceipt ? "true" : "false") + "\n" + WINDOWS_READER, "utf16le").toString("base64");
    output = options.execFile(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
      cwd: win32.dirname(executable),
      env: { SystemRoot: systemRoot, WINDIR: systemRoot, SystemDrive: systemRoot.slice(0, 2) },
      encoding: "utf8", timeout: 10_000, maxBuffer: MAX_CONFIG_BYTES * 2, windowsHide: true,
    }).trim();
  } catch {
    untrusted();
  }
  return output;
}

function readWindowsConfig(path, options) {
  const result = windowsResult(path, options);
  if (result === "MISSING") return null;
  if (result === "INVALID") invalid("invalid file size");
  if (!/^OK:[A-Za-z0-9+/]+={0,2}$/.test(result)) untrusted();
  return Buffer.from(result.slice(3), "base64");
}

/** Prefer administrator policy, then the active package and an optional shipped launcher profile. */
export function readManagedUpdateConfig({
  platform = process.platform, configPath, trustRoot = "/", administratorUid = 0,
  execFile = execFileSync, realpath = realpathSync.native,
  installPaths, nodePath = process.execPath, readFallback,
} = {}) {
  const options = { platform, trustRoot, administratorUid, execFile, realpath };
  const windows = platform === "win32";
  const path = configPath ?? POSIX_PATHS.get(platform);
  if (!windows && !POSIX_PATHS.has(platform)) return DISABLED;
  const bytes = windows ? readWindowsConfig(path, options) : readPosixConfig(path, options);
  if (bytes === null) {
    const active = installPaths ? readActiveUpdateProfile(installPaths, nodePath, platform) : DISABLED;
    if (active.enabled || !readFallback) return active;
    const fallback = readFallback();
    return fallback?.registryTransport === REGISTRY_TRANSPORT_MANAGED_HTTP ? DISABLED : fallback;
  }
  if (bytes.length < 1 || bytes.length > MAX_CONFIG_BYTES) invalid("invalid file size");

  const parsed = parseConfig(bytes, platform, nodePath);
  const config = parsed === DISABLED ? Object.freeze({ ...DISABLED }) : parsed;
  if (config.caFile) {
    if (windows) {
      if (windowsResult(config.caFile, options, true) !== "TRUSTED") untrusted();
    } else {
      checkPosixPath(config.caFile, options);
    }
  }
  CONFIG_PROVENANCE.set(config, "device-policy");
  POLICY_DIGESTS.set(config, createHash("sha256").update(bytes).digest("hex"));
  if (config.registryTransport === REGISTRY_TRANSPORT_MANAGED_HTTP && isLocalAbsolute(installPaths?.data, platform)) {
    const pathApi = windows ? win32 : posix;
    CHANNEL_STATE_PATHS.set(config, pathApi.join(installPaths.data, "managed-channel.sqlite"));
  }
  return config;
}

/** Read the software-center authorization beside the administrator update policy. */
export function readManagedOfflineInstallReceipt({
  platform = process.platform, configPath, trustRoot = "/", administratorUid = 0,
  execFile = execFileSync, realpath = realpathSync.native,
} = {}) {
  const options = { platform, trustRoot, administratorUid, execFile, realpath, offlineInstallReceipt: true };
  let bytes;
  if (platform === "win32") bytes = readWindowsConfig(configPath, options);
  else {
    const policyPath = POSIX_PATHS.get(platform);
    if (!policyPath) return null;
    const path = configPath ?? posix.join(posix.dirname(policyPath), "offline-install.json");
    bytes = readPosixConfig(path, options);
  }
  if (bytes && (bytes.length < 1 || bytes.length > MAX_CONFIG_BYTES)) invalid("invalid file size");
  return bytes;
}

export function getUpdateConfigProvenance(config) {
  return CONFIG_PROVENANCE.get(config) ?? null;
}

export function getManagedUpdatePolicySha256(config) {
  return POLICY_DIGESTS.get(config) ?? null;
}

export function hasManagedHttpPolicy(config) {
  return config?.registryTransport === REGISTRY_TRANSPORT_MANAGED_HTTP
    && getUpdateConfigProvenance(config) === "device-policy";
}

export function managedHttpStatePath(config) {
  return CHANNEL_STATE_PATHS.get(config);
}
