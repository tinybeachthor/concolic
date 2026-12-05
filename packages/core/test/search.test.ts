import { describe, expect, it } from "vitest";
import { Evaluator } from "../src/evaluate.ts";
import { branchDistance, search, type SearchProblem } from "../src/search.ts";
import { SymKind, SymOp, type ModelValue } from "../src/index.ts";
import { TraceBuilder } from "./traces.ts";

const { NUM, BOOL, STR } = SymKind;

function problem(tb: TraceBuilder, atoms: [number, boolean][], extra: Partial<SearchProblem> = {}): SearchProblem {
  return {
    trace: tb.trace,
    atoms: atoms.map(([node, taken]) => ({ node, taken })),
    vars: tb.trace.vars.map((v) => ({ name: v.name, kind: v.kind, start: v.kind === BOOL ? !!v.concrete : (v.concrete as ModelValue) })),
    env: () => undefined,
    project: (_n, v) => v,
    maxEvals: 5000,
    maxMs: 2000,
    ...extra,
  };
}

/** every atom holds under the result */
function holds(tb: TraceBuilder, atoms: [number, boolean][], values: Map<string, ModelValue>): boolean {
  const ev = new Evaluator(tb.trace, (n) => values.get(n));
  return atoms.every(([node, taken]) => ev.truth(node) === taken);
}

describe("branchDistance", () => {
  it("measures comparisons in both directions", () => {
    const tb = new TraceBuilder();
    const x = tb.var("x", NUM, 3);
    const lt = tb.op(SymOp.LT, BOOL, x, tb.num(10));
    const eq = tb.op(SymOp.SEQ, BOOL, x, tb.num(10));
    const ev = new Evaluator(tb.trace, () => 3);
    expect(branchDistance(ev, tb.trace.nodes, lt, true)).toBe(0);
    expect(branchDistance(ev, tb.trace.nodes, lt, false)).toBe(7);
    expect(branchDistance(ev, tb.trace.nodes, eq, true)).toBe(7);
    expect(branchDistance(ev, tb.trace.nodes, eq, false)).toBe(0);
    const not = tb.op(SymOp.LNOT, BOOL, eq);
    expect(branchDistance(ev, tb.trace.nodes, not, false)).toBe(7);
  });

  it("measures string prefixes and equality", () => {
    const tb = new TraceBuilder();
    const s = tb.var("s", STR, "abd");
    const starts = tb.op(SymOp.STARTS, BOOL, s, tb.str("abc"));
    const eq = tb.op(SymOp.SEQ, BOOL, s, tb.str("abd"));
    const ev = new Evaluator(tb.trace, () => "abd");
    expect(branchDistance(ev, tb.trace.nodes, starts, true)).toBeCloseTo(1 + 1 / 65536);
    expect(branchDistance(ev, tb.trace.nodes, eq, true)).toBe(0);
    expect(branchDistance(ev, tb.trace.nodes, eq, false)).toBe(1);
  });
});

