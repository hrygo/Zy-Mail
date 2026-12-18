import { inspectWebuiService, installWebuiService, removeWebuiService, stopWebuiService } from "../../install/service.js";
import { normalizeServiceResult } from "./status.js";

export function installUserService(definition = {}) {
  return installWebuiService({ ...definition, platform: "linux" }).then(normalizeServiceResult);
}

export function uninstallUserService(definition = {}) {
  return removeWebuiService({ ...definition, platform: "linux" }).then(normalizeServiceResult);
}

export function stopUserService(definition = {}) {
  return stopWebuiService({ ...definition, platform: "linux" }).then(normalizeServiceResult);
}

export function readUserServiceStatus(definition = {}) {
  return normalizeServiceResult(inspectWebuiService({ ...definition, platform: "linux" }));
}

export function probeServiceManager({ runCommand, commandExists = () => true } = {}) {
  try {
    if (!commandExists("systemctl")) return { ok: false, manager: "systemd", code: "SERVICE_MANAGER_UNAVAILABLE" };
    const result = runCommand
      ? runCommand("systemctl", ["--user", "show-environment"], { allowFailure: true })
      : inspectWebuiService({ platform: "linux" });
    return { ok: Boolean(result?.ok), manager: "systemd" };
  } catch {
    return { ok: false, manager: "systemd", code: "SERVICE_MANAGER_UNAVAILABLE" };
  }
}
