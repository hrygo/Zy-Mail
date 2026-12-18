import assert from "node:assert/strict";
import test from "node:test";

import { reconcileGitHubReleaseLatest } from "../scripts/reconcile-github-release-latest.mjs";

const releasesPath = "/repos/fixture/zymail/releases";
const apiUrl = "https://github-api.example";

function release(id, tag_name, flags = {}) {
  return { id, tag_name, draft: false, prerelease: false, ...flags };
}

function fakeGitHub({ pages, latest = null, latestError, ignoreUpdate = false }) {
  const requests = [];
  const updates = [];
  const fetchImpl = async (url, { method, headers, body }) => {
    assert.equal(url.origin, apiUrl);
    assert.equal(headers.Authorization, "Bearer fixture-token");
    requests.push([method, url.pathname]);
    if (method === "GET" && url.pathname === releasesPath) {
      assert.equal(url.searchParams.get("per_page"), "100");
      const page = Number(url.searchParams.get("page"));
      const rows = pages[page - 1];
      if (rows instanceof Response) return rows;
      const headers = page < pages.length
        ? { Link: `<${apiUrl}${releasesPath}?per_page=100&page=${page + 1}>; rel="next"` }
        : {};
      return Response.json(rows, { headers });
    }
    if (method === "GET" && url.pathname === `${releasesPath}/latest`) {
      if (latestError) return new Response(null, { status: latestError });
      return latest ? Response.json(latest) : new Response(null, { status: 404 });
    }
    if (method === "PATCH") {
      assert.deepEqual(JSON.parse(body), { make_latest: "true" });
      const selected = pages.flat().find(row => url.pathname === `${releasesPath}/${row.id}`);
      assert.ok(selected, `release not found for ${url.pathname}`);
      updates.push(selected.tag_name);
      if (!ignoreUpdate) latest = selected;
      return Response.json(selected);
    }
    assert.fail(`unexpected request: ${method} ${url.pathname}`);
  };
  return {
    requests,
    updates,
    current: () => latest?.tag_name,
    reconcile: () => reconcileGitHubReleaseLatest({ apiUrl, repository: "fixture/zymail", token: "fixture-token", fetchImpl }),
  };
}

test("corrects a stale Latest to the highest published stable product tag across pages", async () => {
  const olderBackfill = release(5, "v1.9.99");
  const github = fakeGitHub({
    pages: [
      [
        release(7, "v3.0.0", { draft: true }),
        release(6, "v2.0.0", { prerelease: true }),
        olderBackfill,
        release(4, "v1.11.0-rc.1"),
        release(3, "v1.11.0+build"),
        release(2, "v1.011.0"),
      ],
      [release(8, "v1.10.0")],
    ],
    latest: olderBackfill,
  });

  assert.deepEqual(await github.reconcile(), {
    status: "corrected",
    latest: "v1.10.0",
    previous: "v1.9.99",
  });
  assert.equal(github.current(), "v1.10.0");
  assert.deepEqual(github.updates, ["v1.10.0"]);
  assert.deepEqual(github.requests.slice(-2), [
    ["PATCH", `${releasesPath}/8`],
    ["GET", `${releasesPath}/latest`],
  ]);
});

test("keeps the current highest version after a later older-version backfill", async () => {
  const highest = release(1, "v1.10.1");
  const github = fakeGitHub({ pages: [[release(2, "v1.10.0"), highest]], latest: highest });

  assert.deepEqual(await github.reconcile(), { status: "unchanged", latest: "v1.10.1" });
  assert.deepEqual(github.updates, []);
});

test("does not demote a newer release published while the list was being read", async () => {
  const github = fakeGitHub({
    pages: [[release(1, "v1.10.0")]],
    latest: release(2, "v1.10.1"),
  });

  await assert.rejects(github.reconcile(), /Latest advanced beyond the release list/);
  assert.equal(github.current(), "v1.10.1");
  assert.deepEqual(github.updates, []);
});

test("leaves the repository untouched when there is no qualifying release", async () => {
  const github = fakeGitHub({ pages: [[release(1, "v3.0.0", { draft: true }), release(2, "nightly")]] });

  assert.deepEqual(await github.reconcile(), { status: "no-eligible-release" });
  assert.deepEqual(github.requests, [["GET", releasesPath]]);
});

test("sets Latest when published releases exist and the pointer has not been set", async () => {
  const github = fakeGitHub({ pages: [[release(1, "v1.0.0")]] });

  assert.deepEqual(await github.reconcile(), { status: "corrected", latest: "v1.0.0", previous: null });
  assert.equal(github.current(), "v1.0.0");
});

test("fails without making updates when listing or reading Latest fails", async () => {
  const candidate = release(1, "v1.0.0");
  const scenarios = [
    { pages: [[candidate], new Response(null, { status: 503 })] },
    { pages: [[candidate], { message: "unexpected result" }] },
    { pages: [[candidate]], latestError: 503 },
  ];
  for (const scenario of scenarios) {
    const github = fakeGitHub(scenario);
    await assert.rejects(github.reconcile(), /HTTP 503|unexpected release list/);
    assert.deepEqual(github.updates, []);
  }
});

test("fails if the Latest endpoint does not confirm a successful update", async () => {
  const older = release(1, "v1.0.0");
  const github = fakeGitHub({ pages: [[release(2, "v1.1.0"), older]], latest: older, ignoreUpdate: true });

  await assert.rejects(github.reconcile(), /expected v1\.1\.0.*got.*v1\.0\.0/);
  assert.deepEqual(github.updates, ["v1.1.0"]);
});
