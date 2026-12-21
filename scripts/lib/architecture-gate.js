/**
 * Clean Architecture dependency gate.
 *
 * Builds the full-repository ESM dependency graph from `import` /
 * `export ... from` declarations (plus literal dynamic imports and require
 * calls) and enforces the §2.1 matrix from
 * docs/plans/2026-12-19-mail-brand-architecture-convergence-plan.md.
 *
 * The scanner is intentionally dependency-free: a small tolerant lexer skips
 * comments, strings, template literals and regex literals so keywords inside
 * those are not mistaken for imports (`SQLITE_PROBE` in packages/dsh-mail is
 * the canonical example).
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ADAPTER_SHARED_GROUP,
  APPROVAL_GRANT_USE_CASE_KEYS,
  HEADLESS_CONTAINER_PATH,
  LAYERS,
  LEGACY_LAYER_PLAN,
  UI_CONTAINER_PATH,
  ZYMAIL_PUBLIC_ENTRYPOINTS,
  adapterGroupOf,
  classifyFile,
  isApprovalGrantModule,
  isCliScriptDispatch,
  isFastifySpecifier,
  isHeadlessScope,
  isLegacyAdapterDependency,
  isNodeBuiltin,
  isPureNodeBuiltin,
  isRelativeSpecifier,
  isSqliteSpecifier,
  isTransitionalToolingDependency,
  isUiContainer,
  isUiLauncherEdge,
  normalizeRelative,
  plannedLayerFor,
} from "./architecture-policy.js";

export const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const SOURCE_EXTENSIONS = /\.(?:m?js|cjs|jsx|mts|cts|tsx?)$/;
const SKIP_DIRECTORIES = new Set([
  "node_modules", ".git", "dist", "build", "target", "coverage",
  ".worktrees", ".vite", ".turbo", ".cache", ".next", "tmp", ".tmp",
  // desktop-local-build stages a generated copy of the sidecar under desktop/src-tauri.
  "staged-sidecar",
]);

const PUNCTUATORS = [
  ">>>=", "===", "!==", ">>>", "**=", "<<=", ">>=", "&&=", "||=", "??=", "...",
  "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--",
  "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<<", ">>", "**",
];
const REGEX_PREFIX_KEYWORDS = new Set([
  "return", "typeof", "instanceof", "in", "of", "new", "delete", "void",
  "throw", "case", "do", "else", "yield", "await",
]);

function toPosix(value) {
  return value.replaceAll("\\", "/");
}

function regexAllowedAfter(previous) {
  if (!previous) return true;
  if (previous.type === "punct") {
    return previous.value !== ")" && previous.value !== "]" && previous.value !== "++" && previous.value !== "--";
  }
  if (previous.type === "identifier") return REGEX_PREFIX_KEYWORDS.has(previous.value);
  return false;
}

const IDENTIFIER_START = /[A-Za-z_$\u0080-\uFFFF]/;
const IDENTIFIER_PART = /[A-Za-z0-9_$\u0080-\uFFFF]/;
const NUMBER_PART = /[0-9A-Za-z_.]/;

/** Tolerant JavaScript/TypeScript lexer: enough structure to find module references. */
export function tokenize(source) {
  const tokens = [];
  let index = 0;
  let line = 1;
  let previous = null;
  const length = source.length;
  const push = (type, value, tokenLine) => {
    const token = { type, value, line: tokenLine };
    tokens.push(token);
    return token;
  };

  while (index < length) {
    const ch = source[index];
    if (ch === "\n") { line += 1; index += 1; continue; }
    if (ch === "\r" || ch === " " || ch === "\t" || ch === "\f" || ch === "\v" || ch === "\uFEFF" || ch === "\u00A0") { index += 1; continue; }

    if (ch === "/" && source[index + 1] === "/") {
      index += 2;
      while (index < length && source[index] !== "\n") index += 1;
      continue;
    }
    if (ch === "/" && source[index + 1] === "*") {
      index += 2;
      while (index < length && !(source[index] === "*" && source[index + 1] === "/")) {
        if (source[index] === "\n") line += 1;
        index += 1;
      }
      index += 2;
      continue;
    }

    if (ch === "'" || ch === "\"") {
      const quote = ch;
      const startLine = line;
      let value = "";
      index += 1;
      while (index < length) {
        const current = source[index];
        if (current === "\\") {
          const next = source[index + 1];
          if (next === "\n") { line += 1; index += 2; continue; }
          if (next === "\r") { index += 2; continue; }
          if (next === "n") value += "\n";
          else if (next === "t") value += "\t";
          else if (next === "r") value += "\r";
          else if (next === "b") value += "\b";
          else if (next === "f") value += "\f";
          else if (next === "v") value += "\v";
          else if (next === "0") value += "\0";
          else value += next ?? "";
          index += 2;
          continue;
        }
        if (current === quote) { index += 1; break; }
        if (current === "\n") line += 1;
        value += current;
        index += 1;
      }
      previous = push("string", value, startLine);
      continue;
    }

    if (ch === "`") {
      const startLine = line;
      let raw = "";
      let hasInterpolation = false;
      index += 1;
      while (index < length) {
        const current = source[index];
        if (current === "\\") {
          if (source[index + 1] === "\n") line += 1;
          raw += source[index + 1] ?? "";
          index += 2;
          continue;
        }
        if (current === "`") { index += 1; break; }
        if (current === "$" && source[index + 1] === "{") {
          hasInterpolation = true;
          index += 2;
          let depth = 1;
          while (index < length && depth > 0) {
            const inner = source[index];
            if (inner === "\n") line += 1;
            else if (inner === "{") depth += 1;
            else if (inner === "}") depth -= 1;
            else if (inner === "'" || inner === "\"" || inner === "`") {
              const quote = inner;
              index += 1;
              while (index < length && source[index] !== quote) {
                if (source[index] === "\\") index += 1;
                if (source[index] === "\n") line += 1;
                index += 1;
              }
            }
            index += 1;
          }
          continue;
        }
        if (current === "\n") line += 1;
        raw += current;
        index += 1;
      }
      previous = push(hasInterpolation ? "template" : "template-literal", raw, startLine);
      continue;
    }

    if (ch === "/" && regexAllowedAfter(previous)) {
      const startLine = line;
      let raw = "";
      let inClass = false;
      index += 1;
      while (index < length) {
        const current = source[index];
        if (current === "\\") { raw += current + (source[index + 1] ?? ""); index += 2; continue; }
        if (current === "\n") break;
        if (current === "[") inClass = true;
        else if (current === "]") inClass = false;
        else if (current === "/" && !inClass) { index += 1; break; }
        raw += current;
        index += 1;
      }
      while (index < length && /[A-Za-z]/.test(source[index])) index += 1;
      previous = push("regex", raw, startLine);
      continue;
    }

    if (IDENTIFIER_START.test(ch)) {
      const start = index;
      index += 1;
      while (index < length && IDENTIFIER_PART.test(source[index])) index += 1;
      previous = push("identifier", source.slice(start, index), line);
      continue;
    }

    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(source[index + 1] ?? ""))) {
      const start = index;
      index += 1;
      while (index < length && NUMBER_PART.test(source[index])) index += 1;
      previous = push("number", source.slice(start, index), line);
      continue;
    }

    let operator = null;
    for (const candidate of PUNCTUATORS) {
      if (source.startsWith(candidate, index)) { operator = candidate; break; }
    }
    if (operator) {
      index += operator.length;
      previous = push("punct", operator, line);
      continue;
    }
    index += 1;
    previous = push("punct", ch, line);
  }
  return tokens;
}

