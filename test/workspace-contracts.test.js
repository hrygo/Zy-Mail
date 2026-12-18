import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  assertContract,
  contractVersion,
} from "../src/contracts/index.js";

const ID = "rs_abcdefghijklmnopqrstuvwxyz";
const HASH = `sha256:${"a".repeat(64)}`;
const TIMESTAMP = "2026-08-31T00:00:00.000Z";

test("registers the Release 1 local-session contract", () => {
  assert.equal(contractVersion("local-session-v1"), "1.0");
  assert.equal(contractVersion("workspace-api-v1"), "1.0");

  assert.doesNotThrow(() => assertContract("local-session-v1", {
    schema_version: 1,
    protocol: "local-session-v1",
    bootstrap_path: "/api/local-session/bootstrap",
    cookie_name: "zymail_local_session",
    idle_seconds: 43200,
    absolute_seconds: 604800,
  }));
  assert.doesNotThrow(() => {
    assertContract("local-session-v1", {
      nonce: "a".repeat(43),
    });
  });
  assert.doesNotThrow(() => {
    assertContract("local-session-v1", {
      authenticated: true,
      expires_at: TIMESTAMP,
      request_id: "req_abcdefghijklmnopqrstuvwxyz",
    });
  });
  assert.doesNotThrow(() => assertContract("workspace-api-v1", {
    openapi: "3.1.0",
    info: { title: "Workspace", version: "1.0" },
    paths: {},
    components: {},
  }));
  assert.throws(() => assertContract("workspace-api-v1", { openapi: "2.0" }), /Invalid workspace-api-v1 contract/);
});

test("the checked-in OpenAPI contract covers protected workspace collections and mutations", () => {
  const api = JSON.parse(readFileSync(new URL("../contracts/workspace-api-v1.openapi.json", import.meta.url), "utf8"));
  for (const path of [
    "/api/workspace/overview",
    "/api/workspace/review",
    "/api/workspace/resources",
    "/api/workspace/resources/{resource_id}/lifecycle",
    "/api/workspace/sensitivity-decisions",
    "/api/workspace/exports",
    "/api/workspace/exports/{export_id}",
    "/api/workspace/resources/{resource_id}/content",
    "/api/workspace/evidence/{evidence_id}",
    "/api/workspace/candidates/{candidate_id}/decision",
    "/api/workspace/audit",
    "/api/workspace/search",
    "/api/workspace/projections",
    "/api/workspace/projections/{projection_id}/decision",
    "/api/workspace/candidates/{candidate_id}/shadow",
  ]) assert.ok(api.paths[path], `missing ${path}`);
  assert.deepEqual(api.paths["/api/workspace/overview"].get.responses["200"], { $ref: "#/components/responses/WorkspaceOverview" });
  assert.deepEqual(api.components.schemas.WorkspaceOverview.required, [
    "schema_version",
    "counts",
    "attention",
    "capabilities",
    "degraded",
    "recent_activity",
    "snapshot_version",
    "request_id",
  ]);
  assert.deepEqual(api.components.securitySchemes.LocalSessionCookie, { type: "apiKey", in: "cookie", name: "zymail_local_session" });
  assert.deepEqual(api.paths["/api/workspace/candidates/{candidate_id}/decision"].post.requestBody.content["application/json"].schema, { $ref: "#/components/schemas/CandidateDecisionRequest" });
  assert.deepEqual(api.components.schemas.Resource.properties.object_hash, {
    oneOf: [{ $ref: "#/components/schemas/Hash" }, { type: "null" }],
  });
  for (const property of ["evaluation_schema_version", "policy_version", "extractor_id", "extractor_version", "fact_schema_version", "renderer_id", "renderer_version", "retrieval_trace_id"]) {
    assert.ok(api.components.schemas.Candidate.properties[property], `missing Candidate.${property}`);
  }
});

