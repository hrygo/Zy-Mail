/**
 * Component status for Zy-Mail as seen from this host.
 *
 * The point of this module is to *not* synthesize one green light. Zy-Mail is
 * several independent things: a runtime the plugin can run, a remote Coremail
 * session, a WebUI service, and the Skill the agent is reading. Each has its
 * own evidence and its own failure mode, and a healthy WebUI says nothing
 * about whether the CLI still answers.
 *
 * So: every component reports a state plus the evidence behind it, `unknown`
 * stays `unknown` when there is nothing to observe, and nothing here reads mail
 * content, credential files or absolute paths.
 */
import { abortable } from "./abortable.mjs";
import { inspectHostCliPath, nodeContractViolation, satisfiesNodeRange } from "./launch.mjs";
import { validateLoopbackUrl } from "./url.mjs";

export const STATUS_SCHEMA_VERSION = 2;

const RUNTIME_TTL_MS = 60_000;
const WEBUI_TTL_MS = 10_000;
const WEBUI_TIMEOUT_MS = 20_000;
const VERSION_TIMEOUT_MS = 10_000;
const SESSION_TIMEOUT_MS = 4_000;
const SESSION_MAX_BYTES = 256 * 1024;

/**
 * Ask the configured Node for the module Zy-Mail actually needs.
 *
 * A file that exists and is executable is not a usable runtime; `node:sqlite`
 * is what this product builds on, so the probe loads it and reports a distinct
 * exit code for "module missing" versus "module import failed".
 */
// The probe answers two questions in one spawn: does this Node load
// `node:sqlite`, and which Node is it. The version is printed first so the
// answer survives either exit path.
const SQLITE_PROBE = "import('node:sqlite').then((m)=>{process.stdout.write(process.versions.node);process.exit(typeof m.DatabaseSync==='function'?0:3)},()=>{process.stdout.write(process.versions.node);process.exit(2)})";

const WEBUI_STATES = Object.freeze({
  running: "running",
  degraded: "degraded",
  stopped: "stopped",
  "not-installed": "not_installed",
});

const SESSION_STATES = Object.freeze({
  healthy: "ready",
  needs_action: "login_required",
  stale: "stale",
  unknown: "unknown",
  disabled: "unknown",
});

function nowIso(now) {
  try {
    return now().toISOString();
  } catch {
    return new Date().toISOString();
  }
}

/**
 * Extract the product version from `--version` output.
 *
 * The CLI prints `zy-mail v1.18.6`, so neither the first token nor the whole
 * line is the version. Only an exact semver triple is accepted; anything else
 * reports `null` and stays a mismatch rather than being coerced into a match.
 */
