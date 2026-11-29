// Kissat through the bit-blaster must agree with SMT-LIB bit-vector
// semantics: every operator against a BigInt reference, logged queries
// against Z3, and its place in the solver portfolios.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { compare, parseLog } from "../../../scripts/bench-queries.ts";
import { BitBlaster, BitblastUnsupported } from "../src/bitblast.ts";
import { checkBv } from "../src/bvenc.ts";
import { kissatAvailable, KissatSolver } from "../src/kissat.ts";
import { createBvSolver, createSolver, Solver, SolverAborted, SolverPortfolio, SolverUnsupported } from "../src/solver.ts";
import { SmtTranslator, SymKind, SymOp, type SymTrace } from "../src/sym.ts";

const lit = (v: bigint, w: number) => `(_ bv${BigInt.asUintN(w, v)} ${w})`;

/** reference semantics (SMT-LIB FixedSizeBitVectors) on unsigned operands */
function reference(w: number): Record<string, (a: bigint, b: bigint) => bigint> {
  const u = (v: bigint) => BigInt.asUintN(w, v);
  const s = (v: bigint) => BigInt.asIntN(w, v);
  const ones = u(-1n);
  const abs = (v: bigint) => (s(v) < 0n ? u(-v) : v);
  const udiv = (a: bigint, b: bigint) => (b === 0n ? ones : a / b);
  const urem = (a: bigint, b: bigint) => (b === 0n ? a : a % b);
  return {
    bvadd: (a, b) => u(a + b),
    bvsub: (a, b) => u(a - b),
    bvmul: (a, b) => u(a * b),
    bvand: (a, b) => a & b,
    bvor: (a, b) => a | b,
    bvxor: (a, b) => a ^ b,
    bvshl: (a, b) => (b >= BigInt(w) ? 0n : u(a << b)),
    bvlshr: (a, b) => (b >= BigInt(w) ? 0n : a >> b),
    bvashr: (a, b) => u(s(a) >> (b >= BigInt(w) ? BigInt(w) : b)),
    bvudiv: udiv,
    bvurem: urem,
    bvsdiv: (a, b) => {
      const q = udiv(abs(a), abs(b));
      return (s(a) < 0n) !== (s(b) < 0n) ? u(-q) : q;
    },
    bvsrem: (a, b) => {
      const r = urem(abs(a), abs(b));
      return s(a) < 0n ? u(-r) : r;
    },
  };
}

function comparisons(w: number): Record<string, (a: bigint, b: bigint) => boolean> {
  const s = (v: bigint) => BigInt.asIntN(w, v);
  return {
    bvult: (a, b) => a < b,
    bvule: (a, b) => a <= b,
    bvugt: (a, b) => a > b,
    bvuge: (a, b) => a >= b,
    bvslt: (a, b) => s(a) < s(b),
    bvsle: (a, b) => s(a) <= s(b),
    bvsgt: (a, b) => s(a) > s(b),
    bvsge: (a, b) => s(a) >= s(b),
    "=": (a, b) => a === b,
    distinct: (a, b) => a !== b,
  };
}

/** edge cases and fixed pseudo-random operands */
function operands(w: number): [bigint, bigint][] {
  const u = (v: bigint) => BigInt.asUintN(w, v);
  const min = u(1n << BigInt(w - 1));
  let seed = BigInt(w) * 0x9e3779b97f4a7c15n;
  const random = () => (seed = BigInt.asUintN(64, seed * 6364136223846793005n + 1442695040888963407n));
  const pairs: [bigint, bigint][] = [
    [0n, 0n],
    [u(-1n), 0n],
    [min, u(-1n)],
    [min - 1n < 0n ? 0n : min - 1n, min],
    [u(random()), u(BigInt(w))],
    [u(random()), u(BigInt(w - 1))],
    [u(random()), u(random() >> 60n)],
  ];
  for (let i = 0; i < 3; i++) pairs.push([u(random()), u(random())]);
  return pairs;
}

