import { platform } from "node:os";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { config } from "../config.js";
import { readKeychain, writeKeychain } from "./credential-backends/macos.js";
import { readSecretService, writeSecretService } from "./credential-backends/linux.js";
import { readWindowsCredential, writeWindowsCredential } from "./credential-backends/windows.js";
import { askSecret } from "./secret-prompt.js";
import { providerFor } from "../platform/credentials/index.js";

const PLATFORM = platform();

/** Environment variable fallback (works everywhere) */
function readEnv() {
  const pw = process.env.EMAIL_PASSWORD;
  if (!pw) {
    const setCmd =
      process.platform === "win32"
        ? '  $env:EMAIL_PASSWORD="<your-password>"'
        : "  export EMAIL_PASSWORD=<your-password>";
    throw new Error(
      "EMAIL_PASSWORD env var not set. Set it before running the pipeline:\n" + setCmd
    );
  }
  return pw;
}

/** Plaintext file fallback (development only) */
function readFile(filePath) {
  try {
    return readFileSync(resolve(filePath), "utf-8").trim();
  } catch {
    throw new Error(`Credential file not found: ${filePath}`);
  }
}

// ── Public API ────────────────────────────────────────────────

/**
 * Retrieve password using the configured method.
 *
 * Method resolution (config.credentials.method):
 *   "auto"   — platform-native keychain (macOS / Linux / Windows)
 *   "env"    — EMAIL_PASSWORD environment variable
 *   "file"   — plaintext file at config.credentials.path (dev only)
 *
 * Legacy config: [keychain] section still works; mapped to method "auto".
 */
export function getPassword({ service = config.credentials.service, account = config.credentials.account } = {}) {
  const method = config.credentials.method;

  if (method === "env") return readEnv();
  if (method === "file") return readFile(config.credentials.path);

  // method === "auto"
  if (PLATFORM === "darwin") {
    return readKeychain(service, account);
  }
  if (PLATFORM === "linux") {
    return readSecretService(service, account);
  }
  if (PLATFORM === "win32") {
    return readWindowsCredential(service, account);
  }

  // Unknown platform — fall back to env var
  return readEnv();
}

/**
 * Save password to platform-native keychain.
 * Uses secure stdin pipes across all platforms, never exposing secrets in argv.
 *
 * @param {string} password
 */
export function savePassword(password) {
  const { service, account } = config.credentials;

  if (PLATFORM === "darwin") {
    return writeKeychain(service, account, password);
  }
  if (PLATFORM === "linux") {
    return writeSecretService(service, account, password);
  }
  if (PLATFORM === "win32") {
    return writeWindowsCredential(service, account, password);
  }

  throw new Error(`Saving passwords is not supported on platform "${PLATFORM}".`);
}

export function setPassword({ service = config.credentials.service, account = config.credentials.account, value } = {}) {
  if (typeof value !== "string" || !value) throw new Error("Password must be a non-empty string");
  const backend = providerFor(PLATFORM);
  if (!backend) throw new Error(`Saving passwords is not supported on platform "${PLATFORM}".`);
  return backend.setPassword({ service, account, value });
}

export function deletePassword({ service = config.credentials.service, account = config.credentials.account } = {}) {
  const backend = providerFor(PLATFORM);
  if (!backend) return { ok: false, code: "CREDENTIAL_PLATFORM_UNSUPPORTED" };
  return backend.deletePassword({ service, account });
}

export function probeCredentials() {
  const backend = providerFor(PLATFORM);
  return backend
    ? backend.probeCredentials()
    : { ok: false, code: "CREDENTIAL_PLATFORM_UNSUPPORTED", manager: "none" };
}

export function configuredEmail() {
  return config.user.email;
}

export function configuredWebUrl() {
  return config.webmail.url;
}

export { askSecret };
/** @deprecated Prefer configuredEmail() so onboarding changes are observed in-process. */
export const EMAIL = config.user.email;
/** @deprecated Prefer configuredWebUrl() so private profile installation is observed in-process. */
export const WEB_URL = config.webmail.url;
