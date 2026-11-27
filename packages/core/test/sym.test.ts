import { afterAll, describe, expect, it } from "vitest";
import { numLit, SmtTranslator, Solver, SymKind, SymOp, type SymTrace } from "../src/index.ts";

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
