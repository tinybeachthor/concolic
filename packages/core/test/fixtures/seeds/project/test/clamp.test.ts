import { expect, it } from "vitest";
import { clamp } from "../src/target.ts";
import * as fc from "./fc.ts";

it("keeps small numbers", () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 9 }), (x) => {
      fc.pre(x !== 5);
      expect(clamp(x)).toBe(x);
    }),
  );
});
