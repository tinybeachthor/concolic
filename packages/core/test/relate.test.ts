// Contradictions found between terms must be contradictions to the solver too.
import { afterAll, describe, expect, it } from "vitest";
import { contradicts, SmtTranslator, smtVarName, Solver, SymKind, SymOp, type Condition } from "../src/index.ts";
import { literal, random, TraceBuilder } from "./traces.ts";

const { NUM, BOOL, STR } = SymKind;

/** strings s, t and numbers i, j, with shorthands for terms over them */
function terms() {
  const tb = new TraceBuilder();
  const s = tb.var("s", STR, "");
  const t = tb.var("t", STR, "");
  const i = tb.var("i", NUM, 0);
  const j = tb.var("j", NUM, 0);
  const k = (n: number) => tb.num(n);
  const lit = (x: string) => tb.str(x);
  const len = (x: number) => tb.op(SymOp.STRLEN, NUM, x);
  const cat = (a: number, b: number) => tb.op(SymOp.ADD, STR, a, b);
  const add = (a: number, n: number) => tb.op(SymOp.ADD, NUM, a, k(n));
  const find = (x: number, needle: string, from = k(0)) => tb.op3(SymOp.INDEXOF, NUM, x, lit(needle), from);
  const code = (x: number, at: number) => tb.op(SymOp.CHARCODE, NUM, x, at);
  const is = (op: SymOp, a: number, b: number, taken = true): Condition => ({ node: tb.op(op, BOOL, a, b), taken });
  return { tb, s, t, i, j, k, lit, len, cat, add, find, code, is };
}

describe("contradicts", () => {
  const check = (build: (x: ReturnType<typeof terms>) => Condition[]) => {
    const x = terms();
    const conditions = build(x);
    return contradicts(new SmtTranslator(x.tb.trace), conditions);
  };

  it("sees a condition taken both ways, written twice", () => {
    expect(check(({ s, k, code, is }) => [is(SymOp.SEQ, code(s, k(0)), k(59)), is(SymOp.SEQ, code(s, k(0)), k(59), false)])).toBe(true);
    expect(check(({ s, tb }) => [true, false].map((taken) => ({ node: tb.op(SymOp.ISDIGITS, BOOL, s), taken })))).toBe(true);
  });

  it("chains differences", () => {
    expect(check(({ s, i, find, add, is }) => [is(SymOp.LT, i, find(s, ";")), is(SymOp.LT, find(s, ";"), add(i, 1))])).toBe(true);
    expect(check(({ s, i, find, add, is }) => [is(SymOp.LT, i, find(s, ";")), is(SymOp.LT, find(s, ";"), add(i, 2))])).toBe(false);
    expect(check(({ s, t, i, len, is }) => [is(SymOp.LE, len(s), i), is(SymOp.LE, i, len(t)), is(SymOp.GT, len(s), len(t))])).toBe(true);
  });

  it("sees a code that cannot be two values", () => {
    expect(check(({ s, k, code, is }) => [is(SymOp.SEQ, code(s, k(0)), k(59)), is(SymOp.SEQ, code(s, k(0)), k(61))])).toBe(true);
    expect(check(({ s, k, code, is }) => [is(SymOp.LT, code(s, k(0)), k(-1))])).toBe(true);
  });

  it("sees forced equalities that were excluded", () => {
    expect(check(({ s, k, len, is }) => [is(SymOp.GE, len(s), k(2)), is(SymOp.LE, len(s), k(2)), is(SymOp.SNE, len(s), k(2))])).toBe(true);
    expect(check(({ i, j, is }) => [is(SymOp.GE, i, j), is(SymOp.LE, i, j), is(SymOp.SNE, j, i)])).toBe(true);
    expect(check(({ s, k, len, is }) => [is(SymOp.GE, len(s), k(2)), is(SymOp.SNE, len(s), k(2))])).toBe(false);
  });

  it("knows what indexOf and concatenation say about lengths", () => {
    expect(check(({ s, find, len, is }) => [is(SymOp.GE, find(s, "="), len(s))])).toBe(true);
    expect(check(({ s, k, cat, lit, len, is }) => [is(SymOp.LT, len(cat(s, lit("ab"))), k(2))])).toBe(true);
    expect(check(({ s, k, cat, lit, len, is }) => [is(SymOp.SEQ, len(cat(s, lit("ab"))), k(5)), is(SymOp.SNE, len(s), k(3))])).toBe(true);
    // an empty needle is found at the end
    expect(check(({ s, find, len, is }) => [is(SymOp.GE, find(s, ""), len(s))])).toBe(false);
  });

  it("follows string equalities, to lengths too", () => {
    expect(check(({ s, t, lit, is }) => [is(SymOp.SEQ, s, lit("a")), is(SymOp.SEQ, s, t), is(SymOp.SEQ, t, lit("b"))])).toBe(true);
    expect(check(({ s, t, lit, is }) => [is(SymOp.SEQ, s, t), is(SymOp.SEQ, t, lit("b")), is(SymOp.SNE, s, lit("b"))])).toBe(true);
    expect(check(({ s, k, lit, len, is }) => [is(SymOp.SEQ, s, lit("abc")), is(SymOp.LT, len(s), k(3))])).toBe(true);
    expect(check(({ s, t, lit, is }) => [is(SymOp.SEQ, s, lit("a")), is(SymOp.SNE, t, lit("a"))])).toBe(false);
  });

  it("applies bindings and ranges", () => {
    const { tb, i, j, is } = terms();
    const tr = new SmtTranslator(tb.trace);
    const below = [is(SymOp.LT, i, j)];
    expect(contradicts(tr, below, [{ name: "i", value: 3 }, { name: "j", value: 3 }])).toBe(true);
    expect(contradicts(tr, below, [], [{ name: "i", lo: 4 }, { name: "j", hi: 4 }])).toBe(true);
    expect(contradicts(tr, below, [], [{ name: "i", lo: 3 }, { name: "j", hi: 4 }])).toBe(false);
  });

  it("says nothing about other number theories", () => {
    const { tb, i, is } = terms();
    for (const sort of ["Real", "BV"] as const) expect(contradicts(new SmtTranslator(tb.trace, sort), [is(SymOp.LT, i, i)])).toBe(false);
  });
});

