import { newPublicId } from "../../../workspace/ids.js";
import { constantTimeEqualToken } from "../../../auth/runtime-handshake.js";
import { isLoopbackOriginForHost } from "../request-security.js";

export async function eventsRoutes(app, {
  realtimeBus,
  sessionService,
  strictHost = false,
  localApiToken = null,
} = {}) {
  app.get("/api/events", (request, reply) => {
    const origin = request.headers.origin;
    if (origin && !isLoopbackOriginForHost(origin, request.headers.host)) {
      return reply.code(403).header("Cache-Control", "no-store").send({
        code: "FORBIDDEN",
        message: "Local same-origin request required",
      });
    }
    const nativeToken = request.headers["x-coremail-local-token"];
    const nativeAuthorized = Boolean(localApiToken)
      && constantTimeEqualToken(nativeToken, localApiToken);
    if (strictHost && sessionService && !nativeAuthorized) {
      const sessionResult = sessionService.authenticate(request);
      if (!sessionResult.ok) {
        const requestId = newPublicId("req");
        return reply
          .code(401)
          .header("Cache-Control", "no-store")
          .header("X-Request-Id", requestId)
          .send({
            code: "LOCAL_SESSION_REQUIRED",
            message: "A valid local session is required",
            request_id: requestId,
            retryable: false,
          });
      }
    }
    if (!realtimeBus) {
      return reply.code(503).send({
        code: "REALTIME_UNAVAILABLE",
        message: "Realtime event bus is not initialized",
      });
    }
    realtimeBus.subscribe(request, reply);
  });
}
