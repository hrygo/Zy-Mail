import { fileURLToPath, URL } from "node:url";
import { defineConfig } from "vite";
import { rootRelativeWebuiIndex } from "../src/webui/index-html.js";

export default defineConfig(({ command }) => ({
  base: "./",
  plugins: command === "build"
    ? [{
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
