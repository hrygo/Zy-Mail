import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { authorize, HEARTBEAT_MS, managedError, observe, serviceExited, servicePulse, serviceReady } from "./lease.js";
import { loadInstallation } from "./install.js";
import { acquireWorkerLock, managedRoot, privateDirectory, trustedPath, useLeaseState } from "./local-store.js";
import { exactObject, isInstallReference, isOwner, matches, PROTOCOL, readStdinJson, SHA256, VERSION } from "./protocol.js";
import { POLICY_FILE, readManagedFile, readTrust } from "./trust.js";

const GRANT_REQUIRED = "MANAGED_GRANT_REQUIRED";
const START_FAILURES = new Set([
  "MANAGED_INSTALL_CHANGED", "MANAGED_ACTIVATION_EVIDENCE_REQUIRED", "MANAGED_INSTALLED_RUNTIME_CHANGED", "MANAGED_NODE_MISMATCH",
]);

function send(response, code, value) {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
  });
  response.end(JSON.stringify(value));
}

function validOperation(body, reference, instanceId) {
  const hasQuery = body?.action === "search";
  return exactObject(body, ["protocol", "install", "instance_id", "owner", "action", ...(hasQuery ? ["query"] : [])])
    && body.protocol === PROTOCOL && isInstallReference(body.install) && isOwner(body.owner)
    && body.install.version === reference.version && body.install.install_id === reference.install_id
    && body.instance_id === instanceId && (hasQuery
      ? typeof body.query === "string" && body.query.length <= 80 && body.query.trim() !== "" && !/[\u0000-\u001f\u007f]/u.test(body.query)
      : body.action === "status");
}

async function openRuntime(root, installation, trust, startupSignal, lifetimeSignal) {
  const { verifyManagedReleaseActivation } = await import("./release.js");
  const { appRoot } = await verifyManagedReleaseActivation(installation, trust, startupSignal);
  startupSignal.throwIfAborted();
  const home = privateDirectory(join(privateDirectory(join(root, "data")), installation.receipt.install_id));
  privateDirectory(join(home, "data"));
  const policies = privateDirectory(join(home, "policies"));
  const profilePath = join(policies, "product-profile.json");
  const profile = Buffer.from(JSON.stringify(installation.profile.product));
  if (trustedPath(profilePath, { missing: true })) {
    if (!readManagedFile(profilePath).equals(profile)) {
      throw managedError("MANAGED_INSTALL_CHANGED", "The Coremail worker's private product profile has changed");
    }
  } else {
    writeFileSync(profilePath, profile, { flag: "wx", mode: 0o600 });
  }
  process.env.ZYMAIL_HOME = home;
  process.env.ZYMAIL_POLICY_FILE = join(installation.directory, POLICY_FILE);
  process.env.PLAYWRIGHT_BROWSERS_PATH = join(installation.directory, "browser-cache");

  const { openProductWorker } = await import(pathToFileURL(join(appRoot, "src", "managed", "product-worker.js")).href);
  const runtime = await openProductWorker({
    version: installation.receipt.version,
    coremailApiBase: installation.profile.product.coremail_api_base,
    signal: lifetimeSignal,
  });
  if (startupSignal.aborted) {
    runtime.close();
    startupSignal.throwIfAborted();
  }
  return runtime;
}

