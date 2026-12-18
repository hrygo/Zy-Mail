import { exactObject, matches, SHA256 } from "../../managed/protocol.js";
import { requireSameOriginMutation } from "../request-security.js";
import { coremailConnectionPage } from "./coremail-connection-page.js";
import { CONTROL_BODY_LIMIT, CONTROL_CALL_PATH, CONTROL_HELLO_PATH } from "../../managed/shared-channel.js";

export async function coremailConnectionRoutes(app, { channel, readAuthorization, sessionService }) {
  const routeOptions = { bodyLimit: CONTROL_BODY_LIMIT };
  const bind = (path, operation) => app.post(path, routeOptions, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    if (request.headers.origin || request.headers["sec-fetch-site"] || request.headers.cookie) {
      return reply.code(403).send({ code: "MANAGED_SERVICE_UNVERIFIED" });
    }
    const result = await operation(request.raw.socket, request.body);
    return result === null ? reply.code(403).send({ code: "MANAGED_SERVICE_UNVERIFIED" }) : result;
  });
  bind(CONTROL_HELLO_PATH, channel.hello);
  bind(CONTROL_CALL_PATH, channel.call);
  if (!readAuthorization) return;

  app.get("/coremail/connect", (request, reply) => {
    const host = sessionService.validateHost(request.headers.host);
    if (!host.ok) return reply.code(403).send({ code: host.code });
    const nonce = sessionService.issueBootstrapNonce(host.host);
    const csp = "default-src 'none'; script-src 'nonce-" + nonce + "'; style-src 'unsafe-inline'; "
      + "connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'";
    return reply.type("text/html; charset=utf-8").header("Cache-Control", "no-store")
      .header("Referrer-Policy", "no-referrer").header("X-Content-Type-Options", "nosniff")
      .header("Content-Security-Policy", csp).send(coremailConnectionPage(nonce));
  });

  const setup = (path, action, extra = []) => app.post(path, routeOptions, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    if (!requireSameOriginMutation(request, reply)) return;
    const session = sessionService.authenticate(request);
    if (!session.ok) return reply.code(401).send({ code: session.code });
    if (!exactObject(request.body, ["token", ...extra]) || !matches(SHA256, request.body.token)
      || extra.some(key => typeof request.body[key] !== "string" || request.body[key].length > 254)) {
      return reply.code(400).send({ code: "INPUT_INVALID" });
    }
    try {
      const authorization = await readAuthorization();
      return await authorization[action](request.body.token, request.body);
    } catch (error) {
      const code = error.code?.startsWith("MANAGED_") ? error.code : "MANAGED_OPERATION_FAILED";
      return reply.code(409).send({ code });
    }
  });
  setup("/api/coremail-connections/setup", "setupStatus");
  setup("/api/coremail-connections/identity", "setSetupIdentity", ["name", "email"]);
  setup("/api/coremail-connections/login", "loginForSetup");
  setup("/api/coremail-connections/approve", "approveSetup");
}
