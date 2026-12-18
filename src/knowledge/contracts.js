/**
 * The one contract the four knowledge tools are published against.
 *
 * HTTP, the CLI and MCP each used to carry their own idea of what a valid
 * knowledge request was. That is not a duplication problem, it is a correctness
 * problem: the same call was accepted by one entry and refused by another, and a
 * field one entry ignored was silently dropped by the next. So the schemas live
 * in one place, are loaded once, and are registered by `$id` so that a `$ref`
 * inside them resolves locally -- a schema that has to be fetched to be
 * validated is a schema that fails open the moment the network does.
 *
 * This module owns four things and deliberately nothing else: the registry, the
 * defaults, the cross-field rules the JSON Schema grammar cannot express, and
 * the batch arithmetic. Storage, authorization and transport arrive later; every
 * one of them will call in here rather than restate the rules.
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv from "ajv";

import { KnowledgeError } from "./errors.js";

export const SCHEMA_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "schemas",
  "knowledge-v2",
);

const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/;

const ajv = new Ajv({ allErrors: true, strict: false, allowUnionTypes: true });
ajv.addFormat("date-time", {
  type: "string",
  validate: (value) => ISO_DATE_TIME.test(value) && !Number.isNaN(Date.parse(value)),
});

/**
 * name -> `$id`, for every schema the knowledge tools may reference.
 *
 * Order is the sorted file list, so the registry is stable across machines and
 * a missing file fails the same way everywhere.
 */
const REGISTRY = new Map();
const VALIDATORS = new Map();

function loadRegistry() {
  if (REGISTRY.size > 0) return;
  const files = readdirSync(SCHEMA_ROOT).filter((name) => name.endsWith(".schema.json")).sort();
  for (const file of files) {
    const name = file.slice(0, -".schema.json".length);
    const schema = JSON.parse(readFileSync(resolve(SCHEMA_ROOT, file), "utf8"));
    if (!schema.$id) throw new TypeError(`Knowledge schema ${name} has no $id`);
    // Registering under the `$id` is what makes every `$ref` in the kit resolve
    // from this table instead of over the network.
    ajv.addSchema(schema, schema.$id);
    REGISTRY.set(name, schema.$id);
  }
  if (REGISTRY.size === 0) throw new Error(`No knowledge schemas found in ${SCHEMA_ROOT}`);
}

export function registeredSchemaIds() {
  loadRegistry();
  return new Map(REGISTRY);
}

function schemaId(name) {
  loadRegistry();
  const id = REGISTRY.get(name);
  if (!id) throw new TypeError(`Unknown knowledge schema: ${String(name)}`);
  return id;
}

function validatorFor(name) {
  if (!VALIDATORS.has(name)) VALIDATORS.set(name, ajv.getSchema(schemaId(name)));
  const validate = VALIDATORS.get(name);
  if (!validate) throw new Error(`Knowledge schema ${name} failed to compile`);
  return validate;
}

function schemaFor(name) {
  return JSON.parse(readFileSync(resolve(SCHEMA_ROOT, `${name}.schema.json`), "utf8"));
}

/**
 * The four tools, with the entry each one is reachable from.
 *
 * `input_schema_ids` and `output_schema_ids` are `$id`s rather than file names
 * so that an entry which publishes the wrong document -- a stale copy, a
 * hand-written schema, a near-miss filename -- is caught by comparing identity
 * rather than by hoping the files happen to match.
 */
