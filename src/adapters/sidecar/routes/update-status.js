import { checkGithubLatestUpdate } from "../../../infrastructure/update/github-latest-client.js";
import { config } from "../../../config.js";
import { checkForUpdate, readUpdateStatus } from "../../../update/check.js";
import { clearStaleApplyStatus, readWebuiUpdateApplyStatus, startWebuiUpdateApply } from "../../../update/webui-apply.js";
import { newPublicId } from "../../../workspace/ids.js";

const CANDIDATE_ID = /^[a-f0-9]{64}$/u;

function sendError(reply, status, code, message) {
  const requestId = newPublicId("req");
  return reply.code(status).header("X-Request-Id", requestId).send({
    code,
    message,
    request_id: requestId,
    retryable: status >= 500,
  });
}

function sameOriginRead({ host, origin, "sec-fetch-site": fetchSite }) {
  return (fetchSite === undefined || fetchSite === "same-origin" || fetchSite === "none") &&
    (origin === undefined || origin === `http://${host}`);
}

function fromWebuiPage(request, reply) {
  if (request.headers["x-zymail-ui"] !== "1") {
    sendError(reply, 403, "SAME_ORIGIN_REQUIRED", "Update actions require a request from the Zy-Mail UI");
    return false;
  }
  return true;
}

function unavailable(status, code, message) {
  return {
    ...status,
    status: "check_failed",
    candidate: null,
    previous_candidate: status.candidate ?? status.previous_candidate,
    error: { code, message },
  };
}

function withApply(payload, apply) {
  return apply ? { ...payload, apply } : payload;
}

async function attachPublicReleaseFallback(payload, {
  activeIdentity,
  checkPublicRelease,
  currentVersion = config?.version ?? null,
}) {
  if (typeof checkPublicRelease !== "function") return payload;
  const effectiveVersion = activeIdentity?.version || currentVersion;
  if (!effectiveVersion) return payload;
  try {
    const publicRelease = await checkPublicRelease({ currentVersion: effectiveVersion });
    if (!publicRelease || typeof publicRelease !== "object") return payload;
    return {
      ...payload,
      public_release: publicRelease,
      public_release_error: null,
    };
  } catch (error) {
    return {
      ...payload,
      public_release: null,
      public_release_error: {
        code: typeof error?.code === "string" && error.code ? error.code : "UPDATE_CHECK_FAILED",
      },
    };
  }
}

