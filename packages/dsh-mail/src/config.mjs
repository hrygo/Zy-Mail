/**
 * Host row configuration.
 *
 * The row's `config` is data written by the user when enabling the bundle, never
 * by a tool call. Everything here is therefore a *declaration* that must be
 * re-validated on use: a stale or hand-edited value turns into an explicit
 * issue instead of a silently widened capability.
 *
 * Two fields identify the Zy-Mail installation and Node used by this host.
 * Product configuration and authorization remain owned by Zy-Mail.
 *
 * Nothing in this module touches the filesystem or the network. The path
 * checks that need to look at the disk live in `launch.mjs`, so this file stays
 * pure and can be tested without a product installation.
 */
import { isAbsolute } from "node:path";

const MAX_PATH_LENGTH = 4096;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function issue(code, message) {
  return { code, message };
}

function readPath(value, field, issues) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    issues.push(issue("CONFIG_NOT_STRING", `${field} must be a string`));
    return null;
  }
  const trimmed = value.trim();
  if (trimmed === "") return null;
  if (trimmed.includes("\0") || trimmed.length > MAX_PATH_LENGTH) {
    issues.push(issue("CONFIG_PATH_INVALID", `${field} is not a usable path`));
    return null;
  }
  if (!isAbsolute(trimmed)) {
    issues.push(issue("CONFIG_PATH_NOT_ABSOLUTE", `${field} must be an absolute path`));
    return null;
  }
  return trimmed;
}

/**
 * Normalize the row config into the exact shape the rest of the plugin uses.
 *
 * Invalid values never become usable values by accident: a rejected path falls
 * back to detection and every rejection is reported in `issues`, which
 * `apply()` logs and `zymail_status` surfaces.
 *
 * @param raw - the row's config object, as written in the profile.
 * @returns the normalized config plus a list of issues.
 */
export function normalizeHostConfig(raw) {
  const issues = [];
  if (raw !== undefined && raw !== null && !isPlainObject(raw)) {
    issues.push(issue("CONFIG_NOT_OBJECT", "config must be an object"));
  }
  const source = isPlainObject(raw) ? raw : {};
  if (Object.keys(source).some((key) => key !== "zyMailRoot" && key !== "nodePath")) {
    issues.push(issue("CONFIG_UNSUPPORTED_FIELDS", "only zyMailRoot and nodePath are supported"));
  }

  const zyMailRoot = readPath(source.zyMailRoot, "zyMailRoot", issues);
  const nodePath = readPath(source.nodePath, "nodePath", issues);

  return {
    zyMailRoot,
    nodePath,
    issues,
    // Which values came from the user as opposed to being derived or defaulted.
    declared: { root: zyMailRoot !== null, node: nodePath !== null },
  };
}

/**
 * The public, model-visible view of a Host config.
 *
 * No absolute paths: the model needs to know where the two resolved values came
 * from, not the layout of this machine. When the caller has actually resolved
 * the launch, pass `nodeSource` so a host-owned Node discovered at runtime is
 * reported as `host-runtime` instead of the misleading `path`.
 */
export function publicConfigView(config, { rootSource = null, nodeSource = null } = {}) {
  return {
    root_source: rootSource ?? (config.declared.root ? "config" : "package"),
    node_source: nodeSource ?? (config.declared.node ? "config" : "path"),
  };
}
