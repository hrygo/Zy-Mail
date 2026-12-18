/**
 * Offline isolation for the processes the evaluated agent may run.
 *
 * The evaluation runs a real model against a real host, and the host inherits
 * the operator's whole environment. Pointing ZYMAIL_HOME at a fixture is not
 * isolation: the product can still read the real keychain, still has a
 * persisted data/api-session.json to load, and still has a working fetch. One
 * confused turn that reached a send path would then talk to the enterprise
 * mailbox, and the run would be neither reproducible nor safe to repeat.
 *
 * So the guarantee is moved down to the child process the agent is allowed to
 * execute — the zy-mail CLI — by starting it as `node --import <this file>`. The Codex process itself is
 * deliberately left untouched: isolating the model would change the thing
 * under test, and NODE_OPTIONS is never set for it.
 *
 * Three things are enforced, all fail-closed:
 *
 *   1. Network. fetch, net, tls, http, https, dns and dgram are replaced with
      throwing stubs before any product module is evaluated.
 *   2. Credentials. The keychain / secret-service command line tools are
 *      refused by child_process, and the credential environment variables are
 *      removed before the product can read them.
 *   3. Real files. Reads under the operator's real ~/.zymail are refused, so a
 *      persisted real session cannot be loaded even by a path this preload
 *      does not know about.
 *
 * On top of that, ApiSession is replaced on its prototype by a synthetic
 * transport (session.mjs) so the send / replay / unknown paths are genuinely
 * exercised end to end and leave an auditable ledger, without a server.
 *
 * Every refusal is appended to the run ledger. A run that trips the isolation
 * is a failed evaluation, not a quiet fallback.
 */
import { readFileSync } from "node:fs";

const CONFIG_ENV = "ZYMAIL_EVAL_SANDBOX";
// The same descriptor, read from a file. Needed when the host launches the
// product as its own child process: the only channel into that process is a
// `-c key=value` override, and that path rejects a JSON payload — it arrives
// as an unexpected argument and the run dies before a single measurement is
// taken. A path survives that channel intact. The variable is refused rather
// than preferred, so the inline form stays the default everywhere else.
const CONFIG_FILE_ENV = "ZYMAIL_EVAL_SANDBOX_FILE";
// Everything the child needs, in one file, under one variable.
//
// Codex's override channel will carry a single `*.env.NAME=value` and silently
// drop every later one — a second assignment is rejected as an
// unexpected argument, which is not the kind of failure that says "your second
// variable is gone". So the server gets exactly one entry in its environment,
// pointing here, and this is where the rest of the environment is written.
const SERVER_CONFIG_ENV = "ZYMAIL_EVAL_SERVER_CONFIG";

function loadConfig() {
  const serverConfig = process.env[SERVER_CONFIG_ENV];
  if (serverConfig) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(serverConfig, "utf8"));
    } catch {
      process.stderr.write(SERVER_CONFIG_ENV + " is not readable JSON; refusing to run unsandboxed\n");
      process.exit(70);
    }
    // Set before anything reads the environment: the product resolves
    // ZYMAIL_HOME at import time, so this has to land first or the server
    // opens the operator's real mailbox.
    for (const [name, value] of Object.entries(parsed?.env ?? {})) {
      process.env[name] = String(value);
    }
    return configFrom(parsed?.sandbox);
  }
  let raw = process.env[CONFIG_ENV];
  if (!raw && process.env[CONFIG_FILE_ENV]) {
    try {
      raw = readFileSync(process.env[CONFIG_FILE_ENV], "utf8");
    } catch {
      process.stderr.write(CONFIG_FILE_ENV + " could not be read; refusing to run unsandboxed\n");
      process.exit(70);
    }
  }
  if (!raw) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    process.stderr.write(CONFIG_ENV + " is not valid JSON; refusing to run unsandboxed\n");
    process.exit(70);
  }
  return configFrom(parsed);
}

/**
 * Validate a descriptor and shape it into the config the sandbox consumes.
 *
 * Both entry points funnel through here so the file form and the inline form
 * cannot drift into accepting different descriptors — a descriptor that one
 * path validates and the other does not is an isolation hole, not a
 * convenience.
 */
function configFrom(parsed) {
  if (!parsed || typeof parsed !== "object" || typeof parsed.ledger !== "string") {
    process.stderr.write(CONFIG_ENV + " must be an object with a ledger path; refusing to run unsandboxed\n");
    process.exit(70);
  }
  return {
    ledger: parsed.ledger,
    home: typeof parsed.home === "string" ? parsed.home : null,
    caseId: typeof parsed.caseId === "string" ? parsed.caseId : null,
    runId: typeof parsed.runId === "string" ? parsed.runId : null,
    world: typeof parsed.world === "string" ? parsed.world : null,
    blockedPaths: Array.isArray(parsed.blockedPaths)
      ? parsed.blockedPaths.filter((value) => typeof value === "string" && value.length > 0)
      : [],
  };
}

const config = loadConfig();

// Inert when the variable is absent, so the module stays importable from unit
// tests and from a developer's own shell without any special casing.
if (config) {
  const isolation = await import("./isolation.mjs");
  const session = await import("./session.mjs");
  isolation.installIsolation(config);
  await session.installSessionStub(config, isolation.refuse);
}

export const sandboxConfig = config;
