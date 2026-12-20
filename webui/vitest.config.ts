import { fileURLToPath, URL } from "node:url";
import { defineConfig } from "vitest/config";
import { readBrandDefine } from "./brand-define.mjs";

export default defineConfig({
  root: fileURLToPath(new URL("..", import.meta.url)),
  define: readBrandDefine(),
  test: {
    environment: "jsdom",
    setupFiles: ["webui/vitest.setup.ts"],
    include: ["webui/src/**/*.test.{ts,tsx}"],
  },
});
