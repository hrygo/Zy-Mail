import { createHash, randomUUID, sign, verify } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";

import { zipSync, unzipSync } from "fflate";

import { withInstallLock } from "../install/lock.js";
import { replacePath } from "../install/atomic.js";
import { paths } from "../paths.js";
import {
  RecipientPolicyError,
  getPolicyStatus,
  loadRecipientPolicy,
  readRecipientPolicyDocument,
  validateRecipientPolicyDocument,
} from "./recipient-policy.js";
import { validateProductProfileDocument } from "../product-profile.js";
import { comparePolicyVersions } from "./version.js";

const PACKAGE_KIND = "zymail-private-policy";
const PACKAGE_SCHEMA_VERSION = 1;
const POLICY_FILE = "recipient-policy.json";
const PROFILE_FILE = "product-profile.json";
const MANIFEST_FILE = "manifest.json";
const SIGNATURE_FILE = "signature.ed25519";
const CURRENT_FILE = "current.json";
const MAX_PACKAGE_BYTES = 2 * 1024 * 1024;
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function fail(code, message, options = {}) {
  throw new RecipientPolicyError(code, message, options);
}

function bytesOf(value) {
  return value instanceof Uint8Array ? value : new Uint8Array(value);
}

function sha256(value) {
  return createHash("sha256").update(bytesOf(value)).digest("hex");
}

function jsonBytes(value) {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function signaturePayload(manifest) {
  const unsigned = { ...manifest };
  delete unsigned.signature;
  return jsonBytes(unsigned);
}

function isWithin(candidate, root) {
  return candidate === root || candidate.startsWith(root + sep);
}

function existingRealPath(value) {
  try {
    return realpathSync(value);
  } catch {
    const absolute = resolve(value);
    try {
      return resolve(realpathSync(dirname(absolute)), basename(absolute));
    } catch {
      return absolute;
    }
  }
}

function assertOutsideRepository(candidatePath, repositoryRoot, label) {
  const candidate = existingRealPath(candidatePath);
  const root = existingRealPath(repositoryRoot);
  if (isWithin(candidate, root)) fail("POLICY_SOURCE_IN_REPOSITORY", `${label} must be outside the source repository`);
}

function safeVersionPath(root, version) {
  if (!VERSION_PATTERN.test(version)) fail("POLICY_INVALID", "policy version is invalid");
  const path = resolve(root, version);
  if (!isWithin(path, resolve(root))) fail("POLICY_INVALID", "policy version path is invalid");
  return path;
}

function parseJson(bytes, label) {
  try {
    return JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch (error) {
    fail("POLICY_PACKAGE_INVALID", `${label} is not valid JSON`, { cause: error });
  }
}

function isoTimestamp(value, label) {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) fail("POLICY_PACKAGE_INVALID", `${label} is invalid`);
  return value;
}

function timestampMs(value, label) {
  isoTimestamp(value, label);
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) fail("POLICY_PACKAGE_INVALID", `${label} is invalid`);
  return parsed;
}

function checkTimeValue(value, label) {
  const parsed = value instanceof Date ? value.getTime() : new Date(value).getTime();
  if (!Number.isFinite(parsed)) fail("POLICY_PACKAGE_INVALID", `${label} is invalid`);
  return parsed;
}

function readSourcePolicy(inputDir) {
  const sourcePath = resolve(inputDir, POLICY_FILE);
  let stat;
  try { stat = lstatSync(sourcePath); } catch (error) { fail("POLICY_SOURCE_INVALID", "private policy source is missing", { cause: error }); }
  if (!stat.isFile()) fail("POLICY_SOURCE_INVALID", "private policy source must be a regular file");
  try {
    return validateRecipientPolicyDocument(JSON.parse(readFileSync(sourcePath, "utf8")));
  } catch (error) {
    if (error instanceof RecipientPolicyError) throw error;
    fail("POLICY_SOURCE_INVALID", "private policy source could not be read", { cause: error });
  }
}

function readSourceProfile(inputDir) {
  const sourcePath = resolve(inputDir, PROFILE_FILE);
  if (!existsSync(sourcePath)) return null;
  let stat;
  try { stat = lstatSync(sourcePath); } catch (error) { fail("POLICY_SOURCE_INVALID", "private product profile could not be read", { cause: error }); }
  if (!stat.isFile()) fail("POLICY_SOURCE_INVALID", "private product profile must be a regular file");
  try {
    return validateProductProfileDocument(JSON.parse(readFileSync(sourcePath, "utf8")));
  } catch (error) {
    if (error?.code === "PROFILE_INVALID") fail("POLICY_SOURCE_INVALID", "private product profile is invalid", { cause: error });
    fail("POLICY_SOURCE_INVALID", "private product profile could not be read", { cause: error });
  }
}

