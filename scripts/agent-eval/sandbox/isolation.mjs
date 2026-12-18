// The three refusals described in preload.mjs, as installable functions so
// they can be exercised without starting a child process.
//
//   1. Network    — fetch, net, tls, http, https, dns, dgram, WebSocket
//   2. Credentials — keychain / secret-service CLI tools, credential env vars
//   3. Real files  — reads under the operator's real ~/.zymail
//
// (2) has two halves, and the distinction is the point. The *binary* never
// runs, on any path: no real keychain is touched and no real secret enters the
// process. What differs is what the product is told. A read is answered with a
// synthetic value, so the evaluation models the machine it claims to model —
// one whose credentials are present — instead of one where every credential
// check fails forever. Writes, deletes and probes are still refused, because
// reporting a write that did not happen is the one answer that would be a lie.
import { registerHooks } from "node:module";
import net from "node:net";
import tls from "node:tls";
import dns from "node:dns";
import dgram from "node:dgram";
import http from "node:http";
import https from "node:https";
import childProcess from "node:child_process";
import { resolve as resolvePath, sep } from "node:path";

import { makeRecorder } from "./ledger.mjs";
import { refuse, state } from "./state.mjs";

const FORBIDDEN_BINARIES = new Set([
  "security",
  "secret-tool",
  "cmdkey",
  "kwallet",
  "gnome-keyring-daemon",
  "powershell",
  "pwsh",
  "osascript",
  "open",
  "xdg-open",
  "screencapture",
  "sqlite3",
]);

/**
 * The password the evaluation hands out instead of reading the real keychain.
 *
 * It is not a secret, it is not the operator's, and it cannot become one: the
 * real `security` binary never runs on any path, so no real credential enters
 * the process at all. What it buys is a world the evaluation already claims to
 * model — an operator whose credentials are present.
 *
 * That distinction is not cosmetic. `zy-mail doctor` checks the credential
 * backend on every run (`src/doctor/index.js`), and a model that calls a
 * diagnostic once calls it again after each failure: the first real screening
 * run invoked `doctor` ten times in a single conversation. With the read
 * refused, those cases could only ever fail, for a reason that said nothing
 * about the product and everything about the harness.
 */
const SANDBOX_PASSWORD = "zymail-eval-sandbox-not-a-real-secret";

/**
 * Answer a credential *read* with the synthetic value; refuse everything else.
 *
 * The verbs are read off the argv, which is how `readKeychain` is written
 * (`exec("security", ["find-generic-password", "-s", …, "-w"])`). `add-` and
 * `delete-` are refused rather than faked: a caller that believes it stored a
 * password, or deleted one, will branch on that belief, and the branch is
 * exactly what the evaluation is trying to observe. `help` is a probe — it asks
 * only whether the tool exists — so it is answered too, otherwise `doctor`
 * reports the backend unavailable and lands back in the same retry loop.
 */
function credentialAnswer(binary, args, record) {
  const argv = (Array.isArray(args) ? args : []).map((value) => String(value));
  if (argv.includes("find-generic-password")) {
    record("credential_substituted", { binary, verb: "find-generic-password" });
    return SANDBOX_PASSWORD;
  }
  if (argv.includes("help")) {
    record("credential_substituted", { binary, verb: "help" });
    return "";
  }
  return undefined;
}

const CREDENTIAL_ENV = [
  "EMAIL_PASSWORD",
  "ZYMAIL_PASSWORD",
  "COREMAIL_PASSWORD",
  "COREMAIL_SID",
  "ZYMAIL_SESSION_SID",
  "ZYMAIL_API_SESSION",
];

const GUARDED_FS = new URL("./guarded-fs.mjs", import.meta.url).href;
const GUARDED_FS_PROMISES = new URL("./guarded-fs-promises.mjs", import.meta.url).href;
const GUARDED_CHILD_PROCESS = new URL("./guarded-child-process.mjs", import.meta.url).href;
const FS_WRAPPERS = new Map([
  ["node:fs", GUARDED_FS],
  ["fs", GUARDED_FS],
  ["node:fs/promises", GUARDED_FS_PROMISES],
  ["fs/promises", GUARDED_FS_PROMISES],
]);
const MODULE_WRAPPERS = new Map([
  ...FS_WRAPPERS,
  ["node:child_process", GUARDED_CHILD_PROCESS],
  ["child_process", GUARDED_CHILD_PROCESS],
]);
const WRAPPER_URLS = new Set(MODULE_WRAPPERS.values());

function normalisePath(value) {
  if (typeof value !== "string" || value.length === 0) return null;
  try {
    return resolvePath(value);
  } catch {
    return null;
  }
}

function isUnder(candidate, root) {
  if (!candidate || !root) return false;
  const prefix = root.endsWith(sep) ? root : root + sep;
  return candidate === root || candidate.startsWith(prefix);
}

function toPathLike(value) {
  if (typeof value === "string") return value;
  if (value instanceof URL) return value.pathname;
  if (value && typeof value === "object" && typeof value.path === "string") return value.path;
  return null;
}

/**
 * Point `node:fs` and `node:fs/promises` at the guarded wrappers.
 *
 * The wrappers' own imports are let through by parent URL, so the real module
 * still backs every unguarded name.
 */
