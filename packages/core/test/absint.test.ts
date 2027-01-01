// Abstract values must cover every concrete one, and narrowing by conditions
// that hold must keep the values that make them hold.
import { describe, expect, it } from "vitest";
import {
  AbsEval,
  ALL_CHARS,
  Evaluator,
  impliedWitness,
  literalStr,
  member,
  Narrow,
  regexMatchesAll,
  regexShape,
  single,
  SymKind,
  SymOp,
  unite,
  type Abs,
  type Ranges,
  type Value,
} from "../src/index.ts";
import { random, TraceBuilder } from "./traces.ts";

const { NUM, BOOL, STR } = SymKind;

const ALPHABET = ["a", "b", "A", ";", "=", "1", "2", " "];
const PATTERNS = ["^[a-z]+$", "^[0-9]*$", "[;=]", "^a[0-9]{2}$", "^(?:ab|1)+$", "^\\d{1,3}$|^[a-b]$", "A", "^[^;]*$", "x|[0-9]+"];

/** random terms over x, y, s, t, b, and values for them */
function sample(seed: number) {
  const r = random(seed);
  const tb = new TraceBuilder();
  const number = () => (r.chance(0.2) ? r.int(-60, 130) : r.int(-5, 5));
  const text = (max = 5) => Array.from({ length: r.int(0, max) }, () => r.pick(ALPHABET)).join("");
  const env = new Map<string, Value>([["x", number()], ["y", number()], ["s", text()], ["t", text()], ["b", r.chance(0.5)]]);
  const x = tb.var("x", NUM, env.get("x") as number);
  const y = tb.var("y", NUM, env.get("y") as number);
  const s = tb.var("s", STR, env.get("s") as string);
  const t = tb.var("t", STR, env.get("t") as string);
  const b = tb.var("b", BOOL, 0);
  /** concrete truth of regex tests, which the evaluator leaves undecided */
  const tests = new Map<number, [number, RegExp]>();

  const small = () => tb.num(r.chance(0.03) ? r.int(20, 90) : r.int(-2, 6));
  const num = (d: number): number => {
    if (d <= 0) return r.pick([x, y, small()]);
    const n = () => num(d - 1);
    return r.pick([
      () => tb.op(r.pick([SymOp.ADD, SymOp.SUB]), NUM, n(), n()),
      () => tb.op(SymOp.MUL, NUM, n(), r.pick([n(), tb.num(r.pick([2, 3, -4, 10]))])),
      () => tb.op(r.pick([SymOp.MIN, SymOp.MAX]), NUM, n(), n()),
      () => tb.op(r.pick([SymOp.NEG, SymOp.ABS, SymOp.FLOOR, SymOp.TONUM]), NUM, r.chance(0.2) ? bool(d - 1) : n()),
      () => tb.op(SymOp.MOD, NUM, n(), r.pick([n(), tb.num(r.pick([3, -4, 10]))])),
      () => tb.op(SymOp.STRLEN, NUM, str(d - 1)),
      () => tb.op(SymOp.STRLEN, NUM, str(d - 1)),
      () => tb.op(SymOp.CHARCODE, NUM, str(d - 1), r.chance(0.6) ? small() : n()),
      () => tb.op(SymOp.CHARCODE, NUM, str(d - 1), small()),
      () => tb.op3(r.pick([SymOp.INDEXOF, SymOp.INDEXOF, SymOp.LASTINDEXOF]), NUM, str(d - 1), r.chance(0.6) ? tb.str(r.pick(ALPHABET)) : str(d - 1), r.chance(0.6) ? tb.num(0) : n()),
      () => tb.op(r.pick([SymOp.STRTOINT, SymOp.PARSEINT]), NUM, str(d - 1)),
    ])();
  };
  const str = (d: number): number => {
    // now and then past the positions and parts tracked one by one
    if (r.chance(0.004)) return tb.str(text(200));
    if (r.chance(0.004)) {
      let out = r.pick([s, t]);
      for (let i = r.int(8, 40); i > 0; i--) out = tb.op(SymOp.ADD, STR, out, r.pick([s, t, tb.str(text(4)), tb.str(text(40))]));
      return out;
    }
    if (d <= 0) return r.pick([s, t, s, t, tb.str(text(3))]);
    return r.pick([
      () => tb.op(SymOp.ADD, STR, str(d - 1), r.chance(0.15) ? num(d - 1) : str(d - 1)),
      () => tb.op(SymOp.ADD, STR, str(d - 1), str(d - 1)),
      () => tb.op(r.pick([SymOp.STRAT, SymOp.AT, SymOp.STRIDX]), STR, str(d - 1), r.chance(0.6) ? small() : num(d - 1)),
      () => tb.op3(r.pick([SymOp.SLICE, SymOp.SUBSTRING]), STR, str(d - 1), r.chance(0.6) ? small() : num(d - 1), r.chance(0.6) ? small() : num(d - 1)),
      () => {
        const of = str(d - 1);
        return tb.op3(r.pick([SymOp.SLICE, SymOp.SUBSTRING]), STR, of, r.chance(0.7) ? small() : num(d - 1), tb.op(SymOp.STRLEN, NUM, of));
      },
      () => tb.op(r.pick([SymOp.LOWER, SymOp.UPPER]), STR, str(d - 1)),
      () => tb.op(SymOp.TOSTR, STR, r.chance(0.6) ? num(d - 1) : bool(d - 1)),
      () => tb.op(SymOp.FROMCHARCODE, STR, num(d - 1)),
    ])();
  };
  const bool = (d: number): number => {
    if (d <= 0) return r.pick([b, tb.bool(r.chance(0.5))]);
    const compare = () => r.pick([SymOp.LT, SymOp.LE, SymOp.GT, SymOp.GE]);
    const equal = () => r.pick([SymOp.EQ, SymOp.NE, SymOp.SEQ, SymOp.SNE]);
    return r.pick([
      () => tb.op(compare(), BOOL, num(d - 1), num(d - 1)),
      () => tb.op(compare(), BOOL, num(d - 1), small()),
      () => tb.op(equal(), BOOL, num(d - 1), r.chance(0.5) ? small() : tb.num(r.pick([-1, 32, 59, 61, 65, 97]))),
      () => tb.op(equal(), BOOL, num(d - 1), num(d - 1)),
      () => tb.op(SymOp.LNOT, BOOL, r.pick([num, bool, str])(d - 1)),
      () => tb.op(compare(), BOOL, str(d - 1), str(d - 1)),
      () => tb.op(equal(), BOOL, str(d - 1), r.chance(0.6) ? tb.str(text(4)) : str(d - 1)),
      () => tb.op(r.pick([SymOp.INCLUDES, SymOp.STARTS, SymOp.ENDS]), BOOL, str(d - 1), r.chance(0.7) ? tb.str(text(2)) : str(d - 1)),
      () => tb.op(SymOp.ISDIGITS, BOOL, str(d - 1)),
      () => {
        const of = str(d - 1);
        const source = r.pick(PATTERNS);
        const ignoreCase = r.chance(0.2);
        const node = tb.op3(SymOp.RETEST, BOOL, of, tb.str(source), tb.num(ignoreCase ? 2 : 0));
        tests.set(node, [of, new RegExp(source, ignoreCase ? "i" : "")]);
        return node;
      },
      () => r.pick([num, str])(d - 1),
    ])();
  };

  const evaluator = () => new Evaluator(tb.trace, (name) => env.get(name));
  /** the concrete value of a node, if it has one */
  const concrete = (ev: Evaluator, node: number): Value | undefined => {
    const test = tests.get(node);
    if (!test) return ev.value(node);
    const subject = ev.value(test[0]);
    return typeof subject === "string" ? test[1].test(subject) : undefined;
  };
  /** abstract values that contain the concrete ones */
  const around = (): Map<string, Abs> => {
    const out = new Map<string, Abs>();
    for (const [name, v] of env) {
      if (typeof v === "boolean") out.set(name, { k: "bool", v: r.chance(0.7) ? undefined : v });
      else if (typeof v === "number") {
        const lo = r.chance(0.5) ? -Infinity : v - r.int(0, 3);
        const hi = r.chance(0.5) ? Infinity : v + r.int(0, 3);
        const m = r.chance(0.15) ? r.int(2, 4) : 1;
        out.set(name, { k: "num", n: { lo, hi, mod: m, rem: ((v % m) + m) % m } });
      } else {
        const lo = r.chance(0.6) ? 0 : r.int(0, v.length);
        const hi = r.chance(0.5) ? Infinity : v.length + r.int(0, 3);
        const codes = (xs: string[]) => unite(...xs.map((c) => single(c.charCodeAt(0))), []);
        const chars: Ranges = r.chance(0.7) ? ALL_CHARS : codes([...v, ...(r.chance(0.5) ? ALPHABET : [])]);
        const head: Ranges[] = [];
        if (r.chance(0.3)) for (let i = 0; i < Math.min(v.length, r.int(1, 3)); i++) head.push(codes([v[i]!]));
        out.set(name, { k: "str", s: chars.length ? [{ lo, hi, chars, head }] : [] });
      }
    }
    return out;
  };
  return { r, tb, env, num, str, bool, concrete, evaluator, around };
}