test("the OpenAPI contract covers protected local mail-draft reads, mutations, preview, and send", () => {
  const api = JSON.parse(readFileSync(new URL("../contracts/workspace-api-v1.openapi.json", import.meta.url), "utf8"));
  const paths = {
    "/api/mail-drafts": ["get", "post"],
    "/api/mail-drafts/{draft_id}": ["get"],
    "/api/mail-drafts/revisions/{revision_id}": ["get"],
    "/api/mail-drafts/{draft_id}/events": ["get"],
    "/api/mail-drafts/{draft_id}/revisions": ["post"],
    "/api/mail-drafts/{draft_id}/preview": ["post"],
    "/api/mail-drafts/{draft_id}/send": ["post"],
  };
  for (const [path, methods] of Object.entries(paths)) {
    assert.ok(api.paths[path], `missing ${path}`);
    for (const method of methods) {
      const operation = api.paths[path][method];
      assert.ok(operation, `missing ${method.toUpperCase()} ${path}`);
      assert.deepEqual(operation.security, [{ LocalSessionCookie: [] }], `${method.toUpperCase()} ${path} must require LocalSessionCookie`);
    }
  }

  assert.deepEqual(api.paths["/api/mail-drafts"].get.responses["200"], { $ref: "#/components/responses/MailDraftList" });
  assert.deepEqual(api.paths["/api/mail-drafts/{draft_id}"].get.responses["200"], { $ref: "#/components/responses/MailDraft" });
  assert.deepEqual(api.paths["/api/mail-drafts/revisions/{revision_id}"].get.responses["200"], { $ref: "#/components/responses/MailDraftRevision" });
  assert.deepEqual(api.paths["/api/mail-drafts/{draft_id}/events"].get.responses["200"], { $ref: "#/components/responses/MailDraftEventList" });
  assert.deepEqual(api.paths["/api/mail-drafts"].post.responses["201"], { $ref: "#/components/responses/MailDraftMutation" });
  assert.deepEqual(api.paths["/api/mail-drafts/{draft_id}/revisions"].post.responses["200"], { $ref: "#/components/responses/MailDraftMutation" });

  const mutationPaths = [
    ["/api/mail-drafts", "post", "MailDraftCreateRequest"],
    ["/api/mail-drafts/{draft_id}/revisions", "post", "MailDraftRevisionRequest"],
    ["/api/mail-drafts/{draft_id}/preview", "post", "MailDraftPreviewRequest"],
    ["/api/mail-drafts/{draft_id}/send", "post", "MailDraftSendRequest"],
  ];
  const requiredMutationHeaders = new Set([
    "#/components/parameters/ZyMailUiHeader",
    "#/components/parameters/SecFetchSiteHeader",
    "#/components/parameters/OriginHeader",
  ]);
  for (const [path, method, schemaName] of mutationPaths) {
    const operation = api.paths[path][method];
    assert.deepEqual(operation.requestBody.content["application/json"].schema, {
      $ref: `#/components/schemas/${schemaName}`,
    });
    const parameterRefs = new Set((operation.parameters || []).map((parameter) => parameter.$ref));
    for (const headerRef of requiredMutationHeaders) assert.ok(parameterRefs.has(headerRef), `${method.toUpperCase()} ${path} must declare ${headerRef}`);
  }

  const preview = api.paths["/api/mail-drafts/{draft_id}/preview"].post;
  const send = api.paths["/api/mail-drafts/{draft_id}/send"].post;
  assert.deepEqual(preview.responses["200"], { $ref: "#/components/responses/MailDraftPreview" });
  assert.deepEqual(send.responses["200"], { $ref: "#/components/responses/MailDraftDelivery" });
  assert.equal(api.components.schemas.MailDraftPreviewRequest.additionalProperties, false);
  assert.deepEqual(Object.keys(api.components.schemas.MailDraftPreviewRequest.properties), ["ttl_ms"]);
  assert.equal(api.components.schemas.MailDraftSendRequest.additionalProperties, false);
  assert.deepEqual(api.components.schemas.MailDraftSendRequest.required, ["approval_token"]);
  assert.deepEqual(Object.keys(api.components.schemas.MailDraftSendRequest.properties).sort(), ["approval_token", "force"]);

  const delivery = api.components.schemas.MailDraftDeliveryResponse;
  assert.equal(delivery.additionalProperties, false);
  assert.deepEqual(delivery.properties.status.enum, ["sent", "sent_unverified", "failed"]);
  assert.deepEqual(delivery.properties.verification, { $ref: "#/components/schemas/MailDraftVerification" });
  assert.deepEqual(delivery.properties.attachment_materialization, { $ref: "#/components/schemas/MailDraftAttachmentMaterialization" });
  assert.deepEqual(delivery.properties.reply_target, {
    oneOf: [{ $ref: "#/components/schemas/MailDraftReplyTarget" }, { type: "null" }],
  });
  assert.deepEqual(api.components.schemas.MailDraftReplyTarget.required, [
    "email_id",
    "related_pending_count",
    "ambiguous",
  ]);
  for (const leakedField of [
    "approval_token",
    "token",
    "to",
    "cc",
    "bcc",
    "subject",
    "html",
    "html_body",
    "body",
    "path",
    "absolute_path",
    "staging_path",
    "object_key",
    "object_path",
    "send_request",
    "raw",
  ]) {
    assert.equal(delivery.properties[leakedField], undefined, `MailDraftDeliveryResponse must not expose ${leakedField}`);
  }
  assert.deepEqual(api.components.schemas.MailDraftDeliveryResponse.required, [
    "draft_id",
    "revision_id",
    "status",
    "server_accepted",
    "sent_api_mid",
    "sent_rfc_message_id",
    "last_error_code",
    "verification",
    "attachment_materialization",
  ]);
});

test("the OpenAPI contract covers global mail search and its bounded filters", () => {
  const api = JSON.parse(readFileSync(new URL("../contracts/workspace-api-v1.openapi.json", import.meta.url), "utf8"));
  const search = api.paths["/api/emails"].get;

  assert.equal(search.operationId, "listMailSearchResults");
  assert.deepEqual(search.security, []);
  assert.deepEqual(search.responses["200"], { $ref: "#/components/responses/MailSearch" });
  assert.deepEqual(search.parameters.map((parameter) => parameter.$ref), [
    "#/components/parameters/MailKeyword",
    "#/components/parameters/MailKeywordMode",
    "#/components/parameters/MailDirection",
    "#/components/parameters/MailLevel",
    "#/components/parameters/MailReadStatus",
    "#/components/parameters/MailTriageState",
    "#/components/parameters/MailIncludeSpam",
    "#/components/parameters/MailAttachment",
    "#/components/parameters/MailSince",
    "#/components/parameters/MailUntil",
    "#/components/parameters/MailSender",
    "#/components/parameters/MailRecipient",
    "#/components/parameters/MailCc",
    "#/components/parameters/MailPage",
    "#/components/parameters/MailLimit",
    "#/components/parameters/MailSort",
  ]);
  assert.deepEqual(api.components.parameters.MailKeyword.schema, { type: "string", maxLength: 200 });
  assert.deepEqual(api.components.parameters.MailKeywordMode.schema.enum, ["phrase", "all_words"]);
  assert.deepEqual(api.components.parameters.MailDirection.schema.enum, ["all", "inbound", "outbound"]);
  assert.equal(api.components.parameters.MailLimit.schema.maximum, 500);
  assert.equal(api.components.parameters.MailRecipient.schema.maxLength, 320);
  assert.equal(api.components.parameters.MailCc.schema.maxLength, 320);
  assert.deepEqual(api.components.schemas.MailSearchResponse.required, ["count", "total", "page", "pageCount", "limit", "results"]);
  assert.deepEqual(api.components.schemas.MailSearchMeta.required, ["mode", "degraded"]);
  assert.deepEqual(
    api.components.schemas.MailSearchRow.properties.match_excerpt.required,
    ["field", "text", "highlight_start", "highlight_end"],
  );
});

