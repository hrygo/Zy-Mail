import assert from "node:assert/strict";
import test from "node:test";

import {
  derivedRequestId,
  prepareDraft,
} from "../src/services/draft-preparation.js";
import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { resolveContactQuery } from "../src/services/contact-directory.js";
import { upsertContactBinding } from "../src/services/contact-bindings.js";

function fakeImporter() {
  const calls = [];
  const byRequestId = new Map();
  return {
    calls,
    importAttachment: async (input) => {
      calls.push(input);
      // The real service is idempotent on request_id: a replay hands back the
      // original resource instead of importing the bytes again. Keying on it
      // here is what makes the retry assertion mean anything. A fake that
      // minted a fresh id per call would fail a correct caller for the wrong
      // reason -- and would pass a caller that re-imported on every retry.
      const seen = byRequestId.get(input.requestId);
      if (seen) return { ...seen, replayed: true };
      const resource = {
        resource_id: `rs_${byRequestId.size + 1}`,
        filename: input.path.split("/").pop(),
        size: 10,
        content_hash: `sha256:${"a".repeat(64)}`,
        replayed: false,
      };
      byRequestId.set(input.requestId, resource);
      return resource;
    },
  };
}

function fakeDraftService() {
  const calls = [];
  return {
    calls,
    createDraft: async (input) => {
      calls.push(input);
      return { draft_id: "dr_test", request_id: input.request_id, attachments: input.attachments };
    },
  };
}

const uniqueRecipient = () => ({
  resolution_status: "bound",
  default_contact: { name: "示例联系人", email: "contact@example.invalid" },
  ambiguous: false,
  contacts: [{ name: "示例联系人", email: "contact@example.invalid" }],
});

const ambiguousRecipient = () => ({
  resolution_status: "ambiguous",
  default_contact: null,
  ambiguous: true,
  contacts: [
    { name: "示例联系人", email: "a@example.invalid" },
    { name: "示例联系人", email: "b@example.invalid" },
  ],
});

test("a duplicate name stops preparation before anything durable happens", async () => {
  const importer = fakeImporter();
  const drafts = fakeDraftService();
  const result = await prepareDraft({
    request: {
      request_id: "req_parent_one",
      actor: "agent:daily",
      to: ["示例联系人"],
      subject: "评审结论",
      attachments: ["/tmp/plan.pdf"],
    },
    createDraft: drafts.createDraft,
    importAttachment: importer.importAttachment,
    resolveRecipient: ambiguousRecipient,
  });

  assert.equal(result.status, "needs_recipient");
  assert.equal(result.reason, "recipient_ambiguous");
  assert.equal(result.draft, null);
  // The point of refusing early: no file was imported and no draft exists, so
  // the retry after the user answers is a clean first attempt rather than a
  // reconciliation of a half-finished one.
  assert.deepEqual(importer.calls, []);
  assert.deepEqual(drafts.calls, []);
  assert.equal(result.pending.length, 1);
  assert.equal(result.pending[0].name, "示例联系人");
  assert.equal(result.pending[0].candidates.length, 2);
  // The evidence is what lets the user actually choose.
  assert.equal(result.pending[0].candidates[1].email, "b@example.invalid");
});

test("preparation prepares and stops: it never approves and never sends", async () => {
  const importer = fakeImporter();
  const drafts = fakeDraftService();
  const result = await prepareDraft({
    request: {
      request_id: "req_parent_two",
      actor: "agent:daily",
      to: ["示例联系人"],
      subject: "评审结论",
    },
    createDraft: drafts.createDraft,
    importAttachment: importer.importAttachment,
    resolveRecipient: uniqueRecipient,
  });
  assert.equal(result.status, "prepared");
  assert.equal(result.approved, false);
  assert.equal(result.sent, false);
  assert.equal(drafts.calls.length, 1);
  assert.deepEqual(drafts.calls[0].to, ["contact@example.invalid"]);
});

test("a bound recipient prepares against the real resolver, not a hand-written double", async () => {
  // The doubles above are the reason this shipped broken. They were written in
  // the inner `resolveContact` vocabulary (`status`, `contact`) while the only
  // real caller injects `resolveContactQuery`, which renames those to
  // `resolution_status` and `default_contact`. Reading the inner names found
  // nothing on either field, so every recipient was reported unresolvable and
  // `zymail_prepare_draft` could not create a draft for a person who was bound
  // and present in the database — which is what made the MCP lane's send case
  // score 0/40 on both arms.
  //
  // This drives the same injection `runtime.js` performs, against a real
  // database, so the contract under test is the one that ships.
  const db = createDatabase(":memory:");
  initSchema(db);
  upsertContactBinding(db, { displayName: "示例联系人", email: "contact@example.test" });
  try {
    const importer = fakeImporter();
    const drafts = fakeDraftService();
    const result = await prepareDraft({
      request: {
        request_id: "req_real_resolver",
        actor: "agent:daily",
        to: ["示例联系人"],
        subject: "评审结论",
      },
      createDraft: drafts.createDraft,
      importAttachment: importer.importAttachment,
      resolveRecipient: ({ name }) => resolveContactQuery({ db, query: name }),
    });
    assert.equal(result.status, "prepared",
      "a bound recipient must resolve; refusing here is what zeroed the MCP send case");
    assert.deepEqual(drafts.calls[0].to, ["contact@example.test"]);
  } finally {
    db.close();
  }
});

