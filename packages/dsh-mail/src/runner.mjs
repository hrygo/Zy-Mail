/**
 * Running the Zy-Mail CLI.
 *
 * Every invocation goes through `ctx.subprocess`, never through a shell: argv
 * is fully specified, so no config value, path or actor label can turn into
 * shell syntax. Output is collected with a byte bound, because a CLI that
 * decides to print a large report must not be able to flood this process.
 *
 * The CLI is an *internal control plane* here. It is used for status,
 * diagnostics, service lifecycle and the honest login handoff. Mail content
 * operations use the CLI through the Agent's own command environment.
 */
import { homedir } from "node:os";
import { LaunchError } from "./launch.mjs";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BYTES = 256 * 1024;
const STDERR_MAX_BYTES = 32 * 1024;
const DEFAULT_GRACE_MS = 3_000;
/** Bounded stdin for the few commands that read a non-secret JSON document. */
const STDIN_MAX_BYTES = 8 * 1024;
const DEEP_LINK_TIMEOUT_MS = 8_000;
const DEEP_LINK_URL = /^zy-mail:\/\/[A-Za-z0-9._~\-/]+$/u;

/**
 * The fixed per-platform launcher for a zy-mail:// URL. No shell is involved and
 * the URL is passed as its own argv slot; none of these URLs carry query text.
 */
export function deepLinkOpenerArgv(platform, url) {
  if (typeof url !== "string" || !DEEP_LINK_URL.test(url)) return null;
  if (platform === "darwin") return ["/usr/bin/open", url];
  if (platform === "win32") return ["rundll32.exe", "url.dll,FileProtocolHandler", url];
  if (platform === "linux") return ["xdg-open", url];
  return null;
}

function tryParse(text) {
  try {
    const value = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Extract the command-result envelope from CLI stdout.
 *
 * The CLI writes exactly one JSON document for `--agent-json`, but a wrapper or
 * a future notice must not turn that into a parse failure: fall back to the
 * outermost object literal rather than reporting "invalid JSON" for a usable
 * receipt.
 */
export function parseEnvelope(stdout) {
  const text = String(stdout ?? "").trim();
  if (text === "") return null;
  const direct = tryParse(text);
  if (direct !== null) return direct;
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  return tryParse(text.slice(start, end + 1));
}

/**
 * @param ctx - the plugin context carrying `subprocess`.
 * @param options.resolve - returns the `resolveProduct` result; called per run so
 *   a configuration edit is picked up without reloading this module.
 */
export function createCliRunner(ctx, {
  resolve,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBytes = DEFAULT_MAX_BYTES,
  graceMs = DEFAULT_GRACE_MS,
  platform = process.platform,
} = {}) {
  function launchOrThrow() {
    const resolved = resolve();
    if (!resolved.ok) throw new LaunchError(resolved.message, resolved.code);
    return resolved;
  }

  async function runProgram(argv, {
    cwd,
    signal,
    timeoutMs: budget = timeoutMs,
    maxBytes: cap = maxBytes,
    stdinText = null,
  } = {}) {
    if (stdinText !== null) {
      if (typeof stdinText !== "string" || Buffer.byteLength(stdinText) > STDIN_MAX_BYTES) {
        throw new TypeError("stdinText must be a bounded string");
      }
      // Only non-secret, schema-validated values are ever passed here. The
      // subprocess provider writes `data` to the child's stdin and closes it;
      // it never inherits this process' stdin, so no terminal prompt can leak.
      if (stdinText.includes("\u0000")) throw new TypeError("stdinText must not contain NUL");
    }
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error("timeout"));
    }, budget);
    const forward = () => controller.abort(signal?.reason ?? new Error("aborted"));
    if (signal?.aborted) forward();
    else signal?.addEventListener("abort", forward, { once: true });
    try {
      if (controller.signal.aborted) {
        return { exitCode: null, stdout: "", stderr: "", timedOut, aborted: true };
      }
      const handle = ctx.subprocess.spawn({
        argv,
        cwd,
        stdio: {
          stdin: stdinText === null ? "ignore" : { data: stdinText },
          stdout: { maxBytes: cap },
          stderr: { maxBytes: STDERR_MAX_BYTES },
        },
        graceMs,
        signal: controller.signal,
      });
      let exitCode = null;
      try {
        ({ exitCode } = await handle.done);
      } catch (error) {
        // A cancellation or the timeout kill is reported through the flags
        // below; anything else is a real provider failure.
        if (!timedOut && !controller.signal.aborted) throw error;
      }
      const stdout = handle.collected?.stdout?.readFrom(0).text ?? "";
      const stderr = handle.collected?.stderr?.readFrom(0).text ?? "";
      return { exitCode, stdout, stderr, timedOut, aborted: controller.signal.aborted && !timedOut };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", forward);
    }
  }

  return {
    /** Run the Zy-Mail CLI with a fixed argv. */
    async runCli(args, options = {}) {
      const launch = launchOrThrow();
      const startedAt = Date.now();
      const result = await runProgram([launch.executable, launch.product.cliPath, ...args], {
        cwd: launch.product.root,
        ...options,
      });
      return { ...result, durationMs: Date.now() - startedAt };
    },

    /** Run the CLI and parse its `command-result-v1` envelope. */
    async runAgentJson(args, options = {}) {
      const result = await this.runCli([...args, "--agent-json"], options);
      return { ...result, envelope: parseEnvelope(result.stdout) };
    },

    /** Run the configured Node with a short `-e` probe. */
    async runNode(args, options = {}) {
      const launch = launchOrThrow();
      return runProgram([launch.executable, ...args], { cwd: launch.product.root, ...options });
    },

    /**
     * Hand one fixed zy-mail:// deep link to the native app.
     *
     * This is the fallback when desktop-ipc is unavailable. It passes a URL
     * component that the desktop parser accepts (no query, fragment or
     * credentials), and reports a value instead of throwing so the panel can
     * show the link failure.
     */
    async openDeepLink(url, { timeoutMs: budget = DEEP_LINK_TIMEOUT_MS } = {}) {
      const argv = deepLinkOpenerArgv(platform, url);
      if (argv === null) return { ok: false, code: DEEP_LINK_URL.test(String(url)) ? "DEEP_LINK_UNSUPPORTED_PLATFORM" : "DEEP_LINK_INVALID" };
      try {
        // The subprocess contract requires an explicit working directory, and
        // the provider validates `cwd` before spawning (an undefined cwd throws
        // inside the provider and is swallowed below as an open failure). The
        // opener does not depend on the host process cwd, so use the home dir.
        const result = await runProgram(argv, { timeoutMs: budget, cwd: homedir() });
        const ok = result.exitCode === 0 && result.timedOut !== true && result.aborted !== true;
        return { ok, code: ok ? "DEEP_LINK_OPENED" : "DEEP_LINK_OPEN_FAILED", exitCode: result.exitCode ?? null };
      } catch {
        return { ok: false, code: "DEEP_LINK_OPEN_FAILED" };
      }
    },

    /** The resolved product identity, or a LaunchError. */
    launch() {
      return launchOrThrow();
    },
  };
}
