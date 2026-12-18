import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { Agent, request } from "node:http";
import { join } from "node:path";

import { assertWindowsStoreAccess, STORE_ID } from "../install/store-location.js";
import { managedError } from "./lease.js";
import { trustedPath } from "./local-store.js";
import { exactObject, matches, SHA256 } from "./protocol.js";
import { SHARED_SERVICE_DIRECTORY } from "./shared-service.js";

export const CONTROL_HELLO_PATH = "/api/coremail-connections/control/hello";
export const CONTROL_CALL_PATH = "/api/coremail-connections/control/call";
export const CONTROL_BODY_LIMIT = 32 * 1024;
const SECRET_FILE = "listener.json";
const CHALLENGE_MS = 3000;
const PROTOCOL = "coremail-shared-control-v1";

function untrustedListener() {
  return managedError("MANAGED_SERVICE_UNVERIFIED", "Coremail could not authenticate its local service");
}

function channelPath(installation) {
  const parent = join(installation.dataHome, SHARED_SERVICE_DIRECTORY);
  trustedPath(parent, { directory: true, privateDirectory: true });
  return join(parent, SECRET_FILE);
}

function token() {
  return randomBytes(32).toString("hex");
}

function signature(record, role, values) {
  const bound = [PROTOCOL, record.store_id, record.runtime_id, record.instance_id, role, ...values];
  return createHmac("sha256", Buffer.from(record.key, "hex")).update(JSON.stringify(bound)).digest("hex");
}

function matchesSignature(received, expected) {
  return matches(SHA256, received) && timingSafeEqual(Buffer.from(received, "hex"), Buffer.from(expected, "hex"));
}

function readEndpoint(installation) {
  try {
    const path = channelPath(installation);
    assertWindowsStoreAccess([path], { privateRead: true });
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    let record;
    try {
      const stat = fstatSync(fd);
      const uid = process.getuid?.();
      if (!stat.isFile() || stat.size <= 0 || stat.size > 4096 ||
        (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o077) !== 0))) throw untrustedListener();
      const bytes = Buffer.alloc(stat.size + 1);
      if (readSync(fd, bytes) !== stat.size) throw untrustedListener();
      record = JSON.parse(bytes.subarray(0, stat.size).toString("utf8"));
    } finally { closeSync(fd); }

    if (!exactObject(record, ["schema", "store_id", "runtime_id", "instance_id", "port", "key"])
      || record.schema !== PROTOCOL || record.store_id !== installation.storeId || record.runtime_id !== installation.runtimeId
      || !matches(STORE_ID, record.instance_id) || !matches(SHA256, record.key)
      || !Number.isSafeInteger(record.port) || record.port < 1 || record.port > 65535) throw untrustedListener();
    return record;
  } catch { throw untrustedListener(); }
}

function replyWithMac(record, challenge, outcome) {
  return { outcome, auth: signature(record, "response", [challenge.nonce, challenge.server, outcome]) };
}

/** Holds a listener's credentials only while its fenced generation is running. */
export function createRuntimeChannel({ installation, instanceId, dispatch }) {
  const record = {
    schema: PROTOCOL, store_id: installation.storeId, runtime_id: installation.runtimeId, instance_id: instanceId,
    port: null, key: token(),
  };
  const challenges = new WeakMap();

  return {
    port: () => record.port,
    publish(port) {
      if (record.port !== null || !Number.isSafeInteger(port) || port < 1 || port > 65535) throw untrustedListener();
      const path = channelPath(installation);
      const temporary = path + "." + randomUUID() + ".tmp";
      let fd;
      try {
        fd = openSync(temporary, "wx", 0o600);
        writeFileSync(fd, JSON.stringify({ ...record, port }) + "\n");
        fsyncSync(fd);
        closeSync(fd);
        fd = undefined;
        assertWindowsStoreAccess([temporary], { privateRead: true });
        renameSync(temporary, path);
        record.port = port;
      } catch (error) {
        if (fd !== undefined) closeSync(fd);
        try { unlinkSync(temporary); } catch {}
        throw error;
      }
    },
    close() {
      if (record.port === null) return;
      try {
        const current = readEndpoint(installation);
        if (current.instance_id === instanceId && current.key === record.key) unlinkSync(channelPath(installation));
      } catch {}
      record.port = null;
    },
    hello(socket, body) {
      if (record.port === null || !exactObject(body, ["nonce", "auth"]) || !matches(SHA256, body.nonce)
        || !matchesSignature(body.auth, signature(record, "hello", [body.nonce]))) return null;
      const server = token();
      challenges.set(socket, { nonce: body.nonce, server, expires: Date.now() + CHALLENGE_MS });
      return { server, auth: signature(record, "challenge", [body.nonce, server]) };
    },
    async call(socket, body) {
      const challenge = challenges.get(socket);
      challenges.delete(socket);
      if (!challenge || record.port === null || challenge.expires < Date.now()
        || !exactObject(body, ["method", "value", "auth"]) || typeof body.method !== "string"
        || !/^[a-z][a-z_]{0,40}$/u.test(body.method)
        || !matchesSignature(body.auth, signature(record, "call", [challenge.nonce, challenge.server, body.method, body.value]))) {
        return null;
      }
      let outcome;
      try {
        outcome = { ok: true, value: await dispatch(body.method, body.value) };
      } catch (error) {
        const code = /^MANAGED_[A-Z_]+$/u.test(error?.code ?? "") ? error.code : "MANAGED_OPERATION_FAILED";
        outcome = { ok: false, code };
      }
      return replyWithMac(record, challenge, outcome);
    },
  };
}

