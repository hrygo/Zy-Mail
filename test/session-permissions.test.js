import assert from "node:assert/strict";
import { chmodSync, mkdirSync, statSync } from "node:fs";
import test from "node:test";
import { paths } from "../src/paths.js";
import { saveSession } from "../src/auth/browser-session.js";

test("saveSession restricts its directory and file to the current user", () => {
  // Given an existing data directory with permissive permissions.
  mkdirSync(paths.data, { recursive: true });
  chmodSync(paths.data, 0o755);

  // When browser authentication persists a session.
  saveSession({ sid: "secret-sid", cookieString: "secret-cookie", auth: null });

  // Then the directory and credential-bearing file are owner-only where the
  // platform exposes POSIX permission bits. Windows ACLs do not map to these
  // mode values, but the session file must still have been created.
  if (process.platform !== "win32") {
    assert.equal(statSync(paths.data).mode & 0o777, 0o700);
    assert.equal(statSync(paths.session).mode & 0o777, 0o600);
  }
  assert.equal(statSync(paths.session).isFile(), true);
});
