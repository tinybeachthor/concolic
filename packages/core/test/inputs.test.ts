import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { defaultArgs, extractSchema, UNDEFINED } from "../../frontend/src/index.ts";
import { applyModel, nodeForVar, parseVarName } from "../src/index.ts";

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