test("the OpenAPI contract covers the independent human Compose lane and direct-send re-verification", () => {
  const api = JSON.parse(readFileSync(new URL("../contracts/workspace-api-v1.openapi.json", import.meta.url), "utf8"));
  const paths = {
    "/api/contacts": ["get"],
    "/api/compose-sessions": ["get", "post"],
    "/api/compose-sessions/{compose_id}": ["get", "patch"],
    "/api/compose-sessions/{compose_id}/attachments": ["post"],
    "/api/compose-sessions/{compose_id}/attachments/{attachment_id}/remove": ["post"],
    "/api/compose-sessions/{compose_id}/discard": ["post"],
    "/api/compose-sessions/{compose_id}/send": ["post"],
    "/api/compose-sessions/{compose_id}/send/{send_id}": ["get"],
    "/api/compose-sessions/{compose_id}/send/{send_id}/verify": ["post"],
  };
  for (const [path, methods] of Object.entries(paths)) {
    assert.ok(api.paths[path], `missing ${path}`);
    for (const method of methods) {
      const operation = api.paths[path][method];
      assert.ok(operation, `missing ${method.toUpperCase()} ${path}`);
      assert.deepEqual(operation.security, [{ LocalSessionCookie: [] }], `${method.toUpperCase()} ${path} must require LocalSessionCookie`);
    }
  }

  const mutationHeaderRefs = new Set([
    "#/components/parameters/ZyMailUiHeader",
    "#/components/parameters/SecFetchSiteHeader",
    "#/components/parameters/OriginHeader",
  ]);
  assert.deepEqual(api.paths["/api/contacts"].get.parameters.map((parameter) => parameter.$ref), [
    "#/components/parameters/ContactQuery",
    "#/components/parameters/ContactLimit",
    "#/components/parameters/ContactContext",
  ]);
  assert.deepEqual(api.paths["/api/contacts"].get.responses["200"], { $ref: "#/components/responses/ContactSearch" });
  for (const [path, method] of [
    ["/api/compose-sessions", "post"],
    ["/api/compose-sessions/{compose_id}", "patch"],
    ["/api/compose-sessions/{compose_id}/attachments", "post"],
    ["/api/compose-sessions/{compose_id}/attachments/{attachment_id}/remove", "post"],
    ["/api/compose-sessions/{compose_id}/discard", "post"],
    ["/api/compose-sessions/{compose_id}/send", "post"],
    ["/api/compose-sessions/{compose_id}/send/{send_id}/verify", "post"],
  ]) {
    const refs = new Set((api.paths[path][method].parameters || []).map((parameter) => parameter.$ref));
    for (const headerRef of mutationHeaderRefs) assert.ok(refs.has(headerRef), `${method.toUpperCase()} ${path} must declare ${headerRef}`);
  }

  assert.deepEqual(api.paths["/api/compose-sessions/{compose_id}/attachments"].post.requestBody.content["application/octet-stream"].schema, {
    type: "string",
    format: "binary",
  });
  assert.deepEqual(api.paths["/api/compose-sessions/{compose_id}/send"].post.requestBody.content["application/json"].schema, {
    $ref: "#/components/schemas/HumanComposeSendRequest",
  });
  assert.deepEqual(api.paths["/api/compose-sessions/{compose_id}/send/{send_id}/verify"].post.responses["200"], {
    $ref: "#/components/responses/HumanComposeSend",
  });
  for (const schemaName of [
    "HumanComposeSession",
    "HumanComposeIntent",
    "HumanComposeSource",
    "ContactCandidate",
    "ContactSearchResponse",
    "HumanComposeAttachment",
    "HumanComposeCreateRequest",
    "HumanComposeUpdateRequest",
    "HumanComposeActionRequest",
    "HumanComposeSendRequest",
    "HumanComposeVerifyRequest",
    "HumanComposeVerification",
    "HumanComposeSendAttempt",
    "HumanComposeSendResponse",
  ]) {
    assert.ok(api.components.schemas[schemaName], `missing ${schemaName}`);
    assert.equal(api.components.schemas[schemaName].additionalProperties, false, `${schemaName} must reject unknown fields`);
  }
  const sendRequest = api.components.schemas.HumanComposeSendRequest;
  assert.deepEqual(Object.keys(sendRequest.properties).sort(), ["expected_version", "force", "request_id"]);
  for (const forbidden of ["approval_token", "reply_to", "reply_to_api_mid", "reply_target_rfc_message_id", "approval"]) {
    assert.equal(sendRequest.properties[forbidden], undefined, `HumanComposeSendRequest must not expose ${forbidden}`);
  }
  assert.deepEqual(api.components.schemas.HumanComposeSession.properties.last_send_id, {
    type: ["string", "null"],
    pattern: "^hs_[a-z2-7]{26}$",
  });
  assert.ok(api.components.schemas.HumanComposeSession.required.includes("intent"));
  assert.deepEqual(Object.keys(api.components.schemas.HumanComposeCreateRequest.properties).sort(), [
    "bcc", "cc", "html_body", "mode", "reply_scope", "request_id", "source_email_id", "subject", "to",
  ]);
});

