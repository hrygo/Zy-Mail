import { appendFileSync } from "node:fs";
import { join } from "node:path";
const [root, instanceId, serializedInstallation, fixtureMode] = process.argv.slice(2);
const installation = JSON.parse(serializedInstallation);
const { buildWebuiServer, startWebui } = await import("../../src/webui/server.js");

const { getDb } = await import("../../src/db/index.js");
const { searchCachedMail } = await import("../../src/managed/product-worker.js");
const fixtureAuthorization = fixtureMode === "allow-synthetic-mail" ? {
  currentPolicy: () => "a".repeat(64),
  mailboxStatus: () => "authenticated",
  search: query => searchCachedMail(getDb(), query),
} : undefined;

const app = await startWebui({
  port: 0,
  openBrowser: false,
  sharedInstanceId: instanceId || undefined,
  sharedAuthorizationOptions: fixtureAuthorization,
  readInstallation: () => installation,
  serverFactory: options => buildWebuiServer({
    ...options,
    distDir: root,
    schedulerFactory: () => ({
      start() { appendFileSync(join(installation.dataHome, "fixture-scheduler.log"), "start\n"); },
      stop() { appendFileSync(join(installation.dataHome, "fixture-scheduler.log"), "stop\n"); },
    }),
    searchIndexSchedulerFactory: () => ({ start() {}, stop() {} }),
    hindsightWorkerFactory: () => ({ start() {}, stop() {} }),
  }),
});
if (fixtureAuthorization) {
  getDb().prepare("INSERT OR IGNORE INTO emails (message_id, subject, from_name, date, is_read) VALUES (?, ?, ?, ?, ?)")
    .run("synthetic", "Shared fixture approval", "Fixture", "2026-12-02T01:00:00Z", 0);
}
process.send({ port: app.server.address().port }, () => process.disconnect());