async function runWorker(root, reference, instanceId, trust) {
  const releaseLock = acquireWorkerLock(root);
  if (!releaseLock) return;
  const lifetime = new AbortController();
  let heartbeat, startupWatch, port, server, runtime, failure;
  const openState = operation => useLeaseState(root, {}, operation);
  const writeState = operation => useLeaseState(root, { write: true }, operation);
  const installation = () => loadInstallation(root, reference, readTrust(process.env));
  const stop = () => {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    clearInterval(heartbeat);
    if (server?.listening) {
      server.close();
      server.closeAllConnections();
    }
  };
  const live = (grant, owner) => !lifetime.signal.aborted && Boolean(grant)
    && openState(state => authorize(state, instanceId, grant, Date.now(), owner));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const start = openState(state => state.instance);
    if (start?.id !== instanceId || start.phase !== "starting") return;
    const install = installation();
    if (!trust.fixture) {
      startupWatch = setInterval(() => {
        try {
          const view = openState(state => observe(state, reference.install_id, Date.now()));
          if (view.instance?.id !== instanceId || view.instance.phase !== "starting") stop();
        } catch { stop(); }
      }, 100);
      const startup = AbortSignal.any([lifetime.signal, AbortSignal.timeout(Math.max(1, start.start_deadline - Date.now()))]);
      runtime = await openRuntime(root, install, trust, startup, lifetime.signal);
    }
    lifetime.signal.throwIfAborted();
    server = createServer({ headersTimeout: 2000, requestTimeout: 3000, keepAliveTimeout: 1000, maxHeaderSize: 8192 },
      async (request, response) => {
        try {
          if (lifetime.signal.aborted || request.headers.host !== `127.0.0.1:${port}`) {
            return send(response, 403, { code: GRANT_REQUIRED });
          }
          if (request.method === "GET" && request.url === "/managed/health") {
            const state = openState(current => current);
            const { instance, holders } = observe(state, reference.install_id, Date.now());
            if (instance?.id !== instanceId || instance.phase !== "running" || !holders
              || request.headers["x-coremail-health"] !== state.instance.health_token) {
              return send(response, 403, { code: GRANT_REQUIRED });
            }
            installation();
            return send(response, 200, {
              instance_id: instanceId, install_id: reference.install_id, version: reference.version,
              mailbox: runtime?.mailbox() ?? "login_required",
            });
          }
          const fixtureResource = trust.fixture && request.method === "GET" && request.url === "/managed/resource";
          const operation = runtime && request.method === "POST" && request.url === "/managed/v1/operations"
            && /^application\/json(?:\s*;|$)/iu.test(request.headers["content-type"] ?? "");
          if (!fixtureResource && !operation) return send(response, 403, { code: GRANT_REQUIRED });
          const grant = /^Bearer ([a-f0-9]{64})$/u.exec(request.headers.authorization ?? "")?.[1];
          if (!live(grant)) return send(response, 403, { code: GRANT_REQUIRED });
          if (fixtureResource) {
            installation();
            return send(response, 200, { service: "Coremail", evidence: "synthetic" });
          }
          const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(1800)]);
          const body = await readStdinJson(request, signal);
          if (!validOperation(body, reference, instanceId)) return send(response, 400, { code: "INPUT_INVALID" });
          if (!live(grant, body.owner)) return send(response, 403, { code: GRANT_REQUIRED });
          installation();
          let data, failed;
          try {
            data = body.action === "status"
              ? { version: reference.version, instance_id: instanceId, health: "healthy", mailbox: await runtime.refreshMailbox() }
              : await runtime.search(body.query.trim());
          } catch (error) {
            failed = error?.code === "MANAGED_LOGIN_REQUIRED"
              ? { status: 409, code: "MANAGED_LOGIN_REQUIRED" } : { status: 503, code: "MANAGED_OPERATION_FAILED" };
          }
          if (!live(grant, body.owner)) return send(response, 403, { code: GRANT_REQUIRED });
          if (failed) return send(response, failed.status, { code: failed.code });
          return send(response, 200, { protocol: PROTOCOL, action: body.action, data });
        } catch (error) {
          const invalid = error?.code === "INPUT_INVALID";
          // The broad catch also covers a revoked or untrusted installation.
          return send(response, invalid ? 400 : 403, { code: invalid ? "INPUT_INVALID" : GRANT_REQUIRED });
        }
      });
    const closed = new Promise(resolve => server.once("close", resolve));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    port = server.address().port;
    clearInterval(startupWatch);
    if (!writeState(state => serviceReady(state, instanceId, { pid: process.pid, port }, Date.now()))) stop();
    if (!lifetime.signal.aborted) heartbeat = setInterval(() => {
      try {
        installation();
        if (!writeState(state => servicePulse(state, instanceId, Date.now()))) stop();
      } catch {
        stop();
      }
    }, HEARTBEAT_MS);
    await closed;
  } catch (error) {
    if (!lifetime.signal.aborted) failure = START_FAILURES.has(error?.code) ? error.code : "MANAGED_PRODUCT_START_FAILED";
  } finally {
    clearInterval(startupWatch);
    stop();
    try {
      runtime?.close();
    } finally {
      try { writeState(state => serviceExited(state, instanceId, Date.now(), process.pid, failure)); }
      finally { releaseLock(); }
    }
  }
}

async function main([instanceId, version, installId]) {
  if (!/^[a-f0-9-]{36}$/u.test(instanceId ?? "") || !matches(VERSION, version) || !matches(SHA256, installId)) return;
  const root = managedRoot(process.env.DSH_HOME);
  const trust = readTrust(process.env);
  await runWorker(root, { version, install_id: installId }, instanceId, trust);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { await main(process.argv.slice(2)); }
  catch { process.exitCode = 1; }
}
