// The bit-vector encoding must agree with the string theory: every operator
// on fixed inputs (exact answers), solved models checked against the
// original query, and a corpus of logged queries from real explorations.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compare, parseLog } from "../../../scripts/bench-queries.ts";
import { BvUnsupported, checkBv, encodeBv, proveBv } from "../src/bvenc.ts";
import { createBvSolver, Solver, type SmtSolver } from "../src/solver.ts";
import { SmtTranslator, strLit, SymKind, SymOp } from "../src/sym.ts";
import { random, TraceBuilder } from "./traces.ts";

let z3: Solver;
let bv: Solver;
beforeAll(() => {
  z3 = new Solver({ kind: "z3", timeoutMs: 2000 });
  bv = new Solver({ kind: "z3", timeoutMs: 2000 });
});
afterAll(() => {
  z3.close();
  bv.close();
});

const DECLS = ["(declare-const |x| String)", "(declare-const |y| String)", "(declare-const |n| Int)"];
const BOUNDS = ["(<= (str.len |x|) 6)", "(<= (str.len |y|) 4)", "(and (<= (- 3) |n|) (<= |n| 12))"];
const VARS = ["|x|", "|y|", "|n|"];

const FORMULAS = [
  `(= (str.indexof (str.++ |x| "ab" |y|) "b" |n|) 3)`,
  `(= (str.indexof |x| |y| |n|) 1)`,
  `(= (str.len (str.substr |x| |n| 2)) 1)`,
  `(= (str.at (str.++ |y| |x|) |n|) "a")`,
  `(= (str.to_code (str.at |x| |n|)) 98)`,
  `(str.contains (str.++ |x| |y|) "ba")`,
  `(str.contains |x| |y|)`,
  `(str.prefixof |y| |x|)`,
  `(str.suffixof |y| |x|)`,
  `(str.in_re |x| (re.++ (re.* (str.to_re "a")) (re.range "b" "c")))`,
  `(str.in_re |x| ((_ re.loop 1 3) (re.union (str.to_re "a") (str.to_re "ab"))))`,
  `(str.in_re |x| ((_ re.loop 0 40) (str.to_re "ab")))`,
  `(str.in_re |x| (re.+ (re.opt (str.to_re "b"))))`,
  `(str.in_re (str.++ "x" |y|) (re.++ (str.to_re "x") (re.* re.allchar) (str.to_re "a")))`,
  `(= (str.from_int |n|) (str.substr |x| 0 1))`,
  `(= (str.from_int (* |n| 9)) "18")`,
  `(= (str.to_int |x|) |n|)`,
  `(str.< |x| |y|)`,
  `(str.<= |y| |x|)`,
  `(= (div |n| 3) (- 1))`,
  `(= (mod (- |n| 5) 3) 2)`,
  `(= (abs (- |n| 4)) 3)`,
  `(= (ite (> |n| 2) |x| |y|) "ab")`,
  `(= (str.++ |x| |y|) (str.++ |y| |x|))`,
  `(= (str.from_code (+ |n| 95)) (str.at |x| 0))`,
  `(< (str.len (str.++ |x| (str.substr |y| 1 |n|))) |n|)`,
  // loops: nested, of a nullable body, with a lower bound, beyond the length
  `(str.in_re |x| ((_ re.loop 0 3) ((_ re.loop 1 2) (str.to_re "a"))))`,
  `(str.in_re |x| ((_ re.loop 3 5) (re.opt (str.to_re "ab"))))`,
  `(str.in_re |x| ((_ re.loop 2 4) (re.range "a" "b")))`,
  `(str.in_re |x| ((_ re.loop 9 12) (re.opt (str.to_re "a"))))`,
  `(str.in_re |x| (re.++ ((_ re.loop 1 2) (re.range "a" "b")) (str.to_re "18")))`,
  // slices that start before or past the string, of concatenations
  `(= (str.substr |x| (- |n| 2) 3) |y|)`,
  `(= (str.len (str.substr |x| (+ |n| 20) 2)) 0)`,
  `(= (str.substr (str.++ |x| "-" |y|) |n| 3) "a-b")`,
  `(= (str.at (str.++ |y| |x| |y|) (+ |n| (str.len |y|))) "b")`,
  `(str.suffixof (str.++ |y| "b") (str.++ |x| |y| "b"))`,
  `(str.suffixof (str.++ |x| |y|) (str.++ |y| |x|))`,
];