describe.skipIf(!kissatAvailable())("Kissat", () => {
  const kissat = new KissatSolver({ timeoutMs: 5000 });
  const z3 = new Solver({ kind: "z3", timeoutMs: 2000 });
  const z3bv = new Solver({ kind: "z3", timeoutMs: 2000 });
  afterAll(() => {
    kissat.close();
    z3.close();
    z3bv.close();
  });
  afterEach(() => void vi.unstubAllEnvs());

  it.each([1, 2, 5, 8, 16, 32, 64])("computes every operator at width %i", async (w) => {
    const decls: string[] = [];
    const pins: string[] = [];
    const right: string[] = [];
    const wrong: string[] = [];
    operands(w).forEach(([a, b], i) => {
      const x = `|x${i}|`;
      const y = `|y${i}|`;
      decls.push(`(declare-const ${x} (_ BitVec ${w}))`, `(declare-const ${y} (_ BitVec ${w}))`);
      pins.push(`(= ${x} ${lit(a, w)})`, `(= ${y} ${lit(b, w)})`);
      const is = (term: string, v: bigint, width = w) => {
        right.push(`(= ${term} ${lit(v, width)})`);
        wrong.push(`(distinct ${term} ${lit(v, width)})`);
      };
      for (const [op, f] of Object.entries(reference(w))) is(`(${op} ${x} ${y})`, f(a, b));
      for (const [op, f] of Object.entries(comparisons(w))) {
        const term = `(${op} ${x} ${y})`;
        right.push(f(a, b) ? term : `(not ${term})`);
        wrong.push(f(a, b) ? `(not ${term})` : term);
      }
      const signed = BigInt.asIntN(w, a);
      is(`(bvnot ${x})`, ~a);
      is(`(bvneg ${x})`, -a);
      is(`((_ sign_extend 3) ${x})`, signed, w + 3);
      is(`((_ zero_extend 3) ${x})`, a, w + 3);
      is(`((_ extract ${w - 1} ${w >> 1}) ${x})`, a >> BigInt(w >> 1), w - (w >> 1));
      is(`(concat ${x} ${y})`, (a << BigInt(w)) | b, 2 * w);
      is(`(ite (bvult ${x} ${y}) ${x} ${y})`, a < b ? a : b);
      is(`(let ((s (bvadd ${x} ${y}))) (let ((s (bvxor s ${x})) (t s)) (bvsub s t)))`, (BigInt.asUintN(w, a + b) ^ a) - (a + b));
    });
    expect((await kissat.check(decls, [...pins, ...right], [])).status).toBe("sat");
    // none of them can come out any other way
    expect((await kissat.check(decls, [...pins, `(or ${wrong.join(" ")})`], [])).status).toBe("unsat");
  });

  it("solves for inputs, reading vectors as signed numbers", async () => {
    const decls = ["(declare-const |x| (_ BitVec 64))", "(declare-const b Bool)", "(define-fun |$d| () (_ BitVec 64) (bvmul |x| (_ bv3 64)))"];
    const r = await kissat.check(decls, ["(= |$d| (bvneg (_ bv21 64)))", "(= b (bvslt |x| (_ bv0 64)))"], ["|x|", "b"]);
    expect(r.status).toBe("sat");
    expect(r.solver).toBe("kissat");
    expect([...r.model]).toEqual([["|x|", -7], ["|b|", true]]);
  });

  it("answers the bit-vector translator's queries as Z3 does", async () => {
    // x ^ 15 === -16, in bit-vector mode
    const trace: SymTrace = {
      vars: [{ name: "x", kind: SymKind.NUM, node: 1, concrete: 0 }],
      nodes: [
        0,
        [SymOp.VAR, SymKind.NUM, 0, 0, 0],
        [SymOp.NUM, SymKind.NUM, 0, 0, 15],
        [SymOp.BXOR, SymKind.NUM, 1, 2, 0],
        [SymOp.NUM, SymKind.NUM, 0, 0, -16],
        [SymOp.SEQ, SymKind.BOOL, 3, 4, 0],
      ],
      strs: [],
      trace: [[1, 1, 0, 5, 1]],
      events: [],
      truncated: false,
    };
    const tr = new SmtTranslator(trace, "BV");
    const c = [tr.branch(5, true)!, tr.bound("x", 10_000)];
    const text = [...tr.declarations(), ...c].join("\n");
    expect(kissat.accepts(text)).toBe(true);
    const r = await kissat.check(tr.declarations(), c, ["|x|"]);
    expect(r.status).toBe("sat");
    expect((r.model.get("|x|") as number) ^ 15).toBe(-16);
  });

  it("declines what the bit-blaster lacks, so another solver gets it", async () => {
    await expect(kissat.check([], ["(= (bvfoo #x0) #x1)"], [])).rejects.toThrow(SolverUnsupported);
    expect((await kissat.check([], ["true"], [])).status).toBe("sat");
  });

  it("takes bit-vector queries only", () => {
    expect(kissat.accepts("(declare-const |s| String)")).toBe(false);
    expect(kissat.accepts("(declare-const |n| Int)")).toBe(false);
    expect(kissat.accepts("(assert (= ((_ int2bv 32) |n|) #x00000000))")).toBe(false);
    expect(kissat.accepts("(declare-const |Int.str.len| (_ BitVec 8))")).toBe(true);
    const b = new BitBlaster();
    // an unused declaration is no obstacle, a used one is
    b.command("(declare-const |s| String)");
    expect(() => b.assertion('(= |s| "a")')).toThrow(BitblastUnsupported);
    expect(() => b.assertion("(bvfoo #x0 #x1)")).toThrow(BitblastUnsupported);
  });

  it("checks later layers only after a satisfiable one", async () => {
    const decls = ["(declare-const |x| (_ BitVec 8))"];
    const first = ["(bvult |x| #x10)"];
    const sat = await kissat.checkLayers(decls, [first, ["(= |x| #x05)"]], ["|x|"]);
    expect(sat.map((r) => r.status)).toEqual(["sat", "sat"]);
    expect(sat[1]!.model.get("|x|")).toBe(5);
    const second = await kissat.checkLayers(decls, [first, ["(= |x| #x20)"]], ["|x|"]);
    expect(second.map((r) => r.status)).toEqual(["sat", "unsat"]);
    const none = await kissat.checkLayers(decls, [["false"], first], ["|x|"]);
    expect(none.map((r) => r.status)).toEqual(["unsat"]);
  });

  /** multiplication commutes: unsat, and far beyond a SAT solver at this width */
  const HARD_DECLS = ["(declare-const |p| (_ BitVec 64))", "(declare-const |q| (_ BitVec 64))"];
  const HARD = ["(distinct (bvmul |p| |q|) (bvmul |q| |p|))"];

  it("gives up within its budget", async () => {
    const r = await kissat.check(HARD_DECLS, HARD, ["|p|"], { timeoutMs: 1 });
    expect(r.status).toBe("unknown");
  });

  it("can be cancelled, and used again", async () => {
    const running = kissat.check(HARD_DECLS, HARD, [], { timeoutMs: 60_000 });
    const rejected = expect(running).rejects.toThrow(SolverAborted);
    await new Promise((r) => setTimeout(r, 200));
    kissat.abort();
    await rejected;
    expect((await kissat.check([], ["true"], [])).status).toBe("sat");
  });

  it("joins the portfolios only when CONCOLIC_SOLVERS names it", async () => {
    const kinds = (s: unknown) => (s instanceof SolverPortfolio ? s.solvers.map((m) => m.kind) : [(s as Solver).kind]);
    const made = (f: typeof createSolver) => {
      const s = f();
      const k = kinds(s);
      s.close();
      return k;
    };
    vi.stubEnv("CONCOLIC_SOLVERS", "z3,kissat");
    expect(made(createSolver)).toEqual(["z3", "kissat"]);
    expect(made(createBvSolver)).toEqual(["z3", "kissat"]);
    vi.stubEnv("CONCOLIC_SOLVERS", "z3");
    expect(made(createSolver)).toEqual(["z3"]);
    expect(made(createBvSolver)).toEqual(["z3"]);
    vi.stubEnv("CONCOLIC_SOLVERS", undefined);
    expect(made(createSolver)).not.toContain("kissat");
    expect(made(createBvSolver)).not.toContain("kissat");

    // alone, it covers the bit-vector queries; Z3 comes back for the rest
    vi.stubEnv("CONCOLIC_SOLVERS", "kissat");
    expect(made(createSolver)).toEqual(["z3", "kissat"]);
    expect(made(createBvSolver)).toEqual(["kissat"]);
    const both = createSolver({ timeoutMs: 2000 });
    const r = await both.check(["(declare-const |n| Int)"], ["(= |n| 4)"], ["|n|"]);
    both.close();
    expect(r.model.get("|n|")).toBe(4);
  });

  it("decides bit-vector encoded queries as Z3 does, with models that satisfy the original", async () => {
    const file = fileURLToPath(new URL("./fixtures/queries/corpus.smt2", import.meta.url));
    const queries = parseLog(readFileSync(file, "utf8"));
    const problems: string[] = [];
    let decided = 0;
    for (const [i, q] of queries.entries()) {
      const c = await compare(q, z3, kissat, 200, 3000);
      if (c.problem) problems.push(`#${i}: ${c.problem}`);
      if (c.bv !== "sat" && c.bv !== "unsat") continue;
      decided++;
      const other = (await checkBv(z3bv, q.decls, [q.layers[0]!], [], { timeoutMs: 3000, cores: false }))[0]!.status;
      if (other !== "unknown" && other !== c.bv) problems.push(`#${i}: kissat ${c.bv}, z3 ${other}`);
    }
    expect(problems).toEqual([]);
    expect(decided).toBeGreaterThan(queries.length * 0.9);
  }, 300_000);
});