test("the OpenAPI contract still carries the Direct Analysis schemas, unreferenced", () => {
  const api = JSON.parse(readFileSync(new URL("../contracts/workspace-api-v1.openapi.json", import.meta.url), "utf8"));
  // The two Direct Analysis write routes are retired, so nothing advertises
  // these schemas any more. They stay defined until T27 removes the runtime
  // that produced them; keeping them here means the shapes they pinned are
  // still on record and still checked, rather than quietly forgotten.
  for (const schema of [
    "DirectAnalysisSourceRef",
    "DirectAnalysisParagraph",
    "DirectAnalysisParagraphInput",
    "DirectAnalysisSource",
    "DirectAnalysisRevision",
    "DirectAnalysisEntry",
    "DirectAnalysisCreateRequest",
    "DirectAnalysisRevisionRequest",
    "DirectAnalysisMutationResponse",
    "DirectAnalysisRevisionResponse",
  ]) {
    assert.ok(api.components.schemas[schema], `missing ${schema}`);
  }
  assert.equal(api.components.schemas.DirectAnalysisCreateRequest.additionalProperties, false);
  assert.equal(api.components.schemas.DirectAnalysisRevisionRequest.additionalProperties, false);
  assert.equal(api.components.schemas.DirectAnalysisMutationResponse.additionalProperties, false);
  assert.equal(api.components.schemas.DirectAnalysisRevisionResponse.additionalProperties, false);
  assert.equal(api.components.schemas.DirectAnalysisSource.additionalProperties, false);
  const sourceRefVariants = api.components.schemas.DirectAnalysisSourceRef.oneOf;
  assert.equal(sourceRefVariants.length, 2);
  const emailRef = sourceRefVariants.find((schema) => schema.properties.type.const === "email");
  const attachmentRef = sourceRefVariants.find((schema) => schema.properties.type.const === "attachment");
  for (const [name, schema] of [["email", emailRef], ["attachment", attachmentRef]]) {
    assert.ok(schema, `missing ${name} source ref variant`);
    assert.equal(schema.additionalProperties, false);
    assert.equal(schema.properties.snapshot.type, "boolean");
    assert.notEqual(schema.properties.snapshot.type, "string");
    assert.deepEqual(schema.properties.expected_fingerprint, {
      $ref: "#/components/schemas/Hash",
      description: "Agent read-version fingerprint used only for optimistic concurrency/version validation before saving; it is not persisted and never appears in response source objects.",
    });
    assert.deepEqual(schema.allOf, [{
      if: {
        required: ["snapshot"],
        properties: { snapshot: { const: true } },
      },
      then: { required: ["expected_fingerprint"] },
    }]);
    assert.equal(schema.required.includes("expected_fingerprint"), false);
  }
  assert.deepEqual(emailRef.required, ["type", "api_mid"]);
  assert.deepEqual(attachmentRef.required, ["type", "api_mid", "remote_id"]);

  for (const requestSchema of [
    api.components.schemas.DirectAnalysisCreateRequest,
    api.components.schemas.DirectAnalysisRevisionRequest,
  ]) {
    assert.equal(requestSchema.additionalProperties, false);
    assert.equal(requestSchema.properties.snapshot, undefined, "snapshot must only be allowed per source_refs item");
  }

  const sourceSchema = api.components.schemas.DirectAnalysisSource;
  const outputParagraphSchema = api.components.schemas.DirectAnalysisParagraph;
  const inputParagraphSchema = api.components.schemas.DirectAnalysisParagraphInput;
  assert.deepEqual(outputParagraphSchema.required, ["kind", "text", "source_indexes"]);
  assert.deepEqual(inputParagraphSchema.required, ["kind", "text"]);
  assert.equal(inputParagraphSchema.additionalProperties, false);
  assert.deepEqual(api.components.schemas.DirectAnalysisCreateRequest.properties.paragraphs.items, {
    $ref: "#/components/schemas/DirectAnalysisParagraphInput",
  });
  assert.deepEqual(api.components.schemas.DirectAnalysisRevisionRequest.properties.paragraphs.items, {
    $ref: "#/components/schemas/DirectAnalysisParagraphInput",
  });
  assert.deepEqual(sourceSchema.properties.source_state.enum, ["reference_resolved", "snapshot_fixed"]);
  assert.deepEqual(sourceSchema.properties.source_version_id, {
    type: "string",
    pattern: "^sv_[a-z2-7]{26}$",
  });
  assert.deepEqual(sourceSchema.allOf, [{
    if: { properties: { source_state: { const: "snapshot_fixed" } } },
    then: { required: ["source_version_id"] },
    else: { not: { required: ["source_version_id"] } },
  }]);
  for (const leakedField of ["full_evidence", "path", "email_body", "resource_id", "object_key", "object_path", "expected_fingerprint"]) {
    assert.equal(sourceSchema.properties[leakedField], undefined, `DirectAnalysisSource must not expose ${leakedField}`);
  }
});

test("the OpenAPI contract no longer advertises the six retired knowledge routes", () => {
  const api = JSON.parse(readFileSync(new URL("../contracts/workspace-api-v1.openapi.json", import.meta.url), "utf8"));
  // A contract that still describes a route answering 410 promises something the
  // server refuses to do. The refusal itself, and the replacement it names, are
  // pinned by the route tests.
  for (const path of [
    "/api/workspace/knowledge",
    "/api/workspace/knowledge/{entry_id}",
    "/api/workspace/knowledge/{entry_id}/revisions",
    "/api/workspace/knowledge/revisions/{revision_id}",
    "/api/workspace/knowledge/analysis",
    "/api/workspace/knowledge/{entry_id}/analysis-revisions",
  ]) {
    assert.equal(api.paths[path], undefined, `${path} must not be advertised`);
  }
  // Stated as a sweep rather than as a list, so a knowledge route added later
  // without a decision about it fails here instead of slipping through.
  assert.deepEqual(
    Object.keys(api.paths).filter((path) => path.startsWith("/api/workspace/knowledge")),
    [],
  );
});