const ALPHABET = ["", "a", "b", "ab", "ba", "aab", "1", "18", "2", "b18a", "abab", "bab"];

describe("bit-vector encoding", () => {
  it("decides each operator on fixed inputs as the string theory does", async () => {
    let checked = 0;
    for (const f of FORMULAS) {
      for (let k = 0; k < 6; k++) {
        const x = ALPHABET[(k * 5 + f.length) % ALPHABET.length]!;
        const y = ALPHABET[(k * 7 + 3) % ALPHABET.length]!.slice(0, 4);
        const n = ((k * 3 + f.length) % 16) - 3;
        const pins = [`(= |x| ${strLit(x)})`, `(= |y| ${strLit(y)})`, `(= |n| ${n < 0 ? `(- ${-n})` : n})`];
        const layer = [...BOUNDS, ...pins, f];
        const want = (await z3.check(DECLS, layer, [], { cores: false })).status;
        const got = (await checkBv(bv, DECLS, [layer], [], { cores: false }))[0]!.status;
        expect(`${f} x=${x} y=${y} n=${n}: ${got}`).toBe(`${f} x=${x} y=${y} n=${n}: ${want}`);
        checked++;
      }
    }
    expect(checked).toBe(FORMULAS.length * 6);
  });

  it("finds models that satisfy the original query, and unsat only when there is none", async () => {
    for (const f of FORMULAS) {
      const layer = [...BOUNDS, f];
      const r = (await checkBv(bv, DECLS, [layer], VARS, { cores: false }))[0]!;
      if (r.status === "sat") {
        const pins = [...r.model].map(([k, v]) => `(= ${k} ${typeof v === "string" ? strLit(v) : Number(v) < 0 ? `(- ${-Number(v)})` : v})`);
        expect((await z3.check(DECLS, [...layer, ...pins], [], { cores: false })).status, f).toBe("sat");
      } else {
        expect(r.status, f).toBe("unsat");
        expect((await z3.check(DECLS, layer, [], { cores: false })).status, f).not.toBe("sat");
      }
    }
  });

  it("reports unsat cores as original assertions, with the bounds they rely on", async () => {
    const layer = [...BOUNDS, `(= (str.len |x|) 3)`, `(str.prefixof "abcd" |x|)`, `(= |n| 2)`];
    const r = (await checkBv(bv, DECLS, [layer], [], { cores: true }))[0]!;
    expect(r.status).toBe("unsat");
    expect(r.core).toContain(`(str.prefixof "abcd" |x|)`);
    expect(r.core).toContain(`(= (str.len |x|) 3)`);
    // y and n are not involved
    expect(r.core).not.toContain(`(= |n| 2)`);
    expect(r.core).not.toContain(`(<= (str.len |y|) 4)`);
  });

  it("encodes toLowerCase and toUpperCase, in the translator's own terms, as the string theory does", async () => {
    const tb = new TraceBuilder();
    const x = tb.var("x", SymKind.STR, "");
    const y = tb.var("y", SymKind.STR, "");
    const lower = (a: number) => tb.op(SymOp.LOWER, SymKind.STR, a);
    const upper = (a: number) => tb.op(SymOp.UPPER, SymKind.STR, a);
    const tr = new SmtTranslator(tb.trace);
    const term = (id: number) => tr.term(id).s;
    const lx = term(lower(x));
    const ux = term(upper(x));
    const forms = [
      `(= ${lx} |y|)`,
      `(= ${ux} |y|)`,
      `(= ${term(lower(upper(x)))} |y|)`,
      `(str.prefixof "AZ" ${ux})`,
      `(str.suffixof |y| ${term(lower(tb.op(SymOp.ADD, SymKind.STR, x, y)))})`,
      `(= (str.indexof ${lx} "z" 0) |n|)`,
      `(= (str.to_code (str.at ${ux} |n|)) 90)`,
      `(str.< ${lx} ${ux})`,
      `(and (distinct |x| |y|) (= ${lx} ${term(lower(y))}))`,
      // never: no capital is left
      `(str.contains ${lx} "A")`,
    ];
    // the translator names long terms: their definitions go with the query
    const decls = [...DECLS, ...tr.auxFor(forms).decls];
    expect(decls.join("\n")).toContain("(_ Char 65)");
    expect(decls.join("\n")).toContain("(_ Char 97)");
    // both ends of both ranges, their neighbours, and a letter outside ASCII
    const inputs: [string, string, number][] = [
      ["@AZ[", "@az[", 1],
      ["`az{", "`AZ{", 2],
      ["AzZ", "azz", 1],
      ["aZ", "AZ", 1],
      ["Éq", "ÉQ", 0],
      ["", "", -1],
    ];
    const answers = new Set<string>();
    for (const f of forms) {
      for (const [a, b, n] of inputs) {
        const pins = [`(= |x| ${strLit(a)})`, `(= |y| ${strLit(b)})`, `(= |n| ${n < 0 ? `(- ${-n})` : n})`];
        const layer = [...BOUNDS, ...pins, f];
        const want = (await z3.check(decls, layer, [], { cores: false })).status;
        const got = (await checkBv(bv, decls, [layer], [], { cores: false }))[0]!.status;
        expect(`${f} x=${a} y=${b} n=${n}: ${got}`).toBe(`${f} x=${a} y=${b} n=${n}: ${want}`);
        answers.add(want);
      }
      const layer = [...BOUNDS, f];
      const r = (await checkBv(bv, decls, [layer], VARS, { cores: false }))[0]!;
      if (r.status === "sat") {
        const pins = [...r.model].map(([k, v]) => `(= ${k} ${typeof v === "string" ? strLit(v) : Number(v) < 0 ? `(- ${-Number(v)})` : v})`);
        expect((await z3.check(decls, [...layer, ...pins], [], { cores: false })).status, f).toBe("sat");
      } else {
        expect(r.status, f).toBe("unsat");
        expect((await z3.check(decls, layer, [], { cores: false })).status, f).not.toBe("sat");
      }
    }
    expect([...answers].sort()).toEqual(["sat", "unsat"]);
  });

  it("reads length and negated bounds, and agrees with the string theory under them", async () => {
    const forms = [
      (n: number) => `(<= ${n} (str.len |x|))`,
      (n: number) => `(>= (str.len |x|) ${n})`,
      (n: number) => `(= (str.len |x|) ${n})`,
      (n: number) => `(not (< (str.len |x|) ${n}))`,
      (n: number) => `(not (>= (str.len |x|) ${n}))`,
      (n: number) => `(not (<= ${n} |n|))`,
    ];
    let unsat = 0;
    // 7 is past the bound on x: the lengths contradict
    for (const [i, f] of FORMULAS.entries()) {
      for (const form of forms) {
        const layer = [...BOUNDS, form([0, 1, 3, 6, 7][i % 5]!), f];
        const r = (await checkBv(bv, DECLS, [layer], VARS, { cores: true }))[0]!;
        const want = (await z3.check(DECLS, layer, [], { cores: false })).status;
        if (want !== "unknown" && r.status !== "unknown") expect(r.status, layer.join(" ")).toBe(want);
        if (r.status !== "unsat") continue;
        unsat++;
        for (const c of r.core!) expect(layer).toContain(c);
        expect((await z3.check(DECLS, r.core!, [], { cores: false })).status, `core ${r.core!.join(" ")}`).not.toBe("sat");
      }
    }
    expect(unsat).toBeGreaterThan(10);
  });

  it("refuses what it cannot bound or encode", () => {
    expect(() => encodeBv(["(declare-const |s| String)"], [["(= |s| \"a\")"]], [])).toThrow(BvUnsupported);
    expect(() => encodeBv(["(declare-const |r| Real)"], [["(> |r| 0.5)"]], [])).toThrow(BvUnsupported);
    expect(() => encodeBv(DECLS, [[...BOUNDS, `(= (str.replace |x| "a" "b") |y|)`]], [])).toThrow(BvUnsupported);
  });

  // offsets and lengths on both sides of the shifter's stage boundaries
  it("reads long strings at any offset as the string theory does", async () => {
    const sizes = [0, 1, 7, 8, 15, 16, 17, 23, 24, 25, 31, 32, 33, 47, 48, 49, 63, 64, 65];
    const r = random(7);
    const int = (n: number) => (n < 0 ? `(- ${-n})` : `${n}`);
    const text = (len: number) => Array.from({ length: len }, () => r.pick(["a", "b", "-"])).join("");
    const terms: [string, "String" | "Int" | "Bool"][] = [
      [`(str.substr (str.++ |x| |y|) |n| |m|)`, "String"],
      [`(str.substr |x| (- |n| |m|) 5)`, "String"],
      [`(str.at (str.++ |y| "-" |x| |y|) |n|)`, "String"],
      [`(str.substr (str.++ |x| |y|) (str.indexof |x| "-" |m|) 4)`, "String"],
      [`(str.indexof (str.++ |x| |y| |x|) (str.substr |y| |m| 2) |n|)`, "Int"],
      [`(str.suffixof (str.substr |x| |n| |m|) (str.++ |y| |x|))`, "Bool"],
      [`(str.suffixof |y| (str.++ |x| (str.substr |y| 0 |n|)))`, "Bool"],
      [`(str.in_re (str.++ |x| |y|) ((_ re.loop 0 61) (re.union (str.to_re "a") (str.to_re "-"))))`, "Bool"],
    ];
    for (let i = 0; i < 60; i++) {
      const [term, sort] = terms[i % terms.length]!;
      const x = text(r.pick(sizes));
      const y = text(r.pick(sizes));
      const near = () => r.pick([-1, 0, 1, x.length, x.length + y.length, r.pick(sizes)]) + r.int(-1, 1);
      const [n, m] = [near(), near()];
      const decls = [...DECLS, "(declare-const |m| Int)"];
      // the bounds leave room beyond the values, which are then pinned
      const pins = [
        `(<= (str.len |x|) ${x.length + r.int(0, 9)})`,
        `(<= (str.len |y|) ${y.length + r.int(0, 9)})`,
        "(and (<= (- 3) |n|) (<= |n| 200))",
        "(and (<= (- 3) |m|) (<= |m| 200))",
        `(= |x| ${strLit(x)})`,
        `(= |y| ${strLit(y)})`,
        `(= |n| ${int(n)})`,
        `(= |m| ${int(m)})`,
      ];
      const value = (await z3.check([...decls, `(declare-const |v| ${sort})`], [...pins, `(= |v| ${term})`], ["|v|"], { cores: false }))
        .model.get("|v|")!;
      const lit = typeof value === "string" ? strLit(value) : typeof value === "boolean" ? String(value) : int(value);
      for (const [f, want] of [[`(= ${term} ${lit})`, "sat"], [`(not (= ${term} ${lit}))`, "unsat"]] as const) {
        const got = (await checkBv(bv, decls, [[...pins, f]], [], { cores: false }))[0]!.status;
        expect(`${f} x=${x} y=${y} n=${n} m=${m}: ${got}`).toBe(`${f} x=${x} y=${y} n=${n} m=${m}: ${want}`);
      }
    }
  }, 120_000);

  it("encodes a bounded repetition in space linear in its count", () => {
    // a domain label: letters, then up to 61 letters or dashes, then a letter
    const letter = `(re.range "a" "z")`;
    const re = `(re.++ ${letter} (re.opt (re.++ ((_ re.loop 0 61) (re.union ${letter} (str.to_re "-"))) ${letter})))`;
    const size = (max: number) => {
      const q = encodeBv(["(declare-const |s| String)"], [[`(<= (str.len |s|) ${max})`, `(str.in_re |s| ${re})`]], []);
      return [...q.declarations, ...q.layers[0]!].reduce((n, x) => n + x.length, 0);
    };
    expect(size(48)).toBeLessThan(1_000_000);
  });

  // each of these grows without limit as its numbers do
  it("gives up on an encoding too large to hold", () => {
    const queries = [
      // every position of a long concatenation picks among its parts
      [`(<= (str.len |x|) 24)`, `(<= (str.len |y|) 1)`, `(str.contains (str.++ ${"|x| ".repeat(200)}) "m")`],
      // a search compares at every position, in terms that get no name
      [`(<= (str.len |x|) 2000)`, `(<= (str.len |y|) 2000)`, `(= (str.indexof |x| |y| 0) 7)`],
      // a bound this wide is a constant per code unit
      [`(<= (str.len |x|) 10000000)`, `(<= (str.len |y|) 1)`],
    ];
    for (const asserts of queries) {
      expect(() => encodeBv(DECLS.slice(0, 2), [asserts], [])).toThrow(new BvUnsupported("encoding too large"));
    }
  });

  it("encodes more definitions than a call takes arguments", () => {
    // a regex defines a few short terms per position
    const asserts = [`(<= (str.len |x|) 60000)`, `(str.in_re |x| (re.* (re.range "a" "b")))`];
    const q = encodeBv(DECLS.slice(0, 1), [asserts], []);
    expect(q.declarations.length).toBeGreaterThan(150_000);
  });

  it("agrees with the string theory on logged queries", async () => {
    const file = fileURLToPath(new URL("./fixtures/queries/corpus.smt2", import.meta.url));
    const queries = parseLog(readFileSync(file, "utf8"));
    expect(queries.length).toBeGreaterThan(100);
    const problems: string[] = [];
    let decided = 0;
    for (const [i, q] of queries.entries()) {
      // a short string-theory budget: only its sat answers matter here
      const c = await compare(q, z3, bv, 200, 3000);
      if (c.problem) problems.push(`#${i}: ${c.problem}`);
      if (c.bv === "sat" || c.bv === "unsat") decided++;
    }
    expect(problems).toEqual([]);
    expect(decided).toBeGreaterThan(queries.length * 0.9);
  }, 120_000);
});

