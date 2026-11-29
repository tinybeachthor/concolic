import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { defaultArgs, extractSchema, inferNode, mergeShapes, misfit, UNDEFINED } from "../src/index.ts";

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

  const node = (exportName: string, i = 0) => extractSchema({ file: ex("shapes.ts"), exportName }).params[i]!.node;
  const text = { kind: "string" };
  const num = { kind: "number" };
  const object = (fields: Record<string, unknown>) => ({ kind: "object", fields: Object.entries(fields).map(([name, node]) => ({ name, node })) });

  it("reads intersections, brands on objects and constrained type parameters", () => {
    expect(node("quota")).toEqual(object({ name: text, used: num, limit: num }));
    expect(node("greet")).toEqual(object({ name: text }));
    expect(node("largest")).toMatchObject({ kind: "array", element: object({ size: num }) });
  });

  it("reads rest parameters", () => {
    const s = extractSchema({ file: ex("shapes.ts"), exportName: "sum" });
    expect(s.params.map((p) => [p.name, p.type, !!p.rest])).toEqual([["first", "number", false], ["rest", "array", true]]);
  });

  it("reads tuples and minimum lengths", () => {
    expect(node("point")).toEqual({ kind: "tuple", elements: [text, num] });
    expect(node("range")).toEqual({ kind: "tuple", elements: [num, { kind: "optional", inner: num, absent: "undefined" }] });
    expect(node("head")).toEqual({ kind: "array", element: num, minLength: 1, maxLength: 6 });
  });

  it("reads unions of different kinds", () => {
    expect(node("tags")).toEqual({ kind: "alts", alts: [text, { kind: "array", element: text, maxLength: 6 }] });
    expect(node("lookupBy")).toMatchObject({ kind: "alts", alts: [{ kind: "object" }, { kind: "object" }] });
    expect(node("label")).toEqual({ kind: "optional", absent: "undefined", inner: { kind: "alts", alts: [text, { kind: "null" }] } });
    expect(node("matcher")).toEqual({ kind: "string", dropped: ["RegExp"] });
    expect(node("measure")).toMatchObject({ kind: "alts", alts: [{ kind: "string", literals: ["none"] }, { kind: "tuple" }] });
  });

  it("names the differing fields of variants apart", () => {
    const cup = node("cup");
    expect(cup).toMatchObject({ kind: "union", variants: [{ node: { fields: [{ name: "kind" }, { name: "size", own: 0 }] } }, { node: { fields: [{ name: "kind" }, { name: "size", own: 1 }] } }] });
  });

  it("reads Dates, Maps and Sets", () => {
    expect(node("stay")).toEqual({ kind: "date" });
    expect(node("price")).toEqual({ kind: "map", key: text, value: num, maxLength: 6 });
    expect(node("roles")).toEqual({ kind: "set", element: text, maxLength: 6 });
    const s = extractSchema({ file: ex("bits.ts"), exportName: "lookup" });
    expect(s.params[0]!.type).toBe("map");
    expect(defaultArgs(s)).toEqual([{ $map: [] }, ""]);
  });

  it("marks types it cannot model as unsupported", () => {
    const file = join(mkdtempSync(join(tmpdir(), "concolic-schema-")), "t.ts");
    writeFileSync(file, `class Box { #n = 0; get() { return this.#n; } }
class Table extends Map<string, number> {}
export function f(box: Box, table: Table, keyed: Map<{ id: number }, string>, big: bigint, anything: unknown) {}
`);
    const s = extractSchema({ file, exportName: "f" });
    expect(s.params.map((p) => p.type)).toEqual(["unsupported", "unsupported", "unsupported", "unsupported", "unsupported"]);
    expect(s.params.map((p) => p.node.kind === "unsupported" && !!p.node.opaque)).toEqual([false, false, false, false, true]);
  });

  it("rejects unknown exports", () => {
    expect(() => extractSchema({ file: ex("bits.ts"), exportName: "nope" })).toThrow(/no export named nope/);
  });
});

describe("shapes from values", () => {
  const optional = (inner: unknown, absent = "undefined") => ({ kind: "optional", inner, absent });
  const text = { kind: "string" };
  const num = { kind: "number" };

  it("keeps values of different kinds apart", () => {
    expect(inferNode(["a", ["b"]])).toEqual({ kind: "alts", alts: [text, { kind: "array", element: text, maxLength: 6 }] });
    expect(inferNode(["a", null, UNDEFINED])).toEqual(optional({ kind: "alts", alts: [text, { kind: "null" }] }));
    expect(inferNode([{ $date: 1 }, 2])).toEqual({ kind: "alts", alts: [num, { kind: "date" }] });
    expect(inferNode([{ $map: [["a", 1]] }])).toEqual({ kind: "map", key: text, value: num, maxLength: 6 });
    expect(inferNode([{ $set: [1, 2] }])).toEqual({ kind: "set", element: num, maxLength: 6 });
  });

  it("merges shapes from several call sites", () => {
    const s = { kind: "string" } as const;
    const n = { kind: "number" } as const;
    const list = { kind: "array", element: s, maxLength: 6 } as const;
    expect(mergeShapes(s, list)).toEqual({ kind: "alts", alts: [s, list] });
    expect(mergeShapes(mergeShapes(s, list)!, n)).toEqual({ kind: "alts", alts: [n, s, list] });
    expect(mergeShapes(s, { kind: "null" })).toEqual(optional(s, "null"));
    expect(mergeShapes(optional(s, "null") as never, { kind: "unsupported", tsType: "undefined" })).toEqual(
      optional({ kind: "alts", alts: [s, { kind: "null" }] }),
    );
    expect(mergeShapes({ kind: "tuple", elements: [s] }, list)).toEqual(list);
  });

  it("says why a value does not fit", () => {
    expect(misfit({ kind: "date" }, { $date: null }, "d")).toBeUndefined();
    expect(misfit({ kind: "date" }, "2026", "d")).toBe("d: not a Date");
    expect(misfit({ kind: "array", element: num as never, minLength: 2, maxLength: 6 }, [1], "a")).toBe("a: shorter than 2");
    expect(misfit({ kind: "tuple", elements: [num as never] }, [1, 2], "t")).toBe("t: longer than 1");
  });
});
