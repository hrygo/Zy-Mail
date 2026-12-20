/**
 * Deadline wrapper for browser compatibility work: run a task with a timeout
 * while keeping cleanup deterministic. Shared by the legacy browser-session
 * facade and the isolated Playwright adapter.
 */
export async function runWithTimeoutAndCleanup(task, {
  timeoutMs = 30000,
  timeoutMessage = "Operation timed out",
  onTimeout = async () => {},
} = {}) {
  let timeoutTimer;
  let timedOut = false;
  let cleanupPromise = Promise.resolve();
  const taskPromise = Promise.resolve().then(task);
  taskPromise.catch(() => {});

  try {
    return await Promise.race([
      taskPromise,
      new Promise((_, reject) => {
        timeoutTimer = setTimeout(() => {
          timedOut = true;
          cleanupPromise = Promise.resolve().then(onTimeout).catch(() => {});
          reject(new Error(timeoutMessage));
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timeoutTimer);
    if (timedOut) {
      await cleanupPromise;
      await taskPromise.catch(() => {});
    }
  }
}
