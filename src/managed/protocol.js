import { isAbsolute } from "node:path";
import { managedError } from "./lease.js";

export const PROTOCOL = "coremail-managed-v1";
export const SHARED_PROTOCOL = "coremail-managed-v2";
export const TARGET = `${process.platform}-${process.arch}`;
export const ACTIONS = ["prepare", "probe", "activate", "deactivate", "status"];
export const VERSION = /^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/u;
export const SHA256 = /^[a-f0-9]{64}$/u;
const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u;
const MAX_REQUEST_BYTES = 16_384;

export function exactObject(value, required, optional = []) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value)
    && required.every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => required.includes(key) || optional.includes(key)));
}

export function pathInput(value) {
  return typeof value === "string" && value.length <= 4096 && !value.includes("\0") && isAbsolute(value)
    && (process.platform !== "win32" || /^[A-Z]:[/\\]/iu.test(value));
}

export function matches(pattern, value) {
  return typeof value === "string" && pattern.test(value);
}

function bounded(value, low, high) {
  return Number.isSafeInteger(value) && value >= low && value <= high;
}

function invalid() {
  throw managedError("INPUT_INVALID", "The Coremail managed request contains invalid fields");
}

export function isInstallReference(install) {
  return exactObject(install, ["version", "install_id"])
    && matches(VERSION, install.version) && matches(SHA256, install.install_id);
}

export function isOwner(owner) {
  return exactObject(owner, ["profile_id", "session_id", "generation"])
    && matches(ID, owner.profile_id) && matches(ID, owner.session_id)
    && bounded(owner.generation, 1, Number.MAX_SAFE_INTEGER);
}

export function validateRequest(action, request) {
  if (!ACTIONS.includes(action) || !request || typeof request !== "object" || Array.isArray(request)) invalid();
  if (request.protocol !== PROTOCOL) {
    throw managedError("MANAGED_PROTOCOL_UNSUPPORTED", "The Coremail managed protocol version is unsupported");
  }
  const common = ["protocol"];
  const optional = ["timeout_ms"];
  if (action === "prepare") common.push("materials_dir");
  if (action === "status") optional.push("install", "owner", "activation_request_id");
  if (["probe", "activate", "deactivate"].includes(action)) common.push("install", "owner");
  if (action === "activate") {
    common.push("request_id", "proof", "lease_ms");
    optional.push("renew_grant");
  }
  if (action === "deactivate") common.push("activation_request_id");
  if (!exactObject(request, common, optional)) invalid();
  if (request.timeout_ms !== undefined && !bounded(request.timeout_ms, 100, action === "prepare" ? 900_000 : 10_000)) invalid();
  if (action === "prepare" && !pathInput(request.materials_dir)) invalid();
  if (request.install !== undefined && !isInstallReference(request.install)) invalid();
  if (request.owner !== undefined && !isOwner(request.owner)) invalid();
  if (action === "status" && ((request.owner === undefined) !== (request.activation_request_id === undefined)
    || (request.owner && !request.install))) invalid();
  if (request.activation_request_id !== undefined && !matches(ID, request.activation_request_id)) invalid();
  if (action === "activate" && (!matches(ID, request.request_id) || !matches(SHA256, request.proof)
    || !bounded(request.lease_ms, 1000, 120_000)
    || (request.renew_grant !== undefined && !matches(SHA256, request.renew_grant)))) invalid();
  return request;
}

const TARGET_FIELDS = ["active_install", "candidate_install"];
const REQUEST_KEYS = ["activation_request_id", "setup_request_id"];
const SHARED_REQUEST_FIELDS = {
  prepare: [["materials_dir"], []],
  probe: [["owner"], TARGET_FIELDS],
  begin_setup: [["owner", "request_id", "proof"], [...TARGET_FIELDS, "identity_hint", "mode"]],
  upgrade: [["active_install", "candidate_install", "owner", "proof"], []],
  activate: [["active_install", "owner", "request_id", "proof", "lease_ms"], ["renew_grant"]],
  deactivate: [["owner"], [...TARGET_FIELDS, ...REQUEST_KEYS, "disconnect"]],
  status: [[], ["owner", ...TARGET_FIELDS, ...REQUEST_KEYS]],
};