function normalizeZipEntries(bytes) {
  if (bytes.length > MAX_PACKAGE_BYTES) fail("POLICY_PACKAGE_INVALID", "private policy package is too large");
  let entries;
  const seen = new Set();
  try {
    entries = unzipSync(bytes, {
      filter(file) {
        if (seen.has(file.name)) throw new Error("duplicate-entry");
        seen.add(file.name);
        if (file.size > MAX_PACKAGE_BYTES || file.originalSize > MAX_PACKAGE_BYTES) throw new Error("entry-too-large");
        return true;
      },
    });
  } catch (error) { fail("POLICY_PACKAGE_INVALID", "private policy package is not a valid ZIP", { cause: error }); }
  const names = Object.keys(entries);
  const allowed = new Set([MANIFEST_FILE, POLICY_FILE, PROFILE_FILE, SIGNATURE_FILE]);
  if (names.some((name) => !allowed.has(name))) fail("POLICY_PACKAGE_INVALID", "private policy package contains unsupported files");
  if (!entries[MANIFEST_FILE] || !entries[POLICY_FILE]) fail("POLICY_PACKAGE_INVALID", "private policy package is incomplete");
  const totalBytes = names.reduce((total, name) => total + entries[name].length, 0);
  if (totalBytes > MAX_PACKAGE_BYTES) fail("POLICY_PACKAGE_INVALID", "private policy package is too large");
  return entries;
}

function validateManifest(manifest, fileBytes) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) fail("POLICY_PACKAGE_INVALID", "private policy manifest is invalid");
  if (manifest.kind !== PACKAGE_KIND || manifest.schema_version !== PACKAGE_SCHEMA_VERSION) fail("POLICY_PACKAGE_INVALID", "private policy manifest schema is unsupported");
  const allowedFields = new Set(["kind", "schema_version", "policy_id", "policy_version", "min_app_version", "issued_at", "expires_at", "files", "signature"]);
  if (Object.keys(manifest).some((key) => !allowedFields.has(key))) fail("POLICY_PACKAGE_INVALID", "private policy manifest contains unsupported fields");
  if (manifest.policy_id !== "org-default" || typeof manifest.policy_version !== "string" || !VERSION_PATTERN.test(manifest.policy_version)) {
    fail("POLICY_PACKAGE_INVALID", "private policy manifest identity is invalid");
  }
  isoTimestamp(manifest.issued_at, "private policy issued_at");
  if (!Array.isArray(manifest.files) || manifest.files.length < 1 || manifest.files.length > 2) fail("POLICY_PACKAGE_INVALID", "private policy manifest file list is invalid");
  const paths = new Set();
  for (const file of manifest.files) {
    if (!file || !new Set([POLICY_FILE, PROFILE_FILE]).has(file.path) || paths.has(file.path)
      || typeof file.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(file.sha256)
      || !fileBytes[file.path] || file.sha256 !== sha256(fileBytes[file.path])) {
      fail("POLICY_PACKAGE_INVALID", "private policy package checksum does not match");
    }
    paths.add(file.path);
  }
  if (!paths.has(POLICY_FILE)) fail("POLICY_PACKAGE_INVALID", "private policy manifest must include recipient policy");
  const payloadPaths = Object.keys(fileBytes);
  if (payloadPaths.length !== paths.size || payloadPaths.some((path) => !paths.has(path))) {
    fail("POLICY_PACKAGE_INVALID", "private policy manifest does not cover every payload file");
  }
  if (manifest.expires_at !== undefined) isoTimestamp(manifest.expires_at, "private policy expires_at");
  if (manifest.signature !== undefined) {
    if (!manifest.signature || manifest.signature.algorithm !== "ed25519"
      || typeof manifest.signature.key_id !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(manifest.signature.key_id)
      || manifest.signature.path !== SIGNATURE_FILE) {
      fail("POLICY_PACKAGE_INVALID", "private policy signature metadata is invalid");
    }
  }
  if (manifest.min_app_version !== undefined && (typeof manifest.min_app_version !== "string" || !VERSION_PATTERN.test(manifest.min_app_version))) {
    fail("POLICY_PACKAGE_INVALID", "private policy minimum app version is invalid");
  }
  return manifest;
}

function trustedPublicKeyFrom(value) {
  if (!value) return null;
  if (typeof value === "string") {
    try { return readFileSync(value); } catch { return value; }
  }
  return value;
}

