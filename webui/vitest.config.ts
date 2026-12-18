import { fileURLToPath, URL } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  root: fileURLToPath(new URL("..", import.meta.url)),
  test: {
    environment: "jsdom",
    setupFiles: ["webui/vitest.setup.ts"],
    include: ["webui/src/**/*.test.{ts,tsx}"],
  },
});
