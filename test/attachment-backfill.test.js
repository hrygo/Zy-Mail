import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { assertMessageIdentity } from "../src/services/attachment-backfill.js";
import { buildEmailRowsQuery, resolveFolderIds, isDirectInvocation } from "../scripts/pipeline/backfill-attachment-metadata.js";

describe("attachment metadata backfill safety", () => {
  it("rejects a remote message whose message-id does not match the local row", () => {
    assert.throws(
      () => assertMessageIdentity(
        { message_id: "<local@example.test>" },
        { messageId: "<different@example.test>" },
      ),
      /message identity mismatch/,
    );
  });

  it("allows synthetic local IDs and missing remote IDs", () => {
    assert.doesNotThrow(() => assertMessageIdentity(
      { message_id: "synthetic-subject" },
      { messageId: "<remote@example.test>" },
    ));
    assert.doesNotThrow(() => assertMessageIdentity(
      { message_id: "<local@example.test>" },
      { messageId: null },
    ));
  });

  it("includes legacy attachment rows even when the email flag is stale", () => {
    const { sql } = buildEmailRowsQuery({
      id: null,
      direction: "both",
      since: null,
      until: null,
      limit: null,
    });
    assert.match(sql, /\(e\.has_attachment = 1 OR a\.id IS NOT NULL\)/);
    assert.match(sql, /COUNT\(a\.id\) AS attachment_count/);
  });

  it("filters date windows after normalizing mixed UTC/CST timestamps", () => {
    const { sql, params } = buildEmailRowsQuery({
      id: null,
      direction: "both",
      since: "2026-06-12",
      until: "2026-06-12",
      limit: null,
    });
    assert.match(sql, /date\(e\.date, '\+8 hours'\) >= \?/);
    assert.match(sql, /date\(e\.date, '\+8 hours'\) <= \?/);
    assert.deepEqual(params, ["2026-06-12", "2026-06-12"]);
  });

  it("resolves missing IDs across every visible inbound folder plus Sent", () => {
    assert.deepEqual(
      resolveFolderIds([{ id: 1 }, { id: 3 }, { id: 4971449 }, { id: "4" }], true, true),
      [1, 4971449, 4, 3],
    );
    assert.deepEqual(resolveFolderIds([{ id: 1 }, { id: 3 }], false, true), [3]);
  });

  it("detects direct CLI invocation through a file URL", () => {
    const scriptPath = "/tmp/backfill attachment-metadata.js";
    assert.equal(isDirectInvocation(pathToFileURL(scriptPath).href, scriptPath), true);
    assert.equal(isDirectInvocation(pathToFileURL("/tmp/other.js").href, scriptPath), false);
  });
});
