/** mail domain command routing. */
import { runCatalogCommand } from "./catalog.js";

export const MAIL_COMMANDS = Object.freeze(["query","contacts","template","mail","sync-threads","backfill-threads","backfill","backfill-images","backfill-attachments","sync-read-state","normalize-dates","migrate","migration","build-contacts","send-feishu","sync-tasks","sync-contacts","extract","fetch-sent","digest","search-index"]);

export async function runMailCommand() {
  return runCatalogCommand();
}
