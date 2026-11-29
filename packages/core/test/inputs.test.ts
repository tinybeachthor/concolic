import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { defaultArgs, extractSchema, UNDEFINED } from "../../frontend/src/index.ts";
import { applyModel, displayName, nodeForVar, parseVarName, valueOfVar } from "../src/index.ts";

const orders = extractSchema({
  file: fileURLToPath(new URL("../../../examples/orders.ts", import.meta.url)),
  exportName: "orderTotal",
});

describe("variable paths", () => {
  it("parses names", () => {
    expect(parseVarName("arg0")).toEqual({ root: { kind: "arg", index: 0 }, steps: [], role: "value" });
    expect(parseVarName("mock.loadLimits#2.tier")).toEqual({
      root: { kind: "mock", name: "loadLimits", call: 2 },
      steps: [{ field: "tier" }],
      role: "value",
    });
    expect(parseVarName("arg1.items[2].qty")).toEqual({
      root: { kind: "arg", index: 1 },
      steps: [{ field: "items" }, { index: 2 }, { field: "qty" }],
      role: "value",
    });
    expect(parseVarName("arg0.coupon$present")?.role).toBe("present");
  });

  it("resolves array lengths and union fields against the schema", () => {
    expect(nodeForVar(orders, "arg0.items.length")).toMatchObject({ path: { role: "length" }, node: { kind: "array" } });
    expect(nodeForVar(orders, "arg0.items[0].price")?.node).toEqual({ kind: "number" });
    expect(nodeForVar(orders, "arg0.shipping.zip")?.node).toEqual({ kind: "string" });
  });
});

describe("applyModel", () => {
  const base = { args: defaultArgs(orders), mocks: {} };

  it("grows arrays before setting their elements", () => {
    const out = applyModel(base, orders, new Map<string, number | string | boolean>([
      ["arg0.items.length", 2],
      ["arg0.id", "ord_1"],
    ]));
    expect(out.args[0]).toMatchObject({ id: "ord_1", items: [{ sku: "", qty: 0, price: 0 }, { sku: "", qty: 0, price: 0 }] });
    expect(base.args[0]).toMatchObject({ items: [] }); // input untouched
  });

  it("does not let leaves recreate structure the model removed", () => {
    const two = applyModel(base, orders, new Map([["arg0.items.length", 2]]));
    const out = applyModel(two, orders, new Map<string, number>([
      ["arg0.items[1].qty", 9],
      ["arg0.items.length", 1],
    ]));
    expect((out.args[0] as { items: unknown[] }).items).toHaveLength(1);
  });

  it("switches union variants and fills the new variant's fields", () => {
    const out = applyModel(base, orders, new Map([["arg0.shipping.kind", "delivery"]]));
    expect((out.args[0] as { shipping: unknown }).shipping).toEqual({ kind: "delivery", zip: "", express: false });
    // fields of another variant are dropped
    const back = applyModel(out, orders, new Map<string, string | boolean>([
      ["arg0.shipping.kind", "pickup"],
      ["arg0.shipping.express", true],
    ]));
    expect((back.args[0] as { shipping: unknown }).shipping).toEqual({ kind: "pickup" });
  });

  it("toggles optional values", () => {
    const on = applyModel(base, orders, new Map([["arg0.coupon$present", true]]));
    expect((on.args[0] as { coupon: unknown }).coupon).toBe("a"); // truthy, see presentValue
    const off = applyModel(on, orders, new Map([["arg0.coupon$present", false]]));
    expect((off.args[0] as { coupon: unknown }).coupon).toEqual(UNDEFINED);
  });
});

describe("paths into unions, tuples, dates and collections", () => {
  const shapes = (exportName: string) =>
    extractSchema({ file: fileURLToPath(new URL("../../../examples/shapes.ts", import.meta.url)), exportName });
  const apply = (schema: ReturnType<typeof shapes>, args: unknown[], model: Record<string, number | string | boolean>) =>
    applyModel({ args, mocks: {} }, schema, new Map(Object.entries(model))).args;

  it("goes through the alternative a value is", () => {
    const sized = shapes("sized");
    const object = [{ width: 0, height: 0 }];
    expect(nodeForVar(sized, "arg0$0.width")?.node).toEqual({ kind: "number" });
    expect(nodeForVar(sized, "arg0.width")).toBeUndefined();
    expect(apply(sized, object, { "arg0$0.width": 640 })).toEqual([{ width: 640, height: 0 }]);
    // the other alternative's variables do not apply to it
    expect(apply(sized, object, { "arg0$1[2]": 5 })).toEqual(object);
    expect(apply(sized, object, { arg0$alt: 1, "arg0$1[2]": 5 })).toEqual([[0, 0, 5]]);
    expect(valueOfVar({ args: object, mocks: {} }, sized, "arg0$alt")).toBe(0);
    expect(displayName(sized, "arg0$1[2]")).toBe("v[2]");
  });

  it("keeps the one alternative with parts unnamed", () => {
    const source = shapes("source");
    expect(apply(source, [""], { arg0$alt: 1, "arg0.retries": 3 })).toEqual([{ url: "a", retries: 3 }].map((o) => ({ ...o, url: expect.any(String) })));
  });

  it("keeps a minimum length", () => {
    const head = shapes("head");
    expect(apply(head, [[4, 5]], { "arg0.length": 0 })).toEqual([[4]]);
  });

  it("sets whether a Date is valid and its time", () => {
    const parsed = shapes("parsed");
    expect(apply(parsed, [{ $date: 5 }], { arg0$time: 9 })).toEqual([{ $date: 9 }]);
    expect(apply(parsed, [{ $date: 5 }], { arg0$valid: false, arg0$time: 9 })).toEqual([{ $date: null }]);
    expect(valueOfVar({ args: [{ $date: null }], mocks: {} }, parsed, "arg0$valid")).toBe(false);
    expect(displayName(parsed, "arg0$time")).toBe("when.getTime()");
  });

  it("sizes a Map with distinct keys, then sets keys and values", () => {
    const price = shapes("price");
    const out = apply(price, [{ $map: [] }, ""], { arg0$size: 3, "arg0$key[1]": "tax", "arg0$val[1]": -1 });
    expect(out[0]).toEqual({ $map: [["", 0], ["tax", -1], ["aa", 0]] });
    expect(valueOfVar({ args: out, mocks: {} }, price, "arg0$size")).toBe(3);
    expect(valueOfVar({ args: out, mocks: {} }, price, "arg0$key[1]")).toBe("tax");
    // a repeated key is one entry
    expect(apply(price, out, { "arg0$key[2]": "tax" })[0]).toEqual({ $map: [["", 0], ["tax", -1]] });
  });
});