describe("open-tail proofs", () => {
  // the portfolio sessions use: it matters for the many checks below
  let fast: SmtSolver;
  beforeAll(() => {
    fast = createBvSolver({ timeoutMs: 1000 });
  });
  afterAll(() => fast.close());

  const STRINGS = ["(declare-const |x| String)", "(declare-const |y| String)", "(declare-const |n| Int)", "(declare-const |m| Int)"];
  const RANGE = ["(and (<= (- 3) |n|) (<= |n| 2000))", "(and (<= (- 3) |m|) (<= |m| 2000))"];
  const int = (n: number) => (n < 0 ? `(- ${-n})` : `${n}`);
  const lower = (s: string) =>
    `(seq.map (lambda ((c Unicode)) (ite (and (char.<= (_ Char 65) c) (char.<= c (_ Char 90))) (char.from_bv (bvadd (char.to_bv c) (_ bv32 18))) c)) ${s})`;
  const TERMS: [string, "String" | "Int" | "Bool"][] = [
    [`(str.len (str.++ |x| |y| |x|))`, "Int"],
    [`(str.substr (str.++ |x| |y|) |n| |m|)`, "String"],
    [`(str.substr (str.substr |x| |n| 400) |m| 6)`, "String"],
    [`(str.at (str.++ |y| "-" |x| |y|) |n|)`, "String"],
    [`(str.to_code (str.at |x| |n|))`, "Int"],
    [`(str.indexof |x| "-" |n|)`, "Int"],
    [`(str.indexof (str.++ |x| |y| |x|) (str.substr |y| |m| 2) |n|)`, "Int"],
    [`(str.indexof (str.++ "k=" |x|) |y| 0)`, "Int"],
    [`(str.substr |x| (str.indexof |x| "-" |m|) 4)`, "String"],
    [`(str.contains |x| "a-b")`, "Bool"],
    [`(str.contains (str.++ |x| ";" |y|) |y|)`, "Bool"],
    [`(str.prefixof |y| |x|)`, "Bool"],
    [`(str.suffixof "ab" |x|)`, "Bool"],
    [`(str.suffixof (str.substr |x| |n| |m|) (str.++ |y| |x|))`, "Bool"],
    [`(str.suffixof |y| (str.++ |x| (str.substr |y| 0 |n|)))`, "Bool"],
    [`(= |x| |y|)`, "Bool"],
    [`(= (str.++ |x| |y|) (str.++ |y| |x|))`, "Bool"],
    [`(= (str.++ |x| "-") (str.++ |y| "-"))`, "Bool"],
    [`(str.< (str.++ |x| "-") |y|)`, "Bool"],
    [`(str.<= |y| |x|)`, "Bool"],
    [`(str.< |x| |y|)`, "Bool"],
    [`(str.<= (str.++ |y| "a") (str.substr |x| 0 |n|))`, "Bool"],
    [`(str.in_re |x| (re.* (re.union (str.to_re "a") (str.to_re "-"))))`, "Bool"],
    [`(str.in_re |x| (re.++ (re.* re.allchar) (str.to_re "b") (re.* re.allchar)))`, "Bool"],
    [`(str.in_re |x| (re.++ (str.to_re "a") re.all))`, "Bool"],
    [`(str.in_re (str.++ |x| |y|) (re.++ (re.+ (re.range "a" "b")) (re.opt (str.to_re "-")) (re.* (re.range "-" "a"))))`, "Bool"],
    [`(str.in_re |x| ((_ re.loop 2 30) (re.union (str.to_re "a") (str.to_re "ab"))))`, "Bool"],
    [`(ite (> |n| 2) (str.++ |x| |y|) |y|)`, "String"],
    [lower(`(str.++ |x| "AB")`), "String"],
    [`(str.from_int (str.len |x|))`, "String"],
    [`(str.from_code (+ (mod (str.len |y|) 30) 60))`, "String"],
    [`(mod (- (str.len |x|) |n|) 7)`, "Int"],
  ];

  it("never refutes what some long strings satisfy", async () => {
    const sizes = [0, 1, 2, 3, 4, 5, 11, 12, 13, 24, 33, 65];
    const r = random(11);
    const text = (len: number) => {
      // runs of one unit make matches and equal prefixes likely; without
      // them, a read at the wrong position shows
      const unit = () => r.pick(["a", "a", "b", "-", "A"]);
      const run = unit();
      const runs = r.pick([0, 0.7, 0.95]);
      return Array.from({ length: len }, () => (r.chance(runs) ? run : unit())).join("");
    };
    /** the second string: often equal to the first for a long way */
    const other = (x: string) =>
      r.pick([
        () => x,
        () => x + text(r.pick([1, 5, 20])),
        () => x.slice(r.int(0, 3), r.int(3, 40)),
        () => x.slice(0, -1) + "b",
        () => text(r.pick(sizes)),
        () => text(r.pick(sizes)),
      ])();
    let checked = 0;
    for (let i = 0; i < 5 * TERMS.length; i++) {
      const [term, sort] = TERMS[i % TERMS.length]!;
      const x = text(r.pick(sizes));
      const y = other(x);
      const near = () => r.pick([-1, 0, 1, x.length, x.length + y.length, r.pick(sizes)]) + r.int(-1, 1);
      const literals = [strLit(x), strLit(y), int(near()), int(near())];
      const names = ["|x|", "|y|", "|n|", "|m|"];
      const pins = names.map((v, k) => `(= ${v} ${literals[k]})`);
      // the term over literals, which Z3 evaluates at once
      const ground = names.reduce((t, v, k) => t.replaceAll(v, literals[k]!), term);
      const value = (await z3.check([`(declare-const |v| ${sort})`], [`(= |v| ${ground})`], ["|v|"], { cores: false })).model.get("|v|");
      if (value === undefined) continue;
      const lit = typeof value === "string" ? strLit(value) : typeof value === "boolean" ? String(value) : int(value);
      const f = `(= ${term} ${lit})`;
      // all pinned, one string free but its length, and nothing but lengths
      const lengths = [`(= (str.len |x|) ${x.length})`, `(= (str.len |y|) ${y.length})`];
      for (const known of [pins, [pins[0]!, lengths[1]!, pins[2]!, pins[3]!], [...lengths, pins[2]!, pins[3]!], []]) {
        for (const prefix of [1, 4, 12]) {
          const got = await proveBv(fast, STRINGS, [...RANGE, ...known, f], { prefix, cores: false });
          expect(`${f} ${known.join(" ").slice(0, 400)} prefix ${prefix}: ${got.status}`).not.toContain("unsat");
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(1000);
  }, 300_000);

  it("refutes for every length", async () => {
    const refuted = [
      [`(str.prefixof "ab" |x|)`, `(= (str.at |x| 0) "c")`],
      [`(< 100000 (str.len |x|))`, `(str.contains |x| "k")`, `(= (str.indexof |x| "k" 0) (- 1))`],
      [`(= |y| (str.++ "n=" |x|))`, `(= (str.indexof |y| "=" 0) (- 1))`],
      [`(str.in_re |x| (re.* (re.range "a" "z")))`, `(= (str.at |x| 0) "1")`],
      [`(str.suffixof ".js" |x|)`, `(str.suffixof ".ts" |x|)`],
      [`(= (str.len |x|) 1000)`, `(= (str.len (str.substr |x| 990 20)) 15)`],
      [`(< (str.len (str.++ |x| |y|)) (str.len |x|))`],
      [`(< 5000 (str.len |x|))`, `(< (str.len |x|) 3000)`],
      [`(= (str.substr |x| 2000 3) "abc")`, `(= (str.substr |x| 2000 3) "abd")`],
      [`(str.in_re |x| (re.++ (str.to_re "id:") (re.* re.allchar)))`, `(= |x| "ix:1234567")`],
    ];
    for (const f of refuted) {
      const r = await proveBv(bv, STRINGS, [...RANGE, ...f], { cores: true });
      expect(`${f.join(" ")}: ${r.status}`).toBe(`${f.join(" ")}: unsat`);
      for (const c of r.core!) expect([...RANGE, ...f]).toContain(c);
    }
  });

  it("says nothing about what it cannot refute", async () => {
    const r = await proveBv(bv, STRINGS, [...RANGE, `(< 100000 (str.len |x|))`, `(str.contains |x| "ab")`]);
    expect(r.status).toBe("unknown");
    expect(r.model.size).toBe(0);
  });

  it("refuses what it cannot leave open", () => {
    expect(() => encodeBv(STRINGS, [[`(= (str.to_int |x|) 3)`]], [], { prefix: 4 })).toThrow(BvUnsupported);
    const huge = `(str.in_re |x| ((_ re.loop 0 1000000) (str.to_re "a")))`;
    expect(() => encodeBv(STRINGS, [[huge]], [], { prefix: 4 })).toThrow(BvUnsupported);
  });
});