export const SHARED_ACTIONS = Object.freeze(Object.keys(SHARED_REQUEST_FIELDS));

const HINT_NAME = /^[^\u0000-\u001f\u007f]*\S[^\u0000-\u001f\u007f]*$/u;
const HINT_EMAIL = /^[^\s@\u0000-\u001f\u007f]+@[^\s@\u0000-\u001f\u007f]+\.[^\s@\u0000-\u001f\u007f]+$/u;

export function isIdentityHint(hint) {
  if (!exactObject(hint, [], ["name", "email"])) return false;
  const keys = Object.keys(hint);
  if (keys.length === 0) return false;
  if (Object.hasOwn(hint, "name") && (typeof hint.name !== "string" || hint.name.length < 1 || hint.name.length > 120 || !HINT_NAME.test(hint.name))) return false;
  if (Object.hasOwn(hint, "email") && (typeof hint.email !== "string" || hint.email.length < 3 || hint.email.length > 254 || !HINT_EMAIL.test(hint.email))) return false;
  return true;
}

export function isSharedOwner(owner) {
  return exactObject(owner, ["host_installation_id", "profile_id", "session_id", "generation"])
    && matches(ID, owner.host_installation_id) && matches(ID, owner.profile_id) && matches(ID, owner.session_id)
    && bounded(owner.generation, 1, Number.MAX_SAFE_INTEGER);
}

export function validateSharedRequest(action, request) {
  if (!SHARED_ACTIONS.includes(action) || !request || typeof request !== "object" || Array.isArray(request)) invalid();
  if (request.protocol !== SHARED_PROTOCOL) {
    throw managedError("MANAGED_PROTOCOL_UNSUPPORTED", "The Coremail managed protocol version is unsupported");
  }
  const [required, optional] = SHARED_REQUEST_FIELDS[action];
  if (!exactObject(request, ["protocol", ...required], ["timeout_ms", ...optional])) invalid();
  const has = field => Object.hasOwn(request, field);
  const targets = TARGET_FIELDS.filter(has);
  const requestKeys = REQUEST_KEYS.filter(has);
  if ((action !== "upgrade" && targets.length > 1) || targets.some(key => !isInstallReference(request[key]))) invalid();
  if (["probe", "begin_setup", "deactivate"].includes(action) && targets.length !== 1) invalid();
  if (requestKeys.length > 1 || (action === "deactivate" && requestKeys.length !== 1)) invalid();
  if (requestKeys.length && (!has("owner") || !targets.length)) invalid();
  if (has("activation_request_id") && !has("active_install")) invalid();
  if (has("disconnect") && (request.disconnect !== true || !has("activation_request_id"))) invalid();
  if (has("owner") && !isSharedOwner(request.owner)) invalid();
  if (has("identity_hint") && !isIdentityHint(request.identity_hint)) invalid();
  if (has("mode") && request.mode !== "web" && request.mode !== "native") invalid();

  const timeoutLimit = ["prepare", "upgrade"].includes(action) ? 900_000
    : (action === "begin_setup" && request.mode === "native" ? 300_000
      : (["activate", "begin_setup"].includes(action) ? 120_000 : 10_000));
  if (has("timeout_ms") && !bounded(request.timeout_ms, 100, timeoutLimit)) invalid();
  if (has("materials_dir") && !pathInput(request.materials_dir)) invalid();
  if (["request_id", ...REQUEST_KEYS].some(key => has(key) && !matches(ID, request[key]))) invalid();
  if (["proof", "renew_grant"].some(key => has(key) && !matches(SHA256, request[key]))) invalid();
  if (has("lease_ms") && !bounded(request.lease_ms, 1000, 120_000)) invalid();
  return request;
}

export async function readStdinJson(stream, signal) {
  const abort = () => stream.destroy(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    let length = 0;
    const chunks = [];
    for await (const chunk of stream) {
      length += chunk.length;
      if (length > MAX_REQUEST_BYTES) invalid();
      chunks.push(chunk);
    }
    signal.throwIfAborted();
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
    return JSON.parse(text);
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    if (error?.code === "INPUT_INVALID") throw error;
    throw managedError("INPUT_INVALID", "Coremail requires one bounded UTF-8 JSON document on stdin");
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