function packageContents(entries, { now = new Date(), appVersion = null, trustedPublicKey = null } = {}) {
  const manifestBytes = bytesOf(entries[MANIFEST_FILE]);
  const policyBytes = bytesOf(entries[POLICY_FILE]);
  const fileBytes = { [POLICY_FILE]: policyBytes };
  if (entries[PROFILE_FILE]) fileBytes[PROFILE_FILE] = bytesOf(entries[PROFILE_FILE]);
  const manifest = validateManifest(parseJson(manifestBytes, "private policy manifest"), fileBytes);
  let policy;
  try {
    policy = validateRecipientPolicyDocument(parseJson(policyBytes, "recipient policy"));
  } catch (error) {
    if (error instanceof RecipientPolicyError) fail("POLICY_PACKAGE_INVALID", "recipient policy in private package is invalid", { cause: error });
    throw error;
  }
  let profile = null;
  if (entries[PROFILE_FILE]) {
    try {
      profile = validateProductProfileDocument(parseJson(fileBytes[PROFILE_FILE], "product profile"));
    } catch (error) {
      fail("POLICY_PACKAGE_INVALID", "product profile in private package is invalid", { cause: error });
    }
  }
  if (policy.policy_version !== manifest.policy_version) fail("POLICY_PACKAGE_INVALID", "private policy version does not match its manifest");
  const manifestExpiry = manifest.expires_at === undefined ? null : timestampMs(manifest.expires_at, "private policy expires_at");
  const policyExpiry = policy.expires_at === undefined ? null : Date.parse(policy.expires_at);
  if ((manifestExpiry === null) !== (policyExpiry === null)
    || (manifestExpiry !== null && manifestExpiry !== policyExpiry)) {
    fail("POLICY_PACKAGE_INVALID", "private policy expiry does not match its manifest");
  }
  const issuedAt = timestampMs(manifest.issued_at, "private policy issued_at");
  if (manifestExpiry !== null && manifestExpiry <= issuedAt) fail("POLICY_PACKAGE_INVALID", "private policy expires_at must be after issued_at");
  if (appVersion && !VERSION_PATTERN.test(String(appVersion))) fail("POLICY_PACKAGE_INVALID", "application version is invalid");
  if (manifest.min_app_version && appVersion && comparePolicyVersions(appVersion, manifest.min_app_version) < 0) {
    fail("POLICY_INCOMPATIBLE", "private policy package requires a newer Zy-Mail version");
  }
  const nowMs = checkTimeValue(now, "policy check timestamp");
  if (issuedAt > nowMs + 5 * 60 * 1000) fail("POLICY_PACKAGE_INVALID", "private policy package is issued in the future");
  if (manifestExpiry !== null && manifestExpiry <= nowMs) fail("POLICY_EXPIRED", "private policy package has expired");
  if (policyExpiry !== null && policyExpiry <= nowMs) fail("POLICY_EXPIRED", "recipient policy has expired");
  const signatureBytes = entries[SIGNATURE_FILE] ? bytesOf(entries[SIGNATURE_FILE]) : null;
  if (manifest.signature) {
    if (!signatureBytes || !trustedPublicKeyFrom(trustedPublicKey)) fail("POLICY_SIGNATURE_INVALID", "private policy signature could not be verified");
    try {
      if (!verify(null, signaturePayload(manifest), trustedPublicKeyFrom(trustedPublicKey), signatureBytes)) {
        fail("POLICY_SIGNATURE_INVALID", "private policy signature could not be verified");
      }
    } catch (error) {
      if (error instanceof RecipientPolicyError) throw error;
      fail("POLICY_SIGNATURE_INVALID", "private policy signature could not be verified", { cause: error });
    }
  } else if (signatureBytes) {
    fail("POLICY_PACKAGE_INVALID", "private policy signature is not declared");
  }
  return { manifest, policy, profile, policyBytes, profileBytes: fileBytes[PROFILE_FILE] || null, signatureBytes };
}

export function readPolicyPackageBytes(bytes, options = {}) {
  return packageContents(normalizeZipEntries(bytes), options);
}

function readPackage(packagePath, options = {}) {
  try {
    if (!lstatSync(packagePath).isFile()) fail("POLICY_PACKAGE_UNAVAILABLE", "private policy package must be a regular file");
  } catch (error) {
    if (error instanceof RecipientPolicyError) throw error;
    fail("POLICY_PACKAGE_UNAVAILABLE", "private policy package could not be read", { cause: error });
  }
  let bytes;
  try { bytes = readFileSync(packagePath); } catch (error) { fail("POLICY_PACKAGE_UNAVAILABLE", "private policy package could not be read", { cause: error }); }
  return readPolicyPackageBytes(bytes, options);
}

