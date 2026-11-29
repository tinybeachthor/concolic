import { defineConfig } from "vitest/config";

// two projects: one extending the root config, one standing alone
export default defineConfig({
  test: {
    projects: [
      { extends: true, test: { name: "unit", include: ["test/**/*.test.ts"] } },
      { test: { name: "other", include: ["other/**/*.test.ts"] } },
    ],
  },
});
