import { automaticCheckDelay, checkForUpdate, UPDATE_CHECK_INTERVAL_MS } from "./check.js";

const RETRY_IDLE_MS = 15 * 60 * 1000;
const RETRY_MAINTENANCE_MS = 30_000;
const STARTUP_DELAY_MS = 30_000;

/** Start after the workbench has bound its socket. All discovery runs off the startup path. */
export function startUpdateScheduler({ now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, readContext, ...options }) {
  const controller = new AbortController();
  let timer = null;
  let running;

  function schedule(delay) {
    timer = setTimer(() => {
      timer = null;
      running = run();
      return running;
    }, delay);
    timer?.unref?.();
  }

  async function run() {
    if (controller.signal.aborted) return;
    let remaining;
    try {
      const result = await checkForUpdate({ ...options, ...readContext?.(), now, trigger: "automatic", signal: controller.signal });
      if (result.status === "not_configured") {
        remaining = UPDATE_CHECK_INTERVAL_MS;
      } else {
        remaining = result.error?.code === "UPDATE_CHECK_PAUSED"
          ? RETRY_MAINTENANCE_MS : automaticCheckDelay(result, now);
      }
    } catch {
      // A scheduler failure must not affect the workbench lifecycle.
    }
    if (!controller.signal.aborted) {
      schedule(remaining > 0 ? remaining : RETRY_IDLE_MS);
    }
  }

  if (readContext || options.config?.enabled === true) schedule(STARTUP_DELAY_MS);
  return {
    stop() {
      controller.abort();
      if (timer !== null) clearTimer(timer);
      timer = null;
      return running;
    },
  };
}
