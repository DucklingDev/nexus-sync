import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "packages/**/src/**/*.test.ts",
      "apps/obsidian-plugin/src/**/*.test.ts",
      "apps/cli/src/**/*.test.ts",
      "tests/**/*.test.ts"
    ],
    environment: "node"
  }
});