test("an explicit address prepares without asking the user to choose", async () => {
  // The other shape the agent actually tried. It reaches `resolveContact` as
  // `explicit`, which is not ambiguous and carries its own contact, so it must
  // not land in `pending` either.
  const db = createDatabase(":memory:");
  initSchema(db);
  try {
    const drafts = fakeDraftService();
    const result = await prepareDraft({
      request: {
        request_id: "req_explicit_recipient",
        actor: "agent:daily",
        to: ["someone@example.test"],
        subject: "评审结论",
      },
      createDraft: drafts.createDraft,
      importAttachment: fakeImporter().importAttachment,
      resolveRecipient: ({ name }) => resolveContactQuery({ db, query: name }),
    });
    assert.equal(result.status, "prepared");
    assert.deepEqual(drafts.calls[0].to, ["someone@example.test"]);
  } finally {
    db.close();
  }
});

test("child request ids are a function of the parent and the file", () => {
  // Determinism is the whole recovery story: the same preparation must produce
  // the same ids so the services below answer with a replay instead of a
  // second import.
  assert.equal(
    derivedRequestId("req_parent", "attachment", "/tmp/a.pdf"),
    derivedRequestId("req_parent", "attachment", "/tmp/a.pdf"),
  );
  assert.notEqual(
    derivedRequestId("req_parent", "attachment", "/tmp/a.pdf"),
    derivedRequestId("req_parent", "attachment", "/tmp/b.pdf"),
  );
  assert.notEqual(
    derivedRequestId("req_parent", "attachment", "/tmp/a.pdf"),
    derivedRequestId("req_other", "attachment", "/tmp/a.pdf"),
  );
  // The draft service requires req_ plus 8 to 128 word characters.
  assert.match(derivedRequestId("req_parent", "attachment", "/tmp/a.pdf"), /^req_[a-f0-9]{40}$/u);
});

test("an interrupted preparation replays instead of importing twice", async () => {
  const importer = fakeImporter();
  const drafts = fakeDraftService();
  const request = {
    request_id: "req_parent_three",
    actor: "agent:daily",
    to: ["示例联系人"],
    subject: "评审结论",
    attachments: ["/tmp/plan.pdf"],
  };
  const first = await prepareDraft({
    request,
    createDraft: drafts.createDraft,
    importAttachment: importer.importAttachment,
    resolveRecipient: uniqueRecipient,
  });
  const second = await prepareDraft({
    request,
    createDraft: drafts.createDraft,
    importAttachment: importer.importAttachment,
    resolveRecipient: uniqueRecipient,
  });

  // Same ids both times, which is what makes the underlying services replay.
  assert.equal(importer.calls[0].requestId, importer.calls[1].requestId);
  assert.equal(first.attachments[0].reference, second.attachments[0].reference);
  assert.equal(first.attachments[0].replayed, false);
  assert.equal(second.attachments[0].replayed, true);
  assert.equal(drafts.calls[0].request_id, drafts.calls[1].request_id);
});

test("a reference the draft already understands is passed through, not imported", async () => {
  const importer = fakeImporter();
  const drafts = fakeDraftService();
  const result = await prepareDraft({
    request: {
      request_id: "req_parent_four",
      actor: "agent:daily",
      to: ["contact@example.invalid"],
      subject: "评审结论",
      attachments: ["rs_already", "email_attachment:42"],
    },
    createDraft: drafts.createDraft,
    importAttachment: importer.importAttachment,
    resolveRecipient: uniqueRecipient,
  });
  assert.deepEqual(importer.calls, []);
  assert.deepEqual(drafts.calls[0].attachments, ["rs_already", "email_attachment:42"]);
  assert.deepEqual(result.attachments.map((item) => item.source), ["already_registered", "already_registered"]);
});

test("preparation refuses to run without the keys that make it safe", async () => {
  const base = {
    createDraft: fakeDraftService().createDraft,
    importAttachment: fakeImporter().importAttachment,
    resolveRecipient: uniqueRecipient,
  };
  // Without a request id there is no way to recognise a retry, and a retry
  // that duplicates an import is the failure this exists to prevent.
  await assert.rejects(
    prepareDraft({ ...base, request: { to: ["示例联系人"] } }),
    /request_id is required/u,
  );
  // Without a resolver it would have to pick an address itself.
  await assert.rejects(
    prepareDraft({
      request: { request_id: "req_parent_five", to: ["示例联系人"] },
      createDraft: base.createDraft,
      importAttachment: base.importAttachment,
    }),
    /will not choose an address/u,
  );
  await assert.rejects(
    prepareDraft({
      request: { request_id: "req_parent_six", to: ["示例联系人"] },
      importAttachment: base.importAttachment,
      resolveRecipient: uniqueRecipient,
    }),
    /draft creation service is required/u,
  );
});
