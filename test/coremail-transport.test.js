import assert from "node:assert/strict";
import { test } from "node:test";
import { createCoremailConnector } from "../src/auth/coremail-transport.js";

const options = { protocol: "https:", hostname: "mail.example.invalid", port: 443 };
const reset = Object.assign(new Error("handshake reset"), { code: "ECONNRESET" });
const untrusted = Object.assign(new Error("certificate rejected"), { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" });
const handshakeFailure = Object.assign(new Error("handshake failure"), { code: "ERR_SSL_TLS_ALERT_HANDSHAKE_FAILURE" });

function connectors(normalResults, compatibleResults, now) {
  const attempts = [];
  const makeConnector = (profile, results) => (connectionOptions, callback) => {
    assert.equal(connectionOptions, options);
    assert.ok(results.length, `unexpected ${profile} connection attempt`);
    attempts.push(profile);
    const result = results.shift();
    if (result instanceof Error) callback(result);
    else callback(null, result);
  };
  const connect = createCoremailConnector({
    normal: makeConnector("normal", normalResults),
    compatible: makeConnector("compatible", compatibleResults),
    now,
  });
  const open = () => new Promise((resolve, reject) => {
    connect(options, (error, socket) => error ? reject(error) : resolve(socket));
  });
  return { attempts, open };
}

test("hands off a normally negotiated socket without a second connection", async () => {
  const socket = { protocol: "TLSv1.3" };
  const { open, attempts } = connectors([socket], []);
  assert.equal(await open(), socket);
  assert.deepEqual(attempts, ["normal"]);
});

test("uses the verified compatible connection on a handshake reset and periodically prefers normal again", async () => {
  let now = 0;
  const socket = { protocol: "TLSv1.2" };
  const restored = { protocol: "TLSv1.3" };
  const { open, attempts } = connectors([reset, restored], [socket, socket], () => now);

  assert.equal(await open(), socket);
  assert.equal(await open(), socket);
  now += 16 * 60 * 1000;
  assert.equal(await open(), restored);
  assert.deepEqual(attempts, ["normal", "compatible", "compatible", "normal"]);
});

test("rechecks the normal handshake when the previously working compatibility profile is rejected", async () => {
  const socket = { protocol: "TLSv1.2" };
  const restored = { protocol: "TLSv1.3" };
  const { open, attempts } = connectors([reset, restored, restored], [socket, handshakeFailure]);

  assert.equal(await open(), socket);
  assert.equal(await open(), restored);
  assert.equal(await open(), restored);
  assert.deepEqual(attempts, ["normal", "compatible", "compatible", "normal", "normal"]);
});

test("does not retry a certificate rejection and reports an untrusted fallback as an error", async () => {
  const primary = connectors([untrusted], []);
  await assert.rejects(primary.open(), { code: untrusted.code });
  assert.deepEqual(primary.attempts, ["normal"]);

  const secondary = connectors([handshakeFailure], [untrusted]);
  await assert.rejects(secondary.open(), { code: untrusted.code });
  assert.deepEqual(secondary.attempts, ["normal", "compatible"]);
});
