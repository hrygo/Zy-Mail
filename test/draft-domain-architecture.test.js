import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Self-isolation before any src/ module is dynamically imported (src/paths.js
// reads ZYMAIL_HOME at import time).
const sandbox = mkdtempSync(join(tmpdir(), "zymail-draft-arch-"));
mkdirSync(join(sandbox, "home"), { recursive: true });
mkdirSync(join(sandbox, "xdg"), { recursive: true });
process.env.HOME = join(sandbox, "home");
process.env.ZYMAIL_HOME = join(sandbox, "home", ".zymail");
process.env.XDG_DATA_HOME = join(sandbox, "xdg");
test.after(() => rmSync(sandbox, { recursive: true, force: true }));

const PURITY_ALLOWED = new Set(["crypto", "url", "util", "buffer", "path", "assert", "querystring", "string_decoder", "punycode"]);
const DOMAIN_FILES = [
  "approval-state-machine.js",
  "attachment-reference.js",
  "compose-intent.js",
  "policy-binding.js",
  "recipient-policy-rules.js",
  "reference-quote.js",
  "reply-merge.js",
  "thread-subject.js",
];
const APPLICATION_FILES = [
  "compose-intent-use-case.js",
  "draft-approval-use-case.js",
  "draft-delivery-use-case.js",
  "draft-preparation.js",
  "draft-preview-warnings.js",
  "draft-service-use-case.js",
  "human-compose-use-case.js",
  "human-compose-send-use-case.js",
];
const LEGACY_FACADES = [
  ["src/services/mail-draft-approval.js", ["createMailDraftApprovalService"]],
  ["src/services/mail-draft-service.js", ["createMailDraftService", "normalizeDraftRecipientEntries"]],
  ["src/services/mail-draft-delivery.js", ["createMailDraftDeliveryService", "deliveryWarnings"]],
  ["src/services/mail-draft-attachments.js", ["stageManagedDraftAttachments", "cleanupManagedDraftAttachmentStage"]],
  ["src/services/mail-draft-preview-warnings.js", ["draftPreviewWarnings"]],
  ["src/services/human-compose-service.js", ["createHumanComposeService"]],
  ["src/services/human-compose-send-service.js", ["createHumanComposeSendService"]],
  ["src/services/human-compose-intent.js", ["buildHumanComposeIntent", "normalizeHumanComposeMode", "normalizeReplyScope"]],
  ["src/services/draft-preparation.js", ["prepareDraft", "derivedRequestId"]],
  ["src/services/human-compose-html.js", ["sanitizeHumanComposeHtml"]],
];

function readSource(relativePath) {
  return readFileSync(join(ROOT, relativePath), "utf8");
}

function importSpecifiers(source) {
  // Strip comments first: prose like `from "this draft"` must not look like an import.
  const code = source.replace(/\/\*[\s\S]*?\*\//gu, "").split("\n").map((line) => line.replace(/^\s*\/\/.*$/u, "")).join("\n");
  const specifiers = [];
  const pattern = /(?:\bfrom\s+|\bimport\s*\(\s*)["']([^"']+)["']/gu;
  for (const match of code.matchAll(pattern)) specifiers.push(match[1]);
  return specifiers;
}

function resolveRelative(fromFile, specifier) {
  return resolve(ROOT, dirname(fromFile), specifier);
}

test("draft domain rules, application use cases and adapter seams exist", () => {
  for (const name of DOMAIN_FILES) assert.ok(existsSync(join(ROOT, "src/domain/draft", name)), `missing domain/draft/${name}`);
  for (const name of APPLICATION_FILES) assert.ok(existsSync(join(ROOT, "src/application/draft", name)), `missing application/draft/${name}`);
  assert.ok(existsSync(join(ROOT, "src/infrastructure/draft/draft-attachment-stage.js")));
  assert.ok(existsSync(join(ROOT, "src/infrastructure/draft/html-sanitizer.js")));
  assert.ok(existsSync(join(ROOT, "src/application/draft/approve-draft.js")));
});

test("src/domain/draft/** imports only domain code and pure Node built-ins", () => {
  const domainRoot = join(ROOT, "src", "domain") + sep;
  for (const name of DOMAIN_FILES) {
    const file = `src/domain/draft/${name}`;
    for (const specifier of importSpecifiers(readSource(file))) {
      if (specifier.startsWith(".")) {
        const target = resolveRelative(file, specifier);
        assert.ok(target.startsWith(domainRoot), `${file} must stay inside src/domain: ${specifier}`);
        continue;
      }
      const bare = specifier.startsWith("node:") ? specifier.slice(5) : specifier;
      assert.ok(PURITY_ALLOWED.has(bare), `${file} must not import ${specifier}`);
    }
  }
});

test("src/application/draft/** imports only domain/application and pure Node built-ins", () => {
  const allowedRoots = [join(ROOT, "src", "domain") + sep, join(ROOT, "src", "application") + sep];
  for (const name of [...APPLICATION_FILES, "approve-draft.js", "draft-request-validation.js"]) {
    const file = `src/application/draft/${name}`;
    for (const specifier of importSpecifiers(readSource(file))) {
      if (specifier.startsWith(".")) {
        const target = resolveRelative(file, specifier);
        assert.ok(allowedRoots.some((root) => target.startsWith(root)), `${file} escaped the application layer: ${specifier}`);
        continue;
      }
      const bare = specifier.startsWith("node:") ? specifier.slice(5) : specifier;
      assert.ok(PURITY_ALLOWED.has(bare), `${file} must not import ${specifier}`);
    }
  }
});

test("legacy draft entry points stay thin compatibility facades", async () => {
  for (const [file, expected] of LEGACY_FACADES) {
    const source = readSource(file);
    assert.ok(source.length < 6000, `${file} should be a thin facade, got ${source.length} bytes`);
    for (const symbol of expected) assert.match(source, new RegExp(`\\b${symbol}\\b`), `${file} lost ${symbol}`);
  }
  for (const [file, expected] of LEGACY_FACADES) {
    const module = await import(new URL(`../${file}`, import.meta.url));
    for (const symbol of expected) assert.equal(typeof module[symbol], "function", `${file} must export ${symbol}`);
  }
});

test("approval state machine is a pure, total predicate over the persisted statuses", async () => {
  const machine = await import("../src/domain/draft/approval-state-machine.js");
  assert.deepEqual([...machine.DRAFT_APPROVAL_STATUSES].sort(), [
    "awaiting_confirmation", "cancelled", "draft", "failed", "sending", "sent", "sent_unverified",
  ]);
  assert.doesNotThrow(() => machine.assertPreviewableState({ status: "draft" }));
  assert.doesNotThrow(() => machine.assertPreviewableState({ status: "failed" }));
  assert.throws(() => machine.assertPreviewableState({ status: "sent" }), { code: "DRAFT_NOT_PREVIEWABLE" });
  assert.throws(() => machine.assertPreviewableState({ status: "sending" }), { code: "DRAFT_NOT_PREVIEWABLE" });
  assert.doesNotThrow(() => machine.assertPreviewableState({
    status: "awaiting_confirmation", currentRevisionId: "rev_1", approvedRevisionId: "rev_1", approvalExpiresAt: "2030-01-01T00:00:00.000Z",
  }));
  assert.throws(() => machine.assertPreviewableState({
    status: "awaiting_confirmation", currentRevisionId: "rev_2", approvedRevisionId: "rev_1", approvalExpiresAt: "2030-01-01T00:00:00.000Z",
  }), { code: "DRAFT_APPROVAL_BINDING_INVALID" });
  assert.doesNotThrow(() => machine.assertConfirmableState({ status: "awaiting_confirmation" }));
  assert.throws(() => machine.assertConfirmableState({ status: "draft" }), { code: "DRAFT_APPROVAL_NOT_PENDING" });
  assert.doesNotThrow(() => machine.assertClaimableState({ status: "awaiting_confirmation", approvalConfirmedAt: "2030-01-01T00:00:00.000Z" }));
  assert.throws(() => machine.assertClaimableState({ status: "awaiting_confirmation", approvalConfirmedAt: null }), { code: "DRAFT_CLAIM_NOT_ALLOWED" });
  assert.throws(() => machine.assertClaimableState({
    status: "awaiting_confirmation", approvalConfirmedAt: "2030-01-01T00:00:00.000Z", expectedConfirmedAt: "2030-01-01T00:00:01.000Z",
  }), { code: "DRAFT_CLAIM_NOT_ALLOWED" });
  assert.doesNotThrow(() => machine.assertOutcomeState({ status: "sending", currentRevisionId: "rev_1", outcomeStatus: "sent" }));
  assert.throws(() => machine.assertOutcomeState({ status: "sent", currentRevisionId: "rev_1", outcomeStatus: "sent" }), { code: "DRAFT_OUTCOME_NOT_ALLOWED" });
  assert.doesNotThrow(() => machine.assertOutcomeState({ status: "sent", currentRevisionId: "rev_1", outcomeStatus: "sent", reconciledRevisionId: "rev_1" }));
  assert.throws(() => machine.assertOutcomeState({ status: "sent", currentRevisionId: "rev_2", outcomeStatus: "sent", reconciledRevisionId: "rev_1" }), { code: "DRAFT_OUTCOME_NOT_ALLOWED" });
  const now = Date.parse("2026-01-01T00:00:00.000Z");
  const binding = {
    currentRevisionId: "rev_1", approvedRevisionId: "rev_1", approvedContentHash: "sha256:abc", currentContentHash: "sha256:abc",
    approvalExpiresAt: "2026-01-02T00:00:00.000Z", approvalConfirmedAt: null,
  };
  assert.equal(machine.assertApprovalBinding(binding, now), Date.parse("2026-01-02T00:00:00.000Z"));
  assert.throws(() => machine.assertApprovalBinding({ ...binding, currentContentHash: "sha256:other" }, now), { code: "DRAFT_APPROVAL_BINDING_INVALID" });
  assert.throws(() => machine.assertApprovalBinding({ ...binding, approvalExpiresAt: "2025-01-01T00:00:00.000Z" }, now), { code: "DRAFT_APPROVAL_EXPIRED" });
  assert.throws(() => machine.assertApprovalBinding(binding, now, { confirmed: true }), { code: "DRAFT_CLAIM_NOT_ALLOWED" });
  assert.doesNotThrow(() => machine.assertApprovalBinding({ ...binding, approvalConfirmedAt: "2026-01-01T00:00:00.000Z" }, now, { confirmed: true }));
  assert.throws(() => machine.assertApprovalBinding({ ...binding, approvalConfirmedAt: "2026-01-01T00:00:00.000Z" }, now), { code: "DRAFT_APPROVAL_ALREADY_CONFIRMED" });
});

test("draft policy fingerprint binds revision, content, request digest and force requirement", async () => {
  const { draftPolicyFingerprint } = await import("../src/domain/draft/policy-binding.js");
  const base = { revisionId: "rev_1", contentHash: "sha256:abc", contentDigest: "sha256:def", forceRequired: false };
  assert.equal(draftPolicyFingerprint(base), draftPolicyFingerprint({ ...base }));
  assert.notEqual(draftPolicyFingerprint(base), draftPolicyFingerprint({ ...base, revisionId: "rev_2" }));
  assert.notEqual(draftPolicyFingerprint(base), draftPolicyFingerprint({ ...base, contentHash: "sha256:changed" }));
  assert.notEqual(draftPolicyFingerprint(base), draftPolicyFingerprint({ ...base, contentDigest: "sha256:changed" }));
  assert.notEqual(draftPolicyFingerprint(base), draftPolicyFingerprint({ ...base, forceRequired: true }));
});

test("draft use cases never become approval-grant modules; only the UI root assembles ApproveDraft", async () => {
  const { isApprovalGrantModule } = await import("../scripts/lib/architecture-policy.js");
  for (const name of [...APPLICATION_FILES, "draft-request-validation.js"]) {
    assert.equal(isApprovalGrantModule(`src/application/draft/${name}`), false, name);
  }
  const ui = readSource("src/composition/ui-container.js");
  assert.match(ui, /createApproveDraftUseCase/);
  const headless = readSource("src/composition/headless-container.js");
  assert.doesNotMatch(headless, /createApproveDraftUseCase/);
  assert.match(headless, /APPROVAL_GRANT_USE_CASE_KEYS/);
});

test("attachment reference rule lives in the domain and the operations path re-exports it", async () => {
  const domain = await import("../src/domain/draft/attachment-reference.js");
  const legacy = await import("../src/operations/draft-attachment-reference.js");
  assert.equal(domain.isRegisteredDraftAttachmentReference, legacy.isRegisteredDraftAttachmentReference);
  assert.equal(domain.isRegisteredDraftAttachmentReference("rs_abc"), true);
  assert.equal(domain.isRegisteredDraftAttachmentReference("email_attachment:12"), true);
  assert.equal(domain.isRegisteredDraftAttachmentReference("/tmp/a.pdf"), false);
});