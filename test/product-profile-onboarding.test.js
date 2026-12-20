import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

// --- mandatory test isolation -------------------------------------------------
// Set ZYMAIL_HOME (and HOME) to a one-shot temp directory BEFORE any src/
// module is imported. Every import of src/ below is dynamic.
const sandbox = mkdtempSync(join(tmpdir(), "zymail-profile-onboarding-"));
const isolatedHome = join(sandbox, "home");
Object.assign(process.env, {
  HOME: isolatedHome,
  USERPROFILE: isolatedHome,
  ZYMAIL_HOME: isolatedHome,
  COREMAIL_LOCAL_DIR: isolatedHome,
  ZYMAIL_PROFILE_TEST: "0",
  XDG_DATA_HOME: join(sandbox, "share"),
  LOCALAPPDATA: join(sandbox, "local"),
  APPDATA: join(sandbox, "roaming"),
});
after(() => rmSync(sandbox, { recursive: true, force: true }));
process.once("exit", () => {
  try { rmSync(sandbox, { recursive: true, force: true }); } catch { /* best effort */ }
});
// -----------------------------------------------------------------------------

const Fastify = (await import("fastify")).default;
const { paths } = await import("../src/paths.js");
const {
  PRODUCT_PROFILE,
  ProductProfileError,
  PUBLIC_ONBOARDING_PROFILE_ID,
  assertProductProfileAvailable,
  buildPublicOnboardingProfileDocument,
  defaultProductProfileDocument,
  getProductProfileStatus,
  normalizeOnboardingEmail,
  writePublicOnboardingProfile,
} = await import("../src/product-profile.js");
const { coremailBrowserCookieUrl } = await import("../src/auth/session-verification.js");
const { authSessionImportRoutes } = await import("../src/webui/routes/auth-session-import.js");

function profileBytes(profilePath) {
  return readFileSync(profilePath, "utf8");
}

