import { expect, it, vi } from "vitest";
import { price } from "../src/target.ts";

vi.mock("../src/db.ts", () => ({ limit: () => 500 }));

it("prices small orders", () => expect(price({ qty: 2, code: "ab" })).toBe(200));
it("caps large orders", () => expect(price({ qty: 9, code: "ab" })).toBe(500));
it("prices one", () => expect(price({ qty: 1, code: "ab" })).toBe(100));
it("rejects empty orders", () => expect(() => price({ qty: 0, code: "ab" })).toThrow(RangeError));