test("the checked-in contracts cover the protected Situation API and domain shapes", () => {
  const api = JSON.parse(readFileSync(new URL("../contracts/workspace-api-v1.openapi.json", import.meta.url), "utf8"));
  const situationPaths = [
    "/api/workspace/situations",
    "/api/workspace/situations/{situation_id}",
    "/api/workspace/situations/{situation_id}/history",
    "/api/workspace/situations/{situation_id}/emails",
    "/api/workspace/situations/{situation_id}/threads",
    "/api/workspace/situations/{situation_id}/review",
  ];
  for (const path of situationPaths) {
    assert.ok(api.paths[path], `missing ${path}`);
    for (const operation of Object.values(api.paths[path])) {
      assert.deepEqual(operation.security, [{ LocalSessionCookie: [] }], `${path} must require LocalSessionCookie`);
    }
  }
  assert.deepEqual(api.paths["/api/workspace/situations"].get.responses["200"], { $ref: "#/components/responses/SituationCollection" });
  assert.deepEqual(api.paths["/api/workspace/situations"].get.parameters.map((parameter) => parameter.$ref), [
    "#/components/parameters/SituationStatus",
    "#/components/parameters/SituationPriority",
    "#/components/parameters/SituationAfter",
    "#/components/parameters/PageSize",
    "#/components/parameters/PageToken",
  ]);
  assert.deepEqual(api.components.schemas.SituationCollection.properties.next_page_token, { type: ["string", "null"] });
  assert.deepEqual(api.paths["/api/workspace/situations/{situation_id}"].get.responses["200"], { $ref: "#/components/responses/SituationDetail" });
  assert.deepEqual(api.paths["/api/workspace/situations"].post.requestBody.content["application/json"].schema, { $ref: "#/components/schemas/SituationCreateRequest" });
  assert.deepEqual(api.paths["/api/workspace/situations/{situation_id}"].patch.requestBody.content["application/json"].schema, { $ref: "#/components/schemas/SituationUpdateRequest" });
  assert.deepEqual(api.paths["/api/workspace/situations/{situation_id}/emails"].post.requestBody.content["application/json"].schema, { $ref: "#/components/schemas/SituationEmailLinkRequest" });
  assert.deepEqual(api.paths["/api/workspace/situations/{situation_id}/threads"].post.requestBody.content["application/json"].schema, { $ref: "#/components/schemas/SituationThreadLinkRequest" });
  assert.deepEqual(api.paths["/api/workspace/situations/{situation_id}/review"].post.requestBody.content["application/json"].schema, { $ref: "#/components/schemas/SituationReviewRequest" });
  for (const schema of [
    "Situation",
    "SituationHistory",
    "SituationLinks",
    "SituationDetail",
    "SituationCreateRequest",
    "SituationUpdateRequest",
    "SituationEmailLinkRequest",
    "SituationThreadLinkRequest",
    "SituationReviewRequest",
    "SituationCreateResponse",
    "SituationUpdateResponse",
    "SituationLinkResponse",
  ]) assert.ok(api.components.schemas[schema], `missing schema ${schema}`);

  const situation = {
    schema_version: 1,
    situation_id: "sit_abcdefghijklmnopqrstuvwxyz",
    version: 4,
    title: "Route Situation",
    description: "A bounded situation.",
    priority: "P0",
    status: "waiting",
    deadline_at: null,
    next_follow_up_at: null,
    waiting_on: "Finance",
    reviewed_inbound_id: 0,
    created_at: TIMESTAMP,
    updated_at: TIMESTAMP,
  };
  const history = {
    schema_version: 1,
    history_id: "sih_abcdefghijklmnopqrstuvwxyz",
    situation_id: situation.situation_id,
    version: 2,
    previous_status: "active",
    next_status: "waiting",
    actor: "local_user",
    reason: "Awaiting confirmation",
    created_at: TIMESTAMP,
  };
  const links = { email_ids: [1], thread_ids: ["thread-route"] };
  const requestId = "req_abcdefghijklmnopqrstuvwxyz";
  const createRequest = { request_id: requestId, title: "Route Situation", deadline_at: "2026-09-08T10:00+08:00", email_ids: [], thread_ids: [] };
  const updateRequest = { request_id: requestId, expected_version: 1, status: "waiting", waiting_on: "Finance" };
  const emailLinkRequest = { request_id: requestId, expected_version: 2, email_id: 1 };
  const threadLinkRequest = { request_id: requestId, expected_version: 3, thread_id: "thread-route" };
  const reviewRequest = { request_id: requestId, expected_version: 4, observed_inbound_id: 10 };
  const detail = { situation, links, history: [history], request_id: requestId };
  const createResponse = { situation, links, initial_history: history, audit_event_id: "evt_abcdefghijklmnopqrstuvwxyz", request_id: requestId, version: 4 };
  const updateResponse = { situation, links, history, audit_event_id: "evt_abcdefghijklmnopqrstuvwxyz", request_id: requestId, version: 4 };
  const linkResponse = { situation, links, history: null, audit_event_id: "evt_abcdefghijklmnopqrstuvwxyz", request_id: requestId, version: 4 };
  for (const [name, value] of [
    ["Situation", situation],
    ["Situation history", history],
    ["Situation links", links],
    ["Situation detail", detail],
    ["Situation create request", createRequest],
    ["Situation update request", updateRequest],
    ["Situation email link request", emailLinkRequest],
    ["Situation thread link request", threadLinkRequest],
    ["Situation review request", reviewRequest],
    ["Situation create response", createResponse],
    ["Situation update response", updateResponse],
    ["Situation link response", linkResponse],
  ]) assert.doesNotThrow(() => assertContract("workspace-domain-v1", value), name);
  assert.throws(
    () => assertContract("workspace-domain-v1", { ...createRequest, actor: "spoofed" }),
    /Invalid workspace-domain-v1 contract/,
  );
  assert.throws(
    () => assertContract("workspace-domain-v1", { ...situation, private_path: "/tmp/private" }),
    /Invalid workspace-domain-v1 contract/,
  );
});

test("registers and validates the today-focus-v1 contract", () => {
  assert.equal(contractVersion("today-focus-v1"), "1.0");

  const validFocusFeed = {
    schema_version: 1,
    as_of: "2026-09-08T02:00:00.000Z",
    timezone: "Asia/Shanghai",
    snapshot_version: "sha256:1111111111111111111111111111111111111111111111111111111111111111",
    section: "today",
    items: [
      {
        key: "situation:sit_abcdefghijklmnopqrstuvwxyz",
        section: "today",
        title: "处理采购合同",
        reasons: ["due_today", "new_mail"],
        situation: {
          situation_id: "sit_abcdefghijklmnopqrstuvwxyz",
          version: 2,
          title: "处理采购合同",
          status: "active",
          priority: "P0",
          deadline_at: "2026-09-08T18:00:00+08:00",
          next_follow_up_at: null,
          waiting_on: null,
          reviewed_inbound_id: 5,
          latest_inbound_id: 8,
          email_ids: [1, 2],
          thread_ids: ["thread-contract"],
        },
        actions: [
          {
            id: 1,
            version: 1,
            email_id: 2,
            description: "盖章并回传",
            status: "pending",
            priority: "high",
            deadline: "2026-09-08",
            situation_id: "sit_abcdefghijklmnopqrstuvwxyz",
            planned_for: "2026-09-08",
            snoozed_until: null,
          },
        ],
        email_ids: [1, 2],
        thread_ids: ["thread-contract"],
      },
    ],
    total: 1,
    action_count: 1,
    next_offset: null,
    counts: {
      today: { work_count: 1, action_count: 1 },
      review: { work_count: 0, action_count: 0 },
      tracking: { work_count: 0, action_count: 0 },
    },
  };

  assert.doesNotThrow(() => assertContract("today-focus-v1", validFocusFeed));
  assert.throws(
    () => assertContract("today-focus-v1", { ...validFocusFeed, section: "invalid_section" }),
    /Invalid today-focus-v1 contract/,
  );
  assert.throws(
    () => assertContract("today-focus-v1", { ...validFocusFeed, schema_version: 2 }),
    /Invalid today-focus-v1 contract/,
  );
});

