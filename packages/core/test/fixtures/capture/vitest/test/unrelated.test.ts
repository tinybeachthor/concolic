import { expect, it } from "vitest";
import { unrelated } from "../src/unrelated.ts";

it("is not run: it does not import the target", () => expect(unrelated).toBe(1));
