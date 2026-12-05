// What counts as a difference between two versions' results.
import { describe, expect, it } from "vitest";
import { difference, outcomeDifference, sameError } from "../src/compare.ts";

describe("difference", () => {
  it("finds nothing between equal values", () => {
    expect(difference(1, 1)).toBeUndefined();
    expect(difference("a", "a")).toBeUndefined();
    expect(difference({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] })).toBeUndefined();
    expect(difference(undefined, undefined)).toBeUndefined();
    expect(difference(null, null)).toBeUndefined();
  });

  it("treats NaN as NaN and 0 as -0", () => {
    expect(difference(NaN, NaN)).toBeUndefined();
    expect(difference(0, -0)).toBeUndefined();
    expect(difference(NaN, 0)).toBe("result");
  });

  it("names the first place two values differ", () => {
    expect(difference(1, 2)).toBe("result");
    expect(difference({ items: [{ price: 1 }, { price: 2 }] }, { items: [{ price: 1 }, { price: 3 }] })).toBe("result.items[1].price");
    expect(difference([1, 2], [1, 2, 3])).toBe("result.length");
    expect(difference({ a: 1 }, { a: 1, b: 2 })).toBe("result.b");
    expect(difference({ a: 1, b: 2 }, { a: 1 })).toBe("result.b");
  });

  it("tells values of other types apart", () => {
    expect(difference(1, "1")).toBe("result");
    expect(difference(null, {})).toBe("result");
    expect(difference([], {})).toBe("result");
    expect(difference(undefined, null)).toBe("result");
  });

  it("ignores the order of an object's keys but not of an array's elements", () => {
    expect(difference({ a: 1, b: 2 }, { b: 2, a: 1 })).toBeUndefined();
    expect(difference([1, 2], [2, 1])).toBe("result[0]");
  });

  it("compares dates, maps, sets and regular expressions by content", () => {
    expect(difference(new Date(5), new Date(5))).toBeUndefined();
    expect(difference(new Date(5), new Date(6))).toBe("result");
    expect(difference(new Date(NaN), new Date(NaN))).toBeUndefined();
    expect(difference(new Map([["a", 1]]), new Map([["a", 1]]))).toBeUndefined();
    expect(difference(new Map([["a", 1]]), new Map([["a", 2]]))).toBe("result.value[0]");
    expect(difference(new Map([["a", 1]]), new Map())).toBe("result.size");
    expect(difference(new Set([1, 2]), new Set([1, 2]))).toBeUndefined();
    expect(difference(new Set([1, 2]), new Set([1, 3]))).toBe("result.item[1]");
    expect(difference(/a/g, /a/g)).toBeUndefined();
    expect(difference(/a/g, /a/i)).toBe("result");
  });

  it("compares typed arrays and errors by content", () => {
    expect(difference(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBeUndefined();
    expect(difference(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe("result[1]");
    expect(difference(new RangeError("x"), new RangeError("x"))).toBeUndefined();
    expect(difference(new RangeError("x"), new TypeError("x"))).toBe("result");
  });

  it("does not call functions or symbols different", () => {
    expect(difference(() => 1, () => 2)).toBeUndefined();
    expect(difference({ f() {} }, { f() {} })).toBeUndefined();
    expect(difference(Symbol("a"), Symbol("b"))).toBeUndefined();
    expect(difference(() => 1, 1)).toBe("result");
  });

  it("compares class instances by their own properties, and notices a rename", () => {
    class A {
      x = 1;
    }
    class B {
      x = 1;
    }
    class A2 {
      x = 2;
    }
    const sameName = (n: number) => {
      const C = class A {
        x = n;
      };
      return new C();
    };
    expect(difference(new A(), sameName(1))).toBeUndefined();
    expect(difference(new A(), sameName(2))).toBe("result.x");
    expect(difference(new A(), new B())).toBe("result");
    expect(difference(new A(), new A2())).toBe("result");
  });

  it("survives cycles", () => {
    const a: Record<string, unknown> = { n: 1 };
    a.self = a;
    const b: Record<string, unknown> = { n: 1 };
    b.self = b;
    expect(difference(a, b)).toBeUndefined();
    const c: Record<string, unknown> = { n: 2 };
    c.self = c;
    expect(difference(a, c)).toBe("result.n");
  });

  it("compares bigints by value", () => {
    expect(difference(1n, 1n)).toBeUndefined();
    expect(difference(1n, 2n)).toBe("result");
  });
});

describe("sameError", () => {
  it("compares the names, not the messages", () => {
    expect(sameError(new TypeError("a"), new TypeError("b"))).toBe(true);
    expect(sameError(new TypeError("a"), new RangeError("a"))).toBe(false);
    expect(sameError("x", "y")).toBe(true);
    expect(sameError("x", 1)).toBe(false);
  });
});

describe("outcomeDifference", () => {
  const ret = (value: unknown) => ({ status: "return", value });
  const thrown = (name: string) => ({ status: "throw", error: { name, message: name } });

  it("compares replayed results as the engine does", () => {
    expect(outcomeDifference(ret({ a: 1 }), ret({ a: 1 }))).toBeUndefined();
    expect(outcomeDifference(ret({ a: 1 }), ret({ a: 2 }))).toBe("result.a");
    // the replay encodes values: markers are compared as plain objects
    expect(outcomeDifference(ret({ $date: 1 }), ret({ $date: 2 }))).toBe("result.$date");
  });

  it("calls the same kind of error agreement", () => {
    expect(outcomeDifference(thrown("TypeError"), thrown("TypeError"))).toBeUndefined();
    expect(outcomeDifference(thrown("TypeError"), thrown("RangeError"))).toMatch(/throws TypeError where the base throws RangeError/);
  });

  it("notices a version that returns where the other throws", () => {
    expect(outcomeDifference(ret(1), thrown("TypeError"))).toMatch(/return where the base throw/);
  });

  it("says nothing of runs that did not end", () => {
    expect(outcomeDifference({ status: "timeout" }, { status: "timeout" })).toBeUndefined();
  });
});
