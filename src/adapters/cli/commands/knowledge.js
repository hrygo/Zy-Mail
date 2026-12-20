/** knowledge domain command routing. */
import { runCatalogCommand } from "./catalog.js";

export const KNOWLEDGE_COMMANDS = Object.freeze(["knowledge","context","capabilities"]);

export async function runKnowledgeCommand() {
  return runCatalogCommand();
}