test("the OpenAPI contract covers protected Context reads, mutations, pagination, and privacy boundaries", () => {
  const api = JSON.parse(readFileSync(new URL("../contracts/workspace-api-v1.openapi.json", import.meta.url), "utf8"));
  const paths = {
    "/api/workspace/contexts": ["get", "post"],
    "/api/workspace/contexts/{context_id}": ["get", "patch"],
    "/api/workspace/contexts/{context_id}/timeline": ["get"],
    "/api/workspace/contexts/{context_id}/links": ["post"],
    "/api/workspace/contexts/{context_id}/unlink": ["post"],
  };
  for (const [path, methods] of Object.entries(paths)) {
    assert.ok(api.paths[path], `missing ${path}`);
    for (const method of methods) {
      const operation = api.paths[path][method];
      assert.ok(operation, `missing ${method.toUpperCase()} ${path}`);
      assert.deepEqual(operation.security, [{ LocalSessionCookie: [] }], `${method.toUpperCase()} ${path} must require LocalSessionCookie`);
    }
  }

  assert.deepEqual(api.paths["/api/workspace/contexts"].get.responses["200"], { $ref: "#/components/responses/ContextCollection" });
  assert.deepEqual(api.paths["/api/workspace/contexts/{context_id}"].get.responses["200"], { $ref: "#/components/responses/ContextDetail" });
  assert.deepEqual(api.paths["/api/workspace/contexts/{context_id}/timeline"].get.responses["200"], { $ref: "#/components/responses/ContextTimeline" });
  assert.deepEqual(api.paths["/api/workspace/contexts"].post.requestBody.content["application/json"].schema, { $ref: "#/components/schemas/ContextCreateRequest" });
  assert.deepEqual(api.paths["/api/workspace/contexts/{context_id}"].patch.requestBody.content["application/json"].schema, { $ref: "#/components/schemas/ContextRevisionRequest" });
  assert.deepEqual(api.paths["/api/workspace/contexts/{context_id}/links"].post.requestBody.content["application/json"].schema, { $ref: "#/components/schemas/ContextLinkRequest" });
  assert.deepEqual(api.paths["/api/workspace/contexts/{context_id}/unlink"].post.requestBody.content["application/json"].schema, { $ref: "#/components/schemas/ContextLinkRequest" });

  const mutationHeaderRefs = new Set([
    "#/components/parameters/ZyMailUiHeader",
    "#/components/parameters/SecFetchSiteHeader",
    "#/components/parameters/OriginHeader",
  ]);
  for (const [path, method] of [
    ["/api/workspace/contexts", "post"],
    ["/api/workspace/contexts/{context_id}", "patch"],
    ["/api/workspace/contexts/{context_id}/links", "post"],
    ["/api/workspace/contexts/{context_id}/unlink", "post"],
  ]) {
    const refs = new Set((api.paths[path][method].parameters || []).map((parameter) => parameter.$ref));
    for (const headerRef of mutationHeaderRefs) assert.ok(refs.has(headerRef), `${method.toUpperCase()} ${path} must declare ${headerRef}`);
  }

  assert.deepEqual(api.paths["/api/workspace/contexts"].get.parameters.map((parameter) => parameter.$ref), [
    "#/components/parameters/ContextKind",
    "#/components/parameters/ContextStatus",
    "#/components/parameters/ContextQuery",
    "#/components/parameters/ContextPageSize",
    "#/components/parameters/ContextAfter",
  ]);
  assert.deepEqual(api.paths["/api/workspace/contexts/{context_id}/timeline"].get.parameters.map((parameter) => parameter.$ref), [
    "#/components/parameters/ContextId",
    "#/components/parameters/ContextPageSize",
    "#/components/parameters/ContextEventAfter",
  ]);

  for (const schema of [
    "Context",
    "ContextEvent",
    "ContextSituationSummary",
    "ContextKnowledgeRevisionSummary",
    "ContextKnowledgeSummary",
    "ContextDerivedEvidence",
    "ContextCollectionResponse",
    "ContextDetailResponse",
    "ContextTimelineResponse",
    "ContextCreateRequest",
    "ContextRevisionRequest",
    "ContextLinkTarget",
    "ContextLinkRequest",
    "ContextMutationResponse",
  ]) {
    assert.ok(api.components.schemas[schema], `missing ${schema}`);
    assert.equal(api.components.schemas[schema].additionalProperties, false, `${schema} must reject unknown fields`);
  }
  for (const [name, schema] of Object.entries(api.components.schemas)) {
    if (!name.startsWith("Context")) continue;
    for (const leakedField of ["body", "body_markdown", "claim", "paragraphs", "html_body", "attachment_data", "path", "object_key", "api_mid", "remote_id", "password", "token"]) {
      assert.equal(schema.properties?.[leakedField], undefined, `${name} must not expose ${leakedField}`);
    }
  }
  assert.deepEqual(api.components.schemas.ContextMutationResponse.required, ["context", "event", "audit_event_id", "request_id"]);
  assert.deepEqual(api.components.schemas.ContextDetailResponse.required, ["context", "linked_situations", "linked_knowledge", "derived_mail_thread_evidence", "timeline", "request_id"]);
  assert.deepEqual(api.components.schemas.ContextLinkTarget.properties.type.enum, ["situation", "knowledge"]);
  assert.equal(api.components.schemas.ContextLinkTarget.oneOf.length, 2);
  assert.deepEqual(api.components.schemas.ContextLinkTarget.oneOf.map((schema) => schema.additionalProperties), [false, false]);
  assert.deepEqual(api.components.schemas.ContextLinkTarget.oneOf.map((schema) => schema.properties.type.const), ["situation", "knowledge"]);
  assert.match(api.components.schemas.ContextLinkTarget.oneOf[0].properties.id.pattern, /^\^sit_/);
  assert.match(api.components.schemas.ContextLinkTarget.oneOf[1].properties.id.pattern, /^\^kn_/);
});

test("validates a public workspace resource DTO and rejects unknown fields", () => {
  const resource = {
    schema_version: 1,
    resource_id: ID,
    version: 1,
    kind: "attachment",
    storage_class: "managed_object",
    media_type: "text/plain",
    size: 5,
    availability: "available",
    lifecycle_state: "active",
    sensitivity: "normal",
    object_hash: HASH,
    created_at: TIMESTAMP,
    updated_at: TIMESTAMP,
  };

  assert.doesNotThrow(() => assertContract("workspace-domain-v1", resource));
  assert.throws(
    () => assertContract("workspace-domain-v1", { ...resource, absolute_path: "/private/file" }),
    /Invalid workspace-domain-v1 contract/,
  );
});

