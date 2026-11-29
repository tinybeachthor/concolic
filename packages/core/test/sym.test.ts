import { afterAll, describe, expect, it } from "vitest";
import { decodeStrLit, numLit, SmtTranslator, Solver, strLit, SymKind, SymOp, type SymTrace } from "../src/index.ts";

describe("string literals", () => {
  it("round-trips through SMT-LIB escapes, one character per UTF-16 unit", () => {
    for (const str of ['a"b', "back\\slash", "line\nfeed", "emoji 😀", ""]) {
      expect(decodeStrLit(strLit(str))).toBe(str);
    }
    expect(strLit('say "hi"')).toBe('"say ""hi"""');
    expect(strLit("\n")).toBe('"\\u{a}"');
  });
});

describe("numLit", () => {
  it("writes exact integer and fractional literals", () => {
    expect(numLit(-5, "Int")).toEqual({ s: "(- 5)", sort: "Int" });
    expect(numLit(0.5, "Int")).toEqual({ s: "(/ 1.0 2.0)", sort: "Real" });
    expect(numLit(-0.75, "Real")).toEqual({ s: "(- (/ 3.0 4.0))", sort: "Real" });
    expect(() => numLit(NaN, "Int")).toThrow();
  });
});

/** trace with one numeric var x and one branch on `op(x, k)` */
function traceOf(op: SymOp, k: number, cmp: SymOp, rhs: number): SymTrace {
  return {
    vars: [{ name: "x", kind: SymKind.NUM, node: 1, concrete: 0 }],
    nodes: [
      0,
      [SymOp.VAR, SymKind.NUM, 0, 0, 0],
      [SymOp.NUM, SymKind.NUM, 0, 0, k],
      [op, SymKind.NUM, 1, 2, 0],
      [SymOp.NUM, SymKind.NUM, 0, 0, rhs],
      [cmp, SymKind.BOOL, 3, 4, 0],
    ],
    strs: [],
    trace: [[1, 1, 0, 5, 1]],
    events: [],
    truncated: false,
  };
}

describe("SmtTranslator + Z3", () => {
  const solver = new Solver({ timeoutMs: 2000 });
  afterAll(() => solver.close());

  async function solveFor(t: SymTrace, extra: string[] = []): Promise<number | undefined> {
    const tr = new SmtTranslator(t);
    const c = tr.branch(5, true)!;
    const r = await solver.check(tr.declarations(), [c, ...extra], ["|x|"]);
    return r.status === "sat" ? (r.model.get("|x|") as number) : undefined;
  }

  it("models JS % with the dividend's sign", async () => {
    const x = await solveFor(traceOf(SymOp.MOD, 3, SymOp.SEQ, -1));
    expect(x).toBeDefined();
    expect(x! % 3).toBe(-1);
  });

  it("models 32-bit bitwise ops", async () => {
    const x = await solveFor(traceOf(SymOp.BXOR, 0x0f, SymOp.SEQ, -16), ["(> |x| 1000000)"]);
    expect(x).toBeDefined();
    expect(x! ^ 0x0f).toBe(-16);
  });

  it("models division as real division", async () => {
    const x = await solveFor(traceOf(SymOp.DIV, 4, SymOp.SEQ, 2.5));
    expect(x).toBe(10);
  });

  it("reports unsat", async () => {
    const t = traceOf(SymOp.MUL, 2, SymOp.SEQ, 7); // 2x = 7 has no integer solution
    expect(await solveFor(t)).toBeUndefined();
  });
});

describe("pins", () => {
  it("states reads inside a string at constant indexes as one length, in every number sort", () => {
    // pins of s.charAt(2) and s.at(-4) being inside s
    const t: SymTrace = {
      vars: [{ name: "s", kind: SymKind.STR, node: 1, concrete: "abcd" }],
      nodes: [
        0,
        [SymOp.VAR, SymKind.STR, 0, 0, 0],
        [SymOp.NUM, SymKind.NUM, 0, 0, 2],
        [SymOp.STRAT, SymKind.STR, 1, 2, 0],
        [SymOp.STR, SymKind.STR, 0, 0, 0],
        [SymOp.SNE, SymKind.BOOL, 3, 4, 0],
        [SymOp.NUM, SymKind.NUM, 0, 0, -4],
        [SymOp.AT, SymKind.STR, 1, 6, 0],
        [SymOp.SNE, SymKind.BOOL, 7, 4, 0],
      ],
      strs: [""],
      trace: [],
      events: [],
      truncated: false,
    };
    for (const sort of ["Int", "BV"] as const) {
      expect(new SmtTranslator(t, sort).pins([5, 8])).toEqual(["(< 3 (str.len |s|))"]);
    }
  });
});

describe("string translation + Z3", () => {
  const solver = new Solver({ timeoutMs: 2000 });
  afterAll(() => solver.close());

  /** one string var s; branch node 5 built from `build` */
  async function solveStr(nodes: SymTrace["nodes"], strs: string[]): Promise<string | undefined> {
    const t: SymTrace = {
      vars: [{ name: "s", kind: SymKind.STR, node: 1, concrete: "" }],
      nodes,
      strs,
      trace: [[1, 1, 0, nodes.length - 1, 1]],
      events: [],
      truncated: false,
    };
    const tr = new SmtTranslator(t);
    const c = tr.branch(nodes.length - 1, true)!;
    const r = await solver.check(tr.declarations(), [c, '(str.in_re |s| (re.* (re.range "a" "z")))'], ["|s|"]);
    return r.status === "sat" ? (r.model.get("|s|") as string) : undefined;
  }

  it("models slice with negative indexes", async () => {
    // s.slice(-2) === "yz"
    const s = await solveStr(
      [
        0,
        [SymOp.VAR, SymKind.STR, 0, 0, 0],
        [SymOp.NUM, SymKind.NUM, 0, 0, -2],
        [SymOp.STRLEN, SymKind.NUM, 1, 0, 0],
        [SymOp.PAIR, SymKind.NUM, 2, 3, 0],
        [SymOp.SLICE, SymKind.STR, 1, 4, 0],
        [SymOp.STR, SymKind.STR, 0, 0, 0],
        [SymOp.SEQ, SymKind.BOOL, 5, 6, 0],
      ],
      ["yz"],
    );
    expect(s?.slice(-2)).toBe("yz");
  });

  it("models charCodeAt, indexOf and number-to-string concatenation", async () => {
    // ("n" + s.indexOf("q")) === "n3"
    const s = await solveStr(
      [
        0,
        [SymOp.VAR, SymKind.STR, 0, 0, 0],
        [SymOp.STR, SymKind.STR, 0, 0, 0],
        [SymOp.NUM, SymKind.NUM, 0, 0, 0],
        [SymOp.PAIR, SymKind.NUM, 2, 3, 0],
        [SymOp.INDEXOF, SymKind.NUM, 1, 4, 0],
        [SymOp.STR, SymKind.STR, 0, 0, 1],
        [SymOp.ADD, SymKind.STR, 6, 5, 0],
        [SymOp.STR, SymKind.STR, 0, 0, 2],
        [SymOp.SEQ, SymKind.BOOL, 7, 8, 0],
      ],
      ["q", "n", "n3"],
    );
    expect(s?.indexOf("q")).toBe(3);
  });
});
