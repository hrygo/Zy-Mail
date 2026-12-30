import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseAst } from "vite";

const root = resolve(process.cwd(), "webui/src");
const tokensCss = readFileSync(join(root, "styles/tokens.css"), "utf8");
const indexCss = readFileSync(join(root, "index.css"), "utf8");
const todayCss = readFileSync(join(root, "styles/today.css"), "utf8");
const workbenchCss = readFileSync(join(root, "styles/workbench.css"), "utf8");

type CssVisualFinding = {
  category: "color" | "gradient" | "radius" | "shadow";
  file: string;
  line: number;
  selector: string;
  property: string;
  value: string;
};

type JsxStyleVisualFinding = {
  category: "color" | "gradient" | "radius" | "shadow";
  file: string;
  line: number;
  property: string;
  value: string;
};

const jsxAuditRelativeFiles = [
  "App.tsx",
  "components/ActionItemsPanel.tsx",
  "components/AgentPromptAction.tsx",
  "components/Badge.tsx",
  "components/CommandPalette.tsx",
  "components/ComposeMailView.tsx",
  "components/ConfirmModal.tsx",
  "components/ContactHeader.tsx",
  "components/Header.tsx",
  "components/ImageLightbox.tsx",
  "components/MailboxListPanel.tsx",
  "components/MailDetail.tsx",
  "components/MailComposeActions.tsx",
  "components/MailDraftsPanel.tsx",
  "components/SearchView.tsx",
  "components/SoftwareUpdateModal.tsx",
  "components/ThreadDetail.tsx",
  "components/TodayPanel.tsx",
  "components/TodayWorkDetail.tsx",
  "components/RecipientPicker.tsx",
  "components/ServiceStatusPanel.tsx",
  "components/SettingsPanel.tsx",
  "components/SyncToast.tsx",
  "components/ThreadTimeline.tsx",
  "components/TodaySnoozeMenu.tsx",
  "components/TodayPlanDrawer.tsx",
  "components/TodayWorkList.tsx",
  "components/TrackProgressForm.tsx",
  "workspace/KnowledgeLibrary.tsx",
  "workspace/KnowledgePolicySettings.tsx",
  "workspace/KnowledgeWorkbench.tsx",
];

const cssColorNames = new Set(`
  aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood
  cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray
  darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen
  darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue
  firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew
  hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan
  lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray
  lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue
  mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred
  midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid
  palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple
  rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue
  slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white
  whitesmoke yellow yellowgreen transparent
`.trim().split(/\s+/));

const colorProperties = new Set([
  "accent-color",
  "background",
  "background-color",
  "background-image",
  "border",
  "border-bottom",
  "border-bottom-color",
  "border-color",
  "border-left",
  "border-left-color",
  "border-right",
  "border-right-color",
  "border-top",
  "border-top-color",
  "caret-color",
  "color",
  "fill",
  "filter",
  "mask-image",
  "outline",
  "outline-color",
  "stroke",
  "text-decoration-color",
  "-webkit-mask-image",
  "-webkit-text-fill-color",
]);

const colorFunctionPattern = /^(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color)\s*\(/i;
const colorLiteralPattern = /#[\da-f]{3,8}\b|\b(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color)\s*\([^)]*\)|\b[a-z]+\b/gi;

function maskCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
}

function hasRawColor(value: string): boolean {
  const withoutTokenReferences = value
    .replace(/var\(\s*--[a-zA-Z0-9_-]+\s*\)/g, "")
    .replace(/url\([^)]*\)/gi, "");
  return [...withoutTokenReferences.matchAll(colorLiteralPattern)].some(([literal]) => {
    const normalized = literal.toLowerCase();
    if (normalized === "currentcolor") return false;
    if (normalized.startsWith("#") || colorFunctionPattern.test(normalized)) return true;
    return cssColorNames.has(normalized);
  });
}

function isManagedRadius(value: string): boolean {
  const normalized = value.replace(/!important\s*$/i, "").trim();
  if (/^(?:0(?:px|em|rem|%)?\s*){1,4}$/i.test(normalized)) return true;
  if (/^(?:50%|9999px)$/i.test(normalized)) return true;
  return /^(?:(?:0(?:px|em|rem|%)?|var\(\s*--radius-(?:xs|sm|md|lg|xl|full)\s*\))\s*){1,4}$/i.test(normalized);
}

function isManagedShadow(value: string): boolean {
  if (/^drop-shadow\(\s*var\(\s*--[a-zA-Z0-9_-]+\s*\)\s*\)$/i.test(value.trim())) return true;
  const normalized = value.replace(/!important\s*$/i, "").trim();
  if (normalized.toLowerCase() === "none") return true;
  return normalized
    .replace(/var\(\s*--[a-zA-Z0-9_-]+\s*\)/g, "")
    .replace(/[\s,]+/g, "") === "";
}

/**
 * Gradients must come from a named `--gradient-*` recipe so their stops stay in the token
 * file under the gradient contrast audits. A bare `linear-gradient(...)` that only happens to
 * use `var(...)` stops is an unmanaged recipe and is reported.
 */
function isManagedGradient(value: string): boolean {
  const normalized = value.replace(/!important\s*$/i, "").trim();
  return /^(?:-webkit-)?var\(\s*--gradient-[a-zA-Z0-9_-]+\s*\)$/i.test(normalized);
}

function isEmailContentDeclaration(selector: string, property: string): boolean {
  const groups = selector.split(",");
  return groups.length > 0 && groups.every((part) => {
    const normalized = part.trim();
    return /(?:^|[>+~\s])\.rich-email-body(?=[>+~\s])/.test(normalized)
      || (normalized === ".rich-email-body" && property === "color");
  });
}

function findCssVisualViolations(css: string, file: string): CssVisualFinding[] {
  const source = maskCssComments(css);
  const findings: CssVisualFinding[] = [];
  const rulePattern = /([^{}]+)\{([^{}]*)\}/gs;
  let rule: RegExpExecArray | null;

  while ((rule = rulePattern.exec(source))) {
    const selector = rule[1].trim();

    const bodyStart = rule.index + rule[0].indexOf("{") + 1;
    const declarationPattern = /(--[a-zA-Z0-9_-]+|[a-z-]+)\s*:\s*([^;{}]+)\s*(?:;|$)/gim;
    let declaration: RegExpExecArray | null;
    while ((declaration = declarationPattern.exec(rule[2]))) {
      const property = declaration[1].toLowerCase();
      const value = declaration[2].trim();
      if (isEmailContentDeclaration(selector, property)) continue;
      const offset = bodyStart + declaration.index + declaration[0].indexOf(declaration[1]);
      const line = source.slice(0, offset).split("\n").length;
      const push = (category: CssVisualFinding["category"]) => findings.push({
        category,
        file,
        line,
        selector,
        property,
        value,
      });

      if ((colorProperties.has(property) || (property.startsWith("--") && /(?:color|surface|text|background|border|accent|foreground)/i.test(property)))
        && hasRawColor(value)) {
        push("color");
      }

      if (["background", "background-image", "mask-image", "-webkit-mask-image"].includes(property)
        && /gradient\(/i.test(value)
        && !isManagedGradient(value)) {
        push("gradient");
      }

      if ((property === "box-shadow" || property === "text-shadow"
        || (property === "filter" && /drop-shadow\(/i.test(value))
        || (property.startsWith("--") && /shadow/i.test(property)))
        && !isManagedShadow(value)) {
        push("shadow");
      }

      if ((property === "border-radius" || (property.startsWith("--") && /radius/i.test(property))) && !isManagedRadius(value)) {
        const bodyPrefix = css.slice(bodyStart, bodyStart + declaration.index + declaration[0].indexOf(declaration[1]));
        const hasDocumentedAsymmetricException = /\/\*\s*token-audit-exception:\s*radius-asymmetric\s+-\s*[^*]+\*\/\s*$/i.test(bodyPrefix);
        if (!hasDocumentedAsymmetricException) push("radius");
      }
    }
  }

  return findings;
}

function getCssAuditFiles(): string[] {
  return listSourceFiles(root)
    .filter((file) => file.endsWith(".css") && !file.endsWith("/styles/tokens.css"))
    .sort();
}

function listSourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? listSourceFiles(path) : [path];
  });
}

