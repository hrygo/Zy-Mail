import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

import { paths } from "./paths.js";

export const PRODUCT_PROFILE_KIND = "zymail-product-profile";
export const PRODUCT_PROFILE_SCHEMA_VERSION = 1;

const URL_PATTERN = /^https:\/\/[^\s/]+(?:\/[^\s]*)?\/?$/i;
const IDENTIFIER_PATTERN = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const SERVICE_NAME_PATTERN = /^[a-z0-9][a-z0-9.-]{1,127}$/i;

const DEFAULT_PROFILE_DOCUMENT = Object.freeze({
  kind: PRODUCT_PROFILE_KIND,
  schema_version: PRODUCT_PROFILE_SCHEMA_VERSION,
  profile_id: "public-default",
  webmail_url: "https://mail.example.invalid/",
  coremail_api_base: "https://mail.example.invalid/coremail",
  credential_service: "zymail-public",
  service_name: "com.zymail.webui",
  automation: Object.freeze({
    timezone: "Asia/Shanghai",
    patrol: Object.freeze({ name: "Zy-Mail 工作日邮件巡逻", cadence: "工作日时段", command: "zy-mail patrol" }),
    daily: Object.freeze({ name: "Zy-Mail 工作日晨间日报", cadence: "工作日早间", command: "zy-mail daily" }),
  }),
});

export class ProductProfileError extends Error {
  constructor(code, message, { retryable = false, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "ProductProfileError";
    this.code = code;
    this.retryable = retryable;
  }
}

/**
 * Same explicit-signal rule as the recipient policy gate: honoring a bare NODE_ENV=test made
 * an environment variable in an operator's shell silently stand in for a missing profile.
 */
function testFallbackEnabled() {
  if (process.env.ZYMAIL_PROFILE_TEST !== undefined) return process.env.ZYMAIL_PROFILE_TEST === "1";
  return Boolean(process.env.NODE_TEST_CONTEXT);
}

function validateHttpsUrl(value, field) {
  if (typeof value !== "string" || !URL_PATTERN.test(value)) {
    throw new ProductProfileError("PROFILE_INVALID", `${field} must be an https URL`);
  }
  try {
    const parsed = new URL(value);
    if (parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error("unsafe-url");
  } catch (error) {
    throw new ProductProfileError("PROFILE_INVALID", `${field} must be a simple https URL`, { cause: error });
  }
}

function optionalText(value, field, pattern = null) {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim() || value.length > 256 || (pattern && !pattern.test(value))) {
    throw new ProductProfileError("PROFILE_INVALID", `${field} is invalid`);
  }
  return value.trim();
}

function normalizeAutomation(value) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ProductProfileError("PROFILE_INVALID", "automation must be an object");
  }
  const allowed = new Set(["timezone", "patrol", "daily"]);
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    throw new ProductProfileError("PROFILE_INVALID", "automation contains unsupported fields");
  }
  const result = {};
  if (value.timezone !== undefined) result.timezone = optionalText(value.timezone, "automation.timezone", /^[A-Za-z_]+\/[A-Za-z_]+$/);
  for (const key of ["patrol", "daily"]) {
    if (value[key] === undefined) continue;
    if (!value[key] || typeof value[key] !== "object" || Array.isArray(value[key])) {
      throw new ProductProfileError("PROFILE_INVALID", `automation.${key} must be an object`);
    }
    const entry = {};
    for (const field of ["name", "cadence", "command"]) {
      if (value[key][field] !== undefined) entry[field] = optionalText(value[key][field], `automation.${key}.${field}`);
    }
    if (Object.keys(value[key]).some((field) => !["name", "cadence", "command"].includes(field))) {
      throw new ProductProfileError("PROFILE_INVALID", `automation.${key} contains unsupported fields`);
    }
    result[key] = entry;
  }
  return result;
}