function isMemberAccess(tokens, index) {
  const previous = tokens[index - 1];
  return previous?.type === "punct" && (previous.value === "." || previous.value === "?.");
}

/**
 * Extract every ESM dependency reference: static import, export-from, literal
 * dynamic import and literal require. Non-literal dynamic imports are kept as
 * `unresolved` so the gate can reject them in constrained layers.
 */
export function extractModuleReferences(tokens) {
  const references = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.type !== "identifier" || isMemberAccess(tokens, index)) continue;
    const next = tokens[index + 1];
    if (!next) continue;

    if (token.value === "import") {
      if (next.type === "punct" && next.value === ".") continue; // import.meta
      if (next.type === "punct" && next.value === "(") {
        const argument = tokens[index + 2];
        const afterArgument = tokens[index + 3];
        const isClosing = afterArgument?.type === "punct" && (afterArgument.value === ")" || afterArgument.value === ",");
        if (argument && (argument.type === "string" || argument.type === "template-literal") && isClosing) {
          references.push({ kind: "dynamic-import", specifier: argument.value, line: token.line });
        } else {
          // `import("./" + name)`, interpolated templates and parenthesised
          // expressions are not statically resolvable specifiers.
          references.push({ kind: "dynamic-import", unresolved: true, line: token.line });
        }
        continue;
      }
      if (next.type === "string") {
        references.push({ kind: "import", specifier: next.value, line: token.line });
        index += 1;
        continue;
      }
      const limit = Math.min(tokens.length, index + 200);
      for (let cursor = index + 1; cursor < limit; cursor += 1) {
        const current = tokens[cursor];
        if (current.type === "punct" && current.value === ";") break;
        if (current.type === "identifier" && current.value === "from" && tokens[cursor + 1]?.type === "string") {
          references.push({ kind: "import", specifier: tokens[cursor + 1].value, line: token.line });
          break;
        }
        if (current.type === "identifier" && current.value === "import" && cursor > index + 1) break;
      }
      continue;
    }

    if (token.value === "export") {
      if (next.type !== "punct" || (next.value !== "{" && next.value !== "*")) continue;
      let depth = 0;
      const limit = Math.min(tokens.length, index + 300);
      for (let cursor = index + 1; cursor < limit; cursor += 1) {
        const current = tokens[cursor];
        if (current.type === "punct" && current.value === "{") depth += 1;
        else if (current.type === "punct" && current.value === "}") depth = Math.max(0, depth - 1);
        else if (current.type === "punct" && current.value === ";" && depth === 0) break;
        if (depth === 0 && current.type === "identifier" && current.value === "from" && tokens[cursor + 1]?.type === "string") {
          references.push({ kind: "export", specifier: tokens[cursor + 1].value, line: token.line });
          break;
        }
        if (depth === 0 && current.type === "identifier" && current.value === "export") break;
      }
      continue;
    }

    if (token.value === "require" && next.type === "punct" && next.value === "(" && tokens[index + 2]?.type === "string") {
      references.push({ kind: "require", specifier: tokens[index + 2].value, line: token.line });
    }
  }
  return references;
}

