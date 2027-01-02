#!/usr/bin/env node
/**
 * Discover, inspect, validate, and initialize local email template packages.
 *
 * The command deliberately stays above the send pipeline: it never issues an
 * approval token, contacts Coremail, or sends a message. Agents receive the
 * same command-result-v1 envelope used by the public CLI.
 */
import { lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { TextDecoder } from "node:util";

import {
  createAgentResult,
  errorAgentResult,
  writeAgentResult,
} from "../../src/cli/agent-result.js";
import { isAgentHandoffCaller } from "../../src/domain/agent-handoff/cli-command-policy.js";
import { paths } from "../../src/paths.js";
import {
  createSharedEmailSignature,
  emailTemplateStore,
  MAX_EMAIL_SIGNATURE_BYTES,
} from "../../src/services/email-template-profile.js";
import {
  validateEmailDraft,
  validateEmailTemplate,
} from "../../src/services/email-template-validation.js";
import {
  detectEmailSourceFormat,
  renderEmailTemplate,
} from "../../src/services/email-template-render.js";
import { readStdinBytesSync, StdinInputTooLargeError } from "../../src/cli/read-stdin.js";
import { parseStrictArgs } from "../../src/operations/args.js";

const MAX_INPUT_BYTES = 1024 * 1024;
const MAX_RENDER_INPUT_BYTES = 512 * 1024;
const TEMPLATE_ID = /^[a-z][a-z0-9-]{0,63}$/;
const SOURCE_FORMATS = new Set(["markdown", "text", "html"]);
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const AGENT_JSON = process.argv.includes("--agent-json") || process.env.ZYMAIL_AGENT_JSON === "1";
const args = process.argv.slice(2).filter((value) => value !== "--agent-json");

class TemplateCliError extends Error {
  constructor(code, message, { localRead = false } = {}) {
    super(message);
    this.name = "TemplateCliError";
    this.code = code;
    this.localRead = localRead;
  }
}

function sideEffects({ localRead = true, localWrite = false } = {}) {
  return {
    localRead,
    localWrite,
    remoteRead: false,
    remoteWrite: false,
    externalNotification: false,
    destructiveRemote: false,
  };
}

function emit(result, exitCode) {
  if (AGENT_JSON) {
    writeAgentResult(result, { exitCode });
    return result;
  }
  process.stdout.write(`${JSON.stringify(result.data ?? result, null, 2)}\n`);
  process.exitCode = exitCode;
  return result;
}

function fail(error, { localRead = error?.localRead ?? true } = {}) {
  const result = errorAgentResult({
    command: "template",
    error,
    sideEffects: sideEffects({ localRead }),
  });
  return emit(result, 1);
}

function invalidArguments(message = "template command arguments are invalid") {
  return new TemplateCliError("TEMPLATE_ARGUMENT_INVALID", message);
}

function requireId(value) {
  if (typeof value !== "string" || value.trim() === "" || value.startsWith("-")) {
    throw new TemplateCliError("TEMPLATE_ID_REQUIRED", "template id is required");
  }
  if (!TEMPLATE_ID.test(value)) {
    throw new TemplateCliError("EMAIL_TEMPLATE_ID_INVALID", "template id is invalid");
  }
  return value;
}

function parseSingleId(rest) {
  if (rest.length !== 1 || rest[0].startsWith("-")) throw invalidArguments("template command expects one template id");
  return requireId(rest[0]);
}

function parseValidateArgs(rest) {
  let id = null;
  let inputPath = null;
  for (let index = 0; index < rest.length; index += 1) {
    const value = rest[index];
    if (value === "--input") {
      if (inputPath !== null || index + 1 >= rest.length || rest[index + 1].startsWith("--")) {
        throw invalidArguments("--input requires one request file");
      }
      inputPath = rest[++index];
      continue;
    }
    if (value.startsWith("--")) throw invalidArguments("unknown template validate option");
    if (id !== null) throw invalidArguments("template validate accepts at most one template id");
    id = requireId(value);
  }
  if (inputPath !== null && id === null) {
    throw new TemplateCliError("TEMPLATE_ID_REQUIRED", "template id is required with --input");
  }
  return { id, inputPath };
}

function parseRenderArgs(rest) {
  let id = null;
  let inputPath = null;
  let outputPath = null;
  let format = null;
  for (let index = 0; index < rest.length; index += 1) {
    const value = rest[index];
    if (value === "--input" || value === "--output" || value === "--format") {
      if (index + 1 >= rest.length || rest[index + 1].startsWith("--")) {
        throw invalidArguments(`${value} requires one value`);
      }
      const next = rest[++index];
      if (value === "--input") {
        if (inputPath !== null) throw invalidArguments("--input may be provided only once");
        inputPath = next;
      } else if (value === "--output") {
        if (outputPath !== null) throw invalidArguments("--output may be provided only once");
        outputPath = next;
      } else {
        if (format !== null) throw invalidArguments("--format may be provided only once");
        const normalized = next.trim().toLowerCase();
        if (!SOURCE_FORMATS.has(normalized)) {
          throw new TemplateCliError(
            "EMAIL_TEMPLATE_RENDER_FORMAT_INVALID",
            "source format must be markdown, text, or html",
          );
        }
        format = normalized;
      }
      continue;
    }
    if (value.startsWith("--")) throw invalidArguments("unknown template render option");
    if (id !== null) throw invalidArguments("template render accepts at most one template id");
    id = requireId(value);
  }
  if (id === null) throw new TemplateCliError("TEMPLATE_ID_REQUIRED", "template id is required");
  if (inputPath === null) throw new TemplateCliError("TEMPLATE_INPUT_REQUIRED", "source input is required");
  return { id, inputPath, outputPath, format };
}

function decodeSource(bytes, maxBytes) {
  if (bytes.byteLength > maxBytes) {
    throw new TemplateCliError("TEMPLATE_INPUT_TOO_LARGE", "source input exceeds the size limit");
  }
  try {
    return UTF8_DECODER.decode(bytes);
  } catch {
    throw new TemplateCliError("TEMPLATE_INPUT_ENCODING_INVALID", "source input is not valid UTF-8");
  }
}

function resolveCanonicalPath(rawPath) {
  const abs = resolve(rawPath);
  try {
    return realpathSync(abs);
  } catch {
    const trailing = [];
    let current = abs;
    while (true) {
      const parent = dirname(current);
      if (parent === current) return abs;
      trailing.unshift(basename(current));
      current = parent;
      try {
        return join(realpathSync(current), ...trailing);
      } catch {
        // Walk up to nearest existing ancestor.
      }
    }
  }
}

function isWithinOrEqual(candidate, rootDir) {
  const rel = relative(rootDir, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function isStrictlyInside(candidate, rootDir) {
  const rel = relative(rootDir, candidate);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function hasSymlinkSegmentInsideCwd(realCwd, absTarget, { allowMissingLeaf = false } = {}) {
  let cursor = absTarget;
  let isLeaf = true;
  while (true) {
    const parent = dirname(cursor);
    if (parent === cursor) return true;
    try {
      const stat = lstatSync(cursor);
      if (stat.isSymbolicLink()) return true;
    } catch (error) {
      if (!(allowMissingLeaf && isLeaf && error?.code === "ENOENT")) return true;
    }
    isLeaf = false;
    cursor = parent;
    try {
      if (realpathSync(cursor) === realCwd) return false;
    } catch {
      return true;
    }
  }
}

function assertAgentTemplatePathAllowed(targetPath, { kind = "input" } = {}) {
  if (!isAgentHandoffCaller() || !targetPath || targetPath === "-") return;

  let realCwd;
  try {
    realCwd = realpathSync(process.cwd());
  } catch {
    throw new TemplateCliError("TEMPLATE_PATH_FORBIDDEN", `${kind} path could not be verified against working directory`, { localRead: false });
  }
  const zymailHomeCanonical = resolveCanonicalPath(paths.home);
  const absTarget = resolve(targetPath);

  let realTarget;
  if (kind === "input") {
    let stat;
    try {
      stat = lstatSync(absTarget);
    } catch {
      throw new TemplateCliError("TEMPLATE_INPUT_UNREADABLE", "source input file could not be read", { localRead: false });
    }
    if (stat.isSymbolicLink()) {
      throw new TemplateCliError("TEMPLATE_INPUT_SYMLINK", "source input cannot be a symbolic link", { localRead: false });
    }
    try {
      realTarget = realpathSync(absTarget);
    } catch {
      throw new TemplateCliError("TEMPLATE_INPUT_UNREADABLE", "source input file could not be read", { localRead: false });
    }
  } else {
    try {
      const stat = lstatSync(absTarget);
      if (stat.isSymbolicLink()) {
        throw new TemplateCliError("TEMPLATE_OUTPUT_SYMLINK", "output path cannot be a symbolic link", { localRead: false });
      }
      throw new TemplateCliError("TEMPLATE_OUTPUT_EXISTS", "output path already exists", { localRead: false });
    } catch (error) {
      if (error instanceof TemplateCliError) throw error;
      if (error?.code !== "ENOENT") {
        throw new TemplateCliError("TEMPLATE_OUTPUT_UNREADABLE", "output path could not be inspected", { localRead: false });
      }
    }
    let realParent;
    try {
      realParent = realpathSync(dirname(absTarget));
    } catch {
      throw new TemplateCliError("TEMPLATE_PATH_FORBIDDEN", "output parent directory must exist inside the working directory", { localRead: false });
    }
    realTarget = join(realParent, basename(absTarget));
  }

  if (!isStrictlyInside(realTarget, realCwd)) {
    throw new TemplateCliError(
      "TEMPLATE_PATH_FORBIDDEN",
      `${kind} path must stay strictly inside the working directory`,
      { localRead: false },
    );
  }
  if (isWithinOrEqual(realTarget, zymailHomeCanonical)) {
    throw new TemplateCliError(
      "TEMPLATE_PATH_FORBIDDEN",
      `${kind} path inside ZYMAIL_HOME is forbidden`,
      { localRead: false },
    );
  }
  if (hasSymlinkSegmentInsideCwd(realCwd, absTarget, { allowMissingLeaf: kind === "output" })) {
    throw new TemplateCliError(
      "TEMPLATE_PATH_FORBIDDEN",
      `${kind} path must stay inside the working directory without symlinks`,
      { localRead: false },
    );
  }
}

function readSourceText(inputPath, maxBytes) {
  if (inputPath === "-") {
    let bytes;
    try {
      bytes = readStdinBytesSync(maxBytes);
    } catch (error) {
      if (error instanceof StdinInputTooLargeError) {
        throw new TemplateCliError("TEMPLATE_INPUT_TOO_LARGE", "source input exceeds the size limit");
      }
      throw new TemplateCliError("TEMPLATE_INPUT_UNREADABLE", "source input could not be read");
    }
    return decodeSource(bytes, maxBytes);
  }

  let stat;
  try {
    stat = lstatSync(inputPath);
  } catch {
    throw new TemplateCliError("TEMPLATE_INPUT_UNREADABLE", "source input file could not be read");
  }
  if (stat.isSymbolicLink()) {
    throw new TemplateCliError("TEMPLATE_INPUT_SYMLINK", "source input cannot be a symbolic link");
  }
  if (!stat.isFile()) {
    throw new TemplateCliError("TEMPLATE_INPUT_INVALID", "source input must be a regular file");
  }
  if (stat.size > maxBytes) {
    throw new TemplateCliError("TEMPLATE_INPUT_TOO_LARGE", "source input exceeds the size limit");
  }
  let bytes;
  try {
    bytes = readFileSync(inputPath);
  } catch {
    throw new TemplateCliError("TEMPLATE_INPUT_UNREADABLE", "source input file could not be read");
  }
  return decodeSource(bytes, maxBytes);
}

function assertOutputAbsent(outputPath) {
  if (!outputPath || outputPath === "-") return;
  let stat;
  try {
    stat = lstatSync(outputPath);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw new TemplateCliError("TEMPLATE_OUTPUT_UNREADABLE", "output path could not be inspected");
  }
  if (stat.isSymbolicLink()) {
    throw new TemplateCliError("TEMPLATE_OUTPUT_SYMLINK", "output path cannot be a symbolic link");
  }
  throw new TemplateCliError("TEMPLATE_OUTPUT_EXISTS", "output path already exists");
}

function writeRenderOutput(outputPath, html) {
  if (!outputPath || outputPath === "-") return false;
  assertOutputAbsent(outputPath);
  try {
    writeFileSync(outputPath, html, { encoding: "utf8", flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error?.code === "EEXIST") {
      throw new TemplateCliError("TEMPLATE_OUTPUT_EXISTS", "output path already exists");
    }
    throw new TemplateCliError("TEMPLATE_OUTPUT_UNWRITABLE", "output path could not be written");
  }
  return true;
}

function parseRequestFile(inputPath) {
  if (typeof inputPath !== "string" || inputPath.trim() === "") {
    throw new TemplateCliError("TEMPLATE_INPUT_REQUIRED", "request input file is required");
  }

  let stat;
  try {
    stat = lstatSync(inputPath);
  } catch {
    throw new TemplateCliError("TEMPLATE_INPUT_UNREADABLE", "request input file could not be read");
  }
  if (stat.isSymbolicLink()) {
    throw new TemplateCliError("TEMPLATE_INPUT_SYMLINK", "request input cannot be a symbolic link");
  }
  if (!stat.isFile()) {
    throw new TemplateCliError("TEMPLATE_INPUT_INVALID", "request input must be a regular file");
  }
  if (stat.size > MAX_INPUT_BYTES) {
    throw new TemplateCliError("TEMPLATE_INPUT_TOO_LARGE", "request input exceeds the size limit");
  }

  let bytes;
  try {
    bytes = readFileSync(inputPath);
  } catch {
    throw new TemplateCliError("TEMPLATE_INPUT_UNREADABLE", "request input file could not be read");
  }
  if (bytes.byteLength > MAX_INPUT_BYTES) {
    throw new TemplateCliError("TEMPLATE_INPUT_TOO_LARGE", "request input exceeds the size limit");
  }

  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new TemplateCliError("TEMPLATE_INPUT_JSON_INVALID", "request input is not valid JSON");
  }
}

function validationFailure(id, validation, mode = null) {
  return {
    id,
    valid: validation.valid,
    errors: validation.errors,
    warnings: validation.warnings,
    ...(mode ? { mode } : {}),
  };
}

function markLocalRead(error) {
  if (error && typeof error === "object") error.localRead = true;
  return error;
}

async function normalizeRequest(request) {
  // approval-token imports the user preference module, which emits a missing
  // config notice. Template validation is intentionally read-only and should
  // keep the Agent result stream JSON-only while loading that dependency.
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    const { normalizeSendRequest } = await import("../../src/security/approval-token.js");
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      return normalizeSendRequest(request);
    }
    // `template validate` and `draft create` intentionally accept different
    // envelopes. A draft names the alias `html_body` and carries audit-only
    // fields. Project those into the stable send-request shape before applying
    // the existing, stricter send validator; do not widen the send entry.
    const projected = { ...request };
    if (Object.hasOwn(projected, "html_body")) {
      if ((Object.hasOwn(projected, "html") && projected.html !== projected.html_body)
        || (Object.hasOwn(projected, "body") && projected.body !== projected.html_body)) {
        throw Object.assign(new Error("html, body and html_body must agree when supplied together"), {
          code: "INPUT_INVALID",
        });
      }
      projected.html = projected.html_body;
      delete projected.html_body;
    }
    if (Object.hasOwn(projected, "reply_to_api_mid")) {
      if ((projected.reply_to !== undefined && projected.reply_to !== projected.reply_to_api_mid)
        || (projected.replyTo !== undefined && projected.replyTo !== projected.reply_to_api_mid)) {
        throw Object.assign(new Error("reply aliases must agree when supplied together"), {
          code: "INPUT_INVALID",
        });
      }
      projected.reply_to = projected.reply_to_api_mid;
      delete projected.reply_to_api_mid;
    }
    delete projected.request_id;
    delete projected.actor;
    delete projected.reply_target_rfc_message_id;
    // Attachments belong to draft preparation and delivery, not to the
    // template/HTML contract. Managed `rs_` references and local paths are
    // both valid at that later stage, so do not make either one a prerequisite
    // for checking the rendered body.
    delete projected.attachments;
    // Template validation is a local HTML check, not an approval/send step.
    // Policy presence is therefore neither required nor useful here.
    return normalizeSendRequest(projected, { checkPolicy: false, allowInheritedSubject: true });
  } finally {
    console.error = originalConsoleError;
  }
}

async function validateOne(id, inputPath = null) {
  const profile = emailTemplateStore.load(id);
  if (inputPath === null) {
    return validationFailure(id, validateEmailTemplate(profile));
  }

  let request;
  try {
    request = parseRequestFile(inputPath);
  } catch (error) {
    throw markLocalRead(error);
  }
  let normalized;
  try {
    normalized = await normalizeRequest(request);
  } catch (error) {
    throw markLocalRead(error);
  }
  const mode = normalized.mode === "new" ? "direct" : normalized.mode;
  const validation = validateEmailDraft(profile, {
    html: normalized.html,
    mode,
  });
  return validationFailure(id, validation, mode);
}

async function validateAll() {
  const templates = [];
  for (const entry of emailTemplateStore.list()) {
    try {
      templates.push(await validateOne(entry.id));
    } catch (error) {
      templates.push({
        id: entry.id,
        valid: false,
        errors: [{
          code: String(error?.code || "EMAIL_TEMPLATE_INVALID"),
          message: String(error?.message || "template could not be validated"),
        }],
        warnings: [],
      });
    }
  }
  return {
    templates,
    valid: templates.every((template) => template.valid),
  };
}

async function run() {
  const subcommand = args[0] || "list";
  const rest = args.slice(1);

  if (subcommand === "list") {
    if (rest.length) throw invalidArguments("template list does not accept arguments");
    return emit(createAgentResult({
      command: "template",
      code: "TEMPLATE_LIST_READY",
      message: "Email templates listed",
      data: { templates: emailTemplateStore.list() },
      sideEffects: sideEffects(),
    }), 0);
  }

  if (subcommand === "show") {
    const id = parseSingleId(rest);
    return emit(createAgentResult({
      command: "template",
      code: "TEMPLATE_SHOW_READY",
      message: "Email template loaded",
      data: { profile: emailTemplateStore.load(id) },
      sideEffects: sideEffects(),
    }), 0);
  }

  if (subcommand === "validate") {
    const { id, inputPath } = parseValidateArgs(rest);
    if (id === null) {
      const data = await validateAll();
      return emit(createAgentResult({
        command: "template",
        status: data.valid ? "ready" : "failed",
        code: data.valid ? "TEMPLATE_VALIDATION_READY" : "TEMPLATE_VALIDATION_FAILED",
        message: data.valid ? "Email templates validated" : "One or more email templates are invalid",
        data,
        sideEffects: sideEffects(),
        retryable: false,
      }), data.valid ? 0 : 1);
    }

    const data = await validateOne(id, inputPath);
    return emit(createAgentResult({
      command: "template",
      status: data.valid ? "ready" : "failed",
      code: data.valid ? "TEMPLATE_VALIDATION_READY" : "TEMPLATE_VALIDATION_FAILED",
      message: data.valid ? "Email template validated" : "Email template validation failed",
      data,
      sideEffects: sideEffects(),
      retryable: false,
    }), data.valid ? 0 : 1);
  }

  if (subcommand === "render") {
    const { id, inputPath, outputPath, format: requestedFormat } = parseRenderArgs(rest);
    assertAgentTemplatePathAllowed(inputPath, { kind: "input" });
    assertAgentTemplatePathAllowed(outputPath, { kind: "output" });
    const profile = emailTemplateStore.load(id);
    let source;
    try {
      source = readSourceText(inputPath, MAX_RENDER_INPUT_BYTES);
    } catch (error) {
      throw markLocalRead(error);
    }
    const format = requestedFormat || (inputPath === "-" ? null : detectEmailSourceFormat(basename(inputPath)));
    if (!format) {
      throw new TemplateCliError(
        "EMAIL_TEMPLATE_RENDER_FORMAT_REQUIRED",
        "source format cannot be inferred; provide --format markdown, text, or html",
      );
    }
    let rendered;
    try {
      rendered = renderEmailTemplate({ profile, source, format });
    } catch (error) {
      throw new TemplateCliError(
        String(error?.code || "EMAIL_TEMPLATE_RENDER_FAILED"),
        String(error?.message || "email template could not be rendered").replace(/^[A-Z_]+:\s*/, ""),
      );
    }
    const wroteOutput = writeRenderOutput(outputPath, rendered.html);
    const data = {
      id,
      format,
      output: wroteOutput ? outputPath : null,
      bytes: Buffer.byteLength(rendered.html, "utf8"),
      ...(wroteOutput ? {} : { html: rendered.html }),
      warnings: rendered.validation.warnings,
      capabilities: rendered.capabilities,
    };
    const result = createAgentResult({
      command: "template",
      code: "TEMPLATE_RENDER_READY",
      message: "Email template rendered",
      data,
      sideEffects: sideEffects({ localWrite: wroteOutput }),
    });
    if (!AGENT_JSON) {
      if (wroteOutput) process.stdout.write(`${outputPath}\n`);
      else process.stdout.write(`${rendered.html}\n`);
      process.exitCode = 0;
      return result;
    }
    return emit(result, 0);
  }

  if (subcommand === "init") {
    const id = parseSingleId(rest);
    return emit(createAgentResult({
      command: "template",
      code: "TEMPLATE_INIT_READY",
      message: "Email template initialized",
      data: emailTemplateStore.init(id),
      sideEffects: sideEffects({ localWrite: true }),
    }), 0);
  }

  if (subcommand === "signature-create") {
    let inputPath;
    try {
      const { values } = parseStrictArgs(rest, { options: { "--input": { type: "string" } } });
      inputPath = values["--input"];
      if (!inputPath?.trim()) throw invalidArguments("--input requires an HTML file or - for stdin");
    } catch (error) {
      return fail(new TemplateCliError("INPUT_INVALID", error.message), { localRead: false });
    }
    let html;
    try {
      html = readSourceText(inputPath, MAX_EMAIL_SIGNATURE_BYTES);
    } catch (error) {
      throw markLocalRead(error);
    }
    return emit(createAgentResult({
      command: "template",
      code: "TEMPLATE_SIGNATURE_CREATED",
      message: "Installed email signature created",
      data: createSharedEmailSignature(html),
      sideEffects: sideEffects({ localWrite: true }),
    }), 0);
  }

  throw invalidArguments("use list, show, validate, render, init, or signature-create");
}

run().catch((error) => {
  fail(error);
});
