// The evaluator must agree with the solver about every term it claims to know,
// and with the run about every condition it recorded.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Evaluator, Session, SmtTranslator, smtVarName, Solver, SymKind, SymOp, type NumberSort, type Value } from "../src/index.ts";
import { literal, random, TraceBuilder } from "./traces.ts";

const { NUM, BOOL, STR } = SymKind;

describe("evaluator against Z3", () => {
  const solver = new Solver({ timeoutMs: 5000 });
  afterAll(() => solver.close());

  /** one random expression of each kind over x, y, s, t, b */
  function sample(seed: number, sort: NumberSort) {
    const r = random(seed);
    const tb = new TraceBuilder();
    const real = sort === "Real";
    const number = () => (real ? r.int(-24, 24) / 4 : r.int(-9, 9));
    const text = () => Array.from({ length: r.int(0, 5) }, () => r.pick(["a", "b", "A", "1", "2", " ", "é"])).join("");
    const env = new Map<string, Value>([["x", number()], ["y", number()], ["s", text()], ["t", text()], ["b", r.chance(0.5)]]);
    const x = tb.var("x", NUM, env.get("x") as number);
    const y = tb.var("y", NUM, env.get("y") as number);
    const s = tb.var("s", STR, env.get("s") as string);
    const t = tb.var("t", STR, env.get("t") as string);
    const b = tb.var("b", BOOL, 0);

    const num = (d: number): number => {
      if (d <= 0) return r.pick([x, y, tb.num(number())]);
      const n = () => num(d - 1);
      const choices = [
        () => tb.op(r.pick([SymOp.ADD, SymOp.SUB, SymOp.MUL, SymOp.MIN, SymOp.MAX]), NUM, n(), n()),
        () => tb.op(r.pick([SymOp.NEG, SymOp.ABS, SymOp.FLOOR, SymOp.CEIL, SymOp.TRUNC, SymOp.TONUM]), NUM, r.chance(0.2) ? bool(d - 1) : n()),
      ];
      if (real) choices.push(() => tb.op(SymOp.DIV, NUM, n(), r.pick([n(), tb.num(r.pick([2, 4, -8]))])));
      else {
        choices.push(
          () => tb.op(SymOp.MOD, NUM, n(), r.pick([n(), tb.num(r.pick([3, -4]))])),
          () => tb.op(SymOp.POW, NUM, n(), tb.num(r.int(0, 3))),
          () => tb.op(SymOp.STRLEN, NUM, str(d - 1)),
          () => tb.op(SymOp.CHARCODE, NUM, str(d - 1), n()),
          () => tb.op3(r.pick([SymOp.INDEXOF, SymOp.LASTINDEXOF]), NUM, str(d - 1), str(d - 1), n()),
          () => tb.op(r.pick([SymOp.STRTOINT, SymOp.PARSEINT]), NUM, str(d - 1)),
        );
      }
      return r.pick(choices)();
    };
    const str = (d: number): number => {
      if (d <= 0) return r.pick([s, t, tb.str(text())]);
      const choices = [
        () => tb.op(SymOp.ADD, STR, str(d - 1), r.chance(0.3) ? num(d - 1) : str(d - 1)),
        () => tb.op(r.pick([SymOp.STRAT, SymOp.AT, SymOp.STRIDX]), STR, str(d - 1), num(d - 1)),
        () => tb.op3(r.pick([SymOp.SLICE, SymOp.SUBSTRING]), STR, str(d - 1), num(d - 1), num(d - 1)),
        () => tb.op(r.pick([SymOp.LOWER, SymOp.UPPER]), STR, str(d - 1)),
        () => tb.op(SymOp.TOSTR, STR, r.chance(0.5) ? num(d - 1) : bool(d - 1)),
      ];
      return r.pick(choices)();
    };
    const bool = (d: number): number => {
      if (d <= 0) return r.pick([b, tb.bool(r.chance(0.5))]);
      const choices = [
        () => tb.op(r.pick([SymOp.LT, SymOp.LE, SymOp.GT, SymOp.GE]), BOOL, num(d - 1), num(d - 1)),
        () => tb.op(r.pick([SymOp.EQ, SymOp.NE, SymOp.SEQ, SymOp.SNE]), BOOL, num(d - 1), num(d - 1)),
        () => tb.op(SymOp.LNOT, BOOL, r.pick([num, bool])(d - 1)),
      ];
      if (!real) {
        choices.push(
          () => tb.op(r.pick([SymOp.LT, SymOp.LE, SymOp.GT, SymOp.GE]), BOOL, str(d - 1), str(d - 1)),
          () => tb.op(r.pick([SymOp.EQ, SymOp.SEQ, SymOp.SNE]), BOOL, str(d - 1), str(d - 1)),
          () => tb.op(r.pick([SymOp.SEQ, SymOp.SNE]), BOOL, str(d - 1), num(d - 1)),
          () => tb.op(r.pick([SymOp.INCLUDES, SymOp.STARTS, SymOp.ENDS]), BOOL, str(d - 1), str(d - 1)),
          () => tb.op(SymOp.ISDIGITS, BOOL, str(d - 1)),
        );
      }
      return r.pick(choices)();
    };
    const roots = [num(3), bool(3), ...(real ? [] : [str(3)])];
    return { tb, env, roots };
  }

  for (const sort of ["Int", "Real"] as const) {
    it(`agrees on random ${sort} terms`, async () => {
      let checked = 0;
      let untranslated = 0;
      for (let seed = 1; seed <= 150; seed++) {
        const { tb, env, roots } = sample(seed, sort);
        const tr = new SmtTranslator(tb.trace, sort);
        const ev = new Evaluator(tb.trace, (name) => env.get(name));
        for (const root of roots) {
          const value = ev.value(root);
          if (value === undefined) continue;
          let term: string;
          try {
            term = tr.term(root).s;
          } catch {
            untranslated++;
            continue;
          }
          const aux = tr.auxFor([term]);
          const fixed = [...env].map(([name, v]) => `(= ${smtVarName(name)} ${literal(v, sort)})`);
          const decls = [...tr.declarations().filter((d) => /^\(declare-const \|[^$]/.test(d)), ...aux.decls];
          // with the variables fixed, the term can have no other value
          const res = await solver.check(decls, [...fixed, ...aux.defs, `(not (= ${term} ${literal(value, sort)}))`], []);
          if (res.status !== "unknown") {
            expect(res.status, `seed ${seed}: ${term} is not ${JSON.stringify(value)} under ${JSON.stringify([...env])}`).toBe("unsat");
            checked++;
          }
        }
      }
      expect(checked).toBeGreaterThan(sort === "Int" ? 250 : 150);
      expect(untranslated).toBeLessThan(checked);
    });
  }

  // (not among the random terms: the solver is slow at most of those)
  it("agrees on String.fromCharCode", async () => {
    for (const [sort, codes] of [["Int", [0, 81, -1, 65536 + 66, 0xd800]], ["Real", [81.75, -1.5]]] as const) {
      for (const code of codes) {
        const tb = new TraceBuilder();
        const x = tb.var("x", NUM, code);
        const s = tb.var("s", STR, "ab");
        const env = new Map<string, Value>([["x", code], ["s", "ab"]]);
        const tr = new SmtTranslator(tb.trace, sort);
        const ev = new Evaluator(tb.trace, (name) => env.get(name));
        // of a number, and of the code read from a string (also past its end;
        // a position is an integer in Int mode only)
        const reads = sort === "Int" ? [0, 1, 5].map((i) => tb.op(SymOp.CHARCODE, NUM, s, tb.num(i))) : [];
        const roots = [x, ...reads];
        for (const root of roots) {
          const node = tb.op(SymOp.FROMCHARCODE, STR, root);
          const value = ev.value(node) as string;
          const term = tr.term(node).s;
          const aux = tr.auxFor([term]);
          const fixed = [`(= ${smtVarName("x")} ${literal(code, sort)})`, `(= ${smtVarName("s")} ${literal("ab", sort)})`];
          const decls = [...tr.declarations().filter((d) => /^\(declare-const \|[^$]/.test(d)), ...aux.decls];
          const res = await solver.check(decls, [...fixed, ...aux.defs, `(not (= ${term} ${literal(value, sort)}))`], []);
          expect(res.status, `${term} is not ${JSON.stringify(value)}`).toBe("unsat");
        }
      }
    }
  });

  it("answers don't-know rather than guess", () => {
    const tb = new TraceBuilder();
    const x = tb.var("x", NUM, 1);
    const ev = new Evaluator(tb.trace, () => 1);
    expect(ev.value(tb.op(SymOp.DIV, NUM, x, tb.num(0)))).toBeUndefined();
    expect(ev.value(tb.op(SymOp.DIV, NUM, x, tb.num(3)))).toBeUndefined(); // 1/3 rounds
    expect(ev.value(tb.op(SymOp.ADD, NUM, tb.num(0.1), tb.num(0.2)))).toBeUndefined();
    expect(ev.value(tb.op(SymOp.BOR, NUM, x, x))).toBeUndefined();
    expect(ev.blocked).toBe(SymOp.DIV);
  });

  it("evaluates long chains without recursing", () => {
    const tb = new TraceBuilder();
    let n = tb.var("x", NUM, 0);
    const one = tb.num(1);
    for (let i = 0; i < 50_000; i++) n = tb.op(SymOp.ADD, NUM, n, one);
    expect(new Evaluator(tb.trace, () => 2).value(n)).toBe(50_002);
  });
});

describe("evaluator against the run", () => {
  // every one of these literals reaches the trace's string table
  const SURROGATES = String.raw`
export function f(s: string, t: string): number {
  let n = 0;
  if (s === "\ud800") n++;
  if (s.length === 1) n++;
  if (s.charCodeAt(0) === 0xd800) n++;
  if (s + "\udfff" === "𐏿") n++;
  if (t.includes("\udfff\ud800")) n++;
  if (t.slice(0, 1) === "\ud83d") n++;
  if (t.endsWith("퟿")) n++;
  return n;
}
`;

  it("reads lone surrogates as the run did", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "concolic-"));
    const file = path.join(dir, "surrogates.ts");
    writeFileSync(file, SURROGATES);
    const s = await Session.create({ file, exportName: "f", ledgerDir: dir, replayOnV8: false });
    try {
      // a pair, two lone halves in the wrong order, and the neighbors of the surrogate range
      const args = ["\ud800", "\u{1f600} \udfff\ud800 ퟿"];
      const run = await s.runInput(args);
      expect(run.status).toBe("return");
      expect(run.value).toBe(7);
      const sym = run.sym!;
      expect(sym.vars.map((v) => v.concrete)).toEqual(args);
      expect(sym.strs).toContain("\ud800");
      const ev = new Evaluator(sym, (name) => sym.vars.find((v) => v.name === name)!.concrete as Value);
      expect(sym.trace.length).toBeGreaterThanOrEqual(7);
      for (const [line, col, , node, taken] of sym.trace) expect(ev.value(node), `${line}:${col}`).toBe(taken === 1);
    } finally {
      await s.close();
    }
  });
});
