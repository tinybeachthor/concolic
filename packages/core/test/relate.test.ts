// Contradictions found between terms must be contradictions to the solver too.
import { afterAll, describe, expect, it } from "vitest";
import { contradicts, Evaluator, regexFlagString, relate, SmtTranslator, smtVarName, Solver, SymKind, SymOp, type Condition } from "../src/index.ts";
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

const IGNORE_CASE = 2;

/** terms() plus the operations the position rules are about */
function positionTerms() {
  const x = terms();
  const { tb, k, find, is } = x;
  return {
    ...x,
    findLast: (str: number, needle: string, from: number) => tb.op3(SymOp.LASTINDEXOF, NUM, str, tb.str(needle), from),
    slice: (str: number, from: number, to: number) => tb.op3(SymOp.SLICE, STR, str, from, to),
    lower: (str: number) => tb.op(SymOp.LOWER, STR, str),
    matches: (str: number, pattern: string, flags = 0, taken = true): Condition => ({
      node: tb.op3(SymOp.RETEST, BOOL, str, tb.str(pattern), k(flags)),
      taken,
    }),
    plus: (a: number, b: number) => tb.op(SymOp.ADD, NUM, a, b),
    found: (str: number, needle: string, from = k(0)) => is(SymOp.SNE, find(str, needle, from), k(-1)),
    missing: (str: number, needle: string, from = k(0)) => is(SymOp.SEQ, find(str, needle, from), k(-1)),
  };
}

describe("contradicts: positions in strings", () => {
  /** the conditions contradict; without the one at `needed` they do not */
  const needs = (build: (x: ReturnType<typeof positionTerms>) => Condition[], needed = 0) => {
    const x = positionTerms();
    const conditions = build(x);
    const tr = new SmtTranslator(x.tb.trace);
    expect(contradicts(tr, conditions)).toBe(true);
    expect(contradicts(tr, conditions.filter((_, i) => i !== needed))).toBe(false);
  };
  const open = (build: (x: ReturnType<typeof positionTerms>) => Condition[]) => {
    const x = positionTerms();
    expect(contradicts(new SmtTranslator(x.tb.trace), build(x))).toBe(false);
  };

  it("lowers a bound that is excluded", () => {
    needs(({ s, k, find, is }) => [is(SymOp.SNE, find(s, ";"), k(0)), is(SymOp.SNE, find(s, ";"), k(-1)), is(SymOp.LE, find(s, ";"), k(0))]);
  });

  it("keeps a found position between the search's start and the end", () => {
    needs(({ s, i, find, found, is }) => [found(s, ";", i), is(SymOp.LT, find(s, ";", i), i)]);
    needs(({ s, i, k, findLast, is }) => [is(SymOp.GE, i, k(0)), is(SymOp.GT, findLast(s, ";", i), i), is(SymOp.GE, findLast(s, ";", i), k(0))]);
    needs(({ s, k, len, add, find, found, is }) => [found(s, "ab"), is(SymOp.GT, add(find(s, "ab"), 2), len(s))]);
    // a negative start counts as 0, so a match there is after it
    open(({ s, i, k, findLast, is }) => [is(SymOp.LT, i, k(0)), is(SymOp.GT, findLast(s, ";", i), i), is(SymOp.GE, findLast(s, ";", i), k(0))]);
  });

  it("relates a slice's length to where it starts and ends", () => {
    const attr = (room: number) => ({ s, lit, len, add, find, found, slice, lower, is }: ReturnType<typeof positionTerms>) => [
      is(SymOp.SEQ, lower(slice(s, add(find(s, ";"), 1), len(s))), lit("secure")),
      is(SymOp.LE, len(s), add(find(s, ";"), room)),
      found(s, ";"),
    ];
    needs(attr(2), 1);
    open(attr(7));
    needs(({ s, i, k, lit, slice, is }) => [is(SymOp.LE, i, k(2)), is(SymOp.SEQ, slice(s, k(2), i), lit("a")), is(SymOp.GE, i, k(0))]);
  });

  it("orders the positions of a character", () => {
    // from just after the last ";" before the first "=", that "=" is still ahead
    needs(({ s, k, add, find, findLast, found, missing, is }) => {
      const start = add(findLast(s, ";", add(find(s, "="), -1)), 1);
      return [missing(s, "=", start), found(s, "=")];
    }, 1);
    needs(({ s, i, find, found, is }) => [found(s, ";", i), is(SymOp.GE, i, find(s, ";")), found(s, ";"), is(SymOp.GT, i, find(s, ";")), is(SymOp.LT, find(s, ";", i), find(s, ";"))], 4);
    needs(({ s, i, k, find, found, code, is }) => [found(s, "="), is(SymOp.SEQ, find(s, "="), i), is(SymOp.SEQ, code(s, i), k(59))], 1);
  });

  it("knows where the parts of a concatenation are", () => {
    const pair = (name: (x: ReturnType<typeof positionTerms>) => Condition) => (x: ReturnType<typeof positionTerms>) => {
      const { s, t, lit, cat, len, find, is } = x;
      return [name(x), is(SymOp.SNE, find(cat(cat(s, lit("=")), t), "="), len(s))];
    };
    needs(pair(({ s, matches }) => matches(s, "^[a-z]+$")));
    needs(pair(({ s, matches }) => matches(s, "[;=]", 0, false)));
    // the character before the "=" is the name's last
    needs(({ s, t, k, lit, cat, add, find, code, matches, is }) => {
      const h = cat(cat(s, lit("=")), t);
      return [matches(s, "^[a-z]+$"), is(SymOp.SEQ, code(h, add(find(h, "="), -1)), k(32))];
    });
  });

  it("reads regex flags", () => {
    const first = (flags: number) => ({ s, t, k, lit, cat, code, matches, is }: ReturnType<typeof positionTerms>) => [
      matches(s, "^[a]+$", flags),
      is(SymOp.SEQ, code(cat(s, t), k(0)), k(65)),
    ];
    needs(first(0));
    open(first(IGNORE_CASE));
  });

  it("keeps what only the conditional facts show out of the ranges", () => {
    const { tb, s, i, k, find, is } = positionTerms();
    // found, so at or after i >= 3: only the rules relate the position to i
    const conditions = [is(SymOp.GE, i, k(3)), is(SymOp.SNE, find(s, ";", i), k(-1)), is(SymOp.LE, find(s, ";", i), k(9))];
    const relations = relate(new SmtTranslator(tb.trace), conditions);
    expect(relations.contradiction).toBe(false);
    expect(relations.bounds().get("i")).toEqual({ lo: 3, hi: Infinity });
  });

  it("reads a slice that falls on literal text", () => {
    const attribute = (only: boolean) => (x: ReturnType<typeof positionTerms>) => {
      const { s, lit, cat, len, add, find, found, missing, slice, lower, is } = x;
      const h = cat(s, lit("; Secure"));
      const semi = find(h, ";");
      return [
        ...(only ? [missing(h, ";", add(semi, 1))] : []),
        found(h, ";"),
        is(SymOp.SNE, lower(slice(h, add(semi, 2), len(h))), lit("secure")),
      ];
    };
    needs(attribute(true));
    open(attribute(false));
  });
});

