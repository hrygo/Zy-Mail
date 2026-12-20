import { existsSync } from "node:fs";

/**
 * A resident WebUI process can outlive the versioned Node binary that started
 * it (for example, after a Homebrew upgrade). Resolve the child runtime at
 * launch time so those processes can use the current `node` on PATH.
 */
export function resolveNodeExecutable({
  processExecPath = process.execPath,
  nodePathExists = existsSync,
} = {}) {
  try {
    if (processExecPath && nodePathExists(processExecPath)) return processExecPath;
  } catch {
    // Fall through to PATH resolution when the old executable cannot be probed.
  }
  return "node";
}
