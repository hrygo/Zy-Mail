/// <reference types="vite/client" />

// Build-time brand globals injected by webui/vite.config.ts (see scripts/apply-brand.mjs).
declare const __ZYMAIL_BRAND_DISPLAY_NAME__: string;
declare const __ZYMAIL_BRAND_SHORT_NAME__: string;
declare const __ZYMAIL_BRAND_DESCRIPTION__: string;
declare const __ZYMAIL_BRAND_PUBLISHER__: string;

declare module "node:fs" {
  export function readFileSync(path: string, encoding: string): string;
}

declare module "node:path" {
  export function resolve(...paths: string[]): string;
}

declare var process: {
  cwd(): string;
};

declare module "*?raw" {
  const content: string;
  export default content;
}