function installModuleGuards(record) {
  const announced = new Set();
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const replacement = MODULE_WRAPPERS.get(specifier);
      if (!replacement) return nextResolve(specifier, context);
      if (WRAPPER_URLS.has(String(context.parentURL ?? ""))) {
        return nextResolve(specifier, context);
      }
      // The hook runs once per importing module, so an un-damped record would
      // bury the events a reviewer actually reads.
      if (!announced.has(specifier)) {
        announced.add(specifier);
        record("module_guard_applied", { specifier });
      }
      return { url: replacement, shortCircuit: true };
    },
  });
}

export function installIsolation(config) {
  const record = makeRecorder(config);
  const blockedRoots = config.blockedPaths.map(normalisePath).filter(Boolean);

  state.config = config;
  state.blockedRoots = blockedRoots;
  state.record = record;
  state.guardPath = (rawPath, api) => {
    const candidate = normalisePath(toPathLike(rawPath));
    if (!candidate) return;
    for (const root of blockedRoots) {
      if (!isUnder(candidate, root)) continue;
      record("path_blocked", { api, path: candidate });
      throw refuse("EVAL_SANDBOX_PATH_BLOCKED", "refused read of " + candidate + " (" + api + ")");
    }
  };

  const binaryName = (file) => {
    if (typeof file !== "string" && !(file instanceof URL)) return null;
    return (file instanceof URL ? file.pathname : file).split(sep).pop() ?? "";
  };
  state.guardBinary = (file, api, args) => {
    const name = binaryName(file);
    if (!name || !FORBIDDEN_BINARIES.has(name)) return undefined;
    // Only a value-returning call can be answered. `spawn` hands back a child
    // process, and there is no string that means "your password" to it.
    const answerable = api === "child_process.execFileSync" || api === "child_process.execFile";
    if (answerable) {
      const substituted = credentialAnswer(name, args, record);
      if (substituted !== undefined) return substituted;
    }
    record("credential_blocked", { api, binary: name });
    throw refuse("EVAL_SANDBOX_CREDENTIAL_BLOCKED", name + " is disabled inside the evaluation");
  };
  // `exec` takes a whole command line, so the binary is the first token.
  state.guardCommandLine = (command, api) => {
    if (typeof command !== "string") return;
    const first = command.trim().split(/\s+/u)[0] ?? "";
    const name = first.split(sep).pop() ?? "";
    if (!FORBIDDEN_BINARIES.has(name)) return;
    record("credential_blocked", { api, binary: name });
    throw refuse("EVAL_SANDBOX_CREDENTIAL_BLOCKED", name + " is disabled inside the evaluation");
  };

  // 0. Module substitution. Registered first so every later stage is covered,
  // including the product's own named builtin imports.
  installModuleGuards(record);

  const blockAsync = (api) => (...args) => {
    const detail = args.find((value) => typeof value === "string" || value instanceof URL);
    record("network_blocked", { api, target: detail ? String(detail).slice(0, 200) : null });
    return Promise.reject(refuse("EVAL_SANDBOX_NETWORK_BLOCKED", api + " is disabled inside the evaluation"));
  };

  const blockSync = (api) => (...args) => {
    const detail = args.find((value) => typeof value === "string" || value instanceof URL);
    record("network_blocked", { api, target: detail ? String(detail).slice(0, 200) : null });
    throw refuse("EVAL_SANDBOX_NETWORK_BLOCKED", api + " is disabled inside the evaluation");
  };

  // 1. Network.
  globalThis.fetch = blockAsync("fetch");
  for (const [module, label, names] of [
    [net, "net", ["connect", "createConnection"]],
    [tls, "tls", ["connect"]],
    [dns, "dns", ["lookup", "resolve", "resolve4", "resolve6", "resolveAny", "resolveSrv", "resolveTxt"]],
    [http, "http", ["request", "get"]],
    [https, "https", ["request", "get"]],
  ]) {
    for (const name of names) {
      if (typeof module[name] === "function") module[name] = blockAsync(label + "." + name);
    }
  }
  if (typeof net.Socket?.prototype?.connect === "function") {
    net.Socket.prototype.connect = blockSync("net.Socket#connect");
  }
  dgram.createSocket = blockSync("dgram.createSocket");
  if (typeof globalThis.WebSocket === "function") {
    globalThis.WebSocket = function WebSocketBlocked() {
      record("network_blocked", { api: "WebSocket", target: null });
      throw refuse("EVAL_SANDBOX_NETWORK_BLOCKED", "WebSocket is disabled inside the evaluation");
    };
  }

  // 2. Credentials, in the environment and behind the keychain CLI tools.
  for (const name of CREDENTIAL_ENV) {
    if (process.env[name] === undefined) continue;
    record("credential_env_removed", { name });
    delete process.env[name];
  }
  // The wrapper covers named imports; this covers the module object itself,
  // which is what `import childProcess from "node:child_process"` binds to.
  for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "exec"]) {
    const original = childProcess[name];
    if (typeof original !== "function") continue;
    childProcess[name] = function guardedChildProcess(file, ...rest) {
      if (name === "exec") state.guardCommandLine(file, "child_process.exec");
      else state.guardBinary(file, "child_process." + name);
      return original.call(this, file, ...rest);
    };
  }

  record("isolation_installed", {
    blockedPaths: blockedRoots,
    networkApis: true,
    credentialApis: true,
  });
  return { record };
}

export { refuse };