export function validateProductProfileDocument(document) {
  if (!document || typeof document !== "object" || Array.isArray(document)) {
    throw new ProductProfileError("PROFILE_INVALID", "product profile must be a JSON object");
  }
  if (document.kind !== PRODUCT_PROFILE_KIND || document.schema_version !== PRODUCT_PROFILE_SCHEMA_VERSION) {
    throw new ProductProfileError("PROFILE_INVALID", "product profile schema is unsupported");
  }
  const allowed = new Set([
    "kind", "schema_version", "profile_id", "webmail_url", "coremail_api_base",
    "credential_service", "service_name", "automation",
  ]);
  if (Object.keys(document).some((key) => !allowed.has(key))) {
    throw new ProductProfileError("PROFILE_INVALID", "product profile contains unsupported fields");
  }
  if (typeof document.profile_id !== "string" || !IDENTIFIER_PATTERN.test(document.profile_id)) {
    throw new ProductProfileError("PROFILE_INVALID", "product profile id is invalid");
  }
  validateHttpsUrl(document.webmail_url, "webmail_url");
  validateHttpsUrl(document.coremail_api_base, "coremail_api_base");
  const credentialService = optionalText(document.credential_service, "credential_service", SERVICE_NAME_PATTERN);
  const serviceName = optionalText(document.service_name, "service_name", SERVICE_NAME_PATTERN);
  if (!credentialService || !serviceName) throw new ProductProfileError("PROFILE_INVALID", "product profile service fields are required");
  return {
    kind: PRODUCT_PROFILE_KIND,
    schema_version: PRODUCT_PROFILE_SCHEMA_VERSION,
    profile_id: document.profile_id,
    webmail_url: document.webmail_url,
    coremail_api_base: document.coremail_api_base,
    credential_service: credentialService,
    service_name: serviceName,
    ...(document.automation === undefined ? {} : { automation: normalizeAutomation(document.automation) }),
  };
}

function runtimeProfile(document) {
  return {
    profileId: document.profile_id,
    webmailUrl: document.webmail_url,
    coremailApiBase: document.coremail_api_base,
    credentialService: document.credential_service,
    serviceName: document.service_name,
    automation: document.automation || DEFAULT_PROFILE_DOCUMENT.automation,
  };
}

function profilePathFor(profilePath) {
  return profilePath || paths.profileCurrent;
}

export function defaultProductProfileDocument() {
  return JSON.parse(JSON.stringify(DEFAULT_PROFILE_DOCUMENT));
}

/** Load an installed profile. Missing profiles intentionally do not throw for read-only callers. */
export function loadProductProfile({ profilePath, required = false } = {}) {
  const target = profilePathFor(profilePath);
  if (!existsSync(target)) {
    if (testFallbackEnabled()) return runtimeProfile(DEFAULT_PROFILE_DOCUMENT);
    if (required) throw new ProductProfileError("PROFILE_UNAVAILABLE", "private product profile is not installed");
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(target, "utf8"));
  } catch (error) {
    throw new ProductProfileError("PROFILE_INVALID", "private product profile could not be read", { cause: error });
  }
  return runtimeProfile(validateProductProfileDocument(parsed));
}

export function assertProductProfileAvailable(options = {}) {
  return loadProductProfile({ ...options, required: true });
}

export function getProductProfileStatus({ profilePath } = {}) {
  const target = profilePathFor(profilePath);
  if (!existsSync(target)) {
    return testFallbackEnabled()
      ? { schema_version: 1, status: "ready", available: true }
      : { schema_version: 1, status: "unavailable", available: false };
  }
  try {
    const profile = loadProductProfile({ profilePath: target, required: true });
    return { schema_version: 1, status: "ready", available: true };
  } catch (error) {
    return { schema_version: 1, status: "invalid", available: false, code: error.code || "PROFILE_INVALID" };
  }
}

function activeProfile() {
  try {
    return loadProductProfile() || runtimeProfile(DEFAULT_PROFILE_DOCUMENT);
  } catch {
    return runtimeProfile(DEFAULT_PROFILE_DOCUMENT);
  }
}

export const PUBLIC_ONBOARDING_PROFILE_ID = "public-onboarding";
const ONBOARDING_EMAIL_PATTERN = /^[^\s@<>]+@[^\s@<>]+$/u;

function onboardingInvalid(message, options) {
  return new ProductProfileError("PROFILE_ONBOARDING_INVALID", message, options);
}

/**
 * Validate the account email collected by the native welcome flow. The email is
 * not stored in product-profile.json (account identity is recorded later by the
 * desktop shell); validating it here keeps a typo from reaching login.
 */