export function parseVersion(stdout) {
  // No leading `\b`: the CLI prints `zy-mail v1.18.6`, and `v` is a word
  // character, so a word boundary before the digits never exists.
  const match = /(?<![\d.])(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/u.exec(String(stdout ?? ""));
  return match === null ? "" : match[1];
}

/** Read a bounded JSON body from a loopback URL. */
async function readLoopbackJson(rawUrl, { signal, timeoutMs = SESSION_TIMEOUT_MS } = {}) {
  const base = validateLoopbackUrl(rawUrl);
  if (!base.ok) return { ok: false, code: base.code };
  const target = new URL("/api/status", base.href).href;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
  const forward = () => controller.abort(signal?.reason ?? new Error("aborted"));
  if (signal?.aborted) forward();
  else signal?.addEventListener("abort", forward, { once: true });
  try {
    const response = await fetch(target, {
      redirect: "error",
      cache: "no-store",
      signal: controller.signal,
      headers: { accept: "application/json" },
    });
    if (!response.ok) return { ok: false, code: `HTTP_${response.status}` };
    const text = await response.text();
    if (text.length > SESSION_MAX_BYTES) return { ok: false, code: "BODY_TOO_LARGE" };
    const value = JSON.parse(text);
    return typeof value === "object" && value !== null ? { ok: true, body: value } : { ok: false, code: "BODY_INVALID" };
  } catch (error) {
    return { ok: false, code: error?.name === "AbortError" ? "TIMEOUT" : "REQUEST_FAILED" };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", forward);
  }
}

function sessionComponent(body) {
  const components = Array.isArray(body?.components) ? body.components : [];
  return components.find((item) => item && item.id === "coremail.session") ?? null;
}

/**
 * @param options.resolve - returns the `resolveProduct` result.
 * @param options.runner - the CLI runner.
 * @param options.skill - runtime Skill view.
 * @param options.skillLookup - builds the asking agent's registry view, so the
 *   Skill winner is reported as that agent would see it rather than globally.
 */
export function createStatusService({
  resolve,
  runner,
  skill,
  skillLookup,
  configIssues = [],
  inspectHostPath = (product) => inspectHostCliPath({ product }),
  hasDshShellEntry = () => false,
  // DEC-3: a packed/marketplace install must use the host-injected Node.
  // Turning this off is only for tests and for an explicit future rollback.
  requireHostNode = true,
  now = () => new Date(),
}) {
  const runtimeCache = { at: 0, key: "", value: null };
  const webuiCache = { at: 0, value: null };
  let runtimeInflight = null;
  let webuiInflight = null;
  let generation = 0;

  function timeNow() {
    try {
      const value = now();
      return value instanceof Date ? value.getTime() : Number(value);
    } catch {
      return Date.now();
    }
  }

  async function probeRuntime(signal) {
    const resolved = resolve();
    if (!resolved.ok) {
      // Some resolve failures mean the installed product is present but wrong
      // (version/Node), not that it is missing. Keep those distinct so the
      // setup host can refuse to install over a broken version.
      const invalid = new Set(["VERSION_MISMATCH", "SETUP_INVALID", "NODE_VERSION"]);
      // The hints say which field closes the gap, so the status can name a key
      // instead of telling the user to "run setup".
      return {
        state: invalid.has(resolved.code) ? "invalid" : "setup_required",
        code: resolved.code,
        detail: resolved.message,
        hints: resolved.hints ?? [],
        // A locked-version failure names both sides; other resolve failures
        // have no pair to report and keep their existing shape.
        ...(resolved.code === "VERSION_MISMATCH"
          ? {
            product_version: typeof resolved.product_version === "string" ? resolved.product_version : null,
            expected_version: typeof resolved.expected_version === "string" ? resolved.expected_version : null,
          }
          : {}),
      };
    }
    if (requireHostNode && nodeContractViolation(resolved) !== null) {
      // Do not cache: a host config edit must be picked up on the next probe.
      // `node:sqlite` cannot be probed meaningfully when the runtime is not the
      // one this host selected, so report the contract gap instead of a green
      // light borrowed from whatever Node happened to be on PATH.
      return {
        state: "invalid",
        code: "NODE_UNAVAILABLE",
        root_source: resolved.rootSource,
        node_source: resolved.nodeSource,
        expected_node: resolved.product.nodeRange,
      };
    }
    const key = `${resolved.product.root}\0${resolved.executable}\0${resolved.product.version}`;
    const cached = runtimeCache.value;
    if (cached !== null && runtimeCache.key === key && timeNow() - runtimeCache.at < RUNTIME_TTL_MS) {
      return abortable(Promise.resolve(cached), signal);
    }
    if (runtimeInflight !== null && runtimeInflight.key === key) {
      return abortable(runtimeInflight.promise, signal);
    }
    const startedGeneration = generation;
    const run = (async () => {
      let value;
      try {
        // The shared probe is bounded by its own timeout. Each caller races
        // its own signal so one closed panel cannot cancel the others.
        const versionRun = await runner.runCli(["--version"], { timeoutMs: VERSION_TIMEOUT_MS });
        if (versionRun.exitCode !== 0) {
          value = { state: "invalid", code: "RUNTIME_UNRESPONSIVE" };
        } else {
          // `zy-mail --version` prints `zy-mail v1.18.6`: the number is not the
          // first token, and taking the first token would report "zy-mail" as a
          // mismatching version forever.
          const reported = parseVersion(versionRun.stdout);
          if (reported !== resolved.product.version) {
            value = {
              state: "invalid",
              code: "VERSION_MISMATCH",
              product_version: reported === "" ? null : reported,
              expected_version: resolved.product.version,
            };
          } else {
            const sqliteRun = await runner.runNode(["-e", SQLITE_PROBE], { timeoutMs: VERSION_TIMEOUT_MS });
            const nodeVersion = typeof sqliteRun.stdout === "string" && sqliteRun.stdout.trim() !== ""
              ? sqliteRun.stdout.trim()
              : null;
            const nodeSupported = satisfiesNodeRange(nodeVersion, resolved.product.nodeRange);
            const provenance = {
              root_source: resolved.rootSource,
              node_source: resolved.nodeSource,
              node_version: nodeVersion,
              node_supported: nodeSupported,
            };
            if (sqliteRun.exitCode !== 0) {
              value = {
                state: "invalid",
                code: sqliteRun.exitCode === 3 ? "NODE_SQLITE_MISSING" : "NODE_SQLITE_UNAVAILABLE",
                node_sqlite: false,
                ...provenance,
              };
            } else if (nodeSupported === false) {
              // Zy-Mail states the Node floor it needs; a Node below it is a
              // configuration that looks complete and is not.
              value = {
                state: "invalid",
                code: "NODE_VERSION_UNSUPPORTED",
                node_sqlite: true,
                expected_node: resolved.product.nodeRange,
                ...provenance,
              };
            } else {
              value = { state: "ready", product_version: resolved.product.version, node_sqlite: true, ...provenance };
            }
          }
        }
      } catch (error) {
        value = {
          state: "setup_required",
          code: error?.code ?? "RUNTIME_UNRESOLVED",
          detail: error instanceof Error ? error.message : "runtime could not be resolved",
        };
      }
      if (startedGeneration === generation && (value.state === "ready" || value.state === "invalid")) {
        runtimeCache.at = timeNow();
        runtimeCache.key = key;
        runtimeCache.value = value;
      }
      return value;
    })().finally(() => {
      if (runtimeInflight?.promise === run) runtimeInflight = null;
    });
    runtimeInflight = { key, promise: run };
    return abortable(run, signal);
  }

  async function readWebui(signal) {
    if (webuiCache.value !== null && timeNow() - webuiCache.at < WEBUI_TTL_MS) {
      return abortable(Promise.resolve(webuiCache.value), signal);
    }
    if (webuiInflight !== null) return abortable(webuiInflight, signal);
    const startedGeneration = generation;
    const run = (async () => {
      let value;
      try {
        const runResult = await runner.runAgentJson(["webui", "status"], { timeoutMs: WEBUI_TIMEOUT_MS });
        const envelope = runResult.envelope;
        if (envelope === null) {
          value = { state: "unknown", code: "WEBUI_STATUS_UNAVAILABLE" };
        } else {
          const data = envelope.data ?? {};
          const state = WEBUI_STATES[String(data.state ?? "")] ?? "unknown";
          const liveVersion = data.health?.body?.version;
          value = {
            state,
            version: typeof liveVersion === "string" && /^\d+\.\d+\.\d+$/u.test(liveVersion) ? liveVersion : null,
            code: typeof envelope.code === "string" ? envelope.code : null,
            url: typeof data.url === "string" ? data.url : null,
          };
        }
      } catch (error) {
        value = { state: "unknown", code: error?.code ?? "WEBUI_STATUS_FAILED" };
      }
      // A timeout or unreadable envelope is not evidence of a stable state;
      // the next poll must probe again instead of serving "unknown" for 10s.
      if (startedGeneration === generation && value.state !== "unknown") {
        webuiCache.at = timeNow();
        webuiCache.value = value;
      }
      return value;
    })().finally(() => {
      if (webuiInflight === run) webuiInflight = null;
    });
    webuiInflight = run;
    return abortable(run, signal);
  }

  async function readRemoteSession(webui, signal) {
    if (webui.state !== "running" || typeof webui.url !== "string") {
      return { state: "unknown", evidence: "webui_unavailable" };
    }
    const fetched = await readLoopbackJson(webui.url, { signal });
    if (!fetched.ok) return { state: "unknown", evidence: "webui_api_unavailable", code: fetched.code };
    const component = sessionComponent(fetched.body);
    if (component === null) return { state: "unknown", evidence: "webui_api_status" };
    return {
      state: SESSION_STATES[String(component.state ?? "")] ?? "unknown",
      evidence: "webui_api_status",
      last_attempt_at: typeof component.last_attempt_at === "string" ? component.last_attempt_at : null,
      last_success_at: typeof component.last_success_at === "string" ? component.last_success_at : null,
    };
  }

  async function skillView(agent, signal) {
    const unknown = { entry_profile: "cli", registered: false, effective: null, in_sync: null, served_profile: null, provider: null, shadowed: false };
    if (typeof skill?.state !== "function") return unknown;
    let lookup = {};
    if (typeof skillLookup === "function") {
      try {
        lookup = (await skillLookup(agent, signal)) ?? {};
      } catch {
        lookup = {};
      }
    }
    try {
      return await skill.state({ ...lookup, signal });
    } catch {
      return unknown;
    }
  }

  return {
    /**
     * Build one bounded status snapshot. Never throws: a failed probe becomes a
     * component state, because a status tool that fails tells the model less
     * than one that reports which probe failed.
     */
    async snapshot({ signal, agent } = {}) {
      const observedAt = nowIso(now);
      const runtime = await probeRuntime(signal);
      const webui = await readWebui(signal);
      const [remoteSession, skillState] = await Promise.all([
        readRemoteSession(webui, signal),
        skillView(agent, signal),
      ]);
      const nextActions = [];
      const dshShellAvailable = runtime.state === "ready" && hasDshShellEntry();
      const configurationIssues = configIssues.map((item) => item.code).filter((code) => typeof code === "string");
      if (configurationIssues.length > 0) nextActions.push("CHECK_HOST_CONFIG");
      let hostPath = "unknown";
      if (runtime.state !== "ready") {
        if (runtime.code === "NODE_UNAVAILABLE") nextActions.push("UPGRADE_DSH_HOST");
        else if (runtime.hints?.includes("ZYMAIL_NODE") || String(runtime.code ?? "").startsWith("NODE_")) nextActions.push("SET_ZYMAIL_NODE");
        else nextActions.push("RUN_ZYMAIL_SETUP");
      } else {
        try {
          const resolved = resolve();
          if (resolved.ok) hostPath = inspectHostPath(resolved.product);
        } catch {
          hostPath = "unknown";
        }
        if (!["missing", "matches_runtime", "different_runtime", "unverified"].includes(hostPath)) hostPath = "unknown";
        if (!dshShellAvailable) {
          if (hostPath === "missing") nextActions.push("CHECK_AGENT_CLI_PATH");
          else if (hostPath === "different_runtime") nextActions.push("CHECK_AGENT_CLI_RUNTIME");
          else if (hostPath !== "matches_runtime") nextActions.push("VERIFY_AGENT_CLI");
        }
      }
      if (remoteSession.state === "login_required" || remoteSession.state === "stale") nextActions.push("LOGIN_IN_DSH_PANEL");
      if (webui.state === "running") nextActions.push("OPEN_WEBUI");
      else if (webui.state !== "unknown") nextActions.push("OPEN_SERVICE_SETUP");
      // Only a known-losing profile is a conflict; an unreadable catalog is
      // `unknown`, not a problem the user has to fix. A winning but older copy
      // is a refresh, not a conflict.
      if (skillState.effective === false) nextActions.push("CHECK_SKILL_CONFLICT");
      else if (skillState.effective === true && skillState.in_sync === false) nextActions.push("UPDATE_SKILL_COPY");

      return {
        schema_version: STATUS_SCHEMA_VERSION,
        observed_at: observedAt,
        runtime,
        configuration_issues: configurationIssues,
        agent_cli: {
          state: ({ matches_runtime: "verified", different_runtime: "mismatch", missing: "missing" })[hostPath] ?? "unverified",
          host_path: hostPath,
          ...(dshShellAvailable ? { dsh_shell: "available" } : {}),
          guidance: dshShellAvailable
            ? "DSH ShellEnv 提供 DSH_ZYMAIL_NODE 和 DSH_ZYMAIL_CLI，请按 zy-mail Skill 调用。"
            : hostPath === "matches_runtime"
            ? "宿主 PATH 指向所选运行时；此状态只反映宿主环境。"
            : "在宿主命令环境中核验 zy-mail 可运行且指向所选 Zy-Mail 运行时；必要时调整 PATH。",
        },
        remote_session: remoteSession,
        webui: {
          state: webui.state, url: webui.state === "running" ? webui.url : null,
          ...(webui.version && { version: webui.version }),
        },
        skill: skillState,
        next_actions: nextActions,
      };
    },

    /** Drop runtime/webui TTL caches after an install, start or stop. */
    invalidate() {
      generation += 1;
      runtimeCache.at = 0;
      runtimeCache.key = "";
      runtimeCache.value = null;
      webuiCache.at = 0;
      webuiCache.value = null;
      runtimeInflight = null;
      webuiInflight = null;
    },
  };
}
