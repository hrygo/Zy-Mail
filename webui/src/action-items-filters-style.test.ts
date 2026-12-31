import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const stylesheet = readFileSync(resolve(process.cwd(), "webui/src/index.css"), "utf8");

function ruleFor(selector: string): string {
  const escapedSelector = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = stylesheet.match(new RegExp(`(?:^|\\n)${escapedSelector}\\s*\\{([^}]*)\\}`, "m"));
  expect(match, `missing stylesheet rule for ${selector}`).not.toBeNull();
  return match![1];
}

describe("Action items filter control styling", () => {
  it("centers the filter labels inside their controls", () => {
    expect(ruleFor(".action-items-status-option")).toMatch(/align-items:\s*center;/);
    expect(ruleFor(".action-items-status-option")).toMatch(/justify-content:\s*center;/);
    expect(ruleFor(".action-items-filter-toggle")).toMatch(/align-items:\s*center;/);
    expect(ruleFor(".action-items-filter-toggle")).toMatch(/justify-content:\s*center;/);
    expect(ruleFor(".action-items-select-field")).toMatch(/align-items:\s*center;/);
    expect(ruleFor(".action-items-select")).toMatch(/text-align-last:\s*center;/);
  });

  it("uses quiet borders for the right-side filters", () => {
    expect(ruleFor(".action-items-status-control")).toMatch(/border:\s*var\(--border-width\) solid var\(--native-segmented-track-border\);/);
    expect(ruleFor(".action-items-filter-toggle")).toMatch(/border:\s*var\(--border-width\) solid var\(--native-control-border\);/);
    expect(ruleFor(".action-items-filter-toggle__indicator")).toMatch(/border:\s*var\(--border-width\) solid var\(--native-control-border\);/);
    expect(ruleFor(".action-items-select-field")).toMatch(/border:\s*var\(--border-width\) solid var\(--native-control-border\);/);
  });
});