/** Find `process.argv` reads without matching comments or string literals. */
export function findProcessArgvLines(tokens) {
  const lines = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.type !== "identifier" || token.value !== "process") continue;
    const next = tokens[index + 1];
    if (!next) continue;
    if (next.type === "punct" && (next.value === "." || next.value === "?.")) {
      const property = tokens[index + 2];
      if (property?.type === "identifier" && property.value === "argv") lines.push(token.line);
    } else if (next.type === "punct" && next.value === "[") {
      const property = tokens[index + 2];
      if (property?.type === "string" && property.value === "argv") lines.push(token.line);
    }
  }
  return lines;
}

/**
 * HTTP framework request/response object references inside application code.
 * Token-level so strings and comments do not count; member accesses
 * (`foo.Request`) and object keys (`{ Request: ... }`) are ignored.
 */
export function findHttpRequestResponseLines(tokens) {
  const names = new Set(["Request", "Response", "FastifyRequest", "FastifyReply", "IncomingMessage", "ServerResponse"]);
  const lines = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.type !== "identifier" || !names.has(token.value)) continue;
    const previous = tokens[index - 1];
    if (previous?.type === "punct" && (previous.value === "." || previous.value === "?.")) continue;
    const next = tokens[index + 1];
    if (next?.type === "punct" && next.value === ":") continue; // object literal key or property label
    lines.push(token.line);
  }
  return lines;
}

export function discoverSourceFiles(root) {
  const found = [];
  const walk = (directory) => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRECTORIES.has(entry.name)) continue;
        walk(join(directory, entry.name));
      } else if (entry.isFile() && SOURCE_EXTENSIONS.test(entry.name)) {
        found.push(toPosix(relative(root, join(directory, entry.name))));
      }
    }
  };
  walk(root);
  return found.sort();
}