describe("public-default first-install product-profile onboarding", () => {
  it("starts with PROFILE_UNAVAILABLE and completes onboarding into the login flow", () => {
    assert.equal(existsSync(isolatedHome), false);
    assert.throws(
      () => assertProductProfileAvailable(),
      (error) => error instanceof ProductProfileError && error.code === "PROFILE_UNAVAILABLE",
    );
    assert.deepEqual(getProductProfileStatus(), { schema_version: 1, status: "unavailable", available: false });
    assert.throws(
      () => coremailBrowserCookieUrl("https://mail.acme.example/coremail/index.jsp"),
      (error) => error?.code === "PROFILE_UNAVAILABLE",
    );

    const result = writePublicOnboardingProfile({
      webmailUrl: "https://mail.acme.example/coremail/index.jsp",
      email: " Alice@Acme.Example ",
    });
    assert.equal(result.status, "created");
    assert.equal(result.profilePath, paths.profileCurrent);
    assert.equal(result.profilePath, join(isolatedHome, "policies", "product-profile.json"));
    assert.equal(result.document.profile_id, PUBLIC_ONBOARDING_PROFILE_ID);
    assert.equal(result.document.webmail_url, "https://mail.acme.example/coremail/index.jsp");
    assert.equal(result.document.coremail_api_base, "https://mail.acme.example/coremail");
    assert.equal(result.document.credential_service, "zymail-public");
    assert.equal(result.document.service_name, "com.zymail.webui");
    assert.equal(result.document.automation, undefined);

    assert.deepEqual(readdirSync(join(isolatedHome, "policies")), ["product-profile.json"]);
    assert.equal(
      profileBytes(paths.profileCurrent),
      JSON.stringify(result.document, null, 2) + "\n",
    );
    if (process.platform !== "win32") {
      assert.equal(statSync(paths.profileCurrent).mode & 0o777, 0o600);
      assert.equal(statSync(join(isolatedHome, "policies")).mode & 0o777, 0o700);
    }

    assert.deepEqual(getProductProfileStatus(), { schema_version: 1, status: "ready", available: true });
    const loaded = assertProductProfileAvailable();
    assert.equal(loaded.profileId, "public-onboarding");
    assert.equal(loaded.webmailUrl, "https://mail.acme.example/coremail/index.jsp");
    assert.equal(loaded.coremailApiBase, "https://mail.acme.example/coremail");
    // Optional automation falls back to the public defaults from src/product-profile.js.
    assert.equal(PRODUCT_PROFILE.automation.patrol.command, "zy-mail patrol");
    assert.equal(PRODUCT_PROFILE.automation.daily.command, "zy-mail daily");

    // The login/session-import path that used to fail with PROFILE_UNAVAILABLE now resolves.
    assert.equal(
      coremailBrowserCookieUrl("https://mail.acme.example/coremail/index.jsp"),
      "https://mail.acme.example/coremail/s/json",
    );
    assert.throws(
      () => coremailBrowserCookieUrl("https://other.example/login"),
      (error) => error?.code === "AUTH_SESSION_ORIGIN_MISMATCH",
    );

    // A repeat welcome submission is idempotent and never overwrites.
    const before = profileBytes(paths.profileCurrent);
    const second = writePublicOnboardingProfile({
      webmailUrl: "https://other.example/",
      email: "other@example.com",
    });
    assert.equal(second.status, "existing");
    assert.equal(second.document.profile_id, "public-onboarding");
    assert.equal(second.document.webmail_url, "https://mail.acme.example/coremail/index.jsp");
    assert.equal(profileBytes(paths.profileCurrent), before);
  });

  it("normalizes inputs and rejects invalid email or URL before writing anything", () => {
    assert.equal(normalizeOnboardingEmail("  USER@Example.COM "), "user@example.com");
    assert.equal(normalizeOnboardingEmail("user+tag@sub.example.co.uk"), "user+tag@sub.example.co.uk");
    assert.equal(normalizeOnboardingEmail("user@example.com").includes("@"), true);

    const document = buildPublicOnboardingProfileDocument({
      webmailUrl: " https://Mail.Example.COM:8443/webmail/login ",
      email: "user@example.com",
    });
    assert.equal(document.webmail_url, "https://mail.example.com:8443/webmail/login");
    assert.equal(document.coremail_api_base, "https://mail.example.com:8443/coremail");
    assert.equal(document.profile_id, PUBLIC_ONBOARDING_PROFILE_ID);

    const invalidPath = join(sandbox, "invalid-onboarding", "policies", "product-profile.json");
    const badEmails = ["", "nope", "a@b", "a b@example.com", "a@@example.com", "a@-example.com", "a@example", "a@example.c"];
    for (const email of badEmails) {
      assert.throws(
        () => writePublicOnboardingProfile({ webmailUrl: "https://mail.example.com", email, profilePath: invalidPath }),
        (error) => error?.code === "PROFILE_ONBOARDING_INVALID",
        "email must be rejected: " + JSON.stringify(email),
      );
    }
    const badUrls = [
      "",
      "http://mail.example.com/",
      "https://user:pass@mail.example.com/",
      "https://mail.example.com/?query=1",
      "https://mail.example.com/#fragment",
      "ftp://mail.example.com/",
      "mail.example.com",
    ];
    for (const webmailUrl of badUrls) {
      assert.throws(
        () => writePublicOnboardingProfile({ webmailUrl, email: "user@example.com", profilePath: invalidPath }),
        (error) => error?.code === "PROFILE_ONBOARDING_INVALID",
        "url must be rejected: " + JSON.stringify(webmailUrl),
      );
    }
    assert.equal(existsSync(join(sandbox, "invalid-onboarding")), false, "invalid input must not create directories");
  });

  it("preserves a valid protected profile and fails closed on an invalid one", () => {
    const profilePath = join(sandbox, "protected", "policies", "product-profile.json");
    mkdirSync(join(profilePath, ".."), { recursive: true });
    const protectedDoc = {
      kind: "zymail-product-profile",
      schema_version: 1,
      profile_id: "org-private",
      webmail_url: "https://mail.corp.example/",
      coremail_api_base: "https://mail.corp.example/coremail",
      credential_service: "org-service",
      service_name: "com.zymail.webui",
      automation: { timezone: "Asia/Shanghai" },
    };
    const protectedBytes = JSON.stringify(protectedDoc, null, 2) + "\n";
    writeFileSync(profilePath, protectedBytes, "utf8");

    const result = writePublicOnboardingProfile({
      webmailUrl: "https://mail.example.com/",
      email: "user@example.com",
      profilePath,
    });
    assert.equal(result.status, "existing");
    assert.equal(result.document.profile_id, "org-private");
    assert.equal(result.document.webmail_url, "https://mail.corp.example/");
    assert.equal(profileBytes(profilePath), protectedBytes);

    const invalidDocuments = [
      "{ not json",
      JSON.stringify({ kind: "other", schema_version: 1 }),
      JSON.stringify({
        ...protectedDoc,
        webmail_url: "http://mail.corp.example/",
      }),
      JSON.stringify({ ...protectedDoc, unexpected: true }),
    ];
    for (const invalid of invalidDocuments) {
      writeFileSync(profilePath, invalid, "utf8");
      assert.throws(
        () => writePublicOnboardingProfile({
          webmailUrl: "https://mail.example.com/",
          email: "user@example.com",
          profilePath,
        }),
        (error) => error instanceof ProductProfileError && error.code === "PROFILE_INVALID",
      );
      assert.equal(profileBytes(profilePath), invalid, "invalid existing profile must not be overwritten");
    }
  });

  it("maps a missing profile in session import to a dedicated 409 instead of ORIGIN_MISMATCH", async () => {
    const tokens = {
      sessionService: { validateHost: () => ({ ok: true }) },
      sessionImportToken: "import-token",
      canonicalAccountEmail: "alice@example.com",
      selectBrowserAuthImpl: () => {},
    };
    const payload = {
      sid: "s1",
      cookieString: "Coremail=c1",
      finalUrl: "https://mail.example.com/coremail/",
      verifiedAccount: "alice@example.com",
    };
    const headers = { host: "127.0.0.1:12345", "x-coremail-session-import-token": "import-token" };

    const app = Fastify({ logger: false });
    await app.register(authSessionImportRoutes, {
      ...tokens,
      cookieUrlChecker: () => { throw new ProductProfileError("PROFILE_UNAVAILABLE", "private product profile is not installed"); },
      persistSessionImpl: async () => { throw new Error("must not persist when the profile is missing"); },
    });
    try {
      const res = await app.inject({ method: "POST", url: "/api/auth/session-import", headers, payload });
      assert.equal(res.statusCode, 409);
      assert.equal(res.json().code, "PROFILE_UNAVAILABLE");
    } finally {
      await app.close();
    }

    const app2 = Fastify({ logger: false });
    await app2.register(authSessionImportRoutes, {
      ...tokens,
      cookieUrlChecker: () => {},
      persistSessionImpl: async () => { throw new ProductProfileError("PROFILE_UNAVAILABLE", "profile disappeared"); },
    });
    try {
      const res = await app2.inject({ method: "POST", url: "/api/auth/session-import", headers, payload });
      assert.equal(res.statusCode, 409);
      assert.equal(res.json().code, "PROFILE_UNAVAILABLE");
    } finally {
      await app2.close();
    }

    // Unrelated origin mismatches still use the pre-existing 403 contract.
    const app3 = Fastify({ logger: false });
    await app3.register(authSessionImportRoutes, {
      ...tokens,
      cookieUrlChecker: () => { throw Object.assign(new Error("origin mismatch"), { code: "AUTH_SESSION_ORIGIN_MISMATCH" }); },
      persistSessionImpl: async () => {},
    });
    try {
      const res = await app3.inject({ method: "POST", url: "/api/auth/session-import", headers, payload });
      assert.equal(res.statusCode, 403);
      assert.equal(res.json().code, "ORIGIN_MISMATCH");
    } finally {
      await app3.close();
    }
  });
});