export const KNOWLEDGE_TOOLS = Object.freeze([
  Object.freeze({
    name: "knowledge_search",
    purpose: "recall",
    input_schema_names: Object.freeze(["search"]),
    output_schema_names: Object.freeze(["search-result", "tool-error"]),
    input_schema_ids: Object.freeze([schemaId("search")]),
    output_schema_ids: Object.freeze([schemaId("search-result"), schemaId("tool-error")]),
    http: Object.freeze({ method: "POST", path: "/api/knowledge/search" }),
    cli: Object.freeze({ command: "knowledge", action: "search", input_flag: "--input" }),
  }),
  Object.freeze({
    name: "knowledge_read",
    purpose: "read",
    input_schema_names: Object.freeze(["read"]),
    output_schema_names: Object.freeze(["read-result", "tool-error"]),
    input_schema_ids: Object.freeze([schemaId("read")]),
    output_schema_ids: Object.freeze([schemaId("read-result"), schemaId("tool-error")]),
    http: Object.freeze({ method: "POST", path: "/api/knowledge/read" }),
    cli: Object.freeze({ command: "knowledge", action: "read", input_flag: "--input" }),
    // `history` is a cursor walk, not a bulk read: a page is what the model can
    // actually hold, and an unbounded history is how a read becomes a dump.
    history_page_size: 20,
  }),
  Object.freeze({
    name: "knowledge_write",
    purpose: "write",
    input_schema_names: Object.freeze(["write"]),
    output_schema_names: Object.freeze(["write-result", "tool-error"]),
    input_schema_ids: Object.freeze([schemaId("write")]),
    output_schema_ids: Object.freeze([schemaId("write-result"), schemaId("tool-error")]),
    http: Object.freeze({ method: "POST", path: "/api/knowledge/write" }),
    cli: Object.freeze({ command: "knowledge", action: "write", input_flag: "--input" }),
  }),
  Object.freeze({
    name: "knowledge_operation",
    purpose: "poll",
    input_schema_names: Object.freeze(["operation"]),
    output_schema_names: Object.freeze(["operation-result", "tool-error"]),
    input_schema_ids: Object.freeze([schemaId("operation")]),
    output_schema_ids: Object.freeze([schemaId("operation-result"), schemaId("tool-error")]),
    http: Object.freeze({ method: "GET", path: "/api/operations/{operation_id}" }),
    cli: Object.freeze({ command: "knowledge", action: "operation", id_flag: "--id" }),
    // An effect the service cannot vouch for is reconciled by reading, never by
    // sending again. This flag exists so no caller re-derives that decision.
    resend_on_unknown_effect: false,
  }),
]);

const TOOLS_BY_NAME = new Map(KNOWLEDGE_TOOLS.map((tool) => [tool.name, tool]));

export function knowledgeTool(name) {
  const tool = TOOLS_BY_NAME.get(name);
  if (!tool) throw new TypeError(`Unknown knowledge tool: ${String(name)}`);
  return tool;
}

export function knowledgeToolsManifest() {
  return JSON.parse(readFileSync(resolve(SCHEMA_ROOT, "tools-manifest.json"), "utf8"));
}

/** Ajv's error list reduced to the path and the reason -- never the instance. */
function describeErrors(errors) {
  return (Array.isArray(errors) ? errors : []).slice(0, 8).map((error) => ({
    path: error.instancePath || "/",
    keyword: error.keyword,
    message: error.keyword === "additionalProperties"
      ? `unknown property ${String(error.params?.additionalProperty ?? "")}`
      : error.message,
  }));
}

function invariant(path, message) {
  return { path, keyword: "invariant", message };
}

/**
 * Rules the JSON Schema grammar cannot state.
 *
 * Each one exists because the equivalent mistake was actually made: a revision
 * read that returned history instead of the current text, a batch that wrote
 * across two scopes under one authorization, a `recipient_group` entry that
 * claimed human confirmation it never received.
 */
function semanticErrors(tool, input) {
  const errors = [];
  if (tool.name === "knowledge_read") {
    (input.items || []).forEach((item, index) => {
      if (item && item.revision_id !== undefined && item.view !== "document") {
        errors.push(invariant(
          `/items/${index}/revision_id`,
          "revision_id is only valid for view=document",
        ));
      }
    });
  }
  if (tool.name === "knowledge_write") {
    const commands = input.commands || [];
    if (new Set(commands.map((command) => command.scope_id)).size > 1) {
      errors.push(invariant("/commands", "every command in a batch must use the same scope_id"));
    }
    commands.forEach((command, index) => {
      if (command.action !== "create") return;
      const declaresGroup = command.kind === "recipient_group";
      const carriesGroup = command.recipient_group !== undefined;
      if (declaresGroup !== carriesGroup) {
        errors.push(invariant(
          `/commands/${index}/kind`,
          "kind=recipient_group is required exactly when recipient_group is supplied",
        ));
      }
    });
  }
  return errors;
}

function routeErrors(tool, route) {
  if (!route) return [];
  const sameInput = JSON.stringify(route.input_schema_ids) === JSON.stringify(tool.input_schema_ids);
  const sameOutput = !route.output_schema_ids
    || JSON.stringify(route.output_schema_ids) === JSON.stringify(tool.output_schema_ids);
  if (sameInput && sameOutput) return [];
  return [{ path: "/", keyword: "route", message: "entry publishes a different schema than the tool declares" }];
}

