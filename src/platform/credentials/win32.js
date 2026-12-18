import { execFileSync } from "node:child_process";

import { readWindowsCredential, writeWindowsCredential } from "../../auth/credential-backends/windows.js";

function targetName(service, account) {
  return `${service}:${account}`;
}

export function getPassword({ service, account, exec = execFileSync } = {}) {
  return readWindowsCredential(service, account, exec);
}

export function setPassword({ service, account, value, exec = execFileSync } = {}) {
  return writeWindowsCredential(service, account, value, exec);
}

export function deletePassword({ service, account, exec = execFileSync } = {}) {
  try {
    exec("cmdkey.exe", [`/delete:${targetName(service, account)}`], { encoding: "utf8" });
    return { ok: true, manager: "credential-manager" };
  } catch (error) {
    if (error?.code === "ENOENT") return { ok: false, manager: "credential-manager", code: "CREDENTIAL_BACKEND_MISSING" };
    return { ok: false, manager: "credential-manager", code: "CREDENTIAL_DELETE_FAILED" };
  }
}

export function probeCredentials({ exec = execFileSync } = {}) {
  try {
    exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-Command powershell.exe"], { encoding: "utf8", stdio: "ignore" });
    return { ok: true, manager: "credential-manager" };
  } catch (error) {
    return { ok: false, manager: "credential-manager", code: "CREDENTIAL_BACKEND_UNAVAILABLE", error: error?.code === "ENOENT" ? "PowerShell unavailable" : "Credential Manager probe failed" };
  }
}
