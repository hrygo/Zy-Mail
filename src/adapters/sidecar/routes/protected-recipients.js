import {
  initializeProtectedRecipients,
  readProtectedRecipientsSnapshot,
  replaceProtectedRecipients,
  rollbackProtectedRecipients,
} from "../../../policy/editor.js";
import { requireSameOriginMutation, requireSameOriginRead } from "../request-security.js";

const INVALID_REQUEST = Object.freeze({
  code: "INVALID_PROTECTED_RECIPIENTS",
  message: "Protected recipients request is invalid",
});

const CONFLICT = Object.freeze({
  code: "PROTECTED_RECIPIENTS_CONFLICT",
  message: "Protected recipients changed since they were loaded",
});

const EXPIRED = Object.freeze({
  code: "PROTECTED_RECIPIENTS_EXPIRED",
  message: "The installed protection policy has expired",
});

const UNAVAILABLE = Object.freeze({
  code: "PROTECTED_RECIPIENTS_UNAVAILABLE",
  message: "Protected recipients are unavailable",
});

const INVALID_POLICY = Object.freeze({
  code: "PROTECTED_RECIPIENTS_INVALID",
  message: "The installed protection policy is invalid",
});

const VERSION_UNAVAILABLE = Object.freeze({
  code: "PROTECTED_RECIPIENTS_VERSION_UNAVAILABLE",
  message: "The requested protection policy version is unavailable",
});

const SAVE_FAILURE = Object.freeze({
  code: "PROTECTED_RECIPIENTS_ERROR",
  message: "Unable to update protected recipients",
});

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validVersion(value) {
  return typeof value === "string" && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(value);
}

function validateDraft(body) {
  return isObject(body)
    && validVersion(body.policy_version)
    && Array.isArray(body.recipients)
    && body.recipients.every((entry) => typeof entry === "string");
}

function sendEditorError(reply, error) {
  switch (error?.code) {
    case "POLICY_VERSION_CONFLICT":
      return reply.code(409).send(CONFLICT);
    case "POLICY_EXPIRED":
      return reply.code(409).send(EXPIRED);
    case "POLICY_INPUT_INVALID":
      return reply.code(400).send(INVALID_REQUEST);
    case "POLICY_UNAVAILABLE":
      return reply.code(503).send(UNAVAILABLE);
    case "POLICY_INVALID":
      return reply.code(409).send(INVALID_POLICY);
    case "POLICY_VERSION_UNAVAILABLE":
      return reply.code(404).send(VERSION_UNAVAILABLE);
    case "POLICY_ALREADY_INSTALLED":
    case "POLICY_UPDATE_NOT_NEWER":
    case "POLICY_VERSION_EXISTS":
      return reply.code(409).send(CONFLICT);
    default:
      return reply.code(500).send(SAVE_FAILURE);
  }
}

export function buildProtectedRecipientRoutes({
  snapshotImpl = readProtectedRecipientsSnapshot,
  initializeImpl = initializeProtectedRecipients,
  replaceImpl = replaceProtectedRecipients,
  rollbackImpl = rollbackProtectedRecipients,
  policyRoot,
  policyPath,
  profilePath,
} = {}) {
  const scope = {
    ...(policyRoot ? { policyRoot } : {}),
    ...(policyPath ? { policyPath } : {}),
    ...(profilePath ? { profilePath } : {}),
  };
  return async function protectedRecipientRoutes(app) {
    app.get("/api/protected-recipients", async (request, reply) => {
      if (!requireSameOriginRead(request, reply)) return;
      try {
        return snapshotImpl(scope);
      } catch (error) {
        return sendEditorError(reply, error);
      }
    });

    app.put("/api/protected-recipients", async (request, reply) => {
      if (!requireSameOriginMutation(request, reply)) return;
      if (!validateDraft(request.body)) return reply.code(400).send(INVALID_REQUEST);
      try {
        return await replaceImpl({
          ...scope,
          recipients: request.body.recipients,
          expectedPolicyVersion: request.body.policy_version,
        });
      } catch (error) {
        return sendEditorError(reply, error);
      }
    });

    app.post("/api/protected-recipients/initialize", async (request, reply) => {
      if (!requireSameOriginMutation(request, reply)) return;
      try {
        return await initializeImpl(scope);
      } catch (error) {
        return sendEditorError(reply, error);
      }
    });

    app.post("/api/protected-recipients/rollback", async (request, reply) => {
      if (!requireSameOriginMutation(request, reply)) return;
      if (!isObject(request.body) || !validVersion(request.body.version)) {
        return reply.code(400).send(INVALID_REQUEST);
      }
      try {
        return await rollbackImpl({ ...scope, version: request.body.version });
      } catch (error) {
        return sendEditorError(reply, error);
      }
    });
  };
}
