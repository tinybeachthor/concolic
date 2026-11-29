import { beforeAll, describe, expect, it, test } from "vitest";
import pick, { inc, later, untouched } from "../src/target.ts";
import { safeInc } from "../src/caller.ts";

describe("inc", () => {
  beforeAll(() => void inc(100));
  it("adds", () => expect(inc(1)).toBe(2));
  it("fails", () => expect(inc(7)).toBe(0));
  it.fails("known failure", () => expect(inc(9)).toBe(0));
  it("rejects negatives", () => expect(() => inc(-1)).toThrow(RangeError));
  test.each([2, 3])("each %i", (n) => expect(inc(n)).toBe(n + 1));
  it("through other code", () => expect(safeInc(-5)).toBe(untouched - 41));
  it.skip("skipped", () => void inc(12));
  it.concurrent("concurrent a", async () => {
    await new Promise((r) => setTimeout(r, 10));
    inc(51);
  });
  it.concurrent("concurrent b", async () => void inc(52));
});

describe("others", () => {
  it("default export, snapshotting arguments", () => {
    const list = [1];
    expect(pick({ k: "a", v: undefined }, list)).toBe(0);
    expect(list).toEqual([1, 0]);
  });
  it("async", async () => {
    await expect(later("x")).resolves.toBe("x");
    await expect(later("")).rejects.toThrow("empty");
  });
  it("unrepresentable", () => {
    expect(pick({ k: "m", v: new URL("x:y") as unknown as number })).toBeTruthy();
  });
});