describe("search", () => {
  it("solves x + 3 === 1000 by input-to-state or a linear step", () => {
    const tb = new TraceBuilder();
    const x = tb.var("x", NUM, 0);
    const c = tb.op(SymOp.SEQ, BOOL, tb.op(SymOp.ADD, NUM, x, tb.num(3)), tb.num(1000));
    const r = search(problem(tb, [[c, true]]));
    expect(r.end).toBe("solved");
    expect(r.values!.get("x")).toBe(997);
    expect(r.evals).toBeLessThan(20);
  });

  it("solves 2*x - 7 > 10000 in a few steps", () => {
    const tb = new TraceBuilder();
    const x = tb.var("x", NUM, 1);
    const c = tb.op(SymOp.GT, BOOL, tb.op(SymOp.SUB, NUM, tb.op(SymOp.MUL, NUM, tb.num(2), x), tb.num(7)), tb.num(10000));
    const r = search(problem(tb, [[c, true]]));
    expect(r.end).toBe("solved");
    expect(holds(tb, [[c, true]], r.values!)).toBe(true);
    expect(r.evals).toBeLessThan(20);
  });

  it("descends on a nonlinear equality with two variables", () => {
    const tb = new TraceBuilder();
    const x = tb.var("x", NUM, 1);
    const y = tb.var("y", NUM, 1);
    const cube = tb.op(SymOp.MUL, NUM, tb.op(SymOp.MUL, NUM, x, x), x);
    const c = tb.op(SymOp.SEQ, BOOL, tb.op(SymOp.ADD, NUM, cube, y), tb.num(987654321));
    const pre = tb.op(SymOp.LT, BOOL, y, tb.num(1000));
    const atoms: [number, boolean][] = [[pre, true], [c, true]];
    const r = search(problem(tb, atoms));
    expect(r.end).toBe("solved");
    expect(holds(tb, atoms, r.values!)).toBe(true);
  });

  it("splices a constant into a string read by slice", () => {
    const tb = new TraceBuilder();
    const s = tb.var("s", STR, "xxxxxxx");
    const c = tb.op(SymOp.SEQ, BOOL, tb.op3(SymOp.SLICE, STR, s, tb.num(2), tb.num(5)), tb.str("abc"));
    const r = search(problem(tb, [[c, true]]));
    expect(r.end).toBe("solved");
    expect(holds(tb, [[c, true]], r.values!)).toBe(true);
  });

  it("finds a character by its code", () => {
    const tb = new TraceBuilder();
    const s = tb.var("s", STR, "aaaa");
    const c = tb.op(SymOp.SEQ, BOOL, tb.op(SymOp.CHARCODE, NUM, s, tb.num(2)), tb.num(0x7a));
    const r = search(problem(tb, [[c, true]]));
    expect(r.end).toBe("solved");
    expect((r.values!.get("s") as string).charCodeAt(2)).toBe(0x7a);
  });

  it("stops at once on a condition it cannot evaluate", () => {
    const tb = new TraceBuilder();
    const x = tb.var("x", NUM, 5);
    const y = tb.var("y", NUM, 5);
    const c = tb.op(SymOp.SEQ, BOOL, tb.op(SymOp.ADD, NUM, x, y), tb.num(0x5a));
    const p = problem(tb, [[c, true]]);
    const r = search({ ...p, vars: p.vars.filter((v) => v.name === "x") });
    expect(r.end).toBe("blocked");
    expect(r.blocked).toBe(SymOp.VAR);
    expect(r.evals).toBe(1);
  });

  it("evaluates bitwise ops and regexes as JavaScript does", () => {
    const tb = new TraceBuilder();
    // the path so far holds, as it does for the run a query comes from
    const a = tb.var("a", NUM, 1234);
    const b = tb.var("b", NUM, 2);
    const h = tb.op(SymOp.BAND, NUM, tb.op(SymOp.BXOR, NUM, tb.op(SymOp.SHL, NUM, a, tb.num(3)), b), tb.num(0xff));
    const atoms: [number, boolean][] = [
      [tb.op(SymOp.GT, BOOL, a, tb.num(1000)), true],
      [tb.op(SymOp.SEQ, BOOL, h, tb.num(0x5a)), true],
    ];
    const r = search(problem(tb, atoms));
    expect(r.end).toBe("solved");
    const [x, y] = [r.values!.get("a") as number, r.values!.get("b") as number];
    expect(((x << 3) ^ y) & 0xff).toBe(0x5a);
    expect(x).toBeGreaterThan(1000);

    const t2 = new TraceBuilder();
    const s = t2.var("s", STR, "abc");
    const re = t2.op3(SymOp.RETEST, BOOL, s, t2.str("^[a-z]+$"), t2.num(0));
    const ends = t2.op(SymOp.ENDS, BOOL, s, t2.str("xyz"));
    const r2 = search(problem(t2, [[re, true], [ends, true]]));
    expect(r2.end).toBe("solved");
    expect(r2.values!.get("s")).toMatch(/^[a-z]*xyz$/);
  });

  it("keeps values where project puts them", () => {
    const tb = new TraceBuilder();
    const x = tb.var("x", NUM, 0);
    const c = tb.op(SymOp.SEQ, BOOL, x, tb.num(50));
    const r = search(problem(tb, [[c, true]], { project: (_n, v) => ((v as number) > 20 ? undefined : v) }));
    expect(r.end).not.toBe("solved");
  });
});

