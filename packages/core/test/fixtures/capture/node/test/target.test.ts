import assert from "node:assert/strict";
import { before, describe, it, test } from "node:test";
import pick, { inc, later, untouched } from "../src/target.ts";
import { safeInc } from "../src/caller.ts";

describe("inc", () => {
  before(() => void inc(100));
  it("adds", () => assert.equal(inc(1), 2));
  it("fails", () => assert.equal(inc(7), 0));
  it("rejects negatives", () => assert.throws(() => inc(-1), RangeError));
  for (const n of [2, 3]) it(`each ${n}`, () => assert.equal(inc(n), n + 1));
  it("through other code", () => assert.equal(safeInc(-5), untouched - 41));
  it.skip("skipped", () => void inc(12));
});

test("nested", async (t) => {
  await t.test("inner", () => void inc(20));
});

test("default export, snapshotting arguments", () => {
  const list = [1];
  assert.equal(pick({ k: "a", v: undefined }, list), 0);
  assert.deepEqual(list, [1, 0]);
});

test("async", async () => {
  assert.equal(await later("x"), "x");
  await assert.rejects(later(""), /empty/);
});

test("unrepresentable", () => {
  assert.ok(pick({ k: "m", v: new URL("x:y") as unknown as number }));
});
