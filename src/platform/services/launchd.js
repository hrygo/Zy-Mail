import { inspectWebuiService, installWebuiService, removeWebuiService, stopWebuiService } from "../../install/service.js";
import { normalizeServiceResult } from "./status.js";

export function installUserService(definition = {}) {
  return installWebuiService({ ...definition, platform: "darwin" }).then(normalizeServiceResult);
}

export function uninstallUserService(definition = {}) {
  return removeWebuiService({ ...definition, platform: "darwin" }).then(normalizeServiceResult);
}

export function stopUserService(definition = {}) {
  return stopWebuiService({ ...definition, platform: "darwin" }).then(normalizeServiceResult);
}

export function readUserServiceStatus(definition = {}) {
  return normalizeServiceResult(inspectWebuiService({ ...definition, platform: "darwin" }));
}

export function probeServiceManager({ runCommand } = {}) {
  try {
    const result = runCommand
      ? runCommand("launchctl", ["help"], { allowFailure: true })
      : inspectWebuiService({ platform: "darwin" });
    return { ok: Boolean(result?.ok), manager: "launchd" };
  } catch {
    return { ok: false, manager: "launchd", code: "SERVICE_MANAGER_UNAVAILABLE" };
  }
}