const LOCAL_EXTENSIONS = ["", ".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"];
const INDEX_FILES = ["index.js", "index.mjs", "index.cjs", "index.ts", "index.mts", "index.cts", "index.tsx", "index.jsx"];

export function resolveLocalSpecifier(root, fromRelative, specifier) {
  if (!isRelativeSpecifier(specifier)) return null;
  const base = specifier.startsWith("/")
    ? join(root, specifier)
    : resolve(root, dirname(fromRelative), specifier);
  const candidates = [...LOCAL_EXTENSIONS.map((extension) => `${base}${extension}`),
    ...INDEX_FILES.map((name) => join(base, name))];
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return { resolved: true, target: toPosix(relative(root, candidate)) };
      }
    } catch {
      // Keep searching: a broken symlink is simply an unresolved import.
    }
  }
  return { resolved: false, target: toPosix(relative(root, base)) };
}

function makeViolation(code, file, message, details = {}) {
  return {
    code,
    file,
    line: details.line ?? null,
    specifier: details.specifier ?? null,
    target: details.target ?? null,
    chain: details.chain ?? null,
    message,
  };
}

function buildEdge(root, from, fromInfo, reference) {
  const base = {
    from,
    fromLayer: fromInfo.layer,
    kind: reference.kind,
    line: reference.line ?? null,
    specifier: reference.specifier ?? null,
  };
  if (reference.unresolved) {
    return { ...base, local: false, unresolvedDynamic: true, to: null, toLayer: null, resolved: false };
  }
  if (!isRelativeSpecifier(reference.specifier)) {
    return { ...base, local: false, unresolvedDynamic: false, to: null, toLayer: null, resolved: true };
  }
  const resolution = resolveLocalSpecifier(root, from, reference.specifier);
  return {
    ...base,
    local: true,
    unresolvedDynamic: false,
    to: resolution.target,
    toLayer: classifyFile(resolution.target).layer,
    resolved: resolution.resolved,
  };
}

function edgeLabel(edge) {
  const location = edge.line ? `${edge.from}:${edge.line}` : edge.from;
  const verb = edge.kind === "dynamic-import" ? "import()" : edge.kind;
  const target = edge.to ?? edge.specifier ?? "<dynamic expression>";
  return `${location} ${verb} ${JSON.stringify(edge.specifier ?? target)} -> ${target}`;
}

