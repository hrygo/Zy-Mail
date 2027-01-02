import { getDb, initSchema } from "../../../db/index.js";
import { getSystemStatus } from "../services/status-service.js";

export async function statusRoutes(app, { db: providedDb, agentRuntimeManager = null } = {}) {
  const db = providedDb || getDb();
  initSchema(db);

  app.get("/api/status", async () => {
    let agentRuntimeSummary = null;
    let agentRuntimeProviders = null;
    let agentRuntimeInitError = null;

    if (agentRuntimeManager) {
      try {
        agentRuntimeSummary = typeof agentRuntimeManager.getSanitizedStatusSummary === "function"
          ? agentRuntimeManager.getSanitizedStatusSummary()
          : null;
        agentRuntimeProviders = typeof agentRuntimeManager.listProviders === "function"
          ? (agentRuntimeManager.listProviders({ refresh: false })?.providers ?? null)
          : null;
      } catch (err) {
        agentRuntimeInitError = err?.code || "AGENT_RUNTIME_STORAGE_ERROR";
      }
    }

    return getSystemStatus({
      db,
      agentRuntimeSummary,
      agentRuntimeProviders,
      agentRuntimeInitError,
    });
  });
}