/** random strings over few characters, and random operations over them */
function positionSample(seed: number) {
  const r = random(seed);
  const x = positionTerms();
  const { tb, s, t, i, j, k, lit, len, cat, add, find, findLast, slice, lower, code, matches, is } = x;
  const chars = ["a", "b", "A", ";", "=", " "];
  const word = (max: number) => Array.from({ length: r.int(0, max) }, () => r.pick(chars)).join("");
  const text = () => r.pick([";", "=", "; ", "; Ab", "=a", "a", ""]);
  const part = () => r.pick([() => s, () => t, () => lit(text())])();
  const strings = [
    s,
    cat(cat(s, lit(r.pick(["=", "; "]))), t),
    r.chance(0.5) ? cat(part(), part()) : cat(cat(part(), part()), cat(part(), part())),
  ];
  const h = () => r.pick(strings);
  const needle = () => r.pick([";", "=", "a", "A", " ", "; ", ""]);
  const positions: number[] = [];
  const position = (depth = 0): number => {
    if (depth > 1 || (positions.length && r.chance(0.4))) return positions.length ? r.pick(positions) : k(r.int(-2, 3));
    const from = () => (r.chance(0.5) ? k(r.int(-2, 4)) : add(position(depth + 1), r.int(-1, 2)));
    const p = r.pick([
      () => k(r.int(-2, 6)),
      () => i,
      () => j,
      () => len(h()),
      () => len(r.pick([s, t])),
      () => find(h(), needle(), from()),
      () => find(h(), needle()),
      () => findLast(h(), needle(), from()),
      () => code(h(), from()),
      () => len(slice(h(), from(), from())),
    ])();
    positions.push(p);
    return p;
  };
  const piece = () => slice(h(), r.chance(0.7) ? add(position(), r.int(0, 2)) : k(r.int(-1, 3)), r.chance(0.3) ? len(h()) : position());
  const patterns = ["^[a-z]+$", "^[ab ]*$", "^[^;=]*$", "[;=]", "[ ]", "^[a]{1,2}$", "^a|b$", "a;"];
  const condition = (): Omit<Condition, "taken"> & { taken: boolean; regex?: [number, string, number] } => {
    const taken = r.chance(0.6);
    return r.pick([
      () => is(r.pick([SymOp.LT, SymOp.LE, SymOp.GT, SymOp.GE, SymOp.SEQ, SymOp.SNE]), position(), position(), taken),
      () => is(r.pick([SymOp.SEQ, SymOp.SNE, SymOp.GE]), position(), k(r.int(-1, 1)), taken),
      () => is(SymOp.SEQ, code(h(), position()), k(r.pick(chars).charCodeAt(0)), taken),
      () => is(r.pick([SymOp.SEQ, SymOp.SNE]), piece(), r.chance(0.7) ? lit(word(2)) : r.pick([s, t]), taken),
      () => is(SymOp.SEQ, r.chance(0.5) ? lower(piece()) : tb.op(SymOp.UPPER, STR, piece()), lit(r.pick(["", "a", "A", "ab", "; a"])), taken),
      () => {
        const of = r.pick([s, t, ...strings]);
        const pattern = r.pick(patterns);
        const flags = r.chance(0.3) ? IGNORE_CASE : 0;
        return { ...matches(of, pattern, flags, taken), regex: [of, pattern, flags] as [number, string, number] };
      },
    ])();
  };
  return { r, tb, word, conditions: Array.from({ length: r.int(2, 8) }, condition) };
}

