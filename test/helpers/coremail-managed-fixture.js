import { generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function createFixtureWorkspace() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "coremail-managed-fixture-")));
  const home = join(root, "home");
  const productHome = join(root, "product");
  const dshHome = join(root, "dsh");
  const trustDir = join(root, "trust");
  for (const directory of [home, productHome, dshHome, trustDir]) mkdirSync(directory, { mode: 0o700 });
  return {
    root, home, productHome, dshHome, trustDir,
    env: {
      HOME: home, USERPROFILE: home, ZYMAIL_HOME: productHome, DSH_HOME: dshHome,
      XDG_DATA_HOME: join(root, "xdg"), PLAYWRIGHT_BROWSERS_PATH: join(root, "browser-cache"),
      COREMAIL_MANAGED_TRUST_DIR: trustDir, COREMAIL_MANAGED_FIXTURE: "1",
      NODE_OPTIONS: "", NODE_EXTRA_CA_CERTS: "", NODE_TLS_REJECT_UNAUTHORIZED: "1",
    },
  };
}

/** Minimal self-signed test certificate with an IP SAN. */
function tlsFixture(trustDir) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const hex = value => Buffer.from(value, "hex");
  const der = (tag, ...parts) => {
    const body = Buffer.concat(parts);
    const size = body.length < 128 ? [body.length] : body.length < 256 ? [0x81, body.length]
      : [0x82, body.length >> 8, body.length & 0xff];
    return Buffer.concat([Buffer.from([tag, ...size]), body]);
  };
  const sequence = (...parts) => der(0x30, ...parts);
  const utc = milliseconds => der(0x17, Buffer.from(new Date(milliseconds).toISOString().slice(2, 19).replace(/[-T:]/gu, "") + "Z"));
  const algorithm = hex("300d06092a864886f70d01010b0500"); // sha256WithRSAEncryption
  const name = sequence(der(0x31, sequence(hex("0603550403"), der(0x0c, Buffer.from("Coremail synthetic")))));
  const san = sequence(hex("0603551d11"), der(0x04, sequence(der(0x87, Buffer.from([127, 0, 0, 1])))));
  const ca = sequence(hex("0603551d13"), hex("0101ff"), der(0x04, sequence(hex("0101ff"))));
  const now = Date.now();
  const body = sequence(hex("a003020102"), hex("020101"), algorithm, name,
    sequence(utc(now - 86_400_000), utc(now + 86_400_000)), name,
    publicKey.export({ type: "spki", format: "der" }), der(0xa3, sequence(san, ca)));
  const signature = der(0x03, Buffer.from([0]), sign("sha256", body, privateKey));
  const certificate = sequence(body, algorithm, signature).toString("base64").match(/.{1,64}/gu).join("\n");
  const cert = `-----BEGIN CERTIFICATE-----\n${certificate}\n-----END CERTIFICATE-----\n`;
  const certPath = join(trustDir, "probe-ca.pem");
  writeFileSync(certPath, cert);
  return { key: privateKey.export({ type: "pkcs8", format: "pem" }), cert, certPath };
}

