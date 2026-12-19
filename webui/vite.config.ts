import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import { defineConfig, type Plugin } from "vite";
import { rootRelativeWebuiIndex } from "../src/webui/index-html.js";
import { resolveNativeBackdropBlurTokens } from "./webkit-backdrop-fallback.mjs";

type NativeBlurPixels = { popover: string; dialog: string };

function nativeBlurPixels(): NativeBlurPixels {
  const tokens = readFileSync(fileURLToPath(new URL("./src/styles/tokens.css", import.meta.url)), "utf8");
  const read = (kind: keyof NativeBlurPixels): string => {
    const value = tokens.match(new RegExp(`--native-${kind}-blur\\s*:\\s*(\\d+px)\\s*;`))?.[1];
    if (!value) throw new Error(`Missing --native-${kind}-blur pixel token for WebKit fallback`);
    return value;
  };
  return { popover: read("popover"), dialog: read("dialog") };
}

const tokensPath = fileURLToPath(new URL("./src/styles/tokens.css", import.meta.url));

function webkitBackdropFilterFallbackPlugin(): Plugin {
  return {
    name: "zymail-webkit-backdrop-filter-fallback",
    apply: "build",
    enforce: "pre",
    transform(code, id) {
      if (!/\.css(?:\?|$)/u.test(id) || !code.includes("--native-")) return null;
      this.addWatchFile(tokensPath);
      const pixels = nativeBlurPixels();
      const transformed = resolveNativeBackdropBlurTokens(code, pixels);
      return transformed === code ? null : { code: transformed, map: null };
    },
  };
}

export default defineConfig(({ command }) => ({
  base: "./",
  plugins: command === "build"
    ? [webkitBackdropFilterFallbackPlugin(), {
        name: "zymail-root-relative-entry-assets",
        apply: "build",
        enforce: "post",
        transformIndexHtml(html) {
          return rootRelativeWebuiIndex(html);
        },
      }]
    : [],
  root: fileURLToPath(new URL(".", import.meta.url)),
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "react-vendor",
              test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/,
            },
          ],
        },
      },
    },
  },
  // A production build must not inherit `NODE_ENV` from whoever started it.
  // React picks its runtime with `process.env.NODE_ENV === "production"`, so a
  // release built from a test process (`NODE_ENV=test`) shipped the development
  // runtime. Pinning the replacement here makes the artifact independent of the
  // caller's environment; `vite dev` keeps its own substitution so HMR and the
  // dev-only warnings still work.
  ...(command === "build"
    ? {
        define: { "process.env.NODE_ENV": JSON.stringify("production") },
        oxc: { jsx: { runtime: "automatic", development: false } },
      }
    : {}),
}));
