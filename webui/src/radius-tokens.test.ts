import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const indexCss = readFileSync(resolve(process.cwd(), "webui/src/index.css"), "utf8");
const tokensCss = readFileSync(resolve(process.cwd(), "webui/src/styles/tokens.css"), "utf8");
const sourceRoot = resolve(process.cwd(), "webui/src");

function listSourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? listSourceFiles(path) : [path];
  });
}

function readCssRule(selector: string): string {
  const escapedSelector = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = indexCss.match(new RegExp(`${escapedSelector}\\s*\\{([\\s\\S]*?)\\}`));
  if (!match) throw new Error(`CSS rule not found: ${selector}`);
  return match[1];
}

describe("ZyMail radius tokens", () => {
  it("defines the complete radius scale used by the UI", () => {
    expect(tokensCss).toMatch(/--radius-xs:\s*4px;/);
    expect(tokensCss).toMatch(/--radius-sm:\s*6px;/);
    expect(tokensCss).toMatch(/--radius-md:\s*8px;/);
    expect(tokensCss).toMatch(/--radius-lg:\s*12px;/);
    expect(tokensCss).toMatch(/--radius-xl:\s*16px;/);
    expect(tokensCss).toMatch(/--radius-full:\s*9999px;/);
  });

  it("maps button sizes to semantic radius tokens", () => {
    expect(readCssRule(".btn-xs")).toContain("border-radius: var(--radius-sm)");
    expect(readCssRule(".btn-sm")).toContain("border-radius: var(--radius-md)");
    expect(readCssRule(".btn-md")).toContain("border-radius: var(--radius-md)");
    expect(readCssRule(".btn-lg")).toContain("border-radius: var(--radius-lg)");
    expect(readCssRule(".btn-icon")).toContain("border-radius: var(--radius-md)");
  });

  it("keeps production TypeScript styles on radius tokens", () => {
    const hardCodedRadius = /borderRadius\s*:\s*(?:\d+(?:\.\d+)?|[\"'](?:\d+(?:\.\d+)?px|50%)[\"'])/;
    const violations = listSourceFiles(sourceRoot)
      .filter((path) => /\.(ts|tsx)$/.test(path) && !/\.test\.(ts|tsx)$/.test(path))
      .filter((path) => hardCodedRadius.test(readFileSync(path, "utf8")))
      .map((path) => path.replace(`${sourceRoot}/`, ""));

    expect(violations).toEqual([]);
  });
});
