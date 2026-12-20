/**
 * Clean Architecture layer policy for Zy-Mail.
 *
 * Single source of truth for the §2.1 dependency matrix in
 * docs/plans/2026-12-19-mail-brand-architecture-convergence-plan.md.
 * `scripts/check-imports.js` reads this policy; `test/check-imports.test.js`
 * pins every forbidden edge with a negative fixture.
 *
 * The five target layers are enforced as soon as a file lives under their
 * directory. Existing `src/**` modules outside those directories are
 * classified as `legacy` with a planned landing zone (LEGACY_LAYER_PLAN), so
 * P3-02/P3-03/P3-04 can move files without a blanket exemption: the moment a
 * file enters `src/domain/**` (or any other layer), the matrix applies.
 */

import { isBuiltin } from "node:module";

export const LAYERS = Object.freeze({
  DOMAIN: "domain",
  APPLICATION: "application",
  INFRASTRUCTURE: "infrastructure",
  ADAPTERS: "adapters",
  COMPOSITION: "composition",
  DSH_MAIL: "dsh-mail",
  LEGACY: "legacy",
  HEADLESS_ENTRY: "headless-entry",
  TEST: "test",
  TOOLING: "tooling",
});

/** Layers whose imports are checked by the dependency matrix. */
export const ENFORCED_LAYERS = Object.freeze(new Set([
  LAYERS.DOMAIN,
  LAYERS.APPLICATION,
  LAYERS.INFRASTRUCTURE,
  LAYERS.ADAPTERS,
  LAYERS.COMPOSITION,
  LAYERS.DSH_MAIL,
]));

/**
 * Pure, side-effect-free Node built-ins that domain rules and application
 * use cases may use. Anything else (fs, http, child_process, sqlite, ...)
 * belongs to infrastructure or an adapter.
 */
export const PURE_NODE_BUILTINS = Object.freeze([
  "crypto", "url", "util", "buffer", "path", "assert",
  "querystring", "string_decoder", "punycode",
]);

const PURE_NODE_BUILTIN_SET = new Set(PURE_NODE_BUILTINS);

/** Directory → layer for the five Clean Architecture layers. */
export const LAYER_DIRECTORIES = Object.freeze({
  "src/domain/": LAYERS.DOMAIN,
  "src/application/": LAYERS.APPLICATION,
  "src/infrastructure/": LAYERS.INFRASTRUCTURE,
  "src/adapters/": LAYERS.ADAPTERS,
  "src/composition/": LAYERS.COMPOSITION,
});

/** Adapter group shared by every adapter (e.g. small DTO helpers). */
export const ADAPTER_SHARED_GROUP = "shared";

/** Stable public entry points of the `zymail` package, if any. */
export const ZYMAIL_PUBLIC_ENTRYPOINTS = Object.freeze(new Set(["zymail"]));

/** The only composition root allowed to assemble the ApproveDraft grant use case. */
export const UI_CONTAINER_PATH = "src/composition/ui-container.js";
export const HEADLESS_CONTAINER_PATH = "src/composition/headless-container.js";

/** Use-case keys that a headless container must never accept. */
export const APPROVAL_GRANT_USE_CASE_KEYS = Object.freeze(new Set([
  "approveDraft", "approveDraftUseCase", "ApproveDraft", "grantApproval",
]));

/**
 * `legacy` files are existing `src/**` modules that P3-02..P3-04 have not
 * moved yet. Each entry records the layer(s) the module is headed for and the
 * follow-up issue that owns the move. The gate does not apply the new-layer
 * matrix to these files yet, but it does keep the migration plan complete:
 * every legacy file must match an entry (covered by a test).
 */