function evaluateEdge(edge) {
  const violations = [];
  const push = (code, message) => violations.push(makeViolation(code, edge.from, message, {
    line: edge.line,
    specifier: edge.specifier,
    target: edge.to,
    chain: edge.to ? [edge.from, edge.to] : [edge.from, edge.specifier ?? "<dynamic expression>"],
  }));
  const layer = edge.fromLayer;

  if (edge.unresolvedDynamic) {
    if (layer === LAYERS.DOMAIN || layer === LAYERS.APPLICATION || layer === LAYERS.INFRASTRUCTURE
      || layer === LAYERS.ADAPTERS || layer === LAYERS.COMPOSITION || layer === LAYERS.DSH_MAIL) {
      if (!isCliScriptDispatch(edge.from)) {
        push("UNRESOLVED_DYNAMIC_IMPORT", `${edgeLabel(edge)}: dynamic import needs a literal specifier so the dependency direction can be verified`);
      }
    }
    return violations;
  }

  if (edge.local) {
    if (!edge.resolved) {
      if (layer === LAYERS.DOMAIN || layer === LAYERS.APPLICATION || layer === LAYERS.INFRASTRUCTURE
        || layer === LAYERS.ADAPTERS || layer === LAYERS.COMPOSITION || layer === LAYERS.DSH_MAIL) {
        push("UNRESOLVED_LOCAL_IMPORT", `${edgeLabel(edge)}: local import does not resolve to a file`);
      }
    }

    if (layer === LAYERS.DOMAIN) {
      if (edge.toLayer !== LAYERS.DOMAIN) {
        push("DOMAIN_LAYER_ESCAPE", `${edgeLabel(edge)}: src/domain/** may only import src/domain/** (got ${edge.toLayer})`);
      }
    } else if (layer === LAYERS.APPLICATION) {
      if (edge.toLayer !== LAYERS.DOMAIN && edge.toLayer !== LAYERS.APPLICATION) {
        push("APPLICATION_LAYER_ESCAPE", `${edgeLabel(edge)}: src/application/** may only import src/domain/** and src/application/** (got ${edge.toLayer})`);
      }
    } else if (layer === LAYERS.INFRASTRUCTURE) {
      if (edge.toLayer !== LAYERS.DOMAIN && edge.toLayer !== LAYERS.INFRASTRUCTURE) {
        push("INFRASTRUCTURE_LAYER_ESCAPE", `${edgeLabel(edge)}: src/infrastructure/** may only import src/domain/** and src/infrastructure/** (got ${edge.toLayer})`);
      }
    } else if (layer === LAYERS.ADAPTERS) {
      if (edge.toLayer === LAYERS.ADAPTERS) {
        const fromGroup = adapterGroupOf(edge.from);
        const toGroup = adapterGroupOf(edge.to);
        if (fromGroup !== toGroup && fromGroup !== ADAPTER_SHARED_GROUP && toGroup !== ADAPTER_SHARED_GROUP) {
          push("ADAPTER_CROSS_IMPORT", `${edgeLabel(edge)}: adapters/${fromGroup} may not import adapters/${toGroup} (cross-adapter import)`);
        }
      } else if (edge.toLayer !== LAYERS.APPLICATION && edge.toLayer !== LAYERS.DOMAIN && edge.toLayer !== LAYERS.COMPOSITION) {
        const transitionalLegacy = edge.toLayer === LAYERS.LEGACY && isLegacyAdapterDependency(edge.to);
        const transitionalTooling = edge.toLayer === LAYERS.TOOLING && isTransitionalToolingDependency(edge.to);
        if (!transitionalLegacy && !transitionalTooling) {
          push("ADAPTER_LAYER_ESCAPE", `${edgeLabel(edge)}: src/adapters/** may only import application/domain/composition, the same adapter group or P3-04 legacy modules (got ${edge.toLayer})`);
        }
      }
    } else if (layer === LAYERS.COMPOSITION) {
      if (edge.toLayer !== LAYERS.DOMAIN && edge.toLayer !== LAYERS.APPLICATION
        && edge.toLayer !== LAYERS.INFRASTRUCTURE && edge.toLayer !== LAYERS.COMPOSITION) {
        push("COMPOSITION_LAYER_ESCAPE", `${edgeLabel(edge)}: src/composition/** may only import domain/application/infrastructure/composition (got ${edge.toLayer})`);
      }
    } else if (layer === LAYERS.DSH_MAIL) {
      if (!edge.to.startsWith("packages/dsh-mail/")) {
        push("DSH_MAIL_DEEP_INTERNAL_IMPORT", `${edgeLabel(edge)}: packages/dsh-mail must not reach into internal repository modules; use the zymail CLI or its stable public entrypoint`);
      }
    }
    return violations;
  }

  // External (bare) specifiers.
  const specifier = edge.specifier;
  if (layer === LAYERS.DOMAIN) {
    if (isNodeBuiltin(specifier)) {
      if (!isPureNodeBuiltin(specifier)) {
        push("DOMAIN_EXTERNAL_DEPENDENCY", `${edgeLabel(edge)}: src/domain/** may only use pure Node built-ins (${[..."crypto", "url", "util", "buffer", "path"].join(", ")}, ...), not ${specifier}`);
      }
    } else {
      push("DOMAIN_EXTERNAL_DEPENDENCY", `${edgeLabel(edge)}: src/domain/** has zero framework/external dependencies`);
    }
  } else if (layer === LAYERS.APPLICATION) {
    if (isFastifySpecifier(specifier)) {
      push("APPLICATION_HTTP_FRAMEWORK", `${edgeLabel(edge)}: src/application/** may not import fastify or handle HTTP request/response objects`);
    } else if (!isPureNodeBuiltin(specifier)) {
      push("APPLICATION_EXTERNAL_DEPENDENCY", `${edgeLabel(edge)}: src/application/** may only import src/domain/**, src/application/** and pure Node built-ins`);
    }
  } else if (layer === LAYERS.INFRASTRUCTURE) {
    if (isFastifySpecifier(specifier)) {
      push("INFRASTRUCTURE_HTTP_FRAMEWORK", `${edgeLabel(edge)}: src/infrastructure/** is for driven adapters; fastify belongs to an adapter`);
    }
  } else if (layer === LAYERS.COMPOSITION) {
    if (isFastifySpecifier(specifier)) {
      push("COMPOSITION_HTTP_FRAMEWORK", `${edgeLabel(edge)}: src/composition/** must not import fastify request/response objects`);
    }
  } else if (layer === LAYERS.DSH_MAIL) {
    if (isSqliteSpecifier(specifier)) {
      push("DSH_MAIL_SQLITE_IMPORT", `${edgeLabel(edge)}: packages/dsh-mail must not open SQLite directly`);
    } else if (isNodeBuiltin(specifier)) {
      // Node built-ins are available to the plugin host runtime.
    } else if (ZYMAIL_PUBLIC_ENTRYPOINTS.has(specifier)) {
      // Stable public zymail entrypoint.
    } else if (specifier.startsWith("zymail/") || specifier === "src" || specifier.startsWith("src/") || specifier.includes("/src/")) {
      push("DSH_MAIL_DEEP_INTERNAL_IMPORT", `${edgeLabel(edge)}: ${specifier} is not a stable zymail public entrypoint`);
    } else {
      // The DSH client module is loaded by the host loader (`react` is injected);
      // third-party host modules are not an internal-layer reach. Only SQLite
      // access and deep repository imports are forbidden by the policy.
    }
  }
  return violations;
}