test("validates the actual public source, candidate, evidence, and knowledge DTO shapes", () => {
  const source = {
    schema_version: 1,
    source_id: "src_abcdefghijklmnopqrstuvwxyz",
    source_kind: "email",
    version: 1,
    current_source_version_id: "sv_abcdefghijklmnopqrstuvwxyz",
    lifecycle_state: "active",
    sensitivity: "normal",
    created_at: TIMESTAMP,
    updated_at: TIMESTAMP,
  };
  const sourceVersion = {
    schema_version: 1,
    source_version_id: "sv_abcdefghijklmnopqrstuvwxyz",
    source_id: source.source_id,
    version_no: 1,
    canonical_hash: HASH,
    canonicalization_version: 1,
    content_resource_id: ID,
    verification_state: "verified",
    availability: "available",
    captured_at: TIMESTAMP,
    created_at: TIMESTAMP,
  };
  const evidence = {
    schema_version: 1,
    evidence_id: "ev_abcdefghijklmnopqrstuvwxyz",
    source_id: source.source_id,
    source_version_id: sourceVersion.source_version_id,
    resource_id: ID,
    locator_type: "text_range",
    locator_json: {
      locator_schema_version: 1,
      resource_id: ID,
      coordinate_space: "unicode_code_point",
      start: 0,
      end: 5,
      excerpt_hash: HASH,
    },
    source_hash: HASH,
    sensitivity: "normal",
    availability: "available",
    derivation_json: {},
    created_at: TIMESTAMP,
  };
  const candidate = {
    schema_version: 1,
    candidate_id: "kc_abcdefghijklmnopqrstuvwxyz",
    candidate_batch_id: "kb_abcdefghijklmnopqrstuvwxyz",
    fingerprint: HASH,
    version: 1,
    run_id: "daily-20260831",
    pipeline: "daily",
    operation: "create_entry",
    target_entry_id: null,
    expected_revision: null,
    proposal_schema_version: 1,
    proposal: { title: "A proposal" },
    evaluation_schema_version: 1,
    policy_version: "knowledge-policy-v1",
    evaluation: null,
    extractor_id: null,
    extractor_version: null,
    fact_schema_version: null,
    renderer_id: null,
    renderer_version: null,
    retrieval_trace_id: "rt_abcdefghijklmnopqrstuvwxyz",
    status: "pending_review",
    reason_codes: ["AUTO_APPLY_DISABLED"],
    sensitivity: "normal",
    evidence_ids: [evidence.evidence_id],
    decided_by: null,
    decided_at: null,
    decision_reason: null,
    created_at: TIMESTAMP,
    updated_at: TIMESTAMP,
  };
  const revision = {
    schema_version: 1,
    revision_id: "kr_abcdefghijklmnopqrstuvwxyz",
    entry_id: "kn_abcdefghijklmnopqrstuvwxyz",
    revision_no: 1,
    content_hash: HASH,
    title: "A knowledge entry",
    claim: "A bounded claim",
    context: "A bounded context",
    implications: [],
    facts: {},
    created_by: "local_user",
    created_at: TIMESTAMP,
  };
  const entry = {
    schema_version: 1,
    entry_id: "kn_abcdefghijklmnopqrstuvwxyz",
    version: 1,
    kind: "decision",
    identity_key: null,
    sensitivity: "normal",
    status: "active",
    current_revision_id: revision.revision_id,
    current_revision: revision,
    created_at: TIMESTAMP,
    updated_at: TIMESTAMP,
  };

  for (const [name, value] of [
    ["source", source],
    ["source version", sourceVersion],
    ["evidence", evidence],
    ["candidate", candidate],
    ["knowledge entry", entry],
    ["knowledge revision", revision],
  ]) {
    assert.doesNotThrow(() => assertContract("workspace-domain-v1", value), name);
  }
  assert.throws(
    () => assertContract("workspace-domain-v1", { ...entry, knowledge_id: entry.entry_id }),
    /Invalid workspace-domain-v1 contract/,
  );
});

