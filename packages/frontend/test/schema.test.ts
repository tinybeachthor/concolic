import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { defaultArgs, extractSchema, UNDEFINED } from "../src/index.ts";

const ex = (f: string) => fileURLToPath(new URL(`../../../examples/${f}`, import.meta.url));

describe("extractSchema", () => {
  it("reads number and boolean parameters", () => {
    const s = extractSchema({ file: ex("classify.ts"), exportName: "quote" });
    expect(s.params.map((p) => [p.name, p.type, p.varName])).toEqual([
      ["age", "number", "arg0"],
      ["member", "boolean", "arg1"],
      ["items", "number", "arg2"],
    ]);
    expect(defaultArgs(s)).toEqual([0, false, 0]);
  });

  it("reads strings, literal unions and optional parameters", () => {
    const s = extractSchema({ file: ex("strings.ts"), exportName: "formatLog" });
    expect(s.params[0]!.node).toEqual({ kind: "string", literals: ["debug", "info", "warn", "error"] });
    expect(s.params[1]!.node).toEqual({ kind: "string" });
    expect(s.params[2]!.node).toEqual({ kind: "optional", inner: { kind: "number" }, absent: "undefined" });
    expect(defaultArgs(s)).toEqual(["debug", "", UNDEFINED]);
  });

  it("reads objects, arrays, optional fields and discriminated unions", () => {
    const s = extractSchema({ file: ex("orders.ts"), exportName: "orderTotal" });
    const order = s.params[0]!.node;
    expect(order.kind).toBe("object");
    if (order.kind !== "object") return;
    const field = (n: string) => order.fields.find((f) => f.name === n)!.node;
    expect(field("id")).toEqual({ kind: "string" });
    expect(field("items")).toMatchObject({ kind: "array", maxLength: 6, element: { kind: "object" } });
    expect(field("coupon")).toEqual({ kind: "optional", inner: { kind: "string" }, absent: "undefined" });
    const ship = field("shipping");
    expect(ship).toMatchObject({ kind: "union", discriminant: "kind" });
    if (ship.kind !== "union") return;
    expect(ship.variants.map((v) => v.tag)).toEqual(["pickup", "delivery"]);
    // the discriminant ranges over every tag in each variant
    expect(ship.variants[1]!.node.fields[0]).toEqual({
      name: "kind",
      node: { kind: "string", literals: ["pickup", "delivery"] },
    });
    expect(defaultArgs(s)).toEqual([{ id: "", items: [], coupon: UNDEFINED, shipping: { kind: "pickup" } }]);
  });

  it("marks types it cannot model as unsupported", () => {
    const s = extractSchema({ file: ex("bits.ts"), exportName: "lookup" });
    expect(s.params[0]).toMatchObject({ name: "table", type: "unsupported", tsType: "Map<string, number>" });
    expect(s.params[1]).toMatchObject({ name: "key", type: "string" });
  });

  it("rejects unknown exports", () => {
    expect(() => extractSchema({ file: ex("bits.ts"), exportName: "nope" })).toThrow(/no export named nope/);
  });
});
