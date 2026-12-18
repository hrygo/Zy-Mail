import { spawn } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isPathWithin } from "./path-safety.js";

const activeEnvironments = new Set();
const activeEvidenceRoots = new Set();
const activeChildren = new Set();
let cleanupHandlersInstalled = false;

function realPathOrAncestor(target) {
  let current = resolve(target);
  for (;;) {
    try {
      return realpathSync(current);
    } catch {
      const parent = dirname(current);
      if (parent === current) throw new Error(`cannot resolve an existing ancestor of ${target}`);
      current = parent;
    }
  }
}

function protectedUserDataRoots(env) {
  const roots = new Set();
  for (const home of [env.HOME, env.USERPROFILE, homedir()]) {
    if (typeof home === "string" && home.trim()) roots.add(resolve(home, ".zymail"));
  }
  if (typeof env.ZYMAIL_HOME === "string" && env.ZYMAIL_HOME.trim()) {
    roots.add(resolve(env.ZYMAIL_HOME));
  }
  return [...roots];
}

/** Fail before a test-owned path can enter the operator's persistent state. */
export function assertPathOutsideUserData(target, env = process.env, label = "test path") {
  const candidate = resolve(target);
  const candidateReal = realPathOrAncestor(candidate);
  for (const root of protectedUserDataRoots(env)) {
    if (isPathWithin(root, candidate)) {
      const error = new Error(`${label} must not be inside the user data root ${root}`);
      error.code = "TEST_PATH_NOT_ISOLATED";
      throw error;
    }
    let rootReal;
    try { rootReal = realpathSync(root); } catch { continue; }
    if (isPathWithin(rootReal, candidateReal)) {
      const error = new Error(`${label} resolves inside the user data root ${rootReal}`);
      error.code = "TEST_PATH_NOT_ISOLATED";
      throw error;
    }
  }
  return candidate;
}