export function normalizeOnboardingEmail(value) {
  if (typeof value !== "string") throw onboardingInvalid("请填写完整邮箱账号");
  const email = value.trim().toLowerCase();
  if (!email || email.length > 254 || !ONBOARDING_EMAIL_PATTERN.test(email)) {
    throw onboardingInvalid("邮箱账号格式不正确");
  }
  const at = email.indexOf("@");
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (local.length > 64 || local.startsWith(".") || local.endsWith(".") || local.includes("..")) {
    throw onboardingInvalid("邮箱账号格式不正确");
  }
  const labels = domain.split(".");
  const validDomain = labels.length >= 2
    && domain.length <= 253
    && labels.every((label) => label.length > 0
      && label.length <= 63
      && !label.startsWith("-")
      && !label.endsWith("-")
      && /^[a-z0-9-]+$/.test(label))
    && /^[a-z]{2,}$/.test(labels[labels.length - 1]);
  if (!validDomain) throw onboardingInvalid("邮箱账号格式不正确");
  return email;
}

/**
 * Build the public-default first-install product profile document from the
 * native welcome form inputs. No organization data is included; optional
 * automation names fall back to the built-in public defaults.
 */
export function buildPublicOnboardingProfileDocument({ webmailUrl, email } = {}) {
  normalizeOnboardingEmail(email);
  const raw = typeof webmailUrl === "string" ? webmailUrl.trim() : "";
  if (!raw) throw onboardingInvalid("请填写 Coremail 登录地址");
  try {
    validateHttpsUrl(raw, "webmail_url");
  } catch (error) {
    throw onboardingInvalid("Coremail 登录地址格式不正确（须为以 https:// 开头的地址）", { cause: error });
  }
  const parsed = new URL(raw);
  return validateProductProfileDocument({
    kind: PRODUCT_PROFILE_KIND,
    schema_version: PRODUCT_PROFILE_SCHEMA_VERSION,
    profile_id: PUBLIC_ONBOARDING_PROFILE_ID,
    webmail_url: parsed.toString(),
    coremail_api_base: new URL("/coremail", parsed.origin).toString(),
    credential_service: "zymail-public",
    service_name: "com.zymail.webui",
  });
}

function readExistingProfileDocument(target) {
  if (!existsSync(target)) return null;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(target, "utf8"));
  } catch (error) {
    throw new ProductProfileError("PROFILE_INVALID", "existing product profile is not valid JSON", { cause: error });
  }
  return validateProductProfileDocument(parsed);
}

/**
 * Persist the public-default first-install profile atomically (private stage
 * file in the same policies directory, then rename). An existing valid profile
 * is never overwritten; an existing invalid profile fails closed.
 */
export function writePublicOnboardingProfile({ webmailUrl, email, profilePath } = {}) {
  const document = buildPublicOnboardingProfileDocument({ webmailUrl, email });
  const target = resolve(profilePath || paths.profileCurrent);
  const existing = readExistingProfileDocument(target);
  if (existing) return { status: "existing", document: existing, profilePath: target };

  const directory = dirname(target);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  try { chmodSync(directory, 0o700); } catch { /* best effort on platforms without POSIX modes */ }
  const stage = join(directory, ".product-profile." + process.pid + "." + randomUUID() + ".tmp");
  let staged = false;
  try {
    writeFileSync(stage, JSON.stringify(document, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    staged = true;
    try { chmodSync(stage, 0o600); } catch { /* best effort on platforms without POSIX modes */ }
    if (existsSync(target)) {
      const raced = readExistingProfileDocument(target);
      if (raced) {
        rmSync(stage, { force: true });
        staged = false;
        return { status: "existing", document: raced, profilePath: target };
      }
      throw new ProductProfileError("PROFILE_INVALID", "existing product profile is invalid; refusing to overwrite");
    }
    renameSync(stage, target);
    staged = false;
  } catch (error) {
    if (staged) rmSync(stage, { force: true });
    if (error instanceof ProductProfileError) throw error;
    throw new ProductProfileError("PROFILE_WRITE_FAILED", "failed to write public product profile", { cause: error });
  }
  let persisted;
  try {
    persisted = validateProductProfileDocument(JSON.parse(readFileSync(target, "utf8")));
  } catch (error) {
    throw new ProductProfileError("PROFILE_WRITE_FAILED", "public product profile could not be verified after write", { cause: error });
  }
  return { status: "created", document: persisted, profilePath: target };
}

/**
 * Dynamic getters are deliberate: the installer can provision a private
 * profile before the same Node process performs its final health check.
 */
export const PRODUCT_PROFILE = Object.freeze({
  get profileId() { return activeProfile().profileId; },
  get webmailUrl() { return activeProfile().webmailUrl; },
  get coremailApiBase() { return activeProfile().coremailApiBase; },
  get credentialService() { return activeProfile().credentialService; },
  get serviceName() { return activeProfile().serviceName; },
  get automation() { return activeProfile().automation; },
});
