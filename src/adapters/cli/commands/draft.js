/** draft domain command routing. */
import { runCatalogCommand } from "./catalog.js";

export const DRAFT_COMMANDS = Object.freeze(["draft","send","recall","attachment"]);

export async function runDraftCommand() {
  return runCatalogCommand();
}
