import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildDocumentation } from "../scripts/build-docs.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DIST_DIR = resolve(__dirname, "../docs/dist");

describe("Documentation Single Source & Static Generator (Subproject H)", () => {
  it("builds self-contained, offline HTML pages from markdown sources", () => {
    buildDocumentation();

    const expectedFiles = ["index.html", "user-guide.html", "architecture.html", "install.html"];

    for (const file of expectedFiles) {
      const filePath = resolve(DIST_DIR, file);
      assert.ok(existsSync(filePath), `Expected built file ${file} to exist in docs/dist/`);

      const content = readFileSync(filePath, "utf-8");
      assert.ok(content.startsWith("<!DOCTYPE html>"), `${file} should start with DOCTYPE`);
      assert.ok(content.includes('<meta name="viewport"'), `${file} should be mobile-responsive`);
      assert.ok(content.includes('class="sidebar"'), `${file} should have sidebar navigation`);
      assert.ok(content.includes('class="toc"'), `${file} should have table of contents`);

      // Zero external CDN dependencies
      assert.equal(/https?:\/\/[^\s"']+\.(?:css|js)/i.test(content), false, `${file} should not have external CDN css/js`);
    }
  });

  it("keeps an escaped pipe inside a single table cell", () => {
    // Given the built user guide, whose command table documents alternatives as `a\|b`.
    buildDocumentation();
    const guide = readFileSync(resolve(DIST_DIR, "user-guide.html"), "utf-8");

    // When the row that uses escaped pipes is inspected.
    const row = (guide.match(/<tr>[\s\S]*?<\/tr>/g) || []).find((candidate) =>
      candidate.includes("attachment register"),
    );

    // Then the pipe stays inside its cell instead of splitting the row into extra columns.
    assert.ok(row, "the command table must document `zy-mail attachment register`");
    assert.equal((row.match(/<td>/g) || []).length, 2, "escaped pipes must not split a table cell");
    assert.match(row, /<code>zy-mail attachment register[^<]*\|[^<]*<\/code>/);
  });

  it("has no dead local links across the generated site", () => {
    // Given the built site, whose pages link to each other and to sibling docs.
    buildDocumentation();

    // When every local href is resolved against the output directory.
    const broken = [];
    for (const file of readdirSync(DIST_DIR).filter((name) => name.endsWith(".html"))) {
      const html = readFileSync(resolve(DIST_DIR, file), "utf-8");
      for (const [, href] of html.matchAll(/href="([^"]+)"/g)) {
        if (/^(https?:|mailto:|#|\/)/.test(href)) continue;
        const target = href.split("#")[0];
        if (target && !existsSync(resolve(DIST_DIR, target))) broken.push(`${file} → ${href}`);
      }
    }

    // Then no rendered page points at a file that was not produced.
    assert.deepEqual(broken, [], "文档站内不得出现指向不存在文件的链接");
  });
});