function readStoredPackage(packageDir) {
  try {
    if (!lstatSync(packageDir).isDirectory()) fail("POLICY_VERSION_UNAVAILABLE", "requested private policy version is not a directory");
  } catch (error) {
    if (error instanceof RecipientPolicyError) throw error;
    fail("POLICY_VERSION_UNAVAILABLE", "requested private policy version is unavailable", { cause: error });
  }
  let entries;
  try { entries = readdirSync(packageDir, { withFileTypes: true }); }
  catch (error) { fail("POLICY_VERSION_UNAVAILABLE", "requested private policy version is unavailable", { cause: error }); }
  const allowed = new Set([MANIFEST_FILE, POLICY_FILE, PROFILE_FILE, SIGNATURE_FILE]);
  const result = {};
  for (const entry of entries) {
    if (!entry.isFile() || !allowed.has(entry.name)) {
      fail("POLICY_PACKAGE_INVALID", "stored private policy version contains unsupported files");
    }
    try { result[entry.name] = readFileSync(resolve(packageDir, entry.name)); }
    catch (error) { fail("POLICY_VERSION_UNAVAILABLE", "stored private policy version could not be read", { cause: error }); }
  }
  if (!result[MANIFEST_FILE] || !result[POLICY_FILE]) {
    fail("POLICY_VERSION_UNAVAILABLE", "stored private policy version is incomplete");
  }
  const totalBytes = Object.values(result).reduce((total, value) => total + value.length, 0);
  if (totalBytes > MAX_PACKAGE_BYTES) fail("POLICY_PACKAGE_INVALID", "stored private policy version is too large");
  return result;
}