/** Adjacency for the headless approval-grant reachability check. The explicit
 * `zy-mail webui` UI-launcher edge is exempt (see isUiLauncherEdge in policy). */
export function buildAdjacency(edges) {
  const adjacency = new Map();
  for (const edge of edges) {
    if (!edge.to) continue;
    // `zy-mail webui` launches the protected UI; see isUiLauncherEdge.
    if (isUiLauncherEdge(edge.from, edge.to)) continue;
    if (!adjacency.has(edge.from)) adjacency.set(edge.from, new Set());
    adjacency.get(edge.from).add(edge.to);
  }
  return adjacency;
}

/** Shortest import chain from `start` to any approval-grant module, or null. */
export function findApprovalGrantChain(adjacency, start) {
  if (isApprovalGrantModule(start)) return [start];
  const queue = [[start]];
  const seen = new Set([start]);
  while (queue.length > 0) {
    const chain = queue.shift();
    const node = chain.at(-1);
    for (const next of adjacency.get(node) ?? []) {
      if (seen.has(next)) continue;
      const nextChain = [...chain, next];
      if (isApprovalGrantModule(next)) return nextChain;
      seen.add(next);
      queue.push(nextChain);
    }
  }
  return null;
}

/**
 * Analyze the repository (or a fixture root) and return the dependency graph,
 * per-file classifications and all matrix violations.
 */
