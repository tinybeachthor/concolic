import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // sessions run real solver/engine loops
    testTimeout: 60_000,
    // exported finding repros fail by design; run them with
    //   npx vitest run --root .concolic/tests
    exclude: [...configDefaults.exclude, "**/.concolic/**"],
  },
});
