// The bit-vector encoding must agree with the string theory: every operator
// on fixed inputs (exact answers), solved models checked against the
// original query, and a corpus of logged queries from real explorations.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compare, parseLog } from "../../../scripts/bench-queries.ts";
import { BvUnsupported, checkBv, encodeBv } from "../src/bvenc.ts";
import { Solver } from "../src/solver.ts";
import { SmtTranslator, strLit, SymKind, SymOp } from "../src/sym.ts";
import { TraceBuilder } from "./traces.ts";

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