function writePrivateFile(path, bytes) {
  writeFileSync(path, bytes, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function policyRootFor(value) {
  return resolve(value || paths.policyRoot);
}

function policyPathFor(value, root = null) {
  return resolve(value || (root ? resolve(root, POLICY_FILE) : paths.policyCurrent));
}

function pathExists(path) {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

export function hasInstalledRecipientPolicy({ policyRoot, policyPath } = {}) {
  const root = policyRootFor(policyRoot);
  return pathExists(policyPathFor(policyPath, root)) || pathExists(resolve(root, CURRENT_FILE));
}

export function packPolicyPackage({
  inputDir,
  outputPath,
  repositoryRoot,
  now = new Date(),
  minAppVersion = null,
  signingKeyPath = "",
  signatureKeyId = "",
} = {}) {
  if (!inputDir || !outputPath) fail("POLICY_INPUT_INVALID", "policy pack requires an input directory and output path");
  // The repository root guards a security boundary: policy input, output and
  // signing key must all sit outside it. Defaulting it to `process.cwd()`
  // made that boundary depend on the directory the host happened to launch
  // from — correct when launched at the repo root, silently permissive
  // anywhere else. It is required instead, so the next caller gets a loud
  // failure rather than a check that quietly passes.
  if (typeof repositoryRoot !== "string" || repositoryRoot.trim() === "") {
    fail("POLICY_INPUT_INVALID", "policy pack requires an explicit repository root");
  }
  assertOutsideRepository(inputDir, repositoryRoot, "policy input");
  assertOutsideRepository(outputPath, repositoryRoot, "policy output");
  if (signingKeyPath) assertOutsideRepository(signingKeyPath, repositoryRoot, "policy signing key");
  if (minAppVersion !== null && !VERSION_PATTERN.test(String(minAppVersion))) fail("POLICY_INPUT_INVALID", "minimum application version is invalid");
  if (signingKeyPath && (!signatureKeyId || !/^[A-Za-z0-9._-]{1,64}$/.test(signatureKeyId))) {
    fail("POLICY_INPUT_INVALID", "signature key id is invalid");
  }
  const issuedAtMs = checkTimeValue(now, "policy pack timestamp");
  const sourceDir = resolve(inputDir);
  const policy = readSourcePolicy(sourceDir);
  const profile = readSourceProfile(sourceDir);
  const policyBytes = jsonBytes(policy);
  const profileBytes = profile ? jsonBytes(profile) : null;
  const manifest = {
    kind: PACKAGE_KIND,
    schema_version: PACKAGE_SCHEMA_VERSION,
    policy_id: "org-default",
    policy_version: policy.policy_version,
    issued_at: new Date(issuedAtMs).toISOString(),
    ...(minAppVersion ? { min_app_version: minAppVersion } : {}),
    ...(policy.expires_at ? { expires_at: policy.expires_at } : {}),
    files: [
      { path: POLICY_FILE, sha256: sha256(policyBytes) },
      ...(profile ? [{ path: PROFILE_FILE, sha256: sha256(jsonBytes(profile)) }] : []),
    ],
  };
  if (manifest.expires_at && Date.parse(manifest.expires_at) <= issuedAtMs) {
    fail("POLICY_INPUT_INVALID", "policy expiry must be after the pack timestamp");
  }
  let signatureBytes = null;
  if (signingKeyPath) {
    if (!signatureKeyId) fail("POLICY_INPUT_INVALID", "signature key id is required when signing a private policy package");
    try {
      manifest.signature = { algorithm: "ed25519", key_id: signatureKeyId, path: SIGNATURE_FILE };
      signatureBytes = sign(null, signaturePayload(manifest), readFileSync(resolve(signingKeyPath)));
    } catch (error) {
      fail("POLICY_SIGNATURE_INVALID", "private policy package could not be signed", { cause: error });
    }
  }
  const archive = Buffer.from(zipSync({
    [MANIFEST_FILE]: jsonBytes(manifest),
    [POLICY_FILE]: policyBytes,
    ...(profileBytes ? { [PROFILE_FILE]: profileBytes } : {}),
    ...(signatureBytes ? { [SIGNATURE_FILE]: signatureBytes } : {}),
  }, { level: 6 }));
  if (archive.length > MAX_PACKAGE_BYTES) fail("POLICY_PACKAGE_INVALID", "private policy package is too large");
  mkdirSync(dirname(resolve(outputPath)), { recursive: true, mode: 0o700 });
  writePrivateFile(resolve(outputPath), archive);
  return {
    status: "packed",
    version: policy.policy_version,
    bytes: archive.length,
    sha256: sha256(archive),
    signed: Boolean(signatureBytes),
  };
}

export async function installPolicyFiles({
  policyPath,
  profilePath,
  policyRoot,
  targetPolicyPath,
  targetProfilePath,
  now = new Date(),
  appVersion = null,
} = {}) {
  if (!policyPath) fail("POLICY_INPUT_INVALID", "embedded policy path is required");
  let policy;
  try { policy = validateRecipientPolicyDocument(JSON.parse(readFileSync(policyPath, "utf8"))); }
  catch (error) { fail("POLICY_INPUT_INVALID", "embedded recipient policy is invalid", { cause: error }); }
  let profile = null;
  if (profilePath) {
    try { profile = validateProductProfileDocument(JSON.parse(readFileSync(profilePath, "utf8"))); }
    catch (error) { fail("POLICY_INPUT_INVALID", "embedded product profile is invalid", { cause: error }); }
  }
  const temporaryRoot = mkdtempSync(join(tmpdir(), "zymail-embedded-policy-"));
  const archivePath = join(temporaryRoot, "embedded-policy.zip");
  try {
    writePrivateFile(archivePath, Buffer.from(zipSync(embeddedPolicyEntries({ policy, profile, now }), { level: 6 })));
    return await installPolicyPackage({
      packagePath: archivePath,
      policyRoot,
      policyPath: targetPolicyPath,
      profilePath: targetProfilePath,
      preserveExisting: true,
      now,
      appVersion,
    });
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

function embeddedPolicyEntries({ policy, profile, now }) {
  const policyBytes = jsonBytes(policy);
  const profileBytes = profile ? jsonBytes(profile) : null;
  const manifest = {
    kind: PACKAGE_KIND,
    schema_version: PACKAGE_SCHEMA_VERSION,
    policy_id: "org-default",
    policy_version: policy.policy_version,
    issued_at: new Date(now).toISOString(),
    files: [
      { path: POLICY_FILE, sha256: sha256(policyBytes) },
      ...(profileBytes ? [{ path: PROFILE_FILE, sha256: sha256(profileBytes) }] : []),
    ],
  };
  return {
    [MANIFEST_FILE]: jsonBytes(manifest),
    [POLICY_FILE]: policyBytes,
    ...(profileBytes ? { [PROFILE_FILE]: profileBytes } : {}),
  };
}

export async function installDefaultPolicyDocuments({ policy, profile, ...options } = {}) {
  return installPolicyContents(null, { ...options, preserveExisting: true, defaults: { policy, profile } });
}

function optionalBytes(path) {
  try { return readFileSync(path); } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function restoreFile(path, bytes) {
  if (bytes === null) {
    rmSync(path, { force: true });
    return;
  }
  const stage = `${path}.restore-${process.pid}-${randomUUID()}`;
  try {
    writePrivateFile(stage, bytes);
    replacePath(stage, path);
  } finally {
    rmSync(stage, { force: true });
  }
}

function currentPointer(policy, parsed, { profilePresent, updatedAt } = {}) {
  return {
    schema_version: 1,
    policy_version: policy.policy_version,
    package_path: `versions/${policy.policy_version}/package`,
    package_sha256: sha256(jsonBytes(parsed.manifest)),
    profile_present: Boolean(profilePresent),
    updated_at: updatedAt,
  };
}

export async function installPolicyPackage({
  packagePath,
  policyRoot,
  policyPath,
  profilePath,
  update = false,
  preserveExisting = false,
  now = new Date(),
  appVersion = null,
  trustedPublicKey = process.env.ZYMAIL_POLICY_PUBLIC_KEY_FILE || null,
} = {}) {
  if (!packagePath) fail("POLICY_INPUT_INVALID", "policy install requires a package path");
  const parsed = readPackage(packagePath, { now, appVersion, trustedPublicKey });
  return installPolicyContents(parsed, { policyRoot, policyPath, profilePath, update, preserveExisting, now });
}

async function installPolicyContents(parsed, {
  policyRoot, policyPath, profilePath, update = false, preserveExisting = false,
  now = new Date(), appVersion = null, defaults = null,
}) {
  const targetRoot = policyRootFor(policyRoot);
  const targetPath = policyPathFor(policyPath, targetRoot);
  const targetProfilePath = resolve(profilePath || resolve(targetRoot, PROFILE_FILE));
  if (!isWithin(targetPath, targetRoot) || !isWithin(targetProfilePath, targetRoot)) {
    fail("POLICY_INPUT_INVALID", "private policy paths must stay inside the policy root");
  }
  const targetPointerPath = resolve(targetRoot, CURRENT_FILE);
  const targetVersions = resolve(targetRoot, "versions");
  const targetLock = resolve(targetRoot, "install.lock");

  return withInstallLock(async () => {
    if (preserveExisting && hasInstalledRecipientPolicy({ policyRoot: targetRoot, policyPath: targetPath })) {
      return { status: "reused" };
    }
    if (defaults) {
      const entries = embeddedPolicyEntries({
        policy: defaults.policy,
        profile: existsSync(targetProfilePath) ? null : defaults.profile,
        now,
      });
      parsed = packageContents(entries, { now, appVersion });
    }
    mkdirSync(targetRoot, { recursive: true, mode: 0o700 });
    mkdirSync(targetVersions, { recursive: true, mode: 0o700 });
    chmodSync(targetRoot, 0o700);
    chmodSync(targetVersions, 0o700);

    let current = null;
    if (existsSync(targetPath)) {
      try { current = readRecipientPolicyDocument({ policyPath: targetPath }); }
      catch (error) {
        if (error.code !== "POLICY_UNAVAILABLE" && error.code !== "POLICY_INVALID") throw error;
      }
    }
    if (current && comparePolicyVersions(parsed.policy.policy_version, current.policy_version) <= 0) {
      if (update) fail("POLICY_UPDATE_NOT_NEWER", "private policy update must have a newer version");
      fail("POLICY_ALREADY_INSTALLED", "private policy version is not newer than the installed version");
    }

    const versionDir = safeVersionPath(targetVersions, parsed.policy.policy_version);
    if (existsSync(versionDir)) fail("POLICY_VERSION_EXISTS", "private policy version is already installed");
    const stageDir = mkdtempSync(resolve(targetRoot, `.install-${process.pid}-`));
    const currentStage = `${targetPath}.tmp-${process.pid}-${randomUUID()}`;
    const pointerStage = `${targetPointerPath}.tmp-${process.pid}-${randomUUID()}`;
    const profileStage = `${targetProfilePath}.tmp-${process.pid}-${randomUUID()}`;
    const oldPolicyBytes = optionalBytes(targetPath);
    const oldPointerBytes = optionalBytes(targetPointerPath);
    const oldProfileBytes = optionalBytes(targetProfilePath);
    let versionPublished = false;
    let policyPublished = false;
    let pointerPublished = false;
    let profilePublished = false;
    try {
      mkdirSync(resolve(stageDir, "package"), { recursive: true, mode: 0o700 });
      writePrivateFile(resolve(stageDir, "package", MANIFEST_FILE), jsonBytes(parsed.manifest));
      writePrivateFile(resolve(stageDir, "package", POLICY_FILE), parsed.policyBytes);
      if (parsed.profileBytes) writePrivateFile(resolve(stageDir, "package", PROFILE_FILE), parsed.profileBytes);
      if (parsed.signatureBytes) writePrivateFile(resolve(stageDir, "package", SIGNATURE_FILE), parsed.signatureBytes);
      chmodSync(stageDir, 0o700);
      chmodSync(resolve(stageDir, "package"), 0o700);
      replacePath(stageDir, versionDir);
      versionPublished = true;

      mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
      writePrivateFile(currentStage, parsed.policyBytes);
      replacePath(currentStage, targetPath);
      policyPublished = true;
      if (parsed.profileBytes) {
        writePrivateFile(profileStage, parsed.profileBytes);
        replacePath(profileStage, targetProfilePath);
        profilePublished = true;
      }
      writePrivateFile(pointerStage, jsonBytes(currentPointer(parsed.policy, parsed, {
        profilePresent: Boolean(parsed.profileBytes || oldProfileBytes),
        updatedAt: new Date(now).toISOString(),
      })));
      replacePath(pointerStage, targetPointerPath);
      pointerPublished = true;
      let finalized = false;
      const commit = async () => {
        finalized = true;
      };
      const rollback = async () => {
        if (finalized) return;
        await withInstallLock(async () => {
          if (finalized) return;
          let activeVersion = null;
          try { activeVersion = JSON.parse(readFileSync(targetPointerPath, "utf8")).policy_version; }
          catch (error) {
            if (error?.code !== "ENOENT") throw error;
          }
          if (activeVersion !== parsed.policy.policy_version
            || (preserveExisting && !optionalBytes(targetPath)?.equals(parsed.policyBytes))) {
            fail("POLICY_TRANSACTION_CONFLICT", "private policy changed before installation rollback");
          }
          restoreFile(targetProfilePath, oldProfileBytes);
          restoreFile(targetPointerPath, oldPointerBytes);
          restoreFile(targetPath, oldPolicyBytes);
          rmSync(versionDir, { recursive: true, force: true });
          finalized = true;
        }, { lockPath: targetLock, label: "private policy installation rollback" });
      };
      return {
        status: update && current ? "updated" : "installed",
        version: parsed.policy.policy_version,
        profile: Boolean(parsed.profileBytes),
        signed: Boolean(parsed.signatureBytes),
        commit,
        rollback,
      };
    } catch (error) {
      if (profilePublished || parsed.profileBytes) {
        try { restoreFile(targetProfilePath, oldProfileBytes); } catch {}
      }
      if (pointerPublished) {
        try { restoreFile(targetPointerPath, oldPointerBytes); } catch {}
      }
      if (policyPublished) {
        try { restoreFile(targetPath, oldPolicyBytes); } catch {}
      }
      if (versionPublished) rmSync(versionDir, { recursive: true, force: true });
      throw error;
    } finally {
      rmSync(stageDir, { recursive: true, force: true });
      rmSync(currentStage, { force: true });
      rmSync(pointerStage, { force: true });
      rmSync(profileStage, { force: true });
      if (!versionPublished) rmSync(versionDir, { recursive: true, force: true });
    }
  }, { lockPath: targetLock, label: "private policy installation" });
}

/**
 * Install only the product profile carried by a private policy package, leaving the
 * installed recipient list untouched.
 *
 * Upgrades keep an existing list by design, so a machine that never received the internal
 * profile could not be repaired by re-running the installer at all. The profile is
 * organization data from the same artifact, never operator data, so installing it does not
 * trade away the "an upgrade must not drop the user's list" guarantee.
 */
export async function installPolicyProfile({
  packagePath,
  policyRoot,
  profilePath,
  now = new Date(),
  appVersion = null,
  trustedPublicKey = process.env.ZYMAIL_POLICY_PUBLIC_KEY_FILE || null,
} = {}) {
  if (!packagePath) fail("POLICY_INPUT_INVALID", "profile install requires a package path");
  const parsed = readPackage(packagePath, { now, appVersion, trustedPublicKey });
  if (!parsed.profileBytes) {
    return { status: "unavailable", reason: "profile_absent", version: parsed.policy.policy_version };
  }
  const targetRoot = policyRootFor(policyRoot);
  const targetProfilePath = resolve(profilePath || resolve(targetRoot, PROFILE_FILE));
  if (!isWithin(targetProfilePath, targetRoot)) {
    fail("POLICY_INPUT_INVALID", "private profile path must stay inside the policy root");
  }
  const targetPointerPath = resolve(targetRoot, CURRENT_FILE);
  const targetLock = resolve(targetRoot, "install.lock");

  return withInstallLock(async () => {
    mkdirSync(targetRoot, { recursive: true, mode: 0o700 });
    chmodSync(targetRoot, 0o700);
    let pointer = null;
    try { pointer = JSON.parse(readFileSync(targetPointerPath, "utf8")); }
    catch (error) {
      // Without a pointer the installed policy is already unreadable, so a profile on its own
      // cannot make it usable; the operator has to install a policy package.
      if (error?.code === "ENOENT") {
        return { status: "unavailable", reason: "pointer_missing", version: parsed.policy.policy_version };
      }
      throw error;
    }
    const pointerStage = `${targetPointerPath}.tmp-${process.pid}-${randomUUID()}`;
    const profileStage = `${targetProfilePath}.tmp-${process.pid}-${randomUUID()}`;
    try {
      // The pointer records whether a profile belongs to the active policy, and the policy gate
      // rejects a pointer that disagrees with the file. Publish the pointer first: should the
      // profile write never land, the next run sees a missing profile and repairs it again,
      // whereas the other order would leave a readable profile behind a pointer denying it.
      const pointerUpdated = pointer?.profile_present !== true;
      if (pointerUpdated) {
        writePrivateFile(pointerStage, jsonBytes({ ...pointer, profile_present: true }));
        replacePath(pointerStage, targetPointerPath);
      }
      writePrivateFile(profileStage, parsed.profileBytes);
      replacePath(profileStage, targetProfilePath);
      return {
        status: "installed",
        version: parsed.policy.policy_version,
        profile: true,
        pointer_updated: pointerUpdated,
      };
    } finally {
      rmSync(profileStage, { force: true });
      rmSync(pointerStage, { force: true });
    }
  }, { lockPath: targetLock, label: "private profile installation" });
}

export async function rollbackPolicy({
  policyRoot,
  policyPath,
  profilePath,
  version,
  now = new Date(),
  appVersion = null,
  trustedPublicKey = process.env.ZYMAIL_POLICY_PUBLIC_KEY_FILE || null,
} = {}) {
  if (!version) fail("POLICY_INPUT_INVALID", "policy rollback requires a version");
  const targetRoot = policyRootFor(policyRoot);
  const targetPath = policyPathFor(policyPath, targetRoot);
  const targetProfilePath = resolve(profilePath || resolve(targetRoot, PROFILE_FILE));
  if (!isWithin(targetPath, targetRoot) || !isWithin(targetProfilePath, targetRoot)) {
    fail("POLICY_INPUT_INVALID", "private policy paths must stay inside the policy root");
  }
  const targetPointerPath = resolve(targetRoot, CURRENT_FILE);
  const targetLock = resolve(targetRoot, "install.lock");
  return withInstallLock(async () => {
    const versionDir = safeVersionPath(resolve(targetRoot, "versions"), version);
    let parsed;
    try {
      parsed = packageContents(readStoredPackage(resolve(versionDir, "package")), { now, appVersion, trustedPublicKey });
    }
    catch (error) {
      if (error instanceof RecipientPolicyError) throw error;
      fail("POLICY_VERSION_UNAVAILABLE", "requested private policy version is unavailable", { cause: error });
    }
    if (parsed.policy.policy_version !== version || parsed.manifest.policy_version !== version) {
      fail("POLICY_VERSION_UNAVAILABLE", "requested private policy version does not match its directory");
    }
    mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
    const currentStage = `${targetPath}.tmp-${process.pid}-${randomUUID()}`;
    const pointerStage = `${targetPointerPath}.tmp-${process.pid}-${randomUUID()}`;
    const profileStage = `${targetProfilePath}.tmp-${process.pid}-${randomUUID()}`;
    const oldPolicyBytes = optionalBytes(targetPath);
    const oldPointerBytes = optionalBytes(targetPointerPath);
    const oldProfileBytes = optionalBytes(targetProfilePath);
    let policyPublished = false;
    let pointerPublished = false;
    let profilePublished = false;
    try {
      writePrivateFile(currentStage, parsed.policyBytes);
      replacePath(currentStage, targetPath);
      policyPublished = true;
      if (parsed.profileBytes) {
        writePrivateFile(profileStage, parsed.profileBytes);
        replacePath(profileStage, targetProfilePath);
        profilePublished = true;
      }
      writePrivateFile(pointerStage, jsonBytes(currentPointer(parsed.policy, parsed, {
        profilePresent: Boolean(parsed.profileBytes || oldProfileBytes),
        updatedAt: new Date(now).toISOString(),
      })));
      replacePath(pointerStage, targetPointerPath);
      pointerPublished = true;
      return { status: "rolled_back", version, profile: Boolean(parsed.profileBytes || oldProfileBytes), signed: Boolean(parsed.signatureBytes) };
    } catch (error) {
      if (profilePublished || parsed.profileBytes) {
        try { restoreFile(targetProfilePath, oldProfileBytes); } catch {}
      }
      if (pointerPublished) {
        try { restoreFile(targetPointerPath, oldPointerBytes); } catch {}
      }
      if (policyPublished) {
        try { restoreFile(targetPath, oldPolicyBytes); } catch {}
      }
      throw error;
    } finally {
      rmSync(currentStage, { force: true });
      rmSync(pointerStage, { force: true });
      rmSync(profileStage, { force: true });
    }
  }, { lockPath: targetLock, label: "private policy rollback" });
}

export { getPolicyStatus, loadRecipientPolicy, PACKAGE_KIND, PACKAGE_SCHEMA_VERSION, PROFILE_FILE };
