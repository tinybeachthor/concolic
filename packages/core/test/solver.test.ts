// The solver backends: what each takes, how its answers and failures read, and
// how the portfolios are put together. A solver that is not installed is skipped.
import { spawnSync } from "node:child_process";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { checkBv, createBvSolver, createSolver, Solver, SolverPortfolio, SolverUnsupported, type SmtSolver, type SolverKind } from "../src/index.ts";

const has = (bin: string) => spawnSync(bin, ["--version"], { stdio: "ignore" }).status === 0;
const installed = { z3: true, cvc5: has("cvc5"), yices: has("yices-smt2"), stp: has("stp") };

const open: SmtSolver[] = [];
const solver = (kind: SolverKind, timeoutMs = 5000) => {
  const s = new Solver({ kind, timeoutMs, unsatCores: true });
  open.push(s);
  return s;
};
afterAll(() => {
  for (const s of open) s.close();
});

const bv = (name: string, width: number) => `(declare-const |${name}| (_ BitVec ${width}))`;

/** factoring a 123-bit semiprime: more than any budget here */
const HARD = {
  decls: [bv("x", 64), bv("y", 64)],
  asserts: [
    `(= (bvmul ((_ zero_extend 64) |x|) ((_ zero_extend 64) |y|)) (_ bv${2305843009213693951n * 4611686018427387847n} 128))`,
    "(bvugt |x| (_ bv1 64))",
    "(bvugt |y| (_ bv1 64))",
  ],
};

describe("what each solver takes", () => {
  const takes = (decls: string[], assertion: string) => {
    const text = [...decls, assertion].join("\n");
    return (["z3", "cvc5", "yices", "stp"] as const).filter((k) => solver(k).accepts(text));
  };

  it("keeps strings to Z3 and cvc5", () => {
    expect(takes(["(declare-const |s| String)"], '(str.prefixof "a" |s|)')).toEqual(["z3", "cvc5"]);
  });

  it("keeps numbers from STP", () => {
    expect(takes(["(declare-const |n| Int)"], "(> |n| 3)")).toEqual(["z3", "cvc5", "yices"]);
    expect(takes([bv("a", 8)], "(= (bv2nat |a|) 3)")).not.toContain("stp");
  });

  it("gives bit-vector queries to all, whatever the variables are called", () => {
    expect(takes([bv("arg0.re.Int", 8), bv("str.mod", 8)], "(=> (bvslt |arg0.re.Int| |str.mod|) (bvsgt |str.mod| #x00))")).toEqual(["z3", "cvc5", "yices", "stp"]);
  });

  it("keeps Int-to-bit-vector conversions from Yices", () => {
    expect(takes(["(declare-const |n| Int)"], "(= ((_ int2bv 8) |n|) #x01)")).toEqual(["z3", "cvc5"]);
  });
});

describe.skipIf(!installed.yices)("yices", () => {
  const decls = ["(declare-const |x| Int)", "(declare-const |y| Real)", bv("a", 64)];

  it("reads models over integers, reals and bit-vectors", async () => {
    const r = await solver("yices").check(decls, ["(= |x| (- 5))", "(= (* 3.0 |y|) 1.0)", "(= |a| (bvneg (_ bv2 64)))"], ["|x|", "|y|", "|a|"]);
    expect(r.status).toBe("sat");
    expect(r.solver).toBe("yices");
    expect(r.model.get("|x|")).toBe(-5);
    expect(r.model.get("|y|")).toBeCloseTo(1 / 3);
    expect(r.model.get("|a|")).toBe(-2);
  });

  it("reports unsat cores in the query's own assertions", async () => {
    const r = await solver("yices").check(decls, ["(> |x| 3)", "(< |x| 2)", "(< |x| 9)"], ["|x|"]);
    expect(r.status).toBe("unsat");
    expect(r.core?.sort()).toEqual(["(< |x| 2)", "(> |x| 3)"]);
  });

  // with cores it says so at check-sat and carries on; without, it exits
  it.each([true, false])("declines non-linear arithmetic and goes on (cores: %s)", async (cores) => {
    const s = solver("yices");
    await expect(s.check(decls, ["(= (* |x| |x|) 49)"], ["|x|"], { cores })).rejects.toThrow(SolverUnsupported);
    const r = await s.check(decls, ["(= |x| 7)"], ["|x|"], { cores });
    expect(r.model.get("|x|")).toBe(7);
  });

  it("hands a query it declines to the next solver at once", async () => {
    const p = new SolverPortfolio([solver("yices"), solver("z3")], 60_000);
    const r = await p.check(decls, ["(= (* |x| |x|) 49)", "(> |x| 0)"], ["|x|"]);
    expect(r).toMatchObject({ status: "sat", solver: "z3" });
    expect(r.model.get("|x|")).toBe(7);
  });
});