export const LEGACY_LAYER_PLAN = Object.freeze([
  { prefix: "src/constants.js", plannedLayers: ["domain"], migration: "P3-04" },
  { prefix: "src/text.js", plannedLayers: ["domain"], migration: "P3-04" },
  { prefix: "src/util.js", plannedLayers: ["domain"], migration: "P3-04" },
  { prefix: "src/briefing.js", plannedLayers: ["domain", "application"], migration: "P3-04" },
  { prefix: "src/config.js", plannedLayers: ["infrastructure"], migration: "P3-04" },
  { prefix: "src/paths.js", plannedLayers: ["infrastructure"], migration: "P3-04" },
  { prefix: "src/product-profile.js", plannedLayers: ["infrastructure"], migration: "P3-04" },
  { prefix: "src/auth/", plannedLayers: ["domain", "infrastructure", "application"], migration: "P3-02" },
  { prefix: "src/cli/", plannedLayers: ["adapters"], migration: "P3-03" },
  { prefix: "src/webui/", plannedLayers: ["adapters"], migration: "P3-03" },
  { prefix: "src/contracts/", plannedLayers: ["adapters", "application"], migration: "P3-03" },
  { prefix: "src/operations/", plannedLayers: ["application", "adapters"], migration: "P3-04" },
  { prefix: "src/services/", plannedLayers: ["domain", "application"], migration: "P3-04" },
  { prefix: "src/knowledge/", plannedLayers: ["domain", "application", "infrastructure"], migration: "P3-04" },
  { prefix: "src/workspace/", plannedLayers: ["domain", "application", "infrastructure"], migration: "P3-04" },
  { prefix: "src/policy/", plannedLayers: ["domain", "application", "adapters"], migration: "P3-04" },
  { prefix: "src/artifacts/", plannedLayers: ["application", "adapters"], migration: "P3-04" },
  { prefix: "src/doctor/", plannedLayers: ["adapters", "application"], migration: "P3-04" },
  { prefix: "src/onboard/", plannedLayers: ["adapters", "application"], migration: "P3-04" },
  { prefix: "src/db/", plannedLayers: ["infrastructure"], migration: "P3-04" },
  { prefix: "src/parsers/", plannedLayers: ["infrastructure"], migration: "P3-04" },
  { prefix: "src/integrations/", plannedLayers: ["infrastructure"], migration: "P3-04" },
  { prefix: "src/platform/", plannedLayers: ["infrastructure"], migration: "P3-04" },
  { prefix: "src/security/", plannedLayers: ["domain", "infrastructure"], migration: "P3-04" },
  { prefix: "src/setup/", plannedLayers: ["infrastructure", "adapters"], migration: "P3-04" },
  { prefix: "src/skill/", plannedLayers: ["infrastructure"], migration: "P3-04" },
  { prefix: "src/update/", plannedLayers: ["infrastructure"], migration: "P3-04" },
  { prefix: "src/upgrade/", plannedLayers: ["infrastructure", "application"], migration: "P3-04" },
  { prefix: "src/install/", plannedLayers: ["infrastructure"], migration: "P3-04" },
  { prefix: "src/migration-v2/", plannedLayers: ["infrastructure"], migration: "P3-04" },
  { prefix: "src/release/", plannedLayers: ["infrastructure"], migration: "P3-04" },
]);

const SOURCE_EXTENSION_PATTERN = /\.(?:m?js|cjs|jsx|mts|cts|tsx?)$/;

export function isSourceFile(relativePath) {
  return SOURCE_EXTENSION_PATTERN.test(relativePath);
}

