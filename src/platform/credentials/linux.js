import { execFileSync } from "node:child_process";

import { readSecretService, writeSecretService } from "../../auth/credential-backends/linux.js";

export function getPassword({ service, account, exec = execFileSync } = {}) {
  return readSecretService(service, account, exec);
}

export function setPassword({ service, account, value, exec = execFileSync } = {}) {
  return writeSecretService(service, account, value, exec);
}

export function deletePassword({ service, account, exec = execFileSync } = {}) {
  try {
    exec("secret-tool", ["clear", "service", service, "account", account], { encoding: "utf8" });
    return { ok: true, manager: "secret-service" };
  } catch (error) {
    if (error?.code === "ENOENT") return { ok: false, manager: "secret-service", code: "CREDENTIAL_BACKEND_MISSING" };
    return { ok: false, manager: "secret-service", code: "CREDENTIAL_DELETE_FAILED" };
  }
}

export function probeCredentials({ exec = execFileSync } = {}) {
  try {
    exec("secret-tool", ["--help"], { encoding: "utf8", stdio: "ignore" });
    return { ok: true, manager: "secret-service" };
  } catch (error) {
    return { ok: false, manager: "secret-service", code: "CREDENTIAL_BACKEND_UNAVAILABLE", error: error?.code === "ENOENT" ? "secret-tool unavailable" : "Secret Service probe failed" };
  }
}