export async function updateStatusRoutes(app, {
  sessionService, paths, readConfig, readInstallation, readSource, discover, now,
  prepare, restore, launcher, verify, spawnWorker,
  checkPublicRelease = checkGithubLatestUpdate,
  currentVersion,
}) {
  app.addHook("onRequest", async (request, reply) => {
    reply.header("Cache-Control", "no-store").header("Cross-Origin-Resource-Policy", "same-origin");
    if (!sessionService.validateHost(request.headers.host).ok) {
      return sendError(reply, 403, "INVALID_HOST", "Request host is not an actual local listener");
    }
    if (!sessionService.authenticate(request).ok) {
      return sendError(reply, 401, "LOCAL_SESSION_REQUIRED", "A valid local session is required");
    }
    if (!sameOriginRead(request.headers)) {
      return sendError(reply, 403, "SAME_ORIGIN_REQUIRED", "Update status requires a local same-origin request");
    }
  });

  app.get("/api/update/status", async (_request, reply) => {
    try {
      const { activeIdentity, canCheck } = readInstallation();
      let config;
      try {
        config = readConfig();
      } catch (error) {
        const code = error?.code === "UPDATE_CONFIG_UNTRUSTED" ? error.code : "UPDATE_CONFIG_INVALID";
        const status = readUpdateStatus({ paths, activeIdentity, channel: null });
        const apply = readWebuiUpdateApplyStatus({ paths, activeIdentity, channel: null, status, now });
        const payload = await attachPublicReleaseFallback(
          unavailable(status, code, "The managed update configuration needs attention."),
          { activeIdentity, checkPublicRelease, currentVersion },
        );
        return reply.send(withApply(payload, apply));
      }
      const channel = config?.enabled === true ? config.channel : null;
      const status = readUpdateStatus({ paths, activeIdentity, channel });
      const apply = readWebuiUpdateApplyStatus({ paths, activeIdentity, channel, status, now });
      let payload = channel && activeIdentity && !canCheck
        ? unavailable(status, "UPDATE_CHECK_PAUSED", "Update checks are paused while the installation is in maintenance.")
        : status;
      if (!channel) {
        payload = await attachPublicReleaseFallback(payload, {
          activeIdentity, checkPublicRelease, currentVersion,
        });
      }
      return reply.send(withApply(payload, apply));
    } catch {
      return sendError(reply, 503, "UPDATE_STATUS_UNAVAILABLE", "Local update status is unavailable");
    }
  });

  app.post("/api/update/check", async (request, reply) => {
    if (!fromWebuiPage(request, reply)) return;
    try {
      const { activeIdentity } = readInstallation();
      let config;
      try {
        config = readConfig();
      } catch (error) {
        const code = error?.code === "UPDATE_CONFIG_UNTRUSTED" ? error.code : "UPDATE_CONFIG_INVALID";
        const status = readUpdateStatus({ paths, activeIdentity, channel: null });
        const apply = readWebuiUpdateApplyStatus({ paths, activeIdentity, channel: null, status, now });
        const payload = await attachPublicReleaseFallback(
          unavailable(status, code, "The managed update configuration needs attention."),
          { activeIdentity, checkPublicRelease, currentVersion },
        );
        return reply.send(withApply(payload, apply));
      }
      const channel = config?.enabled === true ? config.channel : null;
      if (!channel) {
        const status = readUpdateStatus({ paths, activeIdentity, channel: null });
        const apply = readWebuiUpdateApplyStatus({ paths, activeIdentity, channel: null, status, now });
        const payload = await attachPublicReleaseFallback(status, {
          activeIdentity, checkPublicRelease, currentVersion,
        });
        return reply.send(withApply(payload, apply));
      }
      const checked = await checkForUpdate({
        paths,
        config,
        activeIdentity,
        trigger: "manual",
        discover,
        now,
        canCheck: () => {
          const current = readInstallation();
          return current.canCheck
            && current.activeIdentity?.version === activeIdentity?.version
            && current.activeIdentity?.build_id === activeIdentity?.build_id;
        },
      });
      if (checked.status !== "check_failed") {
        clearStaleApplyStatus({ paths, activeIdentity, channel, status: checked });
      }
      const apply = readWebuiUpdateApplyStatus({ paths, activeIdentity, channel, status: checked, now });
      return reply.send(withApply(checked, apply));
    } catch {
      return sendError(reply, 503, "UPDATE_CHECK_FAILED", "Unable to check for updates right now");
    }
  });

  app.post("/api/update/apply", async (request, reply) => {
    if (!fromWebuiPage(request, reply)) return;
    const contentType = String(request.headers["content-type"] || "").toLowerCase();
    if (!contentType.startsWith("application/json")) {
      return sendError(reply, 403, "SAME_ORIGIN_REQUIRED", "JSON request required");
    }
    const body = request.body;
    if (!body || typeof body !== "object" || Array.isArray(body)
        || Object.keys(body).length !== 1 || typeof body.candidate_id !== "string"
        || !CANDIDATE_ID.test(body.candidate_id)) {
      return sendError(reply, 400, "INPUT_INVALID", "候选版本标识无效。");
    }

    let config;
    try {
      config = readConfig();
    } catch (error) {
      const code = error?.code === "UPDATE_CONFIG_UNTRUSTED" ? error.code : "UPDATE_CONFIG_INVALID";
      const apply = readWebuiUpdateApplyStatus({ paths, channel: null, now });
      if (!apply?.resume_available || apply.candidate_id !== body.candidate_id) {
        return sendError(reply, 409, code, "受管更新配置无效，请联系管理员检查。");
      }
    }

    try {
      const started = startWebuiUpdateApply({
        candidateId: body.candidate_id,
        paths,
        config,
        reloadConfig: readConfig,
        now,
        ...(readSource ? { readSource } : {}),
        readInstallation: ({ install } = {}) => readInstallation(install ? { install } : undefined),
        readStatus: readUpdateStatus,
        ...(prepare ? { prepare } : {}),
        ...(restore ? { restore } : {}),
        ...(launcher ? { launcher } : {}),
        ...(verify ? { verify } : {}),
        ...(spawnWorker !== undefined ? { spawnWorker } : {}),
      });
      if (!started.accepted) {
        return sendError(reply, started.statusCode ?? 409, started.code ?? "UPDATE_INSTALL_FAILED", started.message);
      }
      const { activeIdentity } = readInstallation();
      const channel = config?.enabled === true ? config.channel : null;
      const status = readUpdateStatus({ paths, activeIdentity, channel });
      return reply.code(202).send(withApply(status, started.apply));
    } catch {
      return sendError(reply, 500, "UPDATE_INSTALL_FAILED", "无法启动在线更新，请稍后重试。");
    }
  });
}
