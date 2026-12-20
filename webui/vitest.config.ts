import { fileURLToPath, URL } from "node:url";
import { defineConfig } from "vitest/config";
import { readBrandDefine } from "./brand-define.mjs";
import { orgMailDefaultsDefineMap } from "./org-defaults.mjs";

export default defineConfig({
  root: fileURLToPath(new URL("..", import.meta.url)),
  // Tests never inherit operator env: org defaults are passed via component props.
define: { ...readBrandDefine(), ...orgMailDefaultsDefineMap(null) },
  test: {
    environment: "jsdom",
    setupFiles: ["webui/vitest.setup.ts"],
    include: ["webui/src/**/*.test.{ts,tsx}"],
  },
});