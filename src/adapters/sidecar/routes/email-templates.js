import { newPublicId } from "../../../workspace/ids.js";
import { WorkspaceError } from "../../../workspace/errors.js";
import { emailTemplateStore as defaultTemplateStore } from "../../../services/email-template-profile.js";
import { renderEmailTemplate as defaultRenderTemplate } from "../../../services/email-template-render.js";
import { sanitizeHumanComposeHtml } from "../../../services/human-compose-html.js";
import { requireSameOriginMutation } from "../request-security.js";

const RENDER_FIELDS = new Set(["template_id", "source", "source_format"]);
const SOURCE_FORMATS = new Set(["markdown", "text", "html"]);
const TEMPLATE_ID = /^[a-z][a-z0-9-]{0,63}$/;

function routeError(code, message, status = 400, details, retryable = false) {
  return new WorkspaceError(code, message, { status, details, retryable });
}

function sendError(reply, error) {
  let value;
  if (error instanceof WorkspaceError) {
    value = error;
  } else {
    const code = typeof error?.code === "string" ? error.code : "EMAIL_TEMPLATE_INTERNAL_ERROR";
    const knownTemplateError = code !== "EMAIL_TEMPLATE_INTERNAL_ERROR"
      && /^EMAIL_TEMPLATE_[A-Z0-9_]+$/u.test(code);
    const status = code === "EMAIL_TEMPLATE_NOT_FOUND"
      ? 404
      : code === "EMAIL_TEMPLATE_RENDER_SOURCE_TOO_LARGE"
        ? 413
        : knownTemplateError ? 400 : 500;
    const safeMessage = knownTemplateError && typeof error?.message === "string"
      ? error.message.replace(/^[A-Z_]+:\s*/, "")
      : "Email template operation failed";
    value = routeError(
      knownTemplateError ? code : "EMAIL_TEMPLATE_INTERNAL_ERROR",
      safeMessage,
      status,
      undefined,
      !knownTemplateError,
    );
  }
  const requestId = newPublicId("req");
  return reply
    .code(value.status || 500)
    .header("Cache-Control", "no-store")
    .header("X-Request-Id", requestId)
    .send(value.toPublic(requestId));
}

function sendSuccess(reply, body, status = 200) {
  return reply.code(status).header("Cache-Control", "no-store").send(body);
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function parseRenderBody(value) {
  if (!isPlainObject(value)) throw routeError("EMAIL_TEMPLATE_INPUT_INVALID", "Email template input is invalid");
  const unknown = Reflect.ownKeys(value)
    .filter((field) => typeof field !== "string" || !RENDER_FIELDS.has(field));
  if (unknown.length > 0) {
    throw routeError("EMAIL_TEMPLATE_INPUT_INVALID", "Email template input contains unsupported fields");
  }
  if (typeof value.template_id !== "string" || !TEMPLATE_ID.test(value.template_id)) {
    throw routeError("EMAIL_TEMPLATE_INPUT_INVALID", "Template id is invalid");
  }
  if (typeof value.source !== "string" || value.source.trim() === "") {
    throw routeError("EMAIL_TEMPLATE_RENDER_SOURCE_REQUIRED", "Source content is required");
  }
  if (!SOURCE_FORMATS.has(value.source_format)) {
    throw routeError("EMAIL_TEMPLATE_RENDER_FORMAT_INVALID", "Source format is invalid");
  }
  return {
    template_id: value.template_id,
    source: value.source,
    source_format: value.source_format,
  };
}

function capabilities() {
  return {
    dynamic_html: false,
    interactive_controls: false,
    clickable_links: true,
    reason: "Zy-Mail sanitizes compose HTML and sends a standard static HTML part through Coremail. Scripts, forms, embedded controls, and AMP MIME parts are not supported.",
  };
}

export async function emailTemplateRoutes(app, {
  templateStore = defaultTemplateStore,
  renderTemplate = defaultRenderTemplate,
  sessionService,
} = {}) {
  if (!templateStore || typeof templateStore.list !== "function" || typeof templateStore.load !== "function") {
    throw new TypeError("Email template routes require a template store");
  }
  if (typeof renderTemplate !== "function") {
    throw new TypeError("Email template routes require a renderer");
  }
  if (!sessionService || typeof sessionService.validateHost !== "function" || typeof sessionService.authenticate !== "function") {
    throw new TypeError("Email template routes require a local session service");
  }

  app.addHook("onRequest", async (request, reply) => {
    try {
      const hostResult = sessionService.validateHost(request.headers.host);
      if (!hostResult?.ok) return sendError(reply, routeError("INVALID_HOST", "Request host is not an actual local listener", 403));
      const session = sessionService.authenticate(request);
      if (!session?.ok) return sendError(reply, routeError("LOCAL_SESSION_REQUIRED", "A valid local session is required", 401));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get("/api/email-templates", async (_request, reply) => {
    try {
      const templates = templateStore.list().filter((template) => template.valid);
      return sendSuccess(reply, {
        schema_version: 1,
        templates,
        capabilities: capabilities(),
      });
    } catch {
      return sendError(reply, routeError("EMAIL_TEMPLATE_LIST_FAILED", "Email templates could not be loaded", 500, undefined, true));
    }
  });

  app.post("/api/email-templates/render", async (request, reply) => {
    if (!requireSameOriginMutation(request, reply)) return;
    try {
      const input = parseRenderBody(request.body);
      const profile = templateStore.load(input.template_id);
      const rendered = renderTemplate({
        profile,
        source: input.source,
        format: input.source_format,
      });
      // The preview must show the body the compose save path will persist.
      // Both go through the same allowlist so an element or style the sender
      // cannot keep never appears in a preview the user is asked to confirm.
      const html = sanitizeHumanComposeHtml(rendered.html);
      return sendSuccess(reply, {
        schema_version: 1,
        template_id: input.template_id,
        format: rendered.format,
        html,
        warnings: rendered.validation?.warnings || [],
        capabilities: capabilities(),
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });
}