/** multiplies the number of random cases, for longer runs */
const SCALE = Number(process.env.FUZZ_SCALE ?? 1);

const show = (x: unknown) => JSON.stringify(x, (_k, v) => (v === Infinity ? "inf" : v === -Infinity ? "-inf" : v));

describe("abstract evaluation", () => {
  it("covers the concrete value of every term", () => {
    let checked = 0;
    let decided = 0;
    for (let seed = 1; seed <= 4000 * SCALE; seed++) {
      const x = sample(seed);
      const roots = [x.num(3), x.str(3), x.bool(3), x.bool(2), x.num(2)];
      const values = x.around();
      const abs = new AbsEval(x.tb.trace, (name) => values.get(name));
      const ev = x.evaluator();
      for (const root of roots) {
        const v = x.concrete(ev, root);
        const a = abs.value(root);
        if (v === undefined || !a) continue;
        // a node used as a condition may be of any kind
        expect(member(a, v), `seed ${seed}: ${show(v)} not in ${show(a)} (node ${show(x.tb.trace.nodes[root])}, env ${show([...x.env])})`).toBe(true);
        checked++;
        if (a.k === "bool" && a.v !== undefined) decided++;
      }
    }
    expect(checked).toBeGreaterThan(10_000);
    expect(decided).toBeGreaterThan(500);
  });

  it("keeps the values that satisfy the conditions it narrows by", () => {
    let narrowed = 0;
    let witnesses = 0;
    for (let seed = 1; seed <= 20_000 * SCALE; seed++) {
      const x = sample(seed);
      const ev = x.evaluator();
      const conditions: [number, boolean][] = [];
      for (let i = x.r.int(1, 5); i > 0; i--) {
        const node = x.bool(x.r.int(1, 3));
        const v = x.concrete(ev, node);
        if (v !== undefined) conditions.push([node, v !== false && v !== 0 && v !== ""]);
      }
      const values = x.around();
      const before = new Map(values);
      const narrow = new Narrow(x.tb.trace, values);
      const tree = (n: number): unknown => {
        const [op, , a, b, c] = x.tb.trace.nodes[n] as number[];
        const name = Object.entries(SymOp).find(([, v]) => v === op)![0];
        if (name === "VAR") return x.tb.trace.vars[a!]!.name;
        if (name === "NUM" || name === "BOOL") return c;
        if (name === "STR") return JSON.stringify(x.tb.trace.strs[c!]);
        return [name, ...[a!, b!].filter((i) => i > 0).map(tree)];
      };
      const where = () => `seed ${seed} ${show(conditions.map(([n, t]) => [tree(n), t]))}: ${show(conditions.map(([n, t]) => [x.tb.trace.nodes[n], t]))} env ${show([...x.env])}`;
      for (let round = 0; round < 3; round++) {
        conditions.forEach(([node, taken], i) =>
          expect(narrow.assume(node, taken), `round ${round} condition ${i} ${show([...values])} ${where()}`).toBe(true),
        );
        narrow.refresh();
      }
      for (const [name, v] of x.env) {
        const a = values.get(name)!;
        expect(member(a, v), `${where()}: ${name} = ${show(v)} not in ${show(a)} (was ${show(before.get(name))})`).toBe(true);
        if (a !== before.get(name)) {
          narrowed++;
          const w = impliedWitness(undefined, a, undefined, 1e6);
          if (w !== undefined) {
            expect(member(a, w), `witness ${show(w)} of ${show(a)}`).toBe(true);
            witnesses++;
          }
        }
      }
    }
    expect(narrowed).toBeGreaterThan(5000);
    expect(witnesses).toBeGreaterThan(0.9 * narrowed);
  });

  /** s + ";" and friends */
  function terms() {
    const tb = new TraceBuilder();
    const s = tb.var("s", STR, "");
    const n = tb.var("n", NUM, 0);
    const env = new Map<string, Abs>([
      ["s", { k: "str", s: [{ lo: 0, hi: Infinity, chars: ALL_CHARS, head: [] }] }],
      ["n", { k: "num", n: { lo: -Infinity, hi: Infinity, mod: 1, rem: 0 } }],
    ]);
    const is = (op: SymOp, a: number, b: number) => tb.op(op, BOOL, a, b);
    return { tb, s, n, env, is, narrow: new Narrow(tb.trace, env) };
  }

  it("decides conditions about compound terms", () => {
    const { tb, s, is, env } = terms();
    const cat = tb.op(SymOp.ADD, STR, s, tb.str(";x"));
    const ev = new AbsEval(tb.trace, (name) => env.get(name));
    expect(ev.truth(is(SymOp.GE, tb.op(SymOp.STRLEN, NUM, cat), tb.num(2)))).toBe(true);
    expect(ev.truth(is(SymOp.SEQ, tb.op3(SymOp.INDEXOF, NUM, cat, tb.str(";"), tb.num(0)), tb.num(-1)))).toBe(false);
    expect(ev.truth(is(SymOp.ENDS, cat, tb.str("x")))).toBe(true);
    expect(ev.truth(is(SymOp.SEQ, cat, tb.str("ab")))).toBe(false);
    expect(ev.truth(is(SymOp.SEQ, tb.op(SymOp.CHARCODE, NUM, tb.str("ab"), tb.num(1)), tb.num(98)))).toBe(true);
  });

  it("learns characters, lengths and residues", () => {
    const { tb, s, n, env, is, narrow } = terms();
    const cat = tb.op(SymOp.ADD, STR, tb.str("k="), s);
    expect(narrow.assume(is(SymOp.SEQ, tb.op(SymOp.CHARCODE, NUM, cat, tb.num(3)), tb.num(59)), true)).toBe(true);
    expect(narrow.assume(is(SymOp.LT, tb.op(SymOp.STRLEN, NUM, cat), tb.num(8)), true)).toBe(true);
    expect(narrow.assume(is(SymOp.SEQ, tb.op(SymOp.MOD, NUM, n, tb.num(10)), tb.num(5)), true)).toBe(true);
    expect(env.get("s")).toMatchObject({ s: [{ lo: 2, hi: 5 }] });
    expect(impliedWitness(undefined, env.get("s")!, "", 1e6)).toMatch(/^.;/);
    expect(env.get("n")).toMatchObject({ n: { lo: 5, mod: 10, rem: 5 } });
    narrow.refresh();
    // n ends in 5, and s has a ";" at 1
    expect(narrow.assume(is(SymOp.SEQ, tb.op(SymOp.MOD, NUM, n, tb.num(5)), tb.num(2)), true)).toBe(false);
    expect(narrow.assume(is(SymOp.SEQ, tb.op3(SymOp.INDEXOF, NUM, s, tb.str(";"), tb.num(0)), tb.num(-1)), true)).toBe(false);
  });

  it("remembers what conditions say about the characters of a built string", () => {
    const { tb, s, n, is, narrow } = terms();
    // what an editor builds: some input, a number written out, more input
    const head = tb.op3(SymOp.SUBSTRING, STR, s, tb.num(0), tb.num(2));
    const built = tb.op(SymOp.ADD, STR, tb.op(SymOp.ADD, STR, head, tb.op(SymOp.TOSTR, STR, n)), s);
    const at = (i: number) => tb.op(SymOp.CHARCODE, NUM, built, tb.num(i));
    // a range is two conditions, assumed in one pass
    for (const i of [70, 71]) {
      expect(narrow.assume(is(SymOp.GE, at(i), tb.num(48)), true)).toBe(true);
      expect(narrow.assume(is(SymOp.LE, at(i), tb.num(57)), true)).toBe(true);
    }
    const minus = tb.op(SymOp.FROMCHARCODE, STR, at(69));
    expect(narrow.assume(is(SymOp.SEQ, at(69), tb.num(45)), true)).toBe(true);
    const piece = tb.op3(SymOp.SUBSTRING, STR, built, tb.num(70), tb.num(72));
    const text = tb.op(SymOp.ADD, STR, tb.op(SymOp.ADD, STR, tb.str(""), minus), piece);
    const number = tb.op3(SymOp.RETEST, BOOL, text, tb.str("^-?\\d+(?:\\.\\d*)?$"), tb.num(0));
    expect(narrow.fresh().truth(number)).toBe(true);
    // a position no condition read may hold anything
    const longer = tb.op3(SymOp.SUBSTRING, STR, built, tb.num(70), tb.num(73));
    expect(narrow.fresh().truth(tb.op3(SymOp.RETEST, BOOL, longer, tb.str("^\\d+(?:x)?$"), tb.num(0)))).toBeUndefined();
    expect(narrow.assume(number, false)).toBe(false);
  });

  it("sees a product that cannot be the constant", () => {
    const { tb, n, is, narrow } = terms();
    expect(narrow.assume(is(SymOp.SEQ, tb.op(SymOp.MUL, NUM, n, tb.num(10)), tb.num(1335)), true)).toBe(false);
  });

  it("starts from a refinement and long chains without recursing", () => {
    const tb = new TraceBuilder();
    const s = tb.var("s", STR, "");
    let cat = s;
    for (let i = 0; i < 20_000; i++) cat = tb.op(SymOp.ADD, STR, cat, tb.str("ab"));
    const values = new Map<string, Abs>([["s", { k: "str", s: literalStr("q") }]]);
    const narrow = new Narrow(tb.trace, values);
    expect(narrow.assume(tb.op(SymOp.GT, BOOL, tb.op(SymOp.STRLEN, NUM, cat), tb.num(40_000)), true)).toBe(true);
  });
});

