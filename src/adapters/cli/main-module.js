/**
 * True when the module identified by a file URL is the process entry point.
 *
 * Node resolves import.meta.url through symlinks while process.argv[1] keeps
 * the path the caller used. Installed CLIs run through the current/... link,
 * so path string equality silently skips their main-module guard. Compare
 * canonical paths instead. For a path that does not exist, preserve the
 * original URL comparison its callers and tests rely on.
 */
import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

export function isMainModule(moduleUrl, argvPath = process.argv[1]) {
  if (typeof moduleUrl !== "string" || !moduleUrl.startsWith("file:") || !argvPath) return false;
  try {
    return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(argvPath);
  } catch {
    return moduleUrl === pathToFileURL(argvPath).href;
  }
}