function channelRequest({ agent, port, path, body, signal, socket }) {
  return new Promise((resolve, reject) => {
    const bytes = Buffer.from(JSON.stringify(body));
    if (bytes.length > CONTROL_BODY_LIMIT) { reject(untrustedListener()); return; }
    let actual;
    const req = request({
      agent, host: "127.0.0.1", port, path, method: "POST", signal,
      headers: { "Content-Type": "application/json", "Content-Length": bytes.length },
    }, res => {
      if (res.statusCode !== 200) { res.destroy(); reject(untrustedListener()); return; }
      const chunks = [];
      let length = 0;
      res.on("error", reject);
      res.on("data", chunk => {
        length += chunk.length;
        if (length > CONTROL_BODY_LIMIT) { res.destroy(untrustedListener()); return; }
        chunks.push(chunk);
      });
      res.on("end", () => {
        try { resolve({ body: JSON.parse(Buffer.concat(chunks).toString("utf8")), socket: actual }); }
        catch { reject(untrustedListener()); }
      });
    });
    req.on("error", reject);
    req.once("socket", assigned => {
      if (socket && assigned !== socket) { req.destroy(untrustedListener()); return; }
      actual = assigned;
      req.end(bytes);
    });
  });
}

/** Send an operation only over the TCP connection that proved the current listener's identity. */
export async function callSharedService({ installation, instanceId, method, value = null, signal: caller }) {
  const record = readEndpoint(installation);
  if (record.instance_id !== instanceId) {
    if (method === "operate") {
      throw managedError("MANAGED_GRANT_REQUIRED", "The Coremail Host grant belongs to a retired instance");
    }
    throw untrustedListener();
  }
  const agent = new Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
  const handshakeTimeout = AbortSignal.timeout(CHALLENGE_MS);
  const signal = caller ? AbortSignal.any([caller, handshakeTimeout]) : handshakeTimeout;
  try {
    const nonce = token();
    const hello = await channelRequest({ agent, port: record.port, path: CONTROL_HELLO_PATH, signal,
      body: { nonce, auth: signature(record, "hello", [nonce]) } });
    const challenge = hello.body;
    if (!exactObject(challenge, ["server", "auth"]) || !matches(SHA256, challenge.server)
      || !matchesSignature(challenge.auth, signature(record, "challenge", [nonce, challenge.server]))) throw untrustedListener();

    const call = await channelRequest({
      agent, port: record.port, path: CONTROL_CALL_PATH,
      signal: caller ?? AbortSignal.timeout(30_000), socket: hello.socket,
      body: { method, value, auth: signature(record, "call", [nonce, challenge.server, method, value]) },
    });
    const response = call.body;
    if (!exactObject(response, ["outcome", "auth"])
      || !matchesSignature(response.auth, signature(record, "response", [nonce, challenge.server, response.outcome]))) throw untrustedListener();
    if (!response.outcome?.ok) throw managedError(response.outcome?.code, "The Coremail service refused the operation");
    return response.outcome.value;
  } catch (error) {
    caller?.throwIfAborted();
    if (error?.code?.startsWith("MANAGED_")) throw error;
    throw untrustedListener();
  } finally { agent.destroy(); }
}
