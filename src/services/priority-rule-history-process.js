import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { closeDb, enterDataVersionTracking, getDb, trackWebuiDataVersionBump } from "../db/index.js";
import { createPriorityRuleHistoryService } from "./priority-rule-history.js";

const modulePath = fileURLToPath(import.meta.url);
const unavailable = () => Object.assign(new Error("Priority rule history is busy"), {
  code: "PRIORITY_RULE_HISTORY_UNAVAILABLE",
});

// A separate PID keeps the SQLite scan and backup off the HTTP thread and
// participates in the same PID-based maintenance lock as the capture process.
export function createPriorityRuleHistoryProcess(dbPath) {
  let child;
  let pending;

  function start() {
    const runner = fork(modulePath, [dbPath], { execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] });
    child = runner;
    function disconnected() {
      if (child !== runner) return;
      child = undefined;
      pending?.reject(unavailable());
      pending = undefined;
    }
    runner.on("error", disconnected);
    runner.on("disconnect", disconnected);
    runner.on("exit", disconnected);
    runner.on("message", (message) => {
      if (runner !== child || !pending) return;
      const request = pending;
      pending = undefined;
      if (message.error) request.reject(Object.assign(new Error("History request failed"), message.error));
      else request.resolve(message);
    });
    return runner;
  }

  async function run(action, input) {
    if (pending) throw unavailable();
    const runner = child || start();
    const response = await new Promise((resolve, reject) => {
      const request = { resolve, reject };
      pending = request;
      const onSend = (error) => {
        if (error && pending === request) {
          pending = undefined;
          reject(unavailable());
        }
      };
      try { runner.send({ action, input }, onSend); } catch (error) { onSend(error); }
    });
    if (response.dataVersion) trackWebuiDataVersionBump(response.dataVersion);
    return response.result;
  }

  return {
    preview: (input) => run("preview", input),
    apply: (input) => run("apply", input),
    async close() {
      if (!child) return;
      const runner = child;
      const exited = new Promise((resolve) => runner.once("exit", resolve));
      if (runner.connected) runner.disconnect();
      await exited;
    },
  };
}

if (process.argv[1] === modulePath && process.send) {
  // getDb reopens a connection created read-only after a maintenance gate clears.
  // Preview tokens and receipts belong to the service, across those connections.
  const service = createPriorityRuleHistoryService(() => getDb(process.argv[2], { requireCurrentSchema: true }));
  process.on("disconnect", closeDb);
  process.on("message", ({ action, input }) => {
    let response;
    try {
      const tracker = { firstBefore: null, lastAfter: null, bumps: 0 };
      const result = enterDataVersionTracking(tracker, () => service[action](input));
      response = { result, dataVersion: tracker.lastAfter };
    } catch (error) {
      response = { error: { code: error.code, statusCode: error.statusCode } };
    }
    if (process.connected) process.send(response, () => {});
  });
}