test("validates candidate proposals, evaluations, and durable jobs", () => {
  assert.equal(contractVersion("workspace-delivery-v1"), "1.0");
  assert.equal(contractVersion("workspace-retrieval-v1"), "1.0");
  assert.equal(contractVersion("retrieval-trace-v1"), "1.0");
  assert.equal(contractVersion("workspace-projection-v1"), "1.0");
  assert.equal(contractVersion("auto-apply-shadow-v1"), "1.0");
  assert.doesNotThrow(() => assertContract("workspace-delivery-v1", {
    schema_version: 1,
    delivery_id: "op_abcdefghijklmnopqrstuvwxyz",
    run_id: "daily-20260831",
    pipeline: "daily",
    snapshot_hash: HASH,
    analysis_hash: HASH,
    status: "registered",
    pipeline_status: "registered",
    markdown: { status: "skipped" },
    action_items: { status: "pending" },
    feishu: { status: "pending" },
    direct_report: { status: "pending" },
  }));

  assert.doesNotThrow(() => {
    assertContract("knowledge-candidate-proposal-batch-v1", {
      schema_version: 1,
      run_id: "daily-20260831",
      pipeline: "daily",
      retrieval_trace_id: "rt_abcdefghijklmnopqrstuvwxyz",
      proposals: [{
        operation: "update_fact",
        target_entry_id: "kn_abcdefghijklmnopqrstuvwxyz",
        expected_revision: "kr_abcdefghijklmnopqrstuvwxyz",
        kind: "fact",
        title: "Contract end date",
        claim: "The contract ends on 2026-12-31.",
        context: "Current contract",
        implications: ["Renewal planning is required before the end date."],
        valid_from: "2026-08-28",
        valid_until: null,
        evidence_ids: ["ev_abcdefghijklmnopqrstuvwxyz"],
        entities: ["entity_contract"],
        patch: {
          fact_path: "facts.contract_end_date",
          old_value_hash: HASH,
          new_value: { type: "date", value: "2026-12-31" },
          scope_hash: HASH,
        },
        model_assessment: {
          explicitness: "high",
          evidence_strength: "direct",
          novelty: "update",
        },
      }],
    });
  });

  assert.doesNotThrow(() => {
    assertContract("candidate-evaluation-v1", {
      evaluation_schema_version: 1,
      policy_version: "knowledge-policy-v1",
      candidate_id: "kc_abcdefghijklmnopqrstuvwxyz",
      checks: [{ code: "SOURCE_VERSION_FIXED", result: "pass" }],
      computed: {
        evidence_strength: "direct",
        novelty: "update",
        sensitivity: "normal",
      },
      disposition: "pending_review",
      auto_apply_eligible: false,
      reason_codes: ["AUTO_APPLY_SHADOW"],
    });
  });

  assert.doesNotThrow(() => {
    assertContract("workspace-job-v1", {
      schema_version: 1,
      job_id: "job_abcdefghijklmnopqrstuvwxyz",
      kind: "candidate_evaluation",
      status: "pending",
      outcome: null,
      aggregate_type: "candidate_batch",
      aggregate_id: "kc_abcdefghijklmnopqrstuvwxyz",
      payload_hash: HASH,
      payload: { candidate_id: "kc_abcdefghijklmnopqrstuvwxyz" },
      attempt: 0,
      max_attempts: 3,
      created_at: TIMESTAMP,
      updated_at: TIMESTAMP,
    });
  });
  assert.doesNotThrow(() => assertContract("workspace-job-v1", {
    schema_version: 1,
    job_id: "job_abcdefghijklmnopqrstuvwxyz",
    kind: "projection",
    status: "pending",
    outcome: null,
    aggregate_type: "projection",
    aggregate_id: "px_abcdefghijklmnopqrstuvwxyz",
    payload_hash: HASH,
    payload: { projection_id: "px_abcdefghijklmnopqrstuvwxyz", revision_id: "kr_abcdefghijklmnopqrstuvwxyz" },
    attempt: 0,
    max_attempts: 3,
    created_at: TIMESTAMP,
    updated_at: TIMESTAMP,
  }));

  assert.doesNotThrow(() => assertContract("workspace-retrieval-v1", {
    schema_version: 1,
    retrieval_trace_id: "rt_abcdefghijklmnopqrstuvwxyz",
    query_hash: HASH,
    query_class: "agent_context",
    filters: { status: "active", sensitivity: "normal" },
    index_versions: {
      knowledge: { schema_version: 1, content_policy_version: 1 },
      evidence: { schema_version: 1, content_policy_version: 1 },
    },
    candidate_order: ["kn_abcdefghijklmnopqrstuvwxyz"],
    truncation_reason: null,
    source_high_water: 4,
    indexed_high_water: 4,
    degraded_reason: null,
    fallback_type: null,
    authoritative: true,
    sensitivity_policy: "default_metadata_only",
    created_at: TIMESTAMP,
  }));
  assert.throws(() => assertContract("workspace-retrieval-v1", {
    schema_version: 1,
    retrieval_trace_id: "rt_abcdefghijklmnopqrstuvwxyz",
    query_hash: HASH,
    query_class: "agent_context",
    filters: {},
    index_versions: {},
    candidate_order: [],
    truncation_reason: null,
    source_high_water: 0,
    indexed_high_water: 0,
    degraded_reason: null,
    fallback_type: null,
    authoritative: true,
    sensitivity_policy: "default_metadata_only",
    created_at: TIMESTAMP,
    query: "must never be persisted",
  }), /Invalid workspace-retrieval-v1 contract/);

  assert.doesNotThrow(() => assertContract("workspace-projection-v1", {
    schema_version: 1,
    projection_id: "px_abcdefghijklmnopqrstuvwxyz",
    instance_id: "local",
    entry_id: "kn_abcdefghijklmnopqrstuvwxyz",
    revision_id: "kr_abcdefghijklmnopqrstuvwxyz",
    relative_path: ".zymail-knowledge/entries/kn_abcdefghijklmnopqrstuvwxyz.md",
    status: "synced",
    version: 1,
    base_hash: HASH,
    last_projected_hash: HASH,
    semantic_hash: HASH,
    sensitivity: "normal",
    external_state: "unchanged",
    conflict_count: 0,
    created_at: TIMESTAMP,
    updated_at: TIMESTAMP,
  }));
  assert.doesNotThrow(() => assertContract("auto-apply-shadow-v1", {
    schema_version: 1,
    shadow_run_id: "sh_abcdefghijklmnopqrstuvwxyz",
    candidate_id: "kc_abcdefghijklmnopqrstuvwxyz",
    shadow_eligible: true,
    would_apply: true,
    reason_codes: [],
    fact_path: "facts.contract_end_date",
    old_value_hash: HASH,
    new_value_hash: HASH,
    scope_hash: HASH,
    registry_version: 1,
    extractor_id: "date.extractor",
    extractor_version: "1",
    renderer_id: "date.renderer",
    renderer_version: "1",
    render_hash: HASH,
    retrieval_authoritative: true,
    created_at: TIMESTAMP,
  }));
});

test("validates the per-capability switch and rollback contract", () => {
  assert.equal(contractVersion("workspace-capability-v1"), "1.0");
  const common = {
    schema_version: 1,
    operation: "switch",
    capability: "projection_obsidian",
    instance_id: "local",
    previous_state: "disabled",
    state: "shadow",
    gate_id: "gate_abcdefghijklmnopqrstuvwxyz",
    transition_id: "cst_abcdefghijklmnopqrstuvwxyz",
    idempotent: false,
  };
  assert.doesNotThrow(() => assertContract("workspace-capability-v1", common));
  assert.doesNotThrow(() => assertContract("workspace-capability-v1", {
    ...common,
    operation: "rollback",
    previous_state: "shadow",
    state: "disabled",
    gate_id: null,
    transition_id: null,
    cancelled_jobs: 2,
    backup_overwrite: false,
    reason_code: "ROLLBACK",
  }));
  assert.throws(
    () => assertContract("workspace-capability-v1", { ...common, gate_id: "/private/gate" }),
    /Invalid workspace-capability-v1 contract/,
  );
});
