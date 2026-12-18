import { execFileSync } from "node:child_process";

import { readKeychain, writeKeychain } from "../../auth/credential-backends/macos.js";

export function getPassword({ service, account, exec = execFileSync } = {}) {
  return readKeychain(service, account, exec);
}

export function setPassword({ service, account, value, exec = execFileSync } = {}) {
  return writeKeychain(service, account, value, exec);
}

export function deletePassword({ service, account, exec = execFileSync } = {}) {
  try {
    exec("security", ["delete-generic-password", "-s", service, "-a", account], { encoding: "utf8" });
    return { ok: true, manager: "keychain" };
  } catch (error) {
    if (error?.code === "ENOENT") return { ok: false, manager: "keychain", code: "CREDENTIAL_BACKEND_MISSING" };
    if (error?.status === 44) return { ok: true, manager: "keychain", already_missing: true };
    return { ok: false, manager: "keychain", code: "CREDENTIAL_DELETE_FAILED" };
  }
}

export function probeCredentials({ exec = execFileSync } = {}) {
  try {
    exec("security", ["help"], { encoding: "utf8", stdio: "ignore" });
    return { ok: true, manager: "keychain" };
  } catch (error) {
    return { ok: false, manager: "keychain", code: "CREDENTIAL_BACKEND_UNAVAILABLE", error: error?.code === "ENOENT" ? "security CLI unavailable" : "keychain probe failed" };
  }
}