describe("contradicts: positions in strings, checked", () => {
  it("never contradicts conditions that some values meet", () => {
    let checked = 0;
    for (let seed = 1; seed <= 4000; seed++) {
      const { r, tb, word, conditions } = positionSample(seed);
      for (let trial = 0; trial < 5; trial++) {
        const values = { s: word(4), t: word(4), i: r.int(-2, 6), j: r.int(-2, 6) };
        const ev = new Evaluator(tb.trace, (name) => values[name as keyof typeof values]);
        // the conditions as these values take them
        const met: Condition[] = [];
        for (const c of conditions) {
          let truth: boolean | undefined;
          if (c.regex) {
            const [of, pattern, flags] = c.regex;
            const v = ev.value(of);
            if (typeof v === "string") truth = new RegExp(pattern, regexFlagString(flags)).test(v);
          } else truth = ev.truth(c.node);
          if (truth !== undefined) met.push({ node: c.node, taken: truth });
        }
        checked += met.length;
        expect(contradicts(new SmtTranslator(tb.trace), met), `seed ${seed}: ${JSON.stringify(values)}`).toBe(false);
      }
    }
    expect(checked).toBeGreaterThan(50_000);
  });

  // proofs the solver cannot confirm cost its whole budget: keep it short
  const solver = new Solver({ timeoutMs: 300 });
  afterAll(() => solver.close());

  it("never contradicts what the solver can satisfy", async () => {
    let found = 0;
    let confirmed = 0;
    for (let seed = 1; seed <= 3000 && found < 150; seed++) {
      const { tb, conditions } = positionSample(seed);
      const tr = new SmtTranslator(tb.trace);
      const texts = conditions.map((c) => tr.branch(c.node, c.taken));
      if (texts.includes(null) || !contradicts(tr, conditions)) continue;
      found++;
      const aux = tr.auxFor(texts as string[]);
      const decls = [...tr.declarations().filter((d) => /^\(declare-const \|[^$]/.test(d)), ...aux.decls];
      const res = await solver.check(decls, [...(texts as string[]), ...aux.defs], []);
      expect(res.status, `seed ${seed}: ${texts.join(" ")}`).not.toBe("sat");
      if (res.status === "unsat") confirmed++;
    }
    expect(found).toBeGreaterThan(100);
    expect(confirmed).toBeGreaterThan(75);
  }, 120_000);
});
