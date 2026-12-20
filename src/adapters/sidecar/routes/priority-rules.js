import { createPriorityRuleHistoryService } from "../../../services/priority-rule-history.js";
import { createPriorityRuleHistoryProcess } from "../../../services/priority-rule-history-process.js";
import { priorityRuleStore } from "../../../services/priority-rule-store.js";
import { validatePriorityRules } from "../../../services/priority-rule-matcher.js";
import { requireSameOriginMutation } from "../request-security.js";

const INVALID_REQUEST = Object.freeze({
  code: "INVALID_PRIORITY_RULES",
  message: "Priority rules request is invalid",
});

const CONFLICT = Object.freeze({
  code: "PRIORITY_RULES_CONFLICT",
  message: "Priority rules revision conflict",
});

const INVALID_STORE = Object.freeze({
  code: "PRIORITY_RULES_INVALID",
  message: "Priority rules are unavailable",
});

const LOAD_FAILURE = Object.freeze({
  code: "PRIORITY_RULES_ERROR",
  message: "Unable to load priority rules",
});

const REPLACE_FAILURE = Object.freeze({
  code: "PRIORITY_RULES_ERROR",
  message: "Unable to update priority rules",
});

const INVALID_HISTORY_REQUEST = Object.freeze({
  code: "INPUT_INVALID",
  message: "Priority rule history request is invalid",
});

const HISTORY_FAILURE = Object.freeze({
  code: "PRIORITY_RULE_HISTORY_ERROR",
  message: "Unable to process priority rule history",
});

const HISTORY_ERRORS = {
  PRIORITY_RULE_HISTORY_STALE: [409, "Priority rule history has changed. Preview it again."],
  PRIORITY_RULE_HISTORY_UNAVAILABLE: [503, "Priority rule history is temporarily unavailable"],
};

const SENDER_ADDRESS = /^[^\s\p{Cc}<>@,;]+@[^\s\p{Cc}<>@,;]+$/u;
const PREVIEW_TOKEN = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u;

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function semanticKey(rule) {
  return [rule.type, rule.match, rule.pattern]
    .map((value) => String(value).trim().toLowerCase())
    .join("\u0000");
}

function validateDraft(body) {
  if (!isObject(body)
    || !Number.isSafeInteger(body.revision)
    || body.revision < 1
    || !Array.isArray(body.rules)) {
    return false;
  }

  try {
    const normalizedRules = validatePriorityRules(body.rules);
    const seen = new Set();
    for (const rule of normalizedRules) {
      const key = semanticKey(rule);
      if (seen.has(key)) return false;
      seen.add(key);
    }
    return true;
  } catch {
    return false;
  }
}

function publicSnapshot(snapshot) {
  const result = {
    schema_version: snapshot?.schema_version,
    revision: snapshot?.revision,
    updated_at: snapshot?.updated_at,
    rules: snapshot?.rules,
  };
  if (snapshot?.recovered === true || snapshot?.recovered_from_backup === true) {
    result.recovered_from_backup = true;
  }
  if (snapshot?.degraded === true) result.degraded = true;
  return result;
}

function sendStoreError(reply, error, fallback) {
  if (error?.code === "PRIORITY_RULES_CONFLICT") return reply.code(409).send(CONFLICT);
  if (error?.code === "PRIORITY_RULES_INVALID" && error?.statusCode === 400) {
    return reply.code(400).send(INVALID_REQUEST);
  }
  if (error?.code === "PRIORITY_RULES_INVALID") return reply.code(500).send(INVALID_STORE);
  return reply.code(500).send(fallback);
}

function parseHistoryRequest(body, apply) {
  if (!isObject(body) || !Number.isSafeInteger(body.revision) || body.revision < 1) return null;
  const allowed = apply ? ["revision", "sender", "preview_token"] : ["revision", "sender"];
  if (Object.keys(body).some((key) => !allowed.includes(key))) return null;
  let sender;
  if (body.sender !== undefined) {
    if (typeof body.sender !== "string" || body.sender.length > 320) return null;
    sender = body.sender.trim().toLowerCase();
    if (!SENDER_ADDRESS.test(sender)) return null;
  }
  if (apply && (typeof body.preview_token !== "string" || !PREVIEW_TOKEN.test(body.preview_token))) return null;
  return { revision: body.revision, sender, previewToken: body.preview_token };
}

function sendHistoryError(reply, error) {
  const specific = Object.hasOwn(HISTORY_ERRORS, error?.code) ? HISTORY_ERRORS[error.code] : null;
  if (specific) return reply.code(specific[0]).send({ code: error.code, message: specific[1] });
  return sendStoreError(reply, error, HISTORY_FAILURE);
}

export function buildPriorityRuleRoutes({ store = priorityRuleStore, db } = {}) {
  return async function priorityRuleRoutes(app) {
    const history = db?.path && db.path !== ":memory:" && store === priorityRuleStore
      ? createPriorityRuleHistoryProcess(db.path)
      : createPriorityRuleHistoryService(db, { store });
    if (history.close) app.addHook("onClose", () => history.close());
    app.get("/api/priority-rules", async (request, reply) => {
      try {
        const snapshot = await store.load({ materialize: true, strict: true, fresh: true });
        return publicSnapshot(snapshot);
      } catch (error) {
        return sendStoreError(reply, error, LOAD_FAILURE);
      }
    });

    app.put("/api/priority-rules", async (request, reply) => {
      if (!requireSameOriginMutation(request, reply)) return;
      if (!validateDraft(request.body)) return reply.code(400).send(INVALID_REQUEST);

      try {
        const snapshot = await store.replace({
          revision: request.body.revision,
          rules: request.body.rules,
        });
        return publicSnapshot(snapshot);
      } catch (error) {
        return sendStoreError(reply, error, REPLACE_FAILURE);
      }
    });

    for (const action of ["preview", "apply"]) {
      app.post(`/api/priority-rules/history/${action}`, async (request, reply) => {
        reply.header("Cache-Control", "no-store");
        if (!requireSameOriginMutation(request, reply)) return;
        const input = parseHistoryRequest(request.body, action === "apply");
        if (!input) return reply.code(400).send(INVALID_HISTORY_REQUEST);
        try {
          return await history[action](input);
        } catch (error) {
          return sendHistoryError(reply, error);
        }
      });
    }
  };
}