describe("string conditions are written where the string comes from", () => {
  /** the text after the first ";" of s */
  function field(tb: TraceBuilder, s: number, from = 0) {
    const at = tb.op3(SymOp.INDEXOF, NUM, s, tb.str(";"), tb.num(from));
    return tb.op3(SymOp.SLICE, SymKind.STR, s, tb.op(SymOp.ADD, NUM, at, tb.num(1)), tb.op(SymOp.STRLEN, NUM, s));
  }

  it("makes a cut-out field equal a constant", () => {
    const tb = new TraceBuilder();
    const s = tb.var("s", STR, "ab;cd");
    const c = tb.op(SymOp.SEQ, BOOL, field(tb, s), tb.str("xyz"));
    const r = search(problem(tb, [[c, true]]));
    expect(r.end).toBe("solved");
    expect(r.values!.get("s")).toBe("ab;xyz");
    expect(r.move).toBe("write");
    expect(r.evals).toBeLessThan(10);
  });

  it("keeps the earlier conditions", () => {
    const tb = new TraceBuilder();
    const s = tb.var("s", STR, "k=v");
    const atoms: [number, boolean][] = [
      [tb.op(SymOp.STARTS, BOOL, s, tb.str("k=")), true],
      [tb.op(SymOp.SEQ, BOOL, tb.op3(SymOp.SLICE, SymKind.STR, s, tb.num(2), tb.op(SymOp.STRLEN, NUM, s)), tb.str("w")), true],
    ];
    const r = search(problem(tb, atoms));
    expect(r.end).toBe("solved");
    expect(r.values!.get("s")).toBe("k=w");
  });

  it("removes a character from the field without touching the rest", () => {
    const tb = new TraceBuilder();
    const s = tb.var("s", STR, "a;b%c;d");
    const f = field(tb, s);
    const first = tb.op(SymOp.SEQ, BOOL, tb.op3(SymOp.INDEXOF, NUM, f, tb.str("%"), tb.num(0)), tb.num(-1));
    const r = search(problem(tb, [[first, true]]));
    expect(r.end).toBe("solved");
    expect((r.values!.get("s") as string).startsWith("a;")).toBe(true);
    expect(r.values!.get("s")).not.toContain("%");
  });

  it("makes a field match a pattern, and not match it", () => {
    const tb = new TraceBuilder();
    const s = tb.var("s", STR, "a;bcd");
    const m = tb.op3(SymOp.RETEST, BOOL, field(tb, s), tb.str("^-?[0-9]+$"), tb.num(0));
    const yes = search(problem(tb, [[m, true]]));
    expect(yes.end).toBe("solved");
    expect(yes.values!.get("s")).toMatch(/^a;-?[0-9]+$/);

    const t2 = new TraceBuilder();
    const s2 = t2.var("s", STR, "a;123");
    const m2 = t2.op3(SymOp.RETEST, BOOL, field(t2, s2), t2.str("^-?[0-9]+$"), t2.num(0));
    const no = search(problem(t2, [[m2, false]]));
    expect(no.end).toBe("solved");
    expect(no.values!.get("s")).not.toMatch(/^a;-?[0-9]+$/);
  });

  it("writes the digits a parsed field is compared with", () => {
    const tb = new TraceBuilder();
    const s = tb.var("s", STR, "a;bcd");
    const c = tb.op(SymOp.SEQ, BOOL, tb.op(SymOp.PARSEINT, NUM, field(tb, s)), tb.num(4242));
    const r = search(problem(tb, [[c, true]]));
    expect(r.end).toBe("solved");
    expect(r.values!.get("s")).toBe("a;4242");
  });

  it("empties a field that is a condition", () => {
    const tb = new TraceBuilder();
    const s = tb.var("s", STR, "a;bcd");
    const r = search(problem(tb, [[field(tb, s), false]]));
    expect(r.end).toBe("solved");
    expect(r.values!.get("s")).toBe("a;");
  });

  it("writes a number that is part of a string", () => {
    const tb = new TraceBuilder();
    const n = tb.var("n", NUM, 3);
    const joined = tb.op(SymOp.ADD, SymKind.STR, tb.str("max-age="), n);
    const c = tb.op(SymOp.SEQ, BOOL, joined, tb.str("max-age=17"));
    const r = search(problem(tb, [[c, true]]));
    expect(r.end).toBe("solved");
    expect(r.values!.get("n")).toBe(17);
  });

  it("changes a variable that is one piece of a concatenation", () => {
    const tb = new TraceBuilder();
    const a = tb.var("a", STR, "xx");
    const b = tb.var("b", STR, "yy");
    const joined = tb.op(SymOp.ADD, SymKind.STR, tb.op(SymOp.ADD, SymKind.STR, a, tb.str("=")), b);
    const c = tb.op(SymOp.SEQ, BOOL, joined, tb.str("xx=zzz"));
    const r = search(problem(tb, [[c, true]]));
    expect(r.end).toBe("solved");
    expect(r.values!.get("a")).toBe("xx");
    expect(r.values!.get("b")).toBe("zzz");
  });

  it("gives up on a string of thousands of pieces (a padding) in a moment", () => {
    const tb = new TraceBuilder();
    const s = tb.var("s", STR, "ab");
    let big = s;
    for (let i = 0; i < 12; i++) big = tb.op(SymOp.ADD, SymKind.STR, big, big);
    const c = tb.op(SymOp.SEQ, BOOL, big, tb.str("z".repeat(8000)));
    const t0 = performance.now();
    const r = search(problem(tb, [[c, true]]));
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(r.end).not.toBe("solved");
  });
});
