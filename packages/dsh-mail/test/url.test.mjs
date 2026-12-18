import test from "node:test";
import assert from "node:assert/strict";

import { validateLoopbackUrl } from "../src/url.mjs";

test("the canonical WebUI URL is accepted", () => {
  assert.deepEqual(validateLoopbackUrl("http://127.0.0.1:12345"), {
    ok: true,
    href: "http://127.0.0.1:12345/",
  });
  assert.deepEqual(validateLoopbackUrl("  http://127.0.0.1:12345/  "), {
    ok: true,
    href: "http://127.0.0.1:12345/",
  });
  assert.equal(validateLoopbackUrl("http://[::1]:12345/").ok, true);
});

test("anything that is not an explicit numeric loopback HTTP root is refused", () => {
  const refused = {
    "": "URL_MISSING",
    "not a url": "URL_INVALID",
    "https://127.0.0.1:12345/": "URL_SCHEME",
    "http://localhost:12345/": "URL_HOST",
    "http://example.com:12345/": "URL_HOST",
    "http://192.0.2.5:12345/": "URL_HOST",
    "http://user:pass@127.0.0.1:12345/": "URL_CREDENTIALS",
    "http://127.0.0.1/": "URL_PORT",
    // The URL parser itself refuses an out-of-range port, so it never reaches
    // the numeric range check.
    "http://127.0.0.1:70000/": "URL_INVALID",
    "http://127.0.0.1:12345/?x=1": "URL_QUERY",
    "http://127.0.0.1:12345/#top": "URL_FRAGMENT",
    "http://127.0.0.1:12345/api/health": "URL_PATH",
  };
  for (const [input, code] of Object.entries(refused)) {
    const result = validateLoopbackUrl(input);
    assert.equal(result.ok, false, `${input} must be refused`);
    assert.equal(result.code, code, `${input} must fail with ${code}`);
  }
});
