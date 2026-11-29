import { expect, it } from "vitest";
import { inc } from "../src/target.ts";

it("in another project", () => expect(inc(1000)).toBe(1001));