describe.skipIf(!installed.stp)("stp", () => {
  it("reads signed models of any width", async () => {
    const r = await solver("stp").check(
      [bv("a", 5), bv("b", 13), bv("c", 16), "(declare-const |p| Bool)"],
      ["(= |a| (_ bv29 5))", "(= |b| (_ bv8187 13))", "(= |c| (_ bv65 16))", "(not |p|)"],
      ["|a|", "|b|", "|c|", "|p|"],
    );
    expect(Object.fromEntries(r.model)).toEqual({ "|a|": -3, "|b|": -5, "|c|": 65, "|p|": false });
  });

  it("answers unsat without a core", async () => {
    const r = await solver("stp").check([bv("a", 8)], ["(= |a| #x01)", "(= |a| #x02)"], ["|a|"]);
    expect(r.status).toBe("unsat");
    expect(r.core).toBeUndefined();
    expect(r.model.size).toBe(0);
  });

  it("checks layers up to the first that is not sat", async () => {
    const res = await solver("stp").checkLayers([bv("a", 8)], [["(bvsgt |a| #x00)"], ["(bvslt |a| #x00)"], ["true"]], ["|a|"]);
    expect(res.map((r) => r.status)).toEqual(["sat", "unsat"]);
  });
});

describe.each(["yices", "stp"] as const)("%s", (kind) => {
  it.skipIf(!installed[kind])("is cut off at its budget and goes on", async () => {
    const s = solver(kind, 100);
    expect((await s.check(HARD.decls, HARD.asserts, ["|x|"])).status).toBe("unknown");
    expect(s.hangs).toBe(1);
    expect((await s.check([bv("a", 8)], ["(= |a| #x01)"], ["|a|"])).model.get("|a|")).toBe(1);
  });
});

describe.each(["z3", "yices", "stp"] as const)("bounded strings on %s", (kind) => {
  const decls = ["(declare-const |s| String)"];
  const bounds = ["(<= (str.len |s|) 4)"];

  it.skipIf(!installed[kind])("solves them as bit-vectors", async () => {
    const s = solver(kind);
    const [sat] = await checkBv(s, decls, [[...bounds, '(str.prefixof "ab" |s|)', "(= (str.len |s|) 3)"]], ["|s|"]);
    expect(sat!.status).toBe("sat");
    expect(sat!.model.get("|s|")).toMatch(/^ab[^]$/);
    const [unsat] = await checkBv(s, decls, [[...bounds, "(> (str.len |s|) 4)"]], ["|s|"]);
    expect(unsat!.status).toBe("unsat");
  });
});

describe("portfolios", () => {
  const before = process.env.CONCOLIC_SOLVERS;
  afterEach(() => {
    if (before === undefined) delete process.env.CONCOLIC_SOLVERS;
    else process.env.CONCOLIC_SOLVERS = before;
  });
  const kinds = (want: string, create: () => SmtSolver) => {
    process.env.CONCOLIC_SOLVERS = want;
    const s = create();
    open.push(s);
    return s instanceof SolverPortfolio ? s.solvers.map((x) => x.kind) : [(s as Solver).kind];
  };

  it.skipIf(!installed.yices || !installed.stp)("follow CONCOLIC_SOLVERS", () => {
    expect(kinds("stp,z3", createSolver)).toEqual(["stp", "z3"]);
    expect(kinds("yices,z3", createBvSolver)).toEqual(["yices", "z3"]);
    expect(kinds("stp", createBvSolver)).toEqual(["stp"]);
  });

  it.skipIf(!installed.cvc5 || !installed.yices || !installed.stp)("start strings on Z3 and bit-vectors on Yices", () => {
    delete process.env.CONCOLIC_SOLVERS;
    const defaults = (s: SmtSolver) => (open.push(s), (s as SolverPortfolio).solvers.map((x) => x.kind));
    expect(defaults(createSolver())).toEqual(["z3", "cvc5", "yices", "stp"]);
    expect(defaults(createBvSolver())).toEqual(["yices", "z3", "stp"]);
  });

  it.skipIf(!installed.cvc5 || !installed.stp)("keep a solver that takes every query", () => {
    // STP alone cannot do strings; cvc5 does not join the bit-vector queries
    expect(kinds("stp", createSolver)).toEqual(["z3", "stp"]);
    expect(kinds("cvc5", createSolver)).toEqual(["cvc5"]);
    expect(kinds("cvc5", createBvSolver)).toEqual(["z3"]);
  });
});
