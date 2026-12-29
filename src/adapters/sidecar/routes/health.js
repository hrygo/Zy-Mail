import { getDb, initSchema, getWebuiDataVersion, getWebuiSyncState } from "../../../db/index.js";
import { getCoremailSessionStatus, getSystemStatus } from "../services/status-service.js";

export async function healthRoutes(app, { db: providedDb, runtimeIdentity } = {}) {
  const db = providedDb || getDb();
  initSchema(db);
  const identity = runtimeIdentity && { version: runtimeIdentity.version, build_id: runtimeIdentity.build_id };
  app.get("/api/health", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const sync = getWebuiSyncState(db);
    const includeSessionState = request.headers["x-zymail-ui"] === "1";
    return {
      status: "ok",
      service: "zy-mail-webui",
      dataVersion: getWebuiDataVersion(db),
      sync,
      ...(includeSessionState
        ? {
            sessionState: getCoremailSessionStatus(sync).state,
            systemOverall: getSystemStatus({ db, probeSearch: false }).overall,
          }
        : {}),
      ...identity,
    };
  });
}
