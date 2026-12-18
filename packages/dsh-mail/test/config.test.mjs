import test from "node:test";
import assert from "node:assert/strict";

import { normalizeHostConfig, publicConfigView } from "../src/config.mjs";

test("an empty config declares nothing and reports no issue", () => {
  const config = normalizeHostConfig(undefined);
  assert.equal(config.zyMailRoot, null);
  assert.equal(config.nodePath, null);
  assert.deepEqual(config.issues, []);
  assert.deepEqual(config.declared, { root: false, node: false });
});

test("a config carries only the two values a CLI host needs", () => {
  const config = normalizeHostConfig({ zyMailRoot: "/opt/zy-mail", nodePath: "/opt/node/bin/node" });
  assert.deepEqual(Object.keys(config).sort(), ["declared", "issues", "nodePath", "zyMailRoot"]);
  assert.equal(config.zyMailRoot, "/opt/zy-mail");
  assert.equal(config.nodePath, "/opt/node/bin/node");
});

test("the MCP entry's fields are gone rather than silently ignored", () => {
  // A row copied from the MCP era still carries these; they must not come back
  // as accepted-but-unused settings, because that is how a permission profile
  // ends up looking enforced while nothing reads it.
  const config = normalizeHostConfig({
    profile: "full",
    actor: "someone",
    importRoots: ["/tmp/inbox"],
  });
  assert.equal("profile" in config, false);
  assert.equal("actor" in config, false);
  assert.equal("importRoots" in config, false);
  assert.deepEqual(config.issues, [{ code: "CONFIG_UNSUPPORTED_FIELDS", message: "only zyMailRoot and nodePath are supported" }]);
});

test("relative and empty paths are refused rather than resolved against the cwd", () => {
  const config = normalizeHostConfig({ zyMailRoot: "./zy-mail", nodePath: "  " });
  assert.equal(config.zyMailRoot, null);
  assert.equal(config.nodePath, null);
  assert.equal(config.issues[0].code, "CONFIG_PATH_NOT_ABSOLUTE");
  assert.equal(config.declared.root, false);
});

test("a non-object config is reported and treated as empty", () => {
  const config = normalizeHostConfig("nope");
  assert.equal(config.issues[0].code, "CONFIG_NOT_OBJECT");
  assert.equal(config.zyMailRoot, null);
  assert.equal(config.nodePath, null);
});

test("the public view never contains an absolute path", () => {
  const config = normalizeHostConfig({
    zyMailRoot: "/Users/someone/Zy-Mail",
    nodePath: "/Users/someone/.local/node/bin/node",
  });
  const view = publicConfigView(config);
  const serialized = JSON.stringify(view);
  assert.equal(serialized.includes("/Users"), false);
  assert.equal(view.root_source, "config");
  assert.equal(view.node_source, "config");
});

test("the public view reports a discovered host Node instead of a PATH fallback", () => {
  const config = normalizeHostConfig({});
  const view = publicConfigView(config, { rootSource: "dependency", nodeSource: "host-runtime" });
  assert.equal(view.root_source, "dependency");
  assert.equal(view.node_source, "host-runtime");
  // Without an actual resolution, the declared-config answer stays unchanged.
  assert.equal(publicConfigView(config).node_source, "path");
});