export function analyzeDependencyGraph({ root = DEFAULT_ROOT, files = null } = {}) {
  const absoluteRoot = resolve(root);
  const discovered = (files ? [...files] : discoverSourceFiles(absoluteRoot))
    .map(normalizeRelative)
    .sort();
  const classifications = new Map();
  for (const file of discovered) classifications.set(file, classifyFile(file));

  const edges = [];
  const violations = [];
  for (const from of discovered) {
    let source;
    try {
      source = readFileSync(join(absoluteRoot, from), "utf8");
    } catch {
      continue;
    }
    const tokens = tokenize(source);
    const fromInfo = classifications.get(from);
    for (const reference of extractModuleReferences(tokens)) {
      edges.push(buildEdge(absoluteRoot, from, fromInfo, reference));
    }
    if (fromInfo.layer === LAYERS.DOMAIN || fromInfo.layer === LAYERS.APPLICATION || fromInfo.layer === LAYERS.COMPOSITION) {
      const code = fromInfo.layer === LAYERS.COMPOSITION ? "COMPOSITION_PROCESS_ARGV"
        : fromInfo.layer === LAYERS.APPLICATION ? "APPLICATION_PROCESS_ARGV" : "DOMAIN_PROCESS_ARGV";
      for (const line of findProcessArgvLines(tokens)) {
        violations.push(makeViolation(code, from, `${from}:${line} reads process.argv; ${fromInfo.layer} must be driven by explicit input`, {
          line,
          chain: [from],
        }));
      }
    }
    if (fromInfo.layer === LAYERS.APPLICATION) {
      for (const line of findHttpRequestResponseLines(tokens)) {
        violations.push(makeViolation("APPLICATION_HTTP_REQUEST_RESPONSE", from,
          `${from}:${line} uses an HTTP Request/Response object; application use cases must accept plain DTOs`, {
            line,
            chain: [from],
          }));
      }
    }
  }

  for (const edge of edges) {
    violations.push(...evaluateEdge(edge));
    if (edge.to && isApprovalGrantModule(edge.to) && !isUiContainer(edge.from)) {
      violations.push(makeViolation("APPROVAL_GRANT_ESCAPE", edge.from,
        `${edgeLabel(edge)}: only ${UI_CONTAINER_PATH} may assemble the ApproveDraft grant use case`, {
          line: edge.line,
          specifier: edge.specifier,
          target: edge.to,
          chain: [edge.from, edge.to],
        }));
    }
    if (isHeadlessScope(edge.from) && edge.to === UI_CONTAINER_PATH) {
      violations.push(makeViolation("HEADLESS_UI_CONTAINER_IMPORT", edge.from,
        `${edgeLabel(edge)}: a headless root must not import the protected UI composition root`, {
          line: edge.line,
          specifier: edge.specifier,
          target: edge.to,
          chain: [edge.from, edge.to],
        }));
    }
  }

  const adjacency = buildAdjacency(edges);
  for (const file of discovered) {
    if (!isHeadlessScope(file)) continue;
    if (classifications.get(file).layer === LAYERS.TEST) continue;
    const chain = findApprovalGrantChain(adjacency, file);
    if (!chain) continue;
    violations.push(makeViolation("HEADLESS_APPROVAL_GRANT_REACHABLE", file,
      `headless root reaches the ApproveDraft grant use case: ${chain.join(" -> ")}`, {
        target: chain.at(-1),
        chain,
      }));
  }

  const filesByLayer = {};
  for (const info of classifications.values()) filesByLayer[info.layer] = (filesByLayer[info.layer] ?? 0) + 1;
  const kinds = { import: 0, export: 0, "dynamic-import": 0, require: 0 };
  let localEdges = 0;
  for (const edge of edges) {
    kinds[edge.kind] = (kinds[edge.kind] ?? 0) + 1;
    if (edge.local) localEdges += 1;
  }

  return {
    ok: violations.length === 0,
    root: absoluteRoot,
    files: discovered,
    classifications,
    edges,
    violations,
    stats: {
      files: discovered.length,
      edges: edges.length,
      localEdges,
      externalEdges: edges.length - localEdges,
      filesByLayer,
      kinds,
    },
  };
}

/** Legacy `src/**` files that do not match a planned layer yet. */
export function findUnplannedLegacyFiles(result) {
  return result.files.filter((file) => {
    const info = result.classifications.get(file);
    return info?.layer === LAYERS.LEGACY && (!info.plannedLayers || info.plannedLayers.length === 0);
  });
}

export function formatReport(result) {
  const { stats } = result;
  const layerSummary = Object.entries(stats.filesByLayer)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([layer, count]) => `${layer} ${count}`)
    .join(", ");
  const lines = [
    `Clean Architecture dependency gate — ${stats.files} files, ${stats.edges} edges (${stats.localEdges} local, ${stats.externalEdges} external; `
      + `import ${stats.kinds.import}, export ${stats.kinds.export}, dynamic ${stats.kinds["dynamic-import"]}, require ${stats.kinds.require})`,
    `  layers: ${layerSummary}`,
  ];
  if (result.ok) {
    lines.push("  ✔ 0 violations — All imports OK");
    return lines.join("\n");
  }
  lines.push(`  ✗ ${result.violations.length} violation(s)`);
  for (const violation of result.violations) {
    lines.push(`    [${violation.code}] ${violation.message}`);
    if (violation.chain && violation.chain.length > 1) {
      lines.push(`        chain: ${violation.chain.join(" -> ")}`);
    }
  }
  return lines.join("\n");
}
