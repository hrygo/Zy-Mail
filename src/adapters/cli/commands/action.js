/** action domain command routing. */
import { runCatalogCommand } from "./catalog.js";

export const ACTION_COMMANDS = Object.freeze(["todo","topic","situation"]);

export async function runActionCommand() {
  return runCatalogCommand();
}
