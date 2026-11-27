import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // sessions run real solver/engine loops
    testTimeout: 60_000,
  },
});
