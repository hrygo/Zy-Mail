import assert from "node:assert/strict";
import { test } from "node:test";

import {
  PUBLIC_DEPENDENCY_MIRRORS,
  normalizeRegistry,
  rankDependencyRegistries,
  selectDependencyRegistry,
} from "../src/update/dependency-mirrors.js";

const probeFrom = (latencies) => async (registry) => {
  const latency = latencies[registry];
  if (!Number.isFinite(latency)) throw new Error("unreachable");
  return latency;
};

test("ranks reachable registries by measured latency and drops the unreachable ones", async () => {
  const ranked = await rankDependencyRegistries({
    candidates: ["https://slow.example.test/", "https://fast.example.test/", "https://gone.example.test/"],
    probe: probeFrom({ "https://slow.example.test/": 180, "https://fast.example.test/": 25 }),
  });
  assert.deepEqual(ranked.map(({ registry }) => registry),
    ["https://fast.example.test/", "https://slow.example.test/"]);
  assert.equal(ranked[0].latencyMs, 25);
});

test("a standalone install takes the fastest public mirror over the channel registry", async () => {
  const selection = await selectDependencyRegistry({
    config: { dependencyRegistryUrl: "https://mirror.example.test/npm/" },
    env: {},
    candidates: [...PUBLIC_DEPENDENCY_MIRRORS],
    probe: probeFrom({
      "https://registry.npmmirror.com/": 30,
      "https://registry.npmjs.org/": 400,
    }),
  });
  assert.deepEqual(selection, { registry: "https://registry.npmmirror.com/", source: "public_mirror", latency_ms: 30 });
});

test("falls back to the channel registry when no public mirror answers", async () => {
  const selection = await selectDependencyRegistry({
    config: { dependencyRegistryUrl: "https://mirror.example.test/npm" },
    env: {},
    probe: async () => { throw new Error("blocked"); },
  });
  assert.deepEqual(selection,
    { registry: "https://mirror.example.test/npm/", source: "channel_registry", latency_ms: null });
});

test("keeps the offline payload when neither a mirror nor a channel registry is usable", async () => {
  const selection = await selectDependencyRegistry({
    config: { dependencyRegistryUrl: null },
    env: {},
    probe: async () => { throw new Error("blocked"); },
  });
  assert.deepEqual(selection, { registry: null, source: "offline", latency_ms: null });
});

test("an explicit operator override skips probing entirely", async () => {
  let probed = 0;
  const selection = await selectDependencyRegistry({
    config: { dependencyRegistryUrl: "https://mirror.example.test/npm/" },
    env: { ZYMAIL_DEPENDENCY_REGISTRY: "https://registry.example.test/private/" },
    probe: async () => { probed += 1; return 1; },
  });
  assert.deepEqual(selection, { registry: "https://registry.example.test/private/", source: "explicit", latency_ms: null });
  assert.equal(probed, 0);
});

test("accepts only credential-free HTTPS registries", () => {
  assert.equal(normalizeRegistry("https://registry.npmmirror.com"), "https://registry.npmmirror.com/");
  assert.equal(normalizeRegistry("https://mirror.example.test/npm"), "https://mirror.example.test/npm/");
  for (const rejected of [
    "http://registry.npmmirror.com/",
    "https://user:pass" + "@registry.example.test/",
    "https://registry.example.test/?token=1",
    "not a url",
    "",
  ]) assert.equal(normalizeRegistry(rejected), null, rejected);
});