describe("contradicts against Z3", () => {
  const solver = new Solver({ timeoutMs: 3000 });
  afterAll(() => solver.close());

  /** conditions over few terms, so they often meet */
  function sample(seed: number) {
    const r = random(seed);
    const x = terms();
    const { tb, s, t, i, j, k, lit, len, cat, add, find, code, is } = x;
    const word = () => r.pick(["", "a", "b", "ab"]);
    const str = (): number =>
      r.pick([
        () => s,
        () => t,
        () => lit(word()),
        () => cat(r.pick([s, t]), lit(word())),
        () => cat(lit(word()), r.pick([s, t])),
        () => tb.op(SymOp.LOWER, STR, s),
        () => tb.op3(SymOp.SLICE, STR, s, k(r.int(-1, 1)), i),
      ])();
    const num = (): number => {
      const base = r.pick([
        () => i,
        () => j,
        () => k(r.int(-2, 3)),
        () => len(str()),
        () => find(r.pick([s, t]), word(), r.pick([k(0), i])),
        () => tb.op3(SymOp.LASTINDEXOF, NUM, s, lit(word()), i),
        () => code(r.pick([s, t]), r.pick([k(0), i])),
        () => tb.op(SymOp.PARSEINT, NUM, s),
        () => tb.op(SymOp.ABS, NUM, i),
        () => tb.op(SymOp.MUL, NUM, i, j),
        () => tb.op(SymOp.TONUM, NUM, tb.op(SymOp.STARTS, BOOL, s, t)),
      ])();
      return r.chance(0.3) ? add(base, r.int(-2, 2)) : base;
    };
    const shared = [num(), num(), num()];
    const strings = [str(), str()];
    const condition = (): Condition => {
      const taken = r.chance(0.6);
      return r.pick([
        () => is(r.pick([SymOp.LT, SymOp.LE, SymOp.GT, SymOp.GE, SymOp.SEQ, SymOp.SNE, SymOp.EQ]), r.pick(shared), r.chance(0.5) ? r.pick(shared) : k(r.int(-2, 3)), taken),
        () => is(r.pick([SymOp.LT, SymOp.GE, SymOp.SEQ]), num(), num(), taken),
        () => is(r.pick([SymOp.SEQ, SymOp.SNE]), r.pick(strings), r.chance(0.5) ? r.pick(strings) : lit(word()), taken),
        () => ({ node: tb.op(r.pick([SymOp.STARTS, SymOp.INCLUDES]), BOOL, r.pick(strings), lit(word())), taken }),
        () => ({ node: r.pick(shared), taken }),
      ])();
    };
    const conditions = Array.from({ length: r.int(2, 6) }, condition);
    const bindings = r.chance(0.15) ? [r.pick([{ name: "i", value: r.int(-2, 2) }, { name: "s", value: word() }])] : [];
    const ranges = r.chance(0.15) ? [{ name: "j", lo: 0, hi: r.int(0, 3) }] : [];
    return { tb, conditions, bindings, ranges };
  }

  it("never contradicts what the solver can satisfy", async () => {
    let found = 0;
    let confirmed = 0;
    for (let seed = 1; seed <= 1500; seed++) {
      const { tb, conditions, bindings, ranges } = sample(seed);
      const tr = new SmtTranslator(tb.trace);
      const texts = conditions.map((c) => tr.branch(c.node, c.taken));
      if (texts.includes(null) || !contradicts(tr, conditions, bindings, ranges)) continue;
      found++;
      const asserted = [
        ...(texts as string[]),
        ...bindings.map((b) => `(= ${smtVarName(b.name)} ${literal(b.value, "Int")})`),
        ...ranges.flatMap((g) => [`(>= ${smtVarName(g.name)} ${literal(g.lo, "Int")})`, `(<= ${smtVarName(g.name)} ${literal(g.hi, "Int")})`]),
      ];
      const aux = tr.auxFor(asserted);
      const decls = [...tr.declarations().filter((d) => /^\(declare-const \|[^$]/.test(d)), ...aux.decls];
      const res = await solver.check(decls, [...asserted, ...aux.defs], []);
      expect(res.status, `seed ${seed}: ${asserted.join(" ")}`).not.toBe("sat");
      if (res.status === "unsat") confirmed++;
    }
    expect(found).toBeGreaterThan(200);
    expect(confirmed).toBeGreaterThan(150);
  });
});