/**
 * Validate one request against the tool's contract.
 *
 * The route check runs before the data: an entry that is wired to the wrong
 * document should say so, rather than report the caller's typo as the reason
 * the call was refused.
 */
export function validateKnowledgeInput(toolName, input, { route = null } = {}) {
  const tool = knowledgeTool(toolName);
  const routed = routeErrors(tool, route);
  if (routed.length > 0) return { valid: false, errors: routed };

  const validate = validatorFor(tool.input_schema_names[0]);
  if (!validate(input)) {
    return { valid: false, errors: describeErrors(validate.errors) };
  }
  const semantic = semanticErrors(tool, input);
  if (semantic.length > 0) return { valid: false, errors: semantic };
  return { valid: true, errors: [], value: input };
}

export function assertKnowledgeInput(toolName, input, options = {}) {
  const result = validateKnowledgeInput(toolName, input, options);
  if (!result.valid) {
    throw new KnowledgeError("INVALID_ARGUMENT", {
      details: {},
    });
  }
  return result.value;
}

function applyDefaults(tool, input) {
  const value = input && typeof input === "object" && !Array.isArray(input) ? { ...input } : {};
  if (tool.name === "knowledge_search") {
    if (value.query === undefined) value.query = "";
    if (value.limit === undefined) value.limit = 10;
    if (value.status === undefined) value.status = ["active"];
    if (value.include_expired === undefined) value.include_expired = false;
  } else if (tool.name === "knowledge_read") {
    if (value.max_chars === undefined) value.max_chars = 20000;
    if (Array.isArray(value.items)) {
      value.items = value.items.map((item) => (
        item && typeof item === "object" && item.cursor === undefined ? { ...item, cursor: null } : item
      ));
    }
  } else if (tool.name === "knowledge_write") {
    if (value.return_view === undefined) value.return_view = "receipt";
  }
  return value;
}

/**
 * Fill in the documented defaults, then hold the result to the same contract.
 *
 * Defaults are applied before validation rather than inside the schema so that
 * what a caller sent and what will be acted on are the same object -- a default
 * the schema invented at validation time would leave the stored request
 * different from the validated one.
 */
export function normalizeKnowledgeInput(toolName, input, options = {}) {
  const tool = knowledgeTool(toolName);
  return assertKnowledgeInput(toolName, applyDefaults(tool, input), options);
}

export function validateKnowledgeOutput(toolName, output) {
  const tool = knowledgeTool(toolName);
  const errors = [];
  for (const name of tool.output_schema_names) {
    const validate = validatorFor(name);
    if (validate(output)) return { valid: true, errors: [], schema: name, value: output };
    errors.push(...describeErrors(validate.errors).map((error) => ({ ...error, path: `${name}${error.path}` })));
  }
  return { valid: false, errors: errors.slice(0, 8) };
}

export function assertKnowledgeOutput(toolName, output) {
  const result = validateKnowledgeOutput(toolName, output);
  if (!result.valid) throw new KnowledgeError("COMMAND_FAILED");
  return result.value;
}

/** Count only settled successful outcomes as successes. */
export function knowledgeWriteBatchSummary(receipt) {
  const results = Array.isArray(receipt?.results) ? receipt.results : [];
  const failed = results.filter((item) => item.outcome === "failed").length;
  const needsAction = results.filter((item) => item.outcome === "needs_action").length;
  const pending = results.filter((item) => item.outcome === "pending").length;
  const succeeded = results.length - failed - needsAction - pending;
  return {
    total: results.length,
    succeeded,
    failed,
    needs_action: needsAction,
    pending,
    partial: failed > 0 && succeeded > 0,
    overall_error: pending === 0 && results.length > 0 && succeeded === 0,
  };
}

/**
 * What a patch means, field by field, before anything is written.
 *
 * The distinction this exists to protect: a field the patch does not mention
 * keeps the value it had, a field set to `null` clears nullable metadata, and a
 * field set to `[]` empties a list. Collapsing any of those three into "absent"
 * is how an edit that mentioned one title silently deleted a claim.
 */
const PATCH_FIELDS = Object.freeze([
  Object.freeze({ field: "title", nullable: false }),
  Object.freeze({ field: "claim", nullable: false }),
  Object.freeze({ field: "document", nullable: false }),
  Object.freeze({ field: "citations", nullable: false, list: true }),
  Object.freeze({ field: "kind", nullable: false }),
  Object.freeze({ field: "identity_key", nullable: true }),
  Object.freeze({ field: "sensitivity", nullable: false }),
  Object.freeze({ field: "tags", nullable: false, list: true }),
  Object.freeze({ field: "review_due_at", nullable: true }),
  Object.freeze({ field: "valid_until", nullable: true }),
  Object.freeze({ field: "recipient_group", nullable: false }),
]);