function normalizeRelative(relativePath) {
  return String(relativePath).replaceAll("\\", "/").replace(/^\.\//, "");
}

export function plannedLayerFor(relativePath) {
  const path = normalizeRelative(relativePath);
  const match = LEGACY_LAYER_PLAN.find((entry) => path === entry.prefix || path.startsWith(entry.prefix));
  return match ?? null;
}

/**
 * Classify one repository-relative file path.
 * @returns {{ layer: string, enforced: boolean, plannedLayers?: string[], migration?: string }}
 */
export function classifyFile(relativePath) {
  const path = normalizeRelative(relativePath);

  for (const [prefix, layer] of Object.entries(LAYER_DIRECTORIES)) {
    if (path.startsWith(prefix) || path === prefix.slice(0, -1)) {
      return Object.freeze({ layer, enforced: true });
    }
  }

  if (path.startsWith("packages/dsh-mail/")) {
    if (path.startsWith("packages/dsh-mail/test/") || /\.test\.[cm]?js$/.test(path)) {
      return Object.freeze({ layer: LAYERS.TEST, enforced: false });
    }
    return Object.freeze({ layer: LAYERS.DSH_MAIL, enforced: true });
  }

  if (path.startsWith("bin/")) {
    return Object.freeze({ layer: LAYERS.HEADLESS_ENTRY, enforced: false });
  }
  if (path.startsWith("test/")) {
    return Object.freeze({ layer: LAYERS.TEST, enforced: false });
  }
  if (path.startsWith("src/")) {
    const plan = plannedLayerFor(path);
    return Object.freeze({
      layer: LAYERS.LEGACY,
      enforced: false,
      plannedLayers: plan ? [...plan.plannedLayers] : [],
      migration: plan?.migration ?? null,
    });
  }
  return Object.freeze({ layer: LAYERS.TOOLING, enforced: false });
}

export function isRelativeSpecifier(specifier) {
  return typeof specifier === "string" && (specifier.startsWith(".") || specifier.startsWith("/"));
}

export function isNodeBuiltin(specifier) {
  if (typeof specifier !== "string" || specifier.length === 0) return false;
  try {
    if (isBuiltin(specifier)) return true;
  } catch {
    // Older runtimes without module.isBuiltin fall back to the prefix form.
  }
  return specifier.startsWith("node:");
}

/** `node:crypto`, `crypto`, `node:url`, ... — pure built-ins only. */
export function isPureNodeBuiltin(specifier) {
  if (!isNodeBuiltin(specifier)) return false;
  const name = specifier.startsWith("node:") ? specifier.slice("node:".length) : specifier;
  return PURE_NODE_BUILTIN_SET.has(name);
}

export function isFastifySpecifier(specifier) {
  return specifier === "fastify" || specifier.startsWith("fastify/") || specifier.startsWith("@fastify/");
}

const SQLITE_PACKAGES = new Set([
  "sqlite", "sqlite3", "better-sqlite3", "sql.js", "@sqlite.org/sqlite-wasm",
]);

export function isSqliteSpecifier(specifier) {
  if (typeof specifier !== "string") return false;
  if (specifier === "node:sqlite" || specifier.startsWith("node:sqlite/")) return true;
  return SQLITE_PACKAGES.has(specifier) || specifier.startsWith("better-sqlite3/") || specifier.startsWith("sqlite3/");
}

/** Group name for cross-adapter isolation (`cli`, `sidecar`, `dsh`, ...). */
export function adapterGroupOf(relativePath) {
  const path = normalizeRelative(relativePath);
  const prefix = "src/adapters/";
  if (!path.startsWith(prefix)) return null;
  const rest = path.slice(prefix.length);
  const slash = rest.indexOf("/");
  if (slash < 0) return ADAPTER_SHARED_GROUP;
  return rest.slice(0, slash);
}

/**
 * P3-03 transitional allowance: delivery adapters may keep importing legacy
 * `src/**` modules while the shared services/data plane they orchestrate are
 * still owned by the P3-04 migration. Cross-adapter imports, adapter ->
 * infrastructure imports, approval-grant reachability and the domain /
 * application / infrastructure matrices stay fully enforced; the gate test
 * pins this allowance so it can only shrink as P3-04 lands.
 */
export function isLegacyAdapterDependency(relativePath) {
  const path = normalizeRelative(relativePath);
  return path.startsWith("src/") && !path.startsWith("src/adapters/");
}

/**
 * P3-03 transitional allowance: CLI adapters still call tooling entrypoints
 * under scripts/ (Node preflight, skill validation) that sit outside the
 * layer matrix. Only scripts/** is admitted here; an adapter still cannot
 * import another adapter group, infrastructure, or arbitrary tooling.
 */
export function isTransitionalToolingDependency(relativePath) {
  return normalizeRelative(relativePath).startsWith("scripts/");
}

/**
 * P3-03 transitional allowance: the CLI script dispatcher loads script-backed
 * catalog commands by the path declared in the command catalog — a computed
 * specifier the static resolver cannot follow. Only this one dispatcher is
 * exempt from the literal-dynamic-import rule; every other enforced layer
 * still needs a literal specifier.
 */
export const CLI_SCRIPT_DISPATCH_PATH = "src/adapters/cli/script-runner.js";
export function isCliScriptDispatch(relativePath) {
  return normalizeRelative(relativePath) === CLI_SCRIPT_DISPATCH_PATH;
}

/**
 * P3-03: `zy-mail webui` is the headless/Linux compatibility entry to the
 * protected one-time approval page. Starting that server is a UI launcher
 * action, not a grant path — the human still grants approval through the
 * protected local-session UI. The gate removes exactly these edges when it
 * computes whether a headless root can reach an approval-grant module; all
 * other CLI imports stay in the graph.
 */
export const UI_LAUNCHER_EDGES = Object.freeze([
  Object.freeze({ from: "src/adapters/cli/commands/system.js", to: "src/webui/server.js" }),
]);
export function isUiLauncherEdge(from, to) {
  return UI_LAUNCHER_EDGES.some((edge) => edge.from === from && edge.to === to);
}

/**
 * Approval-grant modules are the use-case surface that only the protected UI
 * composition root may assemble. The pattern catches the canonical path
 * (`src/application/draft/approve-draft.js`) and future kebab/camel variants,
 * while deliberately not matching the legacy `mail-approval-grants.js`.
 */
export function isApprovalGrantModule(relativePath) {
  const path = normalizeRelative(relativePath);
  const segments = path.split("/");
  const base = segments.at(-1) ?? "";
  if (/^(?:approve[-_]?draft|approval[-_]?grant|grant[-_]?approval|grant[-_]?draft[-_]?approval)/i.test(base)) return true;
  if (/ApproveDraft/.test(base)) return true;
  return segments.some((segment) => /^(?:approve[-_]?draft|approval[-_]?grant)$/i.test(segment));
}

/**
 * Roots that must never reach an approval-grant module: the headless
 * composition root, the CLI entry + CLI/DSH adapters, and the shipped
 * `dsh-mail` plugin sources. Tests under packages/dsh-mail/test are not
 * shipped and stay unconstrained.
 */
export function isHeadlessScope(relativePath) {
  const path = normalizeRelative(relativePath);
  if (path === HEADLESS_CONTAINER_PATH) return true;
  if (path.startsWith("src/composition/headless/")) return true;
  if (path.startsWith("bin/")) return true;
  if (path.startsWith("src/adapters/cli/") || path.startsWith("src/adapters/dsh/")) return true;
  if (path.startsWith("packages/dsh-mail/") && !path.startsWith("packages/dsh-mail/test/")) return true;
  return false;
}

export function isUiContainer(relativePath) {
  return normalizeRelative(relativePath) === UI_CONTAINER_PATH;
}

export { normalizeRelative };
