import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // sessions run real solver/engine loops
    testTimeout: 60_000,
    // exported finding repros fail by design; run them with
    //   npx vitest run --root .concolic/tests
    // .claude/worktrees: other sessions' checkouts (their own builds)
    exclude: [...configDefaults.exclude, "**/.concolic/**", ".claude/**"],
  },
});
