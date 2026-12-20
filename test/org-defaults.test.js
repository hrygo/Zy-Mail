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
    ZYMAIL_DEFAULT_WEBMAIL_URL: " https://mail.example.com ",
    ZYMAIL_DEFAULT_EMAIL_SUFFIX: " @Example.com ",
  });
  assert.deepEqual(defaults, {
    webmailUrl: "https://mail.example.com/",
    emailSuffix: "example.com",
  });
  assert.deepEqual(orgMailDefaultsDefineMap(defaults), {
    __ZYMAIL_ORG_WEBMAIL_URL__: JSON.stringify("https://mail.example.com/"),
    __ZYMAIL_ORG_EMAIL_SUFFIX__: JSON.stringify("example.com"),
  });
});

test("a half-configured org build fails fast instead of silently dropping a built-in", () => {
  assert.throws(
    () => readOrgMailDefaultsFromEnv({ ZYMAIL_DEFAULT_WEBMAIL_URL: "https://mail.example.com/" }),
    /Incomplete organization mail defaults/,
  );
  assert.throws(
    () => readOrgMailDefaultsFromEnv({ ZYMAIL_DEFAULT_EMAIL_SUFFIX: "example.com" }),
    /Incomplete organization mail defaults/,
  );
});

test("org mail defaults reject unsafe server URLs and malformed suffixes", () => {
  for (const url of [
    "http://mail.example.com/",
    "https://user:pass@mail.example.com/",
    "https://mail.example.com/?next=1",
    "https://mail.example.com/#fragment",
    "not a url",
  ]) {
    assert.throws(() => normalizeOrgWebmailUrl(url));
  }
  for (const suffix of ["corp", "corp example", "@", ".example.com", "example..com"]) {
    assert.throws(() => normalizeOrgEmailSuffix(suffix));
  }
  assert.equal(normalizeOrgEmailSuffix("@Example.com"), "example.com");
});