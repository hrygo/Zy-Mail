import {
  constantTimeEqualToken,
  getRuntimeHandshake,
} from "../../../auth/runtime-handshake.js";
import { selectBrowserAuth } from "../../../auth/mode.js";
import {
  coremailBrowserCookieUrl,
  persistAndVerifySession,
} from "../../../auth/session-verification.js";
import { configuredEmail } from "../../../auth/credentials.js";
import { recordVerifiedSessionState } from "../../../db/index.js";

function extractAccountFromAuth(auth) {
  if (!auth || typeof auth !== "object") return null;
  for (const key of ["email", "uid", "user", "account", "userEmail"]) {
    const val = auth[key];
    if (typeof val === "string" && val.includes("@")) {
      return val.trim().toLowerCase();
    }
  }
  return null;
}

export async function authSessionImportRoutes(
  app,
  {
    sessionService,
    sessionImportToken,
    canonicalAccountEmail,
    db = null,
    onSessionImported = null,
    onSessionWake = null,
    cookieUrlChecker = coremailBrowserCookieUrl,
    persistSessionImpl = persistAndVerifySession,
    selectBrowserAuthImpl = selectBrowserAuth,
  } = {},
) {
  app.post("/api/auth/session-import", async (request, reply) => {
    reply.header("Cache-Control", "no-store");

    const hostResult = sessionService?.validateHost?.(request.headers.host);
    if (!hostResult?.ok) {
      return reply.code(403).send({
        code: "INVALID_HOST",
        message: "Request host is not an actual local listener",
      });
    }

    const handshake = getRuntimeHandshake();
    const expectedToken = sessionImportToken ?? handshake?.sessionImportToken;
    const providedToken = request.headers["x-coremail-session-import-token"];
    if (!expectedToken || !constantTimeEqualToken(providedToken, expectedToken)) {
      return reply.code(401).send({
        code: "UNAUTHORIZED",
        message: "Missing or invalid session import token",
      });
    }

    const body = request.body;
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      typeof body.sid !== "string" ||
      !body.sid.trim() ||
      typeof body.cookieString !== "string" ||
      !body.cookieString.trim() ||
      typeof body.finalUrl !== "string" ||
      !body.finalUrl.trim() ||
      (body.auth !== undefined && body.auth !== null && (typeof body.auth !== "object" || Array.isArray(body.auth))) ||
      (body.verifiedAccount !== undefined && body.verifiedAccount !== null && typeof body.verifiedAccount !== "string") ||
      (body.extractedAccount !== undefined && body.extractedAccount !== null && typeof body.extractedAccount !== "string")
    ) {
      return reply.code(400).send({
        code: "INVALID_PAYLOAD",
        message: "Invalid session import payload",
      });
    }

    try {
      cookieUrlChecker(body.finalUrl);
    } catch (error) {
      // A missing public product profile is a recoverable first-install state
      // (the native welcome flow writes it), not an origin mismatch.
      if (error?.code === "PROFILE_UNAVAILABLE" || error?.code === "PROFILE_INVALID") {
        return reply.code(409).send({
          code: error.code,
          message: error?.message || "Product profile is not available",
        });
      }
      return reply.code(403).send({
        code: "ORIGIN_MISMATCH",
        message: "Session finalUrl does not match configured Coremail origin",
      });
    }

    const expectedAccount = (canonicalAccountEmail ?? handshake?.canonicalAccountEmail)?.trim().toLowerCase() || null;
    const candidateAccount =
      (typeof body.verifiedAccount === "string" && body.verifiedAccount.trim()
        ? body.verifiedAccount.trim().toLowerCase()
        : null)
      || (typeof body.extractedAccount === "string" && body.extractedAccount.trim()
        ? body.extractedAccount.trim().toLowerCase()
        : null)
      || extractAccountFromAuth(body.auth)
      || (configuredEmail() ? configuredEmail().trim().toLowerCase() : null);

    if (expectedAccount && (!candidateAccount || candidateAccount !== expectedAccount)) {
      return reply.code(403).send({
        code: "AUTH_ACCOUNT_MISMATCH",
        message: "Imported session account does not match active IAM canonicalAccountEmail",
      });
    }

    const effectiveAccount = expectedAccount || candidateAccount || undefined;

    try {
      await persistSessionImpl({
        sid: body.sid,
        cookieString: body.cookieString,
        auth: body.auth ?? null,
        ...(effectiveAccount ? { verified_account: effectiveAccount } : {}),
      });
      selectBrowserAuthImpl();
      if (db) recordVerifiedSessionState(db);
      onSessionImported?.();
    } catch (error) {
      const code = error?.code;
      if (code === "PROFILE_UNAVAILABLE" || code === "PROFILE_INVALID") {
        return reply.code(409).send({
          code,
          message: error?.message || "Product profile is not available",
        });
      }
      if (code === "AUTH_SESSION_ORIGIN_MISMATCH") {
        return reply.code(403).send({ code: "ORIGIN_MISMATCH", message: error.message });
      }
      if (code === "AUTH_SESSION_INVALID") {
        return reply.code(400).send({ code: "INVALID_PAYLOAD", message: error.message });
      }
      return reply.code(502).send({
        code: "VERIFICATION_FAILED",
        message: error?.message || "Coremail session verification failed",
      });
    }

    return reply.code(200).send({
      ok: true,
      account: effectiveAccount || null,
    });
  });

  app.post("/api/auth/session-wake", async (request, reply) => {
    reply.header("Cache-Control", "no-store");

    const hostResult = sessionService?.validateHost?.(request.headers.host);
    if (!hostResult?.ok) {
      return reply.code(403).send({
        code: "INVALID_HOST",
        message: "Request host is not an actual local listener",
      });
    }

    const handshake = getRuntimeHandshake();
    const expectedToken = sessionImportToken ?? handshake?.sessionImportToken;
    const providedToken = request.headers["x-coremail-session-import-token"];
    if (!expectedToken || !constantTimeEqualToken(providedToken, expectedToken)) {
      return reply.code(401).send({
        code: "UNAUTHORIZED",
        message: "Missing or invalid session import token",
      });
    }

    onSessionWake?.();
    return reply.code(200).send({ ok: true });
  });
}