function cleanupActiveEnvironments() {
  for (const child of activeChildren) {
    try { child.kill(); } catch { /* best effort during process termination */ }
  }
  activeChildren.clear();
  for (const root of activeEnvironments) {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  activeEnvironments.clear();
  for (const root of activeEvidenceRoots) {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  activeEvidenceRoots.clear();
}

function installCleanupHandlers() {
  if (cleanupHandlersInstalled) return;
  cleanupHandlersInstalled = true;
  process.once("exit", cleanupActiveEnvironments);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    const handler = () => {
      cleanupActiveEnvironments();
      process.removeListener(signal, handler);
      process.kill(process.pid, signal);
    };
    process.once(signal, handler);
  }
}

export function isolatedEnvironment(root, base, { tempRoot = join(root, "tmp") } = {}) {
  const home = join(root, "home");
  const app = join(root, "app");
  const cache = join(root, "npm-cache");
  const temp = tempRoot;
  const appData = join(home, "AppData", "Roaming");
  const localAppData = join(home, "AppData", "Local");
  for (const path of [home, app, cache, temp, appData, localAppData]) mkdirSync(path, { recursive: true, mode: 0o700 });
  const keys = ["PATH", "Path", "SystemRoot", "SystemDrive", "WINDIR", "ComSpec", "PATHEXT", "OS",
    "LANG", "LC_ALL", "TMPDIR", "TMP", "TEMP", "TERM", "NO_COLOR",
    "PLAYWRIGHT_BROWSERS_PATH", "ZYMAIL_TEST_WORKERS", "ZYMAIL_MATRIX_WORKERS",
    "ZYMAIL_VERIFY_NPM_CACHE_SEED",
    // Isolating HOME hides mise's user config; keep an explicit trust path so
    // npm/npx still resolve their Node runtime on a mise-managed machine.
    "MISE_TRUSTED_CONFIG_PATHS"];
  const env = Object.fromEntries(keys.filter(key => base[key] !== undefined).map(key => [key, base[key]]));
  if (process.platform === "win32") {
    // Pin Windows PowerShell 5.1 to built-in modules under an empty isolated
    // LOCALAPPDATA so it never rebuilds CommandAnalysis caches over large
    // runner-installed modules (e.g. Az/Pester in Program Files).
    const systemRoot = base.SystemRoot || base.WINDIR || "C:\\Windows";
    env.PSModulePath = `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\Modules`;
  }
  return { ...env, HOME: home, USERPROFILE: home, ZYMAIL_HOME: app,
    CODEX_HOME: join(home, ".codex"), XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"), XDG_CACHE_HOME: join(home, ".cache"),
    APPDATA: appData, LOCALAPPDATA: localAppData,
    npm_config_cache: cache, npm_config_userconfig: join(home, ".npmrc"),
    npm_config_globalconfig: join(home, "global.npmrc"),
    TMPDIR: temp, TMP: temp, TEMP: temp, NODE_ENV: "test" };
}

/** Bounded processes, independent logs and failures; no successful-result cache. */
export async function runTasks(tasks, {
  output, concurrency = 4, isolated = false, env = process.env, log = console.log,
  timeoutMs = 0, stopOnFailure = false, onTaskStart = null, onTaskComplete = null,
} = {}) {
  if (!output || !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) {
    throw new Error("CI_RUNNER_INVALID: output and concurrency 1..16 are required");
  }
  assertPathOutsideUserData(output, env, "task output");
  mkdirSync(output, { recursive: true });
  const results = new Array(tasks.length);
  const cancelActive = new Set();
  let next = 0;
  let stopped = false;
  async function worker() {
    while (!stopped && next < tasks.length) {
      const index = next++;
      const task = tasks[index];
      const root = join(output, String(index).padStart(3, "0"));
      mkdirSync(root, { recursive: true });
      const logPath = join(root, "output.log");
      const fd = openSync(logPath, "w");
      let fdClosed = false;
      const closeFd = () => {
        if (fdClosed) return;
        fdClosed = true;
        try { closeSync(fd); } catch { /* already closed */ }
      };
      const start = Date.now();
      const rawTimeout = task.timeoutMs ?? timeoutMs ?? 0;
      const effectiveTimeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 0;
      let environmentRoot = null;
      let evidenceTemp = null;
      let childEnvironment = null;
      let result = null;
      try {
        await onTaskStart?.(task, index);
        if (stopped) return;
        result = await new Promise(resolveResult => {
          let spawnError = null;
          let timedOut = false;
          let cancelled = false;
          let child = null;
          let timeoutTimer = null;
          let killTimer = null;
          const terminate = () => {
            try { child.kill("SIGTERM"); } catch { /* best effort */ }
            killTimer = setTimeout(() => {
              try { child.kill("SIGKILL"); } catch { /* best effort */ }
            }, 2000);
            killTimer.unref?.();
          };
          const cancel = () => {
            cancelled = true;
            if (timeoutTimer) clearTimeout(timeoutTimer);
            if (!killTimer) terminate();
          };
          const finish = code => {
            cancelActive.delete(cancel);
            if (timeoutTimer) clearTimeout(timeoutTimer);
            if (killTimer) clearTimeout(killTimer);
            if (cancelled) return resolveResult(null);
            resolveResult({
              name: task.name,
              exit_code: timedOut ? 124 : spawnError ? 1 : code ?? 1,
              ...(timedOut ? { timed_out: true } : {}),
              duration_s: (Date.now() - start) / 1000,
              log_path: logPath,
              ...(timedOut ? { error: `Task timed out after ${(effectiveTimeoutMs / 1000).toFixed(0)}s` }
                : spawnError ? { error: spawnError.message } : {}),
              ...(childEnvironment ? {
                environment: {
                  root: environmentRoot,
                  home: childEnvironment.HOME,
                  zYMAIL_HOME: childEnvironment.ZYMAIL_HOME,
                  temp: childEnvironment.TMPDIR,
                  npm_config_cache: childEnvironment.npm_config_cache,
                },
              } : {}),
            });
          };
          try {
            if (isolated) {
              installCleanupHandlers();
              environmentRoot = mkdtempSync(join(tmpdir(), "zymail-task-environment-"));
              try {
                assertPathOutsideUserData(environmentRoot, env, "task environment");
              } catch (error) {
                rmSync(environmentRoot, { recursive: true, force: true });
                throw error;
              }
              activeEnvironments.add(environmentRoot);
              evidenceTemp = join(root, "tmp");
              childEnvironment = isolatedEnvironment(environmentRoot, env, { tempRoot: evidenceTemp });
              activeEvidenceRoots.add(evidenceTemp);
            } else {
              childEnvironment = { ...env };
            }
            if (task.env && typeof task.env === "object") {
              Object.assign(childEnvironment, task.env);
            }
            if (task.nodeEnv) childEnvironment.NODE_ENV = task.nodeEnv;
            child = spawn(task.command, task.args, {
              cwd: task.cwd, env: childEnvironment,
              stdio: ["ignore", fd, fd],
              shell: process.platform === "win32" && task.command.endsWith(".cmd"),
            });
            activeChildren.add(child);
            if (stopOnFailure) cancelActive.add(cancel);
            if (effectiveTimeoutMs > 0) {
              timeoutTimer = setTimeout(() => {
                timedOut = true;
                terminate();
              }, effectiveTimeoutMs);
              timeoutTimer.unref?.();
            }
            child.once("error", error => { spawnError = error; });
            child.once("close", code => {
              activeChildren.delete(child);
              finish(code);
            });
          } catch (error) {
            cancelActive.delete(cancel);
            if (timeoutTimer) clearTimeout(timeoutTimer);
            if (killTimer) clearTimeout(killTimer);
            if (environmentRoot) activeEnvironments.delete(environmentRoot);
            resolveResult({
              name: task.name,
              exit_code: 1,
              duration_s: (Date.now() - start) / 1000,
              log_path: logPath,
              error: error.message,
              ...(childEnvironment ? {
                environment: {
                  root: environmentRoot,
                  home: childEnvironment.HOME,
                  zYMAIL_HOME: childEnvironment.ZYMAIL_HOME,
                  temp: childEnvironment.TMPDIR,
                  npm_config_cache: childEnvironment.npm_config_cache,
                },
              } : {}),
            });
          }
        });
        closeFd();
        if (result === null) {
          log(`CANCEL ${task.name} — another gate failed`);
          return;
        }
        if (stopOnFailure && result.exit_code !== 0) {
          stopped = true;
          for (const cancel of cancelActive) cancel();
        }
        if (result.error) writeFileSync(logPath, `\n${result.error}\n`, { flag: "a" });
        results[index] = result;
        const label = result.exit_code === 0 ? "PASS" : result.timed_out ? `FAIL ${task.name} [TIMEOUT]` : `FAIL ${task.name}`;
        log(`${result.exit_code === 0 ? `PASS ${task.name}` : label} (${result.duration_s.toFixed(2)}s)${result.exit_code ? ` — ${logPath}` : ""}`);
        await onTaskComplete?.(result, index);
      } finally {
        closeFd();
        if (environmentRoot) {
          activeEnvironments.delete(environmentRoot);
          rmSync(environmentRoot, { recursive: true, force: true });
        }
        if (evidenceTemp) {
          activeEvidenceRoots.delete(evidenceTemp);
          if (result?.exit_code && result.exit_code !== 0) {
            log(`RETAIN ${task.name} — isolated failure evidence: ${evidenceTemp}`);
          } else {
            rmSync(evidenceTemp, { recursive: true, force: true });
          }
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
  return results.filter(Boolean);
}
