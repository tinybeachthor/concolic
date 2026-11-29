// The bit-vector encoding must agree with the string theory: every operator
// on fixed inputs (exact answers), solved models checked against the
// original query, and a corpus of logged queries from real explorations.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compare, parseLog } from "../../../scripts/bench-queries.ts";
import { BvUnsupported, checkBv, encodeBv } from "../src/bvenc.ts";
import { Solver } from "../src/solver.ts";
import { strLit } from "../src/sym.ts";
import { random } from "./traces.ts";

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