type JsxAstNode = {
  type: string;
  start?: number;
  name?: string | JsxAstNode;
  value?: unknown;
  key?: JsxAstNode;
  kind?: string;
  declarations?: unknown[];
  id?: JsxAstNode;
  init?: JsxAstNode;
  argument?: JsxAstNode;
  properties?: unknown[];
  attributes?: unknown[];
  openingElement?: JsxAstNode;
  expression?: JsxAstNode;
  expressions?: unknown[];
  quasis?: Array<{ value?: { cooked?: string; raw?: string } }>;
};

function isJsxAstNode(value: unknown): value is JsxAstNode {
  return typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";
}

function getStaticStylePropertyName(key: JsxAstNode | undefined): string | undefined {
  if (!key) return undefined;
  if (key.type === "Identifier" && typeof key.name === "string") return key.name;
  if (key.type === "Literal" && typeof key.value === "string") return key.value;
  return undefined;
}

function getJsxIdentifierName(value: string | JsxAstNode | undefined): string | undefined {
  if (typeof value === "string") return value;
  return value?.type === "JSXIdentifier" && typeof value.name === "string" ? value.name : undefined;
}

function collectStaticJsxStyleValues(expression: JsxAstNode): string[] {
  const values: string[] = [];
  const visit = (node: unknown) => {
    if (!isJsxAstNode(node)) return;
    if (node.type === "Literal") {
      if (typeof node.value === "string") values.push(node.value);
      else if (typeof node.value === "number") values.push(`${node.value}px`);
      return;
    }
    if (node.type === "TemplateElement" && typeof node.value === "object" && node.value !== null
      && "raw" in node.value && typeof node.value.raw === "string") {
      values.push(node.value.raw);
      return;
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(visit);
      else visit(value);
    }
  };
  visit(expression);
  return values;
}

