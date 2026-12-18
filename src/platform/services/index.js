import * as launchd from "./launchd.js";
import * as systemd from "./systemd.js";
import * as taskScheduler from "./task-scheduler.js";

export function providerFor(platform = process.platform) {
  if (platform === "darwin") return launchd;
  if (platform === "linux") return systemd;
  if (platform === "win32") return taskScheduler;
  return null;
}

export { launchd, systemd, taskScheduler };
