import test from "node:test";
import assert from "node:assert/strict";

import {
  normalizeOrgEmailSuffix,
  normalizeOrgWebmailUrl,
  orgMailDefaultsDefineMap,
  readOrgMailDefaultsFromEnv,
} from "../webui/org-defaults.mjs";

test("org mail defaults are absent for a public source build", () => {
  assert.equal(readOrgMailDefaultsFromEnv({}), null);
  assert.deepEqual(orgMailDefaultsDefineMap(null), {
    __ZYMAIL_ORG_WEBMAIL_URL__: JSON.stringify(""),
    __ZYMAIL_ORG_EMAIL_SUFFIX__: JSON.stringify(""),
  });
});

test("org mail defaults normalize the fixed server URL and email suffix", () => {
  const defaults = readOrgMailDefaultsFromEnv({
    ZYMAIL_DEFAULT_WEBMAIL_URL: " https://mail.corp.example ",
    ZYMAIL_DEFAULT_EMAIL_SUFFIX: " @Corp.Example ",
  });
  assert.deepEqual(defaults, {
    webmailUrl: "https://mail.corp.example/",
    emailSuffix: "corp.example",
  });
  assert.deepEqual(orgMailDefaultsDefineMap(defaults), {
    __ZYMAIL_ORG_WEBMAIL_URL__: JSON.stringify("https://mail.corp.example/"),
    __ZYMAIL_ORG_EMAIL_SUFFIX__: JSON.stringify("corp.example"),
  });
});

test("a half-configured org build fails fast instead of silently dropping a built-in", () => {
  assert.throws(
    () => readOrgMailDefaultsFromEnv({ ZYMAIL_DEFAULT_WEBMAIL_URL: "https://mail.corp.example/" }),
    /Incomplete organization mail defaults/,
  );
  assert.throws(
    () => readOrgMailDefaultsFromEnv({ ZYMAIL_DEFAULT_EMAIL_SUFFIX: "corp.example" }),
    /Incomplete organization mail defaults/,
  );
});

test("org mail defaults reject unsafe server URLs and malformed suffixes", () => {
  for (const url of [
    "http://mail.corp.example/",
    "https://user:pass@mail.corp.example/",
    "https://mail.corp.example/?next=1",
    "https://mail.corp.example/#fragment",
    "not a url",
  ]) {
    assert.throws(() => normalizeOrgWebmailUrl(url));
  }
  for (const suffix of ["corp", "corp example", "@", ".corp.example", "corp..example"]) {
    assert.throws(() => normalizeOrgEmailSuffix(suffix));
  }
  assert.equal(normalizeOrgEmailSuffix("@Corp.Example"), "corp.example");
});
