import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";

import { inspectInstallation } from "../install/shared-installation.js";
import { assertWindowsStoreAccess, canonicalStoreDirectory, readStoreLocation, sameLocalDirectory } from "../install/store-location.js";
import { acquireWorkerLock, privateDirectory } from "./local-store.js";
import { managedError } from "./lease.js";
import { createSharedAuthorization } from "./shared-authorization.js";
import { exactObject, isIdentityHint, isSharedOwner, matches, SHA256, VERSION } from "./protocol.js";
import { createRuntimeChannel } from "./shared-channel.js";
import { createSharedService, SHARED_SERVICE_DIRECTORY } from "./shared-service.js";

export function readRunningSharedInstallation(packageRoot) {
  if (!readStoreLocation()) return null;
  const inspected = inspectInstallation();
  if (!inspected.runtime || !sameLocalDirectory(inspected.runtime.packageRoot, realpathSync(packageRoot))) {
    throw managedError("MANAGED_INSTALLATION_CONFLICT", "Run the active Coremail release to start its local service");
  }
  if (inspected.state !== "matched") return null;
  return { storeId: inspected.location.store_id, dataHome: inspected.location.data_home, runtimeId: inspected.active_install.install_id };
}

export function lockUnboundSharedService(dataHome) {
  const home = canonicalStoreDirectory(dataHome, { allowMissing: true });
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const root = privateDirectory(join(home, SHARED_SERVICE_DIRECTORY));
  assertWindowsStoreAccess([root]);
  const release = acquireWorkerLock(root);
  if (!release) throw managedError("MANAGED_INSTANCE_CONFLICT", "Another Coremail service owns this data directory");
  return release;
}

export function controlSharedWebui({ installation, instanceId, authorizationOptions, loadAuthorization, dispatch }) {
  if (!installation) {
    if (instanceId) throw managedError("MANAGED_INSTALLATION_CONFLICT", "The shared Coremail installation is unavailable");
    return null;
  }
  const service = createSharedService({ installation });
  const mode = instanceId ? "on_demand" : "standalone";
  const runtime = service.enterRuntime({ mode, instanceId });
  const buildAuthorization = options => createSharedAuthorization({
    ...options, service, installation, instanceId: runtime.instanceId,
  });
  let authorization = authorizationOptions && buildAuthorization(authorizationOptions);
  let loading;
  const closing = new AbortController();

  async function readAuthorization() {
    if (authorization || !loadAuthorization) return authorization;
    closing.signal.throwIfAborted();
    loading ??= loadAuthorization(closing.signal).then(options => {
      closing.signal.throwIfAborted();
      authorization = buildAuthorization(options);
      return authorization;
    }).finally(() => { loading = undefined; });
    return loading;
  }
  const channel = createRuntimeChannel({
    installation, instanceId: runtime.instanceId,
    async dispatch(method, value) {
      if ((method === "health" || method === "identity") && value === null) {
        const status = service.readServiceStatus();
        if (status.state !== "running" || status.instance_id !== runtime.instanceId) {
          throw managedError("MANAGED_STOP_PENDING", "The Coremail listener is stopping");
        }
        if (method === "identity") return {
          id: runtime.instanceId, generation: status.generation, phase: "running", pid: process.pid, port: channel.port(),
        };
        return { state: "running", store_id: installation.storeId, instance_id: runtime.instanceId, service_mode: mode };
      }
      if (method === "verify_node" && validNodeCapability(value)) {
        const { bytes, sha256, node_version, sqlite_version } = value;
        const { verifyManagedNode } = await import("./release.js");
        await verifyManagedNode({ version: node_version, artifact: { bytes, sha256 } },
          { sqlite_version }, AbortSignal.timeout(5000));
        return { verified: true };
      }
      if (authorizationOptions || loadAuthorization) {
        if (method === "mailbox" && value === null) return { mailbox: await (await readAuthorization()).mailboxStatus() };
        if (method === "issue_setup" && validHoldRequest(value, ["identity_hint"]) && (value.identity_hint === undefined || isIdentityHint(value.identity_hint))) return (await readAuthorization()).issueSetup(value);
        if (method === "complete_native_setup" && validHoldRequest(value, ["identity_hint"]) && (value.identity_hint === undefined || isIdentityHint(value.identity_hint))) return (await readAuthorization()).completeNativeSetup(value);
        if (method === "issue_grant" && validHoldRequest(value, ["renew_grant"])) return (await readAuthorization()).issueGrant(value);
        if (method === "revoke_connection" && validHoldRequest(value)) return (await readAuthorization()).revokeConnection(value);
        if (method === "operate" && exactObject(value, ["owner", "grant", "operation"], ["query"])) {
          return (await readAuthorization()).perform(value);
        }
      }
      if (!dispatch) throw managedError("MANAGED_OPERATION_UNSUPPORTED", "The Coremail operation is unavailable");
      return dispatch(method, value, { installation, instanceId: runtime.instanceId, service });
    },
  });
  return { runtime, channel, mode, authorization,
    readAuthorization: (authorizationOptions || loadAuthorization) ? readAuthorization : undefined,
    close() {
      closing.abort();
      authorization?.close();
    },
  };
}

function validHoldRequest(value, optional = []) {
  return exactObject(value, ["owner", "request_id"], optional)
    && isSharedOwner(value.owner)
    && typeof value.request_id === "string"
    && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u.test(value.request_id);
}

function validNodeCapability(value) {
  return exactObject(value, ["bytes", "sha256", "node_version", "sqlite_version"])
    && Number.isSafeInteger(value.bytes) && value.bytes > 0 && matches(SHA256, value.sha256)
    && matches(VERSION, value.node_version) && matches(VERSION, value.sqlite_version);
}
