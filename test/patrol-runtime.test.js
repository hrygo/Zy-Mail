import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import test from "node:test";
import { patrolAttachmentPath, scanPatrolMessages } from "../src/services/patrol-runtime.js";

test("patrol attachment paths remain inside the controlled root", () => {
  // Given hostile remote message and attachment names.
  const root = mkdtempSync(join(tmpdir(), "zymail-patrol-path-"));

  // When patrol resolves their local output path.
  const output = patrolAttachmentPath(root, "../../outside-message", "../../../outside.txt");
  const fromRoot = relative(root, output.path);

  // Then both directory and file remain below the controlled root.
  assert.equal(isAbsolute(fromRoot), false);
  assert.equal(fromRoot.startsWith(".."), false);
  assert.equal(output.filename, "outside.txt");
  rmSync(root, { recursive: true, force: true });
});

test("patrol scans beyond the first full page and deduplicates messages", async () => {
  // Given a session that exposes a duplicate across two pages.
  let options;
  const session = {
    async scanInboxPages(received, onPage) {
      options = received;
      await onPage([{ id: "one" }, { id: "two" }]);
      await onPage([{ id: "two" }, { id: "three" }]);
    },
  };

  // When patrol collects recent message summaries.
  const messages = await scanPatrolMessages(session, [1]);

  // Then pagination is not capped at one page and duplicates are removed.
  assert.ok(options.maxPages > 1);
  assert.deepEqual(messages.map((message) => message.id), ["one", "two", "three"]);
});
