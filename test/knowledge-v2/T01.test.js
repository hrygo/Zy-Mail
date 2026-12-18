/**
 * T01 - the single input/output contract.
 *
 * The four knowledge tools are published to humans over HTTP, to a person at the
 * terminal, and to a model over MCP. Those three entries used to restate their
 * own idea of what a valid knowledge request was, which is how one call came to
 * mean three different things. This suite pins one contract: the same Schema ID
 * is what all three validate against, an unknown field or a doubled source
 * reference is refused before any work starts, and an error crossing that
 * boundary carries a code, an HTTP status and a next action - never the body it
 * was complaining about.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

import {
  KNOWLEDGE_ERROR_CATALOG,
  KnowledgeError,
  httpStatusForKnowledgeError,
  knowledgeErrorPayload,
  safeKnowledgeErrorMessage,
  toolErrorResult,
} from "../../src/knowledge/errors.js";
import {
  KNOWLEDGE_TOOLS,
  assertKnowledgeInput,
  knowledgeEntryDescriptors,
  knowledgeTool,
  knowledgeToolsManifest,
  knowledgeWriteBatchSummary,
  normalizeKnowledgeInput,
  registeredSchemaIds,
  resolvePatchSemantics,
  validateKnowledgeInput,
  validateKnowledgeOutput,
} from "../../src/knowledge/contracts.js";

const FIXTURE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures", "T01");
const KIT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "schemas", "knowledge-v2");

function fixture(name) {
  return JSON.parse(readFileSync(resolve(FIXTURE_ROOT, name), "utf8"));
}

const SEARCH_INPUT = fixture("search-input.json");
const READ_INPUT = fixture("read-input.json");
const WRITE_INPUT = fixture("write-input.json");

const SECRET_TITLE = "并购代号 夜莺 项目内部估值";
const SECRET_BODY = "正文机密段落，不得越过进程边界。";
const ABSOLUTE_PATH = "/Users/example-user/Documents/Zy-Mail/private/draft.md";

describe("T01 schema registry", () => {
  it("publishes all nineteen knowledge schemas", () => {
    const ids = registeredSchemaIds();
    for (const name of [
      "search", "search-result", "read", "read-result", "write", "write-result",
      "operation", "operation-result", "tool-error", "error", "command", "patch",
      "document", "citation-input", "citation-stored", "provenance", "retention",
      "state", "summary",
    ]) {
      assert.ok(ids.has(name), `schema ${name} is not registered`);
      assert.match(ids.get(name), /^https:\/\/zymail\.local\/knowledge-v2\//);
    }
    assert.equal(ids.size, 19);
  });

  it("resolves every $ref inside the registry so no schema is fetched online", () => {
    const known = new Set(registeredSchemaIds().values());
    const unresolved = [];
    for (const name of registeredSchemaIds().keys()) {
      const schema = JSON.parse(readFileSync(resolve(KIT_ROOT, `${name}.schema.json`), "utf8"));
      const refs = [];
      const walk = (node) => {
        if (Array.isArray(node)) { node.forEach(walk); return; }
        if (!node || typeof node !== "object") return;
        if (typeof node.$ref === "string") refs.push(node.$ref);
        Object.values(node).forEach(walk);
      };
      walk(schema);
      for (const ref of refs) {
        if (!known.has(ref)) unresolved.push(`${name} -> ${ref}`);
      }
    }
    assert.deepEqual(unresolved, []);
  });

  it("exposes exactly the four knowledge tools", () => {
    assert.deepEqual(
      KNOWLEDGE_TOOLS.map((tool) => tool.name),
      ["knowledge_search", "knowledge_read", "knowledge_write", "knowledge_operation"],
    );
  });

  it("agrees with the published tool manifest on every schema reference", () => {
    const manifest = knowledgeToolsManifest();
    assert.equal(manifest.tools.length, KNOWLEDGE_TOOLS.length);
    for (const tool of KNOWLEDGE_TOOLS) {
      const published = manifest.tools.find((entry) => entry.name === tool.name);
      assert.ok(published, `${tool.name} is missing from the manifest`);
      assert.equal(published.inputSchema.$ref, tool.input_schema_ids[0]);
      const publishedOutputs = published.outputSchema.oneOf.map((entry) => entry.$ref);
      assert.deepEqual(publishedOutputs, tool.output_schema_ids);
    }
  });
});

describe("T01 rejects malformed requests", () => {
  it("refuses an unknown field instead of ignoring it", () => {
    const result = validateKnowledgeInput("knowledge_search", {
      ...SEARCH_INPUT,
      sort_by: "relevance",
    });
    assert.equal(result.valid, false);
    assert.ok(result.errors.some((error) => error.keyword === "additionalProperties"));
  });

  it("refuses a citation that names its source twice", () => {
    const input = structuredClone(WRITE_INPUT);
    input.commands[0].citations[0].source_version_id = "sv_fixture_001";
    const result = validateKnowledgeInput("knowledge_write", input);
    assert.equal(result.valid, false, "a citation must carry exactly one source reference");
  });

  it("refuses a revise command dressed up as a create", () => {
    const result = validateKnowledgeInput("knowledge_write", {
      commands: [{
        request_id: "req_demo_20261003_002",
        scope_id: "personal",
        action: "revise",
        entry_id: "ke_fixture_001",
        expected_revision_id: "kr_fixture_001",
        title: SECRET_TITLE,
        claim: SECRET_BODY,
        document: { schema_version: 1, blocks: [] },
        citations: [],
        kind: "rule",
        sensitivity: "normal",
        capture_context: { mode: "human" },
      }],
    });
    assert.equal(result.valid, false);
  });

  it("refuses an action that is not part of the write contract", () => {
    const input = structuredClone(WRITE_INPUT);
    input.commands[0].action = "delete";
    assert.equal(validateKnowledgeInput("knowledge_write", input).valid, false);
  });

  it("throws a safe INVALID_ARGUMENT rather than echoing the request", () => {
    assert.throws(
      () => assertKnowledgeInput("knowledge_write", { commands: [{ action: "delete" }] }),
      (error) => {
        assert.ok(error instanceof KnowledgeError);
        assert.equal(error.code, "INVALID_ARGUMENT");
        assert.ok(!error.message.includes(SECRET_TITLE));
        return true;
      },
    );
  });
});

describe("T01 one contract, two entries", () => {
  it("points HTTP and CLI at the same schema IDs", () => {
    const descriptors = knowledgeEntryDescriptors();
    assert.deepEqual(descriptors.map((entry) => entry.entry), ["http", "cli"]);
    for (const tool of KNOWLEDGE_TOOLS) {
      const perTool = descriptors.map((entry) => entry.tools[tool.name]).filter(Boolean);
      assert.equal(perTool.length, 2, `${tool.name} is not reachable from both entries`);
      const [first, ...rest] = perTool;
      for (const other of rest) {
        assert.deepEqual(other.input_schema_ids, first.input_schema_ids);
        assert.deepEqual(other.output_schema_ids, first.output_schema_ids);
      }
    }
  });

  it("reaches the same verdict for the same fixture through every entry", () => {
    const inputs = {
      knowledge_search: SEARCH_INPUT,
      knowledge_read: READ_INPUT,
      knowledge_write: WRITE_INPUT,
      knowledge_operation: { operation_id: "op_fixture_001" },
    };
    const descriptors = knowledgeEntryDescriptors();
    for (const tool of KNOWLEDGE_TOOLS) {
      const verdicts = descriptors.map((entry) => validateKnowledgeInput(
        tool.name,
        inputs[tool.name],
        { entry: entry.entry },
      ));
      assert.ok(verdicts.every((verdict) => verdict.valid), `${tool.name} fixture must be valid`);
      assert.equal(new Set(verdicts.map((v) => JSON.stringify(v))).size, 1);
    }
  });

  it("rejects the same fixture identically through every entry", () => {
    const bad = { ...SEARCH_INPUT, unexpected: true };
    const verdicts = knowledgeEntryDescriptors().map((entry) => (
      validateKnowledgeInput("knowledge_search", bad, { entry: entry.entry })
    ));
    assert.ok(verdicts.every((verdict) => verdict.valid === false));
    assert.equal(new Set(verdicts.map((v) => JSON.stringify(v.errors))).size, 1);
  });

  it("refuses a route that publishes a different schema than the tool", () => {
    const result = validateKnowledgeInput("knowledge_search", SEARCH_INPUT, {
      route: { input_schema_ids: [registeredSchemaIds().get("write")] },
    });
    assert.equal(result.valid, false);
    assert.ok(result.errors.some((error) => error.keyword === "route"));
  });
});

describe("T01 defaults and limits", () => {
  it("applies the documented search defaults", () => {
    const input = normalizeKnowledgeInput("knowledge_search", SEARCH_INPUT);
    assert.equal(input.limit, 10);
    assert.deepEqual(input.status, ["active"]);
    assert.equal(input.include_expired, false);
  });

  it("treats an empty query as browsing rather than as a missing field", () => {
    const input = normalizeKnowledgeInput("knowledge_search", {
      scope_id: "personal",
      purpose: "browse",
    });
    assert.equal(input.query, "");
  });

  it("keeps an explicit limit instead of overwriting it", () => {
    const input = normalizeKnowledgeInput("knowledge_search", { ...SEARCH_INPUT, limit: 25 });
    assert.equal(input.limit, 25);
  });

  it("applies the documented read defaults and history page size", () => {
    const input = normalizeKnowledgeInput("knowledge_read", READ_INPUT);
    assert.equal(input.max_chars, 20000);
    assert.equal(input.items[0].cursor, null);
    assert.equal(knowledgeTool("knowledge_read").history_page_size, 20);
  });

  it("applies the documented write defaults", () => {
    const input = normalizeKnowledgeInput("knowledge_write", WRITE_INPUT);
    assert.equal(input.return_view, "receipt");
  });

  it("refuses a value past its limit instead of truncating it", () => {
    assert.equal(validateKnowledgeInput("knowledge_read", { ...READ_INPUT, max_chars: 60001 }).valid, false);
  });

  it("refuses more than ten commands in one batch", () => {
    const command = WRITE_INPUT.commands[0];
    const result = validateKnowledgeInput("knowledge_write", {
      ...WRITE_INPUT,
      commands: Array.from({ length: 11 }, (_, index) => ({
        ...command,
        request_id: `req_demo_20261003_${String(index).padStart(3, "0")}`,
      })),
    });
    assert.equal(result.valid, false);
  });
});

describe("T01 patch omission semantics", () => {
  it("preserves an omitted field instead of clearing it", () => {
    const changes = resolvePatchSemantics({ title: "新标题" });
    assert.equal(changes.find((change) => change.field === "claim").op, "preserve");
  });

  it("clears a nullable metadata field on an explicit null", () => {
    const changes = resolvePatchSemantics({ valid_until: null });
    assert.deepEqual(
      changes.find((change) => change.field === "valid_until"),
      { field: "valid_until", op: "clear" },
    );
  });

  it("refuses an explicit null for a field that is not nullable", () => {
    assert.throws(
      () => resolvePatchSemantics({ title: null }),
      (error) => error.code === "INVALID_ARGUMENT",
    );
  });

  it("treats an empty array as a clear rather than as an omission", () => {
    const changes = resolvePatchSemantics({ tags: [] });
    assert.deepEqual(
      changes.find((change) => change.field === "tags"),
      { field: "tags", op: "empty" },
    );
  });

  it("refuses an empty patch", () => {
    assert.equal(validateKnowledgeInput("knowledge_write", {
      commands: [{
        request_id: "req_demo_20261003_003",
        scope_id: "personal",
        action: "revise",
        entry_id: "ke_fixture_001",
        expected_revision_id: "kr_fixture_001",
        patch: {},
      }],
    }).valid, false);
  });
});

describe("T01 cross-field business invariants", () => {
  it("accepts revision_id only when reading a document", () => {
    assert.equal(validateKnowledgeInput("knowledge_read", {
      scope_id: "personal",
      items: [{ entry_id: "ke_fixture_001", view: "summary", revision_id: "kr_fixture_001" }],
    }).valid, false);
  });

  it("requires a recipient_group payload exactly when the kind says so", () => {
    const input = structuredClone(WRITE_INPUT);
    input.commands[0].kind = "recipient_group";
    assert.equal(validateKnowledgeInput("knowledge_write", input).valid, false);
  });

  it("requires one scope for the whole batch", () => {
    const input = structuredClone(WRITE_INPUT);
    input.commands.push({
      ...input.commands[0],
      request_id: "req_demo_20261003_009",
      scope_id: "work",
    });
    assert.equal(validateKnowledgeInput("knowledge_write", input).valid, false);
  });

  it("does not accept an actor supplied by the caller", () => {
    const input = structuredClone(WRITE_INPUT);
    input.actor = "agent";
    assert.equal(validateKnowledgeInput("knowledge_write", input).valid, false);
  });
});

describe("T01 error contract", () => {
  it("maps every catalog code to the documented HTTP status, retry flag and next action", () => {
    const expected = {
      INVALID_ARGUMENT: [422, false, "none"],
      PAYLOAD_TOO_LARGE: [413, false, "none"],
      CAPABILITY_DENIED: [403, false, "request_authorization"],
      OBJECT_NOT_AVAILABLE: [404, false, "none"],
      REVISION_CONFLICT: [409, false, "read_current_and_rebase"],
      IDEMPOTENCY_CONFLICT: [409, false, "none"],
      IDEMPOTENCY_IN_PROGRESS: [409, true, "retry_same_request"],
      SOURCE_NOT_AVAILABLE: [422, false, "repair_source"],
      SOURCE_FINGERPRINT_MISMATCH: [409, false, "repair_source"],
      SENSITIVITY_DOWNGRADE_FORBIDDEN: [422, false, "none"],
      DAILY_CAPTURE_LIMIT: [422, false, "none"],
      CURSOR_STALE: [409, false, "refresh_cursor"],
      INDEX_UNAVAILABLE: [503, false, "repair_index"],
      UNKNOWN_EXTERNAL_EFFECT: [409, false, "reconcile_effect"],
      MIGRATION_REQUIRED: [409, false, "run_migration"],
    };
    for (const [code, [status, retryable, nextAction]] of Object.entries(expected)) {
      const entry = KNOWLEDGE_ERROR_CATALOG[code];
      assert.ok(entry, `${code} is missing from the catalog`);
      assert.equal(entry.http_status, status, code);
      assert.equal(entry.retryable, retryable, code);
      assert.equal(entry.next_action, nextAction, code);
    }
  });

  it("never lets a caller-supplied message become the error text", () => {
    for (const code of Object.keys(KNOWLEDGE_ERROR_CATALOG)) {
      const error = new KnowledgeError(code, { message: `${SECRET_TITLE} ${SECRET_BODY}` });
      const serialized = JSON.stringify(knowledgeErrorPayload(error));
      assert.ok(!serialized.includes(SECRET_TITLE), code);
      assert.ok(!serialized.includes(SECRET_BODY), code);
    }
  });

  it("strips absolute paths and stacks out of anything that crosses the boundary", () => {
    const error = new Error(`failed reading ${ABSOLUTE_PATH}`);
    error.code = "SOMETHING_UNEXPECTED";
    error.stack = `Error: boom\n    at ${ABSOLUTE_PATH}:1:1`;
    const message = safeKnowledgeErrorMessage(error);
    assert.ok(!message.includes(ABSOLUTE_PATH));
    assert.ok(!message.includes("    at "));
  });

  it("collapses an unknown failure into a safe COMMAND_FAILED", () => {
    const error = new Error(`${SECRET_BODY} ${ABSOLUTE_PATH}`);
    error.code = "sqlite: no such table: knowledge_entry";
    const payload = knowledgeErrorPayload(error);
    assert.equal(payload.code, "COMMAND_FAILED");
    assert.ok(!JSON.stringify(payload).includes("sqlite"));
  });

  it("withholds entry identifiers until the caller is authorized for them", () => {
    const error = new KnowledgeError("REVISION_CONFLICT", {
      details: {
        entry_id: "ke_fixture_001",
        current_revision_id: "kr_fixture_002",
        operation_id: "op_fixture_001",
      },
    });
    assert.deepEqual(knowledgeErrorPayload(error, { authorized: false }).details, {});
    assert.deepEqual(knowledgeErrorPayload(error, { authorized: true }).details, {
      entry_id: "ke_fixture_001",
      current_revision_id: "kr_fixture_002",
      operation_id: "op_fixture_001",
    });
  });

  it("produces a tool-error payload that validates against the published schema", () => {
    const result = toolErrorResult(new KnowledgeError("CAPABILITY_DENIED"));
    assert.equal(validateKnowledgeOutput("knowledge_search", result).valid, true);
  });

  it("reports the HTTP status an entry should answer with", () => {
    assert.equal(httpStatusForKnowledgeError(new KnowledgeError("REVISION_CONFLICT")), 409);
    assert.equal(httpStatusForKnowledgeError(new Error("boom")), 500);
  });
});

describe("T01 result semantics", () => {
  const sideEffects = {
    local_read: true,
    local_write: true,
    remote_read: false,
    remote_write: false,
    external_notification: false,
  };

  it("accepts a fully successful write receipt", () => {
    const result = validateKnowledgeOutput("knowledge_write", {
      schema_version: 2,
      results: [{
        operation_id: "op_fixture_001",
        request_id: "req_demo_20261003_001",
        outcome: "created",
        entry_id: "ke_fixture_001",
        revision_id: "kr_fixture_001",
        version: 1,
        changed_fields: ["title", "claim"],
        index_state: "current",
        warnings: [],
      }],
      side_effects: sideEffects,
    });
    assert.equal(result.valid, true, JSON.stringify(result.errors));
  });

  it("reports a partially failed batch per item instead of calling it a success", () => {
    const receipt = {
      schema_version: 2,
      results: [
        {
          operation_id: "op_fixture_001",
          request_id: "req_demo_20261003_001",
          outcome: "created",
          entry_id: "ke_fixture_001",
          changed_fields: ["title"],
          warnings: [],
        },
        {
          operation_id: null,
          request_id: "req_demo_20261003_002",
          outcome: "failed",
          changed_fields: [],
          warnings: [],
          error: {
            code: "REVISION_CONFLICT",
            message: "Direct knowledge entry revision is stale",
            retryable: false,
            next_action: "read_current_and_rebase",
            details: {},
          },
        },
      ],
      side_effects: sideEffects,
    };
    assert.equal(validateKnowledgeOutput("knowledge_write", receipt).valid, true);
    const summary = knowledgeWriteBatchSummary(receipt);
    assert.equal(summary.total, 2);
    assert.equal(summary.succeeded, 1);
    assert.equal(summary.failed, 1);
    assert.equal(summary.partial, true);
    assert.equal(summary.overall_error, false, "a partial batch is still a structured result");
    assert.deepEqual(knowledgeWriteBatchSummary({ results: [{ outcome: "pending" }] }), {
      total: 1, succeeded: 0, failed: 0, needs_action: 0, pending: 1, partial: false, overall_error: false,
    });
  });

  it("refuses a failed outcome that carries no error", () => {
    const result = validateKnowledgeOutput("knowledge_write", {
      schema_version: 2,
      results: [{
        operation_id: null,
        request_id: "req_demo_20261003_002",
        outcome: "failed",
        changed_fields: [],
        warnings: [],
      }],
      side_effects: sideEffects,
    });
    assert.equal(result.valid, false);
  });

  it("accepts replayed and no_change as distinct outcomes", () => {
    for (const outcome of ["replayed", "no_change"]) {
      const result = validateKnowledgeOutput("knowledge_write", {
        schema_version: 2,
        results: [{
          operation_id: "op_fixture_001",
          request_id: "req_demo_20261003_001",
          outcome,
          changed_fields: [],
          warnings: [],
        }],
        side_effects: sideEffects,
      });
      assert.equal(result.valid, true, outcome);
    }
  });

  it("refuses a batch that claims a remote effect", () => {
    const result = validateKnowledgeOutput("knowledge_write", {
      schema_version: 2,
      results: [{
        operation_id: "op_fixture_001",
        request_id: "req_demo_20261003_001",
        outcome: "created",
        changed_fields: [],
        warnings: [],
      }],
      side_effects: { ...sideEffects, remote_write: true },
    });
    assert.equal(result.valid, false);
  });

  it("never treats an unknown external effect as a reason to send again", () => {
    const result = validateKnowledgeOutput("knowledge_operation", {
      schema_version: 2,
      operation_id: "op_fixture_001",
      status: "running",
      effect_state: "unknown",
      retry_after_ms: null,
      result: null,
      error: null,
    });
    assert.equal(result.valid, true, JSON.stringify(result.errors));
    const tool = knowledgeTool("knowledge_operation");
    assert.equal(tool.resend_on_unknown_effect, false);
  });
});