export async function startProbeFixture({ root, trustDir }, { mailbox, beforeMailboxReply } = {}) {
  const { createOfflineBundle, OFFLINE_REQUIRED_FILES } = await import("../../src/install/offline.js");
  const { PROFILE_SCHEMA, FIXTURE_SCHEMA, signingBytes } = await import("../../src/managed/trust.js");
  const { hash } = await import("../../src/managed/lease.js");
  const signer = generateKeyPairSync("ed25519");
  const enterprise = generateKeyPairSync("ed25519");
  const tls = tlsFixture(trustDir);
  for (const [name, keys] of [["release", signer], ["enterprise", enterprise]]) {
    writeFileSync(join(trustDir, `${name}.pem`), keys.publicKey.export({ type: "spki", format: "pem" }));
  }
  const expected = { service: "Coremail", marker: "fixture-v1" };
  let mode = "ready";
  let probeCount = 0;
  let mailboxCount = 0;
  let anonymous = true;
  const probe = createServer(tls, (request, response) => {
    if (mailbox && request.method === "POST" && request.url?.startsWith("/coremail/s/json?")) {
      mailboxCount++;
      const url = new URL(request.url, "https://127.0.0.1");
      const approved = url.searchParams.get("func") === "mbox:listMessages" && url.searchParams.get("sid") === mailbox.sid
        && request.headers.cookie === mailbox.cookieString;
      request.resume();
      const reply = () => {
        if (response.destroyed) return;
        response.writeHead(approved ? 200 : 401, { "Content-Type": "application/json" })
          .end(JSON.stringify({ code: approved ? "S_OK" : "SESSION_INVALID" }));
      };
      if (beforeMailboxReply) void Promise.resolve().then(beforeMailboxReply).then(reply, () => response.destroy());
      else reply();
      return;
    }
    probeCount++;
    anonymous &&= request.method === "GET" && request.url === "/probe" && !request.headers.cookie && !request.headers.authorization;
    if (mode === "hold") return;
    if (mode === "offline") { request.socket.destroy(); return; }
    if (mode === "portal") {
      response.writeHead(200, { "Content-Type": "text/html" }).end("<form>synthetic portal</form>");
      return;
    }
    if (mode === "empty-page") {
      response.writeHead(200, { "Content-Type": "text/html; charset=UTF-8" }).end();
      return;
    }
    if (mode === "redirect") {
      response.writeHead(302, { Location: "/redirected" }).end();
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(expected));
  });
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const origin = `https://127.0.0.1:${probe.address().port}`;
  const policy = JSON.stringify({ kind: "zymail-recipient-policy", schema_version: 1, policy_version: "1.0.0", protected_recipients: [] });
  const profile = {
    schema: PROFILE_SCHEMA, probe_url: `${origin}/probe`, expected_json: expected,
    product_profile: {
      kind: "zymail-product-profile", schema_version: 1, profile_id: "synthetic-coremail",
      webmail_url: `${origin}/`, coremail_api_base: `${origin}/coremail`,
      credential_service: "coremail-synthetic", service_name: "invalid.coremail.synthetic",
    },
    policy_sha256: hash(policy),
  };

  function writeEnvelope(path, payload, key) {
    writeFileSync(path, JSON.stringify({ payload, signature: sign(null, signingBytes(payload), key).toString("base64") }));
  }

  function material(name, version, options = {}) {
    const directory = join(root, name);
    mkdirSync(directory, { mode: 0o700 });
    const { archive } = createOfflineBundle({ version, files: OFFLINE_REQUIRED_FILES.map(path => ({
      path, content: Buffer.from(options.content ?? "Coremail synthetic payload"), mode: 0o644,
    })) });
    writeFileSync(join(directory, "offline.tgz"), options.corrupt ? Buffer.from("bad archive") : archive);
    writeFileSync(join(directory, "recipient-policy.json"), policy);
    writeEnvelope(join(directory, "enterprise-profile.json"), options.profile ?? profile, options.profileSigner ?? enterprise.privateKey);
    writeEnvelope(join(directory, "fixture-package.json"), {
      schema: FIXTURE_SCHEMA, version, target: options.target ?? `${process.platform}-${process.arch}`, runtime_sha256: hash(archive),
    }, signer.privateKey);
    return directory;
  }

  return {
    tls, signer, enterprise, origin, profile, material, writeEnvelope,
    get requestCount() { return probeCount; },
    get mailboxCount() { return mailboxCount; },
    get anonymous() { return anonymous; },
    setMode(next) { mode = next; },
    async close() {
      if (!probe.listening) return;
      const closed = new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
      probe.closeAllConnections();
      await closed;
    },
  };
}

export function removeFixtureWorkspace(root) {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
