import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getSearchIndexStatus, SEARCH_INDEX_VERSION } from "../../../db/index.js";
import { resolveNodeExecutable } from "./node-runtime.js";

const SERVICE_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SCRIPT = resolve(SERVICE_DIR, "../../../../scripts/pipeline/search-index.js");
const DEFAULT_CWD = resolve(SERVICE_DIR, "../../../..");
const AUTO_BUILD_STATUSES = new Set(["missing", "building", "failed", "degraded"]);

function isAutoBuildRequired(status) {
  if (!status || status.status === "disabled" || status.ready) return false;
  if (status.support?.supported === false) return false;
  return AUTO_BUILD_STATUSES.has(status.status) || status.version !== SEARCH_INDEX_VERSION;
}

export function createSearchIndexScheduler({
  db,
  dbPath,
  getStatus = () => getSearchIndexStatus(db, { verify: true, probe: true }),
  isIdle = () => true,
  spawnProcess = spawn,
  scriptPath = DEFAULT_SCRIPT,
  cwd = DEFAULT_CWD,
  processExecPath = process.execPath,
  nodePathExists,
  initialDelayMs = 1000,
  retryDelayMs = 5 * 60 * 1000,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  logger = console,
} = {}) {
  if (!dbPath || dbPath === ":memory:") {
    return { start() {}, stop() {}, async tickNow() {} };
  }

  let stopped = true;
  let timer = null;
  let child = null;
  let childClosed;

  const schedule = (delayMs = retryDelayMs) => {
    if (stopped) return;
    if (timer) clearTimer(timer);
    timer = setTimer(() => tick(), delayMs);
    timer?.unref?.();
  };

  const finishChild = () => {
    child = null;
    if (!stopped) schedule(retryDelayMs);
  };

  const tick = async () => {
    if (stopped || child) return;
    let status;
    try {
      status = getStatus();
    } catch (error) {
      logger.warn?.("[webui-search-index] status check failed:", error instanceof Error ? error.message : String(error));
      schedule(retryDelayMs);
      return;
    }
    if (!isAutoBuildRequired(status) || !isIdle()) {
      schedule(retryDelayMs);
      return;
    }

    try {
      const nodeExecutable = resolveNodeExecutable({ processExecPath, nodePathExists });
      child = spawnProcess(nodeExecutable, [scriptPath, "rebuild", "--background", "--json"], {
        cwd,
        stdio: "ignore",
        windowsHide: true,
      });
      let finished = false;
      const onFinish = () => {
        if (finished) return;
        finished = true;
        finishChild();
      };
      childClosed = new Promise(resolveClose => {
        child.on("error", () => {});
        child.once("close", () => {
          onFinish();
          resolveClose();
        });
      });
      child.unref?.();
    } catch (error) {
      child = null;
      logger.warn?.("[webui-search-index] rebuild launch failed:", error instanceof Error ? error.message : String(error));
      schedule(retryDelayMs);
    }
  };

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      schedule(initialDelayMs);
    },
    async stop() {
      stopped = true;
      if (timer) clearTimer(timer);
      timer = null;
      const closed = childClosed;
      child?.kill?.("SIGTERM");
      await closed;
    },
    tickNow: tick,
  };
}
