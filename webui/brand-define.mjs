import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Build the Vite define map consumed by the WebUI. Values are pre-serialized
 * JavaScript literals, matching scripts/apply-brand.mjs output exactly.
 */
export function brandDefineMap(brand) {
  return {
    __ZYMAIL_BRAND_DISPLAY_NAME__: JSON.stringify(brand.displayName),
    __ZYMAIL_BRAND_SHORT_NAME__: JSON.stringify(brand.shortName),
    __ZYMAIL_BRAND_DESCRIPTION__: JSON.stringify(brand.description),
    __ZYMAIL_BRAND_PUBLISHER__: JSON.stringify(brand.publisher),
  };
}

/**
 * Read the apply-brand generated define file when ZYMAIL_BRAND_VITE_DEFINE is
 * set; otherwise fall back to config/brand.public.json so a clean dev/test
 * build never depends on generated files.
 */
export function readBrandDefine({ rootDir = ROOT, env = process.env } = {}) {
  const generatedPath = (env.ZYMAIL_BRAND_VITE_DEFINE || "").trim();
  if (generatedPath) {
    const define = JSON.parse(readFileSync(resolve(rootDir, generatedPath), "utf8"));
    if (!define || typeof define !== "object" || Array.isArray(define)) {
      throw new Error("ZYMAIL_BRAND_VITE_DEFINE must contain a JSON object");
    }
    return define;
  }
  const brand = JSON.parse(readFileSync(resolve(rootDir, "config", "brand.public.json"), "utf8"));
  return brandDefineMap(brand);
}

export function brandDisplayNameFromDefine(define) {
  const literal = define && define.__ZYMAIL_BRAND_DISPLAY_NAME__;
  if (typeof literal === "string") {
    try {
      const parsed = JSON.parse(literal);
      if (typeof parsed === "string" && parsed.trim()) return parsed;
    } catch {
      // fall through to the public default
    }
  }
  return "小原 Mail";
}
