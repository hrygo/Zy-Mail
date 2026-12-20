import { getDb, initSchema } from "../../../db/index.js";
import { getSystemStatus } from "../services/status-service.js";

export async function statusRoutes(app, { db: providedDb } = {}) {
  const db = providedDb || getDb();
  initSchema(db);

  app.get("/api/status", async () => {
    return getSystemStatus({ db });
  });
}
