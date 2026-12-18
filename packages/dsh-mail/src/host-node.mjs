/**
 * Locate the Node runtime that the DSH host already ships.
 *
 * DEC-3 requires the marketplace track to run on the host's Node, but an
 * explicit `config.nodePath` is not the only way to honour that contract. On
 * Desktop builds DSH installs a complete, standalone Node next to its managed
 * runtime (v24.21.0 on 0.2.2-rc.3) and records the payload in `runtime.json`.
 * That tree is shared by every profile; a fresh `web` profile has no
 * `nodePath` config at all, yet the host's Node is right there.
 *
 * So when the host has not injected `nodePath`, a packed bundle looks for that
 * managed runtime first. This is deliberately *not* a PATH fallback: PATH is
 * only consulted after all host-owned candidates have been rejected, and a
 * successful discovery is reported as `host-runtime` so the status grid can
 * show where the interpreter came from. `DSH_NODE_EXECUTABLE` is not a
 * candidate — on Desktop it is the Electron executable, which only behaves
 * like Node with ELECTRON_RUN_AS_NODE=1 and ASAR-aware file APIs.
 *
 * This module is pure: all filesystem access goes through `deps`, and every
 * ambient value can be injected by tests.
 */
import { posix, win32 } from "node:path";

export const HOST_NODE_SOURCE = "host-runtime";

const HOME_SUFFIX = ["dsh-runtimes", "dsh-primary-runtime"];
const POSIX_NODE = ["dependencies", "node", "bin", "node"];
const WIN_NODE = ["dependencies", "node", "node.exe"];
const WIN_NODE_BIN = ["dependencies", "node", "bin", "node.exe"];

function absolute(value, api) {
  return typeof value === "string" && value.trim() !== "" && api.isAbsolute(value.trim())
    ? api.normalize(value.trim())
    : null;
}

function push(candidates, seen, executable, runtimeRoot) {
  if (seen.has(executable)) return;
  seen.add(executable);
  candidates.push({ executable, runtimeRoot });
}

/**
 * Ordered, de-duplicated list of host-owned Node candidates.
 * Pure string/path work — no filesystem access, so callers can inspect the
 * search order without creating anything.
 */
export function hostNodeCandidates({
  env = process.env,
  platform = process.platform,
  resourcesPath = process.resourcesPath,
  execPath = process.execPath,
} = {}) {
  const api = platform === "win32" ? win32 : posix;
  const nodeTails = platform === "win32" ? [WIN_NODE, WIN_NODE_BIN] : [POSIX_NODE];
  const candidates = [];
  const seen = new Set();

  // 1. An isolated/custom DSH_HOME, then the default home location. The host
  //    copies its runtime under `$DSH_HOME/dsh-runtimes/dsh-primary-runtime`.
  const homes = [absolute(env?.DSH_HOME, api)];
  const home = absolute(env?.HOME, api) ?? absolute(env?.USERPROFILE, api);
  if (home !== null) homes.push(api.join(home, ".dsh"));
  for (const base of homes.filter((value) => value !== null)) {
    const runtimeRoot = api.resolve(api.join(base, ...HOME_SUFFIX));
    for (const tail of nodeTails) {
      push(candidates, seen, api.resolve(api.join(runtimeRoot, ...tail)), runtimeRoot);
    }
  }

  // 2. Direct pointers at the primary runtime itself, including the copy
  //    bundled inside the .app / install directory. `process.resourcesPath`
  //    exists in Electron (the host process), while the execPath-derived
  //    layouts cover macOS .app and Windows/Linux installs.
  const runtimes = [absolute(env?.DSH_PRIMARY_RUNTIME, api)];
  const resources = absolute(resourcesPath, api);
  if (resources !== null) runtimes.push(api.resolve(api.join(resources, "runtime", "primary-runtime")));
  const executable = absolute(execPath, api);
  if (executable !== null) {
    const directory = api.dirname(executable);
    runtimes.push(api.resolve(api.join(directory, "..", "Resources", "runtime", "primary-runtime")));
    runtimes.push(api.resolve(api.join(directory, "resources", "runtime", "primary-runtime")));
  }
  for (const runtimeRoot of runtimes.filter((value) => value !== null)) {
    for (const tail of nodeTails) {
      push(candidates, seen, api.resolve(api.join(runtimeRoot, ...tail)), runtimeRoot);
    }
  }

  return candidates;
}

/**
 * Verify one DSH-managed runtime manifest. The host writes `runtime.json` with
 * a desktop version, payload digest and the Node version it provisioned; a
 * directory without that manifest is not evidence of a host-owned Node.
 */
function isManagedRuntime(root, deps, api) {
  const manifest = api.join(root, "runtime.json");
  try {
    const parsed = JSON.parse(deps.readFile(manifest));
    return typeof parsed?.desktopVersion === "string"
      && parsed.desktopVersion !== ""
      && typeof parsed?.payloadDigest === "string"
      && /^[a-f0-9]{64}$/iu.test(parsed.payloadDigest)
      && typeof parsed?.node === "string"
      && /^\d+\.\d+\.\d+$/u.test(parsed.node);
  } catch {
    return false;
  }
}

/**
 * @returns `{ executable, source, runtimeRoot }` for the first usable
 *   host-owned Node, or `null` when none of the candidates qualifies.
 */
export function findHostNode({
  env = process.env,
  platform = process.platform,
  resourcesPath = process.resourcesPath,
  execPath = process.execPath,
  deps,
} = {}) {
  if (!deps || typeof deps.isFile !== "function" || typeof deps.readFile !== "function") return null;
  const api = platform === "win32" ? win32 : posix;
  for (const candidate of hostNodeCandidates({ env, platform, resourcesPath, execPath })) {
    if (!isManagedRuntime(candidate.runtimeRoot, deps, api)) continue;
    if (!deps.isFile(candidate.executable)) continue;
    if (platform !== "win32" && typeof deps.isExecutable === "function" && !deps.isExecutable(candidate.executable)) continue;
    return { executable: candidate.executable, source: HOST_NODE_SOURCE, runtimeRoot: candidate.runtimeRoot };
  }
  return null;
}
