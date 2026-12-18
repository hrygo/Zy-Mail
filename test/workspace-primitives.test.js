import assert from "node:assert/strict";
import test from "node:test";

import { WorkspaceError } from "../src/workspace/errors.js";
import {
  assertPublicId,
  newPublicId,
} from "../src/workspace/ids.js";
import {
  canonicalJson,
  hashCanonical,
  hashExcerpt,
  stableStringify,
} from "../src/workspace/canonical.js";

test("creates opaque prefixed public ids without filesystem or timestamp material", () => {
  const id = newPublicId("rs", () => Buffer.alloc(16, 0));

  assert.match(id, /^rs_[a-z2-7]{26}$/);
  assert.doesNotThrow(() => assertPublicId(id, "rs"));
  assert.throws(() => assertPublicId("rs_ABC", "rs"), /Invalid public id/);
  assert.throws(() => assertPublicId("kn_abcdefghijklmnopqrstuvwxyz", "rs"), /Invalid public id/);
});

test("canonical JSON sorts object keys but preserves array order", () => {
  assert.equal(
    canonicalJson({ z: 1, nested: { b: 2, a: 3 }, items: ["b", "a"] }),
    '{"items":["b","a"],"nested":{"a":3,"b":2},"z":1}',
  );
  assert.equal(
    stableStringify({ b: 2, a: 1 }),
    '{"a":1,"b":2}',
  );
  assert.equal(
    hashCanonical("resource", 1, { b: 2, a: 1 }),
    hashCanonical("resource", 1, { a: 1, b: 2 }),
  );
  assert.notEqual(
    hashCanonical("resource", 1, { a: 1 }),
    hashCanonical("source", 1, { a: 1 }),
  );
  assert.match(hashExcerpt("hello world", 0, 5), /^sha256:[a-f0-9]{64}$/);
});

test("workspace errors serialize as flat public errors without local paths", () => {
  const error = new WorkspaceError("RESOURCE_NOT_FOUND", "Resource is not available", {
    retryable: false,
    details: { resource_id: "rs_abcdefghijklmnopqrstuvwxyz" },
    cause: new Error("/Users/example-user/.zymail/private-secret"),
  });

  assert.deepEqual(error.toPublic("req_abcdefghijklmnopqrstuvwxyz"), {
    code: "RESOURCE_NOT_FOUND",
    message: "Resource is not available",
    details: { resource_id: "rs_abcdefghijklmnopqrstuvwxyz" },
    request_id: "req_abcdefghijklmnopqrstuvwxyz",
    retryable: false,
  });
  assert.doesNotMatch(JSON.stringify(error.toPublic("req_abcdefghijklmnopqrstuvwxyz")), /private-secret|Users/);
});

// The capability-flag probe (`getWorkspaceCapabilities`) was part of the
// retired auto-apply/projection gate machinery and is gone with epoch 2.
// Feature availability now comes from the schema epoch itself: a library the
// runtime cannot read reports MIGRATION_REQUIRED instead of a "disabled" flag.
