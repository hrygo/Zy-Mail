import { request } from "node:http";
import { managedError } from "./lease.js";
import { exactObject, matches, PROTOCOL, SHARED_PROTOCOL, SHA256, validateRequest, validateSharedRequest } from "./protocol.js";

export const OPERATIONS_PATH = "/managed/v1/operations";
const MAX_RESPONSE_BYTES = 32 * 1024;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;

export function grantRequired() {
  return managedError("MANAGED_GRANT_REQUIRED", "The Coremail Host grant is no longer available");
}

function unavailable() {
  return managedError("MANAGED_RPC_UNAVAILABLE", "The Coremail managed service did not return a usable response");
}

export function checkGrantReference(value) {
  const required = ["protocol", "install", "owner", "instance", "grant"];
  const shared = value?.protocol === SHARED_PROTOCOL;
  if (shared) required.push("store_id");
  if (!exactObject(value, required) || (shared && !matches(UUID, value.store_id))
    || !matches(SHA256, value.grant) || !exactObject(value.instance, ["id", "port"])
    || !matches(UUID, value.instance.id) || !Number.isInteger(value.instance.port)
    || value.instance.port < 1 || value.instance.port > 65535) throw grantRequired();
  const { protocol, install, owner, instance, grant } = value;
  if (shared) validateSharedRequest("probe", { protocol, active_install: install, owner });
  else validateRequest("probe", { protocol, install, owner });
  return Object.freeze({
    protocol, grant, ...(shared && { store_id: value.store_id }), install: Object.freeze({ ...install }), owner: Object.freeze({ ...owner }),
    instance: Object.freeze({ ...instance }),
  });
}

export function searchQuery(value) {
  if (typeof value !== "string" || value.length > 80 || /[\u0000-\u001f\u007f]/u.test(value) || !value.trim()) {
    throw managedError("INPUT_INVALID", "Coremail search needs 1–80 characters of text");
  }
  return value.trim();
}

function safeSummary(value, maxLength) {
  return value.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, " ")
    .replace(/[^\s<>"(),;]+@[^\s<>"(),;]+/gu, "[address]")
    .trim().slice(0, maxLength);
}

export function searchResult(data) {
  if (!Array.isArray(data.matches) || data.matches.length > 8 || !Number.isSafeInteger(data.total)
    || data.total < data.matches.length) throw unavailable();
  const matches = data.matches.map(item => {
    if (!Number.isSafeInteger(item?.id) || item.id < 1 || typeof item.subject !== "string"
      || typeof item.sender !== "string" || typeof item.unread !== "boolean") throw unavailable();
    const timestamp = typeof item.date === "string" && item.date.length <= 64 ? Date.parse(item.date) : NaN;
    const date = Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
    return {
      id: item.id, subject: safeSummary(item.subject, 72), sender: safeSummary(item.sender, 28), unread: item.unread,
      ...date ? { date } : {},
      ...["P0", "P1", "P2"].includes(item.level) ? { level: item.level } : {},
    };
  });
  return { matches, total: data.total };
}

function statusResult(data, reference) {
  if (data.version !== reference.install.version || data.instance_id !== reference.instance.id
    || data.health !== "healthy" || !["login_required", "authenticated"].includes(data.mailbox)) throw unavailable();
  return { version: data.version, instance_id: data.instance_id, health: data.health, mailbox: data.mailbox };
}

async function parseResponse(response, reference, action) {
  if (response.statusCode === 403) {
    response.destroy();
    throw grantRequired();
  }
  const loginCheck = action === "search" && response.statusCode === 409;
  if ((!loginCheck && response.statusCode !== 200) || !/^application\/json(?:\s*;|$)/iu.test(response.headers["content-type"] ?? "")) {
    response.destroy();
    throw unavailable();
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of response) {
    length += chunk.length;
    if (length > MAX_RESPONSE_BYTES) throw unavailable();
    chunks.push(chunk);
  }
  const reply = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  if (loginCheck) {
    if (reply?.code === "MANAGED_LOGIN_REQUIRED") {
      throw managedError(reply.code, "Coremail requires an authenticated mailbox session");
    }
    throw unavailable();
  }
  if (reply?.protocol !== PROTOCOL || reply.action !== action || !reply.data || typeof reply.data !== "object"
    || Array.isArray(reply.data)) throw unavailable();
  return action === "status" ? statusResult(reply.data, reference) : searchResult(reply.data);
}

async function managedSharedDshCall(reference, action, query, signal) {
  const { inspectInstallation } = await import("../install/shared-installation.js");
  const { callSharedService } = await import("./shared-channel.js");
  const { location, active_install: active, state } = inspectInstallation();
  if (state !== "matched" || location?.store_id !== reference.store_id || active?.install_id !== reference.install.install_id
    || active?.version !== reference.install.version) throw grantRequired();
  const installation = { storeId: reference.store_id, dataHome: location.data_home, runtimeId: active.install_id };
  const input = { owner: reference.owner, grant: reference.grant, operation: action,
    ...(action === "search" && { query: searchQuery(query) }) };
  const result = await callSharedService({ installation, instanceId: reference.instance.id, method: "operate", value: input, signal });
  if (action === "search") return searchResult(result);
  return statusResult({ ...result, version: active.version, instance_id: reference.instance.id, health: "healthy" }, reference);
}

export async function managedDshCall(reference, action, { query, signal } = {}) {
  if (action !== "search" && (action !== "status" || query !== undefined)) {
    throw managedError("INPUT_INVALID", "Coremail supports only managed status and search");
  }
  if (reference.protocol === SHARED_PROTOCOL) return managedSharedDshCall(reference, action, query, signal);
  const document = {
    protocol: PROTOCOL, install: reference.install, owner: reference.owner, instance_id: reference.instance.id, action,
    ...action === "search" ? { query: searchQuery(query) } : {},
  };
  const body = Buffer.from(JSON.stringify(document), "utf8");
  const deadline = AbortSignal.timeout(4500);
  const operation = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    operation.throwIfAborted();
    return await new Promise((resolve, reject) => {
      const rpc = request({
        hostname: "127.0.0.1", port: reference.instance.port, path: OPERATIONS_PATH, method: "POST",
        agent: false, signal: operation,
        headers: {
          authorization: "Bearer " + reference.grant,
          "content-type": "application/json", "content-length": body.length, accept: "application/json",
        },
      }, response => parseResponse(response, reference, action).then(resolve, reject));
      rpc.on("error", reject);
      rpc.end(body);
    });
  } catch (error) {
    if (signal?.aborted || error?.code === "MANAGED_GRANT_REQUIRED") throw grantRequired();
    if (error?.code === "MANAGED_LOGIN_REQUIRED") throw error;
    throw unavailable();
  }
}