function unwrapStyleExpression(expression: JsxAstNode): JsxAstNode {
  let current = expression;
  while (["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "ParenthesizedExpression"].includes(current.type)
    && isJsxAstNode(current.expression)) {
    current = current.expression;
  }
  return current;
}

function findJsxStyleVisualViolations(source: string, file: string): JsxStyleVisualFinding[] {
  const sourceFile = parseAst(source, { lang: "tsx", astType: "ts", range: true }, file);
  const findings: JsxStyleVisualFinding[] = [];
  const constObjectsByName = new Map<string, Array<JsxAstNode | undefined>>();
  const collectStyleDeclarations = (node: unknown) => {
    if (!isJsxAstNode(node)) return;
    if (node.type === "VariableDeclaration" && node.kind === "const") {
      for (const declaration of node.declarations ?? []) {
        if (!isJsxAstNode(declaration) || !isJsxAstNode(declaration.id)
          || declaration.id.type !== "Identifier" || typeof declaration.id.name !== "string") continue;
        const initializer = isJsxAstNode(declaration.init) ? unwrapStyleExpression(declaration.init) : undefined;
        const candidates = constObjectsByName.get(declaration.id.name) ?? [];
        candidates.push(initializer?.type === "ObjectExpression" ? initializer : undefined);
        constObjectsByName.set(declaration.id.name, candidates);
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(collectStyleDeclarations);
      else collectStyleDeclarations(value);
    }
  };
  collectStyleDeclarations(sourceFile);
  const staticStyleObjects = new Map<string, JsxAstNode>();
  for (const [name, candidates] of constObjectsByName) {
    if (candidates.length === 1 && candidates[0]) staticStyleObjects.set(name, candidates[0]);
  }
  const push = (property: string, value: string, start: number | undefined, category: JsxStyleVisualFinding["category"]) => {
    findings.push({
      category,
      file,
      line: source.slice(0, start ?? 0).split("\n").length,
      property,
      value,
    });
  };

  const inspectStyleObject = (object: JsxAstNode, visited = new Set<JsxAstNode>()) => {
    if (visited.has(object)) return;
    visited.add(object);
    for (const entry of object.properties ?? []) {
      if (!isJsxAstNode(entry)) continue;
      if (entry.type === "SpreadElement" && isJsxAstNode(entry.argument)) {
        const spread = unwrapStyleExpression(entry.argument);
        if (spread.type === "ObjectExpression") {
          inspectStyleObject(spread, visited);
        } else if (spread.type === "Identifier" && typeof spread.name === "string") {
          const referenced = staticStyleObjects.get(spread.name);
          if (referenced) inspectStyleObject(referenced, visited);
        }
        continue;
      }
      if (entry.type !== "Property" || !isJsxAstNode(entry.value)) continue;
      const property = getStaticStylePropertyName(entry.key);
      const values = collectStaticJsxStyleValues(entry.value);
      if (!property || values.length === 0) continue;

      const cssProperty = property.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`).toLowerCase();
      const isColorProperty = colorProperties.has(cssProperty)
        || (cssProperty.startsWith("--") && /(?:color|surface|text|background|border|accent|foreground)/i.test(cssProperty));
      for (const value of values) {
        if (isColorProperty && hasRawColor(value)) {
          push(property, value, entry.start, "color");
        }

        if (["background", "background-image", "mask-image", "-webkit-mask-image"].includes(cssProperty)
          && /gradient\(/i.test(value)
          && !isManagedGradient(value)) {
          push(property, value, entry.start, "gradient");
        }

        if ((["box-shadow", "text-shadow"].includes(cssProperty)
          || (cssProperty === "filter" && /drop-shadow\(/i.test(value)))
          && !isManagedShadow(value)) {
          push(property, value, entry.start, "shadow");
        }

        if (cssProperty === "border-radius" && !isManagedRadius(value)) {
          push(property, value, entry.start, "radius");
        }
      }
    }
  };

  const visit = (node: unknown) => {
    if (!isJsxAstNode(node)) return;
    if (node.type === "JSXAttribute" && getJsxIdentifierName(node.name) === "style"
      && isJsxAstNode(node.value) && node.value.type === "JSXExpressionContainer"
      && isJsxAstNode(node.value.expression)) {
      const styleExpression = unwrapStyleExpression(node.value.expression);
      if (styleExpression.type === "ObjectExpression") {
        inspectStyleObject(styleExpression);
      } else if (styleExpression.type === "Identifier" && typeof styleExpression.name === "string") {
        const referenced = staticStyleObjects.get(styleExpression.name);
        if (referenced) inspectStyleObject(referenced);
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(visit);
      else visit(value);
    }
  };

  visit(sourceFile);
  return findings;
}

/**
 * Object-literal keys that carry a visual color in app code. Helper maps such as
 * `getStateColor()` return `{ bg, fg, border }` objects that never appear as a JSX `style`
 * attribute, so the style-object audit alone would miss them.
 */
const moduleColorKeys = new Set([
  "bg",
  "fg",
  "color",
  "colour",
  "foreground",
  "surface",
  "background",
  "backgroundcolor",
  "backgroundimage",
  "border",
  "bordercolor",
  "bordertopcolor",
  "borderrightcolor",
  "borderbottomcolor",
  "borderleftcolor",
  "fill",
  "stroke",
  "outline",
  "outlinecolor",
  "boxshadow",
  "textshadow",
  "caretcolor",
  "accentcolor",
  "textdecorationcolor",
]);

function normalizeStyleKey(key: string): string {
  return key.replace(/[^a-z0-9]/gi, "").toLowerCase();
}

/** Flags raw colors in any object literal whose key names a known visual color slot. */
function findModuleColorLiteralViolations(source: string, file: string): JsxStyleVisualFinding[] {
  const sourceFile = parseAst(source, { lang: "tsx", astType: "ts", range: true }, file);
  const findings: JsxStyleVisualFinding[] = [];

  const visit = (node: unknown) => {
    if (!isJsxAstNode(node)) return;
    if (node.type === "ObjectExpression") {
      for (const entry of node.properties ?? []) {
        if (!isJsxAstNode(entry) || entry.type !== "Property" || !isJsxAstNode(entry.value)) continue;
        const property = getStaticStylePropertyName(entry.key);
        if (!property || !moduleColorKeys.has(normalizeStyleKey(property))) continue;
        for (const value of collectStaticJsxStyleValues(entry.value)) {
          if (!hasRawColor(value)) continue;
          findings.push({
            category: "color",
            file,
            line: source.slice(0, entry.start ?? 0).split("\n").length,
            property,
            value,
          });
        }
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(visit);
      else visit(value);
    }
  };

  visit(sourceFile);
  return findings;
}

/** Variable names that hold visual values: palettes, gradient lists, tint maps. */
const visualCollectionNamePattern = /(?:color|colour|palette|gradient|tint)/i;

function collectStaticStringEntries(node: unknown): Array<{ value: string; offset: number }> {
  if (!isJsxAstNode(node)) return [];
  if ((node.type === "StringLiteral" || node.type === "Literal") && typeof node.value === "string") {
    return [{ value: node.value, offset: node.start ?? 0 }];
  }
  if (node.type === "TemplateLiteral" && Array.isArray(node.expressions) && node.expressions.length === 0) {
    const cooked = node.quasis?.[0]?.value?.cooked ?? node.quasis?.[0]?.value?.raw;
    return typeof cooked === "string" ? [{ value: cooked, offset: node.start ?? 0 }] : [];
  }
  return Object.values(node).flatMap((child) => {
    if (Array.isArray(child)) return child.flatMap((entry) => collectStaticStringEntries(entry));
    return child && typeof child === "object" ? collectStaticStringEntries(child) : [];
  });
}

/**
 * Palettes and gradient lists are plain arrays of CSS strings, so neither the JSX style-object audit
 * nor the helper-object audit walks them. Every static string in a visually named collection must be
 * a token reference instead of a literal color or a hand-written gradient recipe.
 */
function findVisualStringCollectionViolations(source: string, file: string): JsxStyleVisualFinding[] {
  const sourceFile = parseAst(source, { lang: "tsx", astType: "ts", range: true }, file);
  const findings: JsxStyleVisualFinding[] = [];

  const visit = (node: unknown) => {
    if (!isJsxAstNode(node)) return;
    if (node.type === "VariableDeclarator"
      && isJsxAstNode(node.id) && node.id.type === "Identifier"
      && typeof node.id.name === "string" && visualCollectionNamePattern.test(node.id.name)) {
      for (const entry of collectStaticStringEntries(node.init)) {
        const category = /gradient\s*\(/i.test(entry.value)
          ? "gradient"
          : (hasRawColor(entry.value) ? "color" : null);
        if (!category) continue;
        findings.push({
          category,
          file,
          line: source.slice(0, entry.offset).split("\n").length,
          property: node.id.name,
          value: entry.value,
        });
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(visit);
      else visit(value);
    }
  };

  visit(sourceFile);
  return findings;
}

/** Combined audit for one module: JSX style objects, helper-returned color objects, and visual string lists. */
function findTsxVisualViolations(source: string, file: string): JsxStyleVisualFinding[] {
  const merged = [
    ...findJsxStyleVisualViolations(source, file),
    ...findModuleColorLiteralViolations(source, file),
    ...findVisualStringCollectionViolations(source, file),
  ];
  const seen = new Set<string>();
  return merged.filter((finding) => {
    const key = [finding.category, finding.line, finding.property, finding.value].join("|");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function getJsxAuditFiles(): string[] {
  return jsxAuditRelativeFiles.map((file) => join(root, file));
}

const allDeclaredTokens = new Set(
  [...`${tokensCss}\n${indexCss}`.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((match) => match[1]),
);

function parseTokenMap(block: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const match of block.matchAll(/(--[a-zA-Z0-9_-]+)\s*:\s*([^;]+);/g)) {
    map.set(match[1], match[2].trim());
  }
  return map;
}

function resolveColorFromMap(token: string, map: Map<string, string>, seen = new Set<string>()): string {
  if (seen.has(token)) throw new Error(`Circular color token reference: ${token}`);
  const declaration = map.get(token);
  if (!declaration) throw new Error(`Missing color token: ${token}`);
  const hex = declaration.match(/^#[0-9a-f]{6}$/i)?.[0];
  if (hex) return hex;
  const alias = declaration.match(/var\(\s*(--[a-zA-Z0-9_-]+)/)?.[1];
  if (!alias) throw new Error(`Unsupported color token value: ${token} = ${declaration}`);
  seen.add(token);
  return resolveColorFromMap(alias, map, seen);
}

function contrastRatioFromMap(foreground: string, background: string, map: Map<string, string>): number {
  const luminance = (token: string) => {
    const hex = resolveColorFromMap(token, map).slice(1);
    const channels = [0, 2, 4].map((offset) => parseInt(hex.slice(offset, offset + 2), 16) / 255);
    const linear = channels.map((channel) => channel <= 0.04045
      ? channel / 12.92
      : ((channel + 0.055) / 1.055) ** 2.4);
    return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
  };
  const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (values[0] + 0.05) / (values[1] + 0.05);
}

function extractThemeBlocks(css: string): {
  rootBlock: string;
  lightBlock: string;
  darkAttrBlock: string;
  darkMediaBlock: string;
  topLevelSelectors: string[];
} {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rootMatch = clean.match(/(?:^|\n)\s*:root\s*\{([\s\S]*?)\n\}/);
  const lightMatch = clean.match(/:root\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/);
  const darkAttrMatch = clean.match(/:root\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/);
  const darkMediaMatch = clean.match(/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)\s*\{([\s\S]*?)\n\s*\}\s*\n\}/);
  const topLevelSelectors: string[] = [];
  let depth = 0;
  let buf = "";
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (ch === "{") {
      if (depth === 0) topLevelSelectors.push(buf.trim().replace(/\s+/g, " "));
      depth += 1;
      buf = "";
    } else if (ch === "}") {
      depth -= 1;
      buf = "";
    } else if (depth === 0) {
      buf += ch;
    }
  }
  return {
    rootBlock: rootMatch?.[1] ?? "",
    lightBlock: lightMatch?.[1] ?? "",
    darkAttrBlock: darkAttrMatch?.[1] ?? "",
    darkMediaBlock: darkMediaMatch?.[1] ?? "",
    topLevelSelectors,
  };
}

function resolveColor(token: string, seen = new Set<string>()): string {
  const { rootBlock } = extractThemeBlocks(tokensCss);
  return resolveColorFromMap(token, parseTokenMap(rootBlock), seen);
}

function contrastRatio(foreground: string, background: string): number {
  const { rootBlock } = extractThemeBlocks(tokensCss);
  return contrastRatioFromMap(foreground, background, parseTokenMap(rootBlock));
}

function readCssDeclaration(selector: string, property: string, stylesheet = todayCss): string {
  const escapedSelector = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const exactRule = stylesheet.match(new RegExp(`${escapedSelector}\\s*\\{([^}]*)\\}`))?.[1];
  const selectorIndex = stylesheet.indexOf(selector);
  const openingBrace = selectorIndex < 0 ? -1 : stylesheet.indexOf("{", selectorIndex);
  const closingBrace = openingBrace < 0 ? -1 : stylesheet.indexOf("}", openingBrace);
  const rule = exactRule ?? (openingBrace < 0 || closingBrace < 0 ? undefined : stylesheet.slice(openingBrace + 1, closingBrace));
  if (!rule) throw new Error(`CSS rule not found: ${selector}`);
  const declaration = rule.match(new RegExp(`${property}\\s*:\\s*([^;]+);`))?.[1].trim();
  if (!declaration) throw new Error(`${property} not found in ${selector}`);
  return declaration;
}

describe("Global Design Token Architecture & System Integrity", () => {
  it("detects raw visuals only in JSX style objects, not prose or mail template strings", () => {
    const findings = findJsxStyleVisualViolations(`
      const appButton = <button style={{
        color: "#123456",
        borderRadius: 7,
        boxShadow: "0 1px 2px rgba(0, 0, 0, 0.2)",
      }} />;
      const prose = <p>Use #123456, border-radius: 7px, and box-shadow: 0 1px 2px #000.</p>;
      const mailHtml = \`<div style="color:#fff; border-radius:7px; box-shadow:0 1px 2px #000">\`;
    `, "fixture.tsx");

    expect(findings.map(({ category, property }) => [category, property])).toEqual([
      ["color", "color"],
      ["radius", "borderRadius"],
      ["shadow", "boxShadow"],
    ]);
  });

  it("detects raw visuals inside conditional and template-interpolated JSX style values", () => {
    const findings = findJsxStyleVisualViolations(
      'const control = <button style={{ background: active ? "#123456" : "transparent", border: `1px solid ${active ? "#fedcba" : "#654321"}` }} />;',
      "fixture.tsx",
    );

    expect(findings.map(({ category, property }) => [category, property])).toEqual([
      ["color", "background"],
      ["color", "background"],
      ["color", "border"],
      ["color", "border"],
    ]);
  });

  it("follows referenced JSX style objects and TypeScript style assertions", () => {
    const findings = findJsxStyleVisualViolations(`
      const panelStyle = { color: "#123456" };
      const unrelated = { color: "#fedcba" };
      const typedStyle = { borderRadius: 7 } satisfies React.CSSProperties;
      const panel = <div style={panelStyle} />;
      const typed = <div style={{ ...typedStyle } as React.CSSProperties} />;
    `, "fixture.tsx");

    expect(findings.map(({ category, property }) => [category, property])).toEqual([
      ["color", "color"],
      ["radius", "borderRadius"],
    ]);
  });

  it("detects raw colors in helper-returned color objects, not only JSX style attributes", () => {
    const findings = findModuleColorLiteralViolations(`
      const STATE_COLORS: Record<string, { bg: string; fg: string }> = {
        healthy: { bg: "#f0fdf4", fg: "#166534" },
        failed: { bg: "var(--status-danger-bg)", fg: "var(--status-danger-fg)" },
      };
      function getStateColor(state: string) {
        return state === "healthy"
          ? { bg: "#fff1f2", fg: "#9f1239", border: "#fecdd3" }
          : { bg: "var(--status-neutral-bg)", fg: "var(--status-neutral-fg)", border: "var(--status-neutral-border)" };
      }
      const prose = { note: "use #123456", kind: "healthy" };
    `, "fixture.tsx");

    expect(findings.map(({ category, property, value }) => `${category} ${property}: ${value}`)).toEqual([
      "color bg: #f0fdf4",
      "color fg: #166534",
      "color bg: #fff1f2",
      "color fg: #9f1239",
      "color border: #fecdd3",
    ]);
  });

  it("detects raw colors and hand-written gradients in visually named string collections", () => {
    const findings = findVisualStringCollectionViolations(`
      const AVATAR_COLORS = [
        "linear-gradient(135deg, #10b981, #059669)",
        "var(--gradient-avatar-sky)",
      ];
      const notePalette = { warning: "#b45309" };
      const prose = "the code is #123456";
    `, "fixture.tsx");

    expect(findings.map(({ category, property, value }) => `${category} ${property}: ${value}`)).toEqual([
      "gradient AVATAR_COLORS: linear-gradient(135deg, #10b981, #059669)",
      "color notePalette: #b45309",
    ]);
  });

  it("audits app style objects in every planned TSX candidate", () => {
    const findings = getJsxAuditFiles().flatMap((file) => findTsxVisualViolations(
      readFileSync(file, "utf8"),
      file.replace(`${root}/`, ""),
    ));

    expect(findings.map(({ category, file, line, property, value }) => `${category} ${file}:${line} ${property}: ${value}`)).toEqual([]);
  });

  it("detects modern CSS color functions instead of allowing literals through the audit", () => {
    const findings = findCssVisualViolations(
      ".modern { color: oklch(60% 0.2 255); background: color(display-p3 1 0 0); border-color: color-mix(in srgb, #123456 40%, var(--color-white)); }",
      "fixture.css",
    );

    expect(findings.map(({ category, property }) => [category, property])).toEqual([
      ["color", "color"],
      ["color", "background"],
      ["color", "border-color"],
    ]);
  });

  it("detects un-managed color, radius, shadow, and gradient literals in CSS fixtures", () => {
    const findings = findCssVisualViolations(`
      .raw { color: #123456; border-radius: 7px; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2); }
      .gradient { background-image: linear-gradient(#fff, var(--color-slate-50)); }
      .stop-only-gradient { background: linear-gradient(var(--color-white), var(--color-slate-50)); }
      .token-gradient { background: var(--gradient-today-progress); }
      .filter { filter: drop-shadow(0 1px 2px #000); }
      .mail-content { color: #fff; }
      .rich-email-body { color: #0f172a; }
      .rich-email-body a { color: #1d4ed8; }
      .rich-email-body a, .app-owned-link { color: #123456; }
    `, "fixture.css");

    expect(findings.map(({ category, selector }) => [category, selector])).toEqual([
      ["color", ".raw"],
      ["radius", ".raw"],
      ["shadow", ".raw"],
      ["color", ".gradient"],
      ["gradient", ".gradient"],
      ["gradient", ".stop-only-gradient"],
      ["color", ".filter"],
      ["shadow", ".filter"],
      ["color", ".mail-content"],
      ["color", ".rich-email-body a, .app-owned-link"],
    ]);
  });

  it("allows tokenized values, true circles, zero radii, and documented asymmetric exceptions", () => {
    const findings = findCssVisualViolations(`
      .managed { color: var(--text-primary); border-radius: var(--radius-md); box-shadow: var(--shadow-sm); }
      .circle { border-radius: 50%; }
      .square { border-radius: 0; }
      .special {
        /* token-audit-exception: radius-asymmetric - required by the legacy speech-bubble tail */
        border-radius: 0 5px 5px 0;
      }
      .contextual { color: currentColor; }
    `, "fixture.css");

    expect(findings).toEqual([]);
  });

  it("audits managed CSS visuals while leaving email-body markup styling outside the app token boundary", () => {
    const findings = getCssAuditFiles().flatMap((file) => findCssVisualViolations(
      readFileSync(file, "utf8"),
      file.replace(`${root}/`, ""),
    ));

    expect({
      count: findings.length,
      byCategory: Object.fromEntries(["color", "gradient", "radius", "shadow"].map((category) => [
        category,
        findings.filter((finding) => finding.category === category).length,
      ])),
      sample: findings.map(({ category, file, line, selector, property, value }) =>
        `${category} ${file}:${line} ${selector} ${property}: ${value}`),
    }).toEqual({ count: 0, byCategory: { color: 0, gradient: 0, radius: 0, shadow: 0 }, sample: [] });
  }, 15_000);

  it("keeps every gradient recipe in the token file, consumed, and out of app stylesheets", () => {
    const declaredGradients = [...tokensCss.matchAll(/(--gradient-[a-zA-Z0-9_-]+)\s*:/g)].map((match) => match[1]);
    expect(declaredGradients.length).toBeGreaterThan(0);

    const appFiles = [
      join(root, "index.css"),
      ...listSourceFiles(join(root, "styles")),
      ...listSourceFiles(root).filter((file) => /\.(ts|tsx)$/.test(file) && !/\.test\.(ts|tsx)$/.test(file)),
    ].filter((file) => !file.endsWith("/styles/tokens.css"));

    const consumed = new Set<string>();
    for (const file of appFiles) {
      const content = readFileSync(file, "utf8");
      for (const match of content.matchAll(/var\(\s*(--gradient-[a-zA-Z0-9_-]+)/g)) consumed.add(match[1]);
    }
    expect(declaredGradients.filter((token) => !consumed.has(token))).toEqual([]);

    const bareGradients: string[] = [];
    for (const file of appFiles.filter((candidate) => candidate.endsWith(".css"))) {
      const source = maskCssComments(readFileSync(file, "utf8"));
      for (const match of source.matchAll(/gradient\(/g)) {
        bareGradients.push(`${file.replace(`${root}/`, "")}:${source.slice(0, match.index).split("\n").length}`);
      }
    }
    expect(bareGradients).toEqual([]);
  });

  it("declares foundational scales with zero undeclared tokens across all CSS styles", () => {
    const cssFiles = [
      join(root, "index.css"),
      ...readdirSync(join(root, "styles"))
        .filter((file) => file.endsWith(".css"))
        .map((file) => join(root, "styles", file)),
    ];

    const undeclaredUsages: Array<{ file: string; line: number; token: string }> = [];

    for (const file of cssFiles) {
      const content = readFileSync(file, "utf8");
      const lines = content.split("\n");
      const isProtectedRecipients = file.endsWith("protected-recipients.css");

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const matches = [...line.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)].map((m) => m[1]);
        for (const token of matches) {
          if (isProtectedRecipients && token.startsWith("--pr-")) continue;
          if (!allDeclaredTokens.has(token)) {
            undeclaredUsages.push({
              file: file.replace(`${root}/`, ""),
              line: i + 1,
              token,
            });
          }
        }
      }
    }

    expect(undeclaredUsages).toEqual([]);
  });

  it("ensures all TypeScript / TSX components reference only declared tokens", () => {
    const tsFiles = listSourceFiles(root).filter(
      (file) => /\.(ts|tsx)$/.test(file) && !/\.test\.(ts|tsx)$/.test(file),
    );

    const undeclaredUsages: Array<{ file: string; token: string }> = [];

    for (const file of tsFiles) {
      const content = readFileSync(file, "utf8");
      const matches = [...content.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)].map((m) => m[1]);
      for (const token of matches) {
        if (!allDeclaredTokens.has(token)) {
          undeclaredUsages.push({
            file: file.replace(`${root}/`, ""),
            token,
          });
        }
      }
    }

    expect(undeclaredUsages).toEqual([]);
  });

  it("provides complete chromatic scales across neutral and semantic functional domains", () => {
    const requiredColors = [
      // Slate neutral scale
      "--color-slate-50",
      "--color-slate-100",
      "--color-slate-200",
      "--color-slate-300",
      "--color-slate-400",
      "--color-slate-500",
      "--color-slate-600",
      "--color-slate-700",
      "--color-slate-800",
      "--color-slate-900",
      "--color-slate-950",
      // Blue brand & interactive scale
      "--color-blue-50",
      "--color-blue-100",
      "--color-blue-200",
      "--color-blue-300",
      "--color-blue-400",
      "--color-blue-500",
      "--color-blue-600",
      "--color-blue-700",
      "--color-blue-800",
      "--color-blue-900",
      "--color-blue-950",
      // Emerald success & active scale
      "--color-emerald-50",
      "--color-emerald-100",
      "--color-emerald-200",
      "--color-emerald-300",
      "--color-emerald-400",
      "--color-emerald-500",
      "--color-emerald-600",
      "--color-emerald-700",
      "--color-emerald-800",
      "--color-emerald-900",
      // Amber warning & attention scale
      "--color-amber-50",
      "--color-amber-100",
      "--color-amber-200",
      "--color-amber-300",
      "--color-amber-400",
      "--color-amber-500",
      "--color-amber-600",
      "--color-amber-700",
      "--color-amber-800",
      "--color-amber-900",
      // Rose critical & danger scale
      "--color-rose-50",
      "--color-rose-100",
      "--color-rose-200",
      "--color-rose-300",
      "--color-rose-400",
      "--color-rose-500",
      "--color-rose-600",
      "--color-rose-700",
      "--color-rose-800",
      "--color-rose-900",
      "--color-rose-950",
      // Sky auxiliary scale
      "--color-sky-400",
      "--color-sky-500",
      // Indigo auxiliary scale
      "--color-indigo-200",
      "--color-indigo-600",
      // Base colors
      "--color-white",
      "--color-black",
    ];

    for (const token of requiredColors) {
      expect(allDeclaredTokens.has(token)).toBe(true);
    }
  });

  it("enforces continuous geometric spacing tokens across the design scale", () => {
    const spacingTokens = [
      "--space-0",
      "--space-1",
      "--space-2",
      "--space-3",
      "--space-4",
      "--space-5",
      "--space-6",
      "--space-8",
      "--space-10",
      "--space-12",
      "--space-16",
      "--space-20",
    ];

    for (const token of spacingTokens) {
      expect(allDeclaredTokens.has(token)).toBe(true);
    }

    expect(tokensCss).toMatch(/--space-10:\s*40px;/);
    expect(tokensCss).toMatch(/--space-12:\s*48px;/);
    expect(tokensCss).toMatch(/--space-16:\s*64px;/);
  });

  it("provides comprehensive elevation, shadow, and transition tokens", () => {
    expect(allDeclaredTokens.has("--shadow-xs")).toBe(true);
    expect(allDeclaredTokens.has("--shadow-sm")).toBe(true);
    expect(allDeclaredTokens.has("--shadow-md")).toBe(true);
    expect(allDeclaredTokens.has("--shadow-lg")).toBe(true);
    expect(allDeclaredTokens.has("--shadow-card")).toBe(true);
    expect(allDeclaredTokens.has("--shadow-panel")).toBe(true);
    expect(allDeclaredTokens.has("--shadow-modal")).toBe(true);

    expect(allDeclaredTokens.has("--transition-fast")).toBe(true);
    expect(allDeclaredTokens.has("--transition-normal")).toBe(true);
    expect(allDeclaredTokens.has("--transition-slow")).toBe(true);
  });

  it("establishes a monotonic z-index layer hierarchy", () => {
    const getLayerVal = (name: string) => {
      const match = tokensCss.match(new RegExp(`${name}:\\s*(\\d+);`));
      return match ? parseInt(match[1], 10) : -1;
    };

    const base = getLayerVal("--layer-base");
    const raised = getLayerVal("--layer-raised");
    const dropdown = getLayerVal("--layer-dropdown");
    const header = getLayerVal("--layer-header");
    const popover = getLayerVal("--layer-popover");
    const modal = getLayerVal("--layer-modal");
    const toast = getLayerVal("--layer-toast");

    expect(base).toBe(0);
    expect(raised).toBeGreaterThan(base);
    expect(dropdown).toBeGreaterThan(raised);
    expect(header).toBeGreaterThan(dropdown);
    expect(popover).toBeGreaterThan(header);
    expect(modal).toBeGreaterThan(popover);
    expect(toast).toBeGreaterThan(modal);
  });

  it("defines global custom properties only in the canonical tokens stylesheet", () => {
    const stylesheetFiles = listSourceFiles(root).filter((file) => file.endsWith(".css"));
    const duplicateGlobalDeclarations: Array<{ file: string; token: string }> = [];

    for (const file of stylesheetFiles) {
      if (file === join(root, "styles/tokens.css")) continue;
      const content = readFileSync(file, "utf8");
      for (const rootRule of content.matchAll(/:root\s*\{([^}]*)\}/g)) {
        for (const declaration of rootRule[1].matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) {
          duplicateGlobalDeclarations.push({
            file: file.replace(`${root}/`, ""),
            token: declaration[1],
          });
        }
      }
    }

    expect(duplicateGlobalDeclarations).toEqual([]);
    expect(tokensCss).toMatch(/--text-primary:\s*var\(--color-slate-900\);/);
    expect(tokensCss).toMatch(/--text-secondary:\s*var\(--color-slate-700\);/);
    expect(tokensCss).toMatch(/--text-muted:\s*var\(--color-slate-600\);/);
  });


  it("keeps Compose, Drafts, Onboarding, Protected Recipients, Today, and Workbench CSS on semantic visual tokens", () => {
    const files = [
      join(root, "styles/compose.css"),
      join(root, "styles/mail-workspace.css"),
      join(root, "styles/drafts.css"),
      join(root, "styles/onboarding.css"),
      join(root, "styles/protected-recipients.css"),
      join(root, "styles/today.css"),
      join(root, "styles/workbench.css"),
    ];
    const violations: Array<{ file: string; line: number; kind: string; value: string }> = [];

    for (const file of files) {
      const source = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
      const relativeFile = file.replace(`${root}/`, "");
      const declarations = /([\w-]+)\s*:\s*([^;{}]+);/g;

      for (const match of source.matchAll(declarations)) {
        const property = match[1].toLowerCase();
        const value = match[2].trim();
        const normalizedValue = value.replace(/\s*!important\s*$/i, "").trim();
        const line = source.slice(0, match.index).split("\n").length;

        if (property !== "box-shadow" && /#(?:[0-9a-f]{3,8})\b|rgba?\s*\(|hsla?\s*\(/i.test(value)) {
          violations.push({ file: relativeFile, line, kind: "color literal", value });
        }

        if (property === "border-radius") {
          const parts = normalizedValue.split(/\s+/);
          const isTokenizedRadius = parts.every((part) => part === "0" || /^var\(--radius-(?:xs|sm|md|lg|xl|full)\)$/.test(part));
          if (!isTokenizedRadius) {
            violations.push({ file: relativeFile, line, kind: "radius literal", value });
          }
        }

        if (property === "box-shadow") {
          const isTokenizedShadow = normalizedValue === "none" || normalizedValue
            .split(",")
            .every((shadow) => /^\s*var\(--(?:shadow-[\w-]+|focus-ring|indicator-ring)\)\s*$/.test(shadow));
          if (!isTokenizedShadow) {
            violations.push({ file: relativeFile, line, kind: "shadow literal", value });
          }
        }
      }

      for (const match of source.matchAll(/([^{}]+:focus-visible)\s*\{([^}]*)\}/g)) {
        const selector = match[1].trim();
        const rule = match[2];
        const usesSharedFocusRing = /box-shadow\s*:\s*var\(--focus-ring\)\s*;/.test(rule);
        const usesSharedFocusOutline = /outline\s*:\s*2px\s+solid\s+var\(--focus-color\)\s*;/.test(rule)
          && /outline-offset\s*:\s*2px\s*;/.test(rule);

        if (!usesSharedFocusRing && !usesSharedFocusOutline) {
          violations.push({
            file: relativeFile,
            line: source.slice(0, match.index).split("\n").length,
            kind: "focus indicator",
            value: `${selector} { ${rule.trim()} }`,
          });
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("meets text and non-text contrast for Today status states and progress indicators", () => {
    const textPairs = [
      ["--status-info-fg", "--status-info-bg"],
      ["--status-success-fg", "--status-success-bg"],
      ["--status-warning-fg", "--status-warning-bg"],
      ["--status-danger-fg", "--status-danger-bg"],
      ["--color-violet-700", "--color-violet-50"],
      ["--color-teal-700", "--color-teal-50"],
      ["--color-sky-700", "--color-sky-50"],
      ["--action-primary-fg", "--action-primary-pressed-bg"],
      ["--text-secondary", "--surface-subtle"],
      ["--text-muted", "--surface-app"],
    ];
    for (const [foreground, background] of textPairs) {
      expect(contrastRatio(foreground, background), `${foreground} on ${background}`).toBeGreaterThanOrEqual(4.5);
    }

    const statusIndicators = [
      [".today-status-dot--pending", "--status-warning-fg", "--surface-default"],
      [".today-status-dot--done", "--status-success-fg", "--surface-default"],
    ];
    for (const [selector, color, background] of statusIndicators) {
      expect(readCssDeclaration(selector, "background")).toBe(`var(${color})`);
      expect(contrastRatio(color, background), `${selector} against ${background}`).toBeGreaterThanOrEqual(3);
    }

    const track = readCssDeclaration(".today-progress-track", "background").match(/var\((--[a-zA-Z0-9_-]+)/)?.[1];
    const fillToken = readCssDeclaration(".today-progress-fill", "background").match(/var\((--gradient-[a-zA-Z0-9_-]+)/)?.[1];
    expect(track).toBeDefined();
    expect(fillToken).toBeDefined();
    const gradient = tokensCss.match(new RegExp(`${fillToken}\\s*:\\s*([^;]+);`))?.[1] ?? "";
    const gradientStops = [...gradient.matchAll(/var\((--[a-zA-Z0-9_-]+)/g)].map((match) => match[1]);
    expect(gradientStops).toHaveLength(2);
    for (const stop of gradientStops) {
      expect(contrastRatio(stop, track!), `${stop} against the progress track`).toBeGreaterThanOrEqual(3);
    }
  });

  it("keeps the brand on the header surface with shared ink and no banner chrome", () => {
    expect(readCssDeclaration(".brand-banner-silver", "border", indexCss)).toBe("0");
    expect(readCssDeclaration(".brand-banner-silver", "background", indexCss)).toBe("var(--color-transparent)");
    expect(readCssDeclaration(".brand-banner-silver", "box-shadow", indexCss)).toBe("none");

    const tokenName = readCssDeclaration(".brand-banner-silver__title", "color", indexCss)
      .match(/var\(\s*(--[a-zA-Z0-9_-]+)/)?.[1];
    expect(tokenName).toBe("--text-primary");
    expect(contrastRatio(tokenName!, "--surface-default")).toBeGreaterThanOrEqual(4.5);
  });

  it("uses shared button sizes and radius roles in Today and Workbench", () => {
    const geometry = [
      [todayCss, ".today-page .btn", "height", "var(--button-height-md)"],
      [todayCss, ".today-page .btn", "min-height", "var(--button-height-md)"],
      [todayCss, ".today-page .btn", "border-radius", "var(--radius-md)"],
      [todayCss, ".today-mail-actions .btn", "min-height", "var(--button-height-md)"],
      [todayCss, ".today-more-dropdown summary.today-more-summary", "height", "var(--button-height-md)"],
      [todayCss, ".today-more-dropdown summary.today-more-summary", "min-height", "var(--button-height-md)"],
      [todayCss, ".today-more-dropdown summary.today-more-summary", "border-radius", "var(--radius-md)"],
      [todayCss, ".today-dropdown-association-row select", "min-height", "var(--control-sm)"],
      [todayCss, ".today-dropdown-association-row select", "border-radius", "var(--radius-md)"],
      [workbenchCss, ".workspace-detail__actions button", "min-height", "var(--button-height-md)"],
      [workbenchCss, ".workspace-detail__actions button", "height", "var(--button-height-md)"],
      [workbenchCss, ".workspace-detail__actions button", "border-radius", "var(--radius-md)"],
      [workbenchCss, ".workspace-detail__back", "min-height", "var(--button-height-sm)"],
      [workbenchCss, ".workspace-detail__back", "height", "var(--button-height-sm)"],
      [workbenchCss, ".workspace-detail__back", "border-radius", "var(--radius-md)"],
      [workbenchCss, ".workspace-search__controls button", "min-height", "var(--button-height-md)"],
      [workbenchCss, ".workspace-search__controls button", "height", "var(--button-height-md)"],
      [workbenchCss, ".workspace-search__controls button", "border-radius", "var(--radius-md)"],
      [workbenchCss, ".workspace-subtabs button", "min-height", "var(--button-height-md)"],
      [workbenchCss, ".workspace-subtabs button", "height", "var(--button-height-md)"],
      [workbenchCss, ".workspace-subtabs button", "border-radius", "var(--radius-md)"],
      [workbenchCss, ".workspace-state button", "min-height", "var(--button-height-md)"],
      [workbenchCss, ".workspace-state button", "height", "var(--button-height-md)"],
      [workbenchCss, ".workspace-state button", "border-radius", "var(--radius-md)"],
      [workbenchCss, ".workspace-analysis-editor__actions button", "min-height", "var(--button-height-md)"],
      [workbenchCss, ".workspace-analysis-editor__actions button", "height", "var(--button-height-md)"],
      [workbenchCss, ".workspace-analysis-editor__actions button", "border-radius", "var(--radius-md)"],
      [workbenchCss, ".workspace-search__controls input", "border-radius", "var(--radius-md)"],
    ] as const;

    for (const [stylesheet, selector, property, expected] of geometry) {
      expect(readCssDeclaration(selector, property, stylesheet), `${selector} ${property}`).toBe(expected);
    }

    const todaySmallButton = todayCss.match(/\.today-page \.btn\.btn-sm\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(todaySmallButton).toContain("height: var(--button-height-sm)");
    expect(todaySmallButton).toContain("min-height: var(--button-height-sm)");
    expect(todaySmallButton).toContain("border-radius: var(--radius-md)");

    // Today empty-state top spacing, section count tokens, split focus ring, and stale pill hover
    expect(readCssDeclaration(".today-overview-inner > .today-sections:first-child", "padding-top", todayCss)).toBe("var(--shell-padding)");
    expect(readCssDeclaration(".today-section-count", "min-width", todayCss)).toBe("var(--space-5)");
    expect(readCssDeclaration(".today-section-count", "height", todayCss)).toBe("var(--space-5)");
    expect(readCssDeclaration(".today-filter-strip,\n.today-filter-toolbar", "background", todayCss)).toBe("var(--shell-surface)");
    expect(readCssDeclaration(".today-page .btn.btn-sm.mail-compose-split__main:focus-visible,\n.today-page .btn.btn-sm.mail-compose-split__toggle:focus-visible", "box-shadow", todayCss)).toBe("var(--focus-ring)");
    expect(todayCss.match(/^\.today-report-pill--clickable:hover\s*\{/gm)).toHaveLength(1);
  });

  it("aligns all top-level module shells onto canonical shell tokens and removes raw typography literals in onboarding/protected-recipients", () => {
    const requiredShellTokens = [
      "--shell-surface",
      "--shell-border",
      "--shell-divider",
      "--shell-padding",
      "--shell-header-padding",
      "--shell-gap",
      "--shell-split-rail",
      "--shell-page-title-size",
      "--shadow-shell",
    ];
    for (const token of requiredShellTokens) {
      expect(allDeclaredTokens.has(token), `missing ${token}`).toBe(true);
    }

    const composeCss = readFileSync(join(root, "styles/compose.css"), "utf8");
    const mailWorkspaceCss = readFileSync(join(root, "styles/mail-workspace.css"), "utf8");
    const searchCss = readFileSync(join(root, "styles/search.css"), "utf8");
    const protectedRecipientsCss = readFileSync(join(root, "styles/protected-recipients.css"), "utf8");
    const onboardingCss = readFileSync(join(root, "styles/onboarding.css"), "utf8");

    const shellChecks: Array<[string, string, string]> = [
      [todayCss, ".today-overview,\n.today-inspector", "var(--shadow-shell)"],
      [todayCss, ".today-command-bar,\n.today-page-header", "var(--shadow-shell)"],
      [indexCss, ".mailbox-panel", "var(--shadow-shell)"],
      [indexCss, ".action-items-container", "var(--shadow-shell)"],
      [indexCss, ".jobs-panel", "var(--shadow-shell)"],
      [indexCss, ".priority-rules-container", "var(--shadow-shell)"],
      [protectedRecipientsCss, ".protected-recipients-container", "var(--shadow-shell)"],
      [searchCss, ".search-view", "var(--shadow-shell)"],
      [searchCss, ".zymail-header", "var(--shadow-shell)"],
      [workbenchCss, ".knowledge-workbench", "var(--shadow-shell)"],
      [composeCss, ".compose-shell", "var(--shadow-shell)"],
      [mailWorkspaceCss, ".compose-shell,\n.mail-drafts-list,\n.mail-draft-detail", "var(--shadow-mail-workspace)"],
    ];

    for (const [stylesheet, selector, expectedShadow] of shellChecks) {
      expect(readCssDeclaration(selector, "border-radius", stylesheet), `${selector} border-radius`).toBe("var(--radius-lg)");
      expect(readCssDeclaration(selector, "box-shadow", stylesheet), `${selector} box-shadow`).toBe(expectedShadow);
    }

    expect(onboardingCss).not.toMatch(/font-size:\s*\d+(?:\.\d+)?px/);
    expect(protectedRecipientsCss).not.toMatch(/font-size:\s*\d+(?:\.\d+)?px/);
  });

});

describe("Global single-source token architecture", () => {
  const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");

  it("keeps tokens.css limited to :root and symmetric Light/Dark theme overrides", () => {
    const cleanTokens = stripComments(tokensCss);
    expect(cleanTokens).not.toContain(".zy-experience");
    expect(cleanTokens).not.toContain("--zy-");
    const blocks = extractThemeBlocks(tokensCss);
    expect(blocks.topLevelSelectors).toEqual([
      ":root",
      ':root[data-theme="light"]',
      ':root[data-theme="dark"]',
      "@media (prefers-color-scheme: dark)",
    ]);
    expect(blocks.rootBlock).toContain("color-scheme: light dark;");
    expect(blocks.lightBlock).toContain("color-scheme: light;");
    const normalizeBlock = (text: string) =>
      text
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .join("\n");
    expect(normalizeBlock(blocks.darkMediaBlock)).toBe(normalizeBlock(blocks.darkAttrBlock));
  });

  it("meets WCAG 2.1 AA contrast across both Light and Dark semantic token sets", () => {
    const blocks = extractThemeBlocks(tokensCss);
    const lightMap = parseTokenMap(blocks.rootBlock);
    const darkMap = new Map([...lightMap.entries(), ...parseTokenMap(blocks.darkAttrBlock).entries()]);

    const textPairs: ReadonlyArray<[string, string]> = [
      ["--text-primary", "--surface-default"],
      ["--text-primary", "--surface-subtle"],
      ["--text-primary", "--surface-app"],
      ["--text-primary", "--surface-list"],
      ["--text-primary", "--surface-canvas"],
      ["--text-primary", "--surface-elevated"],
      ["--text-secondary", "--surface-default"],
      ["--text-secondary", "--surface-subtle"],
      ["--text-muted", "--surface-default"],
      ["--text-muted", "--surface-subtle"],
      ["--text-muted", "--surface-app"],
      ["--text-muted", "--surface-list"],
      ["--text-muted", "--surface-canvas"],
      ["--text-muted", "--surface-elevated"],
      ["--text-placeholder", "--surface-default"],
      ["--text-placeholder", "--surface-subtle"],
      ["--link-color", "--surface-default"],
      ["--accent-emerald", "--surface-default"],
      ["--accent-amber", "--surface-default"],
      ["--status-info-fg", "--status-info-bg"],
      ["--status-success-fg", "--status-success-bg"],
      ["--status-warning-fg", "--status-warning-bg"],
      ["--status-warning-fg", "--surface-default"],
      ["--status-danger-fg", "--status-danger-bg"],
      ["--status-attention-fg", "--status-attention-bg"],
      ["--status-neutral-fg", "--status-neutral-bg"],
      ["--action-primary-fg", "--action-primary-pressed-bg"],
      ["--action-danger-fg", "--action-danger-bg"],
      ["--avatar-blue-fg", "--avatar-blue-bg"],
      ["--avatar-emerald-fg", "--avatar-emerald-bg"],
      ["--avatar-amber-fg", "--avatar-amber-bg"],
      ["--avatar-violet-fg", "--avatar-violet-bg"],
      ["--avatar-rose-fg", "--avatar-rose-bg"],
      ["--avatar-sky-fg", "--avatar-sky-bg"],
      ["--avatar-purple-fg", "--avatar-purple-bg"],
      ["--avatar-indigo-fg", "--avatar-indigo-bg"],
      ["--floating-island-fg", "--floating-island-bg"],
      ["--floating-island-muted", "--floating-island-bg"],
    ];

    for (const [themeName, map] of [["light", lightMap], ["dark", darkMap]] as const) {
      for (const [fg, bg] of textPairs) {
        expect(
          contrastRatioFromMap(fg, bg, map),
          `${themeName}: ${fg} (${resolveColorFromMap(fg, map)}) on ${bg} (${resolveColorFromMap(bg, map)})`,
        ).toBeGreaterThanOrEqual(4.5);
      }
      expect(
        contrastRatioFromMap("--color-blue-500", "--surface-subtle", map),
        `${themeName}: progress fill blue vs track`,
      ).toBeGreaterThanOrEqual(3);
      expect(
        contrastRatioFromMap("--status-success-fg", "--surface-subtle", map),
        `${themeName}: progress fill success vs track`,
      ).toBeGreaterThanOrEqual(3);
    }
  });

  it("prevents scoped design overrides or orphaned --zy-* tokens across all stylesheets", () => {
    const stylesheetFiles = listSourceFiles(root).filter((file) => file.endsWith(".css"));
    const violations: Array<{ file: string; detail: string }> = [];
    for (const file of stylesheetFiles) {
      const content = stripComments(readFileSync(file, "utf8"));
      const relative = file.replace(`${root}/`, "");
      if (content.includes(".zy-experience")) {
        violations.push({ file: relative, detail: "contains .zy-experience scoped override" });
      }
      if (/--zy-[a-zA-Z0-9_-]+\s*:/.test(content)) {
        violations.push({ file: relative, detail: "declares --zy-* custom property" });
      }
      if (/var\(\s*--zy-/.test(content)) {
        violations.push({ file: relative, detail: "consumes non-:root --zy-* custom property" });
      }
    }
    expect(violations).toEqual([]);
  });

  it("ensures shared UI primitives in ui.css only reference tokens declared in :root", () => {
    const rootBlock = stripComments(tokensCss).match(/:root\s*\{([\s\S]*?)\}/)?.[1] ?? "";
    const rootTokens = new Set([...rootBlock.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((match) => match[1]));
    const uiCss = stripComments(readFileSync(join(root, "styles/ui.css"), "utf8"));
    const usedTokens = [...uiCss.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)].map((match) => match[1]);
    expect(usedTokens.length).toBeGreaterThan(0);
    expect(usedTokens.filter((token) => !rootTokens.has(token))).toEqual([]);
  });

  it("declares and consumes the Native Desktop Chrome & Interaction token family across core views", () => {
    const rootBlock = stripComments(tokensCss).match(/:root\s*\{([\s\S]*?)\}/)?.[1] ?? "";
    const rootTokens = new Set([...rootBlock.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((match) => match[1]));
    const requiredNativeTokens = [
      "--native-pane-bg",
      "--native-pane-border",
      "--native-chrome-bg",
      "--native-chrome-border",
      "--native-toolbar-btn-bg",
      "--native-toolbar-btn-border",
      "--native-toolbar-btn-fg",
      "--native-toolbar-btn-hover-bg",
      "--native-toolbar-btn-hover-border",
      "--native-toolbar-btn-hover-fg",
      "--native-control-border",
      "--native-control-border-hover",
      "--shadow-native-control",
      "--shadow-native-control-hover",
      "--native-segmented-track-bg",
      "--native-segmented-track-border",
      "--native-segmented-thumb-bg",
      "--native-segmented-thumb-border",
      "--native-segmented-thumb-fg",
      "--native-transition-fast",
      "--native-popover-bg",
      "--native-popover-border",
      "--native-popover-blur",
      "--shadow-native-popover",
      "--native-dialog-bg",
      "--native-dialog-border",
      "--native-dialog-scrim",
      "--native-dialog-blur",
      "--shadow-native-dialog",
      "--native-drawer-bg",
      "--native-drawer-border",
      "--shadow-native-drawer",
    ];
    expect(requiredNativeTokens.filter((token) => !rootTokens.has(token))).toEqual([]);

    const cssPaths = [
      join(root, "index.css"),
      ...readdirSync(join(root, "styles"))
        .filter((name) => name.endsWith(".css") && name !== "tokens.css")
        .map((name) => join(root, "styles", name)),
    ];
    const allStyles = cssPaths
      .map((file) => stripComments(readFileSync(file, "utf8")))
      .join("\n");
    for (const token of requiredNativeTokens) {
      expect(allStyles, `Expected ${token} to be consumed in managed stylesheets`).toContain(`var(${token})`);
    }
  });

  it("keeps forced-colors overlay boundaries and unfocused sidebar vibrancy fallback", () => {
    const uiCss = stripComments(readFileSync(join(root, "styles/ui.css"), "utf8"));
    const paletteCss = stripComments(readFileSync(join(root, "styles/command-palette.css"), "utf8"));
    const searchCss = stripComments(readFileSync(join(root, "styles/search.css"), "utf8"));

    expect(uiCss).toContain("@media (forced-colors: active)");
    expect(uiCss).toContain("1px solid CanvasText");
    expect(uiCss).toContain("2px solid Highlight");
    expect(paletteCss).toContain("@media (forced-colors: active)");
    expect(paletteCss).toContain("1px solid CanvasText");
    expect(searchCss).toMatch(/\[data-window-focused="false"\]\s+\.workspace-sidebar-nav\s*\{[^}]*background:\s*var\(--surface-sidebar-bg\);[^}]*filter:\s*saturate\(0\.75\);/s);
  });
});
