import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

// Keep the module graph away from the real ~/.zymail before importing src/.
const sandbox = mkdtempSync(join(tmpdir(), "zymail-dsh-admission-"));
process.env.ZYMAIL_HOME = join(sandbox, "home");
process.env.HOME = join(sandbox, "home");
process.env.XDG_DATA_HOME = join(sandbox, "xdg");

const { createRoute } = await import("../src/managed/dsh-host.js");

after(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

function mockRes() {
  const res = new EventEmitter();
  res.headers = {};
  res.statusCode = 200;
  res.headersSent = false;
  res.writableEnded = false;
  res.chunks = [];
  res.setHeader = (key, value) => { res.headers[key.toLowerCase()] = value; };
  res.write = (chunk) => { res.headersSent = true; res.chunks.push(Buffer.from(chunk)); };
  res.end = (chunk) => {
    if (chunk !== undefined) res.chunks.push(Buffer.from(chunk));
    res.headersSent = true;
    res.writableEnded = true;
  };
  return res;
}

function routeWith(getConnection) {
  return createRoute({
    mount: { mount_id: "a".repeat(48), header: "x-dsh-mail-mount" },
    root: ".",
    call: async () => ({}),
    live: () => true,
    getConnection,
    proxyToken: "proxy-token",
    getUpstreamPort: () => 18080,
  });
}

async function callWith(getConnection) {
  const res = mockRes();
  await routeWith(getConnection)({
    url: "/api/dsh-mail/not-a-route",
    method: "GET",
    headers: { host: "127.0.0.1:3000" },
  }, res);
  return {
    status: res.statusCode,
    body: res.chunks.length ? JSON.parse(Buffer.concat(res.chunks).toString("utf8")) : null,
  };
}

describe("managed DSH host connection admission", () => {
  it("admits a DSH 0.3 PeerAdmission and reaches the route", async () => {
    const result = await callWith(() => ({ admit: () => ({ peer: {} }) }));
    assert.equal(result.status, 404);
    assert.equal(result.body.error.code, "MAIL_NOT_FOUND");
  });

  it("maps admit rejection numbers and objects to a connection rejection", async () => {
    const unauthorized = await callWith(() => ({ admit: () => ({ rejection: 401 }) }));
    assert.equal(unauthorized.status, 401);
    assert.equal(unauthorized.body.error.code, "MAIL_REQUEST_REJECTED");

    const forbidden = await callWith(() => ({ admit: () => ({ rejection: { status: 403, code: "UNAUTHENTICATED" } }) }));
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.body.error.code, "MAIL_REQUEST_REJECTED");
  });

  it("prefers admit over the legacy contract when both exist", async () => {
    const result = await callWith(() => ({
      admit: () => ({ rejection: 403 }),
      requestRejection: () => null,
    }));
    assert.equal(result.status, 403);
  });

  it("still accepts the legacy requestRejection contract", async () => {
    const admitted = await callWith(() => ({ requestRejection: () => null }));
    assert.equal(admitted.status, 404);

    const rejected = await callWith(() => ({ requestRejection: () => 401 }));
    assert.equal(rejected.status, 401);
  });

  it("fails closed without a usable contract, on a Promise, or when reading throws", async () => {
    const missing = await callWith(() => ({}));
    assert.equal(missing.status, 503);
    assert.equal(missing.body.error.code, "MAIL_CONNECTION_UNAVAILABLE");

    const promised = await callWith(() => ({ admit: () => Promise.resolve({ peer: {} }) }));
    assert.equal(promised.status, 503);

    const legacyPromised = await callWith(() => ({ requestRejection: async () => null }));
    assert.equal(legacyPromised.status, 503);

    const thrown = await callWith(() => { throw new Error("connection unavailable"); });
    assert.equal(thrown.status, 503);
  });
});

