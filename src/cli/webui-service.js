import { homedir } from "node:os";

import { config } from "../config.js";
import { resolvePlatformPaths } from "../platform/paths.js";
import {
  installUserService,
  readUserServiceStatus,
  stopUserService,
  uninstallUserService,
} from "../platform/index.js";
import { waitForWebuiHealth } from "../install/health.js";

export const WEBUI_SERVICE_OPERATIONS = Object.freeze(["start", "stop", "status", "uninstall"]);

function webuiUrl(port, healthUrl = "") {
  if (healthUrl) return String(healthUrl).replace(/\/api\/health\/?$/, "");
  return `http://127.0.0.1:${port}`;
}

function serviceState(service = {}) {
  // launchd and systemd address the service by a fixed name, not by data
  // directory, so a second installation (a different ZYMAIL_HOME) can see the
  // first one's job as active while having no definition of its own. Reporting
  // that as "not-installed" next to active=true reads as a contradiction.
  if (!service.registered) return service.active ? "other-profile" : "not-installed";
  if (service.active && service.healthy) return "running";
  if (service.active) return "degraded";
  return "stopped";
}

export async function manageWebuiService({
  operation,
  platform = process.platform,
  home = homedir(),
  xdgDataHome = process.env.XDG_DATA_HOME,
  localAppData = process.env.LOCALAPPDATA,
  appData = process.env.APPDATA,
  zymailHome = process.env.ZYMAIL_HOME,
  installPaths,
  port = config.webui?.port ?? 12345,
  installImpl = installUserService,
  stopImpl = stopUserService,
  statusImpl = readUserServiceStatus,
  uninstallImpl = uninstallUserService,
  healthImpl = waitForWebuiHealth,
} = {}) {
  if (!WEBUI_SERVICE_OPERATIONS.includes(operation)) {
    throw new TypeError(`unsupported WebUI service operation: ${String(operation)}`);
  }
  const paths = installPaths ?? resolvePlatformPaths({ home, xdgDataHome, localAppData, appData, platform, zymailHome });

  if (operation === "start") {
    const service = await installImpl({ paths, port, platform });
    return { operation, service, url: webuiUrl(port, service?.health_url), state: serviceState(service) };
  }
  if (operation === "stop") {
    const service = await stopImpl({ paths, platform });
    return { operation, service, url: webuiUrl(port, service?.health_url), state: serviceState(service) };
  }
  if (operation === "uninstall") {
    const service = await uninstallImpl({ paths, platform });
    return { operation, service, url: webuiUrl(port, service?.health_url), state: serviceState(service) };
  }

  const inspected = await statusImpl({ paths, platform });
  const health = inspected?.active
    ? await healthImpl({ port, expectedService: "zy-mail-webui" })
    : { ok: false, url: webuiUrl(port), error: "WebUI service is not active" };
  const service = {
    ...inspected,
    healthy: Boolean(inspected?.registered && inspected?.enabled && inspected?.active && health.ok),
    ok: Boolean(inspected?.registered && inspected?.enabled && inspected?.active && health.ok),
    health_url: health.url,
    // "WebUI service is not active" is the health probe explaining why it
    // answered false, not something the user has to fix: a profile that never
    // registered the service says so with registered=false. Showing it as an
    // error makes a normal fresh install look broken.
    error: !inspected?.registered ? null : (health.ok ? inspected?.error : health.error || inspected?.error),
  };
  return { operation, service, health, url: webuiUrl(port, health.url), state: serviceState(service) };
}

/**
 * `state` stays a machine token (`running`, `not-installed`, `other-profile`)
 * because the JSON output and the doctor report key off it; this is the human
 * rendering. A kebab-case identifier as the first word of a Chinese sentence
 * reads like a stack trace.
 */
const STATE_LABELS = Object.freeze({
  running: "运行中",
  degraded: "运行中，但健康检查未通过",
  stopped: "已安装，当前未运行",
  "not-installed": "当前配置目录未注册",
  "other-profile": "被另一个配置目录占用",
});

export function formatWebuiServiceResult(result = {}) {
  const service = result.service || {};
  const state = result.state || serviceState(service);
  const lines = [`WebUI 后台服务：${STATE_LABELS[state] || state}`];
  // The address only means something when this profile owns a job that is
  // actually serving: a healthy stranger on port 12345 does not serve this data
  // directory, and a stopped unit serves nothing at all.
  if (result.url && state === "running") lines.push(`  访问地址：${result.url}`);
  if (state === "other-profile") {
    // The headline says whose it is; saying it again here left the reader with
    // two sentences describing the problem and one describing the way out.
    lines.push("  执行 `zy-mail webui start` 会让当前配置接管这个服务。");
  } else if (state === "not-installed") {
    lines.push("  程序已经装好，只是还没有注册后台服务；重新运行安装器会完成注册。");
  } else if (state === "stopped") {
    lines.push("  执行 `zy-mail webui start` 启动。");
  } else if (state === "degraded") {
    lines.push("  进程在运行但健康检查没有通过；可先 `zy-mail webui stop` 再 `zy-mail webui start`。");
  }
  // `enabled` is the only field the headline cannot express, and it changes what
  // happens after a reboot — which is when the user will otherwise be surprised.
  if (service.registered && service.enabled === false) {
    lines.push("  未设置开机自启；重启后需要手动执行 `zy-mail webui start`。");
  }
  if (service.log_path) lines.push(`  日志：${service.log_path}`);
  if (service.error) lines.push(`  错误：${service.error}`);
  if (result.operation === "uninstall") lines.push("  用户配置、Session、邮件数据库和附件未删除。");
  return lines.join("\n");
}
