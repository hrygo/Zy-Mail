#!/usr/bin/env node
import { resolveCurrentPlatformPaths } from "../src/platform/paths.js";
import { installWebuiService, removeWebuiService } from "../src/install/service.js";
import { withInstallLock } from "../src/install/lock.js";
import { openUrl } from "../src/platform/open-url.js";

const args = process.argv.slice(2);
const json = args.includes("--json");
const noOpen = json || args.includes("--no-open");
const removing = args.includes("--remove");
let result;
try {
  const paths = resolveCurrentPlatformPaths();
  result = await withInstallLock(
    () => removing
      ? removeWebuiService({ paths })
      : installWebuiService({ paths }),
    { lockPath: paths.installLockPath, label: "WebUI service installer" },
  );
} catch (error) {
  result = { ok: false, code: error.code || error.message?.match(/^([A-Z][A-Z0-9_]+):/)?.[1] || "SERVICE_REGISTRATION_FAILED", error: error.message || "service operation failed" };
}

if (json) {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} else if (result.ok) {
  console.log(removing
    ? `WebUI service removed (${result.manager}).`
    : `WebUI service ready (${result.manager}).`);
  const url = result.health_url ? String(result.health_url).replace(/\/api\/health\/?$/, "") : "";
  if (url) console.log(`WebUI URL: ${url}`);
  if (!removing && !noOpen && url) {
    try { openUrl(url); } catch { /* Browser launch is best effort. */ }
  }
} else {
  console.error(`WebUI service failed: ${result.error || result.code}`);
}
process.exitCode = result.ok ? 0 : 22;