describe("anchored patterns over sets of characters", () => {
  it("matches them all exactly when the regex matches every string", () => {
    const r = random(11);
    const ranges = (set: string[]): Ranges => unite(...set.map((c) => single(c.charCodeAt(0))), []);
    let all = 0;
    for (const source of [...PATTERNS, "^(?:a|b*)1{2,4}$", "^\\s*[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)\\s*$"]) {
      for (const flags of [0, 2]) {
        const re = new RegExp(source, flags ? "i" : "");
        for (let i = 0; i < 400; i++) {
          const sets = Array.from({ length: r.int(0, 4) }, () => [...new Set(Array.from({ length: r.int(1, 3) }, () => r.pick([...ALPHABET, "a", "1", "1", ".", "+"])))]);
          let strings = [""];
          for (const set of sets) strings = strings.flatMap((p) => set.map((c) => p + c));
          const got = regexMatchesAll(source, flags, sets.map(ranges));
          // only a pattern anchored at both ends is decided
          if (got === undefined) continue;
          expect(got, `${re} on every ${show(sets)}`).toBe(strings.every((s) => re.test(s)));
          if (got) all++;
        }
      }
    }
    expect(all).toBeGreaterThan(200);
    expect(regexMatchesAll("a", 0, [])).toBeUndefined();
  });
});

describe("regex shapes", () => {
  it("agree with the regex on the strings they decide", () => {
    const r = random(7);
    let decided = 0;
    for (const source of PATTERNS) {
      for (const flags of [0, 2]) {
        const shape = regexShape(source, flags);
        if (!shape) continue;
        const re = new RegExp(source, flags ? "i" : "");
        for (let i = 0; i < 500; i++) {
          const s = Array.from({ length: r.int(0, 4) }, () => r.pick(ALPHABET)).join("");
          const inSet = (c: string) => shape.chars.some(([a, b]) => c.charCodeAt(0) >= a && c.charCodeAt(0) <= b);
          const necessary =
            shape.kind === "search" ? [...s].some(inSet) : [...s].every(inSet) && s.length >= shape.min && s.length <= shape.max;
          if (re.test(s)) expect(necessary, `${re} matches ${show(s)}`).toBe(true);
          if (shape.exact && necessary) expect(re.test(s), `${re} on ${show(s)}`).toBe(true);
          decided++;
        }
      }
    }
    expect(decided).toBeGreaterThan(3000);
  });
});