const PATCH_FIELD_NAMES = new Set(PATCH_FIELDS.map((entry) => entry.field));

export function resolvePatchSemantics(patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new KnowledgeError("INVALID_ARGUMENT");
  }
  const supplied = Object.keys(patch);
  if (supplied.length === 0) throw new KnowledgeError("INVALID_ARGUMENT");
  for (const key of supplied) {
    if (!PATCH_FIELD_NAMES.has(key)) throw new KnowledgeError("INVALID_ARGUMENT");
  }
  return PATCH_FIELDS.map(({ field, nullable, list }) => {
    if (!Object.hasOwn(patch, field)) return { field, op: "preserve" };
    const value = patch[field];
    if (value === null) {
      if (!nullable) throw new KnowledgeError("INVALID_ARGUMENT");
      return { field, op: "clear" };
    }
    if (list) return { field, op: Array.isArray(value) && value.length === 0 ? "empty" : "set" };
    return { field, op: "set" };
  });
}

/**
 * The same tool as two entries.
 *
 * The HTTP route and the CLI invocation differ; the schema IDs do not. Returning
 * both from one function is what lets a test assert the agreement rather than
 * asking a reader to take it on faith.
 */
export function knowledgeEntryDescriptors() {
  const build = (route) => Object.fromEntries(KNOWLEDGE_TOOLS.map((tool) => [
    tool.name,
    Object.freeze({
      input_schema_ids: tool.input_schema_ids,
      output_schema_ids: tool.output_schema_ids,
      ...route(tool),
    }),
  ]));
  return [
    Object.freeze({
      entry: "http",
      tools: build((tool) => ({ route: tool.http })),
    }),
    Object.freeze({
      entry: "cli",
      tools: build((tool) => ({ route: { ...tool.cli, usage: `zy-mail ${tool.cli.command} ${tool.cli.action} ${tool.cli.input_flag || tool.cli.id_flag} <value>` } })),
    }),
  ];
}

/**
 * One self-contained schema, with every `$ref` resolved against the registry.
 *
 * An entry that publishes a schema over the wire cannot publish one that
 * points at `https://zymail.local/...`: the client resolving it has never heard
 * of that host, and a schema it cannot resolve is a schema that constrains
 * nothing while looking as though it does. Inlining costs bytes and buys a
 * document the reader can actually check.
 *
 * A cycle would make inlining unbounded, so a `$ref` already being expanded on
 * the current path is left as a `$ref` rather than followed -- which keeps the
 * failure visible at the reader instead of hanging this function.
 */
export function bundleKnowledgeSchema(name) {
  loadRegistry();
  const id = schemaId(name);
  const expanding = new Set();

  const inline = (node) => {
    if (Array.isArray(node)) return node.map(inline);
    if (!node || typeof node !== "object") return node;

    if (typeof node.$ref === "string") {
      // Registry keys are the file name without its `.schema.json` suffix.
      const target = node.$ref.split("/").pop().replace(/\.schema\.json$/, "");
      if (expanding.has(target)) return { $ref: node.$ref };
      const resolved = REGISTRY.has(target) ? schemaFor(target) : null;
      if (!resolved) return { $ref: node.$ref };
      expanding.add(target);
      const inlined = inline(resolved);
      expanding.delete(target);
      // Sibling keys beside a `$ref` are legal in 2020-12 and are meant to
      // apply alongside the referenced schema, so they are kept.
      const siblings = Object.fromEntries(Object.entries(node).filter(([key]) => key !== "$ref"));
      return Object.keys(siblings).length > 0 ? { ...inlined, ...siblings } : inlined;
    }
    // `$id` and `$schema` go at every level, not just the root. A bundled
    // document has one identity; leaving a nested `$id` behind would register
    // the sub-schema as a second document that happens to be inline, which is
    // how a validator ends up disagreeing with the reader about what it read.
    return Object.fromEntries(
      Object.entries(node)
        .filter(([key]) => key !== "$id" && key !== "$schema")
        .map(([key, value]) => [key, inline(value)]),
    );
  };

  return inline(schemaFor(name));
}

export { PATCH_FIELDS, schemaFor };
