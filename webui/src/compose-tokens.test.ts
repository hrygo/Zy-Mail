import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vitest";

const tokensCss = readFileSync(resolve(process.cwd(), "webui/src/styles/tokens.css"), "utf8");
const composeCss = readFileSync(resolve(process.cwd(), "webui/src/styles/compose.css"), "utf8");

test("human compose adds only semantic primitives to the shared token scale", () => {
  expect(tokensCss).toMatch(/--layout-compose-max:\s*960px;/);
  expect(tokensCss).toMatch(/--compose-editor-min-height:\s*280px;/);
  expect(tokensCss).toMatch(/--compose-label-width:\s*72px;/);
  expect(tokensCss).toMatch(/--compose-recipient-input-basis:\s*12rem;/);
  expect(tokensCss).toMatch(/--compose-recipient-input-min:\s*8rem;/);
  expect(tokensCss).toMatch(/--compose-eyebrow-spacing:\s*0\.08em;/);
});

test("human compose styles consume shared visual tokens instead of local colors", () => {
  expect(composeCss).toContain("var(--bg-surface)");
  expect(composeCss).toContain("var(--focus-ring)");
  expect(composeCss).toContain("var(--status-warning-bg)");
  expect(composeCss).toContain("var(--radius-lg)");
  expect(composeCss).toContain("var(--compose-recipient-input-basis)");
  expect(composeCss).toContain("var(--compose-eyebrow-spacing)");
  expect(composeCss).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  expect(composeCss).not.toMatch(
    /var\(--color-(?:slate|blue|sky|indigo|emerald|amber|red|rose|gray|zinc|neutral|green|yellow|purple|violet|orange|teal|cyan)-[0-9]+\)/,
  );
  expect(composeCss).toMatch(/\.compose-modal-backdrop\s*\{/);
  expect(composeCss).toMatch(/\.compose-modal\s*\{/);
});
