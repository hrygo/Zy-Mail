import { inspectWebuiService, installWebuiService, removeWebuiService, stopWebuiService } from "../../install/service.js";
import { runPlatformCommand } from "../process.js";
import { normalizeServiceResult } from "./status.js";

export function installUserService(definition = {}) {
  return installWebuiService({ ...definition, platform: "win32" }).then(normalizeServiceResult);
}

export function uninstallUserService(definition = {}) {
  return removeWebuiService({ ...definition, platform: "win32" }).then(normalizeServiceResult);
}

export function stopUserService(definition = {}) {
  return stopWebuiService({ ...definition, platform: "win32" }).then(normalizeServiceResult);
}

export function readUserServiceStatus(definition = {}) {
  return normalizeServiceResult(inspectWebuiService({ ...definition, platform: "win32" }));
}

export function probeServiceManager({ runCommand } = {}) {
  try {
    const runner = runCommand || runPlatformCommand;
    const result = runner(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-Command Get-ScheduledTask -ErrorAction Stop | Out-Null",
      ],
      { allowFailure: true },
    );
    return { ok: result?.ok === true || result?.status === 0, manager: "task-scheduler" };
  } catch {
    return { ok: false, manager: "task-scheduler", code: "SERVICE_MANAGER_UNAVAILABLE" };
  }
}
