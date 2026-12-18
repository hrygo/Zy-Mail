import { chromium } from "playwright-core";
import { readFileSync, existsSync } from "node:fs";
import { resolve, join } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const SVG_PATH = join(ROOT, "docs", "quick-start.svg");
const OUT_4K = join(ROOT, "docs", "quick-start-4k.png");

async function exportSvg() {
  if (!existsSync(SVG_PATH)) {
    console.error("Error: SVG file not found at", SVG_PATH);
    process.exit(1);
  }

  const svgContent = readFileSync(SVG_PATH, "utf8");
  const browser = await chromium.launch({ headless: true });
  
  // 840 x 1188 @ scale 4 = 3360 x 4752 (Crisp Ultra-4K Master)
  const page = await browser.newPage({
    viewport: { width: 840, height: 1188 },
    deviceScaleFactor: 4,
  });

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    html, body { background: #F8FAFC; width: 840px; height: 1188px; overflow: hidden; }
    svg { width: 840px; height: 1188px; display: block; }
  </style>
</head>
<body>
  ${svgContent}
</body>
</html>`;

  await page.setContent(html, { waitUntil: "networkidle" });
  await page.screenshot({ path: OUT_4K, type: "png" });
  await browser.close();

  console.log(`✓ High-fidelity 4K PNG successfully exported to:\n  ${OUT_4K} (3360 x 4752 px)`);
}

exportSvg().catch((err) => {
  console.error("Export failed:", err);
  process.exit(1);
});
